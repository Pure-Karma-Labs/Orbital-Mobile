/**
 * Conversation data service — orchestrates group fetch, transform, and store operations.
 *
 * Mirrors the threadService pattern: API fetch → transform → store upsert.
 * Components never call the groups API or store directly.
 */

import { listGroups, createGroup, joinGroup, generateInviteCode as generateInviteCodeApi, listDms, createDm, getPendingWraps, submitWrappedKey, selfWrapGroupKey, getGroupMembers, markGroupRead } from './api/groups';
import * as inviteCrypto from './crypto/inviteCrypto';
import {
  persistGroupKey,
  generateGroupKey,
  encryptGroupName,
  decryptGroupName,
  getOrFetchGroupKey,
  wrapGroupKey,
  processReceivedGroupKey,
  loadPersistedGroupKey,
  setCachedGroupKey,
  evictPendingCache,
} from './crypto/contentCrypto';
import { isPendingWrapLike, isStalePendingError } from './crypto/groupKeyErrors';
import { prunePendingWraps } from './crypto/pendingWrapClock';
import { getIdentityKeyPair, resolveRemoteIdentityKey, refreshAndCompareIdentityKey, compareAndPersistIdentityKey, normalizeIdentityKey } from './crypto/identityKeyAccess';
import { VerifiedStatus } from '../types/database';
import { arrayBufferToBase64, toArrayBuffer, base64ToArrayBuffer } from './crypto/utils';
import { ApiError, BlockedRecipientError } from './api/errors';
import { generateUUID } from '../utils/uuid';
import { maxTimestamp } from '../utils/threadActivity';
import { useAppStore } from '../stores/useAppStore';
import { isDatabaseInitialized, getDatabase } from '../database/connection';
import { getConversationIdsWithThreads, deleteThreadsForConversation } from '../database/repositories/threadRepository';
import { clearQuarantine } from '../database/repositories/threadQuarantineRepository';
import { deleteRepliesForConversation } from '../database/repositories/replyRepository';
import type { Contact, Conversation } from '../types/store';
import type { DmResponse, GroupMember, GroupResponse } from '../types/api';

// ---------------------------------------------------------------------------
// Session-stale guard — prevents cross-session data contamination (#241)
// ---------------------------------------------------------------------------

let sessionGeneration = 0;

/**
 * Capture the current session identity. Exported for
 * `services/blockedContentRefresh.ts` (#897), which runs the same
 * await-then-write shape and must use this generation-carrying guard rather
 * than a userId-only comparison (a logout/login into the SAME account bumps
 * the generation but not the id).
 */
export function captureSession(): { userId: string; generation: number } | null {
  const userId = useAppStore.getState().userId;
  if (!userId) return null;
  return { userId, generation: sessionGeneration };
}

/** True when the session captured by {@link captureSession} is no longer current. */
export function isSessionStale(captured: { userId: string; generation: number }): boolean {
  return useAppStore.getState().userId !== captured.userId
    || sessionGeneration !== captured.generation;
}

export interface DecryptedGroup {
  groupId: string;
  name: string;
  memberCount: number;
  isCreator: boolean;
}

/**
 * The ids of every DM the store currently knows about.
 *
 * The store is the ONLY DM marker on this device. The single writer of the
 * SQLCipher `conversations` table is
 * `conversationRepository.setGroupMasterKey`, whose INSERT hardcodes
 * `type = 'group'` for every row, DMs included (nothing else inserts there —
 * `threadRepository` never touches that table). Only the MMKV-persisted store
 * carries `type: 'direct'`.
 *
 * Read LIVE rather than from a caller's snapshot. The store rehydrates before
 * `postAuthBootstrap` runs, so a snapshot taken at the top of
 * `loadConversations` already holds every DM from the previous session — the
 * live read only matters for DMs that arrive DURING the awaits (a WS
 * `new_message` calling `ensureDmConversation`, or a concurrent `startDm`).
 */
function liveDmIds(): string[] {
  return Object.values(useAppStore.getState().conversations)
    .filter(c => c.type === 'direct')
    .map(c => c.id);
}

/**
 * The conversation ids `loadConversations` must KEEP when it reconciles local
 * state against the server: the server's group ids plus every live DM id.
 *
 * `getUserGroups` filters `group_type != 'dm'`, so `listGroups` never returns a
 * DM. Without the DM union every reconcile pass treats every DM as dissolved
 * (#939).
 *
 * Unioning the SERVER group ids is belt-and-braces: `setGroupConversations`
 * has already dropped the dissolved groups from the store above, so the
 * store's own group ids would give the same answer. Taking them from the
 * response keeps the keep-set server-truthed and covers a group that has no
 * store row yet.
 *
 * SEAM: reconcile correctness now depends on the MMKV store. A DM whose store
 * row was lost (for example a persist reset) is still treated as dissolved —
 * only a cache, so the cost is a re-fetch. The purge below fail-safes the
 * TOTAL-loss case (no DM rows at all), not the single-row one. The structural
 * fix is to reconcile
 * ONCE against both server lists after `loadConversations` and
 * `loadDmConversations` have run; that is not done here.
 */
function keepIdsForReconcile(serverGroups: Conversation[]): string[] {
  return [...serverGroups.map(c => c.id), ...liveDmIds()];
}

// ---------------------------------------------------------------------------
// Pending name registry — tracks encrypted orbit names whose group key hasn't
// arrived yet. When handleWrappedKeyDelivered obtains the key it calls
// retryPendingNameDecrypt to re-decrypt and update the store.  (#325)
// ---------------------------------------------------------------------------

const pendingNameRegistry = new Map<string, string>();

/**
 * Register an encrypted orbit name for deferred decryption once its group
 * key becomes available. Called when decryptGroupNameSafe encounters a
 * "pending wrap" error.
 */
function registerPendingName(groupId: string, encryptedName: string): void {
  pendingNameRegistry.set(groupId, encryptedName);
}

/**
 * Re-decrypt and update the store name for a group whose key just arrived.
 *
 * Session-stale guard: if the user logged out between key delivery and this
 * call the store write is skipped.
 */
export async function retryPendingNameDecrypt(groupId: string): Promise<void> {
  const encryptedName = pendingNameRegistry.get(groupId);
  if (!encryptedName) return;

  const session = captureSession();
  if (!session) return;

  try {
    const groupKey = await getOrFetchGroupKey(groupId);
    const name = decryptGroupName(encryptedName, groupKey);

    if (isSessionStale(session)) return;

    // Merge with existing conversation to preserve unread counts, timestamps, etc.
    // Only drop the registry entry once the name actually lands in the store —
    // if the conversation isn't there yet (join upsert still in flight), keep
    // the entry so a later attempt can complete.
    const store = useAppStore.getState();
    const existing = store.conversations[groupId];
    if (existing) {
      store.upsertConversation({ ...existing, name });
      pendingNameRegistry.delete(groupId);
    }
  } catch {
    // Key fetch or decrypt still failed — leave the registry entry for next attempt
    if (__DEV__) {
      console.warn('[retryPendingNameDecrypt] still unable to decrypt name for', groupId);
    }
  }
}

// ---------------------------------------------------------------------------
// Retry all pending names — secondary trigger so stranded entries heal
// without an app restart.  (#327)
// ---------------------------------------------------------------------------

let retryAllInflight: Promise<void> | null = null;

/**
 * Retry decryption for ALL entries in the pending name registry.
 *
 * Called from loadConversations (after keys are processed and conversations
 * are in the store) and on WS reconnect (connection_ack) to give stranded
 * entries a second — and subsequent — chance.
 *
 * Idempotent: concurrent calls are coalesced via an inflight promise guard.
 */
export async function retryAllPendingNameDecrypts(): Promise<void> {
  if (pendingNameRegistry.size === 0) return;
  if (retryAllInflight) return retryAllInflight;

  retryAllInflight = _doRetryAllPending();
  try {
    await retryAllInflight;
  } finally {
    retryAllInflight = null;
  }
}

async function _doRetryAllPending(): Promise<void> {
  // Snapshot the keys — retryPendingNameDecrypt may delete entries
  const groupIds = Array.from(pendingNameRegistry.keys());
  await Promise.allSettled(groupIds.map(id => retryPendingNameDecrypt(id)));
}

/** @internal Exposed for tests only */
export function _getPendingNameRegistry(): ReadonlyMap<string, string> {
  return pendingNameRegistry;
}

async function decryptGroupNameSafe(
  encryptedName: string | null,
  groupId: string,
): Promise<string | null> {
  if (!encryptedName) return null;
  try {
    const groupKey = await getOrFetchGroupKey(groupId);
    return decryptGroupName(encryptedName, groupKey);
  } catch (e) {
    // Distinguish pending-key (transient) from genuine decrypt failure
    // (permanent). Matched by NAME, not `instanceof`: suites replace the crypto
    // modules with factory mocks, which leaves the class undefined.
    //
    // `stale_pending` (#937) counts as pending here on purpose. The 24h bound
    // only stops the client PROMISING a re-wrap — the key can still arrive, and
    // a name left in the registry recovers on delivery, while
    // '(unable to decrypt)' would be frozen into the conversation list.
    if (isPendingWrapLike(e) || isStalePendingError(e)) {
      registerPendingName(groupId, encryptedName);
      return null;
    }
    return '(unable to decrypt)';
  }
}

async function mapGroupResponse(response: GroupResponse): Promise<Conversation> {
  const name = await decryptGroupNameSafe(response.encryptedName ?? null, response.groupId);

  // Viewing guard: if the user is currently looking at this conversation,
  // force unreadCount to 0 to avoid showing stale server counts
  const viewingId = useAppStore.getState().viewingConversationId;
  const unreadCount = response.groupId === viewingId ? 0 : (response.unreadCount ?? 0);

  return {
    id: response.groupId,
    type: 'group',
    name,
    memberCount: response.memberCount,
    active: true,
    lastMessageAt: response.lastMessageAt
      ? new Date(response.lastMessageAt).getTime()
      : null,
    unreadCount,
    lastReadAt: response.lastReadAt ? new Date(response.lastReadAt).getTime() : null,
    createdAt: new Date(response.joinedAt).getTime(),
    updatedAt: new Date(response.joinedAt).getTime(),
    isCreator: response.isCreator,
    // PASSED THROUGH UNCHANGED, never `?? null` (#923 §0b). This field is the
    // only licence for a destructive media teardown, so its three states must
    // stay distinguishable: `number` = this orbit expires content, `null` = the
    // server says it never does, `undefined` = NOT LOADED. The old `?? null`
    // collapsed "not loaded" into "never expires", which is the one direction
    // that can destroy a member's media.
    //
    // In practice the server always sends the field — `groupService.getUserGroups`
    // selects `g.content_retention_days` and collapses an absent column to
    // `null` itself (Backend groupService.js:598) — so this read is `number |
    // null` on every response the list route has ever returned. The pass-through
    // is what makes that a contract rather than a coincidence.
    contentRetentionDays: response.contentRetentionDays,
  };
}

export async function loadConversations(): Promise<void> {
  const session = captureSession();
  if (!session) return;

  const groups = await listGroups();

  const uniqueSenders = new Set<string>();
  for (const group of groups) {
    if (group.wrappedGroupKey && group.wrappedBy) {
      uniqueSenders.add(group.wrappedBy);
    }
  }
  if (uniqueSenders.size > 0) {
    await Promise.all(
      Array.from(uniqueSenders).map((id) =>
        resolveRemoteIdentityKey(id, session.userId).catch(() => {}),
      ),
    );
  }

  for (const group of groups) {
    if (group.wrappedGroupKey) {
      try {
        await processReceivedGroupKey(group.groupId, group.wrappedGroupKey, group.wrappedBy);
      } catch {
        if (__DEV__) console.warn('[loadConversations] invalid group key for', group.groupId);
      }
    }
  }

  // Self-wrap recovery: re-upload local keys the server is missing
  // MUST run as a separate loop AFTER processReceivedGroupKey completes
  await Promise.all(
    groups
      .filter(g => !g.wrappedGroupKey)
      .map(g => selfWrapIfNeeded(g.groupId).catch((e) => {
        if (__DEV__) console.warn('[loadConversations] self-wrap failed', g.groupId, e);
      }))
  );

  const conversations = await Promise.all(groups.map(mapGroupResponse));

  if (isSessionStale(session)) return;
  const store = useAppStore.getState();
  // Type-partitioned replace: only replace group-type conversations,
  // preserving all existing DM conversations and their unread counts.
  store.setGroupConversations(conversations);

  // #937: drop pending-wrap clocks for groups the server no longer returns —
  // dissolved, or the user was removed. These ids are SERVER truth, which the
  // local thread-based reconciliation below is not: a group with no local
  // threads has no local row to detect a removal from, and a pending group has
  // no threads precisely because its key never arrived.
  //
  // DM ids share the clock's keyspace (ChatDetailScreen reads a DM key through
  // the same `getOrFetchGroupKey`) but `listGroups` excludes group_type='dm',
  // so `keepIdsForReconcile` unions every live DM id back in: pruning them here
  // would erase a DM's mark on every launch — `postAuthBootstrap` runs this
  // before `loadDmConversations` — and the 24h bound would never fire for a DM.
  // Nothing is lost by keeping them: a DM is never dissolved through
  // `listGroups`, and an account switch or wipe drops the whole clock.
  prunePendingWraps(keepIdsForReconcile(conversations));

  // #327: Retry any stranded pending-name entries now that keys have been
  // processed and conversations are in the store.
  await retryAllPendingNameDecrypts();

  // That await hits the network once per stranded name, so it can outlive the
  // session. Re-check before the destructive reconcile below: a stale session
  // would purge the NEW user's local threads against the old user's group
  // list, and would hand the old user's group to `setActiveConversation`.
  if (isSessionStale(session)) return;

  // Reconciliation: purge local threads/replies for dissolved groups.
  // If the server no longer returns a group, it was dissolved or the user
  // was removed — local cache must be cleaned to avoid stale data.
  //
  // #939: the keep-set has to include live DM ids.
  // `getConversationIdsWithThreads` returns EVERY conversation that has local
  // threads, DMs included, so comparing it against the server group list alone
  // deleted every DM's cached threads and replies on every call — bootstrap,
  // `blockedContentRefresh`, ManageOrbits, key recovery. That also orphaned the
  // DM's `orbital_media` rows (which makes save-to-device refuse DM media) and
  // dropped its FTS rows (local DM search came back empty).
  //
  // RESIDUE: nothing else deletes DM thread rows. There is no thread-level
  // delete-stale reconcile, and `loadDmConversations` only upserts — so after
  // this fix a DM's cached threads and replies persist until `localWipe`. That
  // covers a peer-deleted DM, a blocked peer's DM (hidden at read time, and
  // therefore not search-reachable either) and server-side thread takedowns.
  // Accepted trade: the behaviour being replaced destroys every DM cache on
  // every launch. A thread-level reconcile is the follow-up.
  if (isDatabaseInitialized()) {
    try {
      // Both reads are live and there is no await between them, so the two
      // views of the store agree.
      const dmIds = liveDmIds();
      const keep = new Set(keepIdsForReconcile(conversations));
      const localConversationIds = getConversationIdsWithThreads();
      const dissolved = localConversationIds.filter(id => !keep.has(id));

      // FAIL-SAFE: an empty DM set is indistinguishable from a lost or corrupt
      // MMKV blob, and in that state the keep-set silently collapses back to
      // the server group list — which is exactly the #939 behaviour that
      // deleted every DM. A stale cache is recoverable, a deleted one is not,
      // so when the store knows of no DM at all we skip the whole pass rather
      // than guess which unrecognised local id is safe to delete.
      //
      // Trade: an account that genuinely has no DMs never purges a dissolved
      // orbit's threads until it has one. That is cache-only — the rows are
      // already unreachable (the conversation is gone from every list), and
      // `localWipe` still clears them.
      const purgeIsSafe = dmIds.length > 0;

      if (dissolved.length > 0 && purgeIsSafe) {
        const db = getDatabase();
        db.executeSync('BEGIN IMMEDIATE');
        try {
          for (const localId of dissolved) {
            // Replies BEFORE threads: deleteRepliesForConversation selects its
            // rows through `orbital_threads` (migration 004 dropped the
            // cascade), so deleting the thread rows first leaks every reply.
            deleteRepliesForConversation(localId);
            deleteThreadsForConversation(localId);
          }
          db.executeSync('COMMIT');
        } catch (txError) {
          db.executeSync('ROLLBACK');
          throw txError;
        }
        // #923 PR B2: the quarantine rows for those conversations, AFTER the
        // commit. The table must not outlive its orbit — a row whose thread is
        // gone hides nothing, but it would keep counting towards coverage and
        // would survive as bookkeeping for an orbit this device has left. Its
        // own statement, outside the transaction, so a failure here cannot roll
        // the content purge back.
        for (const localId of dissolved) {
          clearQuarantine(localId);
        }
      } else if (dissolved.length > 0 && __DEV__) {
        console.warn(
          '[loadConversations] purge skipped:',
          dissolved.length,
          'unrecognised local conversation(s) and no DM row in the store',
        );
      }
    } catch (e) {
      if (__DEV__) console.warn('[loadConversations] cleanup failed:', e instanceof Error ? e.message : e);
    }
  }

  // Live read, not the pre-await `store` snapshot: a WS delivery or a screen
  // can have selected a conversation while the awaits above were in flight,
  // and overwriting that selection would yank the user off their screen.
  const liveStore = useAppStore.getState();
  if (liveStore.activeConversationId === null && conversations.length > 0) {
    liveStore.setActiveConversation(conversations[0].id);
  }
}

export async function createOrbit(name: string): Promise<{ groupId: string }> {
  const groupId = generateUUID();
  const { key, keyBase64 } = generateGroupKey();
  const encryptedName = encryptGroupName(name, key);
  const { publicKey: ownPubKey } = getIdentityKeyPair();
  const wrappedBase64 = wrapGroupKey(key, ownPubKey, groupId);

  const response = await createGroup({
    groupId,
    encryptedName,
    wrappedGroupKey: wrappedBase64,
  });

  persistGroupKey(response.groupId, keyBase64);

  const now = Date.now();
  const store = useAppStore.getState();
  store.upsertConversation({
    id: response.groupId,
    type: 'group',
    name,
    memberCount: 1,
    active: true,
    lastMessageAt: null,
    unreadCount: 0,
    lastReadAt: now,
    createdAt: now,
    updatedAt: now,
    // `contentRetentionDays` is deliberately OMITTED (#923 §0b): the create
    // response does not carry the orbit's retention window, and an absent field
    // reads as "not loaded", which keeps media. The old explicit `null` meant
    // "never expires" — a value that licenses a destructive teardown — on a row
    // nobody had read the retention of yet. The next group list writes the real
    // value. Omission cannot clobber a known value here: this is a brand-new
    // orbit, so no prior row exists, and `upsertConversation` replaces the row
    // wholesale rather than spreading over it.
  });
  store.setActiveConversation(response.groupId);

  return { groupId: response.groupId };
}

export async function createInviteCode(
  groupId: string,
  targetEmail: string,
): Promise<string> {
  if (!groupId) throw new Error('groupId is required');
  if (!targetEmail) throw new Error('targetEmail is required');
  const code = inviteCrypto.generateInviteCode();

  const groupKey = await getOrFetchGroupKey(groupId);
  const encryptedGroupKey = inviteCrypto.encryptGroupKeyForInvite(groupKey, code, groupId);

  await generateInviteCodeApi(groupId, targetEmail, {code, encryptedGroupKey});

  return code;
}

function mapDmResponse(response: DmResponse): Conversation {
  // Viewing guard: if the user is currently looking at this conversation,
  // force unreadCount to 0 to avoid showing stale server counts
  const viewingId = useAppStore.getState().viewingConversationId;
  const unreadCount = response.groupId === viewingId ? 0 : (response.unreadCount ?? 0);

  return {
    id: response.groupId,
    type: 'direct',
    name: response.recipient.username,
    // The DM-peer resolver's first-choice source (#908). It MUST be written
    // here and not only in startDm: mergeDmRecency returns {...incoming}, so a
    // field this mapper omits is dropped on the next list load.
    peerUserId: response.recipient.id,
    memberCount: 2,
    active: true,
    lastMessageAt: response.lastMessageAt
      ? new Date(response.lastMessageAt).getTime()
      : null,
    unreadCount,
    lastReadAt: response.lastReadAt ? new Date(response.lastReadAt).getTime() : null,
    createdAt: new Date(response.createdAt).getTime(),
    updatedAt: new Date(response.createdAt).getTime(),
  };
}


/**
 * Merge a freshly mapped DM row over whatever is already in the store (#883).
 *
 * A DM list response is a SNAPSHOT: by the time it is applied, a WebSocket
 * message or a local mark-read may already have moved this row forward. Writing
 * the response wholesale — what `loadDmConversations` used to do — is what made
 * refreshes move DMs backwards and restored a badge the user had just cleared.
 *
 * Recency takes the max of both sides via `maxTimestamp`, so it can only ever
 * move forward and no NaN can enter a persisted field.
 *
 * Unread is server-authoritative EXCEPT when the response is demonstrably
 * staler than local state, in this precedence:
 *  1. local `lastMessageAt` is newer than the server's -> keep the LOCAL count.
 *     The response predates a WS message that already incremented it; applying
 *     the server's number would silently drop that increment.
 *  2. a mark-read for this DM is still pending (`readPending`: debounced via
 *     MARK_READ_DEBOUNCE_MS or in flight) -> force 0. The server hasn't been
 *     told yet, so its count is about to be wrong. This is deliberately a
 *     pending-request check, not a `lastReadAt` comparison: the local
 *     watermark is device-clock and the server's is server-clock, and a
 *     mark-read that never lands (offline, swallowed error) would otherwise
 *     leave local > server forever and zero every later badge.
 *  3. otherwise the server count wins.
 *
 * Rule 1 is checked first on purpose: a message that arrives AFTER a local read
 * must still badge. For the conversation the user is currently viewing both
 * sides are 0 anyway — `mapDmResponse` zeroes the incoming count, focus runs
 * `markConversationRead`, and the WS path skips increments for the viewed row.
 *
 * ## `authoritative` — the per-viewer mode (#897)
 *
 * Since Backend #301/#306 a DM's `last_message_at` and `unread_count` are
 * PER-VIEWER and block-filtered, so both may legitimately go DOWN: blocking
 * the other party stops their messages from counting. Under the rules above
 * that is unreachable — a block lowers the server's values below the
 * WS-bumped local ones for exactly the DMs carrying a pre-block badge, rule 1
 * fires, and `existing.unreadCount` re-latches the stale badge on every
 * refresh (and `conversations` is MMKV-persisted, so it survives a relaunch).
 *
 * `authoritative: true` therefore SKIPS rule 1 and takes the server's
 * `lastMessageAt` (healed through `maxTimestamp`, so it may lower or be `null`)
 * and its `unreadCount`. Rule 2 still wins: a pending mark-read forces 0, so an
 * authoritative response cannot resurrect a badge the user just cleared.
 * `lastReadAt` and `updatedAt` stay max-merged — neither is a per-viewer,
 * block-filtered value. Rule 1 cannot simply be re-applied for the block case
 * because "local recency is newer" is exactly what a block PRODUCES; only
 * `loadDmConversations`, holding a pre-request snapshot, can tell that apart
 * from a WS message that landed mid-request, so it decides and passes the flag.
 *
 * ## `keepLocalRecency` — the request-ordering mode (#906 review)
 *
 * When the blocked set changed WHILE the list request was in flight, the
 * response may predate the block and so cannot be authoritative; but demoting
 * it to the max-merge would re-latch the very stale high value the
 * authoritative mode exists to lower. So the LIVE row's `lastMessageAt` and
 * `unreadCount` win outright (rule 2 still forces 0 for a pending mark-read),
 * the rest of the incoming row is written, and the post-block refresh that
 * caused the generation bump supplies the corrected numbers moments later.
 *
 * Pure: it reads no store state, so the merge rules are testable on their own.
 */
export function mergeDmRecency(
  existing: Conversation | undefined,
  incoming: Conversation,
  readPending = false,
  options?: { authoritative?: boolean; keepLocalRecency?: boolean },
): Conversation {
  if (!existing) {
    // First insert: `mapDmResponse` parses server timestamps unguarded, so
    // sanitize here too — this is the only path that skips the max-merge.
    return {
      ...incoming,
      lastMessageAt: maxTimestamp(incoming.lastMessageAt, null),
      lastReadAt: maxTimestamp(incoming.lastReadAt, null),
    };
  }

  const keepLocalRecency = options?.keepLocalRecency === true;
  const authoritative = !keepLocalRecency && options?.authoritative === true;

  const localMessageAt = maxTimestamp(existing.lastMessageAt, null) ?? 0;
  const serverMessageAt = maxTimestamp(incoming.lastMessageAt, null) ?? 0;

  let unreadCount: number;
  if (keepLocalRecency) {
    // The live row wins, but a pending mark-read still forces 0 (rule 2).
    unreadCount = readPending ? 0 : existing.unreadCount;
  } else if (!authoritative && localMessageAt > serverMessageAt) {
    // Rule 1 stays ahead of rule 2 in the merging mode (#883): a message that
    // arrives AFTER a local read must still badge.
    unreadCount = existing.unreadCount;
  } else if (readPending) {
    unreadCount = 0;
  } else {
    unreadCount = incoming.unreadCount;
  }

  return {
    ...incoming,
    lastMessageAt: keepLocalRecency
      ? maxTimestamp(existing.lastMessageAt, null)
      : authoritative
        ? maxTimestamp(incoming.lastMessageAt, null)
        : maxTimestamp(existing.lastMessageAt, incoming.lastMessageAt),
    lastReadAt: maxTimestamp(existing.lastReadAt, incoming.lastReadAt),
    updatedAt: maxTimestamp(existing.updatedAt, incoming.updatedAt) ?? incoming.updatedAt,
    unreadCount,
  };
}

// ---------------------------------------------------------------------------
// Ensure a DM conversation exists in the store (on-demand, for WS handlers)
// ---------------------------------------------------------------------------

const ensureDmInflight = new Map<string, Promise<Conversation | null>>();

export async function ensureDmConversation(groupId: string): Promise<Conversation | null> {
  const store = useAppStore.getState();
  const existing = store.conversations[groupId];
  if (existing) return existing;

  const inflight = ensureDmInflight.get(groupId);
  if (inflight) return inflight;

  const promise = (async () => {
    try {
      const session = captureSession();
      if (!session) return null;

      const dms = await listDms();
      const dm = dms.find(d => d.groupId === groupId);
      if (!dm) return null;

      if (dm.wrappedGroupKey && dm.wrappedBy) {
        try {
          await resolveRemoteIdentityKey(dm.wrappedBy, session.userId);
        } catch { /* identity key resolution failed */ }
        try {
          await processReceivedGroupKey(dm.groupId, dm.wrappedGroupKey, dm.wrappedBy);
        } catch {
          if (__DEV__) console.warn('[ensureDmConversation] key processing failed');
        }
      }

      const conversation = mapDmResponse(dm);
      if (isSessionStale(session)) return null;
      const storeNow = useAppStore.getState();
      // The early return above means this is normally an insert. It is still
      // merged (#883): `listDms` is awaited, so a WS bump or a mark-read can
      // have created the row in the meantime, and this snapshot must not undo
      // it. Merging an absent row returns `conversation` unchanged.
      const merged = mergeDmRecency(
        storeNow.conversations[groupId],
        conversation,
        isMarkReadPending(groupId),
      );
      storeNow.upsertConversation(merged);

      storeNow.mergeContacts([{
        id: dm.recipient.id,
        username: dm.recipient.username,
        displayName: null,
        avatarPath: dm.recipient.avatarUrl ?? null,
        conversationIds: [dm.groupId],
        avatarEncryptedKey: dm.recipient.avatarEncryptedKey ?? null,
        avatarKeyIv: dm.recipient.avatarKeyIv ?? null,
        avatarDigest: dm.recipient.avatarDigest ?? null,
      }]);

      return merged;
    } finally {
      ensureDmInflight.delete(groupId);
    }
  })();

  ensureDmInflight.set(groupId, promise);
  return promise;
}

export async function loadDmConversations(): Promise<void> {
  const session = captureSession();
  if (!session) return;

  // Captured BEFORE the request: it is what lets a per-viewer server lowering
  // (#897 — a block stops counting the other party's messages) be told apart
  // from a WS message that landed while the request was in flight. Sound as a
  // snapshot because `upsertConversation` replaces the map immutably.
  const conversationsBefore = useAppStore.getState().conversations;
  // Captured with the snapshot (#906 review): a block landing while this
  // request is in flight makes the response's per-viewer values stale.
  const blockedGenerationBefore = useAppStore.getState().blockedUsersGeneration;

  const dms = await listDms();

  const uniqueSenders = new Set<string>();
  for (const dm of dms) {
    if (dm.wrappedGroupKey && dm.wrappedBy) {
      uniqueSenders.add(dm.wrappedBy);
    }
  }
  if (uniqueSenders.size > 0) {
    await Promise.all(
      Array.from(uniqueSenders).map((id) =>
        resolveRemoteIdentityKey(id, session.userId).catch(() => {}),
      ),
    );
  }

  for (const dm of dms) {
    if (dm.wrappedGroupKey) {
      try {
        await processReceivedGroupKey(dm.groupId, dm.wrappedGroupKey, dm.wrappedBy);
      } catch {
        if (__DEV__) console.warn('[loadDmConversations] invalid group key for', dm.groupId);
      }
    }
  }

  // Self-wrap recovery: re-upload local keys the server is missing
  // MUST run as a separate loop AFTER processReceivedGroupKey completes
  await Promise.all(
    dms
      .filter(d => !d.wrappedGroupKey)
      .map(d => selfWrapIfNeeded(d.groupId).catch((e) => {
        if (__DEV__) console.warn('[loadDmConversations] self-wrap failed', d.groupId, e);
      }))
  );

  const conversations = dms.map(mapDmResponse);
  // Did the server SEND `last_message_at` for this DM, or omit it? Keyed by id
  // off the RAW payload, never positionally.
  const serverSentById = new Map(
    dms.map((dm) => [dm.groupId, dm.lastMessageAt !== undefined]),
  );

  if (isSessionStale(session)) return;
  const store = useAppStore.getState();
  const blockedSetChanged = store.blockedUsersGeneration !== blockedGenerationBefore;
  for (const conversation of conversations) {
    // Merge, never overwrite (#883). State is re-read per row because each
    // upsert replaces the map — `store.conversations` is a stale snapshot after
    // the first iteration.
    const existing = useAppStore.getState().conversations[conversation.id];
    // A row that moved forward (or appeared) while the request was in flight
    // carries a WS bump the response cannot know about; anything else makes
    // the server's per-viewer values authoritative, so a block can lower them.
    const snapshot = conversationsBefore[conversation.id];
    const bumpedMidRequest =
      existing !== undefined &&
      (snapshot === undefined ||
        (maxTimestamp(existing.lastMessageAt, null) ?? 0) >
          (maxTimestamp(snapshot.lastMessageAt, null) ?? 0) ||
        // The badge can move WITHOUT the recency (#906 review):
        // `bumpLastMessageAt` no-ops on an out-of-order timestamp while
        // `incrementUnreadCount` still fires, so an unread increment alone is
        // also a mid-request bump.
        existing.unreadCount > snapshot.unreadCount);
    store.upsertConversation(
      mergeDmRecency(existing, conversation, isMarkReadPending(conversation.id), {
        authoritative: serverSentById.get(conversation.id) === true && !bumpedMidRequest,
        // A response that may predate the block/unblock must not write its
        // per-viewer values at all — the live row wins and the refresh that
        // bumped the generation brings the corrected ones.
        keepLocalRecency: blockedSetChanged && existing !== undefined,
      }),
    );
  }

  // Merge DM recipients into the contacts store so they're discoverable
  // in the New Chat contact picker
  const dmContacts: Contact[] = dms.map((dm) => ({
    id: dm.recipient.id,
    username: dm.recipient.username,
    displayName: null,
    avatarPath: dm.recipient.avatarUrl ?? null,
    conversationIds: [dm.groupId],
    avatarEncryptedKey: dm.recipient.avatarEncryptedKey ?? null,
    avatarKeyIv: dm.recipient.avatarKeyIv ?? null,
    avatarDigest: dm.recipient.avatarDigest ?? null,
  }));
  if (dmContacts.length > 0) {
    store.mergeContacts(dmContacts);
  }

  // Fire-and-forget identity checks for ALL stored identity keys.
  // Covers both DM recipients and orbit members.
  // Lazy imports avoid pulling DB/crypto into test contexts.
  Promise.all([
    import('../database/repositories/signalIdentityKeyRepository'),
    import('./verificationService'),
  ]).then(([{ getAllIdentityKeys }, { checkIdentityAndNotify }]) => {
    if (isSessionStale(session)) return;
    const allKeys = getAllIdentityKeys();
    for (const key of allKeys) {
      if (key.address !== 'local' && key.address !== session.userId) {
        checkIdentityAndNotify(key.address, session.userId).catch(() => {});
      }
    }
  }).catch(() => {});
}

export async function startDm(
  recipientId: string,
): Promise<{ conversationId: string; recipientName: string }> {
  // FIRST statement (#908): a group key must never be generated or wrapped to
  // someone the user has blocked, and no DM row may be created for them. The
  // screen's own guard is UX only — this is the enforcement point.
  if (useAppStore.getState().blockedUserIds.includes(recipientId)) {
    throw new BlockedRecipientError(recipientId);
  }

  const groupId = generateUUID();
  const { key, keyBase64 } = generateGroupKey();
  const { publicKey: ownPubKey } = getIdentityKeyPair();
  const wrappedBase64 = wrapGroupKey(key, ownPubKey, groupId);

  const currentUserId = useAppStore.getState().userId;
  let recipientWrappedGroupKey: string | undefined;
  if (currentUserId) {
    try {
      // Deliberately always-fetch here: startDm has no server-carried key
      // channel (the DM doesn't exist yet), so we must hit the pre-key bundle
      // API.  A stale TOFU cache after identity reset would wrap to the
      // recipient's destroyed old key.
      const { publicKey: recipientPubKey, identityChanged } =
        await refreshAndCompareIdentityKey(recipientId, currentUserId);
      if (identityChanged) {
        useAppStore.getState().setContactVerifiedStatus(
          recipientId,
          VerifiedStatus.Unverified,
        );
      }
      recipientWrappedGroupKey = wrapGroupKey(key, recipientPubKey, groupId);
    } catch {
      // Recipient key resolution failed — send without recipient wrap
    }
  }

  const response = await createDm({
    groupId,
    recipientId,
    wrappedGroupKey: wrappedBase64,
    recipientWrappedGroupKey: recipientWrappedGroupKey ?? null,
  });

  if (response.isNew) {
    persistGroupKey(response.groupId, keyBase64);
  } else if (response.wrappedGroupKey) {
    try {
      await processReceivedGroupKey(response.groupId, response.wrappedGroupKey, response.wrappedBy);
    } catch {
      if (__DEV__) console.warn('[startDm] failed to process existing DM key');
    }
  }

  const now = Date.now();
  const store = useAppStore.getState();
  const existing = store.conversations[response.groupId];
  if (existing) {
    // Starting a DM that already exists — picking an existing contact in New
    // Chat — must not reset it (#883). The old unconditional literal below
    // wrote lastMessageAt: null, lastReadAt/createdAt: now and unreadCount: 0,
    // which dropped the DM to the bottom of Chats and erased its badge. Only
    // the display name (it may have changed) and `active` are refreshed.
    store.upsertConversation({
      ...existing,
      name: response.recipient.username,
      // Backfills a row persisted before #908 (the spread keeps everything
      // else), so the DM-peer resolver stops needing the contact scan.
      peerUserId: response.recipient.id,
      active: true,
    });
  } else {
    store.upsertConversation({
      id: response.groupId,
      type: 'direct',
      name: response.recipient.username,
      peerUserId: response.recipient.id,
      memberCount: 2,
      active: true,
      lastMessageAt: null,
      unreadCount: 0,
      lastReadAt: now,
      createdAt: now,
      updatedAt: now,
    });
  }

  return {
    conversationId: response.groupId,
    recipientName: response.recipient.username,
  };
}

export async function fetchCreatorOrbitsDecrypted(): Promise<DecryptedGroup[]> {
  const allGroups = await listGroups();
  const creatorGroups = allGroups.filter((g) => g.isCreator && g.groupType !== 'dm');

  const results: DecryptedGroup[] = [];
  for (const group of creatorGroups) {
    const name = (await decryptGroupNameSafe(group.encryptedName, group.groupId)) ?? group.groupId;
    results.push({
      groupId: group.groupId,
      name,
      memberCount: group.memberCount,
      isCreator: group.isCreator,
    });
  }
  return results;
}

export async function joinOrbit(
  inviteCode: string,
): Promise<{ groupId: string; name: string | null }> {
  const cleanCode = inviteCrypto.stripInviteCode(inviteCode);
  const response = await joinGroup({inviteCode: cleanCode});

  if (response.inviteEncryptedGroupKey) {
    // v2: decrypt group key from invite blob (synchronous key delivery)
    try {
      const groupKey = inviteCrypto.decryptGroupKeyFromInvite(
        response.inviteEncryptedGroupKey,
        cleanCode,
        response.groupId,
      );
      const keyBase64 = arrayBufferToBase64(toArrayBuffer(groupKey));
      persistGroupKey(response.groupId, keyBase64);
      // Self-wrap with ECIES and upload (non-blocking — selfWrapIfNeeded retries on failure)
      selfWrapIfNeeded(response.groupId).catch(() => {});
    } catch {
      if (__DEV__) console.warn('[invite-join] v2 decrypt failed, falling back to async key delivery');
    }
  }

  const decryptedName = await decryptGroupNameSafe(response.encryptedName ?? null, response.groupId);

  const now = Date.now();
  const store = useAppStore.getState();
  store.upsertConversation({
    id: response.groupId,
    type: 'group',
    name: decryptedName,
    memberCount: response.memberCount,
    active: true,
    lastMessageAt: null,
    unreadCount: 0,
    lastReadAt: now,
    createdAt: now,
    updatedAt: now,
    // See the create path: `contentRetentionDays` is OMITTED (#923 §0b), so a
    // just-joined orbit reads as "retention not loaded" (keep) rather than
    // "never expires" (teardown) until the next group list carries the real
    // window.
  });
  store.setActiveConversation(response.groupId);

  return { groupId: response.groupId, name: decryptedName };
}

// ---------------------------------------------------------------------------
// Self-wrap recovery (post-migration key re-upload)
// ---------------------------------------------------------------------------

const selfWrapInflight = new Map<string, Promise<void>>();

export async function selfWrapIfNeeded(groupId: string): Promise<void> {
  // Inflight dedup
  const existing = selfWrapInflight.get(groupId);
  if (existing) return existing;

  const p = _doSelfWrap(groupId);
  selfWrapInflight.set(groupId, p);
  try {
    await p;
  } finally {
    selfWrapInflight.delete(groupId);
  }
}

async function _doSelfWrap(groupId: string): Promise<void> {
  // Check if local key exists
  const localKey = loadPersistedGroupKey(groupId);
  if (!localKey) return;

  // Check if identity key pair is available
  let ownPubKey: ArrayBuffer;
  try {
    const { publicKey } = getIdentityKeyPair();
    ownPubKey = publicKey;
  } catch {
    return; // Identity keys not loaded yet
  }

  // Populate in-memory cache BEFORE network call
  setCachedGroupKey(groupId, localKey);

  // ECIES-wrap to self
  const wrapped = wrapGroupKey(localKey, ownPubKey, groupId);

  try {
    await selfWrapGroupKey(groupId, wrapped);
    evictPendingCache(groupId);
  } catch (e) {
    // 409 = another device beat us, silently ignore
    if (e instanceof ApiError && e.statusCode === 409) return;
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Pending wraps fulfillment
// ---------------------------------------------------------------------------

let lastPendingWrapsSweep = 0;
const PENDING_WRAPS_DEBOUNCE_MS = 60_000;

/** Maximum conversations to sweep per fulfillPendingWraps call */
const MAX_SWEEP_CONVERSATIONS = 10;

/** Maximum pending members to wrap per conversation */
const MAX_WRAPS_PER_CONVERSATION = 5;

/**
 * Wrap and deliver the group key for a single pending member.
 *
 * Resolves the target's identity key — preferring the server-carried key from
 * the pending-wraps response to avoid a round-trip, with an always-fetch
 * fallback — then ECIES-wraps the group key and submits it.
 *
 * Throws on failure (network, missing key, submit error). Callers decide
 * whether to swallow or surface the error.
 *
 * @param conversationId - The group/DM whose key is being wrapped.
 * @param target - The member to wrap for. `identityPublicKey` is the base64-
 *   encoded identity key from the pending-wraps response (optional fast path).
 */
export async function wrapKeyForMember(
  conversationId: string,
  target: { userId: string; identityPublicKey?: string },
): Promise<void> {
  const session = captureSession();
  if (!session) throw new Error('No active session');

  const groupKey = await getOrFetchGroupKey(conversationId);

  let targetPubKey: ArrayBuffer;
  let identityChanged: boolean;

  // Prefer the server-carried identity key from the pending-wraps
  // response (avoids an extra fetchRemoteIdentityKeyBundle round-trip).
  // The server is already the key directory — both reviewers confirmed
  // no trust-model delta vs. the old always-fetch path.
  //
  // BOUNDED RACE NOTE (crypto plan-review M-4): a pending-wraps row
  // snapshot taken across a key reset carries the pre-reset key.
  // This is a bounded race no worse than the old always-fetch path;
  // wraps produced from it are dead-on-arrival and the recipient's
  // next reset/pending cycle re-covers all groups.
  if (
    typeof target.identityPublicKey === 'string' &&
    target.identityPublicKey.length > 0
  ) {
    try {
      const decoded = new Uint8Array(base64ToArrayBuffer(target.identityPublicKey));
      const keyBytes = normalizeIdentityKey(decoded);
      const result = compareAndPersistIdentityKey(target.userId, keyBytes);
      targetPubKey = result.publicKey;
      identityChanged = result.identityChanged;
    } catch {
      // Malformed/wrong-length key — fall back to always-fetch
      const result = await refreshAndCompareIdentityKey(target.userId, session.userId);
      targetPubKey = result.publicKey;
      identityChanged = result.identityChanged;
    }
  } else {
    // Field absent or empty — defensive fallback to always-fetch
    const result = await refreshAndCompareIdentityKey(target.userId, session.userId);
    targetPubKey = result.publicKey;
    identityChanged = result.identityChanged;
  }

  if (identityChanged) {
    useAppStore.getState().setContactVerifiedStatus(
      target.userId,
      VerifiedStatus.Unverified,
    );
  }
  const wrapped = wrapGroupKey(groupKey, targetPubKey, conversationId);
  await submitWrappedKey(conversationId, target.userId, wrapped);
}

/**
 * Thin wrapper re-exporting the API-layer `getPendingWraps` so screens
 * consume service-layer functions only (never import from `services/api/`).
 */
export function getPendingWrapsForGroup(
  groupId: string,
): Promise<Array<{ userId: string; identityPublicKey: string }>> {
  return getPendingWraps(groupId);
}

/**
 * Proactively wrap and deliver group keys to members who are still waiting.
 * Debounced to at most once per minute to avoid hammering the API.
 *
 * Follows the same pattern as handleWrapKeyRequest in messageHandler.ts:
 * resolve the target's identity key via the pre-key bundle API, then ECIES-wrap.
 */
export async function fulfillPendingWraps(): Promise<void> {
  const now = Date.now();
  if (now - lastPendingWrapsSweep < PENDING_WRAPS_DEBOUNCE_MS) return;
  lastPendingWrapsSweep = now;

  const session = captureSession();
  if (!session) return;

  const conversations = useAppStore.getState().conversations;
  // Sweep ALL conversation types — DMs (type: 'direct') rely solely on
  // one-shot WS fan-out with no polling backstop, so they need this periodic
  // sweep just as much as groups.  The cap (MAX_SWEEP_CONVERSATIONS) spans
  // both types.  Calls are event-driven (debounced, not periodic), so
  // ordering must not starve either type — we round-robin interleave DMs
  // and groups rather than using insertion order.
  //
  // Note: the backstop runs on the KEY-HOLDER's device; a pending member
  // cannot query its own pending rows — getPendingWraps returns 403
  // FORBIDDEN_PENDING_MEMBER for them, which the existing catch below
  // swallows by design.
  const allConversations = Object.values(conversations);
  // `liveDmIds` re-reads the store, but there is no await between it and the
  // `conversations` read above, so the two lists stay consistent.
  const dmIds = liveDmIds();
  const groupIds = allConversations.filter(c => c.type !== 'direct').map(c => c.id);

  // Round-robin interleave: alternate DM/group; when one list runs out, fill
  // remaining slots from the other.
  const conversationIds: string[] = [];
  let di = 0;
  let gi = 0;
  while (conversationIds.length < MAX_SWEEP_CONVERSATIONS && (di < dmIds.length || gi < groupIds.length)) {
    if (di < dmIds.length) conversationIds.push(dmIds[di++]);
    if (conversationIds.length < MAX_SWEEP_CONVERSATIONS && gi < groupIds.length) {
      conversationIds.push(groupIds[gi++]);
    }
  }

  for (const conversationId of conversationIds) {
    if (isSessionStale(session)) return;
    try {
      const pending = await getPendingWraps(conversationId);
      if (pending.length === 0) continue;

      for (const member of pending.slice(0, MAX_WRAPS_PER_CONVERSATION)) {
        try {
          await wrapKeyForMember(conversationId, member);
        } catch {
          // Skip members whose identity key can't be resolved
        }
      }
    } catch {
      // Skip conversations where we don't have a key (we're the pending one)
    }
  }
}

// ---------------------------------------------------------------------------
// Contact hydration from orbit membership
// ---------------------------------------------------------------------------

let lastContactHydration = 0;
const CONTACT_HYDRATION_DEBOUNCE_MS = 60_000;
let hydrateInflight: Promise<void> | null = null;

/**
 * Populate the contacts store with members from all orbits.
 * Debounced to at most once per minute with in-flight coalescing.
 * Also reconciles removed members.
 */
export async function hydrateContactsFromOrbits(): Promise<void> {
  const now = Date.now();
  if (now - lastContactHydration < CONTACT_HYDRATION_DEBOUNCE_MS) return;
  if (hydrateInflight) return hydrateInflight;

  hydrateInflight = doHydrateContacts();
  try { await hydrateInflight; } finally { hydrateInflight = null; }
}

async function doHydrateContacts(): Promise<void> {
  const session = captureSession();
  if (!session) return;

  const groupConvs = Object.values(useAppStore.getState().conversations).filter(
    (c) => c.type === 'group',
  );
  if (groupConvs.length === 0) return;

  const results = await Promise.all(
    groupConvs.map((conv) =>
      getGroupMembers(conv.id)
        .then((members) => ({ convId: conv.id, members, ok: true }))
        .catch(() => ({ convId: conv.id, members: [] as GroupMember[], ok: false })),
    ),
  );

  if (isSessionStale(session)) return;
  const store = useAppStore.getState();

  const incoming: Contact[] = [];
  const serverMemberIds = new Set<string>();
  const succeededConvIds = new Set<string>();

  for (const { convId, members, ok } of results) {
    if (ok) succeededConvIds.add(convId);
    for (const member of members) {
      if (member.userId === session.userId) continue;
      serverMemberIds.add(member.userId);
      incoming.push({
        id: member.userId,
        username: member.username,
        displayName: member.displayName || member.username,
        avatarPath: member.avatarUrl ?? null,
        conversationIds: [convId],
        avatarEncryptedKey: member.avatarEncryptedKey ?? null,
        avatarKeyIv: member.avatarKeyIv ?? null,
        avatarDigest: member.avatarDigest ?? null,
      });
    }
  }

  if (incoming.length > 0) {
    store.mergeContacts(incoming);
  }

  if (succeededConvIds.size > 0) {
    lastContactHydration = Date.now();
  }

  // Reconcile: remove contacts whose only conversationIds were successfully
  // fetched orbits and who are no longer in any of those orbits on the server.
  // Skip orbits where the fetch failed to avoid false-positive deletions.
  if (succeededConvIds.size === 0) return;
  const latestContacts = useAppStore.getState().contacts;
  for (const [id, contact] of Object.entries(latestContacts)) {
    if (
      !serverMemberIds.has(id) &&
      (contact.conversationIds ?? []).every((cid) =>
        succeededConvIds.has(cid),
      )
    ) {
      useAppStore.getState().removeContact(id);
    }
  }
}

// ---------------------------------------------------------------------------
// Single-contact avatar refresh (triggered by avatar_changed WS event)
// ---------------------------------------------------------------------------

const refreshAvatarInflight = new Map<string, Promise<void>>();

/**
 * Re-fetch a single contact's avatar metadata from the server.
 *
 * Called after an avatar_changed broadcast to pick up the new encrypted
 * avatar key, IV, and digest without waiting for a full hydration cycle.
 *
 * Skips the current user (own avatar is handled differently) and contacts
 * that only belong to DM conversations (DMs have no avatar key rows).
 */
export async function refreshContactAvatar(userId: string): Promise<void> {
  const session = captureSession();
  if (!session || userId === session.userId) return;

  const store = useAppStore.getState();
  const contact = store.contacts[userId];
  if (!contact || !contact.conversationIds?.length) return;

  // Filter to group-type conversations (DMs have no avatar key rows)
  const groupConvId = contact.conversationIds.find(
    (cid) => store.conversations[cid]?.type === 'group',
  );
  if (!groupConvId) return;

  // Inflight dedup
  const existing = refreshAvatarInflight.get(userId);
  if (existing) return existing;

  const work = (async () => {
    try {
      const members = await getGroupMembers(groupConvId);
      if (isSessionStale(session)) return;

      const member = members.find((m) => m.userId === userId);
      if (!member) return;

      useAppStore.getState().mergeContacts([{
        id: member.userId,
        username: member.username,
        displayName: member.displayName || member.username,
        avatarPath: member.avatarUrl ?? null,
        conversationIds: [groupConvId],
        avatarEncryptedKey: member.avatarEncryptedKey ?? null,
        avatarKeyIv: member.avatarKeyIv ?? null,
        avatarDigest: member.avatarDigest ?? null,
      }]);
    } finally {
      refreshAvatarInflight.delete(userId);
    }
  })();

  refreshAvatarInflight.set(userId, work);
  return work;
}

// ---------------------------------------------------------------------------
// markConversationReadEverywhere — local + debounced remote
// ---------------------------------------------------------------------------

const markReadTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** In-flight `markGroupRead` calls per conversation (a count: calls can overlap). */
const markReadInflight = new Map<string, number>();
const MARK_READ_DEBOUNCE_MS = 3_000;

/**
 * True while a mark-read for this conversation has not reached the server yet
 * (debounce timer armed, or request in flight). `mergeDmRecency` uses it to
 * know the server's unread count is about to be superseded (#883).
 */
export function isMarkReadPending(conversationId: string): boolean {
  return markReadTimers.has(conversationId) || markReadInflight.has(conversationId);
}

/**
 * Mark a conversation as read locally (immediate) AND on the server (debounced 3s).
 * The server call is fire-and-forget — errors are swallowed because the local
 * mark-read already cleared the badge in the UI.
 */
export function markConversationReadEverywhere(conversationId: string): void {
  const store = useAppStore.getState();
  store.markConversationRead(conversationId);

  // Debounce the remote call per conversation ID
  const existing = markReadTimers.get(conversationId);
  if (existing) clearTimeout(existing);

  markReadTimers.set(
    conversationId,
    setTimeout(() => {
      markReadTimers.delete(conversationId);
      markReadInflight.set(conversationId, (markReadInflight.get(conversationId) ?? 0) + 1);
      markGroupRead(conversationId)
        .catch(() => {
          // Fire-and-forget — server watermark will catch up on next load
        })
        .finally(() => {
          const left = (markReadInflight.get(conversationId) ?? 1) - 1;
          if (left > 0) markReadInflight.set(conversationId, left);
          else markReadInflight.delete(conversationId);
        });
    }, MARK_READ_DEBOUNCE_MS),
  );
}

// ---------------------------------------------------------------------------
// Session cleanup
// ---------------------------------------------------------------------------

export function clearConversationServiceState(): void {
  sessionGeneration++;
  selfWrapInflight.clear();
  ensureDmInflight.clear();
  refreshAvatarInflight.clear();
  pendingNameRegistry.clear();
  retryAllInflight = null;
  hydrateInflight = null;
  lastPendingWrapsSweep = 0;
  lastContactHydration = 0;
  // Clear debounced mark-read timers
  for (const timer of markReadTimers.values()) {
    clearTimeout(timer);
  }
  markReadTimers.clear();
  markReadInflight.clear();
}
