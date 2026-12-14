import type { StateCreator } from 'zustand';
import { maxTimestamp } from '../../utils/threadActivity';
import type {
  AppState,
  Reply,
  SyncStatus,
  Thread,
  ThreadListPagingState,
  ThreadPurgeTreatment,
  ThreadsSlice,
  ThreadsState,
} from '../../types/store';

/**
 * Thread recency never goes backwards BY ACCIDENT (#883), and goes backwards
 * ON PURPOSE only when a caller says the value is authoritative (#897).
 *
 * `lastReplyAt` is the only field a write may LOWER by accident: `loadThread`,
 * `loadThreadsForGroup`, the WS handlers and own-reply confirmation all build a
 * fresh Thread from one server payload, and any payload that omits the field
 * (or predates a reply) would otherwise erase a known-newer value and drop the
 * row back down the activity order.
 *
 * Enforcing it HERE — at the single mutation boundary — covers all of those
 * callers at once, instead of four call sites that each have to remember.
 * `maxTimestamp` drops non-finite operands on both sides, so a NaN already in
 * the store is healed by the next server value and a NaN in the payload can
 * never latch (it never returns NaN).
 *
 * `replyCount` is deliberately NOT merged: it is server-authoritative and must
 * be allowed to go down (an admin takedown).
 *
 * THE BYPASS (#897). Since Backend #306 `last_reply_at` and `reply_count` are
 * PER-VIEWER and block-filtered, so a block legitimately LOWERS a thread's
 * recency: the reply that lifted it is no longer counted for this viewer. A
 * never-lower merge pinned the thread at that slot forever while its count
 * dropped, so the two disagreed. `authoritativeRecency: true` takes the
 * incoming value as-is (still through `maxTimestamp`, so NaN/Infinity are
 * healed to `null`). Only `threadService` sets it, and only after
 * `reconcileServerRecency` has checked a pre-request snapshot — this slice
 * cannot tell a server lowering apart from a WS reply that landed mid-request,
 * and the service can. The same mechanism retires the #883 accepted-divergence
 * note about a takedown of a thread's newest reply: the next list load now
 * lowers the slot to match the count.
 */
function resolveRecency(
  incoming: Thread,
  existing: Thread | undefined,
  authoritative: boolean,
): Thread {
  const resolved = authoritative
    ? maxTimestamp(incoming.lastReplyAt, null)
    : maxTimestamp(existing?.lastReplyAt, incoming.lastReplyAt);
  return resolved === incoming.lastReplyAt ? incoming : { ...incoming, lastReplyAt: resolved };
}

/**
 * Does a paging slot say exactly what the one already stored says?
 *
 * The walk commits on EVERY transition, and most of them change nothing a
 * footer renders: a head refresh of an idle walk re-states the same four
 * values, and a fresh object there is a changed reference for
 * `useThreadListPagingState`, so both list screens re-render for nothing.
 *
 * Field by field rather than a generic deep compare: the slot is a flat record
 * of primitives by contract (the opaque cursor is deliberately not in it). The
 * fields come from {@link PAGING_STATE_KEYS}, a `Record` over every key of
 * {@link ThreadListPagingState}, so a field added to the type without being
 * added there is a compile error in this file. A hand-written list would
 * instead treat the new field as always equal and silently swallow its updates.
 */
const PAGING_STATE_KEYS: Record<keyof ThreadListPagingState, true> = {
  hasMore: true,
  loadingMore: true,
  loadMoreFailed: true,
  totalCount: true,
  reopenCount: true,
};
const PAGING_STATE_KEY_LIST = Object.keys(
  PAGING_STATE_KEYS,
) as (keyof ThreadListPagingState)[];

function pagingStateEquals(
  a: ThreadListPagingState,
  b: ThreadListPagingState,
): boolean {
  return PAGING_STATE_KEY_LIST.every((key) => a[key] === b[key]);
}

// ---------------------------------------------------------------------------
// The thread purge: ONE reducer, one manifest (#923)
// ---------------------------------------------------------------------------

/**
 * How each key of {@link ThreadsState} is pruned when threads are dropped.
 *
 * A TREATMENT UNION, not a boolean manifest, and that distinction is the whole
 * point: `replies` is not keyed by thread id, it is reached THROUGH
 * `replyIdsByThread`. A `Record<keyof ThreadsState, boolean>` would have made
 * that key a silent no-op — it would have read `true` and deleted nothing,
 * leaving every reply of every pruned thread in memory forever. Naming the
 * MECHANISM forces the author of a new key to say how it is reached.
 *
 * `satisfies Record<keyof ThreadsState, …>` is the gate (the b26e64d
 * precedent): add a field to `ThreadsState` and this file stops compiling
 * until it is classified. `'untouched'` is a legitimate answer — it just has
 * to be a deliberate one.
 *
 * Why each key reads the way it does:
 * - `threads` — the entity map, keyed by thread id.
 * - `threadIdsByConversation` — the list; only the purged conversation's entry
 *   is rewritten, and the entry itself always SURVIVES (see below).
 * - `replies` — reached through `replyIdsByThread`, never scanned. Every
 *   writer of `replies` (setReplies, appendReplies, upsertReply, replaceReply,
 *   addOptimisticReply) writes the index in the same `set()`, so the index is
 *   a complete cover of the map.
 * - `replyIdsByThread` — keyed by thread id.
 * - `threadLastViewedAt` — keyed by thread id, and its OWN treatment, because
 *   it is the one persisted, non-reconstructible entry here: `'hard-delete'`
 *   drops it and nothing else does. See {@link ThreadPurgeTreatment}.
 * - `activeThreadId` — a scalar; cleared only when it is one of the doomed.
 * - `threadListPaging` — UNTOUCHED on purpose. The slot belongs to
 *   `threadListWalk` (the only writer), a purge is not a page, and clearing it
 *   here would reset `hasMore`/`reopenCount` and scroll a live list to the top.
 */
const THREAD_PURGE_TREATMENT = {
  threads: 'by-thread-id',
  threadIdsByConversation: 'conversation-list',
  replies: 'replies-via-index',
  replyIdsByThread: 'by-thread-id',
  activeThreadId: 'active-thread-scalar',
  threadLastViewedAt: 'watermark-by-thread-id',
  threadListPaging: 'untouched',
} satisfies Record<
  keyof ThreadsState,
  | 'by-thread-id'
  | 'replies-via-index'
  | 'conversation-list'
  | 'active-thread-scalar'
  | 'watermark-by-thread-id'
  | 'untouched'
>;

type ThreadPurgeKeyTreatment =
  (typeof THREAD_PURGE_TREATMENT)[keyof typeof THREAD_PURGE_TREATMENT];

/** The manifest, inverted once at module load: treatment -> the keys it covers. */
function purgeKeysFor(
  treatment: ThreadPurgeKeyTreatment,
): (keyof ThreadsState)[] {
  return (
    Object.entries(THREAD_PURGE_TREATMENT) as [
      keyof ThreadsState,
      ThreadPurgeKeyTreatment,
    ][]
  )
    .filter(([, t]) => t === treatment)
    .map(([key]) => key);
}

const BY_THREAD_ID_KEYS = purgeKeysFor('by-thread-id');
const REPLIES_VIA_INDEX_KEYS = purgeKeysFor('replies-via-index');
const CONVERSATION_LIST_KEYS = purgeKeysFor('conversation-list');
const ACTIVE_SCALAR_KEYS = purgeKeysFor('active-thread-scalar');
const WATERMARK_KEYS = purgeKeysFor('watermark-by-thread-id');

/**
 * The watermark is reached by the SAME mechanism as `BY_THREAD_ID_KEYS` — a
 * map keyed by thread id — and differs only in which treatments may touch it,
 * which {@link treats} decides. Naming it separately in the manifest is what
 * makes that difference visible; folding the two here is what stops the
 * mechanism being written twice.
 */
const MAPS_KEYED_BY_THREAD_ID = [...BY_THREAD_ID_KEYS, ...WATERMARK_KEYS];

/**
 * The keys the NARROW treatment may touch — the entity, the id list and the
 * active scalar. Everything else in the manifest is full-only.
 *
 * Typed `Set<keyof ThreadsState>`, so a RENAME breaks the build; a newly ADDED
 * key defaults to full-only, which is the conservative direction (narrow stays
 * the minimum that can hide a row). See {@link ThreadPurgeTreatment}.
 */
const NARROW_PURGE_KEYS = new Set<keyof ThreadsState>([
  'threads',
  'threadIdsByConversation',
  'activeThreadId',
]);

/**
 * The keys only a HARD DELETE may touch — just the read watermark, which is
 * persisted and cannot be reconstructed from anything. A `'full'` purge is
 * "this row is out of memory"; only `'hard-delete'` is "this row no longer
 * exists", and only then is there nothing left for a watermark to be about.
 */
const HARD_DELETE_ONLY_KEYS = new Set<keyof ThreadsState>(WATERMARK_KEYS);

function treats(
  key: keyof ThreadsState,
  treatment: ThreadPurgeTreatment,
): boolean {
  if (HARD_DELETE_ONLY_KEYS.has(key)) return treatment === 'hard-delete';
  if (NARROW_PURGE_KEYS.has(key)) return true;
  return treatment === 'full' || treatment === 'hard-delete';
}

/**
 * A copy of `map` without the doomed ids, or `null` when it holds none of them.
 *
 * `null` (rather than the same object) is what lets the caller tell "nothing
 * changed" apart from "changed to the same thing", key by key.
 */
function withoutIds<T>(
  map: Record<string, T>,
  doomed: Iterable<string>,
): Record<string, T> | null {
  let next: Record<string, T> | null = null;
  for (const id of doomed) {
    if (!Object.prototype.hasOwnProperty.call(map, id)) continue;
    if (next === null) next = { ...map };
    delete next[id];
  }
  return next;
}

/**
 * Compute the single state patch a purge would apply, or `null` for a no-op.
 *
 * Pure, and reads ONLY the pre-purge state, so the reply sweep can use
 * `replyIdsByThread` even though the same pass is deleting those very entries.
 *
 * `conversationId` is nullable for `removeThread`'s sake: a thread whose entity
 * is already gone has no known conversation, and inventing one could rewrite
 * the wrong list. A `null` simply skips the list leg.
 */
function computeThreadPurge(
  state: ThreadsState,
  conversationId: string | null,
  doomed: ReadonlySet<string>,
  treatment: ThreadPurgeTreatment,
): Partial<ThreadsState> | null {
  const patch: Record<string, unknown> = {};
  let changed = false;

  for (const key of MAPS_KEYED_BY_THREAD_ID) {
    if (!treats(key, treatment)) continue;
    const next = withoutIds(
      state[key] as unknown as Record<string, unknown>,
      doomed,
    );
    if (next !== null) {
      patch[key] = next;
      changed = true;
    }
  }

  for (const key of REPLIES_VIA_INDEX_KEYS) {
    if (!treats(key, treatment)) continue;
    const doomedReplyIds: string[] = [];
    for (const threadId of doomed) {
      const replyIds = state.replyIdsByThread[threadId];
      if (replyIds) doomedReplyIds.push(...replyIds);
    }
    if (doomedReplyIds.length === 0) continue;
    const next = withoutIds(
      state[key] as unknown as Record<string, unknown>,
      doomedReplyIds,
    );
    if (next !== null) {
      patch[key] = next;
      changed = true;
    }
  }

  for (const key of CONVERSATION_LIST_KEYS) {
    if (!treats(key, treatment) || conversationId === null) continue;
    const lists = state[key] as unknown as Record<string, string[]>;
    const ids = lists[conversationId];
    // An ABSENT entry stays absent: `handleImportCompleted` reads `undefined`
    // as "never loaded" and would re-fetch the whole list; `[]` means "loaded
    // and empty". A purge must never flip the first into the second, and must
    // never turn the second into the first either — so the entry survives a
    // purge that empties it.
    if (ids === undefined || !ids.some((id) => doomed.has(id))) continue;
    patch[key] = {
      ...lists,
      [conversationId]: ids.filter((id) => !doomed.has(id)),
    };
    changed = true;
  }

  for (const key of ACTIVE_SCALAR_KEYS) {
    if (!treats(key, treatment)) continue;
    const current = state[key] as unknown as string | null;
    if (current === null || !doomed.has(current)) continue;
    patch[key] = null;
    changed = true;
  }

  return changed ? (patch as Partial<ThreadsState>) : null;
}

function toIdSet(
  ids: ReadonlySet<string> | readonly string[],
): ReadonlySet<string> {
  return ids instanceof Set ? ids : new Set(ids as readonly string[]);
}

export const createThreadsSlice: StateCreator<
  AppState,
  [['zustand/devtools', never]],
  [],
  ThreadsSlice
> = (set, get) => ({
  // Initial state
  threads: {},
  threadIdsByConversation: {},
  replies: {},
  replyIdsByThread: {},
  activeThreadId: null,
  threadLastViewedAt: {},
  threadListPaging: {},

  // Actions
  setThreads: (conversationId, threads, options) => {
    const authoritative = options?.authoritativeRecency === true;
    const { threads: existingThreads, threadIdsByConversation } = get();
    const updatedThreads = { ...existingThreads };
    for (const t of threads) {
      updatedThreads[t.id] = resolveRecency(t, existingThreads[t.id], authoritative);
    }
    // Order by createdAt descending (newest threads first)
    const ids = [...threads]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((t) => t.id);
    set(
      {
        threads: updatedThreads,
        threadIdsByConversation: {
          ...threadIdsByConversation,
          [conversationId]: ids,
        },
      },
      false,
      'threads/setThreads',
    );
  },

  /**
   * Additive union (#923). See {@link ThreadsActions.mergeThreads}.
   *
   * Entities go through the SAME `resolveRecency` as `setThreads`, so a
   * load-more page cannot lower a recency the never-lower rule protects, and
   * `authoritativeRecency` still means what it means on the replace path.
   *
   * The returned count is the number of ids the LIST gained — not the number
   * of entities written. A page that re-delivers rows the head already holds
   * (the walk's first page overlaps the head by construction) returns 0, which
   * is the signal a follow-up loop needs to stop.
   */
  mergeThreads: (conversationId, threads, options) => {
    const authoritative = options?.authoritativeRecency === true;
    const { threads: existingThreads, threadIdsByConversation } = get();
    const updatedThreads = { ...existingThreads };
    for (const t of threads) {
      updatedThreads[t.id] = resolveRecency(t, existingThreads[t.id], authoritative);
    }

    const existingIds = threadIdsByConversation[conversationId] ?? [];
    const listed = new Set(existingIds);
    const newIds: string[] = [];
    for (const t of threads) {
      // `listed` is updated as we go: a page that repeats an id within itself
      // must count once, not twice.
      if (!listed.has(t.id)) {
        listed.add(t.id);
        newIds.push(t.id);
      }
    }

    set(
      {
        threads: updatedThreads,
        threadIdsByConversation:
          newIds.length === 0
            ? threadIdsByConversation
            : {
                ...threadIdsByConversation,
                [conversationId]: [...existingIds, ...newIds],
              },
      },
      false,
      'threads/mergeThreads',
    );

    return newIds.length;
  },

  trimThreadsToHead: (conversationId, keepIds) => {
    const state = get();
    const ids = state.threadIdsByConversation[conversationId];
    if (!ids || ids.length === 0) return;

    const keep = toIdSet(keepIds);

    const dropped: string[] = [];
    for (const id of ids) {
      if (
        keep.has(id) ||
        id === state.activeThreadId ||
        state.threads[id]?.syncStatus === 'pending'
      ) {
        continue;
      }
      dropped.push(id);
    }
    if (dropped.length === 0) return;

    // FULL, through the shared reducer: a trim used to delete the entities and
    // leave `replies` / `replyIdsByThread` behind for every dropped id, which
    // leaked the whole walked tail's replies for as long as the session lived.
    // A trimmed row's replies are re-fetchable from the server or SQLite, so
    // dropping them is free.
    //
    // THE WATERMARK IS NOT: `threadLastViewedAt` is persisted and derived from
    // nothing, so a trim that dropped it would hand a thread the member has
    // already read its unread dot back — on a row that is only out of memory,
    // in every PRUNE_MODE including `off`. `'full'` therefore stops short of
    // it; see {@link ThreadPurgeTreatment}.
    const patch = computeThreadPurge(
      state,
      conversationId,
      new Set(dropped),
      'full',
    );
    if (patch === null) return;
    set(patch, false, 'threads/trimThreadsToHead');
  },

  cacheThreadEntities: (threads) => {
    if (threads.length === 0) return;
    const { threads: existingThreads } = get();
    const updatedThreads = { ...existingThreads };
    for (const t of threads) {
      // Never-lower merge, like every non-service writer: a cached row is not
      // a server answer about recency.
      updatedThreads[t.id] = resolveRecency(t, existingThreads[t.id], false);
    }
    set({ threads: updatedThreads }, false, 'threads/cacheThreadEntities');
  },

  setThreadListPaging: (conversationId, state) => {
    const { threadListPaging } = get();
    if (state === null) {
      if (threadListPaging[conversationId] === undefined) return;
      const { [conversationId]: _dropped, ...remaining } = threadListPaging;
      set({ threadListPaging: remaining }, false, 'threads/setThreadListPaging');
      return;
    }
    // An unchanged transition keeps the EXISTING object: the selector hands
    // the raw slot to the screen and zustand compares it with `Object.is`, so
    // a fresh literal of identical values is a re-render of both lists for no
    // visible change.
    const current = threadListPaging[conversationId];
    if (current !== undefined && pagingStateEquals(current, state)) return;
    set(
      { threadListPaging: { ...threadListPaging, [conversationId]: state } },
      false,
      'threads/setThreadListPaging',
    );
  },

  clearThreadListPaging: () => {
    if (Object.keys(get().threadListPaging).length === 0) return;
    set({ threadListPaging: {} }, false, 'threads/clearThreadListPaging');
  },

  upsertThread: (thread, options) => {
    const { threads, threadIdsByConversation } = get();
    const updatedThreads = {
      ...threads,
      [thread.id]: resolveRecency(
        thread,
        threads[thread.id],
        options?.authoritativeRecency === true,
      ),
    };
    const existingIds = threadIdsByConversation[thread.conversationId] ?? [];
    const updatedIds = existingIds.includes(thread.id)
      ? existingIds
      : [thread.id, ...existingIds];
    set(
      {
        threads: updatedThreads,
        threadIdsByConversation: {
          ...threadIdsByConversation,
          [thread.conversationId]: updatedIds,
        },
      },
      false,
      'threads/upsertThread',
    );
  },

  /**
   * Drop ONE thread, NARROWLY (#923).
   *
   * Delegates to the shared purge with the narrow treatment, so the row's
   * replies, reply index and `threadLastViewedAt` survive. That matters for the
   * 404 dismissal this action exists for: a DM thread row IS a message
   * (conversationService), and losing its read watermark would resurrect an
   * unread badge for a conversation the member has already read.
   */
  purgeThreads: (conversationId, ids, treatment) => {
    const doomed = toIdSet(ids);
    if (doomed.size === 0) return;
    const patch = computeThreadPurge(get(), conversationId, doomed, treatment);
    if (patch === null) return;
    set(patch, false, 'threads/purgeThreads');
  },

  removeThread: (id) => {
    const state = get();
    // `null` when the entity has already been dropped (a trim, a hide): there
    // is no conversation to filter, and guessing one could rewrite the wrong
    // list. The entity and the active scalar are still handled.
    const conversationId = state.threads[id]?.conversationId ?? null;
    const patch = computeThreadPurge(
      state,
      conversationId,
      new Set([id]),
      'narrow',
    );
    if (patch === null) return;
    set(patch, false, 'threads/removeThread');
  },

  setActiveThread: (id) =>
    set({ activeThreadId: id }, false, 'threads/setActiveThread'),

  setReplies: (threadId, replies) => {
    const { replies: existingReplies, replyIdsByThread } = get();
    const updatedReplies = { ...existingReplies };
    for (const r of replies) {
      updatedReplies[r.id] = r;
    }
    // Insertion order only — replyIdsByThread carries NO display meaning since
    // #821. Screens derive order from replyTree.ts (parentReplyId + createdAt).
    const ids = replies.map((r) => r.id);
    set(
      {
        replies: updatedReplies,
        replyIdsByThread: { ...replyIdsByThread, [threadId]: ids },
      },
      false,
      'threads/setReplies',
    );
  },

  appendReplies: (threadId, replies) => {
    const { replies: existingReplies, replyIdsByThread } = get();
    const updatedReplies = { ...existingReplies };
    for (const r of replies) {
      updatedReplies[r.id] = r;
    }
    const existingIds = replyIdsByThread[threadId] ?? [];
    // Deduplicated union. Position is meaningless (#821) — this is a set with a
    // stable iteration order, not a render order.
    const existingIdSet = new Set(existingIds);
    const newIds = replies
      .map((r) => r.id)
      .filter((id) => !existingIdSet.has(id));
    set(
      {
        replies: updatedReplies,
        replyIdsByThread: {
          ...replyIdsByThread,
          [threadId]: [...existingIds, ...newIds],
        },
      },
      false,
      'threads/appendReplies',
    );
  },

  upsertReply: (reply) => {
    const { replies, replyIdsByThread } = get();
    const updatedReplies = { ...replies, [reply.id]: reply };
    const existingIds = replyIdsByThread[reply.threadId] ?? [];
    const updatedIds = existingIds.includes(reply.id)
      ? existingIds
      : [...existingIds, reply.id];
    set(
      {
        replies: updatedReplies,
        replyIdsByThread: {
          ...replyIdsByThread,
          [reply.threadId]: updatedIds,
        },
      },
      false,
      'threads/upsertReply',
    );
  },

  /**
   * Swap an optimistic reply for its server-confirmed row in ONE set() (#821).
   *
   * The old remove+upsert pair was the whole bug: `upsertReply` appends, so a
   * confirmed nested reply jumped to the bottom of the list. Order is now
   * derived in `replyTree.ts`, so position is irrelevant — but the swap still
   * has to be atomic (two set() calls render a frame with neither row) and it
   * must ALWAYS insert: if `oldId` has already been dropped (a WebSocket echo,
   * a reconcile), the confirmed reply still has to land.
   */
  replaceReply: (oldId: string, confirmed: Reply) => {
    const { replies, replyIdsByThread } = get();
    const previous = replies[oldId];

    const updatedReplies = { ...replies };
    if (oldId !== confirmed.id) delete updatedReplies[oldId];
    updatedReplies[confirmed.id] = confirmed;

    const updatedIdsByThread = { ...replyIdsByThread };
    // The optimistic row can only ever be in its own thread's list.
    if (previous && previous.threadId !== confirmed.threadId) {
      updatedIdsByThread[previous.threadId] = (
        updatedIdsByThread[previous.threadId] ?? []
      ).filter((rid) => rid !== oldId);
    }

    const ids = [...(updatedIdsByThread[confirmed.threadId] ?? [])];
    const oldIndex = ids.indexOf(oldId);
    const newIndex = ids.indexOf(confirmed.id);
    if (oldIndex !== -1) {
      if (newIndex !== -1 && newIndex !== oldIndex) {
        ids.splice(oldIndex, 1);
      } else {
        ids[oldIndex] = confirmed.id;
      }
    } else if (newIndex === -1) {
      ids.push(confirmed.id);
    }
    updatedIdsByThread[confirmed.threadId] = ids;

    set(
      { replies: updatedReplies, replyIdsByThread: updatedIdsByThread },
      false,
      'threads/replaceReply',
    );
  },

  /**
   * Drop this thread's replies that the server no longer returns (#821).
   *
   * The only client path that clears an admin-removed reply. An id is dropped
   * only when ALL THREE hold:
   * 1. it is in `candidateIds` — the ids present when the pagination pass
   *    STARTED. Anything that arrived mid-pass (a WebSocket reply, the user's
   *    own confirmed send) postdates the server snapshot the pass is comparing
   *    against, so it can never be evidence of a removal;
   * 2. it is absent from `keepIds` — the RAW server ids of the pass, raw so a
   *    row that failed to decrypt is never mistaken for a removal;
   * 3. it is not `pending` — an optimistic send the server has not acked.
   *
   * A row hydrated from SQLite is present at pass start, so an admin takedown
   * still propagates on the next full pass.
   *
   * @returns the dropped ids, so the caller can delete them from SQLite too.
   */
  reconcileReplies: (
    threadId: string,
    keepIds: ReadonlySet<string> | readonly string[],
    candidateIds: ReadonlySet<string> | readonly string[],
  ) => {
    const { replies, replyIdsByThread } = get();
    const ids = replyIdsByThread[threadId];
    if (!ids || ids.length === 0) return [];

    const keep: ReadonlySet<string> =
      keepIds instanceof Set ? keepIds : new Set(keepIds as readonly string[]);
    const candidates: ReadonlySet<string> =
      candidateIds instanceof Set
        ? candidateIds
        : new Set(candidateIds as readonly string[]);

    const dropped: string[] = [];
    const remaining: string[] = [];
    for (const id of ids) {
      const reply = replies[id];
      if (!candidates.has(id) || keep.has(id) || reply?.syncStatus === 'pending') {
        remaining.push(id);
      } else {
        dropped.push(id);
      }
    }
    if (dropped.length === 0) return [];

    const updatedReplies = { ...replies };
    for (const id of dropped) delete updatedReplies[id];

    set(
      {
        replies: updatedReplies,
        replyIdsByThread: { ...replyIdsByThread, [threadId]: remaining },
      },
      false,
      'threads/reconcileReplies',
    );
    return dropped;
  },

  removeReply: (id: string) => {
    const { replies, replyIdsByThread } = get();
    const reply = replies[id];
    if (!reply) return;
    const { [id]: _, ...remaining } = replies;
    const existingIds = replyIdsByThread[reply.threadId] ?? [];
    set(
      {
        replies: remaining,
        replyIdsByThread: {
          ...replyIdsByThread,
          [reply.threadId]: existingIds.filter((rid) => rid !== id),
        },
      },
      false,
      'threads/removeReply',
    );
  },

  addOptimisticThread: (thread: Thread) => {
    const { threads, threadIdsByConversation } = get();
    const optimistic: Thread = { ...thread, syncStatus: 'pending' };
    const existingIds =
      threadIdsByConversation[thread.conversationId] ?? [];
    set(
      {
        threads: { ...threads, [thread.id]: optimistic },
        threadIdsByConversation: {
          ...threadIdsByConversation,
          [thread.conversationId]: [thread.id, ...existingIds],
        },
      },
      false,
      'threads/addOptimisticThread',
    );
  },

  /**
   * Add a reply optimistically. Its ONLY job is the `pending` flag (#821).
   *
   * It used to splice the row in after its parent's descendants, because the
   * store list was the render order. It is not any more: `replyTree.ts` derives
   * display order from parentReplyId + createdAt on every render, so a plain
   * append is correct and the old splice was just a second, divergent ordering
   * implementation. Do not reintroduce positional logic here.
   */
  addOptimisticReply: (reply: Reply) => {
    const { replies, replyIdsByThread } = get();
    const optimistic: Reply = { ...reply, syncStatus: 'pending' };
    const existingIds = replyIdsByThread[reply.threadId] ?? [];
    const updatedIds = existingIds.includes(reply.id)
      ? existingIds
      : [...existingIds, reply.id];

    set(
      {
        replies: { ...replies, [reply.id]: optimistic },
        replyIdsByThread: {
          ...replyIdsByThread,
          [reply.threadId]: updatedIds,
        },
      },
      false,
      'threads/addOptimisticReply',
    );
  },

  // No production caller since #749: both threadService failure paths call
  // removeThread/removeReply instead, so nothing writes 'failed' any more.
  // Retained only as slice API the suites exercise.
  updateThreadSyncStatus: (id: string, status: SyncStatus) => {
    const { threads } = get();
    const existing = threads[id];
    if (!existing) {
      return;
    }
    set(
      { threads: { ...threads, [id]: { ...existing, syncStatus: status } } },
      false,
      'threads/updateThreadSyncStatus',
    );
  },

  updateReplySyncStatus: (id: string, status: SyncStatus) => {
    const { replies } = get();
    const existing = replies[id];
    if (!existing) {
      return;
    }
    set(
      { replies: { ...replies, [id]: { ...existing, syncStatus: status } } },
      false,
      'threads/updateReplySyncStatus',
    );
  },

  markThreadViewed: (threadId: string) => {
    const { threadLastViewedAt } = get();
    const now = Date.now();
    const updated = { ...threadLastViewedAt, [threadId]: now };

    // Evict oldest entries when map exceeds 2000 to prevent unbounded growth
    const MAX_ENTRIES = 2000;
    if (Object.keys(updated).length > MAX_ENTRIES) {
      const entries = Object.entries(updated);
      entries.sort((a, b) => a[1] - b[1]); // oldest first
      const toRemove = entries.length - MAX_ENTRIES;
      for (let i = 0; i < toRemove; i++) {
        delete updated[entries[i][0]];
      }
    }

    set(
      { threadLastViewedAt: updated },
      false,
      'threads/markThreadViewed',
    );
  },
});
