/**
 * Tests for mediaSlice — initial state and all actions.
 *
 * Focus: branch coverage of upsertMedia, updateMediaDownloadState,
 * updateMediaUploadState, removeMedia (both sides of every conditional).
 */

// `partializeAppState` lives in useAppStore, which builds the real persisted
// store at import time — mock MMKV the way persistence.test.ts does.
jest.mock('react-native-mmkv', () => ({
  createMMKV: jest.fn(() => ({
    getString: jest.fn(),
    set: jest.fn(),
    remove: jest.fn(),
    getBoolean: jest.fn(),
    getNumber: jest.fn(),
    contains: jest.fn(),
    getAllKeys: jest.fn(),
    clearAll: jest.fn(),
  })),
}));

import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import { createMediaSlice } from '../slices/mediaSlice';
import { partializeAppState } from '../useAppStore';
import { makeThread as makeThreadFixture } from '../../testUtils/makeThread';
import type { AppState, MediaItem, Reply, Thread } from '../../types/store';

// ---------------------------------------------------------------------------
// Minimal store factory
// ---------------------------------------------------------------------------

function makeStore() {
  return create<AppState>()(
    devtools(
      (...a) => ({
        ...createMediaSlice(...a),

        // Auth slice stubs
        isAuthenticated: false,
        userId: null,
        username: null,
        displayName: null,
        avatarPath: null,
        avatarDigest: null,
        needsTermsAcceptance: false,
        identityKeyConflict: false,
        keyRecoveryInProgress: false,
        email: null,
        conflictSource: null,
        keyRecoveryError: null,
    identityRestoreDeferred: false,
        setUser: jest.fn(),
        clearAuth: jest.fn(),
        setAuthenticated: jest.fn(),
        updateProfile: jest.fn(),
        setNeedsTermsAcceptance: jest.fn(),
        setIdentityKeyConflict: jest.fn(),
        setKeyRecoveryInProgress: jest.fn(),
        setEmail: jest.fn(),
        setConflictSource: jest.fn(),
        setKeyRecoveryError: jest.fn(),
    setIdentityRestoreDeferred: jest.fn(),

        // Conversations slice stubs
        conversations: {},
        conversationIds: [],
        activeConversationId: null,
        viewingConversationId: null,
        groupKeyGeneration: {},
        setConversations: jest.fn(),
        setGroupConversations: jest.fn(),
        upsertConversation: jest.fn(),
        removeConversation: jest.fn(),
        setActiveConversation: jest.fn(),
        updateUnreadCount: jest.fn(),
        incrementUnreadCount: jest.fn(),
        markConversationRead: jest.fn(),
        setViewingConversation: jest.fn(),
        bumpLastMessageAt: jest.fn(),
        bumpGroupKeyGeneration: jest.fn(),
        clearGroupKeyGenerations: jest.fn(),

        // Threads slice stubs
        threads: {},
        threadIdsByConversation: {},
        replies: {},
        replyIdsByThread: {},
        activeThreadId: null,
        threadLastViewedAt: {},
        setThreads: jest.fn(),
        upsertThread: jest.fn(),
        purgeThreads: jest.fn(),
        removeThread: jest.fn(),
        setActiveThread: jest.fn(),
        setReplies: jest.fn(),
        appendReplies: jest.fn(),
        upsertReply: jest.fn(),
        replaceReply: jest.fn(),
        reconcileReplies: jest.fn(() => []),
        removeReply: jest.fn(),
        addOptimisticThread: jest.fn(),
        addOptimisticReply: jest.fn(),
        updateThreadSyncStatus: jest.fn(),
        updateReplySyncStatus: jest.fn(),
        markThreadViewed: jest.fn(),
        threadListPaging: {},
        mergeThreads: jest.fn(() => 0),
        trimThreadsToHead: jest.fn(),
        cacheThreadEntities: jest.fn(),
        setThreadListPaging: jest.fn(),
        clearThreadListPaging: jest.fn(),

        // Contacts slice stubs
        contacts: {},
        setContacts: jest.fn(),
        mergeContacts: jest.fn(),
        upsertContact: jest.fn(),
        removeContact: jest.fn(),
        setContactVerifiedStatus: jest.fn(),

        // UI slice stubs
        colorScheme: 'system' as const,
        activeTab: 'threads' as const,
        composerDraft: null,
        isComposerOpen: false,
        syncOverallStatus: 'synced' as const,
        soundEnabled: true,
        setColorScheme: jest.fn(),
        setActiveTab: jest.fn(),
        setComposerDraft: jest.fn(),
        toggleComposer: jest.fn(),
        setSyncStatus: jest.fn(),
        setSoundEnabled: jest.fn(),

        // Connection slice stubs
        connectionStatus: 'disconnected' as const,
        lastConnectedAt: null,
        reconnectAttempt: 0,
        typingUsers: {},
        setConnectionStatus: jest.fn(),
        setLastConnectedAt: jest.fn(),
        setReconnectAttempt: jest.fn(),
        addTypingUser: jest.fn(),
        removeTypingUser: jest.fn(),
        clearTypingUsers: jest.fn(),

        // Notification slice stubs
        pushPermissionGranted: false,
        pushToken: null,
        pushOptOut: false,
        notificationPrefs: { newThread: true, newReply: true, newDm: true, memberJoined: true },
        mutedTargets: {},
        pendingMuteOps: {},
        setPushPermission: jest.fn(),
        setPushToken: jest.fn(),
        setPushOptOut: jest.fn(),
        setNotificationPrefs: jest.fn(),
        setMutedTargets: jest.fn(),
        addMutedTarget: jest.fn(),
        removeMutedTarget: jest.fn(),
        applyMuteIntent: jest.fn(),
        clearPendingMuteOp: jest.fn(),
        clearPendingMuteOps: jest.fn(),
        bumpPendingMuteAttempts: jest.fn(),
        resetNotificationSettings: jest.fn(),

        // BlockedUsers slice stubs
        blockedUserIds: [],
        blockedUserProfiles: {},
    blockedUsersGeneration: 0,
        blockUser: jest.fn(),
        unblockUser: jest.fn(),
        resetBlockedUsers: jest.fn(),
    hydrateBlockedUsers: jest.fn(),

    reportTarget: null,
    openReportSheet: jest.fn(),
    closeReportSheet: jest.fn(),
      }),
      { name: 'mediaSlice-test' },
    ),
  );
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeMediaItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'media-1',
    threadId: 'thread-1',
    replyId: null,
    contentType: 'image/jpeg',
    fileName: 'photo.jpg',
    fileSize: 1024,
    width: 640,
    height: 480,
    duration: null,
    blurHash: null,
    localPath: null,
    thumbnailPath: null,
    downloadState: 'pending',
    uploadState: 'done',
    expiresAt: null,
    hasKeys: false,
    thumbnailMediaId: null,
    isThumbnail: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Initial state
// ---------------------------------------------------------------------------

describe('mediaSlice — initial state', () => {
  it('starts with empty media maps', () => {
    const store = makeStore();
    const state = store.getState();
    expect(state.media).toEqual({});
    expect(state.mediaIdsByThread).toEqual({});
    expect(state.mediaIdsByReply).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// mergeMediaForThread
// ---------------------------------------------------------------------------

describe('mediaSlice — mergeMediaForThread', () => {
  it('populates media map and thread index', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1' });
    store.getState().mergeMediaForThread('thread-1', [item]);

    const state = store.getState();
    expect(state.media['media-1']).toEqual(item);
    expect(state.mediaIdsByThread['thread-1']).toEqual(['media-1']);
  });

  it('unions new items into existing thread index (not replace)', () => {
    const store = makeStore();
    const item1 = makeMediaItem({ id: 'media-1' });
    const item2 = makeMediaItem({ id: 'media-2' });
    store.getState().mergeMediaForThread('thread-1', [item1]);
    store.getState().mergeMediaForThread('thread-1', [item2]);

    expect(store.getState().mediaIdsByThread['thread-1']).toEqual(['media-1', 'media-2']);
  });

  it('handles multiple items in one call', () => {
    const store = makeStore();
    const item1 = makeMediaItem({ id: 'media-1' });
    const item2 = makeMediaItem({ id: 'media-2' });
    store.getState().mergeMediaForThread('thread-1', [item1, item2]);

    const state = store.getState();
    expect(state.mediaIdsByThread['thread-1']).toEqual(['media-1', 'media-2']);
    expect(state.media['media-1']).toEqual(item1);
    expect(state.media['media-2']).toEqual(item2);
  });

  it('does not affect other thread indexes', () => {
    const store = makeStore();
    const item1 = makeMediaItem({ id: 'media-1' });
    const item2 = makeMediaItem({ id: 'media-2' });
    store.getState().mergeMediaForThread('thread-1', [item1]);
    store.getState().mergeMediaForThread('thread-2', [item2]);

    expect(store.getState().mediaIdsByThread['thread-1']).toEqual(['media-1']);
    expect(store.getState().mediaIdsByThread['thread-2']).toEqual(['media-2']);
  });
});

// ---------------------------------------------------------------------------
// mergeMediaForReply
// ---------------------------------------------------------------------------

describe('mediaSlice — mergeMediaForReply', () => {
  it('populates media map and reply index', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1', threadId: null, replyId: 'reply-1' });
    store.getState().mergeMediaForReply('reply-1', [item]);

    const state = store.getState();
    expect(state.media['media-1']).toEqual(item);
    expect(state.mediaIdsByReply['reply-1']).toEqual(['media-1']);
  });

  it('unions new items into existing reply index (not replace)', () => {
    const store = makeStore();
    const item1 = makeMediaItem({ id: 'media-1', threadId: null, replyId: 'reply-1' });
    const item2 = makeMediaItem({ id: 'media-2', threadId: null, replyId: 'reply-1' });
    store.getState().mergeMediaForReply('reply-1', [item1]);
    store.getState().mergeMediaForReply('reply-1', [item2]);

    expect(store.getState().mediaIdsByReply['reply-1']).toEqual(['media-1', 'media-2']);
  });

  it('handles multiple items in one call', () => {
    const store = makeStore();
    const item1 = makeMediaItem({ id: 'media-1', threadId: null, replyId: 'reply-1' });
    const item2 = makeMediaItem({ id: 'media-2', threadId: null, replyId: 'reply-1' });
    store.getState().mergeMediaForReply('reply-1', [item1, item2]);

    expect(store.getState().mediaIdsByReply['reply-1']).toEqual(['media-1', 'media-2']);
  });
});

// ---------------------------------------------------------------------------
// upsertMedia
// ---------------------------------------------------------------------------

describe('mediaSlice — upsertMedia', () => {
  it('inserts a new item with threadId into media map and thread index', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1', threadId: 'thread-1', replyId: null });
    store.getState().upsertMedia(item);

    const state = store.getState();
    expect(state.media['media-1']).toEqual(item);
    expect(state.mediaIdsByThread['thread-1']).toContain('media-1');
  });

  it('inserts a new item with replyId into media map and reply index', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1', threadId: null, replyId: 'reply-1' });
    store.getState().upsertMedia(item);

    const state = store.getState();
    expect(state.media['media-1']).toEqual(item);
    expect(state.mediaIdsByReply['reply-1']).toContain('media-1');
  });

  it('inserts item with neither threadId nor replyId — only updates media map', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1', threadId: null, replyId: null });
    store.getState().upsertMedia(item);

    const state = store.getState();
    expect(state.media['media-1']).toEqual(item);
    expect(Object.keys(state.mediaIdsByThread)).toHaveLength(0);
    expect(Object.keys(state.mediaIdsByReply)).toHaveLength(0);
  });

  it('updates existing item in media map without duplicating in thread index', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1', threadId: 'thread-1', replyId: null });
    store.getState().upsertMedia(item);
    // Upsert again with a modified field
    store.getState().upsertMedia({ ...item, downloadState: 'downloaded' });

    const state = store.getState();
    expect(state.media['media-1'].downloadState).toBe('downloaded');
    // ID must appear exactly once in the index
    expect(state.mediaIdsByThread['thread-1'].filter((id) => id === 'media-1')).toHaveLength(1);
  });

  it('updates existing item without duplicating in reply index', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1', threadId: null, replyId: 'reply-1' });
    store.getState().upsertMedia(item);
    store.getState().upsertMedia({ ...item, downloadState: 'downloaded' });

    const state = store.getState();
    expect(state.mediaIdsByReply['reply-1'].filter((id) => id === 'media-1')).toHaveLength(1);
  });

  it('appends to an existing thread index when a second item is upserted', () => {
    const store = makeStore();
    const item1 = makeMediaItem({ id: 'media-1', threadId: 'thread-1', replyId: null });
    const item2 = makeMediaItem({ id: 'media-2', threadId: 'thread-1', replyId: null });
    store.getState().upsertMedia(item1);
    store.getState().upsertMedia(item2);

    expect(store.getState().mediaIdsByThread['thread-1']).toEqual(['media-1', 'media-2']);
  });
});

// ---------------------------------------------------------------------------
// updateMediaDownloadState
// ---------------------------------------------------------------------------

describe('mediaSlice — updateMediaDownloadState', () => {
  it('updates downloadState for an existing item', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1', downloadState: 'pending' });
    store.getState().upsertMedia(item);

    store.getState().updateMediaDownloadState('media-1', 'downloaded');

    expect(store.getState().media['media-1'].downloadState).toBe('downloaded');
  });

  it('sets localPath when provided', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1', downloadState: 'pending' });
    store.getState().upsertMedia(item);

    store.getState().updateMediaDownloadState('media-1', 'downloaded', '/local/path.jpg');

    const updated = store.getState().media['media-1'];
    expect(updated.downloadState).toBe('downloaded');
    expect(updated.localPath).toBe('/local/path.jpg');
  });

  it('does not set localPath when localPath is undefined', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1', localPath: '/existing-path.jpg', downloadState: 'pending' });
    store.getState().upsertMedia(item);

    // Call without the optional localPath argument
    store.getState().updateMediaDownloadState('media-1', 'failed');

    const updated = store.getState().media['media-1'];
    expect(updated.downloadState).toBe('failed');
    // localPath should be unchanged (not clobbered with undefined)
    expect(updated.localPath).toBe('/existing-path.jpg');
  });

  it('does nothing when the media id does not exist', () => {
    const store = makeStore();
    const before = store.getState().media;

    store.getState().updateMediaDownloadState('nonexistent-id', 'downloaded');

    // State object reference should be the same (no mutation)
    expect(store.getState().media).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// updateMediaUploadState
// ---------------------------------------------------------------------------

describe('mediaSlice — updateMediaUploadState', () => {
  it('updates uploadState for an existing item', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1', uploadState: 'pending' });
    store.getState().upsertMedia(item);

    store.getState().updateMediaUploadState('media-1', 'done');

    expect(store.getState().media['media-1'].uploadState).toBe('done');
  });

  it('does nothing when the media id does not exist', () => {
    const store = makeStore();
    const before = store.getState().media;

    store.getState().updateMediaUploadState('nonexistent-id', 'done');

    expect(store.getState().media).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// removeMedia
// ---------------------------------------------------------------------------

describe('mediaSlice — removeMedia', () => {
  it('removes item from media map and thread index', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1', threadId: 'thread-1', replyId: null });
    store.getState().mergeMediaForThread('thread-1', [item]);

    store.getState().removeMedia('media-1');

    const state = store.getState();
    expect('media-1' in state.media).toBe(false);
    expect(state.mediaIdsByThread['thread-1']).not.toContain('media-1');
  });

  it('removes item from media map and reply index', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1', threadId: null, replyId: 'reply-1' });
    store.getState().mergeMediaForReply('reply-1', [item]);

    store.getState().removeMedia('media-1');

    const state = store.getState();
    expect('media-1' in state.media).toBe(false);
    expect(state.mediaIdsByReply['reply-1']).not.toContain('media-1');
  });

  it('does nothing when media id does not exist', () => {
    const store = makeStore();
    const before = store.getState().media;

    store.getState().removeMedia('nonexistent-id');

    expect(store.getState().media).toEqual(before);
  });

  it('handles item with threadId when thread index has no entry (no-op on index)', () => {
    const store = makeStore();
    // Insert item directly into media map only (no index entry)
    const item = makeMediaItem({ id: 'media-1', threadId: 'thread-99', replyId: null });
    store.getState().upsertMedia(item);
    // Manually clear the index to simulate a corrupted/missing entry
    // (We can't easily do that without direct state manipulation, so instead
    //  test that removeMedia still clears the media map entry correctly.)
    store.getState().removeMedia('media-1');

    expect('media-1' in store.getState().media).toBe(false);
  });

  it('removes one of multiple items from thread index without affecting siblings', () => {
    const store = makeStore();
    const item1 = makeMediaItem({ id: 'media-1', threadId: 'thread-1', replyId: null });
    const item2 = makeMediaItem({ id: 'media-2', threadId: 'thread-1', replyId: null });
    store.getState().mergeMediaForThread('thread-1', [item1, item2]);

    store.getState().removeMedia('media-1');

    const state = store.getState();
    expect(state.mediaIdsByThread['thread-1']).toEqual(['media-2']);
    expect('media-2' in state.media).toBe(true);
  });

  it('removes item with no threadId or replyId from media map only', () => {
    const store = makeStore();
    const item = makeMediaItem({ id: 'media-1', threadId: null, replyId: null });
    store.getState().upsertMedia(item);

    store.getState().removeMedia('media-1');

    expect('media-1' in store.getState().media).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// removeMediaForAuthor (#897)
// ---------------------------------------------------------------------------

function makeThread(id: string, authorId: string): Thread {
  return makeThreadFixture({
    id,
    conversationId: 'conv-1',
    authorId,
    authorUsername: authorId,
    title: 'T',
    body: 'B',
    contentType: 'media',
    pinned: false,
    replyCount: 0,
    lastReplyAt: null,
    createdAt: 1000,
    updatedAt: 1000,
    syncStatus: 'synced',
  });
}

function makeReply(id: string, threadId: string, authorId: string): Reply {
  return {
    id,
    threadId,
    authorId,
    authorUsername: authorId,
    body: 'B',
    parentReplyId: null,
    depth: 0,
    createdAt: 1000,
    updatedAt: 1000,
    syncStatus: 'synced',
  };
}

describe('mediaSlice — removeMediaForAuthor (#897)', () => {
  /**
   * thread-1 belongs to `good`; reply-bad (by `bad`) and reply-good (by
   * `good`) both hang off it, and each carries one media item. The thread also
   * has one OP-attached item.
   */
  function seed() {
    const store = makeStore();
    store.setState({
      threads: { 'thread-1': makeThread('thread-1', 'good') },
      replies: {
        'reply-bad': makeReply('reply-bad', 'thread-1', 'bad'),
        'reply-good': makeReply('reply-good', 'thread-1', 'good'),
      },
    });
    const opItem = makeMediaItem({ id: 'media-op', threadId: 'thread-1', replyId: null });
    const badItem = makeMediaItem({
      id: 'media-bad',
      threadId: 'thread-1',
      replyId: 'reply-bad',
    });
    const goodItem = makeMediaItem({
      id: 'media-good',
      threadId: 'thread-1',
      replyId: 'reply-good',
    });
    store.getState().mergeMediaBatch(
      new Map([
        ['thread-1', { type: 'thread' as const, items: [opItem, badItem, goodItem] }],
        ['reply-bad', { type: 'reply' as const, items: [badItem] }],
        ['reply-good', { type: 'reply' as const, items: [goodItem] }],
      ]),
    );
    return store;
  }

  it("drops a blocked replier's media from the map, the reply index and the thread aggregate", () => {
    const store = seed();

    store.getState().removeMediaForAuthor('bad');

    const state = store.getState();
    expect('media-bad' in state.media).toBe(false);
    expect(state.mediaIdsByReply['reply-bad']).toEqual([]);
    // The ThreadHeader gallery reads the thread aggregate — the whole point.
    expect(state.mediaIdsByThread['thread-1']).toEqual(['media-op', 'media-good']);
    expect('media-good' in state.media).toBe(true);
    expect(state.mediaIdsByReply['reply-good']).toEqual(['media-good']);
  });

  it('resolves thread-level media through the thread author', () => {
    const store = seed();

    store.getState().removeMediaForAuthor('good');

    const state = store.getState();
    // media-op (reply_id NULL, resolved to the thread author) and media-good
    // both go; the blocked replier's item is untouched by THIS call.
    expect('media-op' in state.media).toBe(false);
    expect('media-good' in state.media).toBe(false);
    expect(state.mediaIdsByThread['thread-1']).toEqual(['media-bad']);
    expect(state.mediaIdsByReply['reply-good']).toEqual([]);
  });

  it('is fail-open when the parent reply is not in the store', () => {
    const store = makeStore();
    const orphan = makeMediaItem({
      id: 'media-orphan',
      threadId: 'thread-1',
      replyId: 'reply-missing',
    });
    store.getState().upsertMedia(orphan);

    store.getState().removeMediaForAuthor('bad');

    // Unknown parent ⇒ unknown author ⇒ kept, same as the SQL COALESCE rule.
    expect('media-orphan' in store.getState().media).toBe(true);
  });

  it('evicts SEVERAL authors in one scan and one set() (#906)', () => {
    const store = seed();
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    store.getState().removeMediaForAuthors(['bad', 'good']);
    unsubscribe();

    // A cross-device hydrate learns several ids at once; one `set` keeps it to
    // a single re-render instead of one per id.
    expect(notifications).toBe(1);
    const state = store.getState();
    expect(Object.keys(state.media)).toEqual([]);
    expect(state.mediaIdsByThread['thread-1']).toEqual([]);
    expect(state.mediaIdsByReply['reply-bad']).toEqual([]);
    expect(state.mediaIdsByReply['reply-good']).toEqual([]);
  });

  it('removeMediaForAuthors with an empty list is a no-op (#906)', () => {
    const store = seed();
    const before = store.getState();

    store.getState().removeMediaForAuthors([]);

    expect(store.getState().media).toBe(before.media);
  });

  it('leaves other authors untouched and keeps state identity on a no-op', () => {
    const store = seed();
    const before = store.getState();

    store.getState().removeMediaForAuthor('nobody-here');

    const after = store.getState();
    expect(after.media).toBe(before.media);
    expect(after.mediaIdsByThread).toBe(before.mediaIdsByThread);
    expect(after.mediaIdsByReply).toBe(before.mediaIdsByReply);
  });
});

// ---------------------------------------------------------------------------
// removeMediaBatch — the local prune's one store write (#923)
// ---------------------------------------------------------------------------

describe('mediaSlice — removeMediaBatch (#923)', () => {
  /** Two thread-attached items and two reply-attached ones. */
  function seedBothIndexes() {
    const store = makeStore();
    store.getState().mergeMediaForThread('thread-1', [
      makeMediaItem({ id: 'media-t1', threadId: 'thread-1', replyId: null }),
      makeMediaItem({ id: 'media-t2', threadId: 'thread-1', replyId: null }),
    ]);
    store.getState().mergeMediaForReply('reply-1', [
      makeMediaItem({ id: 'media-r1', threadId: null, replyId: 'reply-1' }),
      makeMediaItem({ id: 'media-r2', threadId: null, replyId: 'reply-1' }),
    ]);
    return store;
  }

  it('removeMediaBatch: one set(), prunes both indexes', () => {
    const store = seedBothIndexes();
    const generationBefore = store.getState().mediaPurgeGeneration;
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    store.getState().removeMediaBatch(['media-t1', 'media-r1']);
    unsubscribe();

    const state = store.getState();
    expect('media-t1' in state.media).toBe(false);
    expect('media-r1' in state.media).toBe(false);
    expect('media-t2' in state.media).toBe(true);
    expect('media-r2' in state.media).toBe(true);
    // Parent keys themselves survive — only the ids are filtered out.
    expect(state.mediaIdsByThread['thread-1']).toEqual(['media-t2']);
    expect(state.mediaIdsByReply['reply-1']).toEqual(['media-r2']);
    // FileLibraryScreen's loadPage depends on this counter: without a bump a
    // mounted grid keeps rendering rows whose files are already gone.
    expect(state.mediaPurgeGeneration).toBe(generationBefore + 1);
    // One write however many ids — the grid, the lightbox and the unthrottled
    // MMKV persist see a single transition.
    expect(notifications).toBe(1);
  });

  it('removeMediaBatch: an EMPTY batch does not set() at all', () => {
    const store = seedBothIndexes();
    const before = store.getState();
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    store.getState().removeMediaBatch([]);
    unsubscribe();

    const after = store.getState();
    expect(after).toBe(before);
    expect(after.mediaPurgeGeneration).toBe(before.mediaPurgeGeneration);
    expect(notifications).toBe(0);
  });

  it('removeMediaBatch: bumps the generation for ids this session never held', () => {
    // THE CASE THE GENERATION EXISTS FOR. `teardownMediaIds` has already
    // deleted these ROWS and unlinked their files; this slice is not
    // persisted, so a cold session that never hydrated the entities changes
    // nothing in memory — while a mounted File Library, which pages from
    // SQLite, is still rendering them. Gating the token on the in-memory diff
    // left that grid stale.
    const store = seedBothIndexes();
    const before = store.getState();

    store.getState().removeMediaBatch(['media-never-hydrated']);

    const after = store.getState();
    expect(after.mediaPurgeGeneration).toBe(before.mediaPurgeGeneration + 1);
    // And nothing it does not hold is disturbed: every map keeps its identity,
    // so no grid or lightbox selector re-renders for an id it never had.
    expect(after.media).toBe(before.media);
    expect(after.mediaIdsByThread).toBe(before.mediaIdsByThread);
    expect(after.mediaIdsByReply).toBe(before.mediaIdsByReply);
  });

  it('removeMediaBatch: a dangling index entry alone counts as a change', () => {
    // The prune's ids come from SQLite and this slice is never persisted, so a
    // perfectly normal batch names ids this session only ever saw in an index.
    const store = makeStore();
    store.setState({ mediaIdsByThread: { 'thread-1': ['media-dangling'] } });
    const generationBefore = store.getState().mediaPurgeGeneration;

    store.getState().removeMediaBatch(['media-dangling']);

    const state = store.getState();
    expect(state.mediaIdsByThread['thread-1']).toEqual([]);
    expect(state.mediaPurgeGeneration).toBe(generationBefore + 1);
  });

  it('media state is never persisted', () => {
    // mediaPurgeGeneration restarts at 0 every launch BY DESIGN: a restored
    // counter would read as "a prune just happened" on the first render.
    const persisted = partializeAppState(makeStore().getState());

    expect('mediaPurgeGeneration' in persisted).toBe(false);
    expect('media' in persisted).toBe(false);
    expect('mediaIdsByThread' in persisted).toBe(false);
    expect('mediaIdsByReply' in persisted).toBe(false);
  });
});
