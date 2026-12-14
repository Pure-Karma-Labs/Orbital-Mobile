/**
 * Decrypted, UI-ready types for Orbital-Mobile store layer.
 *
 * These are what components consume — they hold plain strings for titles/bodies
 * (decrypted from the Uint8Array encrypted versions in database.ts).
 *
 * The encryption boundary is: database rows hold encrypted Uint8Array blobs;
 * these store types hold the post-decryption strings used in the UI.
 */

import type {
  ConversationType,
  ThreadContentType,
  DraftContextType,
} from './database';
import type { NotificationPrefs, MuteTargetType } from './api';
import type { ImportSource } from '../services/metaImport/types';
import { VerifiedStatus } from './database';

// ============================================================
// Shared
// ============================================================

/**
 * Optimistic-write state of a store row.
 *
 * `'failed'` has no production writer since #749: both failure paths in
 * threadService now remove the optimistic row instead of marking it. The member
 * (and `update*SyncStatus`) are kept because the suites still build full store
 * shapes around them; they can go once those stop mocking the whole slice.
 */
export type SyncStatus = 'synced' | 'pending' | 'syncing' | 'failed';

// ============================================================
// Domain types (decrypted, UI-ready)
// ============================================================

export interface Conversation {
  id: string;
  type: ConversationType;
  name: string | null;
  memberCount: number;
  /** Converted from 0|1 integer in database */
  active: boolean;
  // NOTE (#449): the dead `muteUntil` field was removed here — it was always
  // hardcoded null and never read. Per-target muting lives in
  // NotificationState.mutedTargets (server-authoritative). The SQLite
  // `conversations.mute_until` column is retained untouched.
  lastMessageAt: number | null;
  unreadCount: number;
  /** Epoch ms snapshot from server load — when the user last read this conversation */
  lastReadAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** Whether the current user is the orbit creator/owner. Updated via WS owner_changed. */
  isCreator?: boolean;
  /**
   * DM only: the other member's user id (#908). Sourced from
   * `DmResponse.recipient.id` (list) and `CreateDmResponse.recipient.id`
   * (startDm). MUST be written by `mapDmResponse`: `mergeDmRecency` returns
   * `{...incoming}`, so a field written only by `startDm` /
   * `ensureDmConversation` would be erased on the next `loadDmConversations`.
   * Absent on rows persisted before #908 until the next DM list load.
   */
  peerUserId?: string;
  /**
   * Orbit only: days before the retention sweep deletes a thread's content in
   * this orbit; `null` = never expires. Mapped from
   * `GroupResponse.contentRetentionDays`, which the backend already collapses
   * to `null` when the column is missing — `mapGroupResponse` collapses an
   * absent field the same way, matching the other group fields (no
   * absent-vs-null contract on this partition).
   *
   * #928 needs it to warn, before a run starts, that an imported (back-dated)
   * post may be deleted on arrival.
   */
  contentRetentionDays?: number | null;
}

export interface Thread {
  id: string;
  conversationId: string;
  authorId: string;
  /** Author's username — sourced from the API response */
  authorUsername: string;
  /** Decrypted from title_encrypted + title_iv in database */
  title: string | null;
  /** Decrypted from body_encrypted + body_iv in database */
  body: string | null;
  contentType: ThreadContentType;
  /** Converted from 0|1 integer in database */
  pinned: boolean;
  replyCount: number;
  /** Epoch ms */
  lastReplyAt: number | null;
  /** Epoch ms */
  createdAt: number;
  /** Epoch ms */
  updatedAt: number;
  syncStatus: SyncStatus;
  /**
   * Server-supplied plaintext flag (`ThreadResponse.isImport`, Backend #317):
   * this thread came from a Meta archive import. Required, never optional — an
   * absent flag on the wire maps to `false` here, and the WebSocket / optimistic
   * builders set `false` outright.
   *
   * `threadService.resolveImportDisplay` additionally refuses to set it for any
   * conversation that is not a known orbit, so a stray flag on a DM cannot
   * suppress that DM's unread dot.
   */
  isImport: boolean;
  /**
   * The import's source, from the opened import-meta envelope. `null` when the
   * thread is not an import, when the envelope is absent, or when it did not
   * open. DISPLAY ONLY — the envelope's AAD binds the orbit, not the thread.
   */
  importSource: ImportSource | null;
  /**
   * Server media count for this thread. `null` = unknown (a row hydrated from a
   * pre-010 SQLite cache).
   *
   * Includes reply media, is per-viewer (block-filtered), includes expired /
   * tombstoned rows, and is written only at fetch time — so it can lag after a
   * photo reply or a block until the next load. Used for the display-time
   * headline only, never for ordering or state.
   */
  mediaCount: number | null;
}

export interface Reply {
  id: string;
  threadId: string;
  authorId: string;
  /** Author's username — sourced from the API response */
  authorUsername: string;
  /** Decrypted from body_encrypted + body_iv in database */
  body: string | null;
  parentReplyId: string | null;
  /**
   * LEGACY SERVER HINT, not display order (#821). Persisted to SQLCipher and
   * written from the API `level` field (and hardcoded to 1 by the WebSocket
   * handler), so it is unreliable. Display depth comes from `replyTree.ts`,
   * which derives it from the parent chain. Nothing should render this.
   */
  depth: number;
  /** Epoch ms */
  createdAt: number;
  /** Epoch ms */
  updatedAt: number;
  syncStatus: SyncStatus;
}

export interface Contact {
  /** Service ID — matches service_id in signal tables */
  id: string;
  /** Backend username — used for DM contact lookup */
  username: string | null;
  displayName: string | null;
  avatarPath: string | null;
  /** IDs of conversations (groups) this contact is a member of */
  conversationIds: string[];
  /** Identity key verification status — synced from SQLCipher identity store */
  verifiedStatus?: VerifiedStatus;
  /** Encrypted avatar attachment key (AES-GCM ciphertext, base64) */
  avatarEncryptedKey?: string | null;
  /** IV for avatar key decryption (base64) */
  avatarKeyIv?: string | null;
  /** SHA-256 digest of encrypted avatar blob (base64) — presence means encrypted avatar exists */
  avatarDigest?: string | null;
  /** Local file URI for the decrypted avatar image */
  localAvatarUri?: string | null;
}

export interface Draft {
  contextId: string;
  contextType: DraftContextType;
  body: string | null;
  updatedAt: number;
}

// ============================================================
// Auth slice state
// ============================================================

export interface AuthState {
  isAuthenticated: boolean;
  userId: string | null;
  username: string | null;
  displayName: string | null;
  avatarPath: string | null;
  avatarDigest: string | null;
  /**
   * Server-authoritative flag: true when the user must accept the current ToS
   * before accessing the app. Hydrated from login/verify-token responses;
   * cleared by acceptCurrentTerms() on successful POST /api/terms/accept.
   * NOT persisted — re-derived from the server on each session.
   */
  needsTermsAcceptance: boolean;
  /**
   * True when the server returned a 409 on key upload, indicating this device's
   * identity key conflicts with the server's record. Gates the app behind
   * KeyConflictScreen until recovery completes.
   * NOT persisted — transient, reset in setUser/clearAuth.
   */
  identityKeyConflict: boolean;
  /**
   * True while keyRecoveryService.recoverIdentityKeys() is executing.
   * Gates the app on a recovery progress screen (outranks key-conflict).
   * NOT persisted — transient, reset in setUser/clearAuth.
   */
  keyRecoveryInProgress: boolean;
  /**
   * Transient email captured from the login/signup INPUT parameter.
   * Used by key recovery to re-login (LoginResponse has no email field).
   * NOT persisted (PII) — nulled in setUser/clearAuth.
   */
  email: string | null;
  /**
   * How the identity key conflict was detected:
   * - 'local': 409 from this device's key upload or settings-row recovery
   * - 'push': identity_key_reset push from another device
   * Drives skipServerReset in recovery and KeyConflictScreen copy.
   * NOT persisted — transient, reset in setUser/clearAuth.
   */
  conflictSource: 'push' | 'local' | null;
  /**
   * Last non-success result from key recovery, hoisted to the store so the
   * UI can display it even after the screen unmounts/remounts during recovery.
   * NOT persisted — transient, reset in setUser/clearAuth.
   */
  keyRecoveryError: {
    status: 'incorrect_password' | 'rate_limited' | 'needs_email' | 'error';
    message?: string;
  } | null;
  /**
   * True when identity restore was deferred due to a transient network failure.
   * Drives a non-blocking retry banner in the UI. Cleared on successful retry
   * or on setUser/clearAuth.
   * NOT persisted — transient, reset in setUser/clearAuth.
   */
  identityRestoreDeferred: boolean;
}

/** Auth actions — JWT tokens and encryption keys are NOT stored here */
export interface AuthActions {
  setUser: (user: {
    userId: string;
    username: string;
    displayName: string | null;
    avatarPath: string | null;
  }) => void;
  clearAuth: () => void;
  setAuthenticated: (authenticated: boolean) => void;
  updateProfile: (patch: Partial<Pick<AuthState, 'displayName' | 'avatarPath' | 'avatarDigest'>>) => void;
  setNeedsTermsAcceptance: (needs: boolean) => void;
  setIdentityKeyConflict: (conflict: boolean) => void;
  setKeyRecoveryInProgress: (inProgress: boolean) => void;
  setEmail: (email: string | null) => void;
  setConflictSource: (source: 'push' | 'local' | null) => void;
  setKeyRecoveryError: (error: AuthState['keyRecoveryError']) => void;
  setIdentityRestoreDeferred: (deferred: boolean) => void;
}

export type AuthSlice = AuthState & AuthActions;

// ============================================================
// Conversations slice state
// ============================================================

export interface ConversationsState {
  conversations: Record<string, Conversation>;
  /** Ordered by lastMessageAt descending */
  conversationIds: string[];
  activeConversationId: string | null;
  /** The conversation the user is currently viewing (for unread suppression) */
  viewingConversationId: string | null;
  /**
   * groupId -> number of group keys this session has seen DELIVERED for it
   * (#912). A pure reload trigger: the open read screen's load effect depends
   * on its own group's entry, so a heal that lands while the user is staring at
   * an undecryptable conversation re-runs the load with no re-entry.
   *
   * Deliberately NOT persisted (`partializeAppState` excludes it): the value is
   * meaningless across launches — a cold start reloads everything anyway — and
   * a restored counter would make the first render of every screen look like a
   * heal just landed. Cleared by `clearGroupKeyGenerations` on localWipe.
   */
  groupKeyGeneration: Record<string, number>;
}

export interface ConversationsActions {
  setConversations: (conversations: Conversation[]) => void;
  /**
   * Replace all group-type conversations while preserving existing DM conversations.
   * Fixes the load-wipe bug where loadConversations() would erase DM unread counts.
   */
  setGroupConversations: (groupConversations: Conversation[]) => void;
  upsertConversation: (conversation: Conversation) => void;
  removeConversation: (id: string) => void;
  setActiveConversation: (id: string | null) => void;
  updateUnreadCount: (id: string, count: number) => void;
  incrementUnreadCount: (id: string) => void;
  markConversationRead: (id: string) => void;
  setViewingConversation: (id: string | null) => void;
  bumpLastMessageAt: (id: string, timestamp: number) => void;
  /**
   * A group key for `groupId` was just delivered and accepted (#912). Called
   * from `handleWrappedKeyDelivered` AFTER its `getOrFetchGroupKey` resolves,
   * never before: the counter means "content for this group can now decrypt",
   * and a screen that reloads on the promise of a key simply fails again.
   */
  bumpGroupKeyGeneration: (groupId: string) => void;
  /** Drop every generation counter (account switch / local wipe). */
  clearGroupKeyGenerations: () => void;
}

export type ConversationsSlice = ConversationsState & ConversationsActions;

// ============================================================
// Threads slice state
// ============================================================

/**
 * What a list screen needs to render its paging footer (#923).
 *
 * The opaque cursor is deliberately NOT here: it encodes row identity, so it
 * lives only in `threadListWalk`'s in-memory map, which is also the single
 * writer of this record. `hasMore` is the walk's answer ("another page can be
 * requested"), never a raw response field: an error leaves it true, and an
 * exhausted or unsupported walk sets it false.
 */
export interface ThreadListPagingState {
  hasMore: boolean;
  loadingMore: boolean;
  /** The last attempt failed (or was rate-limited): offer a tappable retry. */
  loadMoreFailed: boolean;
  /** The server's per-viewer total for the conversation, from the last page. */
  totalCount: number;
  /**
   * How many times this conversation's walked tail has been DROPPED under the
   * list (#923 review) — a monotonic counter, not a flag, so a screen can tell
   * two reopens apart with one `useRef` and no reset handshake.
   *
   * It moves on a reopen that actually trimmed rows: a `tail: 'drop'` head
   * refresh (an own import settling, an unblock) or an `INVALID_CURSOR`. It
   * does NOT move on a first open, on a plain refresh, or on a reopen of a
   * conversation that had walked nothing — those change nothing under the
   * viewport. It starts again at 0 when the walk is forgotten (the screen left
   * the conversation, or the paging state was wiped).
   *
   * What it is FOR: a reopen deletes rows from under a member who was reading
   * them, leaving the list clamped at the end of the 50-row head page. The
   * screen scrolls back to offset 0 when this value increases.
   */
  reopenCount: number;
}

export interface ThreadsState {
  threads: Record<string, Thread>;
  /** Maps conversationId -> ordered thread IDs */
  threadIdsByConversation: Record<string, string[]>;
  replies: Record<string, Reply>;
  /** Maps threadId -> ordered reply IDs */
  replyIdsByThread: Record<string, string[]>;
  activeThreadId: string | null;
  /** Epoch ms of when the user last viewed each thread (persisted for per-thread unread) */
  threadLastViewedAt: Record<string, number>;
  /**
   * Per-conversation paging state (#923). NOT persisted — see
   * `partializeAppState`, which allowlists the persisted keys and does not
   * include it: a walk is scoped to one viewing, and a restored `hasMore`
   * would offer a page against a cursor that no longer exists in memory.
   */
  threadListPaging: Record<string, ThreadListPagingState>;
}

/**
 * Opt-in merge bypass for a thread write (#897).
 *
 * `authoritativeRecency: true` means "this `lastReplyAt` is the server's own
 * per-viewer answer and may LOWER the stored value" — the only way a block
 * that stops counting a reply can take a thread back down the activity order.
 * Only `threadService.loadThread` / `loadThreadsForGroup` set it, and only
 * after reconciling against a pre-request snapshot, because they are the only
 * callers that can tell a server lowering apart from a reply that landed while
 * the request was in flight. Everything else (WS, own-post, hydration) stays
 * on the never-lower default.
 */
export interface ThreadRecencyWriteOptions {
  authoritativeRecency?: boolean;
}

/**
 * How much of a thread's in-memory state a purge destroys (#923).
 *
 * Three levels, because `threadLastViewedAt` is not like the rest of the
 * state: it is the only PERSISTED, non-reconstructible thing keyed by thread
 * id. Replies and the reply index come back from the server or SQLite; a read
 * watermark exists nowhere else, so dropping it for a row that is merely out
 * of memory gives a thread the member has already read its unread dot back.
 *
 * - `'narrow'` — the entity, its id in the conversation's list, and
 *   `activeThreadId` if it matches. Everything re-fetchable or re-derivable
 *   STAYS: replies, the reply index and the per-thread read watermark. This is
 *   what a 404 dismissal and a quarantine (hide) use, so restoring the row is
 *   free and a DM 404 does not resurrect an unread badge.
 * - `'full'` — the narrow set plus the thread's `replies` and
 *   `replyIdsByThread`. For a row that is out of memory but not gone: the
 *   trim, whose replies would otherwise leak for the life of the session.
 *   KEEPS the watermark.
 * - `'hard-delete'` — the full set plus `threadLastViewedAt`. Only for a row
 *   whose SQLite row and replies have actually been destroyed (§7c), where
 *   there is no thread left for a watermark to be about. (`localWipe` and key
 *   recovery clear the map wholesale and do not come through here.)
 */
export type ThreadPurgeTreatment = 'full' | 'narrow' | 'hard-delete';

export interface ThreadsActions {
  setThreads: (
    conversationId: string,
    threads: Thread[],
    options?: ThreadRecencyWriteOptions,
  ) => void;
  /**
   * Union a page of threads into a conversation's list, additively (#923).
   *
   * The load-more counterpart of {@link ThreadsActions.setThreads}: entities
   * are upserted through the same `resolveRecency` merge, and ids that are
   * already listed keep their position while new ones are appended.
   *
   * Id-array position carries NO display meaning here — both list screens
   * re-sort on every render — so appending is a set union with a stable
   * iteration order, exactly as `appendReplies` is for replies (#821).
   *
   * @returns how many ids this call added to the list, so the caller can stop
   * a follow-up loop that is no longer growing the list.
   */
  mergeThreads: (
    conversationId: string,
    threads: Thread[],
    options?: ThreadRecencyWriteOptions,
  ) => number;
  /**
   * Drop a conversation's walked tail, keeping `keepIds` (#923).
   *
   * Called when a list screen leaves a conversation: at most one orbit's and
   * one DM's tail may stay in memory. `pending` rows (an optimistic post that
   * has not been acked) and `activeThreadId` are kept regardless of
   * `keepIds` — the first has no server row to re-fetch, the second is on
   * screen. Entities of dropped ids go too; SQLite is untouched, so the rows
   * come back on the next hydrate.
   */
  trimThreadsToHead: (
    conversationId: string,
    keepIds: ReadonlySet<string> | readonly string[],
  ) => void;
  /**
   * Upsert thread ENTITIES without touching any conversation's id list (#923).
   *
   * For search results: a trim can drop a row's entity while its id is still
   * reachable through FTS, and the result row needs the entity to render. It
   * must not re-list the thread — that would resurrect a trimmed tail row in
   * the list behind the search overlay.
   */
  cacheThreadEntities: (threads: Thread[]) => void;
  /**
   * Write (or clear, with `null`) one conversation's paging slot (#923).
   *
   * `threadListWalk` is the ONLY caller: the slot mirrors walk state that
   * lives in that module's map, and a second writer would let the footer and
   * the walk disagree.
   */
  setThreadListPaging: (
    conversationId: string,
    state: ThreadListPagingState | null,
  ) => void;
  /** Drop every paging slot in one write (local wipe / key recovery). */
  clearThreadListPaging: () => void;
  upsertThread: (thread: Thread, options?: ThreadRecencyWriteOptions) => void;
  /**
   * Drop many threads of ONE conversation in a single `set()` (#923).
   *
   * The shared reducer behind {@link ThreadsActions.removeThread} and
   * {@link ThreadsActions.trimThreadsToHead}. Which keys it touches is decided
   * by `THREAD_PURGE_TREATMENT` in the slice — a `satisfies Record<keyof
   * ThreadsState, …>` manifest, so a field added to the state must be
   * classified before the build passes.
   *
   * Two invariants callers rely on:
   * - the conversation's ENTRY in `threadIdsByConversation` always survives
   *   (it may become `[]`, it never becomes absent) — `handleImportCompleted`
   *   reads `undefined` as "this list was never loaded";
   * - nothing is written at all when nothing would change, over EVERY treated
   *   key — a destructive pass that finds nothing must not re-render a list or
   *   trigger the MMKV persist.
   */
  purgeThreads: (
    conversationId: string,
    ids: ReadonlySet<string> | readonly string[],
    treatment: ThreadPurgeTreatment,
  ) => void;
  removeThread: (id: string) => void;
  setActiveThread: (id: string | null) => void;
  setReplies: (threadId: string, replies: Reply[]) => void;
  /** Append replies without replacing existing ones — used for pagination */
  appendReplies: (threadId: string, replies: Reply[]) => void;
  upsertReply: (reply: Reply) => void;
  /**
   * Atomically swap an optimistic reply for the server-confirmed one. Always
   * inserts `confirmed`, even when `oldId` is already gone (#821).
   */
  replaceReply: (oldId: string, confirmed: Reply) => void;
  /**
   * Drop this thread's replies that are in `candidateIds` (the ids present when
   * the pagination pass started) but missing from `keepIds` (the raw server ids
   * that pass saw), keeping `pending` rows. Rows that arrived mid-pass are never
   * candidates. Returns the dropped ids so the caller can delete them from
   * SQLite (#821).
   */
  reconcileReplies: (
    threadId: string,
    keepIds: ReadonlySet<string> | readonly string[],
    candidateIds: ReadonlySet<string> | readonly string[],
  ) => string[];
  removeReply: (id: string) => void;
  addOptimisticThread: (thread: Thread) => void;
  addOptimisticReply: (reply: Reply) => void;
  /**
   * Retained slice API with no production caller since #749 (failures remove
   * the optimistic row). Kept for the store-shape mocks in the suites -- see
   * the note on {@link SyncStatus}.
   */
  updateThreadSyncStatus: (id: string, status: SyncStatus) => void;
  /** See {@link ThreadsActions.updateThreadSyncStatus} -- retained, uncalled. */
  updateReplySyncStatus: (id: string, status: SyncStatus) => void;
  /** Record the user's last view time for a thread (for per-thread unread) */
  markThreadViewed: (threadId: string) => void;
}

export type ThreadsSlice = ThreadsState & ThreadsActions;

// ============================================================
// Contacts slice state
// ============================================================

export interface ContactsState {
  contacts: Record<string, Contact>;
}

export interface ContactsActions {
  setContacts: (contacts: Contact[]) => void;
  /** Additive field-level merge — unions conversationIds, preserves existing fields. */
  mergeContacts: (contacts: Contact[]) => void;
  upsertContact: (contact: Contact) => void;
  removeContact: (id: string) => void;
  /** Update verification status for a contact. No-op for unknown contacts. */
  setContactVerifiedStatus: (contactId: string, status: VerifiedStatus) => void;
}

export type ContactsSlice = ContactsState & ContactsActions;

// ============================================================
// UI slice state
// ============================================================

export interface UIState {
  colorScheme: 'light' | 'dark' | 'system';
  activeTab: 'threads' | 'chats' | 'settings';
  composerDraft: Draft | null;
  isComposerOpen: boolean;
  syncOverallStatus: SyncStatus;
  soundEnabled: boolean;
}

export interface UIActions {
  setColorScheme: (scheme: 'light' | 'dark' | 'system') => void;
  setActiveTab: (tab: 'threads' | 'chats' | 'settings') => void;
  setComposerDraft: (draft: Draft | null) => void;
  toggleComposer: () => void;
  setSyncStatus: (status: SyncStatus) => void;
  setSoundEnabled: (enabled: boolean) => void;
}

export type UISlice = UIState & UIActions;

// ============================================================
// Connection slice state (WebSocket)
// ============================================================

export interface TypingEntry {
  userId: string;
  expiresAt: number;
}

export interface ConnectionState {
  connectionStatus: 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
  lastConnectedAt: number | null;
  reconnectAttempt: number;
  typingUsers: Record<string, TypingEntry[]>;
}

export interface ConnectionActions {
  setConnectionStatus: (status: ConnectionState['connectionStatus']) => void;
  setLastConnectedAt: (timestamp: number | null) => void;
  setReconnectAttempt: (attempt: number) => void;
  addTypingUser: (conversationId: string, entry: TypingEntry) => void;
  removeTypingUser: (conversationId: string, userId: string) => void;
  clearTypingUsers: () => void;
}

export type ConnectionSlice = ConnectionState & ConnectionActions;

// ============================================================
// Media slice state
// ============================================================

export interface MediaItem {
  id: string;
  threadId: string | null;
  replyId: string | null;
  contentType: string;
  fileName: string | null;
  fileSize: number;
  width: number | null;
  height: number | null;
  duration: number | null;
  blurHash: string | null;
  localPath: string | null;
  thumbnailPath: string | null;
  downloadState: 'pending' | 'downloading' | 'downloaded' | 'failed' | 'unavailable';
  uploadState: 'pending' | 'uploading' | 'done' | 'failed';
  expiresAt: number | null;
  /** Whether current user has attachment keys (own-media-only for v1) */
  hasKeys: boolean;
  /** Media ID of the thumbnail child (for video parent items) */
  thumbnailMediaId: string | null;
  /** True if this item is a thumbnail child row (excluded from library views) */
  isThumbnail: boolean;
}

export interface MediaState {
  media: Record<string, MediaItem>;
  mediaIdsByThread: Record<string, string[]>;
  mediaIdsByReply: Record<string, string[]>;
  /**
   * Monotonic counter bumped by every {@link MediaActions.removeMediaBatch}
   * that actually removed something (#923).
   *
   * NOT persisted — like the rest of this slice, it is absent from
   * `partializeAppState`'s allowlist, so it restarts at 0 every launch. It
   * exists because a mounted File Library holds its rows in LOCAL component
   * state read from SQLite, not from this store: without a signal, a prune
   * that deleted those rows and their files would leave the grid rendering
   * them (and the lightbox opening them) until the next filter change.
   * `FileLibraryScreen` therefore depends on this value in `loadPage`.
   */
  mediaPurgeGeneration: number;
}

export interface MediaActions {
  mergeMediaForThread: (threadId: string, items: MediaItem[]) => void;
  mergeMediaForReply: (replyId: string, items: MediaItem[]) => void;
  /** Batch merge media + indexes in a single set() call (local hydration). */
  mergeMediaBatch: (byParent: Map<string, { type: 'thread' | 'reply'; items: MediaItem[] }>) => void;
  upsertMedia: (item: MediaItem) => void;
  /** Batch-hydrate media into the store. Skips items currently in 'downloading' state. */
  setMediaBatch: (items: MediaItem[]) => void;
  updateMediaDownloadState: (id: string, state: MediaItem['downloadState'], localPath?: string) => void;
  updateMediaUploadState: (id: string, state: MediaItem['uploadState']) => void;
  removeMedia: (id: string) => void;
  /**
   * Evict many media ids in ONE `set()`, pruning both parent indexes (#923).
   *
   * The batch counterpart of {@link MediaActions.removeMedia}, for the local
   * prune: a pass accumulates every torn-down id and applies one store write,
   * so the grid, the lightbox and the unthrottled MMKV persist see a single
   * transition instead of one per file.
   *
   * In-session only — SQLite and the files are the teardown's own business and
   * are already gone by the time this runs (row -> file -> store). Bumps
   * {@link MediaState.mediaPurgeGeneration} for EVERY non-empty batch, even
   * one that changes nothing in memory: the rows it is about are already
   * deleted, and File Library pages from SQLite, not from this slice. An EMPTY
   * batch does not `set()` at all.
   */
  removeMediaBatch: (ids: ReadonlySet<string> | readonly string[]) => void;
  /**
   * Evict every in-memory media item whose author is `authorId` (#897).
   * Convenience wrapper over {@link removeMediaForAuthors}.
   */
  removeMediaForAuthor: (authorId: string) => void;
  /**
   * Evict every in-memory media item whose author is in `authorIds` — ONE
   * scan and ONE `set()` however many ids are passed (#897, #906 review).
   *
   * In-session only — SQLite is untouched, so an unblock brings the rows back
   * on the next hydrate / page load. The author is resolved the way
   * `AUTHOR_EXPR` resolves it in SQL: a reply's author for reply media, the
   * thread's author otherwise. An unknown parent is fail-open (not evicted),
   * and a no-match call does not `set()` at all.
   */
  removeMediaForAuthors: (authorIds: string[]) => void;
}

export type MediaSlice = MediaState & MediaActions;

// ============================================================
// Notification slice state (push notifications)
// ============================================================

/**
 * A queued mute intent awaiting server confirmation (#678).
 *
 * Ids and a type discriminator only — never content, titles, or key material.
 * `ownerUserId` binds the entry to the account that created it: a queue that
 * outlives its account (interrupted key recovery deletes `lastUserId` without
 * running localWipe) must be discarded, never replayed under another user's
 * JWT. `attempts` counts failed drains so a permanently failing entry cannot
 * pin the sync overlay over server truth forever.
 */
export interface PendingMuteOp {
  targetType: MuteTargetType;
  muted: boolean;
  ownerUserId: string;
  attempts: number;
}

export interface NotificationState {
  pushPermissionGranted: boolean;
  pushToken: string | null;
  /**
   * Explicit user opt-out from push, i.e. the master Push toggle read as Off by
   * deliberate choice (#683). Distinct from `pushPermissionGranted`, which is
   * OS-derived and re-read every launch: intent must survive a restart, OS state
   * must not.
   *
   * PERSISTED (partialize allowlist), and ACCOUNT-scoped: it is reset to `false`
   * by `resetNotificationSettings()` on localWipe, so an opt-out survives a
   * restart but NOT a logout — a fresh login registers by default rather than
   * inheriting the previous account's intent.
   */
  pushOptOut: boolean;
  /** Per-type push preferences (#449). Defaults all-true; persisted. */
  notificationPrefs: NotificationPrefs;
  /**
   * Muted targets keyed by target id (thread id or group id) (#449).
   * Presence of a key means "muted"; the value records what kind of target
   * it is so the UI can render the right affordance. Persisted.
   */
  mutedTargets: Record<string, MuteTargetType>;
  /**
   * Write-ahead queue of unconfirmed mute intents, keyed by target id (#678).
   * Persisted, so a toggle made offline survives a restart; drained before the
   * next sync and overlaid on the server snapshot until it converges.
   */
  pendingMuteOps: Record<string, PendingMuteOp>;
}

export interface NotificationActions {
  setPushPermission: (granted: boolean) => void;
  setPushToken: (token: string | null) => void;
  /**
   * Record the user's master-push intent (#683). Written only by
   * notificationService's `setPushEnabled` — pure store mutation, no network.
   */
  setPushOptOut: (value: boolean) => void;
  /** Merge a partial pref patch into the current prefs (pure — no API call). */
  setNotificationPrefs: (prefs: Partial<NotificationPrefs>) => void;
  /** Replace the whole muted-target map (server-authoritative sync). */
  setMutedTargets: (targets: Record<string, MuteTargetType>) => void;
  addMutedTarget: (targetId: string, targetType: MuteTargetType) => void;
  removeMutedTarget: (targetId: string) => void;
  /**
   * Record a mute intent in ONE set(): flips `mutedTargets` and writes the
   * queue entry together (#678). Two persisted keys in one write — every set()
   * on a persisted key re-serializes the whole partialized blob into MMKV.
   *
   * At MAX_PENDING_MUTE_OPS a *new* target is flipped but not enqueued; the
   * caller's runner is seeded with its own intent, so the request still goes
   * out once — only the survive-a-restart guarantee is dropped.
   */
  applyMuteIntent: (targetId: string, op: PendingMuteOp) => void;
  /** Drop one queue entry; identity-preserving no-op when absent. */
  clearPendingMuteOp: (targetId: string) => void;
  /** Drop many queue entries in one set() — the drain's batched clear. */
  clearPendingMuteOps: (targetIds: string[]) => void;
  /** Increment a queue entry's failed-drain counter; no-op when absent. */
  bumpPendingMuteAttempts: (targetId: string) => void;
  /**
   * Reset prefs to all-true and clear mutes and the pending queue — called
   * from localWipe.
   *
   * Also clears `pushOptOut` (#683): master-push intent is ACCOUNT-scoped, so
   * it must not be inherited across a logout. `pushPermissionGranted`/
   * `pushToken` are deliberately left alone — they are DEVICE-scoped OS state,
   * re-derived at the next registration attempt.
   */
  resetNotificationSettings: () => void;
}

export type NotificationSlice = NotificationState & NotificationActions;

// ============================================================
// Blocked users slice state
// ============================================================

export interface BlockedUsersState {
  blockedUserIds: string[];
  /** Fallback username for display when the user is not in contacts */
  blockedUserProfiles: Record<string, string>;
  /**
   * Bumped on every change to the blocked set — block, unblock, unblock
   * rollback, and a hydrate that added ids (#906 review of #897).
   *
   * It is a REQUEST-ORDERING token, not state the UI reads: a list response
   * that left the server BEFORE a block landed must not be written as the
   * authoritative per-viewer answer afterwards. Services capture it next to
   * their pre-request snapshot and compare on the way out.
   *
   * Deliberately NOT persisted (it is absent from `partializeAppState`'s pick
   * list): it only has meaning within one app session's in-flight requests,
   * and a restored value would be compared against a counter that restarts
   * at 0.
   */
  blockedUsersGeneration: number;
}

export interface BlockedUsersActions {
  /**
   * Block optimistically, then settle (#897).
   *
   * The state change is synchronous; the returned promise resolves when the
   * API call has SETTLED — success, or a failure that was swallowed (block has
   * no rollback) / rolled back (unblock). It never rejects. Callers that have
   * to refetch per-viewer server data wait on it, because until the API has
   * landed the server still answers with pre-block values
   * (`services/blockedContentRefresh.ts`).
   */
  blockUser: (userId: string, username: string) => Promise<void>;
  /** Unblock optimistically, then settle. See {@link blockUser}. */
  unblockUser: (userId: string) => Promise<void>;
  resetBlockedUsers: () => void;
  hydrateBlockedUsers: (blockedUserIds: string[]) => void;
}

export type BlockedUsersSlice = BlockedUsersState & BlockedUsersActions;

// ============================================================
// Report slice state (transient — NOT persisted)
// ============================================================

export interface ReportTarget {
  contentType: 'user' | 'thread' | 'reply' | 'message' | 'media';
  contentId?: string;
  reportedUserId?: string;
  reportedUsername?: string;
  groupId?: string;
}

export interface ReportState {
  reportTarget: ReportTarget | null;
}

export interface ReportActions {
  openReportSheet: (target: ReportTarget) => void;
  closeReportSheet: () => void;
}

export type ReportSlice = ReportState & ReportActions;

// ============================================================
// Combined app state
// ============================================================

export type AppState = AuthSlice &
  ConversationsSlice &
  ThreadsSlice &
  ContactsSlice &
  UISlice &
  ConnectionSlice &
  MediaSlice &
  NotificationSlice &
  BlockedUsersSlice &
  ReportSlice;
