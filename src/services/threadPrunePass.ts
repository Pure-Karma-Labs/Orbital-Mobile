/**
 * The local thread prune's PASS BOOKKEEPING and its decision conjunction
 * (#923 §1-§3).
 *
 * NOTHING IN THIS MODULE DESTROYS ANYTHING. Its output is a list of
 * CANDIDATES FOR CONFIRMATION — ids the local evidence says the server no
 * longer has. Every one of them still has to survive §7a's per-thread 404
 * proof, §7b's quarantine and §7c's age + second-404 gate before a single row
 * is touched. The names here say `candidate` and `confirmable` for exactly
 * that reason: a reader who finds a "delete list" in this file has
 * misunderstood it.
 *
 * A PASS IS AN EPOCH. State is keyed by `(conversationId, epoch)`, where the
 * epoch is `threadListWalk`'s own generation counter (unique per
 * `openWalk`/`reopenWalk`, never re-issued), and every read re-validates it
 * with `isWalkCurrent`. A pass therefore self-invalidates the moment the walk
 * it was reasoning about is replaced, and no stale page can feed it.
 *
 * IMPORT DISCIPLINE. `threadListWalk`, the store, the two repositories,
 * `blockedUsersSync`, `mountedThreadDetails` and `config/pruneMode` — and
 * NOTHING ELSE. In particular never `threadService`, which imports this
 * module: the orbit gate is an INPUT here (`PruneGate`), supplied by the
 * caller at arm time and re-read live at nomination time.
 *
 * EVERY DOUBT RESOLVES TO DO-NOTHING. No pass, a moved epoch, a different
 * user, a moved blocked generation, a failed blocked read, an unknown gate, an
 * unknown retention, a mounted screen, an unsynced row, a page that was never
 * served — each of them yields an empty candidate list, not a smaller safety
 * margin.
 */

import { PRUNE_RANGE_MARGIN_MS } from '../config/pruneMode';
import { getThreadIdsWithUnsyncedReplies } from '../database/repositories/replyRepository';
import type { ThreadPruneFacts } from '../database/repositories/threadRepository';
import { useAppStore } from '../stores/useAppStore';
import { isValidTimestamp } from '../utils/threadActivity';
import { fetchServerBlockedIds } from './blockedUsersSync';
import { isThreadMounted } from './mountedThreadDetails';
import { isWalkCurrent, peekWalk } from './threadListWalk';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * P1's answer, as an INPUT.
 *
 * Structurally identical to `threadService`'s `ConversationGate`, and
 * deliberately re-declared rather than imported: this module must not depend
 * on `threadService` in any form. `'not-orbit'` (a DM — a DM thread row IS a
 * message) and `'unknown'` (no conversation row yet, e.g. a cold-start deep
 * link) never nominate anything.
 */
export type PruneGate = 'orbit' | 'not-orbit' | 'unknown';

/**
 * What §7c may do with a nominated thread's MEDIA. The thread and its replies
 * go either way; a retention orbit is exactly where stale rows accumulate.
 *
 * Only an explicit server `null` licenses a teardown — see
 * {@link resolvePruneRetention}.
 */
export type PruneRetention = 'keep' | 'teardown';

/** One conversation's pruning pass. See the module docstring. */
export interface PrunePass {
  readonly conversationId: string;
  /** The walk generation this pass reasons about. */
  readonly epoch: number;
  /** The arm-time gate. Always `'orbit'` — a pass is not armed otherwise. */
  readonly gate: 'orbit';
  /**
   * IDS ONLY, snapshotted BEFORE the head request went out (P2).
   *
   * A row cached after the snapshot cannot be a candidate: the pass has no
   * evidence about whether the server served it.
   */
  readonly candidateIds: Set<string>;
  /**
   * RAW server ids — the head page plus every APPLIED page (P5).
   *
   * Raw, never the mapped/decrypted ids, so a row that failed to decrypt (a
   * pending rewrap) still shields its own thread.
   */
  readonly seen: Set<string>;
  /** A VALIDATED `hasMore === false` was seen on a walk page or the head. */
  complete: boolean;
  /** The MINIMUM `createdAt` any applied page served, in epoch ms. */
  lowestServedCreatedAt: number | null;
  /** The MAXIMUM `createdAt` any applied page served, in epoch ms. */
  highestServedCreatedAt: number | null;
  /** `blockedUsersGeneration` at arm time (P6a). */
  readonly blockedGeneration: number;
  /** A server blocked-list read that SUCCEEDED at or after the arm (P6b). */
  blockedServerIds: Set<string> | null;
  /** Attempts spent on that read; at most {@link PRUNE_BLOCKED_READ_ATTEMPTS}. */
  blockedReadAttempts: number;
  /** Resolved at arm; re-resolved at hard-delete time (P10). */
  readonly retention: PruneRetention;
  /** Snapshotted at arm. A mismatch after any await VOIDS the pass. */
  readonly userId: string;
  /** §7a's per-pass 404-proof counter. The cap itself is §7a's business. */
  confirmsSpent: number;
  /** Set `false` immediately before the entry is dropped. */
  valid: boolean;
}

/** A read-only view of a pass, for callers and tests. */
export interface PrunePassView {
  readonly epoch: number;
  readonly gate: 'orbit';
  readonly candidateIds: ReadonlySet<string>;
  readonly seen: ReadonlySet<string>;
  readonly complete: boolean;
  readonly lowestServedCreatedAt: number | null;
  readonly highestServedCreatedAt: number | null;
  readonly blockedGeneration: number;
  readonly blockedServerIds: ReadonlySet<string> | null;
  readonly blockedReadAttempts: number;
  readonly retention: PruneRetention;
  readonly userId: string;
  readonly confirmsSpent: number;
  readonly valid: boolean;
}

/** Everything the caller has to capture BEFORE its head request goes out. */
export interface ArmPrunePassInput {
  /** The epoch `openWalk` just created. */
  epoch: number;
  /** P1, read before the fetch. Anything but `'orbit'` arms no pass. */
  gate: PruneGate;
  /** The signed-in user id at capture time (P6/userId snapshot). */
  userId: string | null;
  /** Every thread id cached for this conversation BEFORE the fetch (P2). */
  candidateIds: readonly string[];
  /** The RAW ids the head page served (P5's seed). */
  headRawIds: readonly string[];
  /** The head page's `hasMore === false` (P8a). */
  complete: boolean;
  /** `blockedUsersGeneration` before the fetch (P6a). */
  blockedGeneration: number;
  /** P10, resolved before the fetch — see {@link resolvePruneRetention}. */
  retention: PruneRetention;
}

/** What one page teaches a pass. See §1's event table. */
export interface PrunePassPageNote {
  /** RAW server ids on the page. */
  rawIds: readonly string[];
  /**
   * `true` only for a page whose own `hasMore` was `false` AND whose coverage
   * is the `created_desc` walk — i.e. the head page that replaced the list, or
   * an applied walk page. A MERGE head (`refreshWalk`) must leave this absent:
   * its `hasMore` describes the `activity_desc` head, not the walk.
   */
  complete?: boolean;
  /** The page's MINIMUM mapped `createdAt`, or `null`/absent to leave the bound. */
  lowestCreatedAt?: number | null;
  /** The page's MAXIMUM mapped `createdAt`, or `null`/absent to leave the bound. */
  highestCreatedAt?: number | null;
}

// ---------------------------------------------------------------------------
// Constants and state
// ---------------------------------------------------------------------------

/**
 * How many times one pass may ask the server for the blocked list (P6b).
 *
 * Two: one retry covers a transient failure, and the cap keeps a refresh loop
 * from turning the veto read into traffic of its own. A third attempt would
 * buy nothing — a read that failed twice is a read the pass must treat as
 * absent, which already means "no candidates".
 */
export const PRUNE_BLOCKED_READ_ATTEMPTS = 2;

/** conversationId -> its pass. Process-local, never persisted. */
const passes = new Map<string, PrunePass>();

function storeState() {
  return useAppStore.getState();
}

// ---------------------------------------------------------------------------
// P10 — retention
// ---------------------------------------------------------------------------

/**
 * P10: may §7c tear this orbit's media down?
 *
 * A FUNCTION, not a value frozen at arm time, because §7c re-evaluates it at
 * the moment of deletion — a group list that landed mid-pass can turn a
 * teardown orbit into a retention one, and the newer answer always wins.
 *
 * After §0b the three states are unambiguous:
 * - `null` — the server says this orbit has NO retention sweep, so nothing
 *   upstream will ever delete the media and a local teardown is the only
 *   reaper: `'teardown'`;
 * - `number` — the server's own sweep owns the lifetime, and it keeps media
 *   downloadable past the thread: `'keep'`;
 * - `undefined` (not loaded, or a rehydrated row `sanitizePersistedConversations`
 *   stripped) — UNKNOWN, and an unknown retention keeps media;
 * - no conversation row at all — also unknown: `'keep'`.
 */
export function resolvePruneRetention(conversationId: string): PruneRetention {
  const conversation = storeState().conversations[conversationId];
  if (conversation === undefined) return 'keep';
  return conversation.contentRetentionDays === null ? 'teardown' : 'keep';
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/**
 * Arm a pass for a walk that has just REPLACED the list.
 *
 * THE ARM CONTRACT: a pass may only be armed on a walk whose cursor is `null`.
 * P8 turns "this thread is newer than the oldest row we were served" into "the
 * server would have served it" only if the `created_desc` coverage is a PREFIX
 * FROM THE TOP of the list. A walk resumed from a saved cursor has no such
 * prefix, so a future "resume paging" feature must fail loudly here rather
 * than quietly widen what the range proof licenses:
 * - in `__DEV__` it THROWS;
 * - in every build it arms NO pass, so the worst case in production is that
 *   nothing is ever nominated.
 *
 * Returns whether a pass was armed. Any previous pass for the conversation is
 * dropped either way: a head page that replaced the list also replaced every
 * premise the old pass was reasoning from.
 */
export function armPrunePass(conversationId: string, input: ArmPrunePassInput): boolean {
  voidPrunePass(conversationId);

  // The walk the caller claims to have just opened must be the current one.
  if (!isWalkCurrent(conversationId, input.epoch)) return false;

  const snapshot = peekWalk(conversationId);
  if (snapshot === null) return false;
  if (snapshot.hasCursor) {
    if (__DEV__) {
      throw new Error(
        '[threadPrunePass] armPrunePass on a cursor-bearing walk: the range ' +
          'proof requires coverage that is a prefix from the top of the list',
      );
    }
    return false;
  }

  // P1 at arm time. `'unknown'` is as fatal as `'not-orbit'`.
  if (input.gate !== 'orbit') return false;

  // The pass compares this on the way out of every await; it cannot do that
  // against a null.
  if (input.userId === null || input.userId === '') return false;

  passes.set(conversationId, {
    conversationId,
    epoch: input.epoch,
    gate: 'orbit',
    candidateIds: new Set(input.candidateIds),
    seen: new Set(input.headRawIds),
    complete: input.complete,
    lowestServedCreatedAt: null,
    highestServedCreatedAt: null,
    blockedGeneration: input.blockedGeneration,
    blockedServerIds: null,
    blockedReadAttempts: 0,
    retention: input.retention,
    userId: input.userId,
    confirmsSpent: 0,
    valid: true,
  });
  return true;
}

/**
 * Teach the pass what a page served. See §1's event table for who calls this
 * with what.
 *
 * A note whose epoch no longer matches VOIDS the pass instead of being
 * ignored: a page from a superseded walk means the premises moved, and the
 * conservative reading of "I cannot tell what this describes" is to stop.
 */
export function notePassPage(conversationId: string, note: PrunePassPageNote): void {
  const pass = passes.get(conversationId);
  if (pass === undefined) return;
  if (!pass.valid || !isWalkCurrent(conversationId, pass.epoch)) {
    voidPrunePass(conversationId);
    return;
  }

  for (const id of note.rawIds) {
    if (typeof id === 'string' && id !== '') pass.seen.add(id);
  }

  // Only an EXPLICIT `true` completes a pass. A merge head omits the field,
  // and an absent field must never read as "the list ended".
  if (note.complete === true) pass.complete = true;

  // The bounds ACCUMULATE: min and max across every page this pass applied,
  // which is the pass's true coverage (the walk is contiguous downward from
  // the head, so the union of its pages reaches the overall minimum). An
  // assignment instead of a min would let a page that reports a HIGHER
  // minimum — an unsorted page, or one computed from the wrong row — move a
  // bound that only ever has the right to descend.
  if (isValidTimestamp(note.lowestCreatedAt)) {
    pass.lowestServedCreatedAt =
      pass.lowestServedCreatedAt === null
        ? note.lowestCreatedAt
        : Math.min(pass.lowestServedCreatedAt, note.lowestCreatedAt);
  }
  if (isValidTimestamp(note.highestCreatedAt)) {
    pass.highestServedCreatedAt =
      pass.highestServedCreatedAt === null
        ? note.highestCreatedAt
        : Math.max(pass.highestServedCreatedAt, note.highestCreatedAt);
  }
}

/**
 * Drop this conversation's pass.
 *
 * Called on a discarded page (#906 blocked change, or a superseded walk), on
 * an `INVALID_CURSOR` stop, when the member leaves the list, and from every
 * mismatch this module detects.
 *
 * `valid` is flipped before the entry is dropped so that a read holding the
 * pass OBJECT — `ensurePassBlockedIds` across its await — sees it as dead
 * rather than merely absent from the map. It is not a signal to anything
 * outside this module: {@link peekPrunePass} copies the flag by value, so a
 * view taken earlier keeps reading `true`, and the question "is this pass
 * still alive?" has exactly one answer, a fresh `peekPrunePass` (or
 * {@link revalidatePass}).
 */
export function voidPrunePass(conversationId: string): void {
  const pass = passes.get(conversationId);
  if (pass !== undefined) pass.valid = false;
  passes.delete(conversationId);
}

/** Drop every pass (local wipe, key recovery, account switch). */
export function clearPrunePasses(): void {
  for (const pass of passes.values()) pass.valid = false;
  passes.clear();
}

/**
 * A read-only view of one pass, or `null`.
 *
 * The scalars are COPIES; the three Sets are the pass's own LIVE sets, exposed
 * as `ReadonlySet` so a caller cannot write through them. That is deliberate:
 * `candidateIds` can hold every cached id in a 10k-thread orbit, and this
 * function exists for synchronous reads (telemetry counts, tests, §7a's
 * budget), not for state a caller keeps. A view must therefore never be held
 * across an await — ask again, which is also the only way to learn that the
 * pass has since been voided.
 */
export function peekPrunePass(conversationId: string): PrunePassView | null {
  const pass = passes.get(conversationId);
  if (pass === undefined) return null;
  return {
    epoch: pass.epoch,
    gate: pass.gate,
    candidateIds: pass.candidateIds,
    seen: pass.seen,
    complete: pass.complete,
    lowestServedCreatedAt: pass.lowestServedCreatedAt,
    highestServedCreatedAt: pass.highestServedCreatedAt,
    blockedGeneration: pass.blockedGeneration,
    blockedServerIds: pass.blockedServerIds,
    blockedReadAttempts: pass.blockedReadAttempts,
    retention: pass.retention,
    userId: pass.userId,
    confirmsSpent: pass.confirmsSpent,
    valid: pass.valid,
  };
}

/**
 * Re-validate a pass that is mid-flight, and VOID it on anything that moved.
 *
 * This is the check §7a's confirmation loop runs after EVERY await (together
 * with its own `mountedThreadDetails` and suspended-flag reads): the walk
 * epoch, the signed-in user, the blocked generation, and the live gate. A
 * `false` here means "stop the loop", and in every case but a non-orbit gate
 * the pass is gone as well.
 *
 * The gate alone does not void: a conversations reload can momentarily answer
 * `'unknown'`, and the recoverable direction is to refuse this pass's work
 * rather than to discard premises that are still sound.
 */
export function revalidatePass(conversationId: string, gate: PruneGate): boolean {
  const pass = passes.get(conversationId);
  if (pass === undefined) return false;
  if (!pass.valid || !isWalkCurrent(conversationId, pass.epoch)) {
    voidPrunePass(conversationId);
    return false;
  }

  const state = storeState();
  if (state.userId !== pass.userId || state.blockedUsersGeneration !== pass.blockedGeneration) {
    voidPrunePass(conversationId);
    return false;
  }

  return gate === 'orbit';
}

/**
 * Record that §7a spent one 404 proof on this pass. Returns the new count.
 *
 * The COUNTER lives with the pass because the pass is what it is scoped to;
 * the CAP (`PRUNE_CONFIRM_CAP`) is enforced by the confirmation loop that
 * reads this.
 */
export function recordPassConfirm(conversationId: string): number {
  const pass = passes.get(conversationId);
  if (pass === undefined) return 0;
  pass.confirmsSpent += 1;
  return pass.confirmsSpent;
}

/**
 * Forget candidate ids — IDEMPOTENCE, not a deletion.
 *
 * §7a calls it for every id it resolved (confirmed absent, or proven alive by
 * a 200), so the next page of the same pass re-asks about new ids instead of
 * the same slice. An id removed here can never be nominated again by this
 * pass; the next `openWalk` snapshots the cache afresh.
 */
export function forgetPassCandidates(conversationId: string, ids: readonly string[]): void {
  const pass = passes.get(conversationId);
  if (pass === undefined) return;
  for (const id of ids) pass.candidateIds.delete(id);
}

// ---------------------------------------------------------------------------
// P6b — the blocked-list read
// ---------------------------------------------------------------------------

/**
 * The server's blocked list for this pass: read LAZILY, cached, and capped.
 *
 * WHY IT EXISTS. `blockedUserIds` in the store is hydrated at login, cold
 * start and key recovery only, fire-and-forget, with no in-session sync. The
 * server filters a blocked author's threads out of the list it serves. So
 * without this read, a block made on ANOTHER install looks exactly like a
 * deletion: the rows are cached locally, the server stops serving them, and
 * the conjunction would nominate every one of them.
 *
 * Contract:
 * - LAZY — nothing in this module calls it; §7a issues it only once the cheap
 *   set predicates have already produced a non-empty candidate list, so a
 *   healthy orbit makes no request at all;
 * - CACHED on the pass — one read per pass, however many pages that pass
 *   covers;
 * - at most {@link PRUNE_BLOCKED_READ_ATTEMPTS} attempts, counted BEFORE the
 *   request so a throw cannot buy a free retry;
 * - a failed or absent read returns `null`, and `null` means NO CANDIDATES
 *   (see {@link resolveConfirmableIds}) — never "nothing is blocked";
 * - `userId` and the blocked generation are re-checked AFTER the await, and a
 *   mismatch voids the pass. A block that landed while this very read was in
 *   flight is the case that matters: the list the pass reasoned about was
 *   built under the old filter.
 */
export async function ensurePassBlockedIds(conversationId: string): Promise<Set<string> | null> {
  const pass = passes.get(conversationId);
  if (pass === undefined) return null;
  if (!pass.valid || !isWalkCurrent(conversationId, pass.epoch)) {
    voidPrunePass(conversationId);
    return null;
  }
  if (pass.blockedServerIds !== null) return pass.blockedServerIds;
  if (pass.blockedReadAttempts >= PRUNE_BLOCKED_READ_ATTEMPTS) return null;

  pass.blockedReadAttempts += 1;

  let serverIds: Set<string> | null = null;
  try {
    serverIds = await fetchServerBlockedIds();
  } catch {
    // Deliberately no detail: a failure is a VETO, and the id-free counts the
    // read's own owner already warns are the whole diagnostic.
    serverIds = null;
  }

  // Post-await re-checks, in the order that makes the cheapest one first.
  const after = passes.get(conversationId);
  if (after === undefined || after !== pass || !pass.valid) return null;
  if (!isWalkCurrent(conversationId, pass.epoch)) {
    voidPrunePass(conversationId);
    return null;
  }
  const state = storeState();
  if (state.userId !== pass.userId || state.blockedUsersGeneration !== pass.blockedGeneration) {
    voidPrunePass(conversationId);
    return null;
  }

  if (serverIds === null) return null;
  pass.blockedServerIds = serverIds;
  return serverIds;
}

// ---------------------------------------------------------------------------
// The conjunction
// ---------------------------------------------------------------------------

/**
 * The SYNC SUBSET of the conjunction: P2, P5 and P7, over the arm-time
 * snapshot.
 *
 * This is the cheap gate that decides whether the pass does any work at all —
 * set membership and two scalar reads, no DB statement and no request. §7a
 * calls it first and RETURNS when it is empty, which is the common case for a
 * healthy orbit: the expensive legs (fact hydration, the blocked read, the 404
 * proofs) never run.
 *
 * P1 is covered at this point by the arm contract (a pass exists only for an
 * orbit); P1 is re-read live in {@link resolveConfirmableIds}.
 */
export function selectPruneCandidates(conversationId: string): string[] {
  const pass = passes.get(conversationId);
  if (pass === undefined) return [];
  if (!pass.valid || !isWalkCurrent(conversationId, pass.epoch)) {
    voidPrunePass(conversationId);
    return [];
  }

  const state = storeState();
  // P6a and the userId snapshot, synchronously: the generation may have moved
  // between the arm and now even with no await in between (a block is a
  // synchronous optimistic store write).
  if (state.userId !== pass.userId || state.blockedUsersGeneration !== pass.blockedGeneration) {
    voidPrunePass(conversationId);
    return [];
  }

  const out: string[] = [];
  for (const id of pass.candidateIds) {
    if (pass.seen.has(id)) continue; // P5
    if (id === state.activeThreadId) continue; // P7 (backup guard)
    if (isThreadMounted(id)) continue; // P7 (primary guard)
    out.push(id);
  }
  return out;
}

/**
 * THE FULL P1-P10 CONJUNCTION. Returns CANDIDATES FOR CONFIRMATION.
 *
 * Its output is §7a's input and nothing else: every id here still has to earn
 * a 404, a quarantine and an age gate before anything is destroyed. It is also
 * where the mutation matrix lives — each clause below is flipped in
 * Verification 5 and must fail a named test.
 *
 * @param facts    `getThreadPruneFacts` rows for (at most) the
 *                 {@link selectPruneCandidates} output. Unknown ids are simply
 *                 absent from it, and an absent row is NOT a candidate.
 * @param serverBlockedIds  the result of {@link ensurePassBlockedIds}; `null`
 *                 (failed or absent read) yields no candidates.
 * @param gate     P1, re-read LIVE now — never the arm-time value.
 */
export function resolveConfirmableIds(
  conversationId: string,
  facts: readonly ThreadPruneFacts[],
  serverBlockedIds: ReadonlySet<string> | null,
  gate: PruneGate,
): string[] {
  const pass = passes.get(conversationId);
  if (pass === undefined) return [];
  if (!pass.valid || !isWalkCurrent(conversationId, pass.epoch)) {
    voidPrunePass(conversationId);
    return [];
  }

  // P1, live. A conversation that stopped being an orbit — or that cannot be
  // resolved at all — nominates nothing.
  if (gate !== 'orbit') return [];

  const state = storeState();
  // P6a. Also the userId snapshot: a pass that outlived its session must not
  // reason about another account's cache.
  if (state.userId !== pass.userId || state.blockedUsersGeneration !== pass.blockedGeneration) {
    voidPrunePass(conversationId);
    return [];
  }

  // P6b's precondition: a read that SUCCEEDED at or after the arm. Both halves
  // are required — the caller's argument and the pass's own cache — so neither
  // a caller that forgot the read nor one that invented an empty Set can slip
  // past the veto.
  if (serverBlockedIds === null || pass.blockedServerIds === null) return [];
  const blocked = new Set<string>([
    ...state.blockedUserIds,
    ...serverBlockedIds,
    ...pass.blockedServerIds,
  ]);

  // P8's premise: the pass itself has to be sound before any row-level range
  // reasoning means anything.
  const rangeProven = pass.complete;

  const survivors: string[] = [];
  const seenCandidates = new Set<string>();
  for (const fact of facts) {
    const id = fact.id;
    if (seenCandidates.has(id)) continue;

    // P2 — cached BEFORE the pass started.
    if (!pass.candidateIds.has(id)) continue;
    // P5 — absent from every RAW id the pass saw.
    if (pass.seen.has(id)) continue;
    // P7 — not open, registry first, `activeThreadId` as the backup.
    if (isThreadMounted(id) || id === state.activeThreadId) continue;
    // P3 — the DB row is synced, and a live store entity does not disagree.
    if (fact.syncStatus !== 'synced') continue;
    const entity = state.threads[id];
    if (entity !== undefined && entity.syncStatus !== 'synced') continue;
    // P4 — a timestamp we are willing to reason about at all.
    if (!isValidTimestamp(fact.createdAt)) continue;
    // P6b — the author is blocked nowhere, locally or on the server.
    if (blocked.has(fact.authorId)) continue;
    // P8 — the range proof.
    if (!rangeProven && !isWithinServedRange(pass, fact.createdAt)) continue;

    seenCandidates.add(id);
    survivors.push(id);
  }

  if (survivors.length === 0) return [];

  // P9 — one set query over the survivors only (normally an empty list, so
  // normally no statement at all). An offline reply is plaintext that can
  // never be re-created and can never send, so a stale thread row is the
  // recoverable direction.
  const shielded = new Set(getThreadIdsWithUnsyncedReplies(survivors));
  return shielded.size === 0 ? survivors : survivors.filter((id) => !shielded.has(id));
}

/**
 * P8b: is this `createdAt` inside the range the pass PROVABLY covered?
 *
 * Lower bound, STRICT: the server's keyset is the tuple `(KEY, t.id)`, so a
 * candidate whose key EQUALS the page boundary with a lower id was never
 * covered. `PRUNE_RANGE_MARGIN_MS` (12 h + 1 s) converts the served
 * `LEAST(KEY, created_at)` minimum into a `created_at` bound — see the
 * constant's own derivation — and the extra second absorbs µs-to-ms truncation
 * of both operands, which would otherwise soften that strictness.
 *
 * Upper fence: a `createdAt` ABOVE everything the pass was served (a
 * device-clock future row, or a junk value that survived P4) would clear the
 * lower bound vacuously. Without this clause the "proof" would be "it is newer
 * than the oldest row we saw", which every future timestamp satisfies.
 */
function isWithinServedRange(pass: PrunePass, createdAt: number): boolean {
  const lowest = pass.lowestServedCreatedAt;
  const highest = pass.highestServedCreatedAt;
  if (lowest === null || highest === null) return false;
  return createdAt > lowest + PRUNE_RANGE_MARGIN_MS && createdAt <= highest + PRUNE_RANGE_MARGIN_MS;
}
