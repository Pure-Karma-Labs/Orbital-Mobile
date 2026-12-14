/**
 * Tests for persistence configuration:
 * - MMKV storage adapter works correctly with deferred encrypted init
 * - getMMKVInstance() throws before initMMKV() is called
 * - partialize only includes expected keys
 * - Sensitive data (auth tokens, keys) is NOT in persisted state
 * - the persist merge floors notificationPrefs at hydration (#679)
 */

// Mock react-native-mmkv before any imports that use it
jest.mock('react-native-mmkv', () => {
  const mockInstance = {
    getString: jest.fn(),
    set: jest.fn(),
    remove: jest.fn(),
    getBoolean: jest.fn(),
    getNumber: jest.fn(),
    contains: jest.fn(),
    getAllKeys: jest.fn(),
    clearAll: jest.fn(),
  };
  return {
    createMMKV: jest.fn(() => mockInstance),
    __mockInstance: mockInstance,
  };
});

import {
  mmkvStateStorage,
  getMMKVInstance,
  resetMMKVForTesting,
} from '../middleware/persistence';
import { mergePersistedAppState, partializeAppState, useAppStore } from '../useAppStore';
import type { AppState } from '../../types/store';
import type { NotificationPrefs } from '../../types/api';

// Helper to get the underlying mock instance created by the module
const getMockInstance = () => {
  const mod = require('react-native-mmkv') as {
    __mockInstance: {
      getString: jest.Mock;
      set: jest.Mock;
      remove: jest.Mock;
    };
  };
  return mod.__mockInstance;
};

// ---------------------------------------------------------------------------
// Deferred init
// ---------------------------------------------------------------------------

describe('deferred MMKV initialization', () => {
  it('getMMKVInstance throws before initMMKV is called', () => {
    // Use jest.isolateModules to get a fresh module with mmkvInstance === null
    jest.isolateModules(() => {
      const { getMMKVInstance: freshGet } = require('../middleware/persistence') as typeof import('../middleware/persistence');
      expect(() => freshGet()).toThrow('MMKV not initialized');
    });
  });

  it('getMMKVInstance returns instance after initMMKV is called', () => {
    jest.isolateModules(() => {
      const { initMMKV: freshInit, getMMKVInstance: freshGet } = require('../middleware/persistence') as typeof import('../middleware/persistence');
      freshInit('test-encryption-key');
      expect(freshGet()).toBeDefined();
    });
  });

  it('initMMKV throws if called a second time', () => {
    jest.isolateModules(() => {
      const { initMMKV: freshInit } = require('../middleware/persistence') as typeof import('../middleware/persistence');
      freshInit('first-key');
      expect(() => freshInit('second-key')).toThrow('MMKV already initialized');
    });
  });
});

// ---------------------------------------------------------------------------
// MMKV storage adapter (uses resetMMKVForTesting to enable without real Keychain)
// ---------------------------------------------------------------------------

describe('mmkvStateStorage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetMMKVForTesting();
  });

  it('getItem returns string value from MMKV', () => {
    const mock = getMockInstance();
    mock.getString.mockReturnValue('{"foo":"bar"}');
    const result = mmkvStateStorage.getItem('test-key');
    expect(mock.getString).toHaveBeenCalledWith('test-key');
    expect(result).toBe('{"foo":"bar"}');
  });

  it('getItem returns null when MMKV returns undefined', () => {
    const mock = getMockInstance();
    mock.getString.mockReturnValue(undefined);
    const result = mmkvStateStorage.getItem('missing-key');
    expect(result).toBeNull();
  });

  it('setItem calls mmkv.set with key and value', () => {
    const mock = getMockInstance();
    mmkvStateStorage.setItem('my-key', '{"data":1}');
    expect(mock.set).toHaveBeenCalledWith('my-key', '{"data":1}');
  });

  it('removeItem calls mmkv.remove with key', () => {
    const mock = getMockInstance();
    mmkvStateStorage.removeItem('my-key');
    expect(mock.remove).toHaveBeenCalledWith('my-key');
  });
});

// ---------------------------------------------------------------------------
// getMMKVInstance — after resetMMKVForTesting
// ---------------------------------------------------------------------------

describe('getMMKVInstance', () => {
  it('returns a defined instance after resetMMKVForTesting', () => {
    resetMMKVForTesting();
    expect(getMMKVInstance()).toBeDefined();
  });

  it('returns the same instance on repeated calls', () => {
    resetMMKVForTesting();
    expect(getMMKVInstance()).toBe(getMMKVInstance());
  });
});

// ---------------------------------------------------------------------------
// partialize configuration
// ---------------------------------------------------------------------------

describe('persistence partialize', () => {
  /**
   * The REAL selector from useAppStore.ts — asserting against a local copy
   * let the copy drift (it silently missed soundEnabled, blockedUserIds, and
   * threadLastViewedAt for several releases).
   */
  const partialize = (state: Record<string, unknown>) =>
    partializeAppState(state as unknown as AppState) as unknown as Record<string, unknown>;

  /** Keys the app is expected to persist. */
  const EXPECTED_PERSISTED_KEYS = new Set([
    'conversations',
    'conversationIds',
    'contacts',
    'colorScheme',
    'activeTab',
    'soundEnabled',
    'blockedUserIds',
    'blockedUserProfiles',
    'threadLastViewedAt',
    // #449 — notification settings survive restart so the UI is correct before
    // the login-time server sync lands.
    'notificationPrefs',
    'mutedTargets',
    // #678 — the mute-intent write-ahead queue survives restart so an offline
    // toggle is still drained on the next sync.
    'pendingMuteOps',
    // #683 — explicit master-push opt-out. Intent, not OS state: an opt-out
    // that evaporates on restart is not an opt-out.
    'pushOptOut',
  ]);

  /**
   * Keys that must never appear in persisted state for security reasons.
   * JWT tokens and encryption keys belong in Keychain/Keystore only.
   */
  const FORBIDDEN_PERSISTED_KEYS = [
    'isAuthenticated',
    'userId',
    'username',
    'displayName',
    // Auth token fields — must never be in persisted store
    'token',
    'accessToken',
    'refreshToken',
    'jwtToken',
    'authToken',
    // Crypto key material — must never be in persisted store
    'identityKey',
    'privateKey',
    'signalingKey',
    'encryptionKey',
    'registrationId',
    // Push device state — OS-derived, re-read at launch. The FCM token is a
    // routable device identifier and must not sit at rest in the store.
    'pushToken',
    'pushPermissionGranted',
    // Transient UI state
    'activeConversationId',
    'activeThreadId',
    'isComposerOpen',
    'syncOverallStatus',
    // Large/transient data
    'threads',
    'threadIdsByConversation',
    'replies',
    'replyIdsByThread',
  ];

  const fullState: Record<string, unknown> = {
    // Auth
    isAuthenticated: true,
    userId: 'user-123',
    username: 'alice',
    displayName: 'Alice',
    avatarPath: null,
    // Conversations
    conversations: { 'conv-1': { id: 'conv-1' } },
    conversationIds: ['conv-1'],
    activeConversationId: 'conv-1',
    // Threads
    threads: {},
    threadIdsByConversation: {},
    replies: {},
    replyIdsByThread: {},
    activeThreadId: null,
    threadLastViewedAt: { 'thread-1': 123 },
    // Contacts
    contacts: { 'c-1': { id: 'c-1' } },
    // UI
    colorScheme: 'dark',
    activeTab: 'chats',
    composerDraft: null,
    isComposerOpen: false,
    syncOverallStatus: 'synced',
    soundEnabled: true,
    // Blocked users
    blockedUserIds: ['blocked-1'],
    blockedUserProfiles: { 'blocked-1': 'mallory' },
    // Notifications (#449)
    pushPermissionGranted: true,
    pushToken: 'fcm-token-secret',
    notificationPrefs: { newThread: true, newReply: false, newDm: true, memberJoined: true },
    mutedTargets: { 'thread-1': 'thread' },
    // Notifications (#678)
    pendingMuteOps: {
      'thread-1': { targetType: 'thread', muted: true, ownerUserId: 'user-1', attempts: 0 },
    },
    // Notifications (#683)
    pushOptOut: true,
  };

  it('includes exactly the expected keys', () => {
    const persisted = partialize(fullState);
    const persistedKeys = new Set(Object.keys(persisted));
    expect(persistedKeys).toEqual(EXPECTED_PERSISTED_KEYS);
  });

  it('does not contain any forbidden key', () => {
    const persisted = partialize(fullState);
    for (const key of FORBIDDEN_PERSISTED_KEYS) {
      expect(key in persisted).toBe(false);
    }
  });

  it('persists conversations data correctly', () => {
    const persisted = partialize(fullState);
    expect(persisted.conversations).toEqual({ 'conv-1': { id: 'conv-1' } });
    expect(persisted.conversationIds).toEqual(['conv-1']);
  });

  it('persists contacts data correctly', () => {
    const persisted = partialize(fullState);
    expect(persisted.contacts).toEqual({ 'c-1': { id: 'c-1' } });
  });

  it('persists UI preferences correctly', () => {
    const persisted = partialize(fullState);
    expect(persisted.colorScheme).toBe('dark');
    expect(persisted.activeTab).toBe('chats');
  });

  it('persists notification settings but never the push token (#449)', () => {
    const persisted = partialize(fullState);
    expect(persisted.notificationPrefs).toEqual({
      newThread: true,
      newReply: false,
      newDm: true,
      memberJoined: true,
    });
    expect(persisted.mutedTargets).toEqual({ 'thread-1': 'thread' });
    expect('pushToken' in persisted).toBe(false);
  });

  it('persists the master-push opt-out but neither OS-derived push field (#683)', () => {
    const persisted = partialize(fullState);
    expect(persisted.pushOptOut).toBe(true);
    // Intent is persisted; OS permission and the routable FCM token are not.
    expect('pushPermissionGranted' in persisted).toBe(false);
    expect('pushToken' in persisted).toBe(false);
  });

  it('persists the pending mute-op queue (#678)', () => {
    const persisted = partialize(fullState);
    expect(persisted.pendingMuteOps).toEqual({
      'thread-1': { targetType: 'thread', muted: true, ownerUserId: 'user-1', attempts: 0 },
    });
  });
});

// ---------------------------------------------------------------------------
// persist merge — hydration (#679)
//
// Placed LAST on purpose: these cases rehydrate the real shared store, and the
// restore routes through persist's wrapped setState (which writes to the shared
// MMKV mock). Keeping them after the partialize describes stops that bleeding
// into assertions above.
// ---------------------------------------------------------------------------

describe('persist merge — hydration guards', () => {
  /**
   * The MMKV instance setup above is scoped to the mmkvStateStorage describe,
   * so without resetMMKVForTesting here mmkvStateStorage.getItem returns null
   * regardless of what getString is mocked to return.
   *
   * Never assert on MMKV writes as evidence of the floor: hydrate() applies its
   * result through the unwrapped set and does not write back.
   */
  let snapshot: AppState;

  beforeEach(() => {
    resetMMKVForTesting();
    jest.clearAllMocks();
    snapshot = useAppStore.getState();
  });

  afterEach(() => {
    useAppStore.setState(snapshot, true);
    jest.clearAllMocks();
  });

  /** A blob from a build that predated three of today's four pref keys. */
  const PERSISTED_BLOB = JSON.stringify({
    state: { notificationPrefs: { newDm: false }, colorScheme: 'dark' },
    version: 0,
  });

  it('floors pref keys absent from the persisted blob instead of hydrating undefined', async () => {
    getMockInstance().getString.mockReturnValue(PERSISTED_BLOB);

    await useAppStore.persist.rehydrate();

    // Without merge, zustand's default top-level spread REPLACES the whole
    // object: the three absent keys hydrate as `undefined` for the session, so
    // the settings screen renders toggles with no value while pushes fire.
    expect(useAppStore.getState().notificationPrefs).toEqual({
      newThread: true,
      newReply: true,
      newDm: false,
      memberJoined: true,
    });
  });

  it('keeps default top-level semantics and every action (replace-mode guard)', async () => {
    getMockInstance().getString.mockReturnValue(PERSISTED_BLOB);

    await useAppStore.persist.rehydrate();

    expect(useAppStore.getState().colorScheme).toBe('dark');
    // The merge result is applied with set(state, true) — replace mode. A merge
    // that stops spreading `current` strips every action and bricks launch.
    expect(typeof useAppStore.getState().setNotificationPrefs).toBe('function');
  });

  it('is non-destructive when storage is empty', async () => {
    useAppStore.getState().setNotificationPrefs({ newReply: false });
    getMockInstance().getString.mockReturnValue(undefined);

    await useAppStore.persist.rehydrate();

    // getItem returns null whenever the MMKV singleton was reset (the known
    // Metro Fast Refresh mode), and zustand still calls merge(undefined, current).
    // This is the regression guard on the floor's `??` ORDER: `current` is
    // consulted before DEFAULT_NOTIFICATION_PREFS, so an empty read is
    // non-destructive. Inverting the operands resets server truth to all-on
    // here — if this assertion ever fails, the merge is wrong, not the test.
    expect(useAppStore.getState().notificationPrefs.newReply).toBe(false);
  });

  it('rejects a non-object blob, including an array', () => {
    const current = useAppStore.getState();

    const fromString = mergePersistedAppState('garbage', current);
    expect(fromString.notificationPrefs).toEqual(current.notificationPrefs);
    expect(typeof fromString.setNotificationPrefs).toBe('function');

    // Spreading an array would splatter index keys ('0', '1') into state.
    const fromArray = mergePersistedAppState(['a', 'b'], current);
    expect(fromArray.notificationPrefs).toEqual(current.notificationPrefs);
    expect('0' in fromArray).toBe(false);
  });

  it('rejects a non-object notificationPrefs', () => {
    const current = useAppStore.getState();

    const merged = mergePersistedAppState({ notificationPrefs: 'garbage' }, current);

    expect(merged.notificationPrefs).toEqual(current.notificationPrefs);
    expect(typeof merged.setNotificationPrefs).toBe('function');
  });

  it('floors a non-boolean pref value and clamps a key the app no longer has', () => {
    const current = useAppStore.getState();

    const merged = mergePersistedAppState(
      { notificationPrefs: { newDm: 'false', bogus: true } },
      current,
    );

    expect(merged.notificationPrefs.newDm).toBe(current.notificationPrefs.newDm);
    expect('bogus' in merged.notificationPrefs).toBe(false);
  });

  it('falls back to current mutedTargets when the persisted value is null', () => {
    const current = useAppStore.getState();

    const merged = mergePersistedAppState({ mutedTargets: null }, current);

    expect(merged.mutedTargets).toEqual(current.mutedTargets);
    // Replace-mode guard: the fallback must not cost the actions.
    expect(typeof merged.addMutedTarget).toBe('function');
  });

  it('falls back to current pendingMuteOps when the persisted value is a string', () => {
    const current = useAppStore.getState();

    const merged = mergePersistedAppState({ pendingMuteOps: 'garbage' }, current);

    expect(merged.pendingMuteOps).toEqual(current.pendingMuteOps);
    // Without the guard the string rides the spread and Object.entries() splatters
    // per-character entries ('0' -> 'g', ...) whose op.ownerUserId is undefined —
    // notificationSettingsSync reads every one as a stale-owner entry to delete.
    expect('0' in merged.pendingMuteOps).toBe(false);
  });

  it('rejects an array for either collection key (isPlainObject excludes arrays)', () => {
    const current = useAppStore.getState();

    const fromMuted = mergePersistedAppState({ mutedTargets: ['t1', 't2'] }, current);
    expect(fromMuted.mutedTargets).toEqual(current.mutedTargets);
    expect('0' in fromMuted.mutedTargets).toBe(false);

    const fromPending = mergePersistedAppState({ pendingMuteOps: [] }, current);
    expect(fromPending.pendingMuteOps).toEqual(current.pendingMuteOps);
  });

  it('still hydrates a well-formed collection through the guard', () => {
    const current = useAppStore.getState();

    const merged = mergePersistedAppState({ mutedTargets: { t1: 'thread' } }, current);

    expect(merged.mutedTargets).toEqual({ t1: 'thread' });
  });

  it('floors from DEFAULT keys a pref key that current itself lacks', () => {
    const current = useAppStore.getState();

    // The per-key hole the old current-keyed loop could not express: it iterated
    // `current`'s keys, so a key missing from BOTH the blob and current was
    // invisible. The key set now comes from DEFAULT_NOTIFICATION_PREFS.
    const merged = mergePersistedAppState(
      {},
      { ...current, notificationPrefs: { newDm: false } as NotificationPrefs },
    );

    expect(merged.notificationPrefs).toEqual({
      newThread: true,
      newReply: true,
      newDm: false,
      memberJoined: true,
    });
  });

  // -------------------------------------------------------------------------
  // #883 — a corrupt persisted lastMessageAt cannot latch a DM to the top
  // -------------------------------------------------------------------------

  it.each([
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['zero', 0],
    ['a string', '2026-01-01T00:00:00Z'],
  ])('nulls a hydrated %s lastMessageAt (#883)', (_label, lastMessageAt) => {
    const current = useAppStore.getState();

    const merged = mergePersistedAppState(
      {
        conversations: {
          'conv-1': {
            id: 'conv-1',
            type: 'direct',
            name: 'bob',
            memberCount: 2,
            active: true,
            lastMessageAt,
            unreadCount: 0,
            lastReadAt: null,
            createdAt: 900,
            updatedAt: 900,
          },
        },
      },
      current,
    );

    expect(merged.conversations['conv-1'].lastMessageAt).toBeNull();
    // Only that one field is touched — the rest of the row rides through.
    expect(merged.conversations['conv-1'].name).toBe('bob');
    expect(merged.conversations['conv-1'].createdAt).toBe(900);
    // Replace-mode guard: the sanitizer must not cost the actions.
    expect(typeof merged.upsertConversation).toBe('function');
  });

  it('hydrates a healthy lastMessageAt untouched (#883)', () => {
    const current = useAppStore.getState();
    const row = {
      id: 'conv-1',
      type: 'direct' as const,
      name: 'bob',
      memberCount: 2,
      active: true,
      lastMessageAt: 1700000000000,
      unreadCount: 2,
      lastReadAt: 1699000000000,
      createdAt: 900,
      updatedAt: 1700000000000,
    };

    const merged = mergePersistedAppState({ conversations: { 'conv-1': row } }, current);

    expect(merged.conversations['conv-1']).toBe(row);
  });

  // -------------------------------------------------------------------------
  // #923 §0b — a rehydrated contentRetentionDays is never trusted
  // -------------------------------------------------------------------------

  it('a rehydrated null contentRetentionDays is stripped (#923 §0b)', () => {
    const current = useAppStore.getState();
    // Exactly what every build before #923 persisted for a just-created or
    // just-joined orbit: a PLACEHOLDER null, which would read as "the server
    // says this orbit never expires content" — the one value that licenses a
    // media teardown.
    const merged = mergePersistedAppState(
      {
        conversations: {
          'orbit-1': {
            id: 'orbit-1',
            type: 'group',
            name: 'Family',
            memberCount: 3,
            active: true,
            lastMessageAt: 1700000000000,
            unreadCount: 0,
            lastReadAt: null,
            createdAt: 900,
            updatedAt: 900,
            contentRetentionDays: null,
          },
        },
      },
      current,
    );

    const row = merged.conversations['orbit-1'];
    // Absent, not present-and-undefined: a surviving key could be spread onto
    // a row that had the server's real value.
    expect(Object.prototype.hasOwnProperty.call(row, 'contentRetentionDays')).toBe(false);
    expect(row.contentRetentionDays).toBeUndefined();
    // Nothing else about the row changes.
    expect(row.name).toBe('Family');
    expect(row.lastMessageAt).toBe(1700000000000);
  });

  it('strips a rehydrated NUMERIC contentRetentionDays too — only this session may write it', () => {
    const current = useAppStore.getState();

    const merged = mergePersistedAppState(
      {
        conversations: {
          'orbit-1': {
            id: 'orbit-1',
            type: 'group',
            name: 'Family',
            memberCount: 3,
            active: true,
            lastMessageAt: null,
            unreadCount: 0,
            lastReadAt: null,
            createdAt: 900,
            updatedAt: 900,
            contentRetentionDays: 30,
          },
        },
      },
      current,
    );

    expect(
      Object.prototype.hasOwnProperty.call(merged.conversations['orbit-1'], 'contentRetentionDays'),
    ).toBe(false);
  });

  it('leaves a non-object conversations value on its pre-#883 path', () => {
    const current = useAppStore.getState();

    const merged = mergePersistedAppState({ conversations: 'garbage' }, current);

    // Unchanged behaviour: the container shape is still not validated here.
    expect(merged.conversations as unknown).toBe('garbage');
  });

  it('never resurrects a key partialize excludes (the allowlist governs reads too)', () => {
    const current = useAppStore.getState();

    const merged = mergePersistedAppState(
      { pushToken: 'evil-token', isAuthenticated: true },
      current,
    );

    expect(merged.pushToken).toBe(current.pushToken);
    expect(merged.isAuthenticated).toBe(current.isAuthenticated);
  });

  // -------------------------------------------------------------------------
  // #683 — master-push opt-out
  // -------------------------------------------------------------------------

  it('hydrates a persisted opt-out', async () => {
    getMockInstance().getString.mockReturnValue(
      JSON.stringify({ state: { pushOptOut: true }, version: 0 }),
    );

    await useAppStore.persist.rehydrate();

    expect(useAppStore.getState().pushOptOut).toBe(true);
  });

  it('makes the persisted opt-out visible to getState() as soon as rehydrate resolves', async () => {
    // Hydration-ordering pin: registerIfEnabled reads pushOptOut through
    // useAppStore.getState() on the auth effect, with bootstrap's
    // (synchronous, MMKV-backed) rehydrate() as its only ordering guarantee.
    // If hydration ever became visible later than this, an opted-out launch
    // would read the default `false` and re-register — issue #683 verbatim.
    getMockInstance().getString.mockReturnValue(
      JSON.stringify({ state: { pushOptOut: true, colorScheme: 'dark' }, version: 0 }),
    );

    await useAppStore.persist.rehydrate();
    const readByLaunchGate = useAppStore.getState().pushOptOut;

    expect(readByLaunchGate).toBe(true);
  });

  it('falls back to current when the persisted pushOptOut is not a boolean', () => {
    const current = { ...useAppStore.getState(), pushOptOut: true };

    // The `...saved` spread alone would hand a truthy string to the launch
    // gate; an explicit boolean-typed key with a `current` fallback is what
    // keeps a corrupt blob from silently flipping push either way.
    const fromString = mergePersistedAppState({ pushOptOut: 'false' }, current);
    expect(fromString.pushOptOut).toBe(true);

    const fromNull = mergePersistedAppState({ pushOptOut: null }, current);
    expect(fromNull.pushOptOut).toBe(true);

    const fromAbsent = mergePersistedAppState({}, current);
    expect(fromAbsent.pushOptOut).toBe(true);

    // ...and a well-formed value still hydrates through the guard.
    const fromBoolean = mergePersistedAppState({ pushOptOut: false }, current);
    expect(fromBoolean.pushOptOut).toBe(false);
  });

  it('never persists or resurrects the OS-derived push fields alongside the opt-out', async () => {
    getMockInstance().getString.mockReturnValue(
      JSON.stringify({
        state: { pushOptOut: true, pushPermissionGranted: true, pushToken: 'evil-token' },
        version: 0,
      }),
    );

    await useAppStore.persist.rehydrate();

    expect(useAppStore.getState().pushOptOut).toBe(true);
    expect(useAppStore.getState().pushToken).toBeNull();
    expect(useAppStore.getState().pushPermissionGranted).toBe(false);
  });
});
