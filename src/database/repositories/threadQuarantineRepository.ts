/**
 * Thread-prune quarantine repository — the only reader and writer of
 * `thread_prune_quarantine` (migration 012, #923 PR B2).
 *
 * A thread the client infers was deleted server-side is never destroyed on that
 * inference. It is first QUARANTINED — hidden from the lists and from search
 * while every byte stays on disk — and destruction then needs a LATER app
 * session, ≥ 24 h and a SECOND explicit 404 from `GET /api/threads/:threadId`.
 * This module owns that evidence.
 *
 * TWO KINDS OF ROW (see migration 012's header):
 *  - `first_404_at_ms IS NULL`  — a BOOKKEEPING row, written by
 *    {@link recordThreadCheck}. It remembers only when an id was last checked
 *    and how that check came out, so the confirmation stage can order
 *    candidates, honour a cooldown and report coverage. It hides NOTHING.
 *  - `first_404_at_ms IS NOT NULL` — an actual quarantine, written by
 *    {@link quarantineThread}. This is the ONLY predicate
 *    {@link getQuarantinedIdSet} and {@link getDueForHardDelete} read.
 *
 * TIME IS ALWAYS PASSED IN. Every timestamp this module writes or compares
 * comes from a caller argument, never from a `Date.now()` call in here — the
 * age gate and the session gate are the last two things standing between an
 * inference and a deletion, so a test has to be able to pin them exactly. The
 * caller's value must be `Date.now()` epoch MILLISECONDS; the `_ms` column
 * suffix is that contract (no legacy-seconds row can exist in a table migration
 * 012 created, so nothing here goes through `toMillis`).
 *
 * EVERY READ FAILS OPEN; EVERY WRITE THAT COULD HIDE FAILS CLOSED. An
 * unreadable or missing table yields "nothing is hidden" and "nothing is due" —
 * the recoverable direction. A failed {@link quarantineThread} reports failure,
 * so a caller never hides a row whose proof it could not persist. The two
 * writes that only UN-hide ({@link unquarantineThreads},
 * {@link unhideAllQuarantined}) fail OPEN instead: nothing-hidden is the
 * recoverable direction, so when their statement does not land they still
 * report a session in which nothing of theirs stays hidden.
 *
 * FOUR WRITES REVERSE A HIDE — two axes, {specific ids, all rows} × {un-hide,
 * delete the row}. The hide state is EXACTLY `first_404_at_ms` +
 * `confirmations`; everything else in a row is bookkeeping (the cooldown, the
 * coverage count, the orbit), so "un-hide" and "delete the row" differ in
 * precisely that bookkeeping:
 *
 * |              | un-hide (keep bookkeeping)   | delete the row            |
 * |--------------|------------------------------|---------------------------|
 * | specific ids | {@link unquarantineThreads}  | {@link deleteQuarantineRows} |
 * | all rows     | {@link unhideAllQuarantined} | {@link clearQuarantine}   |
 *
 *  - {@link unquarantineThreads} — use on a RESTORE SEAM: a served list page, a
 *    200 from the confirmation stage, a successful `loadThread`, a WS event.
 *  - {@link unhideAllQuarantined} — use at BOOTSTRAP in `dry-run`: the launch
 *    reversal, which must not forget the cooldown or the coverage count that
 *    make a dry-run pass sample new ids (#1042).
 *  - {@link deleteQuarantineRows} — use after a HARD DELETE succeeded: the
 *    thread is gone, so its evidence protects nothing.
 *  - {@link clearQuarantine} — use as the KILL SWITCH: `off` at bootstrap,
 *    `localWipe`, key recovery, and the dissolved-orbit reconcile (one orbit).
 */

import { queryMany, execute } from '../queryHelpers';
import { isDatabaseInitialized } from '../connection';

/** The confirmation stage's verdict for one id. Recorded, never read as a gate. */
export type QuarantineOutcome = '404' | '200' | 'other';

/** One `thread_prune_quarantine` row, camelCased. */
export interface QuarantineRow {
  threadId: string;
  conversationId: string;
  /** NULL on a bookkeeping row: nothing is hidden. Epoch ms otherwise. */
  first404AtMs: number | null;
  lastCheckedAtMs: number;
  lastOutcome: QuarantineOutcome;
  confirmations: number;
}

interface QuarantineDbRow {
  thread_id: string;
  conversation_id: string;
  first_404_at_ms: number | null;
  last_checked_at_ms: number;
  last_outcome: string;
  confirmations: number;
}

const OUTCOMES: readonly string[] = ['404', '200', 'other'];

function mapRow(row: QuarantineDbRow): QuarantineRow {
  return {
    threadId: row.thread_id,
    conversationId: row.conversation_id,
    first404AtMs: row.first_404_at_ms,
    lastCheckedAtMs: row.last_checked_at_ms,
    lastOutcome: (OUTCOMES.includes(row.last_outcome)
      ? row.last_outcome
      : 'other') as QuarantineOutcome,
    confirmations: row.confirmations,
  };
}

/**
 * How many ids one statement binds. Same bound and same reason as
 * `threadRepository.ID_CHUNK_SIZE`: `SQLITE_MAX_VARIABLE_NUMBER` is 999 on the
 * older builds this app has shipped against.
 */
const ID_CHUNK_SIZE = 200;

// ============================================================
// The session Set
// ============================================================

/**
 * The hidden ids, loaded once per session and refreshed on every write here.
 *
 * `null` = not loaded yet. Every exclusion in the app is a JS filter over this
 * Set — never a SQL subquery — for three reasons: the common case is an EMPTY
 * quarantine, where a membership test costs nothing and a subquery would cost a
 * join on every list read; a read path must be able to fail open, which SQL
 * cannot do; and the ids are needed by paths (search result ids, the store
 * hydrate) that are not SQL reads at all.
 */
let hiddenIds: Set<string> | null = null;

/**
 * The hidden thread ids: rows with `first_404_at_ms IS NOT NULL` only.
 *
 * FAILS OPEN. If the table is missing or the read throws, the result is an
 * EMPTY Set — nothing is hidden, which is the direction that cannot lose a
 * member's content. The empty result is then cached for the session so a broken
 * DB is not re-queried on every list read; a DB that is merely not initialized
 * yet is NOT cached, so the first real read after bootstrap still loads.
 *
 * CHUNK-SAFE: one unparameterised full-table SELECT, so the size of the
 * quarantine can never approach `SQLITE_MAX_VARIABLE_NUMBER` — an `IN (…)` of
 * hidden ids would have had to be chunked, and a chunking bug there would
 * silently un-hide or over-hide a slice.
 */
export function getQuarantinedIdSet(): ReadonlySet<string> {
  if (hiddenIds) return hiddenIds;
  if (!isDatabaseInitialized()) return new Set<string>();

  try {
    const rows = queryMany<{ thread_id: string }>(
      'SELECT thread_id FROM thread_prune_quarantine WHERE first_404_at_ms IS NOT NULL',
    );
    hiddenIds = new Set(rows.map((r) => r.thread_id));
  } catch (e) {
    // Fail open, and remember that we did: a missing table (a device that
    // somehow runs this build against a pre-012 DB) must not hide anything, and
    // must not pay a failing query per read either.
    if (__DEV__) {
      // __DEV__-only diagnostic, stripped from release builds; logs the error
      // message only — no key material and no thread content.
      // nosemgrep: github.semgrep-rules.no-console-in-crypto
      console.warn(
        '[threadQuarantine] exclusion read failed — nothing hidden this session:',
        e instanceof Error ? e.message : e,
      );
    }
    hiddenIds = new Set<string>();
  }
  return hiddenIds;
}

/** Drop the session Set so the next read reloads it from the table. */
function invalidateCache(): void {
  hiddenIds = null;
}

/** Test-only: the session Set is module state and outlives a mocked DB. */
export function resetQuarantineCacheForTesting(): void {
  hiddenIds = null;
}

// ============================================================
// Writes
// ============================================================

/**
 * Record that an id was CHECKED, without hiding it (a bookkeeping row).
 *
 * This is the only write the shipped `dry-run` mode makes to this table, and
 * the only write the SCREEN's 404 dismissal makes in any mode: an uncontrolled
 * 404 (one request the member happened to make, with no positive control
 * behind it) may record that it happened and nothing more. It never touches
 * `first_404_at_ms` or `confirmations`, so:
 *  - a fresh row hides nothing (`first_404_at_ms` stays NULL), and
 *  - recording a check against an ALREADY hidden row neither un-hides it nor
 *    counts as a confirmation. Un-hiding has exactly one entry point,
 *    {@link unquarantineThreads}.
 *
 * Best effort: a failed write costs the cooldown and the coverage count for one
 * id, nothing else.
 *
 * It DOES overwrite `conversation_id`, for the reason given on
 * {@link quarantineThread} — the row tracks the thread's current orbit. Callers
 * must therefore pass the conversation the thread actually belongs to (the one
 * whose pass is running), never a convenient placeholder: that column scopes
 * `clearQuarantine(conversationId)` and which orbit's pass may act on the row.
 */
export function recordThreadCheck(args: {
  threadId: string;
  conversationId: string;
  outcome: QuarantineOutcome;
  nowMs: number;
}): void {
  if (!isDatabaseInitialized()) return;
  // Same clock floor as `quarantineThread`: a bookkeeping row's timestamp is
  // read by the cooldown and the candidate ordering, and a 0 would make the id
  // look like the least recently checked one forever.
  if (!Number.isFinite(args.nowMs) || args.nowMs <= 0) return;

  try {
    execute(
      `INSERT INTO thread_prune_quarantine
         (thread_id, conversation_id, first_404_at_ms, last_checked_at_ms, last_outcome, confirmations)
       VALUES (?, ?, NULL, ?, ?, 0)
       ON CONFLICT(thread_id) DO UPDATE SET
         conversation_id = excluded.conversation_id,
         last_checked_at_ms = excluded.last_checked_at_ms,
         last_outcome = excluded.last_outcome`,
      [args.threadId, args.conversationId, Math.floor(args.nowMs), args.outcome],
    );
  } catch (e) {
    if (__DEV__) {
      // __DEV__-only diagnostic, stripped from release builds; logs the error
      // message only — no key material and no thread content.
      // nosemgrep: github.semgrep-rules.no-console-in-crypto
      console.warn(
        '[threadQuarantine] check bookkeeping failed:',
        e instanceof Error ? e.message : e,
      );
    }
  }
}

/**
 * Quarantine a thread on a confirmed 404, or confirm an existing quarantine.
 *
 * ONE IMPORTER, `services/threadPrune.ts` — the controlled pass, behind its
 * per-pass positive control. This is the function that starts the delete clock
 * and feeds the "second explicit 404" counter, so an uncontrolled 404 (the
 * screen's dismissal) reaches {@link recordThreadCheck} instead.
 *
 * `first_404_at_ms` is written ONCE — `COALESCE` keeps the first value, because
 * the 24 h age gate measures from the FIRST 404 and a later confirmation must
 * not restart that clock. `confirmations` is incremented, which is what the
 * hard-delete gate's "a second explicit 404" reads.
 *
 * Returns whether the row was persisted. A caller must hide nothing on `false`:
 * the hide is a store write, and a hidden row whose proof never reached disk
 * would be un-hidden by the next launch with no record of why it was hidden.
 *
 * `conversation_id` is overwritten on conflict so the row keeps tracking the
 * thread's current orbit — that column is what scopes
 * `clearQuarantine(conversationId)` and which orbit's pass may ever act on the
 * row, and a stale value would strand the evidence in an orbit nobody walks.
 *
 * `nowMs` must be a positive finite epoch-ms value. A zero or negative clock is
 * REFUSED rather than floored: `first_404_at_ms = 0` satisfies any age bound
 * immediately, so a device with a broken clock would hand the hard-delete gate
 * a row that looks 56 years old on its very next launch.
 */
export function quarantineThread(args: {
  threadId: string;
  conversationId: string;
  nowMs: number;
}): boolean {
  if (!isDatabaseInitialized()) return false;
  if (!Number.isFinite(args.nowMs) || args.nowMs <= 0) return false;

  try {
    execute(
      `INSERT INTO thread_prune_quarantine
         (thread_id, conversation_id, first_404_at_ms, last_checked_at_ms, last_outcome, confirmations)
       VALUES (?, ?, ?, ?, '404', 1)
       ON CONFLICT(thread_id) DO UPDATE SET
         conversation_id = excluded.conversation_id,
         first_404_at_ms = COALESCE(thread_prune_quarantine.first_404_at_ms, excluded.first_404_at_ms),
         last_checked_at_ms = excluded.last_checked_at_ms,
         last_outcome = '404',
         confirmations = thread_prune_quarantine.confirmations + 1`,
      [args.threadId, args.conversationId, Math.floor(args.nowMs), Math.floor(args.nowMs)],
    );
  } catch (e) {
    if (__DEV__) {
      // __DEV__-only diagnostic, stripped from release builds; logs the error
      // message only — no key material and no thread content.
      // nosemgrep: github.semgrep-rules.no-console-in-crypto
      console.warn(
        '[threadQuarantine] quarantine write failed — nothing hidden:',
        e instanceof Error ? e.message : e,
      );
    }
    return false;
  }

  // Refresh on write rather than invalidate: the id is known, and a reload
  // here would re-query on the next list read for no new information.
  if (hiddenIds) hiddenIds.add(args.threadId);
  return true;
}

/**
 * Un-hide threads, and report which ones actually were hidden.
 *
 * Restoring is never destructive, so this is the one function on the restore
 * seams (a served list page, a 200 from the confirmation stage, a successful
 * `loadThread`, a WS `new_thread`/`new_reply`, an import batch resolving an
 * imported item to an existing thread). Every one of those is evidence that the
 * thread is alive.
 *
 * GATED ON THE SESSION SET, so the common case — an empty quarantine — costs a
 * single `Set.size` check and NO query, which is what makes it safe to call
 * from a hot path like the page-apply loop. (The very first call in a session
 * loads the Set: one unparameterised SELECT.)
 *
 * Clears `first_404_at_ms` and `confirmations`; `last_checked_at_ms` and
 * `last_outcome` are deliberately LEFT, so the cooldown and the coverage count
 * survive a restore. A restored row therefore reads
 * `first_404_at_ms IS NULL` with `last_outcome = '404'` — the pair is not a
 * contradiction, it is "this id 404'd once and has since proved itself alive".
 * `first_404_at_ms` is the ONLY field anything may gate on; `last_outcome` is
 * reporting and ordering material, so a candidate order must never treat a
 * stale `'404'` as a reason to act.
 *
 * RETURNS the ids actually restored (hidden before this call, cleared by it) —
 * never the input list. The caller re-lists exactly those, so a no-op cannot
 * cause a store write. On a write error nothing is reported and nothing is
 * dropped from the Set: the row stays hidden for this session and the next
 * session's proof restores it, which is self-healing rather than flapping.
 */
export function unquarantineThreads(ids: readonly string[]): string[] {
  if (ids.length === 0) return [];
  const hidden = getQuarantinedIdSet();
  if (hidden.size === 0) return [];

  const target = [...new Set(ids)].filter((id) => hidden.has(id));
  if (target.length === 0) return [];
  // Reachable only when the Set was loaded earlier in the session and the DB
  // closed afterwards (a wipe or a teardown mid-pass): with no DB the Set read
  // above already returned empty and we exited at the size check.
  if (!isDatabaseInitialized()) return [];

  try {
    for (let i = 0; i < target.length; i += ID_CHUNK_SIZE) {
      const chunk = target.slice(i, i + ID_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      execute(
        `UPDATE thread_prune_quarantine
            SET first_404_at_ms = NULL, confirmations = 0
          WHERE thread_id IN (${placeholders})`,
        chunk,
      );
    }
  } catch (e) {
    if (__DEV__) {
      // __DEV__-only diagnostic, stripped from release builds; logs the error
      // message only — no key material and no thread content.
      // nosemgrep: github.semgrep-rules.no-console-in-crypto
      console.warn(
        '[threadQuarantine] restore failed — rows stay hidden this session:',
        e instanceof Error ? e.message : e,
      );
    }
    return [];
  }

  if (hiddenIds) {
    for (const id of target) hiddenIds.delete(id);
  }
  return target;
}

/**
 * Un-hide EVERY row, keeping all of its bookkeeping — the `dry-run` launch
 * reversal (#1042).
 *
 * Bootstrap's reversal used to be `clearQuarantine()`, which also deleted the
 * `last_checked_at_ms` / `last_outcome` of every id the pass had ever checked.
 * Release builds resolve to `dry-run`, so that ran on EVERY cold launch and
 * reset the 6 h per-id cooldown and the coverage count — the two things that
 * make successive visits sample NEW ids. This clears only the hide state, so
 * the evidence 1.7.8's dry-run exists to collect accumulates across launches.
 *
 * `confirmations` goes back to 0 with `first_404_at_ms`, keeping the invariant
 * "`first_404_at_ms` NULL implies `confirmations` 0" — so a later
 * {@link quarantineThread} on a preserved row starts its count at 1, exactly as
 * it would on a row that had never been hidden. See
 * {@link unquarantineThreads} for why `last_outcome = '404'` on a NULL
 * `first_404_at_ms` row is not a contradiction.
 *
 * The WHERE is RESTRICTED to the rows that actually carry hide state: it is
 * equivalent to the unrestricted form (every other row already reads NULL/0)
 * and it keeps the common case — a table of nothing but bookkeeping rows —
 * from rewriting itself on every launch.
 *
 * FAILS OPEN, and more openly than the function it replaced: whether the
 * statement lands or throws, the session Set ends up EMPTY, so nothing is
 * hidden for the rest of this session and the next launch simply retries. (A
 * failed `clearQuarantine()` invalidated the cache instead, which RELOADED the
 * surviving hidden rows and left them hidden.) That is safe because the hide is
 * only ever read through this Set or through {@link getDueForHardDelete}, which
 * sits behind the `on` gate the caller of this function has already failed.
 * There is deliberately no `clearQuarantine()` fallback on error: it would
 * almost certainly fail for the same reason, and its own failure path would undo
 * the forced-empty Set.
 *
 * Returns nothing on purpose — unlike {@link unquarantineThreads}, no caller
 * re-lists what this restored. The rows were hidden by a build that is not
 * running any more (bootstrap calls this before any read path has loaded the
 * Set), so there is no store state to repair.
 */
export function unhideAllQuarantined(): void {
  if (!isDatabaseInitialized()) {
    // Not cached: the module rule is that an uninitialised DB never latches the
    // Set, so the first real read after bootstrap still loads from the table.
    invalidateCache();
    return;
  }

  try {
    execute(
      `UPDATE thread_prune_quarantine
          SET first_404_at_ms = NULL, confirmations = 0
        WHERE first_404_at_ms IS NOT NULL OR confirmations <> 0`,
    );
  } catch (e) {
    if (__DEV__) {
      // __DEV__-only diagnostic, stripped from release builds; logs the error
      // message only — no key material and no thread content.
      // nosemgrep: github.semgrep-rules.no-console-in-crypto
      console.warn(
        '[threadQuarantine] launch un-hide failed — nothing hidden this session:',
        e instanceof Error ? e.message : e,
      );
    }
  }

  // Forced empty on BOTH paths, which is the fail-open direction.
  hiddenIds = new Set<string>();
}

// ============================================================
// The confirmation stage's read
// ============================================================

/**
 * What the confirmation stage needs to know about one candidate id before it
 * spends a request on it.
 *
 * An id with NO row here has never been checked. That is a distinct state from
 * "checked long ago", and the two sort differently (§7a's ordering), so the
 * absence of a key in the Map is load-bearing: never default it.
 */
export interface QuarantineCheckFacts {
  threadId: string;
  /**
   * NULL on a bookkeeping row. The ONLY field the hide and the hard-delete
   * gate may ever read — see {@link unquarantineThreads} on why a restored row
   * keeps a stale `last_outcome = '404'`.
   */
  first404AtMs: number | null;
  lastCheckedAtMs: number;
  confirmations: number;
}

/**
 * The quarantine facts for a set of candidate ids, keyed by thread id.
 *
 * This is what makes the shipped `dry-run` mode make PROGRESS (plan rev. 5,
 * blocker 1). The confirmation stage uses it for three things:
 *  - the COOLDOWN — an id checked less than `PRUNE_RECHECK_COOLDOWN_MS` ago is
 *    skipped, so successive visits sample NEW ids instead of re-asking the same
 *    newest slice until the evidence is worthless;
 *  - the ORDERING — due second-confirmations first (a quarantined row whose age
 *    and session bounds are already satisfied), then never-checked ids, then
 *    least-recently-checked (`lastCheckedAtMs` ASC);
 *  - the second-404 bookkeeping, via `confirmations`.
 *
 * Chunked at {@link ID_CHUNK_SIZE}; ids are de-duplicated. Unknown ids are
 * simply ABSENT from the Map — a Map rather than an array precisely so the
 * caller cannot accidentally index a missing id into a zero-valued default.
 *
 * FAILS OPEN to an EMPTY Map, like every other read here. The consequences of
 * failing open are both in the safe direction: with no facts, nothing is inside
 * a cooldown (so the stage spends requests it did not need to, bounded by the
 * per-pass and per-session caps) and nothing is due for a second confirmation
 * (so no hard delete can be reached at all).
 */
export function getQuarantineFactsForIds(
  ids: readonly string[],
): Map<string, QuarantineCheckFacts> {
  const facts = new Map<string, QuarantineCheckFacts>();
  if (ids.length === 0) return facts;
  if (!isDatabaseInitialized()) return facts;

  const unique = [...new Set(ids)];

  try {
    for (let i = 0; i < unique.length; i += ID_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + ID_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = queryMany<QuarantineDbRow>(
        `SELECT thread_id, conversation_id, first_404_at_ms, last_checked_at_ms,
                last_outcome, confirmations
           FROM thread_prune_quarantine
          WHERE thread_id IN (${placeholders})`,
        chunk,
      );
      for (const row of rows) {
        const mapped = mapRow(row);
        facts.set(mapped.threadId, {
          threadId: mapped.threadId,
          first404AtMs: mapped.first404AtMs,
          lastCheckedAtMs: mapped.lastCheckedAtMs,
          confirmations: mapped.confirmations,
        });
      }
    }
  } catch (e) {
    if (__DEV__) {
      // __DEV__-only diagnostic, stripped from release builds; logs the error
      // message only — no key material and no thread content.
      // nosemgrep: github.semgrep-rules.no-console-in-crypto
      console.warn(
        '[threadQuarantine] candidate facts read failed — no cooldown, nothing due:',
        e instanceof Error ? e.message : e,
      );
    }
    return new Map<string, QuarantineCheckFacts>();
  }

  return facts;
}

// ============================================================
// The hard-delete gate's read
// ============================================================

/**
 * The quarantined rows whose AGE and SESSION bounds are satisfied — the only
 * input the hard-delete stage may consider.
 *
 * Two independent bounds, both read from this table's own `first_404_at_ms`:
 *  - `first_404_at_ms < sessionStartedAt` — the 404 must have been seen in an
 *    EARLIER app session. `sessionStartedAt` is captured once at bootstrap, so
 *    a long-running session can never age a row into a delete, and a member who
 *    never relaunches never destroys anything.
 *  - `now - first_404_at_ms >= minAgeMs` — the 24 h window, expressed as
 *    `first_404_at_ms <= now - minAgeMs` so the comparison happens in SQL on
 *    one column.
 *
 * Returns FULL rows (ordered oldest proof first) rather than ids: the caller
 * needs `conversationId` to scope the delete to the orbit whose pass is running
 * and `confirmations` for the second-404 requirement, and neither can be read
 * back from a thread row that is about to be deleted.
 *
 * What this function deliberately does NOT decide: the second 404 of THIS
 * session, `PRUNE_MODE`, the orbit gate, the retention rule and the rest of the
 * P1-P10 conjunction. It answers only "is this row old enough, from an earlier
 * session".
 *
 * Non-finite inputs, or a `minAgeMs` that is not strictly positive, yield an
 * EMPTY list. That is the deliberate fail-CLOSED direction for this one read: a
 * zero or negative age bound would make every quarantined row due at once,
 * which is precisely the mistake the age gate exists to prevent.
 */
export function getDueForHardDelete(args: {
  now: number;
  sessionStartedAt: number;
  minAgeMs: number;
}): QuarantineRow[] {
  if (!isDatabaseInitialized()) return [];
  if (
    !Number.isFinite(args.now) ||
    !Number.isFinite(args.sessionStartedAt) ||
    !Number.isFinite(args.minAgeMs) ||
    args.minAgeMs <= 0
  ) {
    return [];
  }

  try {
    const rows = queryMany<QuarantineDbRow>(
      `SELECT thread_id, conversation_id, first_404_at_ms, last_checked_at_ms,
              last_outcome, confirmations
         FROM thread_prune_quarantine
        WHERE first_404_at_ms IS NOT NULL
          AND first_404_at_ms < ?
          AND first_404_at_ms <= ?
        ORDER BY first_404_at_ms ASC`,
      [Math.floor(args.sessionStartedAt), Math.floor(args.now - args.minAgeMs)],
    );
    return rows.map(mapRow);
  } catch (e) {
    if (__DEV__) {
      // __DEV__-only diagnostic, stripped from release builds; logs the error
      // message only — no key material and no thread content.
      // nosemgrep: github.semgrep-rules.no-console-in-crypto
      console.warn(
        '[threadQuarantine] due read failed — nothing is due:',
        e instanceof Error ? e.message : e,
      );
    }
    return [];
  }
}

// ============================================================
// Coverage and teardown
// ============================================================

/**
 * How many distinct ids this install has checked SINCE THE LAST
 * {@link clearQuarantine} — every row has a `last_checked_at_ms` by
 * construction, so `COUNT(*)` IS that number.
 *
 * Since #1042 the `dry-run` launch reversal is {@link unhideAllQuarantined},
 * which keeps every row, so the epoch this counts over is now the install's:
 * distinct ids checked since the last `localWipe` or key recovery, minus any
 * orbit that has been dissolved (its reconcile clears that conversation).
 *
 * READ IT AS AN UPPER BOUND, NEVER AS A CONTROLLED SAMPLE SIZE. Three things
 * inflate it, and the table carries no provenance column to narrow any of them:
 * it is table-wide across every orbit, it counts the SCREEN's uncontrolled 404
 * dismissals alongside the pass's controlled checks, and it keeps orphan rows
 * for threads that have since been removed locally. All three bias it upward,
 * i.e. toward "safe to flip", which is the direction that must not be trusted:
 * controlled coverage is the SUM of `confirmed404 + rejected200 +
 * otherOutcomes` over the dry-run reports whose `positiveControl` is `'pass'`,
 * not this number (#1043).
 */
export function getQuarantineCheckedCount(): number {
  if (!isDatabaseInitialized()) return 0;
  try {
    const rows = queryMany<{ n: number }>('SELECT COUNT(*) AS n FROM thread_prune_quarantine');
    return Number(rows[0]?.n ?? 0);
  } catch {
    return 0;
  }
}

/**
 * Delete the quarantine rows of specific thread ids (§7c's last step).
 *
 * Called ONLY after a hard delete has succeeded: the thread row is already
 * gone, so its evidence has nothing left to protect, and leaving the row would
 * keep inflating {@link getQuarantineCheckedCount} forever with ids no pass can
 * ever check again.
 *
 * Why not {@link clearQuarantine}`(conversationId)` here: that drops the whole
 * orbit's rows, including the bookkeeping rows of ids that are still alive —
 * losing their cooldown and their coverage — and including other hidden rows
 * whose age gate has not matured. This is the per-id form.
 *
 * Chunked at {@link ID_CHUNK_SIZE}; best effort. A failed delete leaves a row
 * whose thread no longer exists: harmless (no read path can match it, and the
 * ids a pass considers all come from `orbital_threads`), and cleared by the
 * next {@link clearQuarantine} — which since #1042 means a `localWipe`, a key
 * recovery, an orbit dissolve or a build shipped with the mode `off`, NOT the
 * next launch (#1044 tracks the orphan hygiene that follows from that).
 */
export function deleteQuarantineRows(ids: readonly string[]): void {
  if (ids.length === 0) return;
  if (!isDatabaseInitialized()) return;

  const unique = [...new Set(ids)];
  try {
    for (let i = 0; i < unique.length; i += ID_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + ID_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      execute(`DELETE FROM thread_prune_quarantine WHERE thread_id IN (${placeholders})`, chunk);
    }
  } catch (e) {
    if (__DEV__) {
      // __DEV__-only diagnostic, stripped from release builds; logs the error
      // message only — no key material and no thread content.
      // nosemgrep: github.semgrep-rules.no-console-in-crypto
      console.warn('[threadQuarantine] row delete failed:', e instanceof Error ? e.message : e);
    }
  }

  if (hiddenIds) {
    for (const id of unique) hiddenIds.delete(id);
  }
}

/**
 * Delete quarantine rows — the whole table, or one conversation's.
 *
 * THE KILL SWITCH: it touches no content, so running it un-hides everything and
 * forgets every proof — the cooldown and the coverage count included. Its
 * callers are `localWipe`, key recovery, the dissolved-orbit reconcile for the
 * orbit it purges, and bootstrap when `PRUNE_MODE` is `off`.
 *
 * `off` keeps the DELETE because no pass ever runs in that mode, so nothing
 * would ever consume the bookkeeping it would otherwise preserve. The `dry-run`
 * launch reversal is {@link unhideAllQuarantined} instead (#1042): it un-hides
 * just as completely while keeping the bookkeeping a dry-run pass depends on.
 */
export function clearQuarantine(conversationId?: string): void {
  if (!isDatabaseInitialized()) {
    // Still drop the Set: a caller clearing with no DB (a wipe mid-teardown)
    // must not leave a stale hidden id filtering reads.
    invalidateCache();
    return;
  }

  try {
    if (conversationId === undefined) {
      execute('DELETE FROM thread_prune_quarantine');
      hiddenIds = new Set<string>();
      return;
    }
    execute('DELETE FROM thread_prune_quarantine WHERE conversation_id = ?', [conversationId]);
    // Which ids went is not known here, so reload rather than guess.
    invalidateCache();
  } catch (e) {
    if (__DEV__) {
      // __DEV__-only diagnostic, stripped from release builds; logs the error
      // message only — no key material and no thread content.
      // nosemgrep: github.semgrep-rules.no-console-in-crypto
      console.warn('[threadQuarantine] clear failed:', e instanceof Error ? e.message : e);
    }
    invalidateCache();
  }
}
