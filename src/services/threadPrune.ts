/**
 * The local thread prune's ENGINE (#923 PR B2, plan §4 and §7).
 *
 * This module is the only thing in the app that destroys a member's locally
 * cached threads, and it is built so that every doubt resolves to DO NOTHING.
 * Three independent stages sit between an inference and a deletion:
 *
 *   S1 (§7a) — a per-thread 404 PROOF. The candidate list arrives from the
 *      paging conjunction, which can only NOMINATE; an id advances only on an
 *      explicit 404 from `GET /api/threads/:threadId`. A per-pass POSITIVE
 *      CONTROL (an id this pass's own list page just served) has to come back
 *      200 before any 404 in the pass is trusted, so a catch-all proxy 404 or a
 *      route-shape change cannot look like a deletion.
 *   S2 (§7b) — QUARANTINE. A first 404 hides the row and writes the proof.
 *      Nothing on disk is touched: the SQLite thread row, its replies, its FTS
 *      rows and every media file stay, so a restore is free.
 *   S3 (§7c) — HARD DELETE, and only when ALL of these hold: the mode is `on`;
 *      the first 404 was seen in an EARLIER app session; the quarantine is at
 *      least `PRUNE_QUARANTINE_AGE_MS` old; a SECOND 404 arrived in this
 *      session; the caller's full P1-P10 conjunction still holds; and the
 *      retention rule, re-resolved at that moment, says what to do with media.
 *
 * `PRUNE_MODE` (§7d) sits across all of it: `off` returns before the first
 * request, and `dry-run` — what 1.7.8 ships — runs the whole pipeline including
 * the 404 requests and reports counts, with EXACTLY ONE
 * `if (PRUNE_MODE !== 'on') return` immediately before the first destructive
 * mutation, so the measured path is the shipped path.
 *
 * WHAT THIS MODULE DOES NOT DECIDE. It never computes candidates, never reads
 * the walk, never resolves the orbit gate and never touches `threadService`.
 * All of that arrives through {@link PruneRunContext}, whose `stillValid()` is
 * re-asked AFTER EVERY AWAIT and again before each writing stage — the pass is
 * detached from paging (plan rev. 5), so it can outlive the page that
 * scheduled it and must be able to stop mid-way. See that field's own doc for
 * the one write that still lands after a `false`.
 *
 * TELEMETRY IS COUNTS ONLY (§6). No thread, media or conversation id ever
 * leaves this module in a breadcrumb or a message.
 */

import * as Sentry from '@sentry/react-native';

import {
  PRUNE_CONFIRM_CAP,
  PRUNE_CONFIRM_SESSION_CAP,
  PRUNE_MODE,
  PRUNE_QUARANTINE_AGE_MS,
  PRUNE_RECHECK_COOLDOWN_MS,
} from '../config/pruneMode';
import { isDatabaseInitialized } from '../database/connection';
import {
  getMediaIdsForThreadReplies,
  getMediaIdsForThreads,
} from '../database/repositories/mediaRepository';
import { deleteThreadsWithReplies } from '../database/repositories/threadRepository';
import {
  deleteQuarantineRows,
  getDueForHardDelete,
  getQuarantineCheckedCount,
  getQuarantineFactsForIds,
  quarantineThread,
  recordThreadCheck,
  unquarantineThreads,
} from '../database/repositories/threadQuarantineRepository';
import { useAppStore } from '../stores/useAppStore';
import { teardownMediaIds } from './media/mediaTeardown';
import { yieldToEventLoop } from '../utils/yieldToEventLoop';
import { ApiError } from './api/errors';
import { getThread as apiGetThread } from './api/threads';

import type { QuarantineOutcome, QuarantineRow } from '../database/repositories/threadQuarantineRepository';

// ============================================================
// Session state
// ============================================================

/**
 * When this app session started.
 *
 * The hard-delete gate requires `first_404_at_ms < SESSION_STARTED_AT`, which
 * is what makes "a later app session" a hard requirement rather than a wish: a
 * session that stays open for days can never age its own quarantines into a
 * delete, and a member who never relaunches destroys nothing.
 *
 * Captured at MODULE INIT today. A later brief may move the capture to
 * bootstrap (importing this module earlier would then move the value); either
 * way it must be captured ONCE per process, which is why it is not a
 * `Date.now()` call at the gate.
 */
let sessionStartedAt = Date.now();

/** Requests spent on the 404 proof this SESSION (§7a's second budget). */
let confirmsSpentThisSession = 0;

/**
 * Ids that returned an explicit 404 in THIS session.
 *
 * The DB's `confirmations` counter cannot express "in this session" — it only
 * counts — so the second-404 requirement needs this Set as well. It is session
 * state on purpose: it dies with the process, so a quarantine written now can
 * never be hard-deleted before the app has been relaunched.
 */
const confirmedAbsentThisSession = new Set<string>();

/** The §6 over-threshold message is budgeted at one per session. */
let overThresholdMessageSent = false;

/** The §7d dry-run report is budgeted at three per session. */
let dryRunReportsSent = 0;

/** When this app session started — the hard-delete gate's session bound. */
export function getPruneSessionStartedAt(): number {
  return sessionStartedAt;
}

/**
 * Test-only: pin the session bound.
 *
 * The gate's whole purpose is that this value cannot move at runtime, so a test
 * that wants to stage "the 404 happened in an earlier session" has no other way
 * in. Exported from the production module rather than hidden behind a mock
 * because the value a test pins must be the value the gate reads.
 */
export function setPruneSessionStartedAtForTesting(ms: number): void {
  sessionStartedAt = ms;
}

/**
 * Forget this session's prune state — the request budgets, the in-session 404
 * proofs and the telemetry budgets.
 *
 * Called from `localWipe` (logout, account deletion) and from key recovery,
 * beside `clearQuarantine()`: once the quarantine table is gone, an in-session
 * "this id 404'd" would be a proof with no record behind it.
 *
 * It deliberately does NOT move {@link sessionStartedAt}. Moving it forward
 * would make every surviving quarantine row look like it came from an earlier
 * session, which is the one direction that could bring a delete CLOSER.
 */
export function clearPruneSession(): void {
  confirmsSpentThisSession = 0;
  confirmedAbsentThisSession.clear();
  overThresholdMessageSent = false;
  dryRunReportsSent = 0;
}

/** Test-only: {@link clearPruneSession} plus a fresh session bound. */
export function resetPruneSessionForTesting(): void {
  clearPruneSession();
  sessionStartedAt = Date.now();
}

// ============================================================
// §4 — removeThreadsLocally
// ============================================================

/**
 * How many ids one destructive chunk covers.
 *
 * A chunking bound, NOT a policy bound: because every hard delete needs its own
 * second 404, the real per-pass ceiling is the confirm cap (15 in `dry-run`, 50
 * in `on`), so in practice a pass is one chunk. The chunking exists so a future
 * caller with a larger set still yields to the UI between transactions.
 */
export const PRUNE_DELETE_CHUNK_SIZE = 200;

export interface RemoveThreadsLocallyOptions {
  /**
   * `'teardown'` only when the orbit's `contentRetentionDays === null` — the
   * server says it keeps nothing, so the local copy is the only copy and
   * destroying the thread destroys its media too. `number` (a retention orbit)
   * and `undefined` (not loaded) both mean `'keep'`: the rows and files stay.
   */
  media: 'keep' | 'teardown';
  /**
   * The caller's "is this pass still legitimate" re-check: userId, walk epoch,
   * blocked generation, mounted-detail registry, the suspended flag and the
   * orbit gate. Re-asked for EVERY chunk, after the yield.
   */
  stillValid?: () => boolean;
  /** P7, re-asked per chunk: a thread shown on screen is never destroyed. */
  isThreadOpen?: (id: string) => boolean;
}

export interface RemoveThreadsLocallyResult {
  /** The ids whose rows actually committed — never the input list. */
  removed: string[];
  /**
   * Media ids torn down, thumbnail children included. The caller passes these
   * to `forgetProcessedMediaIds`, so a later `processMediaMetadata` for the
   * same thread is not deduped into doing nothing.
   */
  mediaIds: string[];
  /** Rows affected, for §6's counts-only breadcrumb. */
  threads: number;
  replies: number;
}

const EMPTY_REMOVAL: RemoveThreadsLocallyResult = Object.freeze({
  removed: [],
  mediaIds: [],
  threads: 0,
  replies: 0,
});

/**
 * Destroy the local copy of some threads: replies, thread rows, FTS, media,
 * store (plan §4).
 *
 * The only input this function may ever receive is the output of §7c's
 * hard-delete gate. It is exported separately so the gate and the mechanics can
 * be tested apart, not so another caller can skip the gate.
 *
 * ORDER AND GRAIN, all load-bearing:
 *  0. NO DB, NO PRUNE. Without an open database there is nothing to delete, so
 *     a store write would only hide rows that still exist and an unlink would
 *     destroy files whose rows survive. Returns having touched nothing.
 *  1. A chunk's MEDIA IDS are collected BEFORE its rows go — reply media is
 *     reachable only through `orbital_replies`, which the delete destroys.
 *  2. One `BEGIN IMMEDIATE` per chunk, replies before threads (see
 *     `deleteThreadsWithReplies`). A chunk that throws is rolled back and is
 *     NOT reported as removed, so the store keeps showing exactly the rows the
 *     database still holds.
 *  3. The chunk's media is torn down in the SAME chunk as its rows, and an
 *     abort is honoured only AFTER that teardown finishes — a half-torn chunk
 *     would leave decrypted frames on disk with no row to reap them.
 *  4. ONE accumulated `purgeThreads(..., 'hard-delete')` per pass, applied on an abort
 *     too and covering only the chunks that actually committed. Rows then
 *     vanish in a single commit (under search as well) and the unthrottled MMKV
 *     persist runs once.
 */
export async function removeThreadsLocally(
  conversationId: string,
  ids: readonly string[],
  options: RemoveThreadsLocallyOptions,
): Promise<RemoveThreadsLocallyResult> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return { ...EMPTY_REMOVAL };
  // Step 0 — no DB, no prune. No store write and no unlink.
  if (!isDatabaseInitialized()) return { ...EMPTY_REMOVAL };

  const stillValid = options.stillValid ?? (() => true);
  const isThreadOpen = options.isThreadOpen ?? (() => false);

  const removed: string[] = [];
  const mediaIds: string[] = [];
  let threads = 0;
  let replies = 0;

  for (let i = 0; i < unique.length; i += PRUNE_DELETE_CHUNK_SIZE) {
    if (i > 0) {
      // A real task boundary, not a microtask: the UI has to get a turn
      // between transactions.
      await yieldToEventLoop();
    }
    // Re-checked for every chunk, which is to say after every yield: the pass
    // is detached from paging and the world may have moved.
    if (!stillValid()) break;

    const chunk = unique.slice(i, i + PRUNE_DELETE_CHUNK_SIZE);
    if (chunk.some((id) => isThreadOpen(id))) break;

    let chunkMedia: string[] = [];
    if (options.media === 'teardown') {
      const collected = collectChunkMedia(chunk);
      // A failed media read means the files cannot be resolved once the rows
      // are gone. Stop rather than strand decrypted frames with no parent.
      if (collected === null) break;
      chunkMedia = collected;
    }

    try {
      const counts = deleteThreadsWithReplies(chunk);
      threads += counts.threads;
      replies += counts.replies;
    } catch (e) {
      if (__DEV__) {
        console.warn(
          '[threadPrune] chunk rolled back; nothing removed for it:',
          e instanceof Error ? e.message : e,
        );
      }
      break;
    }
    removed.push(...chunk);

    if (chunkMedia.length > 0) {
      mediaIds.push(...(await teardownMediaIds(chunkMedia)));
    }
  }

  // One store write per pass, including on an abort, covering only what
  // committed.
  //
  // `'hard-delete'`, the only treatment that also drops `threadLastViewedAt`:
  // these rows and their replies are GONE from SQLite, so there is no thread
  // left for a read watermark to be about. Every other purge — the trim, the
  // quarantine hide, a 404 dismissal — keeps it, because it is persisted and
  // reconstructible from nothing.
  if (removed.length > 0) {
    useAppStore.getState().purgeThreads(conversationId, removed, 'hard-delete');
  }

  return { removed, mediaIds, threads, replies };
}

/**
 * Every media id attached to these threads or to their replies, or `null` when
 * the read failed.
 *
 * Thumbnail CHILDREN are not collected here: `teardownMediaIds` expands one
 * level of `thumbnail_media_id` itself, because a child row carries NULL
 * `thread_id`/`reply_id` and no set query can see it.
 */
function collectChunkMedia(chunk: readonly string[]): string[] | null {
  try {
    const ids = new Set<string>();
    for (const row of getMediaIdsForThreads(chunk)) ids.add(row.id);
    for (const row of getMediaIdsForThreadReplies(chunk)) ids.add(row.id);
    return [...ids];
  } catch (e) {
    if (__DEV__) {
      console.warn(
        '[threadPrune] media collection failed; chunk skipped:',
        e instanceof Error ? e.message : e,
      );
    }
    return null;
  }
}

// ============================================================
// §7a/§7b/§7c — the confirm-and-prune pass
// ============================================================

/**
 * Everything the engine needs from the pass that scheduled it. The engine
 * computes none of it.
 */
export interface PruneRunContext {
  /** The orbit whose pass is running. Scopes every write. */
  conversationId: string;
  /**
   * An id THIS pass's own list page served — the positive control (§7a).
   *
   * `null` means the pass has no proof that the detail route is answering
   * normally, so THE CONFIRM STAGE DOES NOT RUN: no candidate request is
   * issued and nothing can be confirmed absent.
   */
  positiveControlId: string | null;
  /** How many ids the orbit has cached — the coverage denominator. */
  cachedIdCount: number;
  /** Whether the pass saw a validated `hasMore === false` (reported only). */
  complete: boolean;
  /**
   * The caller's full re-check: the pass is still armed and current (its walk
   * epoch), the userId and blocked generation it was armed under still hold,
   * the screen has not suspended it, and the conversation still gates as an
   * orbit. It does NOT cover the mounted-detail registry — that is
   * {@link PruneRunContext.isThreadOpen}'s job, and the two are asked
   * separately because one is about the pass and the other is about one id.
   *
   * Called after EVERY await, and again before each of the two stages that
   * write. A `false` stops the pass at the next check: no further request is
   * issued and no further 404 is recorded, quarantined or acted on. ONE write
   * still lands after a `false` — `removeThreadsLocally` applies its single
   * accumulated `purgeThreads` for the chunks that already COMMITTED, because
   * the store must keep showing exactly the rows the database still holds.
   */
  stillValid(): boolean;
  /**
   * P7: a thread currently shown on screen. Re-asked per chunk, and again for
   * every id about to be hidden — the loop's own check can be minutes old by
   * then.
   */
  isThreadOpen(id: string): boolean;
  /**
   * The §2 P10 retention decision, re-evaluated at hard-delete time rather
   * than trusted from nomination time: a stale `'teardown'` is the one value
   * that could destroy media the orbit is still keeping.
   */
  resolveRetention(): 'keep' | 'teardown';
  /**
   * The full P1-P10 re-check, at the moment of deletion. Returns the subset
   * still prunable; the engine intersects it with what it asked about, so a
   * widened answer cannot add an id.
   *
   * IT MUST INCLUDE P2 (the arm-time candidate snapshot). The hard-delete
   * stage's input comes from the QUARANTINE TABLE, not from this pass's
   * candidate list — an id confirmed in an earlier pass of the same session is
   * due here too — so pass membership is a clause only this callback can
   * enforce. The same goes for P5 (absent from every raw id the pass saw),
   * which is what stops a thread the current pass just listed.
   */
  stillConfirmable(ids: string[]): Promise<string[]>;
  /**
   * A 200: this id is alive. The caller drops it from `pass.candidateIds` so
   * the pass stops re-nominating it.
   */
  onCandidateLive(id: string): void;
}

/** Counts only — see §7d's flip criteria for how each field is read. */
export interface PruneRunReport {
  /** Ids this pass was handed. */
  candidates: number;
  /** Explicit 404s: confirmed absent. */
  confirmed404: number;
  /**
   * 200s on a candidate — an INFERENCE FALSE POSITIVE, i.e. a thread the
   * conjunction would have destroyed. The number the flip to `on` turns on.
   *
   * NOT a rate over `coverageDistinctIds`: this field is per PASS, while that
   * one is cumulative across every launch since the last wipe (#1042). The
   * controlled denominator is the SUM of `confirmed404 + rejected200 +
   * otherOutcomes` over the passes whose `positiveControl` is `'pass'` (#1043).
   */
  rejected200: number;
  /** Kept outcomes: 403, 5xx, a malformed body, anything unrecognised. */
  otherOutcomes: number;
  /** Loop terminations: 401, 429 or a network/timeout failure. 0 or 1. */
  errors: number;
  /** A per-pass or per-session request cap stopped the loop. */
  capped: boolean;
  positiveControl: 'skipped' | 'pass' | 'fail';
  /**
   * EVERY candidate was inside the 6 h recheck cooldown, so the pass returned
   * before its own positive control and issued NO request at all.
   *
   * Neither a count nor an id: it is read only by {@link emitPassTelemetry}'s
   * dry-run budget guard and is never emitted. It exists because the cooldown
   * now survives a launch (#1042), which makes "nothing to ask about" the
   * steady state for an orbit that was sampled recently — and a pass that
   * measured nothing must not spend one of the three per-session dry-run
   * reports that the informative passes need.
   *
   * It is deliberately NOT inferred from the counters: a pass with no positive
   * control id, and a pass the session cap stopped at its control, also report
   * `'skipped'` with every counter at zero, and both of those ARE worth a
   * sample (a pass with `candidates > 0` and `positiveControl: 'skipped'` is a
   * skipped pass, not a clean one).
   */
  allInsideCooldown: boolean;
  /**
   * Distinct ids this install has checked SINCE THE LAST `clearQuarantine` —
   * i.e. since the last wipe, key recovery or orbit dissolve, NOT since the
   * last launch (#1042). An upper bound on controlled coverage, never a
   * controlled sample size: see `getQuarantineCheckedCount`'s docstring.
   */
  coverageDistinctIds: number;
  /** Cached ids in this orbit, as the coverage denominator. */
  coverageCachedIds: number;
  retention: 'keep' | 'teardown';
  complete: boolean;

  // --- Ids, for the CALLER only. Never telemetry. ---
  /** Restored by a 200: the caller re-lists exactly these. */
  restoredIds: string[];
  /** Newly hidden this pass (`on` only). */
  hiddenIds: string[];
  /** Hard-deleted this pass (`on` only). */
  deletedIds: string[];
  /** Media torn down: the caller's `forgetProcessedMediaIds` input. */
  mediaIds: string[];
  threadsRemoved: number;
  repliesRemoved: number;
}

function emptyReport(ctx: PruneRunContext): PruneRunReport {
  return {
    candidates: 0,
    confirmed404: 0,
    rejected200: 0,
    otherOutcomes: 0,
    errors: 0,
    capped: false,
    positiveControl: 'skipped',
    allInsideCooldown: false,
    coverageDistinctIds: 0,
    coverageCachedIds: 0,
    retention: 'keep',
    complete: ctx.complete,
    restoredIds: [],
    hiddenIds: [],
    deletedIds: [],
    mediaIds: [],
    threadsRemoved: 0,
    repliesRemoved: 0,
  };
}

/** What one `apiGetThread` told us about one id. */
type ConfirmVerdict = 'absent' | 'live' | 'other' | 'stop';

const OUTCOME_WORD: Record<'absent' | 'live' | 'other', QuarantineOutcome> = {
  absent: '404',
  live: '200',
  other: 'other',
};

/**
 * Classify a failed `apiGetThread` on its STATUS CODE, never on message text.
 *
 * - **404 — confirmed absent.** The panel verified the route: it 404s only when
 *   the row is missing, answers 403 for a non-member, carries no thread-author
 *   block filter, and nothing shadows `/api/threads/:id`.
 * - **403, 5xx, anything unrecognised — keep.** Not evidence either way.
 * - **401, 429, network/timeout — END THE LOOP.** A 401 means the session is
 *   going away, a 429 means stop asking, and a transport failure says nothing
 *   about the row. `NetworkError` carries `statusCode === 0`, which is how a
 *   timeout and a dead connection arrive here.
 */
function classifyFailure(e: unknown): Exclude<ConfirmVerdict, 'live'> {
  if (e instanceof ApiError) {
    if (e.statusCode === 404) return 'absent';
    if (e.statusCode === 401 || e.statusCode === 429 || e.statusCode === 0) {
      return 'stop';
    }
    return 'other';
  }
  // A non-HTTP throw (a bug, a mocked module) is NOT evidence of absence.
  return 'other';
}

/**
 * A 200 body that actually looks like a thread.
 *
 * A malformed body is recorded as `other` and KEPT: "the route answered but
 * not with a thread" is the shape a proxy or a captive portal produces, and
 * reading it as either evidence would be wrong.
 */
function isWellFormedThread(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const threadId = (body as { threadId?: unknown }).threadId;
  return typeof threadId === 'string' && threadId.length > 0;
}

/**
 * Order the candidates and drop the ones inside the cooldown (§7a, rev. 5
 * blocker 1).
 *
 * Three buckets, in this order:
 *  1. **Due second-confirmations** — already quarantined, from an earlier
 *     session, past the age bound. These are the only ids a pass can actually
 *     finish, so they go first and they BYPASS the cooldown by design.
 *  2. **Never checked** — no row at all. Absence of a key is the state; it is
 *     never defaulted to a timestamp.
 *  3. **Least recently checked** — `lastCheckedAtMs` ASC.
 *
 * Anything checked less than `PRUNE_RECHECK_COOLDOWN_MS` ago is skipped, which
 * is what makes successive visits sample NEW ids instead of re-asking the same
 * newest slice until the evidence means nothing. A `lastCheckedAtMs` in the
 * future (a clock that moved) reads as inside the cooldown and is skipped —
 * do-nothing, once again.
 */
function orderCandidates(
  ids: readonly string[],
  facts: ReadonlyMap<string, { first404AtMs: number | null; lastCheckedAtMs: number }>,
  now: number,
): string[] {
  const due: { id: string; at: number }[] = [];
  const never: string[] = [];
  const stale: { id: string; at: number }[] = [];

  for (const id of ids) {
    const row = facts.get(id);
    if (row === undefined) {
      never.push(id);
      continue;
    }
    if (
      row.first404AtMs !== null &&
      row.first404AtMs < sessionStartedAt &&
      now - row.first404AtMs >= PRUNE_QUARANTINE_AGE_MS
    ) {
      due.push({ id, at: row.first404AtMs });
      continue;
    }
    if (now - row.lastCheckedAtMs < PRUNE_RECHECK_COOLDOWN_MS) continue;
    stale.push({ id, at: row.lastCheckedAtMs });
  }

  due.sort((a, b) => a.at - b.at);
  stale.sort((a, b) => a.at - b.at);

  return [...due.map((d) => d.id), ...never, ...stale.map((s) => s.id)];
}

/**
 * The second-404 requirement (§7c).
 *
 * BOTH halves, as one predicate: the id must have 404'd in THIS session (the
 * Set, which dies with the process) and the row must carry more than one
 * confirmation (the counter, which survives it). One predicate rather than two
 * clauses so that "drop the second-404 requirement" is a single, visible edit.
 */
function hasSecondConfirmationThisSession(row: QuarantineRow): boolean {
  return confirmedAbsentThisSession.has(row.threadId) && row.confirmations >= 2;
}

/** Spend one request against the per-SESSION budget. */
function spendSessionRequest(): boolean {
  if (confirmsSpentThisSession >= PRUNE_CONFIRM_SESSION_CAP) return false;
  confirmsSpentThisSession += 1;
  return true;
}

/**
 * Run the 404 proof over `candidateIds`, then — in `on` only — the quarantine
 * and hard-delete stages.
 *
 * `candidateIds` is the output of the caller's `resolveConfirmableIds`: a
 * nomination list, exclusion-free, so it may well include ids that are already
 * quarantined (that is how a second confirmation is reached).
 *
 * Requests are SERIAL (concurrency 1) and triple-capped: `PRUNE_CONFIRM_CAP`
 * per pass, `PRUNE_CONFIRM_SESSION_CAP` per session, and the 6 h per-id
 * cooldown. `generalLimiter` is 500/IP/15 min, shared with media and with every
 * other member behind the same IP.
 */
export async function runConfirmAndPrune(
  candidateIds: readonly string[],
  ctx: PruneRunContext,
): Promise<PruneRunReport> {
  // §7d — the kill switch, before anything at all: no request, no snapshot, no
  // write, no telemetry.
  if (PRUNE_MODE === 'off') return emptyReport(ctx);

  const report = emptyReport(ctx);
  try {
    await confirmAndPrune(candidateIds, ctx, report);
  } finally {
    emitPassTelemetry(report);
  }
  return report;
}

async function confirmAndPrune(
  candidateIds: readonly string[],
  ctx: PruneRunContext,
  report: PruneRunReport,
): Promise<void> {
  if (candidateIds.length === 0) return;
  if (!ctx.stillValid()) return;

  report.candidates = candidateIds.length;
  report.coverageCachedIds = ctx.cachedIdCount;
  report.retention = ctx.resolveRetention();

  const now = Date.now();
  const ordered = orderCandidates(candidateIds, getQuarantineFactsForIds(candidateIds), now);
  report.coverageDistinctIds = getQuarantineCheckedCount();
  // Everything is inside its cooldown: the pass does nothing at all, the
  // hard-delete stage included. Deliberate — a stage that ran without its own
  // fresh 404 would be deleting on history alone. Recorded on the report so the
  // dry-run telemetry budget is not spent on a pass that asked nothing; since
  // #1042 the cooldown survives a launch, so this is the common case.
  if (ordered.length === 0) {
    report.allInsideCooldown = true;
    return;
  }

  // --- The positive control, once per pass, before any 404 is trusted. ---
  if (ctx.positiveControlId === null) return;
  if (!spendSessionRequest()) {
    report.capped = true;
    return;
  }
  let controlPassed = false;
  try {
    controlPassed = isWellFormedThread(
      await apiGetThread(ctx.positiveControlId, { retryOn429: false }),
    );
  } catch {
    // Anything at all, A 404 INCLUDED: an id the list just served must be
    // there, so its absence means the route — not the thread — is wrong.
    controlPassed = false;
  }
  if (!ctx.stillValid()) return;
  if (!controlPassed) {
    report.positiveControl = 'fail';
    report.otherOutcomes += 1;
    return;
  }
  report.positiveControl = 'pass';

  // --- The confirm loop. ---
  const confirmedNow: string[] = [];
  let spentThisPass = 0;

  for (const id of ordered) {
    if (!ctx.stillValid()) break;
    if (spentThisPass >= PRUNE_CONFIRM_CAP) {
      report.capped = true;
      break;
    }
    if (ctx.isThreadOpen(id)) continue;
    if (!spendSessionRequest()) {
      report.capped = true;
      break;
    }
    spentThisPass += 1;

    let verdict: ConfirmVerdict;
    try {
      // The API function, not `loadThread`: no group key, no replies, no media
      // work. The body is discarded — only the outcome matters.
      verdict = isWellFormedThread(await apiGetThread(id, { retryOn429: false }))
        ? 'live'
        : 'other';
    } catch (e) {
      verdict = classifyFailure(e);
    }

    // After EVERY await. A `false` here ends the loop with no further writes,
    // this id's outcome included.
    if (!ctx.stillValid()) break;
    if (verdict === 'stop') {
      report.errors += 1;
      break;
    }

    // Bookkeeping on every outcome: the cooldown, the ordering and the
    // coverage count all live in this row, and it hides nothing.
    recordThreadCheck({
      threadId: id,
      conversationId: ctx.conversationId,
      outcome: OUTCOME_WORD[verdict],
      nowMs: Date.now(),
    });

    if (verdict === 'live') {
      report.rejected200 += 1;
      ctx.onCandidateLive(id);
      // Permitted in dry-run too: un-hiding is never destructive, and a build
      // that drops back from `on` must still be able to restore.
      report.restoredIds.push(...unquarantineThreads([id]));
    } else if (verdict === 'absent') {
      report.confirmed404 += 1;
      confirmedAbsentThisSession.add(id);
      confirmedNow.push(id);
    } else {
      report.otherOutcomes += 1;
    }
  }

  report.coverageDistinctIds = getQuarantineCheckedCount();

  // RE-ASKED HERE, not inherited from the loop. The loop can leave by four
  // doors — it ran out of ids, `stillValid()` went false, a `'stop'` verdict
  // ended it, or a cap did — and only the first means "carry on". The two
  // stages below are the ones that write, so the world is re-checked after the
  // loop's last await before either of them runs: a pass whose orbit was
  // dissolved, whose member changed or which the screen suspended mid-loop
  // hides nothing and deletes nothing.
  if (!ctx.stillValid()) return;

  // ============================================================
  // §7d — THE ONE MODE GATE, immediately before the first destructive
  // mutation. Everything above is the measured path; everything below is what
  // `dry-run` does not do. The only writes dry-run has made are the
  // bookkeeping rows and the restorative unquarantine above.
  // ============================================================
  if (PRUNE_MODE !== 'on') return;

  // --- §7b: quarantine. Hide nothing whose proof did not reach disk. ---
  const hidden: string[] = [];
  for (const id of confirmedNow) {
    // P7, re-asked at HIDE time: an id confirmed absent early in the loop can
    // have been opened since (a deep link, a push tap, a stacked detail), and
    // hiding a thread out from under the screen looking at it is the one
    // visible harm a hide can do. It stays nominated and the next pass, with
    // its own fresh 404, can hide it once it is closed.
    if (ctx.isThreadOpen(id)) continue;
    if (quarantineThread({ threadId: id, conversationId: ctx.conversationId, nowMs: Date.now() })) {
      hidden.push(id);
    }
  }

  // --- §7c: the hard-delete gate. ---
  const deleted = await hardDelete(ctx, report);

  // The hide is ONE narrow store purge per pass — entity, conversation list
  // and `activeThreadId` only, so replies, the reply index, the read watermark
  // and every media row survive a hide. It never touches paging state: a hide
  // is not a page, and the walk must keep paging as if nothing happened.
  const deletedSet = new Set(deleted);
  report.hiddenIds = hidden.filter((id) => !deletedSet.has(id));
  if (report.hiddenIds.length > 0) {
    useAppStore.getState().purgeThreads(ctx.conversationId, report.hiddenIds, 'narrow');
  }
}

/**
 * §7c — the gate, then the removal.
 *
 * Every clause has to hold, and the three that are not in the SQL read are
 * re-asked HERE rather than inherited from nomination time:
 *  - `getDueForHardDelete` supplies `first_404_at_ms < SESSION_STARTED_AT` and
 *    the `PRUNE_QUARANTINE_AGE_MS` window, and fails CLOSED;
 *  - the row must belong to the orbit whose pass is running;
 *  - {@link hasSecondConfirmationThisSession} — a second 404, in this session;
 *  - `ctx.stillConfirmable` — the full P1-P10 conjunction, now;
 *  - `ctx.resolveRetention` — P10, now, because a saved `'teardown'` is the one
 *    stale value that could destroy media a retention orbit still keeps.
 */
async function hardDelete(ctx: PruneRunContext, report: PruneRunReport): Promise<string[]> {
  const dueIds = getDueForHardDelete({
    now: Date.now(),
    sessionStartedAt,
    minAgeMs: PRUNE_QUARANTINE_AGE_MS,
  })
    .filter((row) => row.conversationId === ctx.conversationId)
    .filter((row) => hasSecondConfirmationThisSession(row))
    .map((row) => row.threadId);

  if (dueIds.length === 0) return [];
  if (!ctx.stillValid()) return [];

  const answered = await ctx.stillConfirmable(dueIds);
  if (!ctx.stillValid()) return [];

  // Intersected, so a widened answer cannot add an id the gate never cleared.
  const dueSet = new Set(dueIds);
  const target = [...new Set(answered)].filter((id) => dueSet.has(id));
  if (target.length === 0) return [];

  const retention = ctx.resolveRetention();
  report.retention = retention;

  const result = await removeThreadsLocally(ctx.conversationId, target, {
    media: retention,
    stillValid: () => ctx.stillValid(),
    isThreadOpen: (id) => ctx.isThreadOpen(id),
  });

  report.deletedIds = result.removed;
  report.mediaIds = result.mediaIds;
  report.threadsRemoved = result.threads;
  report.repliesRemoved = result.replies;

  // The evidence outlived its thread on purpose (no FK on `thread_id`); now
  // that the row is gone it protects nothing, so it goes too.
  if (result.removed.length > 0) deleteQuarantineRows(result.removed);

  return result.removed;
}

// ============================================================
// §6 + §7d — telemetry. COUNTS ONLY.
// ============================================================

/**
 * Over this many threads in one pass, leave a field trace (§6).
 *
 * A TRIPWIRE, not a live signal: because every hard delete needs its own second
 * 404, a pass cannot exceed `PRUNE_CONFIRM_CAP` (50) and a session cannot
 * exceed `PRUNE_CONFIRM_SESSION_CAP` (100), so nothing that goes through the
 * confirm stage can reach 500. It stays because the reverse is what it is
 * guarding: a future caller that reaches `removeThreadsLocally` through some
 * other path, or a cap that is raised without this being revisited, would show
 * up in the field instead of silently. Exported so a test can state that
 * relationship rather than leaving it as unexplained dead code.
 */
export const PRUNE_OVER_THRESHOLD = 500;

function emitPassTelemetry(report: PruneRunReport): void {
  if (report.candidates === 0) return;

  if (PRUNE_MODE === 'on') {
    if (report.deletedIds.length === 0) return;
    Sentry.addBreadcrumb({
      category: 'thread-list',
      message: 'local thread prune',
      level: 'info',
      data: {
        threads: report.threadsRemoved,
        replies: report.repliesRemoved,
        media: report.mediaIds.length,
        complete: report.complete,
        retention: report.retention,
      },
    });

    if (report.deletedIds.length > PRUNE_OVER_THRESHOLD && !overThresholdMessageSent) {
      overThresholdMessageSent = true;
      Sentry.captureMessage('thread prune over threshold', {
        level: 'warning',
        tags: { feature: 'thread-prune' },
        extra: {
          threads: report.threadsRemoved,
          replies: report.repliesRemoved,
          media: report.mediaIds.length,
          retention: report.retention,
        },
      });
    }
    return;
  }

  // dry-run. Budgeted, because the whole point is a few samples per session.
  //
  // A pass that issued NO REQUEST does not spend the budget. With the cooldown
  // surviving launches (#1042), a pass whose candidates are all inside the 6 h
  // window is the steady state, and three of them early in a session would
  // crowd out the passes that actually measured something — the opposite of
  // what the dry-run exists for. Capped passes and passes with no positive
  // control id still report: both are anomalies worth a sample. See
  // `allInsideCooldown` on why this is not inferred from the counters.
  if (report.allInsideCooldown) return;
  if (dryRunReportsSent >= 3) return;
  dryRunReportsSent += 1;
  Sentry.captureMessage('thread prune dry-run', {
    level: 'info',
    tags: { feature: 'thread-prune' },
    extra: {
      candidates: report.candidates,
      confirmed404: report.confirmed404,
      rejected200: report.rejected200,
      otherOutcomes: report.otherOutcomes,
      errors: report.errors,
      capped: report.capped,
      positiveControl: report.positiveControl,
      // CUMULATIVE across launches since the last wipe, key recovery or orbit
      // dissolve — bootstrap's `dry-run` reversal keeps these rows (#1042) —
      // while `confirmed404` / `rejected200` / `errors` above are per PASS. So
      // their ratio is NOT a false-positive rate, and `last_outcome` cannot
      // stand in as a cumulative count either: a later check overwrites it.
      // Controlled coverage is summed over the `positiveControl: 'pass'`
      // reports (#1043); this number is only ever an upper bound on it.
      coverageDistinctIds: report.coverageDistinctIds,
      coverageCachedIds: report.coverageCachedIds,
      retention: report.retention,
      complete: report.complete,
    },
  });
}

// ============================================================
// The smoke hook
// ============================================================

/**
 * Quarantine one thread by hand, for Smoke B's restore leg.
 *
 * `__DEV__`-ONLY, and guarded on the first line so the whole body is dead code
 * a Release bundle drops: this writes a quarantine row and hides a row with no
 * 404 behind it, which no shipped build may ever do.
 *
 * Smoke B calls it over the CDP console on a LIVE thread, watches the row
 * vanish, then reopens the orbit and watches the 200 — or the list page serving
 * the id — bring it back with its replies and media.
 *
 * @returns whether the row was persisted (and therefore hidden).
 */
export function quarantineForTest(threadId: string, conversationId: string): boolean {
  if (!__DEV__) return false;
  const persisted = quarantineThread({ threadId, conversationId, nowMs: Date.now() });
  if (persisted) {
    useAppStore.getState().purgeThreads(conversationId, [threadId], 'narrow');
  }
  return persisted;
}
