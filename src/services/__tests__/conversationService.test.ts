jest.mock('../../database/repositories/replyRepository', () => ({
  deleteRepliesForConversation: jest.fn(),
}));

jest.mock('../../database/repositories/threadRepository', () => ({
  getConversationIdsWithThreads: jest.fn(() => []),
  deleteThreadsForConversation: jest.fn(),
}));

// #923 PR B2: the dissolved-orbit reconcile clears each purged conversation's
// quarantine rows after the COMMIT.
jest.mock('../../database/repositories/threadQuarantineRepository', () => ({
  clearQuarantine: jest.fn(),
}));

const mockGetDatabase = jest.fn();
jest.mock('../../database/connection', () => ({
  isDatabaseInitialized: jest.fn(() => false),
  getDatabase: (...args: unknown[]) => mockGetDatabase(...args),
}));

jest.mock('../api/groups', () => ({
  listGroups: jest.fn(),
  listDms: jest.fn(),
  createDm: jest.fn(),
  createGroup: jest.fn(),
  joinGroup: jest.fn(),
  getGroupMembers: jest.fn(),
  getPendingWraps: jest.fn(),
  submitWrappedKey: jest.fn(),
  selfWrapGroupKey: jest.fn(),
  markGroupRead: jest.fn(),
  generateInviteCode: jest.fn().mockResolvedValue(undefined),
}));

const mockPersistGroupKey = jest.fn();
const mockProcessReceivedGroupKey = jest.fn().mockResolvedValue(undefined);
const mockGetOrFetchGroupKey = jest.fn().mockResolvedValue(new Uint8Array(32));
const mockDecryptGroupName = jest.fn((name: string, _key: Uint8Array) => name);
const mockGenerateGroupKey = jest.fn(() => ({
  key: new Uint8Array(32),
  keyBase64: 'generated-key-base64',
}));
const mockEncryptGroupName = jest.fn((_name: string, _key: Uint8Array) => 'encrypted-name');
const mockWrapGroupKey = jest.fn((_key: Uint8Array, _pub: ArrayBuffer, _gid: string) => 'ecies-wrapped-base64');
// Defaults support selfWrapIfNeeded, which joinOrbit's v2 path triggers fire-and-forget:
// a persisted key must be present for _doSelfWrap to proceed past its early return.
const mockLoadPersistedGroupKey = jest.fn((_groupId: string) => new Uint8Array(32).fill(9));
const mockSetCachedGroupKey = jest.fn();
const mockEvictPendingCache = jest.fn();
jest.mock('../crypto/contentCrypto', () => ({
  PendingWrapError: class PendingWrapError extends Error {
    constructor() {
      super('Group key not yet available (pending wrap)');
      this.name = 'PendingWrapError';
    }
  },
  persistGroupKey: (...args: unknown[]) => mockPersistGroupKey(...args),
  processReceivedGroupKey: (...args: unknown[]) => mockProcessReceivedGroupKey(...args),
  getOrFetchGroupKey: (groupId: string) => mockGetOrFetchGroupKey(groupId),
  decryptGroupName: (name: string, key: Uint8Array) => mockDecryptGroupName(name, key),
  encryptGroupName: (name: string, key: Uint8Array) => mockEncryptGroupName(name, key),
  generateGroupKey: () => mockGenerateGroupKey(),
  wrapGroupKey: (key: Uint8Array, pub: ArrayBuffer, gid: string) => mockWrapGroupKey(key, pub, gid),
  loadPersistedGroupKey: (groupId: string) => mockLoadPersistedGroupKey(groupId),
  setCachedGroupKey: (...args: unknown[]) => mockSetCachedGroupKey(...args),
  evictPendingCache: (...args: unknown[]) => mockEvictPendingCache(...args),
}));

// #937: the pending-wrap clock is module state behind MMKV, and the only thing
// this suite asserts about it is WHICH group ids the prune is handed.
const mockPrunePendingWraps = jest.fn();
jest.mock('../crypto/pendingWrapClock', () => ({
  prunePendingWraps: (...args: unknown[]) => mockPrunePendingWraps(...args),
}));

jest.mock('../../utils/uuid', () => ({
  generateUUID: jest.fn(() => 'mock-uuid-1234'),
}));

const mockResolveRemoteIdentityKey = jest.fn().mockResolvedValue(new ArrayBuffer(33));
const mockRefreshAndCompareIdentityKey = jest.fn().mockResolvedValue({
  publicKey: new ArrayBuffer(33),
  identityChanged: false,
});
const mockCompareAndPersistIdentityKey = jest.fn((_userId: string, _keyBytes: Uint8Array) => ({
  publicKey: new ArrayBuffer(33),
  identityChanged: false,
}));
const mockNormalizeIdentityKey = jest.fn((bytes: Uint8Array) => bytes);
jest.mock('../crypto/identityKeyAccess', () => ({
  getIdentityKeyPair: jest.fn(() => ({
    privateKey: new ArrayBuffer(32),
    publicKey: new ArrayBuffer(33),
  })),
  resolveRemoteIdentityKey: (...args: unknown[]) => mockResolveRemoteIdentityKey(...args),
  refreshAndCompareIdentityKey: (...args: unknown[]) => mockRefreshAndCompareIdentityKey(...args),
  compareAndPersistIdentityKey: (a: string, b: Uint8Array) => mockCompareAndPersistIdentityKey(a, b),
  normalizeIdentityKey: (a: Uint8Array) => mockNormalizeIdentityKey(a),
}));

jest.mock('../crypto/inviteCrypto', () => ({
  generateInviteCode: jest.fn(() => 'TESTCODE1234567890AB'),
  encryptGroupKeyForInvite: jest.fn(() => 'encrypted-key-base64'),
  stripInviteCode: jest.fn((s: string) => s.replace(/-/g, '').toUpperCase()),
  decryptGroupKeyFromInvite: jest.fn(),
}));

// NOTE: arrayBufferToBase64/toArrayBuffer are real (pure byte<->base64 helpers,
// not a crypto boundary) so joinOrbit's v2 base64 encoding can be asserted against
// real output. base64ToArrayBuffer is mocked — fulfillPendingWraps now uses it for
// server-carried identity keys, so the default returns a 33-byte buffer (valid key length).
const mockBase64ToArrayBuffer = jest.fn((_b64: string) => {
  const buf = new Uint8Array(33);
  buf[0] = 0x05;
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
});
jest.mock('../crypto/utils', () => {
  const actual = jest.requireActual('../crypto/utils');
  return {
    ...actual,
    base64ToArrayBuffer: (a: string) => mockBase64ToArrayBuffer(a),
  };
});

const mockSetConversations = jest.fn();
const mockSetActiveConversation = jest.fn();
const mockUpsertConversation = jest.fn();
const mockMergeContacts = jest.fn();
const mockSetContactVerifiedStatus = jest.fn();

jest.mock('../../stores/useAppStore', () => ({
  useAppStore: {
    getState: jest.fn(() => ({
      userId: 'test-self-user',
      activeConversationId: null,
      conversations: {},
      contacts: {},
      // #908: startDm reads this unconditionally as its first statement.
      blockedUserIds: [],
      setConversations: mockSetConversations,
      setGroupConversations: mockSetConversations,
      setActiveConversation: mockSetActiveConversation,
      upsertConversation: mockUpsertConversation,
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
      setContactVerifiedStatus: mockSetContactVerifiedStatus,
    })),
  },
}));

import { createOrbit, loadConversations, loadDmConversations, startDm, joinOrbit, fetchCreatorOrbitsDecrypted, hydrateContactsFromOrbits, ensureDmConversation, fulfillPendingWraps, wrapKeyForMember, getPendingWrapsForGroup, clearConversationServiceState, refreshContactAvatar, markConversationReadEverywhere, createInviteCode, mergeDmRecency, isMarkReadPending, _getPendingNameRegistry } from '../conversationService';
import type { Conversation } from '../../types/store';
import { listGroups, listDms, createDm, createGroup, joinGroup, getGroupMembers, getPendingWraps, submitWrappedKey, markGroupRead, generateInviteCode as generateInviteCodeApi, selfWrapGroupKey } from '../api/groups';
import * as inviteCrypto from '../crypto/inviteCrypto';
import { useAppStore } from '../../stores/useAppStore';
import { deleteRepliesForConversation } from '../../database/repositories/replyRepository';
import { getConversationIdsWithThreads, deleteThreadsForConversation } from '../../database/repositories/threadRepository';
import { clearQuarantine } from '../../database/repositories/threadQuarantineRepository';
import { isDatabaseInitialized } from '../../database/connection';

const mockDeleteReplies = deleteRepliesForConversation as jest.Mock;
const mockDeleteThreads = deleteThreadsForConversation as jest.Mock;
const mockClearQuarantine = clearQuarantine as jest.Mock;
const mockGetLocalConvIds = getConversationIdsWithThreads as jest.Mock;
const mockSelfWrapGroupKey = selfWrapGroupKey as jest.Mock;
const mockDecryptGroupKeyFromInvite = inviteCrypto.decryptGroupKeyFromInvite as jest.Mock;
const mockEncryptGroupKeyForInvite = inviteCrypto.encryptGroupKeyForInvite as jest.Mock;
const mockGenerateInviteCodeApi = generateInviteCodeApi as jest.Mock;

/** Flush pending microtasks/timers so fire-and-forget promises (e.g. selfWrapIfNeeded) settle. */
const flushPromises = () => new Promise<void>((resolve) => setImmediate(resolve));
const mockIsDatabaseInitialized = isDatabaseInitialized as jest.Mock;

const mockListGroups = listGroups as jest.Mock;
const mockListDms = listDms as jest.Mock;
const mockCreateDm = createDm as jest.Mock;
const mockCreateGroup = createGroup as jest.Mock;
const mockJoinGroup = joinGroup as jest.Mock;
const mockGetGroupMembers = getGroupMembers as jest.Mock;
const mockGetPendingWraps = getPendingWraps as jest.Mock;
const mockSubmitWrappedKey = submitWrappedKey as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  // Reset mockReturnValue-based mocks (survive clearAllMocks)
  mockCompareAndPersistIdentityKey.mockReturnValue({
    publicKey: new ArrayBuffer(33),
    identityChanged: false,
  });
  mockNormalizeIdentityKey.mockImplementation((bytes: Uint8Array) => bytes);
  mockRefreshAndCompareIdentityKey.mockResolvedValue({
    publicKey: new ArrayBuffer(33),
    identityChanged: false,
  });
  mockBase64ToArrayBuffer.mockImplementation(() => {
    const buf = new Uint8Array(33);
    buf[0] = 0x05;
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  });
  (useAppStore.getState as jest.Mock).mockReturnValue({
    userId: 'test-self-user',
    activeConversationId: null,
    conversations: {},
    contacts: {},
    // #908: startDm reads this unconditionally as its first statement.
    blockedUserIds: [],
    setConversations: mockSetConversations,
    setGroupConversations: mockSetConversations,
    setActiveConversation: mockSetActiveConversation,
    upsertConversation: mockUpsertConversation,
    mergeContacts: mockMergeContacts,
    removeContact: jest.fn(),
    setContactVerifiedStatus: mockSetContactVerifiedStatus,
  });
});

const GROUP_RESPONSE = {
  groupId: 'g1',
  encryptedName: 'Family Orbit',
  wrappedGroupKey: 'placeholder-key',
  wrappedBy: 'sender-user-1',
  memberCount: 3,
  maxMembers: 10,
  isCreator: false,
  joinedAt: '2026-01-01T00:00:00.000Z',
};

/**
 * Built by hand rather than imported: `crypto/contentCrypto` is a factory mock
 * in this suite, so the real class is undefined and the service has to match
 * on `name`.
 */
function pendingWrapError(): Error {
  const e = new Error('Group key not yet available (pending wrap)');
  e.name = 'PendingWrapError';
  return e;
}

/**
 * Teardown for describes that strand a pending-name entry: the registry is
 * module state, and the rejections are set with mockRejectedValue(Once), which
 * outlives clearAllMocks — restore the suite-wide default.
 */
function resetPendingNameState(): void {
  clearConversationServiceState();
  mockGetOrFetchGroupKey.mockReset();
  mockGetOrFetchGroupKey.mockResolvedValue(new Uint8Array(32));
}

describe('loadConversations', () => {
  it('fetches groups and populates store', async () => {
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    await loadConversations();

    expect(mockSetConversations).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'g1',
        name: 'Family Orbit',
        memberCount: 3,
        active: true,
      }),
    ]);
  });

  it('auto-selects first group when no active conversation', async () => {
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    await loadConversations();

    expect(mockSetActiveConversation).toHaveBeenCalledWith('g1');
  });

  it('does not clobber existing activeConversationId', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      activeConversationId: 'existing-id',
      conversations: {},
      contacts: {},
      setConversations: mockSetConversations,
      setGroupConversations: mockSetConversations,
      setActiveConversation: mockSetActiveConversation,
      upsertConversation: mockUpsertConversation,
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
    });
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    await loadConversations();

    expect(mockSetActiveConversation).not.toHaveBeenCalled();
  });

  it('handles empty group list', async () => {
    mockListGroups.mockResolvedValue([]);

    await loadConversations();

    expect(mockSetConversations).toHaveBeenCalledWith([]);
    expect(mockSetActiveConversation).not.toHaveBeenCalled();
  });

  it('maps createdAt from ISO string to epoch ms', async () => {
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    await loadConversations();

    const conversation = mockSetConversations.mock.calls[0][0][0];
    expect(conversation.createdAt).toBe(new Date('2026-01-01T00:00:00.000Z').getTime());
  });

  it('defaults lastMessageAt, unreadCount', async () => {
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    await loadConversations();

    const conversation = mockSetConversations.mock.calls[0][0][0];
    expect(conversation.lastMessageAt).toBeNull();
    expect(conversation.unreadCount).toBe(0);
  });

  // #926: #928 warns, before an import runs, that a back-dated post may be
  // swept on arrival — it needs the orbit's retention window, which the group
  // list has carried all along and this mapper used to drop.
  it('maps content_retention_days onto the conversation', async () => {
    mockListGroups.mockResolvedValue([{ ...GROUP_RESPONSE, contentRetentionDays: 30 }]);

    await loadConversations();

    const conversation = mockSetConversations.mock.calls[0][0][0];
    expect(conversation.contentRetentionDays).toBe(30);
  });

  // #923 §0b: the group list is the ONLY writer of this field, and it passes
  // the server value through unchanged. `null` from the server means "never
  // expires" (the one value that licenses a media teardown); an ABSENT field
  // must stay `undefined` ("not loaded", which keeps media) rather than being
  // collapsed into `null` the way the pre-#923 `?? null` did.
  it('the group list passes a server null through', async () => {
    mockListGroups.mockResolvedValue([{ ...GROUP_RESPONSE, contentRetentionDays: null }]);

    await loadConversations();

    const conversation = mockSetConversations.mock.calls[0][0][0];
    expect(conversation.contentRetentionDays).toBeNull();
  });

  it('leaves an absent content_retention_days undefined, never null (#923 §0b)', async () => {
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    await loadConversations();

    const conversation = mockSetConversations.mock.calls[0][0][0];
    expect(conversation.contentRetentionDays).toBeUndefined();
  });

  it('processes group keys from response via processReceivedGroupKey', async () => {
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    await loadConversations();

    expect(mockProcessReceivedGroupKey).toHaveBeenCalledWith('g1', 'placeholder-key', 'sender-user-1');
  });

  it('skips groups with null wrappedGroupKey', async () => {
    mockListGroups.mockResolvedValue([{ ...GROUP_RESPONSE, wrappedGroupKey: null }]);

    await loadConversations();

    expect(mockProcessReceivedGroupKey).not.toHaveBeenCalled();
  });

  it('continues loading when one group key fails', async () => {
    mockProcessReceivedGroupKey
      .mockRejectedValueOnce(new Error('corrupt key'))
      .mockResolvedValueOnce(undefined);
    mockListGroups.mockResolvedValue([
      GROUP_RESPONSE,
      { ...GROUP_RESPONSE, groupId: 'g2', wrappedBy: 'sender-2' },
    ]);

    await loadConversations();

    expect(mockProcessReceivedGroupKey).toHaveBeenCalledTimes(2);
    expect(mockSetConversations).toHaveBeenCalled();
  });

  it('propagates API errors', async () => {
    mockListGroups.mockRejectedValue(new Error('network'));

    await expect(loadConversations()).rejects.toThrow('network');
  });
});

// ---------------------------------------------------------------------------
// loadConversations — pending-wrap clock (#937)
// ---------------------------------------------------------------------------

describe('loadConversations — pending-wrap prune', () => {
  /**
   * The prune is handed SERVER truth, not the locally-known conversation ids:
   * a pending group has no local threads (its key never arrived), so the
   * thread-based dissolution sweep below structurally cannot see it.
   */
  it('prunes with the server group ids', async () => {
    mockIsDatabaseInitialized.mockReturnValue(false);
    mockGetLocalConvIds.mockReturnValue(['g1', 'dissolved-group']);
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    await loadConversations();

    expect(mockPrunePendingWraps).toHaveBeenCalledWith(['g1']);
  });

  it('prunes to nothing when the server returns no groups and no DMs are known', async () => {
    mockListGroups.mockResolvedValue([]);

    await loadConversations();

    expect(mockPrunePendingWraps).toHaveBeenCalledWith([]);
  });

  /**
   * DM ids share the clock's keyspace but `listGroups` excludes
   * `group_type='dm'`, and `postAuthBootstrap` runs this before
   * `loadDmConversations` on every launch — so pruning to the group list alone
   * would erase a DM's mark before it could ever age past the bound.
   */
  it('keeps local DM ids while still pruning a dissolved group', async () => {
    const base = (useAppStore.getState as jest.Mock)();
    (useAppStore.getState as jest.Mock).mockReturnValue({
      ...base,
      conversations: {
        g1: { id: 'g1', type: 'group' },
        'dissolved-group': { id: 'dissolved-group', type: 'group' },
        'dm-1': { id: 'dm-1', type: 'direct' },
      },
    });
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    await loadConversations();

    const keep = mockPrunePendingWraps.mock.calls[0][0] as string[];
    expect(keep).toContain('g1');
    expect(keep).toContain('dm-1');
    expect(keep).not.toContain('dissolved-group');
  });
});

// ---------------------------------------------------------------------------
// decryptGroupNameSafe — pending vs undecryptable (#937)
// ---------------------------------------------------------------------------

describe('loadConversations — pending group names', () => {
  /** Same hand-built shape as {@link pendingWrapError}, for the other verdict. */
  function unwrapFailure(selfHeal: string): Error {
    const e = new Error(`Group key unwrap failed: no_envelope / ${selfHeal}`);
    e.name = 'GroupKeyUnwrapError';
    Object.assign(e, { code: 'no_envelope', selfHeal });
    return e;
  }

  beforeEach(() => {
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);
  });

  afterEach(resetPendingNameState);

  it.each([
    ['a pending wrap', pendingWrapError()],
    // Past the 24h bound the key can still arrive, so the name stays
    // RECOVERABLE — '(unable to decrypt)' would be frozen into the list.
    ['a stale pending wrap', unwrapFailure('stale_pending')],
  ])('leaves the name null and registers it as pending for %s', async (_label, error) => {
    mockGetOrFetchGroupKey.mockRejectedValue(error);

    await loadConversations();

    expect(mockSetConversations.mock.calls[0][0][0].name).toBeNull();
    expect(_getPendingNameRegistry().get('g1')).toBe('Family Orbit');
  });

  it('falls back to (unable to decrypt) for a verdict that is not pending', async () => {
    mockGetOrFetchGroupKey.mockRejectedValue(unwrapFailure('refused'));

    await loadConversations();

    expect(mockSetConversations.mock.calls[0][0][0].name).toBe('(unable to decrypt)');
    expect(_getPendingNameRegistry().has('g1')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// loadConversations — dissolution cleanup
// ---------------------------------------------------------------------------

describe('loadConversations — dissolution cleanup', () => {
  const STORE_WITH_DM = {
    g1: { id: 'g1', type: 'group' },
    'dm-1': { id: 'dm-1', type: 'direct' },
  };

  /** Seed the store, keeping the actions from the suite-wide default state. */
  function seedConversations(conversations: Record<string, unknown>): void {
    const base = (useAppStore.getState as jest.Mock)();
    (useAppStore.getState as jest.Mock).mockReturnValue({ ...base, conversations });
  }

  afterEach(resetPendingNameState);

  it('dissolved group triggers transactional delete of replies and threads', async () => {
    // A DM row has to be present: the purge fail-safes out when the store
    // knows of no DM at all.
    seedConversations(STORE_WITH_DM);
    mockIsDatabaseInitialized.mockReturnValue(true);
    mockGetLocalConvIds.mockReturnValue(['g1', 'dissolved-group']);
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]); // server only returns g1

    const mockExecuteSync = jest.fn();
    mockGetDatabase.mockReturnValue({ executeSync: mockExecuteSync });

    await loadConversations();

    expect(mockDeleteReplies).toHaveBeenCalledWith('dissolved-group');
    expect(mockDeleteThreads).toHaveBeenCalledWith('dissolved-group');
    expect(mockExecuteSync).toHaveBeenCalledWith('BEGIN IMMEDIATE');
    expect(mockExecuteSync).toHaveBeenCalledWith('COMMIT');
  });

  it('no dissolved groups — delete functions not called', async () => {
    seedConversations(STORE_WITH_DM);
    mockIsDatabaseInitialized.mockReturnValue(true);
    mockGetLocalConvIds.mockReturnValue(['g1']); // matches the single server group
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    const mockExecuteSync = jest.fn();
    mockGetDatabase.mockReturnValue({ executeSync: mockExecuteSync });

    await loadConversations();

    expect(mockDeleteReplies).not.toHaveBeenCalled();
    expect(mockDeleteThreads).not.toHaveBeenCalled();
  });

  it('isDatabaseInitialized false — cleanup skipped entirely', async () => {
    mockIsDatabaseInitialized.mockReturnValue(false);
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    await loadConversations();

    expect(mockGetLocalConvIds).not.toHaveBeenCalled();
    expect(mockDeleteReplies).not.toHaveBeenCalled();
    expect(mockDeleteThreads).not.toHaveBeenCalled();
  });

  /**
   * #939: `getConversationIdsWithThreads` returns DM ids too, while
   * `listGroups` excludes `group_type='dm'` — so comparing local ids against
   * the server group list alone purged every DM's cache on every call.
   */
  it('keeps DM threads while purging a dissolved group', async () => {
    seedConversations(STORE_WITH_DM);
    mockIsDatabaseInitialized.mockReturnValue(true);
    mockGetLocalConvIds.mockReturnValue(['g1', 'dm-1', 'dissolved-group']);
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]); // server only returns g1

    const mockExecuteSync = jest.fn();
    mockGetDatabase.mockReturnValue({ executeSync: mockExecuteSync });

    await loadConversations();

    expect(mockDeleteReplies).not.toHaveBeenCalledWith('dm-1');
    expect(mockDeleteThreads).not.toHaveBeenCalledWith('dm-1');
    expect(mockDeleteReplies).toHaveBeenCalledWith('dissolved-group');
    expect(mockDeleteThreads).toHaveBeenCalledWith('dissolved-group');
    expect(mockExecuteSync).toHaveBeenCalledWith('BEGIN IMMEDIATE');
    expect(mockExecuteSync).toHaveBeenCalledWith('COMMIT');
  });

  /**
   * Exact keep-set, not a containment check: a helper that unioned ALL store
   * ids instead of the server's would also keep 'dissolved-group' and pass a
   * toContain assertion.
   */
  it('keeps exactly the server groups plus live DMs, and purges replies before threads', async () => {
    seedConversations({
      ...STORE_WITH_DM,
      'dissolved-group': { id: 'dissolved-group', type: 'group' },
    });
    mockIsDatabaseInitialized.mockReturnValue(true);
    mockGetLocalConvIds.mockReturnValue(['g1', 'dm-1', 'dissolved-group', 'orphan']);
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);
    mockGetDatabase.mockReturnValue({ executeSync: jest.fn() });

    await loadConversations();

    const keep = mockPrunePendingWraps.mock.calls[0][0] as string[];
    expect(new Set(keep)).toEqual(new Set(['g1', 'dm-1']));
    expect(keep).toHaveLength(2);

    expect(mockDeleteReplies.mock.calls.map(c => c[0])).toEqual(['dissolved-group', 'orphan']);
    expect(mockDeleteThreads.mock.calls.map(c => c[0])).toEqual(['dissolved-group', 'orphan']);

    // Replies must be deleted BEFORE threads for each id: migration 004
    // dropped the cascade and deleteRepliesForConversation selects its rows
    // through `orbital_threads`, so the reverse order leaks every reply.
    for (let i = 0; i < 2; i++) {
      expect(mockDeleteReplies.mock.invocationCallOrder[i]).toBeLessThan(
        mockDeleteThreads.mock.invocationCallOrder[i],
      );
    }
  });

  /**
   * The session guard after `retryAllPendingNameDecrypts`: that await fetches a
   * key per stranded name, so it can outlive the session. Forcing a pending
   * name is what makes the retry — and therefore the window — exist at all.
   */
  it('bails before the purge when the session changes during the name retry', async () => {
    // The DM row matters: without it the fail-safe would skip the purge anyway
    // and this test would pass for the wrong reason.
    seedConversations(STORE_WITH_DM);
    const seeded = (useAppStore.getState as jest.Mock)();
    mockIsDatabaseInitialized.mockReturnValue(true);
    mockGetLocalConvIds.mockReturnValue(['g1', 'dm-1', 'dissolved-group']);
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);
    mockGetDatabase.mockReturnValue({ executeSync: jest.fn() });

    // 1st call: mapGroupResponse's name decrypt — rejecting registers g1 as a
    // pending name. 2nd call: the retry, which is where the user changes.
    mockGetOrFetchGroupKey
      .mockRejectedValueOnce(pendingWrapError())
      .mockImplementationOnce(async () => {
        (useAppStore.getState as jest.Mock).mockReturnValue({ ...seeded, userId: 'other-user' });
        return new Uint8Array(32);
      });

    await loadConversations();

    expect(mockGetOrFetchGroupKey).toHaveBeenCalledTimes(2);
    expect(mockGetLocalConvIds).not.toHaveBeenCalled();
    expect(mockDeleteReplies).not.toHaveBeenCalled();
    expect(mockDeleteThreads).not.toHaveBeenCalled();
    expect(mockSetActiveConversation).not.toHaveBeenCalled();
  });

  /**
   * A DM that lands mid-flight (WS `new_message` → `ensureDmConversation`, or
   * a concurrent `startDm`) must survive too. This is what a pre-await
   * snapshot of the store would get wrong.
   */
  it('keeps a DM that the store gains during the await', async () => {
    seedConversations(STORE_WITH_DM);
    const withDm1 = (useAppStore.getState as jest.Mock)();
    mockIsDatabaseInitialized.mockReturnValue(true);
    mockGetLocalConvIds.mockReturnValue(['g1', 'dm-1', 'dm-2', 'dissolved-group']);
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);
    mockGetDatabase.mockReturnValue({ executeSync: jest.fn() });

    mockGetOrFetchGroupKey
      .mockRejectedValueOnce(pendingWrapError())
      .mockImplementationOnce(async () => {
        (useAppStore.getState as jest.Mock).mockReturnValue({
          ...withDm1,
          conversations: { ...STORE_WITH_DM, 'dm-2': { id: 'dm-2', type: 'direct' } },
        });
        return new Uint8Array(32);
      });

    await loadConversations();

    expect(mockDeleteThreads.mock.calls.map(c => c[0])).toEqual(['dissolved-group']);
    // The prune runs before the retry, so dm-2 is not in ITS keep-set — only
    // the purge below the await sees the new row.
    expect(mockPrunePendingWraps.mock.calls[0][0]).not.toContain('dm-2');
  });

  /**
   * The `setActiveConversation` tail re-reads the store. A WS delivery or a
   * screen can select a conversation while the awaits are in flight, and the
   * pre-await snapshot still says `null` — selecting the first server group
   * from that snapshot would yank the user off whatever they just opened.
   */
  it('does not select a conversation when one was chosen during the await', async () => {
    seedConversations(STORE_WITH_DM);
    const seeded = (useAppStore.getState as jest.Mock)();
    expect(seeded.activeConversationId).toBeNull();
    // Keep the purge out of this test: the tail is what's under assertion.
    mockIsDatabaseInitialized.mockReturnValue(false);
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    mockGetOrFetchGroupKey
      .mockRejectedValueOnce(pendingWrapError())
      .mockImplementationOnce(async () => {
        (useAppStore.getState as jest.Mock).mockReturnValue({
          ...seeded,
          activeConversationId: 'picked-by-ws',
        });
        return new Uint8Array(32);
      });

    await loadConversations();

    expect(mockGetOrFetchGroupKey).toHaveBeenCalledTimes(2);
    expect(mockSetActiveConversation).not.toHaveBeenCalled();
  });

  /**
   * FAIL-SAFE: with no DM row in the store the keep-set collapses to the
   * server group list, which is the #939 behaviour — a lost or corrupt MMKV
   * blob would silently revert to deleting every DM's cache. A stale cache is
   * recoverable, a deleted one is not, so the whole pass is skipped.
   */
  it('skips the purge entirely when the store holds no DM rows', async () => {
    seedConversations({ g1: { id: 'g1', type: 'group' } });
    mockIsDatabaseInitialized.mockReturnValue(true);
    mockGetLocalConvIds.mockReturnValue(['g1', 'dm-1']);
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    const mockExecuteSync = jest.fn();
    mockGetDatabase.mockReturnValue({ executeSync: mockExecuteSync });

    await loadConversations();

    expect(mockDeleteReplies).not.toHaveBeenCalled();
    expect(mockDeleteThreads).not.toHaveBeenCalled();
    expect(mockExecuteSync).not.toHaveBeenCalled();
  });

  /**
   * #923 PR B2: the quarantine table must not outlive the orbit it books
   * hides for. Its own statement, AFTER the COMMIT, so a failure there cannot
   * roll the content purge back — and never for a conversation that survives,
   * which would un-hide rows the pruning pass proved 404.
   */
  it("the dissolved-orbit reconcile clears that conversation's rows", async () => {
    seedConversations({
      ...STORE_WITH_DM,
      'dissolved-group': { id: 'dissolved-group', type: 'group' },
    });
    mockIsDatabaseInitialized.mockReturnValue(true);
    mockGetLocalConvIds.mockReturnValue(['g1', 'dm-1', 'dissolved-group', 'orphan']);
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]); // server only returns g1

    const mockExecuteSync = jest.fn();
    mockGetDatabase.mockReturnValue({ executeSync: mockExecuteSync });

    await loadConversations();

    // One call per dissolved id, and nothing for the survivors.
    expect(mockClearQuarantine.mock.calls.map((c) => c[0])).toEqual([
      'dissolved-group',
      'orphan',
    ]);
    expect(mockClearQuarantine).not.toHaveBeenCalledWith('g1');
    expect(mockClearQuarantine).not.toHaveBeenCalledWith('dm-1');

    // AFTER the commit: outside the transaction the content purge rode in.
    const commitIndex = mockExecuteSync.mock.calls.findIndex((c) => c[0] === 'COMMIT');
    expect(commitIndex).toBeGreaterThanOrEqual(0);
    expect(mockClearQuarantine.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockExecuteSync.mock.invocationCallOrder[commitIndex],
    );

    // And nothing at all down the fail-safe branch: with no DM row in the
    // store the whole pass is skipped, so there is no dissolved set to clear.
    mockClearQuarantine.mockClear();
    seedConversations({ g1: { id: 'g1', type: 'group' } });
    mockGetLocalConvIds.mockReturnValue(['g1', 'dm-1']);

    await loadConversations();

    expect(mockClearQuarantine).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// loadDmConversations
// ---------------------------------------------------------------------------

const DM_RESPONSE = {
  groupId: 'dm-1',
  recipient: { id: 'user-2', username: 'bob', avatarUrl: null },
  wrappedGroupKey: 'dm-key-base64',
  wrappedBy: 'dm-sender-1',
  lastMessageAt: '2026-03-15T12:00:00.000Z',
  createdAt: '2026-03-01T00:00:00.000Z',
};

describe('loadDmConversations', () => {
  it('fetches DMs and upserts each into the store', async () => {
    mockListDms.mockResolvedValue([DM_RESPONSE]);

    await loadDmConversations();

    expect(mockUpsertConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'dm-1',
        type: 'direct',
        name: 'bob',
        memberCount: 2,
      }),
    );
  });

  it('maps lastMessageAt from ISO string to epoch ms', async () => {
    mockListDms.mockResolvedValue([DM_RESPONSE]);

    await loadDmConversations();

    const conversation = mockUpsertConversation.mock.calls[0][0];
    expect(conversation.lastMessageAt).toBe(new Date('2026-03-15T12:00:00.000Z').getTime());
  });

  it('handles null lastMessageAt', async () => {
    mockListDms.mockResolvedValue([{ ...DM_RESPONSE, lastMessageAt: null }]);

    await loadDmConversations();

    const conversation = mockUpsertConversation.mock.calls[0][0];
    expect(conversation.lastMessageAt).toBeNull();
  });

  it('processes DM group keys via processReceivedGroupKey', async () => {
    mockListDms.mockResolvedValue([DM_RESPONSE]);

    await loadDmConversations();

    expect(mockProcessReceivedGroupKey).toHaveBeenCalledWith('dm-1', 'dm-key-base64', 'dm-sender-1');
  });

  it('skips DMs with null wrappedGroupKey', async () => {
    mockListDms.mockResolvedValue([{ ...DM_RESPONSE, wrappedGroupKey: null }]);

    await loadDmConversations();

    expect(mockProcessReceivedGroupKey).not.toHaveBeenCalled();
  });

  it('handles empty DM list', async () => {
    mockListDms.mockResolvedValue([]);

    await loadDmConversations();

    expect(mockUpsertConversation).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// startDm
// ---------------------------------------------------------------------------

describe('startDm', () => {
  it('creates a DM and returns conversationId and recipientName', async () => {
    mockCreateDm.mockResolvedValue({
      groupId: 'dm-new',
      isNew: true,
      wrappedGroupKey: 'ecies-wrapped-base64',
      recipient: { id: 'user-3', username: 'carol' },
    });

    const result = await startDm('user-3');

    expect(mockCreateDm).toHaveBeenCalledWith({
      groupId: 'mock-uuid-1234',
      recipientId: 'user-3',
      wrappedGroupKey: 'ecies-wrapped-base64',
      recipientWrappedGroupKey: 'ecies-wrapped-base64',
    });
    expect(result).toEqual({
      conversationId: 'dm-new',
      recipientName: 'carol',
    });
  });

  it('persists the group key and upserts the conversation', async () => {
    mockCreateDm.mockResolvedValue({
      groupId: 'dm-new',
      isNew: true,
      wrappedGroupKey: 'ecies-wrapped-base64',
      recipient: { id: 'user-3', username: 'carol' },
    });

    await startDm('user-3');

    expect(mockPersistGroupKey).toHaveBeenCalledWith('dm-new', 'generated-key-base64');
    expect(mockUpsertConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'dm-new',
        type: 'direct',
        name: 'carol',
        memberCount: 2,
      }),
    );
  });

  it('accepts server key when DM already exists (isNew=false)', async () => {
    mockCreateDm.mockResolvedValue({
      groupId: 'dm-existing',
      isNew: false,
      wrappedGroupKey: 'server-existing-key',
      wrappedBy: 'other-user',
      recipient: { id: 'user-3', username: 'carol' },
    });

    await expect(startDm('user-3')).resolves.not.toThrow();
    expect(mockProcessReceivedGroupKey).toHaveBeenCalledWith('dm-existing', 'server-existing-key', 'other-user');
  });

  it('for isNew DMs trusts local key, ignoring server-returned key', async () => {
    mockCreateDm.mockResolvedValue({
      groupId: 'dm-new',
      isNew: true,
      wrappedGroupKey: 'different-server-key',
      recipient: { id: 'user-3', username: 'carol' },
    });

    await expect(startDm('user-3')).resolves.not.toThrow();
    expect(mockPersistGroupKey).toHaveBeenCalledWith('dm-new', 'generated-key-base64');
  });

  it('wraps recipient key using refreshAndCompareIdentityKey (always-fetch), not cache-first resolve', async () => {
    const freshKey = new ArrayBuffer(33);
    new Uint8Array(freshKey).fill(0xee);
    mockRefreshAndCompareIdentityKey.mockResolvedValueOnce({
      publicKey: freshKey,
      identityChanged: true,
    });
    mockCreateDm.mockResolvedValue({
      groupId: 'dm-fresh',
      isNew: true,
      wrappedGroupKey: 'ecies-wrapped-base64',
      recipient: { id: 'user-3', username: 'carol' },
    });

    await startDm('user-3');

    expect(mockRefreshAndCompareIdentityKey).toHaveBeenCalledWith('user-3', 'test-self-user');
    expect(mockWrapGroupKey).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      freshKey,
      'mock-uuid-1234',
    );
    expect(mockSetContactVerifiedStatus).toHaveBeenCalledWith('user-3', 2);
  });

  it('does NOT flag contact Unverified when recipient key is unchanged', async () => {
    mockRefreshAndCompareIdentityKey.mockResolvedValueOnce({
      publicKey: new ArrayBuffer(33),
      identityChanged: false,
    });
    mockCreateDm.mockResolvedValue({
      groupId: 'dm-same',
      isNew: true,
      wrappedGroupKey: 'ecies-wrapped-base64',
      recipient: { id: 'user-3', username: 'carol' },
    });

    await startDm('user-3');

    expect(mockSetContactVerifiedStatus).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// joinOrbit
// ---------------------------------------------------------------------------

/**
 * #923 §0b — the retention contract at the two sites that write a conversation
 * row with no server retention value in hand.
 *
 * `contentRetentionDays === null` is the ONLY value that licenses tearing a
 * thread's media down, and it must mean "the server says this orbit never
 * expires content". Both of these paths used to write a placeholder `null`
 * there, which made a brand-new orbit indistinguishable from a confirmed
 * never-expires one. The field is now OMITTED, so the row reads `undefined`
 * ("not loaded" → keep) until the next group list fills it in.
 *
 * Asserted with `hasOwnProperty`, not `toBeUndefined`: a present-but-undefined
 * key would pass the latter while still being a key a spread could carry into a
 * row that had a real value.
 */
describe('§0b retention contract — create and join', () => {
  it('create leaves contentRetentionDays absent', async () => {
    mockCreateGroup.mockResolvedValue({ groupId: 'orbit-created' });

    await createOrbit('New Orbit');

    const row = mockUpsertConversation.mock.calls[0][0];
    expect(row.id).toBe('orbit-created');
    expect(Object.prototype.hasOwnProperty.call(row, 'contentRetentionDays')).toBe(false);
  });

  it('join leaves contentRetentionDays absent', async () => {
    mockJoinGroup.mockResolvedValue({
      groupId: 'orbit-joined',
      encryptedName: 'Encrypted Name',
      memberCount: 2,
      joinedAt: '2026-05-01T00:00:00Z',
      inviteEncryptedGroupKey: null,
    });

    await joinOrbit('ABCD-1234-EFGH-5678-JKMN');

    const row = mockUpsertConversation.mock.calls[0][0];
    expect(row.id).toBe('orbit-joined');
    expect(Object.prototype.hasOwnProperty.call(row, 'contentRetentionDays')).toBe(false);
  });
});

describe('joinOrbit', () => {
  it('joins with invite code and decrypts v2 invite key', async () => {
    mockJoinGroup.mockResolvedValue({
      groupId: 'orbit-1',
      encryptedName: 'Encrypted Name',
      memberCount: 3,
      joinedAt: '2026-05-01T00:00:00Z',
      inviteEncryptedGroupKey: 'encrypted-blob-base64',
    });

    const result = await joinOrbit('ABCD-1234-EFGH-5678-JKMN');

    expect(mockJoinGroup).toHaveBeenCalledWith({ inviteCode: 'ABCD1234EFGH5678JKMN' });
    expect(result.groupId).toBe('orbit-1');
  });

  it('handles null inviteEncryptedGroupKey (pending key state)', async () => {
    mockJoinGroup.mockResolvedValue({
      groupId: 'orbit-2',
      encryptedName: 'Encrypted Name',
      memberCount: 2,
      joinedAt: '2026-05-01T00:00:00Z',
      inviteEncryptedGroupKey: null,
    });

    const result = await joinOrbit('ABCD-1234-EFGH-5678-JKMN');

    expect(mockProcessReceivedGroupKey).not.toHaveBeenCalled();
    expect(result.groupId).toBe('orbit-2');
  });

  it('falls back to (unable to decrypt) on name decryption failure', async () => {
    mockDecryptGroupName.mockImplementationOnce(() => { throw new Error('decrypt error'); });
    mockJoinGroup.mockResolvedValue({
      groupId: 'orbit-3',
      encryptedName: 'Bad Ciphertext',
      memberCount: 2,
      joinedAt: '2026-05-01T00:00:00Z',
      wrappedGroupKey: 'some-key',
    });

    const result = await joinOrbit('CODE1234');

    expect(result.name).toBe('(unable to decrypt)');
  });
});

// ---------------------------------------------------------------------------
// fetchCreatorOrbitsDecrypted
// ---------------------------------------------------------------------------

const CREATOR_GROUP = {
  groupId: 'creator-1',
  encryptedName: 'Family Orbit',
  wrappedGroupKey: 'wrapped-key',
  wrappedBy: 'sender-1',
  memberCount: 4,
  maxMembers: 10,
  isCreator: true,
  joinedAt: '2026-01-01T00:00:00.000Z',
};

const NON_CREATOR_GROUP = {
  groupId: 'member-1',
  encryptedName: 'Other Orbit',
  wrappedGroupKey: 'wrapped-key-2',
  wrappedBy: 'sender-2',
  memberCount: 6,
  maxMembers: 10,
  isCreator: false,
  joinedAt: '2026-02-01T00:00:00.000Z',
};

const CREATOR_DM = {
  ...CREATOR_GROUP,
  groupId: 'dm-created-by-me',
  encryptedName: 'DM',
  memberCount: 2,
  groupType: 'dm' as const,
};

describe('fetchCreatorOrbitsDecrypted', () => {
  it('filters out non-creator groups', async () => {
    mockListGroups.mockResolvedValue([CREATOR_GROUP, NON_CREATOR_GROUP]);

    const result = await fetchCreatorOrbitsDecrypted();

    expect(result).toHaveLength(1);
    expect(result[0].groupId).toBe('creator-1');
  });

  it('decrypts group names via getOrFetchGroupKey + decryptGroupName', async () => {
    mockListGroups.mockResolvedValue([CREATOR_GROUP]);

    const result = await fetchCreatorOrbitsDecrypted();

    expect(mockGetOrFetchGroupKey).toHaveBeenCalledWith('creator-1');
    expect(mockDecryptGroupName).toHaveBeenCalledWith('Family Orbit', new Uint8Array(32));
    expect(result[0].name).toBe('Family Orbit');
  });

  it('falls back to (unable to decrypt) when key fetch fails', async () => {
    mockGetOrFetchGroupKey.mockRejectedValueOnce(new Error('no key'));
    mockListGroups.mockResolvedValue([CREATOR_GROUP]);

    const result = await fetchCreatorOrbitsDecrypted();

    expect(result[0].name).toBe('(unable to decrypt)');
  });

  it('uses groupId as name when encryptedName is null', async () => {
    mockListGroups.mockResolvedValue([
      { ...CREATOR_GROUP, encryptedName: null },
    ]);

    const result = await fetchCreatorOrbitsDecrypted();

    expect(result[0].name).toBe('creator-1');
  });

  it('passes through memberCount and isCreator', async () => {
    mockListGroups.mockResolvedValue([CREATOR_GROUP]);

    const result = await fetchCreatorOrbitsDecrypted();

    expect(result[0]).toEqual(expect.objectContaining({
      memberCount: 4,
      isCreator: true,
    }));
  });

  it('returns empty array when listGroups returns empty', async () => {
    mockListGroups.mockResolvedValue([]);

    const result = await fetchCreatorOrbitsDecrypted();

    expect(result).toEqual([]);
  });

  it('propagates API errors from listGroups', async () => {
    mockListGroups.mockRejectedValue(new Error('network failure'));

    await expect(fetchCreatorOrbitsDecrypted()).rejects.toThrow('network failure');
  });

  it('filters out creator DMs (groupType === dm)', async () => {
    mockListGroups.mockResolvedValue([CREATOR_GROUP, CREATOR_DM]);

    const result = await fetchCreatorOrbitsDecrypted();

    expect(result).toHaveLength(1);
    expect(result[0].groupId).toBe('creator-1');
  });

  it('includes groups without groupType (backwards compat)', async () => {
    mockListGroups.mockResolvedValue([CREATOR_GROUP]);

    const result = await fetchCreatorOrbitsDecrypted();

    expect(result).toHaveLength(1);
    expect(result[0].groupId).toBe('creator-1');
  });
});

// ---------------------------------------------------------------------------
// loadDmConversations — contact merge
// ---------------------------------------------------------------------------

describe('loadDmConversations — contact merge', () => {
  it('merges DM recipients as contacts after loading DMs', async () => {
    mockListDms.mockResolvedValue([DM_RESPONSE]);

    await loadDmConversations();

    expect(mockMergeContacts).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'user-2',
        username: 'bob',
        displayName: null,
        conversationIds: ['dm-1'],
      }),
    ]);
  });

  it('does not call mergeContacts when DM list is empty', async () => {
    mockListDms.mockResolvedValue([]);

    await loadDmConversations();

    expect(mockMergeContacts).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// hydrateContactsFromOrbits
// ---------------------------------------------------------------------------

let hydrateTestClock = Date.now();
describe('hydrateContactsFromOrbits', () => {
  beforeEach(() => {
    hydrateTestClock += 120_000;
    jest.useFakeTimers();
    jest.setSystemTime(hydrateTestClock);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('fetches members from group conversations and merges as contacts', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {
        'g1': { id: 'g1', type: 'group', name: 'Orbit 1' },
      },
      contacts: {},
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
    });
    mockGetGroupMembers.mockResolvedValue([
      { userId: 'member-1', username: 'alice', displayName: 'Alice', publicKey: 'pk', avatarUrl: null, joinedAt: '2026-01-01' },
      { userId: 'test-self-user', username: 'self', displayName: 'Self', publicKey: 'pk', avatarUrl: null, joinedAt: '2026-01-01' },
    ]);

    await hydrateContactsFromOrbits();

    expect(mockGetGroupMembers).toHaveBeenCalledWith('g1');
    expect(mockMergeContacts).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'member-1',
        username: 'alice',
        displayName: 'Alice',
        conversationIds: ['g1'],
      }),
    ]);
  });

  it('excludes the current user from merged contacts', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {
        'g1': { id: 'g1', type: 'group', name: 'Orbit 1' },
      },
      contacts: {},
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
    });
    mockGetGroupMembers.mockResolvedValue([
      { userId: 'test-self-user', username: 'self', displayName: 'Self', publicKey: 'pk', avatarUrl: null, joinedAt: '2026-01-01' },
    ]);

    await hydrateContactsFromOrbits();

    expect(mockMergeContacts).not.toHaveBeenCalled();
  });

  it('skips direct conversations (only processes groups)', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {
        'dm-1': { id: 'dm-1', type: 'direct', name: 'Bob' },
      },
      contacts: {},
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
    });

    await hydrateContactsFromOrbits();

    expect(mockGetGroupMembers).not.toHaveBeenCalled();
    expect(mockMergeContacts).not.toHaveBeenCalled();
  });

  it('does nothing when userId is null', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: null,
      conversations: {},
      contacts: {},
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
    });

    await hydrateContactsFromOrbits();

    expect(mockGetGroupMembers).not.toHaveBeenCalled();
  });

  it('continues when one group member fetch fails', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {
        'g1': { id: 'g1', type: 'group', name: 'Orbit 1' },
        'g2': { id: 'g2', type: 'group', name: 'Orbit 2' },
      },
      contacts: {},
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
    });
    mockGetGroupMembers
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce([
        { userId: 'member-1', username: 'alice', displayName: 'Alice', publicKey: 'pk', avatarUrl: null, joinedAt: '2026-01-01' },
      ]);

    await hydrateContactsFromOrbits();

    expect(mockMergeContacts).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'member-1', username: 'alice' }),
    ]);
  });

  it('removes orphaned contacts no longer in any orbit', async () => {
    const mockRemoveContact = jest.fn();
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {
        'g1': { id: 'g1', type: 'group', name: 'Orbit 1' },
      },
      contacts: {
        'stale-user': {
          id: 'stale-user',
          username: 'stale',
          displayName: 'Stale',
          avatarPath: null,
          conversationIds: ['g1'],
        },
      },
      mergeContacts: mockMergeContacts,
      removeContact: mockRemoveContact,
    });
    mockGetGroupMembers.mockResolvedValue([
      { userId: 'member-1', username: 'alice', displayName: 'Alice', publicKey: 'pk', avatarUrl: null, joinedAt: '2026-01-01' },
    ]);

    await hydrateContactsFromOrbits();

    expect(mockRemoveContact).toHaveBeenCalledWith('stale-user');
  });

  it('does not remove contacts when their orbit fetch failed', async () => {
    const mockRemoveContact = jest.fn();
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {
        'g1': { id: 'g1', type: 'group', name: 'Orbit 1' },
      },
      contacts: {
        'bob': {
          id: 'bob',
          username: 'bob',
          displayName: 'Bob',
          avatarPath: null,
          conversationIds: ['g1'],
        },
      },
      mergeContacts: mockMergeContacts,
      removeContact: mockRemoveContact,
    });
    mockGetGroupMembers.mockRejectedValue(new Error('network'));

    await hydrateContactsFromOrbits();

    expect(mockRemoveContact).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// hydrateContactsFromOrbits — debounce and concurrency
// ---------------------------------------------------------------------------

let debounceTestClock = Date.now() + 500_000;
describe('hydrateContactsFromOrbits — debounce and concurrency', () => {
  const storeState = () => ({
    userId: 'self',
    conversations: { g1: { id: 'g1', type: 'group', name: 'Orbit' } },
    contacts: {},
    mergeContacts: mockMergeContacts,
    removeContact: jest.fn(),
  });

  beforeEach(() => {
    debounceTestClock += 120_000;
    jest.useFakeTimers();
    jest.setSystemTime(debounceTestClock);
    clearConversationServiceState();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('allows immediate retry when all fetches fail', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue(storeState());
    mockGetGroupMembers.mockRejectedValue(new Error('network'));

    await hydrateContactsFromOrbits();
    expect(mockGetGroupMembers).toHaveBeenCalledTimes(1);

    mockGetGroupMembers.mockClear();
    (useAppStore.getState as jest.Mock).mockReturnValue(storeState());

    await hydrateContactsFromOrbits();
    expect(mockGetGroupMembers).toHaveBeenCalledTimes(1);
  });

  it('debounces after successful hydration', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue(storeState());
    mockGetGroupMembers.mockResolvedValue([
      { userId: 'a', username: 'alice', displayName: 'Alice', publicKey: 'pk', avatarUrl: null, joinedAt: '2026-01-01' },
    ]);

    await hydrateContactsFromOrbits();
    expect(mockGetGroupMembers).toHaveBeenCalledTimes(1);

    mockGetGroupMembers.mockClear();
    (useAppStore.getState as jest.Mock).mockReturnValue(storeState());

    await hydrateContactsFromOrbits();
    expect(mockGetGroupMembers).not.toHaveBeenCalled();
  });

  it('coalesces concurrent calls via in-flight guard', async () => {
    let resolveMembers!: (v: unknown[]) => void;
    const deferredMembers = new Promise<unknown[]>((r) => { resolveMembers = r; });

    (useAppStore.getState as jest.Mock).mockReturnValue(storeState());
    mockGetGroupMembers.mockReturnValue(deferredMembers);

    const call1 = hydrateContactsFromOrbits();
    const call2 = hydrateContactsFromOrbits();

    resolveMembers([
      { userId: 'a', username: 'alice', displayName: 'Alice', publicKey: 'pk', avatarUrl: null, joinedAt: '2026-01-01' },
    ]);

    await call1;
    await call2;

    expect(mockGetGroupMembers).toHaveBeenCalledTimes(1);
  });

  it('advances timestamp on partial failure', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      ...storeState(),
      conversations: {
        g1: { id: 'g1', type: 'group', name: 'Orbit 1' },
        g2: { id: 'g2', type: 'group', name: 'Orbit 2' },
      },
    });
    mockGetGroupMembers
      .mockResolvedValueOnce([
        { userId: 'a', username: 'alice', displayName: 'Alice', publicKey: 'pk', avatarUrl: null, joinedAt: '2026-01-01' },
      ])
      .mockRejectedValueOnce(new Error('network'));

    await hydrateContactsFromOrbits();

    mockGetGroupMembers.mockClear();
    (useAppStore.getState as jest.Mock).mockReturnValue(storeState());

    await hydrateContactsFromOrbits();
    expect(mockGetGroupMembers).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Session-stale guards (#241) — cross-session data contamination prevention
// ---------------------------------------------------------------------------

describe('session-stale guards', () => {
  /** Store state with all required methods but a null userId */
  const nullUserState = () => ({
    userId: null,
    activeConversationId: null,
    conversations: {},
    contacts: {},
    setConversations: mockSetConversations,
    setGroupConversations: mockSetConversations,
    setActiveConversation: mockSetActiveConversation,
    upsertConversation: mockUpsertConversation,
    mergeContacts: mockMergeContacts,
    removeContact: jest.fn(),
    setContactVerifiedStatus: mockSetContactVerifiedStatus,
  });

  /** Store state with a valid userId and all required methods */
  const validUserState = () => ({
    userId: 'test-self-user',
    activeConversationId: null,
    conversations: {},
    contacts: {},
    setConversations: mockSetConversations,
    setGroupConversations: mockSetConversations,
    setActiveConversation: mockSetActiveConversation,
    upsertConversation: mockUpsertConversation,
    mergeContacts: mockMergeContacts,
    removeContact: jest.fn(),
    setContactVerifiedStatus: mockSetContactVerifiedStatus,
  });

  describe('loadConversations bails on mid-flight logout', () => {
    it('does not call setConversations when userId becomes null mid-flight', async () => {
      // First getState() call (captureSession) returns valid user
      // Subsequent calls (after await) return null userId
      (useAppStore.getState as jest.Mock)
        .mockReturnValueOnce(validUserState())
        .mockReturnValue(nullUserState());

      mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

      await loadConversations();

      expect(mockListGroups).toHaveBeenCalled();
      expect(mockSetConversations).not.toHaveBeenCalled();
    });
  });

  describe('loadDmConversations bails on mid-flight logout', () => {
    it('does not call upsertConversation when userId becomes null mid-flight', async () => {
      (useAppStore.getState as jest.Mock)
        .mockReturnValueOnce(validUserState())
        .mockReturnValue(nullUserState());

      mockListDms.mockResolvedValue([DM_RESPONSE]);

      await loadDmConversations();

      expect(mockListDms).toHaveBeenCalled();
      expect(mockUpsertConversation).not.toHaveBeenCalled();
    });
  });

  describe('hydrateContactsFromOrbits bails on mid-flight logout', () => {
    let hydrateStaleTestClock = Date.now() + 1_000_000;

    beforeEach(() => {
      hydrateStaleTestClock += 120_000;
      jest.useFakeTimers();
      jest.setSystemTime(hydrateStaleTestClock);
      clearConversationServiceState();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('does not call mergeContacts when userId becomes null after API call', async () => {
      // First getState (captureSession) returns valid user with a group conversation
      // Second getState (for conversations) also returns valid state with the group
      // After the await Promise.all, getState returns null userId
      const stateWithGroup = {
        ...validUserState(),
        conversations: { g1: { id: 'g1', type: 'group', name: 'Orbit' } },
      };
      (useAppStore.getState as jest.Mock)
        .mockReturnValueOnce(stateWithGroup) // captureSession
        .mockReturnValueOnce(stateWithGroup) // read conversations
        .mockReturnValue(nullUserState()); // after await — session stale

      mockGetGroupMembers.mockResolvedValue([
        { userId: 'member-1', username: 'alice', displayName: 'Alice', publicKey: 'pk', avatarUrl: null, joinedAt: '2026-01-01' },
      ]);

      await hydrateContactsFromOrbits();

      // Verify we actually called the API (got past early returns)
      expect(mockGetGroupMembers).toHaveBeenCalled();
      // But the guard prevented the store write
      expect(mockMergeContacts).not.toHaveBeenCalled();
    });
  });

  describe('session generation change (same userId, different session)', () => {
    it('bails when clearConversationServiceState is called mid-flight', async () => {
      // Use mockImplementation to bump generation during the async gap
      mockListGroups.mockImplementation(async () => {
        clearConversationServiceState(); // bumps generation after captureSession ran
        return [GROUP_RESPONSE];
      });

      (useAppStore.getState as jest.Mock).mockReturnValue(validUserState());

      await loadConversations();

      // listGroups was called (we got past the early return)
      expect(mockListGroups).toHaveBeenCalled();
      // But setConversations was NOT called because generation changed
      expect(mockSetConversations).not.toHaveBeenCalled();
    });
  });

  describe('ensureDmConversation bails on mid-flight logout', () => {
    it('does not call upsertConversation when userId becomes null mid-flight', async () => {
      // First getState (store.conversations lookup) returns no existing conv
      // Second getState (captureSession inside IIFE) returns valid user
      // After awaits, getState returns null userId
      (useAppStore.getState as jest.Mock)
        .mockReturnValueOnce({ ...validUserState(), conversations: {} }) // existing conv lookup
        .mockReturnValueOnce(validUserState()) // captureSession
        .mockReturnValue(nullUserState()); // after await — session stale

      mockListDms.mockResolvedValue([DM_RESPONSE]);

      const result = await ensureDmConversation('dm-1');

      expect(mockListDms).toHaveBeenCalled();
      expect(mockUpsertConversation).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });
  });

  describe('fulfillPendingWraps bails on mid-flight session change', () => {
    it('skips second group when session becomes stale during first', async () => {
      // Guard is at the top of the outer loop, so it catches staleness
      // between group iterations, not within a single group.
      const stateWithGroups = {
        ...validUserState(),
        conversations: {
          g1: { id: 'g1', type: 'group', name: 'Orbit 1' },
          g2: { id: 'g2', type: 'group', name: 'Orbit 2' },
        },
      };
      (useAppStore.getState as jest.Mock).mockReturnValue(stateWithGroups);

      mockGetOrFetchGroupKey.mockResolvedValue(new Uint8Array(32));
      // First group: bump generation during processing
      mockGetPendingWraps.mockImplementationOnce(async () => {
        clearConversationServiceState(); // bump generation after first iteration started
        return [{ userId: 'member-1' }];
      });
      // Second group: should never be reached
      mockGetPendingWraps.mockResolvedValue([{ userId: 'member-2' }]);

      await fulfillPendingWraps();

      // First group was processed (guard passed at top of first iteration)
      expect(mockGetPendingWraps).toHaveBeenCalledTimes(1);
      // Second group was skipped because isSessionStale returned true
      expect(mockSubmitWrappedKey).toHaveBeenCalledTimes(1);
    });
  });

  describe('cross-user session change (user A to user B)', () => {
    it('bails when a different user logs in mid-flight', async () => {
      const userBState = () => ({
        ...validUserState(),
        userId: 'different-user-B',
      });

      (useAppStore.getState as jest.Mock)
        .mockReturnValueOnce(validUserState()) // captureSession as user A
        .mockReturnValue(userBState()); // after await — different user

      mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

      await loadConversations();

      expect(mockListGroups).toHaveBeenCalled();
      expect(mockSetConversations).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// fulfillPendingWraps — fresh identity key for wrap targets (#528)
// ---------------------------------------------------------------------------

describe('fulfillPendingWraps — server-carried identity key (#528 PR-4)', () => {
  const stateWithGroup = () => ({
    userId: 'test-self-user',
    activeConversationId: null,
    conversations: {
      g1: { id: 'g1', type: 'group', name: 'Test Orbit' },
    },
    contacts: {},
    setConversations: mockSetConversations,
    setGroupConversations: mockSetConversations,
    setActiveConversation: mockSetActiveConversation,
    upsertConversation: mockUpsertConversation,
    mergeContacts: mockMergeContacts,
    removeContact: jest.fn(),
    setContactVerifiedStatus: mockSetContactVerifiedStatus,
  });

  beforeEach(() => {
    clearConversationServiceState();
    mockGetOrFetchGroupKey.mockReset();
    mockGetOrFetchGroupKey.mockResolvedValue(new Uint8Array(32).fill(0xab));
    mockGetPendingWraps.mockReset();
    mockGetPendingWraps.mockResolvedValue([]);
    mockRefreshAndCompareIdentityKey.mockReset();
    mockRefreshAndCompareIdentityKey.mockResolvedValue({
      publicKey: new ArrayBuffer(33),
      identityChanged: false,
    });
    mockCompareAndPersistIdentityKey.mockReset();
    mockCompareAndPersistIdentityKey.mockReturnValue({
      publicKey: new ArrayBuffer(33),
      identityChanged: false,
    });
  });

  it('uses server-carried identityPublicKey without network fetch', async () => {
    const carriedKey = new ArrayBuffer(33);
    new Uint8Array(carriedKey).fill(0xee);
    mockCompareAndPersistIdentityKey.mockReturnValueOnce({
      publicKey: carriedKey,
      identityChanged: false,
    });

    (useAppStore.getState as jest.Mock).mockReturnValue(stateWithGroup());
    mockGetPendingWraps.mockResolvedValue([
      { userId: 'member-with-key', identityPublicKey: 'valid-base64-key' },
    ]);

    await fulfillPendingWraps();

    // Must use compareAndPersistIdentityKey (payload key), NOT fetchRemoteIdentityKeyBundle
    expect(mockCompareAndPersistIdentityKey).toHaveBeenCalledWith('member-with-key', expect.any(Uint8Array));
    expect(mockRefreshAndCompareIdentityKey).not.toHaveBeenCalled();
    expect(mockWrapGroupKey).toHaveBeenCalledWith(expect.any(Uint8Array), carriedKey, 'g1');
    expect(mockSubmitWrappedKey).toHaveBeenCalledWith('g1', 'member-with-key', 'ecies-wrapped-base64');
  });

  it('flags contact Unverified when server-carried key indicates identity change', async () => {
    const freshKey = new ArrayBuffer(33);
    new Uint8Array(freshKey).fill(0xdd);
    mockCompareAndPersistIdentityKey.mockReturnValueOnce({
      publicKey: freshKey,
      identityChanged: true,
    });

    (useAppStore.getState as jest.Mock).mockReturnValue(stateWithGroup());
    mockGetPendingWraps.mockResolvedValue([
      { userId: 'reset-member', identityPublicKey: 'reset-key-base64' },
    ]);

    await fulfillPendingWraps();

    expect(mockCompareAndPersistIdentityKey).toHaveBeenCalledWith('reset-member', expect.any(Uint8Array));
    expect(mockSetContactVerifiedStatus).toHaveBeenCalledWith('reset-member', 2);
  });

  it('does NOT flag contact Unverified when server-carried key is unchanged', async () => {
    mockCompareAndPersistIdentityKey.mockReturnValueOnce({
      publicKey: new ArrayBuffer(33),
      identityChanged: false,
    });

    (useAppStore.getState as jest.Mock).mockReturnValue(stateWithGroup());
    mockGetPendingWraps.mockResolvedValue([
      { userId: 'unchanged-member', identityPublicKey: 'unchanged-key-base64' },
    ]);

    await fulfillPendingWraps();

    expect(mockSetContactVerifiedStatus).not.toHaveBeenCalled();
    expect(mockSubmitWrappedKey).toHaveBeenCalledTimes(1);
  });

  it('falls back to refreshAndCompareIdentityKey when identityPublicKey is absent', async () => {
    const freshKey = new ArrayBuffer(33);
    new Uint8Array(freshKey).fill(0xdd);
    mockRefreshAndCompareIdentityKey.mockResolvedValueOnce({
      publicKey: freshKey,
      identityChanged: true,
    });

    (useAppStore.getState as jest.Mock).mockReturnValue(stateWithGroup());
    // No identityPublicKey field on the pending member
    mockGetPendingWraps.mockResolvedValue([{ userId: 'no-key-member' }]);

    await fulfillPendingWraps();

    expect(mockRefreshAndCompareIdentityKey).toHaveBeenCalledWith('no-key-member', 'test-self-user');
    expect(mockCompareAndPersistIdentityKey).not.toHaveBeenCalled();
    expect(mockSetContactVerifiedStatus).toHaveBeenCalledWith('no-key-member', 2);
  });

  it('falls back to refreshAndCompareIdentityKey when normalizeIdentityKey throws', async () => {
    mockNormalizeIdentityKey.mockImplementationOnce(() => {
      throw new Error('Invalid identity key length');
    });

    (useAppStore.getState as jest.Mock).mockReturnValue(stateWithGroup());
    mockGetPendingWraps.mockResolvedValue([
      { userId: 'bad-key-member', identityPublicKey: 'garbage-data' },
    ]);

    await fulfillPendingWraps();

    // normalizeIdentityKey threw, so falls back to fetch path
    expect(mockRefreshAndCompareIdentityKey).toHaveBeenCalledWith('bad-key-member', 'test-self-user');
    expect(mockSubmitWrappedKey).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// refreshContactAvatar
// ---------------------------------------------------------------------------

describe('refreshContactAvatar', () => {
  beforeEach(() => {
    clearConversationServiceState();
  });

  it('fetches group members and merges contact with avatar metadata', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {
        'g1': { id: 'g1', type: 'group', name: 'Orbit 1' },
      },
      contacts: {
        'member-1': {
          id: 'member-1',
          username: 'alice',
          displayName: 'Alice',
          avatarPath: null,
          conversationIds: ['g1'],
        },
      },
      mergeContacts: mockMergeContacts,
    });

    mockGetGroupMembers.mockResolvedValue([
      {
        userId: 'member-1',
        username: 'alice',
        displayName: 'Alice',
        publicKey: 'pk',
        avatarUrl: '/avatars/alice.enc',
        joinedAt: '2026-01-01',
        avatarEncryptedKey: 'enc-key-base64',
        avatarKeyIv: 'iv-base64',
        avatarDigest: 'digest-base64',
      },
    ]);

    await refreshContactAvatar('member-1');

    expect(mockGetGroupMembers).toHaveBeenCalledWith('g1');
    expect(mockMergeContacts).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'member-1',
        username: 'alice',
        avatarPath: '/avatars/alice.enc',
        avatarEncryptedKey: 'enc-key-base64',
        avatarKeyIv: 'iv-base64',
        avatarDigest: 'digest-base64',
        conversationIds: ['g1'],
      }),
    ]);
  });

  it('returns early for own userId', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {},
      contacts: {},
      mergeContacts: mockMergeContacts,
    });

    await refreshContactAvatar('test-self-user');

    expect(mockGetGroupMembers).not.toHaveBeenCalled();
    expect(mockMergeContacts).not.toHaveBeenCalled();
  });

  it('returns early when contact is not found', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {},
      contacts: {},
      mergeContacts: mockMergeContacts,
    });

    await refreshContactAvatar('unknown-user');

    expect(mockGetGroupMembers).not.toHaveBeenCalled();
    expect(mockMergeContacts).not.toHaveBeenCalled();
  });

  it('returns early when contact has empty conversationIds', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {},
      contacts: {
        'member-1': {
          id: 'member-1',
          username: 'alice',
          displayName: 'Alice',
          avatarPath: null,
          conversationIds: [],
        },
      },
      mergeContacts: mockMergeContacts,
    });

    await refreshContactAvatar('member-1');

    expect(mockGetGroupMembers).not.toHaveBeenCalled();
  });

  it('returns early when contact only has DM-type conversationIds', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {
        'dm-1': { id: 'dm-1', type: 'direct', name: 'Alice DM' },
      },
      contacts: {
        'member-1': {
          id: 'member-1',
          username: 'alice',
          displayName: 'Alice',
          avatarPath: null,
          conversationIds: ['dm-1'],
        },
      },
      mergeContacts: mockMergeContacts,
    });

    await refreshContactAvatar('member-1');

    expect(mockGetGroupMembers).not.toHaveBeenCalled();
  });

  it('does not call mergeContacts when session becomes stale', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {
        'g1': { id: 'g1', type: 'group', name: 'Orbit 1' },
      },
      contacts: {
        'member-1': {
          id: 'member-1',
          username: 'alice',
          displayName: 'Alice',
          avatarPath: null,
          conversationIds: ['g1'],
        },
      },
      mergeContacts: mockMergeContacts,
    });

    mockGetGroupMembers.mockImplementation(async () => {
      // Bump session generation during the async gap
      clearConversationServiceState();
      return [
        {
          userId: 'member-1',
          username: 'alice',
          displayName: 'Alice',
          publicKey: 'pk',
          avatarUrl: null,
          joinedAt: '2026-01-01',
          avatarEncryptedKey: 'enc-key',
          avatarKeyIv: 'iv',
          avatarDigest: 'digest',
        },
      ];
    });

    await refreshContactAvatar('member-1');

    expect(mockGetGroupMembers).toHaveBeenCalled();
    expect(mockMergeContacts).not.toHaveBeenCalled();
  });

  it('propagates getGroupMembers errors to the caller', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {
        'g1': { id: 'g1', type: 'group', name: 'Orbit 1' },
      },
      contacts: {
        'member-1': {
          id: 'member-1',
          username: 'alice',
          displayName: 'Alice',
          avatarPath: null,
          conversationIds: ['g1'],
        },
      },
      mergeContacts: mockMergeContacts,
    });

    mockGetGroupMembers.mockRejectedValue(new Error('network'));

    await expect(refreshContactAvatar('member-1')).rejects.toThrow('network');
    expect(mockMergeContacts).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent calls — getGroupMembers called once', async () => {
    let resolveMembers!: (v: unknown[]) => void;
    const deferred = new Promise<unknown[]>((r) => { resolveMembers = r; });

    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      conversations: {
        'g1': { id: 'g1', type: 'group', name: 'Orbit 1' },
      },
      contacts: {
        'member-1': {
          id: 'member-1',
          username: 'alice',
          displayName: 'Alice',
          avatarPath: null,
          conversationIds: ['g1'],
        },
      },
      mergeContacts: mockMergeContacts,
    });

    mockGetGroupMembers.mockReturnValue(deferred);

    const call1 = refreshContactAvatar('member-1');
    const call2 = refreshContactAvatar('member-1');

    resolveMembers([
      {
        userId: 'member-1',
        username: 'alice',
        displayName: 'Alice',
        publicKey: 'pk',
        avatarUrl: null,
        joinedAt: '2026-01-01',
      },
    ]);

    await call1;
    await call2;

    expect(mockGetGroupMembers).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// markConversationReadEverywhere — local zero + debounced remote (#329)
// ---------------------------------------------------------------------------

describe('markConversationReadEverywhere', () => {
  const mockMarkGroupRead = markGroupRead as jest.Mock;
  const mockMarkConversationRead = jest.fn();

  beforeEach(() => {
    jest.useFakeTimers();
    mockMarkGroupRead.mockResolvedValue({ lastReadAt: '2026-06-12T00:00:00Z' });
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      activeConversationId: null,
      conversations: {},
      contacts: {},
      viewingConversationId: null,
      markConversationRead: mockMarkConversationRead,
      setConversations: mockSetConversations,
      setGroupConversations: mockSetConversations,
      setActiveConversation: mockSetActiveConversation,
      upsertConversation: mockUpsertConversation,
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
    });
  });

  afterEach(() => {
    clearConversationServiceState();
    jest.useRealTimers();
  });

  it('zeroes the local count immediately, defers the server call', () => {
    markConversationReadEverywhere('conv-1');

    expect(mockMarkConversationRead).toHaveBeenCalledWith('conv-1');
    expect(mockMarkGroupRead).not.toHaveBeenCalled();

    jest.advanceTimersByTime(3_000);
    expect(mockMarkGroupRead).toHaveBeenCalledTimes(1);
    expect(mockMarkGroupRead).toHaveBeenCalledWith('conv-1');
  });

  it('debounces rapid calls per conversation into one server call', () => {
    markConversationReadEverywhere('conv-1');
    jest.advanceTimersByTime(1_000);
    markConversationReadEverywhere('conv-1');
    jest.advanceTimersByTime(1_000);
    markConversationReadEverywhere('conv-1');

    jest.advanceTimersByTime(3_000);
    expect(mockMarkGroupRead).toHaveBeenCalledTimes(1);
  });

  it('debounces independently per conversation', () => {
    markConversationReadEverywhere('conv-1');
    markConversationReadEverywhere('conv-2');

    jest.advanceTimersByTime(3_000);
    expect(mockMarkGroupRead).toHaveBeenCalledTimes(2);
    expect(mockMarkGroupRead).toHaveBeenCalledWith('conv-1');
    expect(mockMarkGroupRead).toHaveBeenCalledWith('conv-2');
  });

  it('clearConversationServiceState cancels pending server calls (logout)', () => {
    markConversationReadEverywhere('conv-1');
    clearConversationServiceState();

    jest.advanceTimersByTime(10_000);
    expect(mockMarkGroupRead).not.toHaveBeenCalled();
  });

  it('swallows server errors (fire-and-forget)', async () => {
    mockMarkGroupRead.mockRejectedValue(new Error('network down'));
    markConversationReadEverywhere('conv-1');

    jest.advanceTimersByTime(3_000);
    // Flush the rejected promise — must not throw or produce unhandled rejection
    await Promise.resolve();
    expect(mockMarkGroupRead).toHaveBeenCalledTimes(1);
  });

  it('reports a mark-read as pending while debounced and in flight, then clears it (#883)', async () => {
    let resolveRead: (v: unknown) => void = () => {};
    mockMarkGroupRead.mockReturnValue(new Promise((r) => { resolveRead = r; }));
    expect(isMarkReadPending('conv-1')).toBe(false);

    markConversationReadEverywhere('conv-1');
    expect(isMarkReadPending('conv-1')).toBe(true); // debounced

    jest.advanceTimersByTime(3_000);
    expect(isMarkReadPending('conv-1')).toBe(true); // in flight

    resolveRead({ lastReadAt: '2026-06-12T00:00:00Z' });
    await Promise.resolve();
    await Promise.resolve();
    expect(isMarkReadPending('conv-1')).toBe(false);
  });

  it('clears the pending flag when the server call fails (#883)', async () => {
    mockMarkGroupRead.mockRejectedValue(new Error('network down'));
    markConversationReadEverywhere('conv-1');
    jest.advanceTimersByTime(3_000);

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(isMarkReadPending('conv-1')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// loadConversations uses the type-partitioned action (#329 load-wipe regression)
// ---------------------------------------------------------------------------

describe('loadConversations — store action choice (load-wipe regression)', () => {
  it('calls setGroupConversations, never the map-replacing setConversations', async () => {
    const distinctSetConversations = jest.fn();
    const distinctSetGroupConversations = jest.fn();
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      activeConversationId: 'existing-id',
      conversations: {},
      contacts: {},
      viewingConversationId: null,
      setConversations: distinctSetConversations,
      setGroupConversations: distinctSetGroupConversations,
      setActiveConversation: mockSetActiveConversation,
      upsertConversation: mockUpsertConversation,
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
    });
    mockListGroups.mockResolvedValue([GROUP_RESPONSE]);

    await loadConversations();

    // The DM-wiping bug was loadConversations calling setConversations(groups),
    // replacing the entire map. It must use the type-partitioned action instead.
    expect(distinctSetGroupConversations).toHaveBeenCalledTimes(1);
    expect(distinctSetConversations).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// createInviteCode — input validation (#375)
// ---------------------------------------------------------------------------

describe('createInviteCode', () => {
  it('throws when groupId is empty', async () => {
    await expect(createInviteCode('', 'test@example.com')).rejects.toThrow('groupId is required');
  });

  it('throws when targetEmail is empty', async () => {
    await expect(createInviteCode('group-1', '')).rejects.toThrow('targetEmail is required');
  });

  it('generates invite code and calls API on valid inputs', async () => {
    const code = await createInviteCode('group-1', 'test@example.com');

    expect(code).toBe('TESTCODE1234567890AB');
    expect(mockGetOrFetchGroupKey).toHaveBeenCalledWith('group-1');
    expect(generateInviteCodeApi).toHaveBeenCalledWith('group-1', 'test@example.com', {
      code: 'TESTCODE1234567890AB',
      encryptedGroupKey: 'encrypted-key-base64',
    });
  });
});

// ---------------------------------------------------------------------------
// createInviteCode — service orchestration (#374)
//
// Complements the input-validation tests above (#375) with coverage of the
// crypto-boundary call args, error propagation, and independence across
// repeated invocations. inviteCrypto is mocked at the same boundary as the
// rest of this file — its own HKDF/FFI correctness is covered by
// inviteCrypto.test.ts.
// ---------------------------------------------------------------------------

describe('createInviteCode — service orchestration (#374)', () => {
  it('calls encryptGroupKeyForInvite with the fetched group key, generated code, and groupId', async () => {
    const groupKeyBytes = new Uint8Array(32).fill(7);
    mockGetOrFetchGroupKey.mockResolvedValueOnce(groupKeyBytes);

    await createInviteCode('group-42', 'test@example.com');

    expect(mockEncryptGroupKeyForInvite).toHaveBeenCalledWith(
      groupKeyBytes,
      'TESTCODE1234567890AB',
      'group-42',
    );
  });

  it('propagates an error when the group key cannot be fetched, without calling the API', async () => {
    mockGetOrFetchGroupKey.mockRejectedValueOnce(new Error('key fetch failed'));

    await expect(createInviteCode('group-1', 'test@example.com')).rejects.toThrow('key fetch failed');
    expect(mockGenerateInviteCodeApi).not.toHaveBeenCalled();
  });

  it('propagates a network error from generateInviteCodeApi', async () => {
    mockGenerateInviteCodeApi.mockRejectedValueOnce(new Error('network down'));

    await expect(createInviteCode('group-1', 'test@example.com')).rejects.toThrow('network down');
  });

  it('treats repeated calls independently — no caching across invocations', async () => {
    await createInviteCode('group-1', 'a@example.com');
    await createInviteCode('group-1', 'b@example.com');

    expect(mockGenerateInviteCodeApi).toHaveBeenCalledTimes(2);
    expect(mockGenerateInviteCodeApi).toHaveBeenNthCalledWith(1, 'group-1', 'a@example.com', expect.anything());
    expect(mockGenerateInviteCodeApi).toHaveBeenNthCalledWith(2, 'group-1', 'b@example.com', expect.anything());
    expect(mockGetOrFetchGroupKey).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// joinOrbit — v2 key delivery (#374)
//
// Deepens the joinOrbit describe block above with the specific v2 orchestration
// steps flagged in #374: decrypt-with-correct-args, persist-the-decrypted-key,
// the selfWrapIfNeeded fire-and-forget trigger, and the decrypt-failure /
// missing-key-in-response non-crash paths. Note: v1 invite codes were fully
// sunset on 2026-06-17 — joinOrbit has no v1 fallback branch to test; the
// `else` case is simply "no key arrived yet, wait for async delivery".
// ---------------------------------------------------------------------------

describe('joinOrbit — v2 key delivery (#374)', () => {
  it('decrypts the invite-delivered group key with the stripped code, blob, and groupId', async () => {
    mockDecryptGroupKeyFromInvite.mockReturnValueOnce(new Uint8Array(32).fill(3));
    mockJoinGroup.mockResolvedValue({
      groupId: 'orbit-v2',
      encryptedName: 'Encrypted Name',
      memberCount: 3,
      joinedAt: '2026-05-01T00:00:00Z',
      inviteEncryptedGroupKey: 'encrypted-blob-base64',
    });

    await joinOrbit('ABCD-1234-EFGH-5678-JKMN');

    expect(mockDecryptGroupKeyFromInvite).toHaveBeenCalledWith(
      'encrypted-blob-base64',
      'ABCD1234EFGH5678JKMN',
      'orbit-v2',
    );
  });

  it('persists the decrypted group key as real base64 (not the mocked utils stub)', async () => {
    const rawKeyBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    mockDecryptGroupKeyFromInvite.mockReturnValueOnce(rawKeyBytes);
    mockJoinGroup.mockResolvedValue({
      groupId: 'orbit-v2b',
      encryptedName: 'Encrypted Name',
      memberCount: 3,
      joinedAt: '2026-05-01T00:00:00Z',
      inviteEncryptedGroupKey: 'encrypted-blob-base64',
    });

    await joinOrbit('ABCD-1234-EFGH-5678-JKMN');

    const expectedBase64 = Buffer.from(rawKeyBytes).toString('base64');
    expect(mockPersistGroupKey).toHaveBeenCalledWith('orbit-v2b', expectedBase64);
  });

  it('triggers selfWrapIfNeeded fire-and-forget, which self-wraps and uploads the key', async () => {
    mockDecryptGroupKeyFromInvite.mockReturnValueOnce(new Uint8Array(32).fill(3));
    mockJoinGroup.mockResolvedValue({
      groupId: 'orbit-v2c',
      encryptedName: 'Encrypted Name',
      memberCount: 3,
      joinedAt: '2026-05-01T00:00:00Z',
      inviteEncryptedGroupKey: 'encrypted-blob-base64',
    });

    await joinOrbit('ABCD-1234-EFGH-5678-JKMN');
    await flushPromises();

    expect(mockLoadPersistedGroupKey).toHaveBeenCalledWith('orbit-v2c');
    expect(mockSelfWrapGroupKey).toHaveBeenCalledWith('orbit-v2c', 'ecies-wrapped-base64');
    expect(mockEvictPendingCache).toHaveBeenCalledWith('orbit-v2c');
  });

  it('v2 decrypt failure does not persist a key, does not throw, and still returns the joined orbit', async () => {
    mockDecryptGroupKeyFromInvite.mockImplementationOnce(() => {
      throw new Error('bad or expired code');
    });
    mockJoinGroup.mockResolvedValue({
      groupId: 'orbit-v2-fail',
      encryptedName: 'Encrypted Name',
      memberCount: 2,
      joinedAt: '2026-05-01T00:00:00Z',
      inviteEncryptedGroupKey: 'corrupted-blob',
    });

    const result = await joinOrbit('ABCD-1234-EFGH-5678-JKMN');

    expect(mockPersistGroupKey).not.toHaveBeenCalled();
    expect(result).toEqual({ groupId: 'orbit-v2-fail', name: 'Encrypted Name' });
  });

  it('v2 response with no inviteEncryptedGroupKey field (undefined, not just null) skips key delivery entirely', async () => {
    mockJoinGroup.mockResolvedValue({
      groupId: 'orbit-no-key-field',
      encryptedName: 'Encrypted Name',
      memberCount: 2,
      joinedAt: '2026-05-01T00:00:00Z',
      // inviteEncryptedGroupKey intentionally omitted
    });

    const result = await joinOrbit('ABCD-1234-EFGH-5678-JKMN');

    expect(mockDecryptGroupKeyFromInvite).not.toHaveBeenCalled();
    expect(mockPersistGroupKey).not.toHaveBeenCalled();
    expect(result.groupId).toBe('orbit-no-key-field');
  });

  it('an expired/invalid invite code surfaces the joinGroup API error to the caller', async () => {
    mockJoinGroup.mockRejectedValue(new Error('invite code expired'));

    await expect(joinOrbit('ABCD-1234-EFGH-5678-JKMN')).rejects.toThrow('invite code expired');
    expect(mockDecryptGroupKeyFromInvite).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// fulfillPendingWraps — DM sweep coverage (#528 PR-3)
// ---------------------------------------------------------------------------

describe('fulfillPendingWraps — sweeps both group and DM conversations', () => {
  beforeEach(() => {
    clearConversationServiceState();
    // Reset mocks fully — mockReturnValue survives jest.clearAllMocks
    mockGetOrFetchGroupKey.mockReset();
    mockGetOrFetchGroupKey.mockResolvedValue(new Uint8Array(32));
    mockGetPendingWraps.mockReset();
    mockGetPendingWraps.mockResolvedValue([]);
    mockRefreshAndCompareIdentityKey.mockReset();
    mockRefreshAndCompareIdentityKey.mockResolvedValue({
      publicKey: new ArrayBuffer(33),
      identityChanged: false,
    });
  });

  it('sweeps both direct and group conversations (getPendingWraps called for each)', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      activeConversationId: null,
      conversations: {
        'dm-1': { id: 'dm-1', type: 'direct', name: 'Bob' },
        'g1': { id: 'g1', type: 'group', name: 'Family Orbit' },
      },
      contacts: {},
      setConversations: mockSetConversations,
      setGroupConversations: mockSetConversations,
      setActiveConversation: mockSetActiveConversation,
      upsertConversation: mockUpsertConversation,
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
      setContactVerifiedStatus: mockSetContactVerifiedStatus,
    });

    mockGetPendingWraps.mockResolvedValue([]);

    await fulfillPendingWraps();

    // Both conversations should have been queried for pending wraps
    expect(mockGetPendingWraps).toHaveBeenCalledTimes(2);
    const calledIds = mockGetPendingWraps.mock.calls.map((c: unknown[]) => c[0]);
    expect(calledIds).toContain('dm-1');
    expect(calledIds).toContain('g1');
  });

  it('continues to the next conversation when getOrFetchGroupKey rejects with FORBIDDEN for a DM', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      activeConversationId: null,
      conversations: {
        'dm-pending': { id: 'dm-pending', type: 'direct', name: 'Alice' },
        'g1': { id: 'g1', type: 'group', name: 'Family Orbit' },
      },
      contacts: {},
      setConversations: mockSetConversations,
      setGroupConversations: mockSetConversations,
      setActiveConversation: mockSetActiveConversation,
      upsertConversation: mockUpsertConversation,
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
      setContactVerifiedStatus: mockSetContactVerifiedStatus,
    });

    // First conversation (whichever order Object.values returns) rejects
    // with the FORBIDDEN_PENDING_MEMBER error — wrapKeyForMember throws,
    // the per-member catch swallows it, and the sweep continues.
    const forbiddenError: Error & { statusCode?: number } = new Error('FORBIDDEN_PENDING_MEMBER');
    forbiddenError.statusCode = 403;
    mockGetOrFetchGroupKey
      .mockRejectedValueOnce(forbiddenError) // dm-pending: we're the pending one
      .mockResolvedValueOnce(new Uint8Array(32)); // g1: normal key holder
    mockGetPendingWraps.mockResolvedValue([{ userId: 'member-x' }]);

    await fulfillPendingWraps();

    // The sweep must not crash — it should reach the second conversation.
    // getOrFetchGroupKey was called inside wrapKeyForMember for each
    // conversation's pending member — once rejected, once resolved.
    expect(mockGetOrFetchGroupKey).toHaveBeenCalledTimes(2);
    // getPendingWraps called for both conversations (key check is inside
    // wrapKeyForMember, not before getPendingWraps)
    expect(mockGetPendingWraps).toHaveBeenCalledTimes(2);
    // Wrap + submit happened for the successful conversation's pending member
    expect(mockSubmitWrappedKey).toHaveBeenCalledTimes(1);
  });

  it('round-robin interleave prevents group starvation when DMs dominate insertion order', async () => {
    // 12 DMs inserted before 3 groups — insertion-order adversarial
    const conversations: Record<string, { id: string; type: string; name: string }> = {};
    for (let i = 1; i <= 12; i++) {
      conversations[`dm-${i}`] = { id: `dm-${i}`, type: 'direct', name: `DM ${i}` };
    }
    for (let i = 1; i <= 3; i++) {
      conversations[`g-${i}`] = { id: `g-${i}`, type: 'group', name: `Group ${i}` };
    }

    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      activeConversationId: null,
      conversations,
      contacts: {},
      setConversations: mockSetConversations,
      setGroupConversations: mockSetConversations,
      setActiveConversation: mockSetActiveConversation,
      upsertConversation: mockUpsertConversation,
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
      setContactVerifiedStatus: mockSetContactVerifiedStatus,
    });

    mockGetPendingWraps.mockResolvedValue([]);

    await fulfillPendingWraps();

    // All 3 groups must be swept (not starved by 12 DMs)
    const calledIds = mockGetPendingWraps.mock.calls.map((c: unknown[]) => c[0]);
    expect(calledIds).toContain('g-1');
    expect(calledIds).toContain('g-2');
    expect(calledIds).toContain('g-3');

    // Total swept is capped at MAX_SWEEP_CONVERSATIONS (10)
    expect(calledIds).toHaveLength(10);
  });

  it('fills from one type when the other is empty', async () => {
    // Only groups, no DMs
    const conversations: Record<string, { id: string; type: string; name: string }> = {};
    for (let i = 1; i <= 4; i++) {
      conversations[`g-${i}`] = { id: `g-${i}`, type: 'group', name: `Group ${i}` };
    }

    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      activeConversationId: null,
      conversations,
      contacts: {},
      setConversations: mockSetConversations,
      setGroupConversations: mockSetConversations,
      setActiveConversation: mockSetActiveConversation,
      upsertConversation: mockUpsertConversation,
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
      setContactVerifiedStatus: mockSetContactVerifiedStatus,
    });

    mockGetPendingWraps.mockResolvedValue([]);

    await fulfillPendingWraps();

    const calledIds = mockGetPendingWraps.mock.calls.map((c: unknown[]) => c[0]);
    expect(calledIds).toHaveLength(4);
    // All 4 groups should be swept
    for (let i = 1; i <= 4; i++) {
      expect(calledIds).toContain(`g-${i}`);
    }
  });
});

// ---------------------------------------------------------------------------
// wrapKeyForMember — extracted per-member wrap logic (#629 M4)
// ---------------------------------------------------------------------------

describe('wrapKeyForMember', () => {
  beforeEach(() => {
    clearConversationServiceState();
    mockGetOrFetchGroupKey.mockReset();
    mockGetOrFetchGroupKey.mockResolvedValue(new Uint8Array(32).fill(0xab));
    mockRefreshAndCompareIdentityKey.mockReset();
    mockRefreshAndCompareIdentityKey.mockResolvedValue({
      publicKey: new ArrayBuffer(33),
      identityChanged: false,
    });
    mockCompareAndPersistIdentityKey.mockReset();
    mockCompareAndPersistIdentityKey.mockReturnValue({
      publicKey: new ArrayBuffer(33),
      identityChanged: false,
    });
    mockSubmitWrappedKey.mockReset();
    mockSubmitWrappedKey.mockResolvedValue({ success: true });
    mockWrapGroupKey.mockReturnValue('ecies-wrapped-base64');
  });

  it('happy path: wraps and submits the group key for a member with server-carried identity key', async () => {
    const carriedKey = new ArrayBuffer(33);
    new Uint8Array(carriedKey).fill(0xcc);
    mockCompareAndPersistIdentityKey.mockReturnValueOnce({
      publicKey: carriedKey,
      identityChanged: false,
    });

    await wrapKeyForMember('conv-1', {
      userId: 'member-1',
      identityPublicKey: 'valid-base64-key',
    });

    expect(mockGetOrFetchGroupKey).toHaveBeenCalledWith('conv-1');
    expect(mockCompareAndPersistIdentityKey).toHaveBeenCalledWith('member-1', expect.any(Uint8Array));
    expect(mockRefreshAndCompareIdentityKey).not.toHaveBeenCalled();
    expect(mockWrapGroupKey).toHaveBeenCalledWith(expect.any(Uint8Array), carriedKey, 'conv-1');
    expect(mockSubmitWrappedKey).toHaveBeenCalledWith('conv-1', 'member-1', 'ecies-wrapped-base64');
  });

  it('happy path: falls back to refreshAndCompareIdentityKey when identityPublicKey is absent', async () => {
    const freshKey = new ArrayBuffer(33);
    new Uint8Array(freshKey).fill(0xdd);
    mockRefreshAndCompareIdentityKey.mockResolvedValueOnce({
      publicKey: freshKey,
      identityChanged: false,
    });

    await wrapKeyForMember('conv-2', { userId: 'member-2' });

    expect(mockRefreshAndCompareIdentityKey).toHaveBeenCalledWith('member-2', 'test-self-user');
    expect(mockCompareAndPersistIdentityKey).not.toHaveBeenCalled();
    expect(mockWrapGroupKey).toHaveBeenCalledWith(expect.any(Uint8Array), freshKey, 'conv-2');
    expect(mockSubmitWrappedKey).toHaveBeenCalledWith('conv-2', 'member-2', 'ecies-wrapped-base64');
  });

  it('calls setContactVerifiedStatus(Unverified) when identity key changed', async () => {
    const newKey = new ArrayBuffer(33);
    new Uint8Array(newKey).fill(0xee);
    mockCompareAndPersistIdentityKey.mockReturnValueOnce({
      publicKey: newKey,
      identityChanged: true,
    });

    await wrapKeyForMember('conv-3', {
      userId: 'changed-member',
      identityPublicKey: 'changed-key-base64',
    });

    expect(mockSetContactVerifiedStatus).toHaveBeenCalledWith('changed-member', 2); // VerifiedStatus.Unverified
    expect(mockSubmitWrappedKey).toHaveBeenCalledTimes(1);
  });

  it('does NOT call setContactVerifiedStatus when identity key is unchanged', async () => {
    mockCompareAndPersistIdentityKey.mockReturnValueOnce({
      publicKey: new ArrayBuffer(33),
      identityChanged: false,
    });

    await wrapKeyForMember('conv-4', {
      userId: 'stable-member',
      identityPublicKey: 'stable-key-base64',
    });

    expect(mockSetContactVerifiedStatus).not.toHaveBeenCalled();
    expect(mockSubmitWrappedKey).toHaveBeenCalledTimes(1);
  });

  it('throws when getOrFetchGroupKey fails (no error swallow)', async () => {
    mockGetOrFetchGroupKey.mockRejectedValueOnce(new Error('no group key'));

    await expect(
      wrapKeyForMember('conv-5', { userId: 'member-5' }),
    ).rejects.toThrow('no group key');

    expect(mockSubmitWrappedKey).not.toHaveBeenCalled();
  });

  it('throws when submitWrappedKey fails (no error swallow)', async () => {
    mockSubmitWrappedKey.mockRejectedValueOnce(new Error('submit failed'));

    await expect(
      wrapKeyForMember('conv-6', { userId: 'member-6' }),
    ).rejects.toThrow('submit failed');
  });

  it('throws when refreshAndCompareIdentityKey fails (no error swallow)', async () => {
    mockRefreshAndCompareIdentityKey.mockRejectedValueOnce(new Error('identity key fetch failed'));

    await expect(
      wrapKeyForMember('conv-7', { userId: 'member-7' }),
    ).rejects.toThrow('identity key fetch failed');

    expect(mockSubmitWrappedKey).not.toHaveBeenCalled();
  });

  it('throws when no active session', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      ...((useAppStore.getState as jest.Mock)()),
      userId: null,
    });

    await expect(
      wrapKeyForMember('conv-8', { userId: 'member-8' }),
    ).rejects.toThrow('No active session');
  });

  it('falls back to refreshAndCompareIdentityKey when normalizeIdentityKey throws', async () => {
    mockNormalizeIdentityKey.mockImplementationOnce(() => {
      throw new Error('Invalid identity key length');
    });
    const fallbackKey = new ArrayBuffer(33);
    new Uint8Array(fallbackKey).fill(0xaa);
    mockRefreshAndCompareIdentityKey.mockResolvedValueOnce({
      publicKey: fallbackKey,
      identityChanged: false,
    });

    await wrapKeyForMember('conv-9', {
      userId: 'bad-key-member',
      identityPublicKey: 'garbage-data',
    });

    expect(mockRefreshAndCompareIdentityKey).toHaveBeenCalledWith('bad-key-member', 'test-self-user');
    expect(mockWrapGroupKey).toHaveBeenCalledWith(expect.any(Uint8Array), fallbackKey, 'conv-9');
    expect(mockSubmitWrappedKey).toHaveBeenCalledTimes(1);
  });

  it('falls back to refreshAndCompareIdentityKey when identityPublicKey is empty string', async () => {
    const freshKey = new ArrayBuffer(33);
    new Uint8Array(freshKey).fill(0xbb);
    mockRefreshAndCompareIdentityKey.mockResolvedValueOnce({
      publicKey: freshKey,
      identityChanged: false,
    });

    await wrapKeyForMember('conv-10', {
      userId: 'empty-key-member',
      identityPublicKey: '',
    });

    expect(mockRefreshAndCompareIdentityKey).toHaveBeenCalledWith('empty-key-member', 'test-self-user');
    expect(mockCompareAndPersistIdentityKey).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// getPendingWrapsForGroup — thin re-export (#629 M4)
// ---------------------------------------------------------------------------

describe('getPendingWrapsForGroup', () => {
  it('delegates to the API-layer getPendingWraps and returns its result', async () => {
    const pending = [{ userId: 'u1', identityPublicKey: 'key1' }];
    mockGetPendingWraps.mockResolvedValueOnce(pending);

    const result = await getPendingWrapsForGroup('group-42');

    expect(mockGetPendingWraps).toHaveBeenCalledWith('group-42');
    expect(result).toBe(pending);
  });

  it('propagates API errors to the caller', async () => {
    mockGetPendingWraps.mockRejectedValueOnce(new Error('forbidden'));

    await expect(getPendingWrapsForGroup('group-99')).rejects.toThrow('forbidden');
  });
});

// ---------------------------------------------------------------------------
// #883 — DM recency and unread never go backwards
// ---------------------------------------------------------------------------

function makeDmConversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'dm-1',
    type: 'direct',
    name: 'bob',
    memberCount: 2,
    active: true,
    lastMessageAt: 1000,
    unreadCount: 0,
    lastReadAt: null,
    createdAt: 900,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('mergeDmRecency (#883)', () => {
  it('returns the incoming row when nothing is stored', () => {
    const incoming = makeDmConversation();

    expect(mergeDmRecency(undefined, incoming)).toEqual(incoming);
  });

  it('sanitizes non-finite timestamps on the first insert', () => {
    const merged = mergeDmRecency(
      undefined,
      makeDmConversation({ lastMessageAt: NaN, lastReadAt: Infinity }),
    );

    expect(merged.lastMessageAt).toBeNull();
    expect(merged.lastReadAt).toBeNull();
  });

  it('keeps a newer local lastMessageAt', () => {
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 5000, updatedAt: 5000 }),
      makeDmConversation({ lastMessageAt: 2000, updatedAt: 2000 }),
    );

    expect(merged.lastMessageAt).toBe(5000);
    expect(merged.updatedAt).toBe(5000);
  });

  it('takes a newer server lastMessageAt', () => {
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 2000 }),
      makeDmConversation({ lastMessageAt: 7000 }),
    );

    expect(merged.lastMessageAt).toBe(7000);
  });

  it('does not let a stale response erase a WebSocket unread increment', () => {
    // The response was computed before the WS message landed: its
    // lastMessageAt is older AND its count predates the increment.
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 9000, unreadCount: 3 }),
      makeDmConversation({ lastMessageAt: 4000, unreadCount: 0 }),
    );

    expect(merged.unreadCount).toBe(3);
  });

  it('keeps 0 while a mark-read is still pending (inside the debounce)', () => {
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 4000, unreadCount: 0, lastReadAt: 8000 }),
      makeDmConversation({ lastMessageAt: 4000, unreadCount: 2, lastReadAt: 1000 }),
      true,
    );

    expect(merged.unreadCount).toBe(0);
    expect(merged.lastReadAt).toBe(8000);
  });

  it('lets the server count win once no mark-read is pending, even if the local watermark is ahead', () => {
    // A mark-read that never reached the server (offline, swallowed error) or a
    // fast device clock leaves local lastReadAt > server's permanently. That
    // must not zero every later badge: with nothing pending, the server wins.
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 4000, unreadCount: 0, lastReadAt: 8000 }),
      makeDmConversation({ lastMessageAt: 4000, unreadCount: 2, lastReadAt: 1000 }),
    );

    expect(merged.unreadCount).toBe(2);
  });

  it('badges a message that arrived AFTER a local read', () => {
    // Both staleness rules fire; the lastMessageAt rule must win, otherwise a
    // reply received right after reading the DM would never badge.
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 9000, unreadCount: 1, lastReadAt: 8000 }),
      makeDmConversation({ lastMessageAt: 4000, unreadCount: 0, lastReadAt: 1000 }),
      true,
    );

    expect(merged.unreadCount).toBe(1);
  });

  it('lets the server count win when the response is not stale', () => {
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 4000, unreadCount: 0, lastReadAt: 1000 }),
      makeDmConversation({ lastMessageAt: 9000, unreadCount: 5, lastReadAt: 1000 }),
    );

    expect(merged.unreadCount).toBe(5);
  });

  it('drops non-finite values on both sides', () => {
    const fromLocal = mergeDmRecency(
      makeDmConversation({ lastMessageAt: NaN, lastReadAt: Infinity, updatedAt: NaN }),
      makeDmConversation({ lastMessageAt: 3000, lastReadAt: 2000, updatedAt: 3000 }),
    );
    expect(fromLocal.lastMessageAt).toBe(3000);
    expect(fromLocal.lastReadAt).toBe(2000);
    expect(fromLocal.updatedAt).toBe(3000);

    const fromServer = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 3000, updatedAt: 3000 }),
      makeDmConversation({ lastMessageAt: Infinity, updatedAt: NaN }),
    );
    expect(fromServer.lastMessageAt).toBe(3000);
    expect(fromServer.updatedAt).toBe(3000);
  });

  it('keeps the server name and type (the row is not frozen)', () => {
    const merged = mergeDmRecency(
      makeDmConversation({ name: 'old-name', lastMessageAt: 5000 }),
      makeDmConversation({ name: 'new-name', lastMessageAt: 1000 }),
    );

    expect(merged.name).toBe('new-name');
  });

  // #897 — the per-viewer mode. `last_message_at` and `unread_count` are
  // block-filtered server-side (Backend #301/#306), so both may legitimately
  // go DOWN; `authoritative: true` skips the local-is-newer rule.
  it('lowers lastMessageAt under authoritative', () => {
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 9000 }),
      makeDmConversation({ lastMessageAt: 5000 }),
      false,
      { authoritative: true },
    );

    expect(merged.lastMessageAt).toBe(5000);
  });

  it('clears lastMessageAt to null under authoritative', () => {
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 9000 }),
      makeDmConversation({ lastMessageAt: null }),
      false,
      { authoritative: true },
    );

    expect(merged.lastMessageAt).toBeNull();
  });

  it('takes the server unreadCount under authoritative even when local recency is newer', () => {
    // The stale badge the issue is about: blocking the other party drops their
    // messages from the count, so the server answers 0 with an older
    // lastMessageAt — exactly the shape the local-is-newer rule re-latched.
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 9000, unreadCount: 3 }),
      makeDmConversation({ lastMessageAt: 5000, unreadCount: 0 }),
      false,
      { authoritative: true },
    );

    expect(merged.unreadCount).toBe(0);
    expect(merged.lastMessageAt).toBe(5000);
  });

  it('still forces 0 while a mark-read is pending under authoritative', () => {
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 5000, unreadCount: 0 }),
      makeDmConversation({ lastMessageAt: 5000, unreadCount: 2 }),
      true,
      { authoritative: true },
    );

    expect(merged.unreadCount).toBe(0);
  });

  it('still max-merges lastReadAt and updatedAt under authoritative', () => {
    // Neither is a per-viewer, block-filtered value, so the bypass must not
    // reach them.
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 9000, lastReadAt: 8000, updatedAt: 9000 }),
      makeDmConversation({ lastMessageAt: 5000, lastReadAt: 1000, updatedAt: 5000 }),
      false,
      { authoritative: true },
    );

    expect(merged.lastReadAt).toBe(8000);
    expect(merged.updatedAt).toBe(9000);
  });

  it('keeps the local recency and count under keepLocalRecency (#906)', () => {
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 9000, unreadCount: 3 }),
      makeDmConversation({ lastMessageAt: 5000, unreadCount: 0 }),
      false,
      { authoritative: true, keepLocalRecency: true },
    );

    // keepLocalRecency wins over authoritative: the response may predate the
    // block that bumped the generation.
    expect(merged.lastMessageAt).toBe(9000);
    expect(merged.unreadCount).toBe(3);
  });

  it('still forces 0 while a mark-read is pending under keepLocalRecency (#906)', () => {
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: 9000, unreadCount: 3 }),
      makeDmConversation({ lastMessageAt: 5000, unreadCount: 2 }),
      true,
      { keepLocalRecency: true },
    );

    expect(merged.unreadCount).toBe(0);
    expect(merged.lastMessageAt).toBe(9000);
  });

  it('heals a non-finite local recency under keepLocalRecency (#906)', () => {
    const merged = mergeDmRecency(
      makeDmConversation({ lastMessageAt: NaN, unreadCount: 2 }),
      makeDmConversation({ lastMessageAt: 5000, unreadCount: 0 }),
      false,
      { keepLocalRecency: true },
    );

    expect(merged.lastMessageAt).toBeNull();
    expect(merged.unreadCount).toBe(2);
  });

  it('is unchanged on a first insert under authoritative', () => {
    const incoming = makeDmConversation({ lastMessageAt: NaN, lastReadAt: Infinity });

    const merged = mergeDmRecency(undefined, incoming, false, { authoritative: true });

    expect(merged.lastMessageAt).toBeNull();
    expect(merged.lastReadAt).toBeNull();
    expect(merged.unreadCount).toBe(incoming.unreadCount);
  });
});

describe('loadDmConversations — merge, not overwrite (#883)', () => {
  function seedStore(
    conversations: Record<string, Conversation>,
    blockedUsersGeneration = 0,
  ): void {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      activeConversationId: null,
      conversations,
      contacts: {},
      // #906 review: the request-ordering token `loadDmConversations` reads.
      blockedUsersGeneration,
      setConversations: mockSetConversations,
      setGroupConversations: mockSetConversations,
      setActiveConversation: mockSetActiveConversation,
      upsertConversation: mockUpsertConversation,
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
      setContactVerifiedStatus: mockSetContactVerifiedStatus,
      markConversationRead: jest.fn(),
    });
  }

  afterEach(() => {
    // Cancels any mark-read debounce timer a test armed.
    clearConversationServiceState();
  });

  it('keeps a newer local lastMessageAt when a WS message lands mid-request', async () => {
    // Since #897 "the response is stale" is only knowable from the PRE-request
    // snapshot: the row has to move forward WHILE listDms is in flight. A row
    // that was already ahead before the request is a per-viewer lowering (a
    // block) and the server wins — see the authoritative tests below.
    seedStore({ 'dm-1': makeDmConversation({ lastMessageAt: 1000 }) });
    mockListDms.mockImplementationOnce(async () => {
      seedStore({
        'dm-1': makeDmConversation({
          lastMessageAt: Date.parse('2026-03-20T12:00:00.000Z'),
        }),
      });
      return [DM_RESPONSE];
    });

    await loadDmConversations();

    const upserted = mockUpsertConversation.mock.calls[0][0];
    expect(upserted.lastMessageAt).toBe(Date.parse('2026-03-20T12:00:00.000Z'));
  });

  it('keeps a local unread increment the response predates', async () => {
    seedStore({ 'dm-1': makeDmConversation({ lastMessageAt: 1000, unreadCount: 0 }) });
    mockListDms.mockImplementationOnce(async () => {
      seedStore({
        'dm-1': makeDmConversation({
          lastMessageAt: Date.parse('2026-03-20T12:00:00.000Z'),
          unreadCount: 2,
        }),
      });
      return [{ ...DM_RESPONSE, unreadCount: 0 }];
    });

    await loadDmConversations();

    expect(mockUpsertConversation.mock.calls[0][0].unreadCount).toBe(2);
  });

  it('appearing mid-request also counts as a bump, not a lowering', async () => {
    // The row was absent from the snapshot: ensureDmConversation created it
    // from a WS message while the request was in flight. The response carries
    // the LOWER values, so only the bump detection can save them.
    seedStore({});
    mockListDms.mockImplementationOnce(async () => {
      seedStore({
        'dm-1': makeDmConversation({ lastMessageAt: 9000, unreadCount: 4 }),
      });
      return [
        { ...DM_RESPONSE, lastMessageAt: new Date(5000).toISOString(), unreadCount: 0 },
      ];
    });

    await loadDmConversations();

    const upserted = mockUpsertConversation.mock.calls[0][0];
    expect(upserted.lastMessageAt).toBe(9000);
    expect(upserted.unreadCount).toBe(4);
  });

  it('takes the server lastMessageAt and unreadCount when nothing moved mid-request (#897)', async () => {
    // THE ISSUE: blocking the other party stops their messages counting, so
    // the server's per-viewer values are BELOW the WS-bumped local ones. The
    // local-is-newer rule used to re-latch the stale badge on every refresh
    // (and `conversations` is MMKV-persisted, so it survived a relaunch).
    seedStore({ 'dm-1': makeDmConversation({ lastMessageAt: 9000, unreadCount: 3 }) });
    mockListDms.mockResolvedValue([
      { ...DM_RESPONSE, lastMessageAt: new Date(5000).toISOString(), unreadCount: 0 },
    ]);

    await loadDmConversations();

    const upserted = mockUpsertConversation.mock.calls[0][0];
    expect(upserted.lastMessageAt).toBe(5000);
    expect(upserted.unreadCount).toBe(0);
  });

  it('keeps the local recency when the payload OMITS lastMessageAt', async () => {
    // A 1.7.6-era backend sends no field at all: absent is not null (#897), so
    // the merging path stays in charge and nothing is lowered.
    seedStore({ 'dm-1': makeDmConversation({ lastMessageAt: 9000, unreadCount: 3 }) });
    const { lastMessageAt: _omitted, ...withoutLastMessageAt } = DM_RESPONSE;
    mockListDms.mockResolvedValue([{ ...withoutLastMessageAt, unreadCount: 0 }]);

    await loadDmConversations();

    const upserted = mockUpsertConversation.mock.calls[0][0];
    expect(upserted.lastMessageAt).toBe(9000);
    expect(upserted.unreadCount).toBe(3);
  });

  it('keeps the live row when the blocked set changed mid-request (#906)', async () => {
    // The response may predate the block, so neither of its per-viewer values
    // may be written: the live row wins and the refresh that bumped the
    // generation brings the corrected numbers moments later. Max-merging
    // instead would re-latch exactly the stale high value.
    seedStore({ 'dm-1': makeDmConversation({ lastMessageAt: 9000, unreadCount: 3 }) });
    mockListDms.mockImplementationOnce(async () => {
      seedStore(
        { 'dm-1': makeDmConversation({ lastMessageAt: 9000, unreadCount: 3 }) },
        1,
      );
      return [
        { ...DM_RESPONSE, lastMessageAt: new Date(5000).toISOString(), unreadCount: 0 },
      ];
    });

    await loadDmConversations();

    const upserted = mockUpsertConversation.mock.calls[0][0];
    expect(upserted.lastMessageAt).toBe(9000);
    expect(upserted.unreadCount).toBe(3);
  });

  it('counts an unread increment alone as a mid-request bump (#906)', async () => {
    // `bumpLastMessageAt` no-ops on an out-of-order timestamp while
    // `incrementUnreadCount` still fires, so the badge can move without the
    // recency. Taking the server's 0 here would drop that increment.
    seedStore({ 'dm-1': makeDmConversation({ lastMessageAt: 9000, unreadCount: 1 }) });
    mockListDms.mockImplementationOnce(async () => {
      seedStore({
        'dm-1': makeDmConversation({ lastMessageAt: 9000, unreadCount: 2 }),
      });
      return [
        { ...DM_RESPONSE, lastMessageAt: new Date(5000).toISOString(), unreadCount: 0 },
      ];
    });

    await loadDmConversations();

    const upserted = mockUpsertConversation.mock.calls[0][0];
    expect(upserted.unreadCount).toBe(2);
    expect(upserted.lastMessageAt).toBe(9000);
  });

  function seedReadAheadOfServer(): void {
    seedStore({
      'dm-1': makeDmConversation({
        lastMessageAt: Date.parse('2026-03-15T12:00:00.000Z'),
        unreadCount: 0,
        lastReadAt: Date.parse('2026-03-15T12:00:05.000Z'),
      }),
    });
    mockListDms.mockResolvedValue([
      {
        ...DM_RESPONSE,
        unreadCount: 3,
        lastReadAt: '2026-03-10T00:00:00.000Z',
      },
    ]);
  }

  it('keeps the badge cleared while the mark-read is still pending', async () => {
    seedReadAheadOfServer();
    markConversationReadEverywhere('dm-1');

    await loadDmConversations();

    expect(mockUpsertConversation.mock.calls[0][0].unreadCount).toBe(0);
  });

  it('takes the server count when no mark-read is pending, even with a local watermark ahead', async () => {
    // A read that never reached the server must not suppress later badges.
    seedReadAheadOfServer();

    await loadDmConversations();

    expect(mockUpsertConversation.mock.calls[0][0].unreadCount).toBe(3);
  });
});

describe('startDm — existing DM is preserved (#883)', () => {
  it('keeps lastMessageAt, createdAt, lastReadAt and unreadCount', async () => {
    const existing = makeDmConversation({
      id: 'dm-existing',
      name: 'stale-name',
      lastMessageAt: 5000,
      unreadCount: 4,
      lastReadAt: 4500,
      createdAt: 100,
      updatedAt: 5000,
    });
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      activeConversationId: null,
      conversations: { 'dm-existing': existing },
      contacts: {},
      blockedUserIds: [],
      setConversations: mockSetConversations,
      setGroupConversations: mockSetConversations,
      setActiveConversation: mockSetActiveConversation,
      upsertConversation: mockUpsertConversation,
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
      setContactVerifiedStatus: mockSetContactVerifiedStatus,
    });
    mockCreateDm.mockResolvedValue({
      groupId: 'dm-existing',
      isNew: false,
      wrappedGroupKey: 'server-existing-key',
      wrappedBy: 'other-user',
      recipient: { id: 'user-3', username: 'carol' },
    });

    await startDm('user-3');

    expect(mockUpsertConversation).toHaveBeenCalledWith({
      ...existing,
      // The display name is still refreshed from the server.
      name: 'carol',
      // #908: the existing-row branch also backfills the DM peer id. Asserted
      // in the exact-equality object so this test keeps proving that NOTHING
      // ELSE is written.
      peerUserId: 'user-3',
      active: true,
    });
  });
});

// ---------------------------------------------------------------------------
// #908 — blocked-peer send refusal and the DM peer id
// ---------------------------------------------------------------------------

describe('startDm — blocked recipient refusal (#908)', () => {
  function seedBlocked(blockedUserIds: string[]): void {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      activeConversationId: null,
      conversations: {},
      contacts: {},
      blockedUserIds,
      setConversations: mockSetConversations,
      setGroupConversations: mockSetConversations,
      setActiveConversation: mockSetActiveConversation,
      upsertConversation: mockUpsertConversation,
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
      setContactVerifiedStatus: mockSetContactVerifiedStatus,
    });
  }

  it('rejects with BlockedRecipientError carrying the recipient id', async () => {
    seedBlocked(['user-3']);

    // Matched on `name`, never `instanceof`: screens key off the name because
    // factory-mocked service modules can leave the class undefined.
    await expect(startDm('user-3')).rejects.toMatchObject({
      name: 'BlockedRecipientError',
      recipientId: 'user-3',
      message: 'You blocked this person.',
    });
  });

  it('refuses BEFORE any key generation, identity fetch or network call', async () => {
    seedBlocked(['user-3']);
    mockCreateDm.mockResolvedValue({
      groupId: 'dm-new',
      isNew: true,
      wrappedGroupKey: 'ecies-wrapped-base64',
      recipient: { id: 'user-3', username: 'carol' },
    });

    await expect(startDm('user-3')).rejects.toMatchObject({
      name: 'BlockedRecipientError',
    });

    // The refusal is the FIRST statement, so there is nothing to roll back.
    expect(mockCreateDm).not.toHaveBeenCalled();
    expect(mockRefreshAndCompareIdentityKey).not.toHaveBeenCalled();
    expect(mockGenerateGroupKey).not.toHaveBeenCalled();
    expect(mockWrapGroupKey).not.toHaveBeenCalled();
    expect(mockPersistGroupKey).not.toHaveBeenCalled();
    expect(mockUpsertConversation).not.toHaveBeenCalled();
  });

  it('still starts a DM with a recipient who is not blocked', async () => {
    seedBlocked(['someone-else']);
    mockCreateDm.mockResolvedValue({
      groupId: 'dm-new',
      isNew: true,
      wrappedGroupKey: 'ecies-wrapped-base64',
      recipient: { id: 'user-3', username: 'carol' },
    });

    await expect(startDm('user-3')).resolves.toEqual({
      conversationId: 'dm-new',
      recipientName: 'carol',
    });
    expect(mockCreateDm).toHaveBeenCalledTimes(1);
  });
});

describe('peerUserId is written on every DM row (#908)', () => {
  function seedConversations(conversations: Record<string, Conversation>): void {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: 'test-self-user',
      activeConversationId: null,
      conversations,
      contacts: {},
      blockedUserIds: [],
      blockedUsersGeneration: 0,
      setConversations: mockSetConversations,
      setGroupConversations: mockSetConversations,
      setActiveConversation: mockSetActiveConversation,
      upsertConversation: mockUpsertConversation,
      mergeContacts: mockMergeContacts,
      removeContact: jest.fn(),
      setContactVerifiedStatus: mockSetContactVerifiedStatus,
      markConversationRead: jest.fn(),
    });
  }

  it('startDm writes peerUserId on the NEW-row branch', async () => {
    mockCreateDm.mockResolvedValue({
      groupId: 'dm-new',
      isNew: true,
      wrappedGroupKey: 'ecies-wrapped-base64',
      recipient: { id: 'user-3', username: 'carol' },
    });

    await startDm('user-3');

    expect(mockUpsertConversation).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'dm-new', peerUserId: 'user-3' }),
    );
  });

  it('startDm writes peerUserId on the EXISTING-row branch', async () => {
    seedConversations({
      'dm-existing': makeDmConversation({ id: 'dm-existing', name: 'stale-name' }),
    });
    mockCreateDm.mockResolvedValue({
      groupId: 'dm-existing',
      isNew: false,
      wrappedGroupKey: 'server-existing-key',
      wrappedBy: 'other-user',
      recipient: { id: 'user-3', username: 'carol' },
    });

    await startDm('user-3');

    expect(mockUpsertConversation).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'dm-existing', peerUserId: 'user-3' }),
    );
  });

  it('loadDmConversations writes peerUserId from recipient.id', async () => {
    mockListDms.mockResolvedValue([DM_RESPONSE]);

    await loadDmConversations();

    expect(mockUpsertConversation).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'dm-1', peerUserId: 'user-2' }),
    );
  });

  it('backfills peerUserId onto a row persisted WITHOUT it (the merge path)', async () => {
    // mergeDmRecency returns `{...incoming}`, so the field has to come from
    // mapDmResponse — a row stored before #908 is upgraded by the next list
    // load rather than keeping the resolver on the contact scan forever.
    const stored = makeDmConversation({ lastMessageAt: 1000, lastReadAt: 4500 });
    expect(stored.peerUserId).toBeUndefined();
    seedConversations({ 'dm-1': stored });
    mockListDms.mockResolvedValue([DM_RESPONSE]);

    await loadDmConversations();

    const upserted = mockUpsertConversation.mock.calls[0][0];
    expect(upserted.id).toBe('dm-1');
    expect(upserted.peerUserId).toBe('user-2');
    // The local-only lastReadAt proves this went through the merge branch
    // (`existing` present) and not the first-insert one.
    expect(upserted.lastReadAt).toBe(4500);
  });
});
