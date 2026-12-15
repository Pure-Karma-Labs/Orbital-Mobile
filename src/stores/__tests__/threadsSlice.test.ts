/**
 * Tests for threadsSlice — initial state, actions, and optimistic update flow.
 */

import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import { createThreadsSlice } from '../slices/threadsSlice';
import { makeThread as makeThreadFixture } from '../../testUtils/makeThread';
import type { AppState, Reply, Thread } from '../../types/store';

// ---------------------------------------------------------------------------
// Minimal store factory
// ---------------------------------------------------------------------------

function makeStore() {
  return create<AppState>()(devtools((...a) => ({
    ...createThreadsSlice(...a),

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

    contacts: {},
    setContacts: jest.fn(),
    mergeContacts: jest.fn(),
    upsertContact: jest.fn(),
    removeContact: jest.fn(),
    setContactVerifiedStatus: jest.fn(),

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

    media: {},
    mediaIdsByThread: {},
    mediaIdsByReply: {},
    mediaPurgeGeneration: 0,
    mergeMediaForThread: jest.fn(),
    mergeMediaForReply: jest.fn(),
    mergeMediaBatch: jest.fn(),
    upsertMedia: jest.fn(),
    setMediaBatch: jest.fn(),
    updateMediaDownloadState: jest.fn(),
    updateMediaUploadState: jest.fn(),
    removeMedia: jest.fn(),
    removeMediaBatch: jest.fn(),
    removeMediaForAuthor: jest.fn(),
    removeMediaForAuthors: jest.fn(),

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
  })));
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: 'thread-1',
    conversationId: 'conv-1',
    authorId: 'user-1',
    authorUsername: 'user-1',
    title: 'Test Thread',
    body: 'Hello world',
    contentType: 'text',
    pinned: false,
    replyCount: 0,
    lastReplyAt: null,
    createdAt: 1000,
    updatedAt: 1000,
    syncStatus: 'synced',
    ...overrides,
  });
}

function makeReply(overrides: Partial<Reply> = {}): Reply {
  return {
    id: 'reply-1',
    threadId: 'thread-1',
    authorId: 'user-1',
    authorUsername: 'user-1',
    body: 'Reply body',
    parentReplyId: null,
    depth: 0,
    createdAt: 1100,
    updatedAt: 1100,
    syncStatus: 'synced',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('threadsSlice — initial state', () => {
  it('starts with empty maps and null active thread', () => {
    const store = makeStore();
    const state = store.getState();
    expect(state.threads).toEqual({});
    expect(state.threadIdsByConversation).toEqual({});
    expect(state.replies).toEqual({});
    expect(state.replyIdsByThread).toEqual({});
    expect(state.activeThreadId).toBeNull();
  });
});

describe('threadsSlice — setThreads', () => {
  it('populates threads map and IDs by conversation', () => {
    const store = makeStore();
    const t1 = makeThread({ id: 'thread-1', createdAt: 2000 });
    const t2 = makeThread({ id: 'thread-2', createdAt: 1000 });
    store.getState().setThreads('conv-1', [t1, t2]);
    const state = store.getState();
    expect(state.threads['thread-1']).toEqual(t1);
    expect(state.threads['thread-2']).toEqual(t2);
    // Ordered by createdAt descending
    expect(state.threadIdsByConversation['conv-1']).toEqual(['thread-1', 'thread-2']);
  });

  it('does not affect threads from other conversations', () => {
    const store = makeStore();
    const t1 = makeThread({ id: 'thread-1', conversationId: 'conv-1' });
    const t2 = makeThread({ id: 'thread-2', conversationId: 'conv-2' });
    store.getState().setThreads('conv-1', [t1]);
    store.getState().setThreads('conv-2', [t2]);
    expect(store.getState().threadIdsByConversation['conv-1']).toEqual(['thread-1']);
    expect(store.getState().threadIdsByConversation['conv-2']).toEqual(['thread-2']);
  });
});

describe('threadsSlice — upsertThread', () => {
  it('adds a thread and prepends its ID', () => {
    const store = makeStore();
    const t1 = makeThread({ id: 'thread-1' });
    store.getState().setThreads('conv-1', [t1]);
    const t2 = makeThread({ id: 'thread-2' });
    store.getState().upsertThread(t2);
    expect(store.getState().threadIdsByConversation['conv-1']).toContain('thread-2');
  });

  it('updates an existing thread without duplicating the ID', () => {
    const store = makeStore();
    const t1 = makeThread({ id: 'thread-1', replyCount: 0 });
    store.getState().setThreads('conv-1', [t1]);
    store.getState().upsertThread({ ...t1, replyCount: 3 });
    const state = store.getState();
    expect(state.threads['thread-1'].replyCount).toBe(3);
    expect(state.threadIdsByConversation['conv-1'].filter((id) => id === 'thread-1')).toHaveLength(1);
  });
});

describe('threadsSlice — removeThread', () => {
  it('removes thread from map and IDs list', () => {
    const store = makeStore();
    const t1 = makeThread({ id: 'thread-1' });
    store.getState().setThreads('conv-1', [t1]);
    store.getState().removeThread('thread-1');
    const state = store.getState();
    expect('thread-1' in state.threads).toBe(false);
    expect(state.threadIdsByConversation['conv-1']).not.toContain('thread-1');
  });

  it('clears activeThreadId when active thread is removed', () => {
    const store = makeStore();
    const t1 = makeThread({ id: 'thread-1' });
    store.getState().setThreads('conv-1', [t1]);
    store.getState().setActiveThread('thread-1');
    store.getState().removeThread('thread-1');
    expect(store.getState().activeThreadId).toBeNull();
  });
});

describe('threadsSlice — setReplies', () => {
  it('preserves caller-supplied order', () => {
    const store = makeStore();
    const r1 = makeReply({ id: 'reply-1', createdAt: 1200 });
    const r2 = makeReply({ id: 'reply-2', createdAt: 1100 });
    store.getState().setReplies('thread-1', [r1, r2]);
    expect(store.getState().replyIdsByThread['thread-1']).toEqual(['reply-1', 'reply-2']);
  });
});

describe('threadsSlice — appendReplies', () => {
  it('preserves caller-supplied order and deduplicates', () => {
    const store = makeStore();
    const r1 = makeReply({ id: 'reply-1', createdAt: 1200 });
    const r2 = makeReply({ id: 'reply-2', createdAt: 1100 });
    store.getState().setReplies('thread-1', [r1]);
    // Append r2 and a duplicate of r1
    store.getState().appendReplies('thread-1', [r2, r1]);
    const ids = store.getState().replyIdsByThread['thread-1'];
    expect(ids).toEqual(['reply-1', 'reply-2']);
  });
});

describe('threadsSlice — upsertReply', () => {
  it('appends a new reply ID', () => {
    const store = makeStore();
    const r1 = makeReply({ id: 'reply-1' });
    store.getState().setReplies('thread-1', [r1]);
    const r2 = makeReply({ id: 'reply-2' });
    store.getState().upsertReply(r2);
    expect(store.getState().replyIdsByThread['thread-1']).toContain('reply-2');
  });
});

describe('threadsSlice — optimistic updates', () => {
  it('addOptimisticThread sets syncStatus to pending', () => {
    const store = makeStore();
    const thread = makeThread({ id: 'optimistic-1', syncStatus: 'synced' });
    store.getState().addOptimisticThread(thread);
    expect(store.getState().threads['optimistic-1'].syncStatus).toBe('pending');
  });

  it('addOptimisticReply sets syncStatus to pending', () => {
    const store = makeStore();
    const reply = makeReply({ id: 'opt-reply-1', syncStatus: 'synced' });
    store.getState().addOptimisticReply(reply);
    expect(store.getState().replies['opt-reply-1'].syncStatus).toBe('pending');
  });

  it('full optimistic flow: add pending → syncing → synced', () => {
    const store = makeStore();
    const thread = makeThread({ id: 'thread-opt' });

    // 1. Add optimistically
    store.getState().addOptimisticThread(thread);
    expect(store.getState().threads['thread-opt'].syncStatus).toBe('pending');

    // 2. Mark syncing (upload started)
    store.getState().updateThreadSyncStatus('thread-opt', 'syncing');
    expect(store.getState().threads['thread-opt'].syncStatus).toBe('syncing');

    // 3. Mark synced (server confirmed)
    store.getState().updateThreadSyncStatus('thread-opt', 'synced');
    expect(store.getState().threads['thread-opt'].syncStatus).toBe('synced');
  });

  it('optimistic reply flow: add pending → failed', () => {
    const store = makeStore();
    const reply = makeReply({ id: 'reply-opt' });
    store.getState().addOptimisticReply(reply);
    store.getState().updateReplySyncStatus('reply-opt', 'failed');
    expect(store.getState().replies['reply-opt'].syncStatus).toBe('failed');
  });

  it('addOptimisticReply is a plain append regardless of parent/depth (#821)', () => {
    const store = makeStore();
    // Seed the store with replies in arbitrary (non-tree) order: A (depth 0),
    // A1 (depth 1, child of A), B (depth 0). Store order carries NO display
    // meaning since #821 — screens derive order from replyTree.ts.
    const replyA = makeReply({ id: 'A', depth: 0, parentReplyId: null });
    const replyA1 = makeReply({ id: 'A1', depth: 1, parentReplyId: 'A' });
    const replyB = makeReply({ id: 'B', depth: 0, parentReplyId: null });
    store.getState().setReplies('thread-1', [replyA, replyA1, replyB]);

    // Add a new nested reply targeting A
    const newReply = makeReply({
      id: 'A2',
      depth: 1,
      parentReplyId: 'A',
      syncStatus: 'synced',
    });
    store.getState().addOptimisticReply(newReply);

    // Plain append to the end — no positional splice based on parent/descendants.
    expect(store.getState().replyIdsByThread['thread-1']).toEqual([
      'A',
      'A1',
      'B',
      'A2',
    ]);
    expect(store.getState().replies.A2.syncStatus).toBe('pending');
  });

  it('addOptimisticReply does not duplicate an id already in the list', () => {
    const store = makeStore();
    const replyA = makeReply({ id: 'A', depth: 0, parentReplyId: null });
    store.getState().setReplies('thread-1', [replyA]);

    // Re-adding the same id optimistically must not duplicate it in the list.
    store.getState().addOptimisticReply(makeReply({ id: 'A', syncStatus: 'synced', body: 'v2' }));

    const state = store.getState();
    expect(state.replyIdsByThread['thread-1']).toEqual(['A']);
    // The replies map is overwritten with the new row, forced back to pending.
    expect(state.replies.A.body).toBe('v2');
    expect(state.replies.A.syncStatus).toBe('pending');
    expect(Object.keys(state.replies)).toEqual(['A']);
  });
});

// ---------------------------------------------------------------------------
// replaceReply — atomic optimistic-to-confirmed swap (#821)
// ---------------------------------------------------------------------------

describe('threadsSlice — replaceReply', () => {
  it('swaps the optimistic row for the confirmed one atomically', () => {
    const store = makeStore();
    const optimistic = makeReply({ id: 'client-1', syncStatus: 'pending' });
    store.getState().addOptimisticReply(optimistic);

    const confirmed = makeReply({ id: 'server-1', syncStatus: 'synced' });
    store.getState().replaceReply('client-1', confirmed);

    const state = store.getState();
    // Old id gone from both maps
    expect(state.replies['client-1']).toBeUndefined();
    expect(state.replyIdsByThread['thread-1']).not.toContain('client-1');
    // Confirmed present
    expect(state.replies['server-1']).toEqual(confirmed);
    expect(state.replyIdsByThread['thread-1']).toContain('server-1');
    // Exactly one id in the list, list length unchanged (1 -> 1)
    expect(state.replyIdsByThread['thread-1']).toHaveLength(1);
  });

  it('is an in-place update when oldId === confirmed.id (a re-confirm)', () => {
    const store = makeStore();
    const optimistic = makeReply({ id: 'same-1', syncStatus: 'pending', body: 'draft' });
    store.getState().addOptimisticReply(optimistic);

    const confirmed = makeReply({ id: 'same-1', syncStatus: 'synced', body: 'final' });
    store.getState().replaceReply('same-1', confirmed);

    const state = store.getState();
    // The row must NOT be deleted by the self-swap, and must not duplicate.
    expect(state.replies['same-1']).toEqual(confirmed);
    expect(state.replies['same-1'].syncStatus).toBe('synced');
    expect(state.replyIdsByThread['thread-1']).toEqual(['same-1']);
  });

  it('still inserts the confirmed reply when oldId is absent from the store', () => {
    const store = makeStore();
    // Seed an unrelated reply so the list is non-empty, but never add the
    // optimistic row under 'client-missing' (e.g. it was already reconciled
    // away by a WebSocket echo).
    const other = makeReply({ id: 'other', syncStatus: 'synced' });
    store.getState().setReplies('thread-1', [other]);

    const confirmed = makeReply({ id: 'server-2', syncStatus: 'synced' });
    store.getState().replaceReply('client-missing', confirmed);

    const state = store.getState();
    expect(state.replies['server-2']).toEqual(confirmed);
    expect(state.replyIdsByThread['thread-1']).toEqual(['other', 'server-2']);
  });
});

// ---------------------------------------------------------------------------
// reconcileReplies — drop server-removed replies, keep pending rows (#821)
// ---------------------------------------------------------------------------

describe('threadsSlice — reconcileReplies', () => {
  it('drops ids absent from keepIds and returns the dropped ids', () => {
    const store = makeStore();
    const r1 = makeReply({ id: 'reply-1' });
    const r2 = makeReply({ id: 'reply-2' });
    const r3 = makeReply({ id: 'reply-3' });
    store.getState().setReplies('thread-1', [r1, r2, r3]);

    const dropped = store
      .getState()
      .reconcileReplies('thread-1', ['reply-1', 'reply-3'], ['reply-1', 'reply-2', 'reply-3']);

    expect(dropped).toEqual(['reply-2']);
    const state = store.getState();
    expect(state.replies['reply-2']).toBeUndefined();
    expect(state.replyIdsByThread['thread-1']).toEqual(['reply-1', 'reply-3']);
  });

  it('keeps rows with syncStatus "pending" even when absent from keepIds', () => {
    const store = makeStore();
    const synced = makeReply({ id: 'synced-1', syncStatus: 'synced' });
    const pending = makeReply({ id: 'pending-1', syncStatus: 'pending' });
    store.getState().setReplies('thread-1', [synced, pending]);

    // keepIds is empty — a complete pagination pass that saw neither id
    const dropped = store
      .getState()
      .reconcileReplies('thread-1', [], ['synced-1', 'pending-1']);

    expect(dropped).toEqual(['synced-1']);
    const state = store.getState();
    expect(state.replies['pending-1']).toBeDefined();
    expect(state.replyIdsByThread['thread-1']).toEqual(['pending-1']);
  });

  it('accepts a Set for keepIds', () => {
    const store = makeStore();
    const r1 = makeReply({ id: 'reply-1' });
    const r2 = makeReply({ id: 'reply-2' });
    store.getState().setReplies('thread-1', [r1, r2]);

    const dropped = store
      .getState()
      .reconcileReplies('thread-1', new Set(['reply-1']), new Set(['reply-1', 'reply-2']));

    expect(dropped).toEqual(['reply-2']);
  });

  it('returns [] and does not change state when nothing drops', () => {
    const store = makeStore();
    const r1 = makeReply({ id: 'reply-1' });
    store.getState().setReplies('thread-1', [r1]);
    const stateBefore = store.getState();

    const dropped = store
      .getState()
      .reconcileReplies('thread-1', ['reply-1'], ['reply-1']);

    expect(dropped).toEqual([]);
    // No set() occurred — state reference is unchanged
    expect(store.getState()).toBe(stateBefore);
  });

  it('never drops a synced row that was not a candidate at pass start (#821 review)', () => {
    // The WebSocket-delivered reply (and the user's own just-confirmed send)
    // land AFTER the server produced the page this pass is comparing against,
    // so they are not evidence of a removal.
    const store = makeStore();
    const atPassStart = makeReply({ id: 'old-1', syncStatus: 'synced' });
    const arrivedMidPass = makeReply({ id: 'ws-1', syncStatus: 'synced' });
    store.getState().setReplies('thread-1', [atPassStart, arrivedMidPass]);

    // Pass saw neither id on the server; only 'old-1' existed when it began.
    const dropped = store.getState().reconcileReplies('thread-1', [], ['old-1']);

    expect(dropped).toEqual(['old-1']);
    const state = store.getState();
    expect(state.replies['ws-1']).toBeDefined();
    expect(state.replyIdsByThread['thread-1']).toEqual(['ws-1']);
  });

  it('returns [] when the candidate set is empty, whatever keepIds says', () => {
    const store = makeStore();
    store.getState().setReplies('thread-1', [makeReply({ id: 'reply-1' })]);
    const stateBefore = store.getState();

    const dropped = store.getState().reconcileReplies('thread-1', [], []);

    expect(dropped).toEqual([]);
    expect(store.getState()).toBe(stateBefore);
  });

  it('returns [] for a thread with no replies tracked', () => {
    const store = makeStore();
    const dropped = store.getState().reconcileReplies('unknown-thread', ['x'], ['x']);
    expect(dropped).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// markThreadViewed — per-thread read watermark (#329)
// ---------------------------------------------------------------------------

describe('markThreadViewed', () => {
  it('records the current timestamp for the thread', () => {
    const store = makeStore();
    const before = Date.now();
    store.getState().markThreadViewed('thread-1');
    const after = Date.now();

    const viewedAt = store.getState().threadLastViewedAt['thread-1'];
    expect(viewedAt).toBeGreaterThanOrEqual(before);
    expect(viewedAt).toBeLessThanOrEqual(after);
  });

  it('updates the timestamp on repeat views', () => {
    const store = makeStore();
    store.getState().markThreadViewed('thread-1');
    const first = store.getState().threadLastViewedAt['thread-1'];

    jest.useFakeTimers().setSystemTime(first + 60_000);
    store.getState().markThreadViewed('thread-1');
    expect(store.getState().threadLastViewedAt['thread-1']).toBe(first + 60_000);
    jest.useRealTimers();
  });

  it('evicts oldest-by-timestamp entries beyond the 2000-entry cap', () => {
    const store = makeStore();
    jest.useFakeTimers().setSystemTime(1_000_000);

    // Seed 2000 entries with increasing timestamps
    for (let i = 0; i < 2000; i++) {
      jest.setSystemTime(1_000_000 + i);
      store.getState().markThreadViewed(`thread-${i}`);
    }
    expect(Object.keys(store.getState().threadLastViewedAt)).toHaveLength(2000);

    // One more pushes past the cap — the oldest entry (thread-0) is evicted
    jest.setSystemTime(2_000_000);
    store.getState().markThreadViewed('thread-newest');

    const map = store.getState().threadLastViewedAt;
    expect(Object.keys(map)).toHaveLength(2000);
    expect(map['thread-0']).toBeUndefined();
    expect(map['thread-newest']).toBe(2_000_000);
    expect(map['thread-1999']).toBeDefined();

    jest.useRealTimers();
  });
});

// ---------------------------------------------------------------------------
// #883 — lastReplyAt never goes backwards at the mutation boundary
// ---------------------------------------------------------------------------

describe('lastReplyAt max-merge (#883)', () => {
  it('upsertThread keeps the existing lastReplyAt when the incoming row has none', () => {
    const store = makeStore();
    store.getState().upsertThread(makeThread({ lastReplyAt: 5000 }));

    store.getState().upsertThread(makeThread({ lastReplyAt: null, replyCount: 3 }));

    const row = store.getState().threads['thread-1'];
    expect(row.lastReplyAt).toBe(5000);
    // replyCount is server-authoritative and NOT merged — it must be free to
    // go down (an admin takedown).
    expect(row.replyCount).toBe(3);
  });

  it('upsertThread accepts a newer lastReplyAt', () => {
    const store = makeStore();
    store.getState().upsertThread(makeThread({ lastReplyAt: 1000 }));

    store.getState().upsertThread(makeThread({ lastReplyAt: 4000 }));

    expect(store.getState().threads['thread-1'].lastReplyAt).toBe(4000);
  });

  it('upsertThread heals a NaN already in the store and never stores NaN', () => {
    const store = makeStore();
    store.getState().upsertThread(makeThread({ lastReplyAt: NaN }));
    expect(store.getState().threads['thread-1'].lastReplyAt).toBeNull();

    store.getState().upsertThread(makeThread({ lastReplyAt: 2000 }));
    expect(store.getState().threads['thread-1'].lastReplyAt).toBe(2000);

    // An incoming NaN cannot erase the healthy value either.
    store.getState().upsertThread(makeThread({ lastReplyAt: NaN }));
    expect(store.getState().threads['thread-1'].lastReplyAt).toBe(2000);
  });

  it('upsertThread drops Infinity', () => {
    const store = makeStore();
    store.getState().upsertThread(makeThread({ lastReplyAt: Infinity }));

    expect(store.getState().threads['thread-1'].lastReplyAt).toBeNull();
  });

  it('setThreads keeps a known lastReplyAt the server list omits', () => {
    const store = makeStore();
    store.getState().upsertThread(makeThread({ id: 'thread-1', lastReplyAt: 8000 }));

    store.getState().setThreads('conv-1', [
      makeThread({ id: 'thread-1', lastReplyAt: null }),
      makeThread({ id: 'thread-2', lastReplyAt: 3000 }),
    ]);

    expect(store.getState().threads['thread-1'].lastReplyAt).toBe(8000);
    expect(store.getState().threads['thread-2'].lastReplyAt).toBe(3000);
  });

  it('setThreads heals a NaN stored value from the server list', () => {
    const store = makeStore();
    store.getState().upsertThread(makeThread({ id: 'thread-1', lastReplyAt: NaN }));

    store.getState().setThreads('conv-1', [makeThread({ id: 'thread-1', lastReplyAt: 6000 })]);

    expect(store.getState().threads['thread-1'].lastReplyAt).toBe(6000);
  });
});

// ---------------------------------------------------------------------------
// #897 — authoritativeRecency lets a per-viewer server value go BACKWARDS
// ---------------------------------------------------------------------------

describe('lastReplyAt authoritative writes (#897)', () => {
  it('upsertThread with authoritativeRecency lowers the stored lastReplyAt', () => {
    const store = makeStore();
    store.getState().upsertThread(makeThread({ lastReplyAt: 5000 }));

    // A block stopped counting the reply that lifted the thread, so the
    // server's per-viewer value is genuinely older than what is stored.
    store.getState().upsertThread(makeThread({ lastReplyAt: 1000 }), {
      authoritativeRecency: true,
    });

    expect(store.getState().threads['thread-1'].lastReplyAt).toBe(1000);
  });

  it('upsertThread with authoritativeRecency clears lastReplyAt to null', () => {
    const store = makeStore();
    store.getState().upsertThread(makeThread({ lastReplyAt: 5000 }));

    // Every counted reply is now from a blocked author: no activity slot left.
    store.getState().upsertThread(makeThread({ lastReplyAt: null }), {
      authoritativeRecency: true,
    });

    expect(store.getState().threads['thread-1'].lastReplyAt).toBeNull();
  });

  it('upsertThread still heals NaN to null under authoritativeRecency', () => {
    const store = makeStore();
    store.getState().upsertThread(makeThread({ lastReplyAt: 5000 }));

    store.getState().upsertThread(makeThread({ lastReplyAt: NaN }), {
      authoritativeRecency: true,
    });

    // The bypass skips the merge, not the sanitizer — NaN never gets stored.
    expect(store.getState().threads['thread-1'].lastReplyAt).toBeNull();

    store.getState().upsertThread(makeThread({ lastReplyAt: Infinity }), {
      authoritativeRecency: true,
    });

    expect(store.getState().threads['thread-1'].lastReplyAt).toBeNull();
  });

  it('setThreads with authoritativeRecency lowers the stored lastReplyAt', () => {
    const store = makeStore();
    store.getState().upsertThread(makeThread({ id: 'thread-1', lastReplyAt: 5000 }));

    store.getState().setThreads(
      'conv-1',
      [makeThread({ id: 'thread-1', lastReplyAt: 1000 })],
      { authoritativeRecency: true },
    );

    expect(store.getState().threads['thread-1'].lastReplyAt).toBe(1000);
  });

  it('setThreads with authoritativeRecency clears lastReplyAt to null', () => {
    const store = makeStore();
    store.getState().upsertThread(makeThread({ id: 'thread-1', lastReplyAt: 5000 }));

    store.getState().setThreads(
      'conv-1',
      [makeThread({ id: 'thread-1', lastReplyAt: null })],
      { authoritativeRecency: true },
    );

    expect(store.getState().threads['thread-1'].lastReplyAt).toBeNull();
  });

  it('setThreads still heals NaN to null under authoritativeRecency', () => {
    const store = makeStore();
    store.getState().upsertThread(makeThread({ id: 'thread-1', lastReplyAt: 5000 }));

    store.getState().setThreads(
      'conv-1',
      [makeThread({ id: 'thread-1', lastReplyAt: NaN })],
      { authoritativeRecency: true },
    );

    expect(store.getState().threads['thread-1'].lastReplyAt).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #923 — additive paging
// ---------------------------------------------------------------------------

describe('threadsSlice — mergeThreads (#923)', () => {
  it('appends new ids and returns the new-id count', () => {
    const store = makeStore();
    store.getState().setThreads('conv-1', [makeThread({ id: 'head-1', createdAt: 3000 })]);

    const added = store.getState().mergeThreads('conv-1', [
      makeThread({ id: 'head-1', createdAt: 3000 }),
      makeThread({ id: 'tail-1', createdAt: 2000 }),
      makeThread({ id: 'tail-2', createdAt: 1000 }),
    ]);

    expect(added).toBe(2);
    expect(store.getState().threadIdsByConversation['conv-1']).toEqual([
      'head-1',
      'tail-1',
      'tail-2',
    ]);
  });

  it('counts an id repeated within one page once', () => {
    const store = makeStore();

    const added = store.getState().mergeThreads('conv-1', [
      makeThread({ id: 'tail-1' }),
      makeThread({ id: 'tail-1' }),
    ]);

    expect(added).toBe(1);
    expect(store.getState().threadIdsByConversation['conv-1']).toEqual(['tail-1']);
  });

  it('returns 0 and keeps the id-array identity when a page adds nothing', () => {
    const store = makeStore();
    store.getState().setThreads('conv-1', [makeThread({ id: 'head-1' })]);
    const idsBefore = store.getState().threadIdsByConversation;

    const added = store.getState().mergeThreads('conv-1', [makeThread({ id: 'head-1' })]);

    expect(added).toBe(0);
    expect(store.getState().threadIdsByConversation).toBe(idsBefore);
  });

  it('never lowers recency by default, and lowers it authoritatively (#897)', () => {
    const store = makeStore();
    store.getState().setThreads('conv-1', [makeThread({ id: 'thread-1', lastReplyAt: 9000 })]);

    store.getState().mergeThreads('conv-1', [makeThread({ id: 'thread-1', lastReplyAt: null })]);
    expect(store.getState().threads['thread-1'].lastReplyAt).toBe(9000);

    store.getState().mergeThreads(
      'conv-1',
      [makeThread({ id: 'thread-1', lastReplyAt: null })],
      { authoritativeRecency: true },
    );
    expect(store.getState().threads['thread-1'].lastReplyAt).toBeNull();
  });

  it('leaves other conversations alone', () => {
    const store = makeStore();
    store.getState().setThreads('conv-2', [makeThread({ id: 'other-1', conversationId: 'conv-2' })]);

    store.getState().mergeThreads('conv-1', [makeThread({ id: 'tail-1' })]);

    expect(store.getState().threadIdsByConversation['conv-2']).toEqual(['other-1']);
  });
});

describe('threadsSlice — trimThreadsToHead (#923)', () => {
  it('drops walked ids and their entities, keeping the head page', () => {
    const store = makeStore();
    store.getState().setThreads('conv-1', [makeThread({ id: 'head-1' })]);
    store.getState().mergeThreads('conv-1', [
      makeThread({ id: 'tail-1' }),
      makeThread({ id: 'tail-2' }),
    ]);

    store.getState().trimThreadsToHead('conv-1', ['head-1']);

    expect(store.getState().threadIdsByConversation['conv-1']).toEqual(['head-1']);
    expect('tail-1' in store.getState().threads).toBe(false);
    expect('tail-2' in store.getState().threads).toBe(false);
    expect(store.getState().threads['head-1']).toBeDefined();
  });

  it('keeps a pending row and the active thread even when they are not in keepIds', () => {
    const store = makeStore();
    store.getState().setThreads('conv-1', [makeThread({ id: 'head-1' })]);
    store.getState().addOptimisticThread(makeThread({ id: 'optimistic-1' }));
    store.getState().mergeThreads('conv-1', [
      makeThread({ id: 'tail-1' }),
      makeThread({ id: 'tail-open' }),
    ]);
    store.getState().setActiveThread('tail-open');

    store.getState().trimThreadsToHead('conv-1', new Set(['head-1']));

    const ids = store.getState().threadIdsByConversation['conv-1'];
    expect(ids).toContain('head-1');
    expect(ids).toContain('optimistic-1');
    expect(ids).toContain('tail-open');
    expect(ids).not.toContain('tail-1');
  });

  it('is a no-op for an unknown conversation', () => {
    const store = makeStore();
    const before = store.getState().threads;

    store.getState().trimThreadsToHead('conv-unknown', ['anything']);

    expect(store.getState().threads).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// #923 — the shared thread purge
// ---------------------------------------------------------------------------

describe('threadsSlice — purgeThreads (#923)', () => {
  const pagingSlot = {
    hasMore: true,
    loadingMore: false,
    loadMoreFailed: false,
    totalCount: 120,
    reopenCount: 0,
  };

  /**
   * Two threads of conv-1, each with its own replies, its own read watermark
   * and one shared paging slot — i.e. every key the purge manifest classifies
   * is populated before the pass runs.
   */
  function seedTwoThreads() {
    const store = makeStore();
    store.getState().setThreads('conv-1', [
      makeThread({ id: 'thread-1', createdAt: 2000 }),
      makeThread({ id: 'thread-2', createdAt: 1000 }),
    ]);
    store.getState().setReplies('thread-1', [
      makeReply({ id: 'reply-1a', threadId: 'thread-1' }),
      makeReply({ id: 'reply-1b', threadId: 'thread-1' }),
    ]);
    store.getState().setReplies('thread-2', [
      makeReply({ id: 'reply-2a', threadId: 'thread-2' }),
    ]);
    store.getState().markThreadViewed('thread-1');
    store.getState().markThreadViewed('thread-2');
    store.getState().setThreadListPaging('conv-1', pagingSlot);
    store.getState().setActiveThread('thread-1');
    return store;
  }

  it('purgeThreads: one set() per pass, id-list key survives, every treated key honoured', () => {
    const store = seedTwoThreads();
    const pagingBefore = store.getState().threadListPaging['conv-1'];
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    // `'hard-delete'` is the widest treatment, so this is the case that pins
    // the whole manifest — including the watermark, which only it may drop.
    store.getState().purgeThreads('conv-1', ['thread-1', 'thread-2'], 'hard-delete');
    unsubscribe();

    const state = store.getState();
    expect('thread-1' in state.threads).toBe(false);
    expect('thread-2' in state.threads).toBe(false);
    // The conversation's ENTRY survives an emptying purge:
    // `handleImportCompleted` reads `undefined` as "never loaded".
    expect('conv-1' in state.threadIdsByConversation).toBe(true);
    expect(state.threadIdsByConversation['conv-1']).toEqual([]);
    // Replies are reached THROUGH replyIdsByThread, never scanned — the key
    // the old boolean manifest would have silently no-op'd.
    expect(Object.keys(state.replies)).toEqual([]);
    expect('thread-1' in state.replyIdsByThread).toBe(false);
    expect('thread-2' in state.replyIdsByThread).toBe(false);
    expect('thread-1' in state.threadLastViewedAt).toBe(false);
    expect('thread-2' in state.threadLastViewedAt).toBe(false);
    expect(state.activeThreadId).toBeNull();
    // threadListPaging is UNTOUCHED on purpose: a purge is not a page, and a
    // fresh object there re-renders both list screens.
    expect(state.threadListPaging['conv-1']).toBe(pagingBefore);
    expect(state.threadListPaging['conv-1']).toEqual(pagingSlot);
    expect(notifications).toBe(1);
  });

  it('no set() when nothing would change — every treated key', () => {
    // The seeded state has a non-empty conversation list, replies and
    // watermarks for OTHER threads, and an active thread — none of which the
    // doomed ids appear in. A destructive pass that finds nothing must not
    // re-render a list or trigger the MMKV persist.
    const store = seedTwoThreads();
    const before = store.getState();
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    store.getState().purgeThreads('conv-1', ['ghost-1', 'ghost-2'], 'full');
    store.getState().purgeThreads('conv-1', ['ghost-1', 'ghost-2'], 'narrow');
    store.getState().purgeThreads('conv-1', ['ghost-1', 'ghost-2'], 'hard-delete');
    // An empty id set is a no-op too, whatever the treatment.
    store.getState().purgeThreads('conv-1', [], 'full');
    store.getState().purgeThreads('conv-1', new Set<string>(), 'hard-delete');
    unsubscribe();

    expect(store.getState()).toBe(before);
    expect(notifications).toBe(0);
  });

  it('an ABSENT conversation key stays absent', () => {
    // The mirror of the surviving-entry rule: a purge must never CREATE the
    // entry either, or a list that was never loaded would read as loaded+empty.
    const store = makeStore();
    store.getState().upsertThread(makeThread({ id: 'thread-1', conversationId: 'conv-1' }));

    store.getState().purgeThreads('conv-unknown', ['thread-1'], 'full');

    expect('conv-unknown' in store.getState().threadIdsByConversation).toBe(false);
    // The entity leg still ran — only the list leg was skipped.
    expect('thread-1' in store.getState().threads).toBe(false);
  });

  it('narrow treatment keeps threadLastViewedAt', () => {
    const store = makeStore();
    store.getState().setThreads('conv-1', [makeThread({ id: 'thread-1' })]);
    store.getState().setReplies('thread-1', [makeReply({ id: 'reply-1a' })]);
    store.getState().markThreadViewed('thread-1');

    store.getState().purgeThreads('conv-1', ['thread-1'], 'narrow');

    const state = store.getState();
    expect('thread-1' in state.threads).toBe(false);
    expect(state.threadIdsByConversation['conv-1']).toEqual([]);
    // A DM thread row IS a message: losing its watermark resurrects an unread
    // badge for a conversation the member has already read.
    expect(state.replies['reply-1a']).toBeDefined();
    expect(state.replyIdsByThread['thread-1']).toEqual(['reply-1a']);
    expect(state.threadLastViewedAt['thread-1']).toBeDefined();
  });

  it('the FULL treatment drops replies but keeps threadLastViewedAt', () => {
    // `'full'` means "this row is out of memory", not "this row is gone". The
    // replies come back from the server or SQLite; the watermark is persisted
    // and derived from nothing, so dropping it hands an already-read thread
    // its unread dot back.
    const store = makeStore();
    store.getState().setThreads('conv-1', [makeThread({ id: 'thread-1' })]);
    store.getState().setReplies('thread-1', [makeReply({ id: 'reply-1a' })]);
    store.getState().markThreadViewed('thread-1');
    const viewedAt = store.getState().threadLastViewedAt['thread-1'];

    store.getState().purgeThreads('conv-1', ['thread-1'], 'full');

    const state = store.getState();
    expect('thread-1' in state.threads).toBe(false);
    expect(state.replies['reply-1a']).toBeUndefined();
    expect('thread-1' in state.replyIdsByThread).toBe(false);
    expect(state.threadLastViewedAt['thread-1']).toBe(viewedAt);
  });

  it('a hard delete after a hide still drops replies and threadLastViewedAt', () => {
    // The regression pin for a reducer that reads a MISSING ENTITY instead of
    // the pre-purge state: the narrow pass already removed `threads[id]`, so
    // the later full pass has only replyIdsByThread to reach the replies by.
    const store = makeStore();
    store.getState().setThreads('conv-1', [makeThread({ id: 'thread-1' })]);
    store.getState().setReplies('thread-1', [makeReply({ id: 'reply-1a' })]);
    store.getState().markThreadViewed('thread-1');

    store.getState().purgeThreads('conv-1', ['thread-1'], 'narrow');
    expect(store.getState().replies['reply-1a']).toBeDefined();

    store.getState().purgeThreads('conv-1', ['thread-1'], 'hard-delete');

    const state = store.getState();
    expect(state.replies['reply-1a']).toBeUndefined();
    expect('thread-1' in state.replyIdsByThread).toBe(false);
    expect('thread-1' in state.threadLastViewedAt).toBe(false);
  });

  it('removeThread passes the narrow set', () => {
    const store = makeStore();
    store.getState().setThreads('conv-1', [makeThread({ id: 'thread-1' })]);
    store.getState().setReplies('thread-1', [makeReply({ id: 'reply-1a' })]);
    store.getState().markThreadViewed('thread-1');
    store.getState().setActiveThread('thread-1');

    store.getState().removeThread('thread-1');

    const state = store.getState();
    expect('thread-1' in state.threads).toBe(false);
    expect(state.threadIdsByConversation['conv-1']).toEqual([]);
    expect(state.replies['reply-1a']).toBeDefined();
    expect(state.replyIdsByThread['thread-1']).toEqual(['reply-1a']);
    expect(state.threadLastViewedAt['thread-1']).toBeDefined();
    expect(state.activeThreadId).toBeNull();
  });

  it('trimThreadsToHead delegates and no longer leaks replies', () => {
    const store = makeStore();
    store.getState().setThreads('conv-1', [makeThread({ id: 'head-1' })]);
    store.getState().mergeThreads('conv-1', [
      makeThread({ id: 'tail-1' }),
      makeThread({ id: 'tail-2' }),
    ]);
    store.getState().setReplies('head-1', [makeReply({ id: 'reply-head', threadId: 'head-1' })]);
    store.getState().setReplies('tail-1', [makeReply({ id: 'reply-tail-1', threadId: 'tail-1' })]);
    store.getState().setReplies('tail-2', [makeReply({ id: 'reply-tail-2', threadId: 'tail-2' })]);
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    store.getState().trimThreadsToHead('conv-1', ['head-1']);
    unsubscribe();

    const state = store.getState();
    expect(state.threadIdsByConversation['conv-1']).toEqual(['head-1']);
    expect('tail-1' in state.threads).toBe(false);
    expect('tail-2' in state.threads).toBe(false);
    // The leak the delegation fixes: the entities went, every walked row's
    // replies stayed in memory for the life of the session.
    expect(state.replies['reply-tail-1']).toBeUndefined();
    expect(state.replies['reply-tail-2']).toBeUndefined();
    expect('tail-1' in state.replyIdsByThread).toBe(false);
    expect('tail-2' in state.replyIdsByThread).toBe(false);
    expect(state.replies['reply-head']).toBeDefined();
    expect(state.replyIdsByThread['head-1']).toEqual(['reply-head']);
    expect(notifications).toBe(1);
  });

  it('trimThreadsToHead keeps every trimmed row’s read watermark', () => {
    // The trim ships in EVERY `PRUNE_MODE`, `off` included, and a trimmed row
    // is only out of memory — the next hydrate lists it again. Dropping its
    // watermark would give it an unread dot the member already cleared, and
    // nothing can reconstruct the value: it is persisted and derived from no
    // server field.
    const store = makeStore();
    store.getState().setThreads('conv-1', [makeThread({ id: 'head-1' })]);
    store.getState().mergeThreads('conv-1', [makeThread({ id: 'tail-1' })]);
    store.getState().markThreadViewed('head-1');
    store.getState().markThreadViewed('tail-1');
    const tailViewedAt = store.getState().threadLastViewedAt['tail-1'];

    store.getState().trimThreadsToHead('conv-1', ['head-1']);

    const state = store.getState();
    expect('tail-1' in state.threads).toBe(false);
    expect(state.threadLastViewedAt['tail-1']).toBe(tailViewedAt);
    expect(state.threadLastViewedAt['head-1']).toBeDefined();
  });
});

describe('threadsSlice — cacheThreadEntities (#923)', () => {
  it('writes entities without listing them', () => {
    const store = makeStore();
    store.getState().setThreads('conv-1', [makeThread({ id: 'head-1' })]);

    store.getState().cacheThreadEntities([makeThread({ id: 'searched-1', title: 'Found' })]);

    expect(store.getState().threads['searched-1'].title).toBe('Found');
    expect(store.getState().threadIdsByConversation['conv-1']).toEqual(['head-1']);
  });

  it('never lowers a stored recency', () => {
    const store = makeStore();
    store.getState().setThreads('conv-1', [makeThread({ id: 'thread-1', lastReplyAt: 9000 })]);

    store.getState().cacheThreadEntities([makeThread({ id: 'thread-1', lastReplyAt: 10 })]);

    expect(store.getState().threads['thread-1'].lastReplyAt).toBe(9000);
  });
});

describe('threadsSlice — threadListPaging (#923)', () => {
  const slot = {
    hasMore: true,
    loadingMore: false,
    loadMoreFailed: false,
    totalCount: 120,
    reopenCount: 0,
  };

  it('starts empty', () => {
    expect(makeStore().getState().threadListPaging).toEqual({});
  });

  it('writes and clears one conversation slot', () => {
    const store = makeStore();

    store.getState().setThreadListPaging('conv-1', slot);
    expect(store.getState().threadListPaging['conv-1']).toBe(slot);

    store.getState().setThreadListPaging('conv-1', null);
    expect('conv-1' in store.getState().threadListPaging).toBe(false);
  });

  it('clears every slot at once', () => {
    const store = makeStore();
    store.getState().setThreadListPaging('conv-1', slot);
    store.getState().setThreadListPaging('conv-2', slot);

    store.getState().clearThreadListPaging();

    expect(store.getState().threadListPaging).toEqual({});
  });

  it('keeps the existing slot when a transition changes nothing', () => {
    // The walk commits on every transition, and a head refresh of an idle
    // walk re-states the same values. A fresh object there is a changed
    // reference for `useThreadListPagingState` — i.e. a re-render of the whole
    // list for no visible change.
    const store = makeStore();
    store.getState().setThreadListPaging('conv-1', slot);
    const written = store.getState().threadListPaging['conv-1'];
    const record = store.getState().threadListPaging;

    store.getState().setThreadListPaging('conv-1', { ...slot });

    expect(store.getState().threadListPaging['conv-1']).toBe(written);
    // The containing record is untouched too, so no other subscriber wakes.
    expect(store.getState().threadListPaging).toBe(record);
  });

  it.each([
    ['hasMore', { hasMore: false }],
    ['loadingMore', { loadingMore: true }],
    ['loadMoreFailed', { loadMoreFailed: true }],
    ['totalCount', { totalCount: 121 }],
    ['reopenCount', { reopenCount: 1 }],
  ])('writes a new slot when %s changes', (_field, change) => {
    const store = makeStore();
    store.getState().setThreadListPaging('conv-1', slot);
    const written = store.getState().threadListPaging['conv-1'];

    store.getState().setThreadListPaging('conv-1', { ...slot, ...change });

    expect(store.getState().threadListPaging['conv-1']).not.toBe(written);
    expect(store.getState().threadListPaging['conv-1']).toEqual({ ...slot, ...change });
  });
});
