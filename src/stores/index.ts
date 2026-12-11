export { useAppStore } from './useAppStore';

// ---------------------------------------------------------------------------
// Selector hooks — ergonomic access for components.
// Each hook uses useShallow so it only triggers re-renders when the selected
// fields actually change (shallow equality), not on every store update.
// ---------------------------------------------------------------------------

import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from './useAppStore';
import { resolveDmPeerId } from '../utils/dmPeer';
import type {
  Contact,
  MediaItem,
  ThreadListPagingState,
  TypingEntry,
} from '../types/store';

export const useAuth = () =>
  useAppStore(useShallow((s) => ({
    isAuthenticated: s.isAuthenticated,
    userId: s.userId,
    username: s.username,
    displayName: s.displayName,
    avatarPath: s.avatarPath,
    avatarDigest: s.avatarDigest,
    needsTermsAcceptance: s.needsTermsAcceptance,
    identityKeyConflict: s.identityKeyConflict,
    keyRecoveryInProgress: s.keyRecoveryInProgress,
    email: s.email,
    conflictSource: s.conflictSource,
    keyRecoveryError: s.keyRecoveryError,
    setUser: s.setUser,
    clearAuth: s.clearAuth,
    setAuthenticated: s.setAuthenticated,
    updateProfile: s.updateProfile,
    setNeedsTermsAcceptance: s.setNeedsTermsAcceptance,
    setIdentityKeyConflict: s.setIdentityKeyConflict,
    setKeyRecoveryInProgress: s.setKeyRecoveryInProgress,
    setEmail: s.setEmail,
    setConflictSource: s.setConflictSource,
    setKeyRecoveryError: s.setKeyRecoveryError,
    identityRestoreDeferred: s.identityRestoreDeferred,
    setIdentityRestoreDeferred: s.setIdentityRestoreDeferred,
  })));

export const useConversations = () =>
  useAppStore(useShallow((s) => ({
    conversations: s.conversations,
    conversationIds: s.conversationIds,
    activeConversationId: s.activeConversationId,
    viewingConversationId: s.viewingConversationId,
    setConversations: s.setConversations,
    setGroupConversations: s.setGroupConversations,
    upsertConversation: s.upsertConversation,
    removeConversation: s.removeConversation,
    setActiveConversation: s.setActiveConversation,
    updateUnreadCount: s.updateUnreadCount,
    incrementUnreadCount: s.incrementUnreadCount,
    markConversationRead: s.markConversationRead,
    setViewingConversation: s.setViewingConversation,
  })));

export const useThreads = () =>
  useAppStore(useShallow((s) => ({
    threads: s.threads,
    threadIdsByConversation: s.threadIdsByConversation,
    replies: s.replies,
    replyIdsByThread: s.replyIdsByThread,
    activeThreadId: s.activeThreadId,
    threadLastViewedAt: s.threadLastViewedAt,
    setThreads: s.setThreads,
    mergeThreads: s.mergeThreads,
    trimThreadsToHead: s.trimThreadsToHead,
    cacheThreadEntities: s.cacheThreadEntities,
    upsertThread: s.upsertThread,
    purgeThreads: s.purgeThreads,
    removeThread: s.removeThread,
    setActiveThread: s.setActiveThread,
    setReplies: s.setReplies,
    appendReplies: s.appendReplies,
    upsertReply: s.upsertReply,
    replaceReply: s.replaceReply,
    reconcileReplies: s.reconcileReplies,
    removeReply: s.removeReply,
    addOptimisticThread: s.addOptimisticThread,
    addOptimisticReply: s.addOptimisticReply,
    updateThreadSyncStatus: s.updateThreadSyncStatus,
    updateReplySyncStatus: s.updateReplySyncStatus,
    markThreadViewed: s.markThreadViewed,
  })));

export const useContacts = () =>
  useAppStore(useShallow((s) => ({
    contacts: s.contacts,
    setContacts: s.setContacts,
    mergeContacts: s.mergeContacts,
    upsertContact: s.upsertContact,
    removeContact: s.removeContact,
    setContactVerifiedStatus: s.setContactVerifiedStatus,
  })));

export const useUI = () =>
  useAppStore(useShallow((s) => ({
    colorScheme: s.colorScheme,
    activeTab: s.activeTab,
    composerDraft: s.composerDraft,
    isComposerOpen: s.isComposerOpen,
    syncOverallStatus: s.syncOverallStatus,
    soundEnabled: s.soundEnabled,
    setColorScheme: s.setColorScheme,
    setActiveTab: s.setActiveTab,
    setComposerDraft: s.setComposerDraft,
    toggleComposer: s.toggleComposer,
    setSyncStatus: s.setSyncStatus,
    setSoundEnabled: s.setSoundEnabled,
  })));

export const useNotifications = () =>
  useAppStore(useShallow((s) => ({
    pushPermissionGranted: s.pushPermissionGranted,
    pushToken: s.pushToken,
    pushOptOut: s.pushOptOut,
    /**
     * Single derived master-push predicate (#683): push is on only when the OS
     * granted permission AND the user has not opted out. Defined once here so
     * the settings entry row, the master row, the per-type rows' disabled state
     * and the toggle's own branch cannot disagree — a restart-restored opt-out
     * with OS permission still granted reads Off everywhere.
     */
    pushEnabled: !s.pushOptOut && s.pushPermissionGranted,
    setPushPermission: s.setPushPermission,
    setPushToken: s.setPushToken,
  })));

export const useConnection = () =>
  useAppStore(useShallow((s) => ({
    connectionStatus: s.connectionStatus,
    lastConnectedAt: s.lastConnectedAt,
    reconnectAttempt: s.reconnectAttempt,
    setConnectionStatus: s.setConnectionStatus,
    setLastConnectedAt: s.setLastConnectedAt,
    setReconnectAttempt: s.setReconnectAttempt,
    clearTypingUsers: s.clearTypingUsers,
  })));

/**
 * Scoped selector for typing users in a single conversation.
 * Only re-renders when typing entries for *this* conversation change,
 * not when other conversations' typing state updates.
 */
export const useTypingUsers = (conversationId: string | null): TypingEntry[] =>
  useAppStore(
    useShallow((s) =>
      conversationId ? (s.typingUsers[conversationId] ?? []) : [],
    ),
  );

/**
 * Scoped selector for one group's heal generation (#912) — the number of group
 * keys delivered for it this session.
 *
 * Scoped so a heal in one orbit does not re-run every open screen's load
 * effect, and returning a NUMBER (not the map) keeps zustand's default
 * `Object.is` comparison correct — a `useShallow` over the whole record would
 * re-render every subscriber on any group's bump.
 *
 * `null` means "this screen does not know its group yet": a ThreadDetail opened
 * from a push notification whose thread has never decrypted has no
 * conversationId to key on, yet it is exactly the screen that must reload when
 * the heal lands. It therefore reads the TOTAL across groups, which changes on
 * any delivery. The cost of that coarseness is at most one extra reload of a
 * screen that was already failing.
 */
export const useGroupKeyGeneration = (groupId: string | null): number =>
  useAppStore((s) => {
    if (groupId !== null) return s.groupKeyGeneration[groupId] ?? 0;
    let total = 0;
    for (const n of Object.values(s.groupKeyGeneration)) total += n;
    return total;
  });

/**
 * The paging slot a conversation's list has, or a shared empty one (#923).
 *
 * Returns the RAW slot — the same object identity `threadListWalk` wrote — so
 * zustand's default `Object.is` comparison is correct and a screen re-renders
 * exactly when its own slot changes. A `useShallow` over the whole record
 * would wake every list screen on any conversation's walk.
 *
 * The fallback is a module-level FROZEN constant, never a fresh object literal
 * per call: a new `{…}` on every render would fail `Object.is` every time and
 * re-render the list on every unrelated store write.
 */
const EMPTY_THREAD_LIST_PAGING: ThreadListPagingState = Object.freeze({
  hasMore: false,
  loadingMore: false,
  loadMoreFailed: false,
  totalCount: 0,
  // A conversation with no walk has never reopened one. A screen comparing
  // this against its own last-seen value therefore sees no change when the
  // slot disappears (a leave), which is right: a leave is an unmount, not a
  // scroll-to-top.
  reopenCount: 0,
});

export const useThreadListPagingState = (
  conversationId: string | null,
): ThreadListPagingState =>
  useAppStore((s) =>
    conversationId === null
      ? EMPTY_THREAD_LIST_PAGING
      : (s.threadListPaging[conversationId] ?? EMPTY_THREAD_LIST_PAGING),
  );

/**
 * Scoped selector for media items attached to a specific thread.
 * Only re-renders when the media IDs for *this* thread change.
 */
export const useMediaForThread = (threadId: string | null): MediaItem[] =>
  useAppStore(
    useShallow((s) => {
      if (!threadId) return [];
      const ids = s.mediaIdsByThread[threadId] ?? [];
      return ids.map((id) => s.media[id]).filter(Boolean);
    }),
  );

/**
 * Scoped selector for media items attached to a specific reply.
 * Only re-renders when the media IDs for *this* reply change.
 */
export const useMediaForReply = (replyId: string | null): MediaItem[] =>
  useAppStore(
    useShallow((s) => {
      if (!replyId) return [];
      const ids = s.mediaIdsByReply[replyId] ?? [];
      return ids.map((id) => s.media[id]).filter(Boolean);
    }),
  );

/**
 * The DM peer's contact record (including verifiedStatus), or null.
 *
 * Delegates entirely to `resolveDmPeerId` (#908) — the single DM-peer
 * resolution path — so it gains that function's `type !== 'direct'` guard (an
 * orbit id can no longer resolve to an arbitrary member) and its
 * `peerUserId`-first precedence. The latter is why a brand-new DM now resolves
 * right after `startDm`, before the contact's `conversationIds` has the id.
 */
export const useContactForConversation = (conversationId: string | null): Contact | null =>
  useAppStore(
    useShallow((s) => {
      if (!conversationId) return null;
      // `dmIntent`: both call sites are DM-only (ChatDetailScreen, and
      // ComposeThreadScreen which passes `isDm ? groupId : null`), so the
      // missing-row contact scan is safe here — a two-member orbit id can
      // never reach it (#908).
      const peerId = resolveDmPeerId(conversationId, s.conversations[conversationId], s.contacts, {
        dmIntent: true,
      });
      return (peerId ? s.contacts[peerId] : null) ?? null;
    }),
  );
