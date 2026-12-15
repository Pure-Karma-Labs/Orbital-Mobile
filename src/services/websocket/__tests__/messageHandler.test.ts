/**
 * Tests for WebSocket message handler — incoming event parsing, dispatching,
 * decryption, and store upserts.
 */

// ---------------------------------------------------------------------------
// Test UUID helper (must be before mocks — Jest hoists jest.mock calls)
// ---------------------------------------------------------------------------

/** Convert a short test label into a deterministic valid v4 UUID. */
function testUUID(label: string): string {
  let hash = 0;
  for (let i = 0; i < label.length; i++) {
    hash = ((hash << 5) - hash + label.charCodeAt(i)) | 0;
  }
  const hex = (Math.abs(hash) >>> 0).toString(16).padStart(8, '0').slice(-8);
  return `${hex}-0000-4000-a000-000000000000`;
}

// ---------------------------------------------------------------------------
// Module mocks — must be declared before imports
// ---------------------------------------------------------------------------

jest.mock('../../../database/repositories/threadRepository', () => ({
  saveThread: jest.fn(),
}));

jest.mock('../../../database/repositories/replyRepository', () => ({
  saveReply: jest.fn(),
}));

jest.mock('../../../database/connection', () => ({
  isDatabaseInitialized: jest.fn(() => true),
}));

jest.mock('../../api/client', () => ({
  snakeToCamel: jest.fn((v: unknown) => v),
}));

jest.mock('../../crypto/contentCrypto', () => ({
  PendingWrapError: class PendingWrapError extends Error {
    constructor() {
      super('Group key not yet available (pending wrap)');
      this.name = 'PendingWrapError';
    }
  },
  getOrFetchGroupKey: jest.fn(),
  invalidateGroupKey: jest.fn(),
  wrapGroupKey: jest.fn(() => 'wrapped-key-base64'),
  evictPendingCache: jest.fn(),
}));

const mockCompareAndPersistIdentityKey = jest.fn((_userId: string, _keyBytes: Uint8Array) => ({
  publicKey: new ArrayBuffer(33),
  identityChanged: false,
}));
const mockNormalizeIdentityKey = jest.fn((bytes: Uint8Array) => bytes);
jest.mock('../../crypto/identityKeyAccess', () => ({
  refreshAndCompareIdentityKey: jest.fn().mockResolvedValue({
    publicKey: new ArrayBuffer(33),
    identityChanged: false,
  }),
  compareAndPersistIdentityKey: (a: string, b: Uint8Array) => mockCompareAndPersistIdentityKey(a, b),
  normalizeIdentityKey: (a: Uint8Array) => mockNormalizeIdentityKey(a),
}));

jest.mock('../../crypto/utils', () => ({
  base64ToArrayBuffer: jest.fn((b64: string) => {
    if (b64 && b64.length > 0) {
      const buf = new Uint8Array(33);
      buf[0] = 0x05;
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    }
    return new ArrayBuffer(0);
  }),
}));

jest.mock('../../api/groups', () => ({
  submitWrappedKey: jest.fn().mockResolvedValue({ success: true }),
}));

jest.mock('../../threadService', () => ({
  decryptThreadFields: jest.fn(),
  decryptReplyBody: jest.fn(),
  processMediaMetadata: jest.fn().mockResolvedValue(undefined),
  applyReplyToParentThread: jest.fn(),
  // #897: handleNewReply calls this OUTSIDE the try, before dedup — without
  // the mock every new_reply test throws on an undefined import.
  getKnownThreadAuthorId: jest.fn(() => null),
  // #927: handleImportCompleted refetches the orbit's list.
  loadThreadsForGroup: jest.fn(() => Promise.resolve([])),
  // #923: mocked only so the import_completed tests can pin it as NEVER
  // called — a socket event must not spend the member's page budget behind
  // their back.
  loadMoreThreadsForGroup: jest.fn(),
  // #923 PR B2: both handlers call this restore seam before touching the
  // store — without the mock every new_thread/new_reply test throws on an
  // undefined import. Returns [] (nothing was hidden) by default.
  restoreQuarantinedThreads: jest.fn(() => []),
}));

const mockMarkConversationReadEverywhere = jest.fn();
jest.mock('../../conversationService', () => ({
  ensureDmConversation: jest.fn().mockResolvedValue(null),
  hydrateContactsFromOrbits: jest.fn().mockResolvedValue(undefined),
  refreshContactAvatar: jest.fn().mockResolvedValue(undefined),
  retryPendingNameDecrypt: jest.fn().mockResolvedValue(undefined),
  retryAllPendingNameDecrypts: jest.fn().mockResolvedValue(undefined),
  markConversationReadEverywhere: (...args: unknown[]) => mockMarkConversationReadEverywhere(...args),
}));

jest.mock('../../avatarService', () => ({
  invalidateAvatarCache: jest.fn().mockResolvedValue(undefined),
}));

const mockUpsertThread = jest.fn();
const mockUpsertReply = jest.fn();
const mockUpsertContact = jest.fn();
const mockUpsertConversation = jest.fn();
const mockSetConnectionStatus = jest.fn();
const mockSetLastConnectedAt = jest.fn();
const mockSetReconnectAttempt = jest.fn();
const mockAddTypingUser = jest.fn();
const mockBumpLastMessageAt = jest.fn();
// #912: the heal-reload counter the open read screen's load effect depends on.
const mockBumpGroupKeyGeneration = jest.fn();
const mockIncrementUnreadCount = jest.fn();
const mockSetContactVerifiedStatus = jest.fn();

const TEST_USER_UUID = '49172bda-0000-4000-a000-000000000000';

jest.mock('../../../stores/useAppStore', () => ({
  useAppStore: {
    getState: jest.fn(() => ({
      userId: TEST_USER_UUID,
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      upsertConversation: mockUpsertConversation,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      blockedUserIds: [],
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      setContactVerifiedStatus: mockSetContactVerifiedStatus,
      contacts: {},
      conversations: {},
      threads: {},
    })),
  },
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { handleServerMessage, clearMessageHandlerState } from '../messageHandler';
import { clearWrapDeliveryDedup } from '../../crypto/wrapDeliveryHook';
import { snakeToCamel } from '../../api/client';
import {
  getOrFetchGroupKey,
  invalidateGroupKey,
  wrapGroupKey,
  evictPendingCache,
} from '../../crypto/contentCrypto';
import { refreshAndCompareIdentityKey, compareAndPersistIdentityKey } from '../../crypto/identityKeyAccess';
import { base64ToArrayBuffer } from '../../crypto/utils';
import { submitWrappedKey } from '../../api/groups';
import { decryptThreadFields, decryptReplyBody, applyReplyToParentThread, getKnownThreadAuthorId, loadThreadsForGroup, loadMoreThreadsForGroup, restoreQuarantinedThreads } from '../../threadService';
import { useAppStore } from '../../../stores/useAppStore';
import { saveThread as dbSaveThread } from '../../../database/repositories/threadRepository';
import { saveReply as dbSaveReply } from '../../../database/repositories/replyRepository';
import { isDatabaseInitialized } from '../../../database/connection';

const mockSnakeToCamel = snakeToCamel as jest.MockedFunction<typeof snakeToCamel>;
const mockGetOrFetchGroupKey = getOrFetchGroupKey as jest.MockedFunction<typeof getOrFetchGroupKey>;
const mockInvalidateGroupKey = invalidateGroupKey as jest.MockedFunction<typeof invalidateGroupKey>;
const mockDecryptThreadFields = decryptThreadFields as jest.MockedFunction<typeof decryptThreadFields>;
const mockDecryptReplyBody = decryptReplyBody as jest.MockedFunction<typeof decryptReplyBody>;
const mockApplyReplyToParentThread = applyReplyToParentThread as jest.MockedFunction<typeof applyReplyToParentThread>;
const mockGetKnownThreadAuthorId = getKnownThreadAuthorId as jest.MockedFunction<typeof getKnownThreadAuthorId>;
const mockRestoreQuarantinedThreads = restoreQuarantinedThreads as jest.MockedFunction<typeof restoreQuarantinedThreads>;
const mockWrapGroupKey = wrapGroupKey as jest.MockedFunction<typeof wrapGroupKey>;
const mockEvictPendingCache = evictPendingCache as jest.MockedFunction<typeof evictPendingCache>;
const mockSubmitWrappedKey = submitWrappedKey as jest.MockedFunction<typeof submitWrappedKey>;
const mockRefreshAndCompareIdentityKey = refreshAndCompareIdentityKey as jest.MockedFunction<typeof refreshAndCompareIdentityKey>;
// base64ToArrayBuffer + compareAndPersistIdentityKey: imported so TS resolves the mock
// wiring; actual mock fns are declared above jest.mock (pre-hoist).
[base64ToArrayBuffer, compareAndPersistIdentityKey]; // retain imports
const mockDbSaveThread = dbSaveThread as jest.MockedFunction<typeof dbSaveThread>;
const mockDbSaveReply = dbSaveReply as jest.MockedFunction<typeof dbSaveReply>;
const mockIsDatabaseInitialized = isDatabaseInitialized as jest.MockedFunction<typeof isDatabaseInitialized>;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const fakeGroupKey = new Uint8Array(32).fill(0xab);

function makeNewThreadMessage(dataOverrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'new_message',
    conversationId: testUUID('group-1'),
    timestamp: 1700000000000,
    data: {
      type: 'new_thread',
      threadId: testUUID('thread-ws-1'),
      groupId: testUUID('group-1'),
      authorId: testUUID('user-1'),
      authorName: 'alice',
      encryptedTitle: 'enc-title',
      encryptedBody: 'enc-body',
      titleIv: 'title-iv',
      bodyIv: 'body-iv',
      createdAt: '2026-04-01T10:00:00Z',
      media: [],
      ...dataOverrides,
    },
  });
}

function makeNewReplyMessage(): string {
  return JSON.stringify({
    type: 'new_message',
    conversationId: testUUID('group-1'),
    timestamp: 1700000001000,
    data: {
      type: 'new_reply',
      replyId: testUUID('reply-ws-1'),
      threadId: testUUID('thread-1'),
      groupId: testUUID('group-1'),
      authorId: testUUID('user-2'),
      authorName: 'bob',
      encryptedBody: 'enc-reply-body',
      bodyIv: 'reply-body-iv',
      parentReplyId: null,
      createdAt: '2026-04-01T11:00:00Z',
      media: [],
    },
  });
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  jest.clearAllMocks();
  clearMessageHandlerState();
  // Default: snakeToCamel is identity (test sends pre-transformed camelCase)
  mockSnakeToCamel.mockImplementation((v: unknown) => v);
  mockGetOrFetchGroupKey.mockResolvedValue(fakeGroupKey);
  mockDecryptThreadFields.mockResolvedValue({ title: 'Decrypted Title', body: 'Decrypted Body' });
  mockDecryptReplyBody.mockResolvedValue('Decrypted Reply');
  // Reset server-carried-key mocks (mockReturnValue survives clearAllMocks)
  mockCompareAndPersistIdentityKey.mockReturnValue({
    publicKey: new ArrayBuffer(33),
    identityChanged: false,
  });
  mockNormalizeIdentityKey.mockImplementation((bytes: Uint8Array) => bytes);
  // #897: fail-open default — the parent thread is unknown on this device.
  mockGetKnownThreadAuthorId.mockReturnValue(null);
  mockRefreshAndCompareIdentityKey.mockResolvedValue({
    publicKey: new ArrayBuffer(33),
    identityChanged: false,
  });
});

// ---------------------------------------------------------------------------
// connection_ack
// ---------------------------------------------------------------------------

describe('connection_ack', () => {
  it('sets connection status to connected and records timestamp', async () => {
    const raw = JSON.stringify({ type: 'connection_ack', timestamp: 1700000000000 });
    await handleServerMessage(raw);

    expect(mockSetConnectionStatus).toHaveBeenCalledWith('connected');
    expect(mockSetLastConnectedAt).toHaveBeenCalledWith(expect.any(Number));
    expect(mockSetReconnectAttempt).toHaveBeenCalledWith(0);
  });

  it('retries all pending orbit name decrypts on reconnect (#327)', async () => {
    const { retryAllPendingNameDecrypts } = jest.requireMock('../../conversationService');
    (retryAllPendingNameDecrypts as jest.Mock).mockClear();

    const raw = JSON.stringify({ type: 'connection_ack', timestamp: 1700000000000 });
    await handleServerMessage(raw);

    expect(retryAllPendingNameDecrypts).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// new_thread broadcast
// ---------------------------------------------------------------------------

describe('new_thread broadcast', () => {
  it('derives contentType "media" when the payload carries media', async () => {
    await handleServerMessage(
      makeNewThreadMessage({ media: [{ mediaId: testUUID('media-1') }] }),
    );

    expect(mockUpsertThread).toHaveBeenCalledTimes(1);
    expect(mockUpsertThread.mock.calls[0][0].contentType).toBe('media');
  });

  it('decrypts and upserts a thread', async () => {
    await handleServerMessage(makeNewThreadMessage());

    expect(mockGetOrFetchGroupKey).toHaveBeenCalledWith(testUUID('group-1'));
    expect(mockDecryptThreadFields).toHaveBeenCalledWith(
      'enc-title',
      'title-iv',
      'enc-body',
      'body-iv',
      fakeGroupKey,
      testUUID('group-1'),
    );

    expect(mockUpsertThread).toHaveBeenCalledTimes(1);
    const thread = mockUpsertThread.mock.calls[0][0];
    expect(thread.id).toBe(testUUID('thread-ws-1'));
    expect(thread.conversationId).toBe(testUUID('group-1'));
    expect(thread.authorUsername).toBe('alice');
    expect(thread.title).toBe('Decrypted Title');
    expect(thread.body).toBe('Decrypted Body');
    expect(thread.syncStatus).toBe('synced');
    expect(thread.replyCount).toBe(0);
    // A live broadcast is never an import (#927): an import creates its
    // threads silently and announces itself with `import_completed`.
    expect(thread.isImport).toBe(false);
    expect(thread.importSource).toBeNull();
    expect(thread.mediaCount).toBe(0);
  });

  it('deduplicates by threadId', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000000000,
      data: {
        type: 'new_thread',
        threadId: testUUID('thread-dedup-test'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-1'),
        authorName: 'alice',
        encryptedTitle: 'enc-title',
        encryptedBody: 'enc-body',
        titleIv: 'title-iv',
        bodyIv: 'body-iv',
        createdAt: '2026-04-01T10:00:00Z',
        media: [],
      },
    });
    await handleServerMessage(msg);
    await handleServerMessage(msg);

    expect(mockUpsertThread).toHaveBeenCalledTimes(1);
  });

  it('retries with fresh key on decrypt failure (WS-03)', async () => {
    mockDecryptThreadFields
      .mockRejectedValueOnce(new Error('AES-GCM auth failed'))
      .mockResolvedValueOnce({ title: 'Retried Title', body: 'Retried Body' });

    // Use a unique threadId so dedup doesn't block it
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000000000,
      data: {
        type: 'new_thread',
        threadId: testUUID('thread-ws-retry'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-1'),
        authorName: 'alice',
        encryptedTitle: 'enc-title',
        encryptedBody: 'enc-body',
        titleIv: 'title-iv',
        bodyIv: 'body-iv',
        createdAt: '2026-04-01T10:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    expect(mockInvalidateGroupKey).toHaveBeenCalledWith(testUUID('group-1'));
    expect(mockGetOrFetchGroupKey).toHaveBeenCalledTimes(2);
    expect(mockUpsertThread).toHaveBeenCalledTimes(1);
    expect(mockUpsertThread.mock.calls[0][0].title).toBe('Retried Title');
  });

  it('bumps lastMessageAt after upserting thread', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000000000,
      data: {
        type: 'new_thread',
        threadId: testUUID('thread-bump-test'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-1'),
        authorName: 'alice',
        encryptedTitle: 'enc-title',
        encryptedBody: 'enc-body',
        titleIv: 'title-iv',
        bodyIv: 'body-iv',
        createdAt: '2026-04-01T10:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    const { ensureDmConversation } = require('../../conversationService');
    expect(ensureDmConversation).toHaveBeenCalledWith(testUUID('group-1'));
    expect(mockBumpLastMessageAt).toHaveBeenCalledWith(
      testUUID('group-1'),
      new Date('2026-04-01T10:00:00Z').getTime(),
    );
  });

  it('clears dedup entry and logs on failure so message can be retried', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
    mockGetOrFetchGroupKey.mockRejectedValue(new Error('key unavailable'));

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000000000,
      data: {
        type: 'new_thread',
        threadId: testUUID('thread-fail-dedup'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-1'),
        authorName: 'alice',
        encryptedTitle: 'enc-title',
        encryptedBody: 'enc-body',
        titleIv: 'title-iv',
        bodyIv: 'body-iv',
        createdAt: '2026-04-01T10:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    expect(consoleSpy).toHaveBeenCalledWith('[WS:new_thread_failed]');
    expect(mockUpsertThread).not.toHaveBeenCalled();

    // Dedup entry was cleared — retrying processes the message
    mockGetOrFetchGroupKey.mockResolvedValue(fakeGroupKey);
    await handleServerMessage(msg);
    expect(mockUpsertThread).toHaveBeenCalledTimes(1);

    consoleSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// new_reply broadcast
// ---------------------------------------------------------------------------

describe('new_reply broadcast', () => {
  it('decrypts and upserts a reply', async () => {
    await handleServerMessage(makeNewReplyMessage());

    expect(mockGetOrFetchGroupKey).toHaveBeenCalledWith(testUUID('group-1'));
    expect(mockDecryptReplyBody).toHaveBeenCalledWith(
      'enc-reply-body',
      'reply-body-iv',
      fakeGroupKey,
      testUUID('group-1'),
    );

    expect(mockUpsertReply).toHaveBeenCalledTimes(1);
    const reply = mockUpsertReply.mock.calls[0][0];
    expect(reply.id).toBe(testUUID('reply-ws-1'));
    expect(reply.threadId).toBe(testUUID('thread-1'));
    expect(reply.authorUsername).toBe('bob');
    expect(reply.body).toBe('Decrypted Reply');
    expect(reply.depth).toBe(0);
    expect(reply.syncStatus).toBe('synced');
  });

  it('sets depth to 1 for nested replies (parentReplyId present)', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000002000,
      data: {
        type: 'new_reply',
        replyId: testUUID('reply-ws-nested'),
        threadId: testUUID('thread-1'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-3'),
        authorName: 'charlie',
        encryptedBody: 'enc-nested',
        bodyIv: 'nested-iv',
        parentReplyId: testUUID('reply-ws-1'),
        createdAt: '2026-04-01T11:30:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    const reply = mockUpsertReply.mock.calls[0][0];
    expect(reply.depth).toBe(1);
    expect(reply.parentReplyId).toBe(testUUID('reply-ws-1'));
  });

  it('calls ensureDmConversation before decryption', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000001000,
      data: {
        type: 'new_reply',
        replyId: testUUID('reply-ensure-dm-test'),
        threadId: testUUID('thread-1'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-2'),
        authorName: 'bob',
        encryptedBody: 'enc-reply-body',
        bodyIv: 'reply-body-iv',
        parentReplyId: null,
        createdAt: '2026-04-01T11:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    const { ensureDmConversation } = require('../../conversationService');
    expect(ensureDmConversation).toHaveBeenCalledWith(testUUID('group-1'));
  });

  // #883: the parent-thread bump and the conversation bump are ONE shared
  // implementation with postReply (threadService.applyReplyToParentThread).
  // This handler must not grow its own copy again — the two had drifted, and
  // this one never persisted the parent thread.
  it('delegates the parent-thread and conversation bump to applyReplyToParentThread', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000001000,
      data: {
        type: 'new_reply',
        replyId: testUUID('reply-bump-test'),
        threadId: testUUID('thread-1'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-2'),
        authorName: 'bob',
        encryptedBody: 'enc-reply-body',
        bodyIv: 'reply-body-iv',
        parentReplyId: null,
        createdAt: '2026-04-01T11:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    expect(mockApplyReplyToParentThread).toHaveBeenCalledWith(
      testUUID('group-1'),
      testUUID('thread-1'),
      new Date('2026-04-01T11:00:00Z').getTime(),
    );
    // The handler itself no longer touches either store action for the parent.
    expect(mockBumpLastMessageAt).not.toHaveBeenCalled();
    expect(mockUpsertThread).not.toHaveBeenCalled();
  });

  it('clears dedup entry on reply failure so message can be retried', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
    mockGetOrFetchGroupKey.mockRejectedValue(new Error('key unavailable'));

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000001000,
      data: {
        type: 'new_reply',
        replyId: testUUID('reply-fail-dedup'),
        threadId: testUUID('thread-1'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-2'),
        authorName: 'bob',
        encryptedBody: 'enc-reply-body',
        bodyIv: 'reply-body-iv',
        parentReplyId: null,
        createdAt: '2026-04-01T11:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    expect(consoleSpy).toHaveBeenCalledWith('[WS:new_reply_failed]');
    expect(mockUpsertReply).not.toHaveBeenCalled();

    mockGetOrFetchGroupKey.mockResolvedValue(fakeGroupKey);
    await handleServerMessage(msg);
    expect(mockUpsertReply).toHaveBeenCalledTimes(1);

    consoleSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// quarantine restore seam (#923 PR B2)
// ---------------------------------------------------------------------------

describe('quarantine restore seam (#923 PR B2)', () => {
  it('new_thread and new_reply restore', async () => {
    await handleServerMessage(makeNewThreadMessage());

    expect(mockRestoreQuarantinedThreads).toHaveBeenCalledTimes(1);
    expect(mockRestoreQuarantinedThreads).toHaveBeenCalledWith([testUUID('thread-ws-1')]);
    expect(mockUpsertThread).toHaveBeenCalledTimes(1);
    // The ORDER is the point: a restore AFTER the upsert would re-list a row
    // the exclusion Set still hides, so the next hydrate would drop it again.
    expect(mockRestoreQuarantinedThreads.mock.invocationCallOrder[0]).toBeLessThan(
      mockUpsertThread.mock.invocationCallOrder[0],
    );

    mockRestoreQuarantinedThreads.mockClear();

    // The reply's PARENT thread id, not the reply id.
    await handleServerMessage(makeNewReplyMessage());

    expect(mockRestoreQuarantinedThreads).toHaveBeenCalledTimes(1);
    expect(mockRestoreQuarantinedThreads).toHaveBeenCalledWith([testUUID('thread-1')]);
  });
});

// ---------------------------------------------------------------------------
// display_name_changed broadcast
// ---------------------------------------------------------------------------

describe('display_name_changed broadcast', () => {
  it('upserts contact with new displayName', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000003000,
      data: {
        type: 'display_name_changed',
        userId: testUUID('user-5'),
        displayName: 'New Name',
        timestamp: 1700000003000,
      },
    });

    await handleServerMessage(msg);

    expect(mockUpsertContact).toHaveBeenCalledWith({
      id: testUUID('user-5'),
      username: null,
      displayName: 'New Name',
      avatarPath: null,
      avatarEncryptedKey: null,
      avatarKeyIv: null,
      avatarDigest: null,
      localAvatarUri: null,
      conversationIds: [],
    });
  });
});

// ---------------------------------------------------------------------------
// owner_changed broadcast (#471)
// ---------------------------------------------------------------------------

describe('owner_changed broadcast', () => {
  const existingConversation = {
    id: testUUID('group-owned'),
    type: 'group' as const,
    name: 'My Orbit',
    memberCount: 5,
    active: true,
    lastMessageAt: 1700000000000,
    unreadCount: 0,
    lastReadAt: null,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    isCreator: false,
  };

  it('updates isCreator to true when new owner is the current user', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: TEST_USER_UUID,
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      upsertConversation: mockUpsertConversation,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      blockedUserIds: [],
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      contacts: {},
      conversations: { [testUUID('group-owned')]: existingConversation },
      threads: {},
    });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-owned'),
      timestamp: 1700000010000,
      data: {
        type: 'owner_changed',
        groupId: testUUID('group-owned'),
        newOwnerId: TEST_USER_UUID,
        previousOwnerId: testUUID('old-owner'),
        timestamp: 1700000010000,
      },
    });

    await handleServerMessage(msg);

    expect(mockUpsertConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        id: testUUID('group-owned'),
        name: 'My Orbit',
        isCreator: true,
      }),
    );
  });

  it('updates isCreator to false when new owner is a different user', async () => {
    const convAsCreator = { ...existingConversation, isCreator: true };
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: TEST_USER_UUID,
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      upsertConversation: mockUpsertConversation,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      blockedUserIds: [],
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      contacts: {},
      conversations: { [testUUID('group-owned')]: convAsCreator },
      threads: {},
    });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-owned'),
      timestamp: 1700000010000,
      data: {
        type: 'owner_changed',
        groupId: testUUID('group-owned'),
        newOwnerId: testUUID('other-user'),
        previousOwnerId: TEST_USER_UUID,
        timestamp: 1700000010000,
      },
    });

    await handleServerMessage(msg);

    expect(mockUpsertConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        id: testUUID('group-owned'),
        isCreator: false,
      }),
    );
  });

  it('handles unknown group gracefully without crashing', async () => {
    // Default store mock has no conversations
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-unknown'),
      timestamp: 1700000010000,
      data: {
        type: 'owner_changed',
        groupId: testUUID('group-unknown'),
        newOwnerId: TEST_USER_UUID,
        previousOwnerId: testUUID('old-owner'),
        timestamp: 1700000010000,
      },
    });

    await expect(handleServerMessage(msg)).resolves.toBeUndefined();
    expect(mockUpsertConversation).not.toHaveBeenCalled();
  });

  it('preserves all existing conversation fields', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: TEST_USER_UUID,
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      upsertConversation: mockUpsertConversation,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      blockedUserIds: [],
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      contacts: {},
      conversations: { [testUUID('group-owned')]: { ...existingConversation, unreadCount: 7 } },
      threads: {},
    });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-owned'),
      timestamp: 1700000010000,
      data: {
        type: 'owner_changed',
        groupId: testUUID('group-owned'),
        newOwnerId: TEST_USER_UUID,
        previousOwnerId: testUUID('old-owner'),
        timestamp: 1700000010000,
      },
    });

    await handleServerMessage(msg);

    expect(mockUpsertConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        id: testUUID('group-owned'),
        name: 'My Orbit',
        memberCount: 5,
        unreadCount: 7,
        isCreator: true,
      }),
    );
  });

  it('ignores owner_changed for DM (direct) conversations', async () => {
    const dmConversation = {
      ...existingConversation,
      id: testUUID('dm-conv'),
      type: 'direct' as const,
    };
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: TEST_USER_UUID,
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      upsertConversation: mockUpsertConversation,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      blockedUserIds: [],
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      contacts: {},
      conversations: { [testUUID('dm-conv')]: dmConversation },
      threads: {},
    });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('dm-conv'),
      timestamp: 1700000010000,
      data: {
        type: 'owner_changed',
        groupId: testUUID('dm-conv'),
        newOwnerId: TEST_USER_UUID,
        previousOwnerId: testUUID('old-owner'),
        timestamp: 1700000010000,
      },
    });

    await handleServerMessage(msg);

    expect(mockUpsertConversation).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// typing broadcast (removed from KNOWN_BROADCAST_TYPES — backend never broadcasts it)
// ---------------------------------------------------------------------------

describe('typing broadcast', () => {
  it('typing inside broadcast envelope is rejected by allow-list', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000004000,
      data: {
        type: 'typing',
        userId: testUUID('user-6'),
        conversationId: testUUID('group-1'),
      },
    });

    await handleServerMessage(msg);

    // Should be blocked by the allow-list guard
    expect(consoleSpy).toHaveBeenCalledWith('[WS:unknown_broadcast]');
    expect(mockAddTypingUser).not.toHaveBeenCalled();

    consoleSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// media_uploaded broadcast
// ---------------------------------------------------------------------------

describe('media_uploaded broadcast', () => {
  it('dispatches without error and does not upsert thread or reply', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000006000,
      data: {
        type: 'media_uploaded',
        mediaId: 'media-ws-1',
        groupId: testUUID('group-1'),
        authorId: testUUID('user-1'),
        encryptedMetadata: 'enc-meta-base64',
        sizeBytes: 1024,
        uploadedAt: '2026-04-01T12:00:00Z',
        expiresAt: '2026-05-01T12:00:00Z',
      },
    });

    await expect(handleServerMessage(msg)).resolves.toBeUndefined();

    // Should NOT trigger thread/reply upserts
    expect(mockUpsertThread).not.toHaveBeenCalled();
    expect(mockUpsertReply).not.toHaveBeenCalled();
  });

  it('is not blocked by the broadcast allow-list', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000007000,
      data: {
        type: 'media_uploaded',
        mediaId: 'media-ws-2',
        groupId: testUUID('group-1'),
        authorId: testUUID('user-2'),
        encryptedMetadata: 'enc-meta-base64',
        sizeBytes: 2048,
        uploadedAt: '2026-04-01T13:00:00Z',
        expiresAt: '2026-05-01T13:00:00Z',
      },
    });

    await handleServerMessage(msg);

    // Should NOT log [WS:unknown_broadcast] — it's a known type
    expect(consoleSpy).not.toHaveBeenCalledWith('[WS:unknown_broadcast]');

    consoleSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Dead broadcast entries removed (#193)
// ---------------------------------------------------------------------------

describe('dead broadcast entries removed', () => {
  it('wrap_key_request inside broadcast envelope is rejected by allow-list', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000008000,
      data: {
        type: 'wrap_key_request',
        groupId: testUUID('group-1'),
        targetUserId: 'target-user',
        targetIdentityPublicKey: 'key-base64',
      },
    });

    await handleServerMessage(msg);

    // Should be blocked by the allow-list guard
    expect(consoleSpy).toHaveBeenCalledWith('[WS:unknown_broadcast]');
    expect(mockSubmitWrappedKey).not.toHaveBeenCalled();

    consoleSpy.mockRestore();
  });

  it('wrapped_key_delivered inside broadcast envelope is rejected by allow-list', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000009000,
      data: {
        type: 'wrapped_key_delivered',
        groupId: testUUID('group-1'),
        senderUserId: 'sender-1',
      },
    });

    await handleServerMessage(msg);

    // Should be blocked by the allow-list guard
    expect(consoleSpy).toHaveBeenCalledWith('[WS:unknown_broadcast]');
    expect(mockEvictPendingCache).not.toHaveBeenCalled();

    consoleSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

describe('edge cases', () => {
  it('silently ignores invalid JSON', async () => {
    await expect(handleServerMessage('not json')).resolves.toBeUndefined();
  });

  it('silently ignores messages without type field', async () => {
    await expect(handleServerMessage('{}')).resolves.toBeUndefined();
  });

  it('silently ignores pong messages', async () => {
    const raw = JSON.stringify({ type: 'pong', timestamp: 1700000000000 });
    await expect(handleServerMessage(raw)).resolves.toBeUndefined();
    // No store calls
    expect(mockSetConnectionStatus).not.toHaveBeenCalled();
  });

  it('ignores unknown broadcast data.type (WS-05)', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000005000,
      data: {
        type: 'future_event',
        someField: 'value',
      },
    });

    await expect(handleServerMessage(msg)).resolves.toBeUndefined();
    expect(mockUpsertThread).not.toHaveBeenCalled();
    expect(mockUpsertReply).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// wrap_key_request handler
// ---------------------------------------------------------------------------

describe('wrap_key_request', () => {
  // wrap_key_request arrives as a top-level message (via sendToUser),
  // NOT inside a broadcast envelope.
  function makeWrapKeyRequest(groupId = testUUID('group-1'), targetUserId = testUUID('target-user')) {
    return JSON.stringify({
      type: 'wrap_key_request',
      groupId,
      targetUserId,
      targetIdentityPublicKey: 'ignored-base64',
    });
  }

  beforeEach(() => {
    mockGetOrFetchGroupKey.mockResolvedValue(fakeGroupKey);
    // Reset store mock — earlier tests (owner_changed, avatar_changed) use
    // mockReturnValue which survives clearAllMocks and would leave
    // setContactVerifiedStatus undefined, causing a silent TypeError.
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: TEST_USER_UUID,
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      upsertConversation: mockUpsertConversation,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      blockedUserIds: [],
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      setContactVerifiedStatus: mockSetContactVerifiedStatus,
      contacts: {},
      conversations: {},
      threads: {},
    });
  });

  it('wraps and submits the group key for the target user using payload key (no fetch)', async () => {
    await handleServerMessage(makeWrapKeyRequest());

    expect(mockGetOrFetchGroupKey).toHaveBeenCalledWith(testUUID('group-1'));
    // Server-carried key path: uses compareAndPersistIdentityKey, NOT fetchRemoteIdentityKeyBundle
    expect(mockCompareAndPersistIdentityKey).toHaveBeenCalledWith(testUUID('target-user'), expect.any(Uint8Array));
    expect(mockRefreshAndCompareIdentityKey).not.toHaveBeenCalled();
    expect(mockWrapGroupKey).toHaveBeenCalledWith(fakeGroupKey, expect.any(ArrayBuffer), testUUID('group-1'));
    expect(mockSubmitWrappedKey).toHaveBeenCalledWith(testUUID('group-1'), testUUID('target-user'), 'wrapped-key-base64');
  });

  it('deduplicates within 30s TTL', async () => {
    await handleServerMessage(makeWrapKeyRequest(testUUID('group-dedup'), testUUID('target-dedup')));
    await handleServerMessage(makeWrapKeyRequest(testUUID('group-dedup'), testUUID('target-dedup')));

    expect(mockSubmitWrappedKey).toHaveBeenCalledTimes(1);
  });

  it('returns early when userId is null', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValueOnce({
      userId: null,
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      blockedUserIds: [],
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      setContactVerifiedStatus: mockSetContactVerifiedStatus,
      contacts: {},
      threads: {},
    });

    await handleServerMessage(makeWrapKeyRequest(testUUID('group-auth'), testUUID('user-auth')));

    expect(mockSubmitWrappedKey).not.toHaveBeenCalled();
  });

  it('flags contact Unverified when payload key indicates identity change', async () => {
    const freshKey = new ArrayBuffer(33);
    new Uint8Array(freshKey).fill(0xff);
    mockCompareAndPersistIdentityKey.mockReturnValueOnce({
      publicKey: freshKey,
      identityChanged: true,
    });

    await handleServerMessage(makeWrapKeyRequest(testUUID('group-fresh'), testUUID('target-fresh')));

    // Uses server-carried key path, NOT the fetch path
    expect(mockCompareAndPersistIdentityKey).toHaveBeenCalledWith(
      testUUID('target-fresh'),
      expect.any(Uint8Array),
    );
    expect(mockRefreshAndCompareIdentityKey).not.toHaveBeenCalled();
    // Must wrap with the key returned by compareAndPersist
    expect(mockWrapGroupKey).toHaveBeenCalledWith(fakeGroupKey, freshKey, testUUID('group-fresh'));
    expect(mockSubmitWrappedKey).toHaveBeenCalledWith(
      testUUID('group-fresh'),
      testUUID('target-fresh'),
      'wrapped-key-base64',
    );
    // Must flag the contact as Unverified when identity changed
    expect(mockSetContactVerifiedStatus).toHaveBeenCalledWith(testUUID('target-fresh'), 2);
  });

  it('does NOT flag contact Unverified when payload key is unchanged', async () => {
    mockCompareAndPersistIdentityKey.mockReturnValueOnce({
      publicKey: new ArrayBuffer(33),
      identityChanged: false,
    });

    await handleServerMessage(makeWrapKeyRequest(testUUID('group-same'), testUUID('target-same')));

    expect(mockSetContactVerifiedStatus).not.toHaveBeenCalled();
    expect(mockSubmitWrappedKey).toHaveBeenCalledTimes(1);
  });

  it('clears dedup entry on error so retry succeeds', async () => {
    mockGetOrFetchGroupKey
      .mockRejectedValueOnce(new Error('key not available'))
      .mockResolvedValueOnce(fakeGroupKey);

    await handleServerMessage(makeWrapKeyRequest(testUUID('group-retry'), testUUID('user-retry')));
    await handleServerMessage(makeWrapKeyRequest(testUUID('group-retry'), testUUID('user-retry')));

    expect(mockGetOrFetchGroupKey).toHaveBeenCalledTimes(2);
    expect(mockSubmitWrappedKey).toHaveBeenCalledTimes(1);
  });

  // --- Server-carried key tests (PR-4 #528) ---

  it('falls back to refreshAndCompareIdentityKey when targetIdentityPublicKey is absent', async () => {
    const msg = JSON.stringify({
      type: 'wrap_key_request',
      groupId: testUUID('group-no-key'),
      targetUserId: testUUID('target-no-key'),
      // targetIdentityPublicKey intentionally omitted
    });

    await handleServerMessage(msg);

    expect(mockRefreshAndCompareIdentityKey).toHaveBeenCalledWith(
      testUUID('target-no-key'),
      TEST_USER_UUID,
    );
    expect(mockCompareAndPersistIdentityKey).not.toHaveBeenCalled();
    expect(mockSubmitWrappedKey).toHaveBeenCalledTimes(1);
  });

  it('falls back to refreshAndCompareIdentityKey when targetIdentityPublicKey is empty string', async () => {
    const msg = JSON.stringify({
      type: 'wrap_key_request',
      groupId: testUUID('group-empty-key'),
      targetUserId: testUUID('target-empty-key'),
      targetIdentityPublicKey: '',
    });

    await handleServerMessage(msg);

    expect(mockRefreshAndCompareIdentityKey).toHaveBeenCalledWith(
      testUUID('target-empty-key'),
      TEST_USER_UUID,
    );
    expect(mockCompareAndPersistIdentityKey).not.toHaveBeenCalled();
  });

  it('falls back to refreshAndCompareIdentityKey when normalizeIdentityKey throws (wrong length)', async () => {
    mockNormalizeIdentityKey.mockImplementationOnce(() => {
      throw new Error('Invalid identity key length');
    });

    const msg = JSON.stringify({
      type: 'wrap_key_request',
      groupId: testUUID('group-bad-len'),
      targetUserId: testUUID('target-bad-len'),
      targetIdentityPublicKey: 'garbage-base64-data',
    });

    await handleServerMessage(msg);

    // normalizeIdentityKey threw, so falls back to fetch path
    expect(mockRefreshAndCompareIdentityKey).toHaveBeenCalledWith(
      testUUID('target-bad-len'),
      TEST_USER_UUID,
    );
    expect(mockSubmitWrappedKey).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// wrapped_key_delivered handler
// ---------------------------------------------------------------------------

describe('wrapped_key_delivered', () => {
  // wrapped_key_delivered arrives as a top-level message (via sendToUser),
  // NOT inside a broadcast envelope.
  function makeDeliveredEvent(groupId = testUUID('group-1')) {
    return JSON.stringify({
      type: 'wrapped_key_delivered',
      groupId,
      senderUserId: 'sender-1',
    });
  }

  beforeEach(() => {
    mockGetOrFetchGroupKey.mockResolvedValue(fakeGroupKey);
  });

  it('evicts pending cache and fetches group key', async () => {
    await handleServerMessage(makeDeliveredEvent());

    expect(mockEvictPendingCache).toHaveBeenCalledWith(testUUID('group-1'));
    expect(mockGetOrFetchGroupKey).toHaveBeenCalledWith(testUUID('group-1'));
  });

  it('retries pending orbit name decrypt after key acquisition', async () => {
    const { retryPendingNameDecrypt } = jest.requireMock('../../conversationService');

    await handleServerMessage(makeDeliveredEvent(testUUID('group-name-retry')));

    expect(retryPendingNameDecrypt).toHaveBeenCalledWith(testUUID('group-name-retry'));
  });

  it('does not retry name decrypt when key fetch fails', async () => {
    const { retryPendingNameDecrypt } = jest.requireMock('../../conversationService');
    (retryPendingNameDecrypt as jest.Mock).mockClear();
    mockGetOrFetchGroupKey.mockRejectedValueOnce(new Error('fetch failed'));

    await handleServerMessage(makeDeliveredEvent(testUUID('group-name-retry-fail')));

    expect(retryPendingNameDecrypt).not.toHaveBeenCalled();
  });

  it('deduplicates within 30s TTL', async () => {
    await handleServerMessage(makeDeliveredEvent(testUUID('group-dedup-d')));
    await handleServerMessage(makeDeliveredEvent(testUUID('group-dedup-d')));

    expect(mockGetOrFetchGroupKey).toHaveBeenCalledTimes(1);
  });

  it('swallows errors without throwing', async () => {
    mockGetOrFetchGroupKey.mockRejectedValueOnce(new Error('fetch failed'));

    await expect(handleServerMessage(makeDeliveredEvent(testUUID('group-err')))).resolves.toBeUndefined();
  });

  // #912 / D11: the open read screen's load effect depends on this counter, so
  // the bump IS the reload. It must land after the key is actually in hand.
  it('bumps the group key generation after the key fetch resolves', async () => {
    await handleServerMessage(makeDeliveredEvent(testUUID('group-gen-bump')));

    expect(mockBumpGroupKeyGeneration).toHaveBeenCalledTimes(1);
    expect(mockBumpGroupKeyGeneration).toHaveBeenCalledWith(testUUID('group-gen-bump'));
  });

  it('does not bump the generation when the key fetch fails', async () => {
    mockGetOrFetchGroupKey.mockRejectedValueOnce(new Error('fetch failed'));

    await handleServerMessage(makeDeliveredEvent(testUUID('group-gen-nobump')));

    // Reloading on the promise of a key would only put the screen back into
    // the pending state it is already in.
    expect(mockBumpGroupKeyGeneration).not.toHaveBeenCalled();
  });

  it('bumps once per delivery, deduped with the fetch', async () => {
    const groupId = testUUID('group-gen-dedup');
    await handleServerMessage(makeDeliveredEvent(groupId));
    await handleServerMessage(makeDeliveredEvent(groupId));

    expect(mockGetOrFetchGroupKey).toHaveBeenCalledTimes(1);
    expect(mockBumpGroupKeyGeneration).toHaveBeenCalledTimes(1);
  });

  // #912: after a self-heal demote the NEXT wrapped_key_delivered is the heal
  // landing, but the event that exposed the dead envelope has usually already
  // claimed the group's dedup slot. The crypto layer clears it through the
  // import-free wrapDeliveryHook registry, which messageHandler fills at
  // module scope.
  it('processes a re-delivery once the crypto layer clears the dedup', async () => {
    const groupId = testUUID('group-dedup-cleared');

    await handleServerMessage(makeDeliveredEvent(groupId));
    await handleServerMessage(makeDeliveredEvent(groupId));
    expect(mockGetOrFetchGroupKey).toHaveBeenCalledTimes(1);

    clearWrapDeliveryDedup(groupId);
    await handleServerMessage(makeDeliveredEvent(groupId));

    expect(mockGetOrFetchGroupKey).toHaveBeenCalledTimes(2);
  });

  it('leaves other groups deduped when one is cleared', async () => {
    const cleared = testUUID('group-clear-a');
    const kept = testUUID('group-clear-b');

    await handleServerMessage(makeDeliveredEvent(cleared));
    await handleServerMessage(makeDeliveredEvent(kept));
    clearWrapDeliveryDedup(cleared);
    await handleServerMessage(makeDeliveredEvent(cleared));
    await handleServerMessage(makeDeliveredEvent(kept));

    // cleared: 2 fetches, kept: 1.
    expect(mockGetOrFetchGroupKey).toHaveBeenCalledTimes(3);
  });
});

// ---------------------------------------------------------------------------
// Production error logging (#190)
// ---------------------------------------------------------------------------

describe('production error logging', () => {
  let consoleSpy: jest.SpyInstance;

  beforeEach(() => {
    consoleSpy = jest.spyOn(console, 'error').mockImplementation();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it('logs [WS:parse_failure] on invalid JSON', async () => {
    await handleServerMessage('not json at all');

    expect(consoleSpy).toHaveBeenCalledWith('[WS:parse_failure]');
  });

  it('logs [WS:missing_type] when type field is absent', async () => {
    await handleServerMessage('{"data": "no-type"}');

    expect(consoleSpy).toHaveBeenCalledWith('[WS:missing_type]');
  });

  it('logs [WS:unknown_type] for unrecognized top-level type', async () => {
    const msg = JSON.stringify({ type: 'alien_message' });
    await handleServerMessage(msg);

    expect(consoleSpy).toHaveBeenCalledWith('[WS:unknown_type]');
  });

  it('logs [WS:unknown_broadcast] for unrecognized broadcast data.type', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'some_future_event',
      },
    });
    await handleServerMessage(msg);

    expect(consoleSpy).toHaveBeenCalledWith('[WS:unknown_broadcast]');
  });

  it('logs [WS:decrypt_retry] on decrypt failure before retry', async () => {
    mockDecryptThreadFields
      .mockRejectedValueOnce(new Error('AES-GCM auth failed'))
      .mockResolvedValueOnce({ title: 'Retried', body: 'Body' });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'new_thread',
        threadId: testUUID('thread-decrypt-retry-log'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-1'),
        authorName: 'alice',
        encryptedTitle: 'enc',
        encryptedBody: 'enc',
        titleIv: 'iv',
        bodyIv: 'iv',
        createdAt: '2026-04-01T10:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    expect(consoleSpy).toHaveBeenCalledWith('[WS:decrypt_retry]');
  });

  it('production error logs contain ONLY the category string, no dynamic data', async () => {
    // Unknown type — verify console.error is called with exactly 1 arg
    const msg = JSON.stringify({ type: 'alien_message' });
    await handleServerMessage(msg);

    const unknownTypeCall = consoleSpy.mock.calls.find(
      (args: unknown[]) => args[0] === '[WS:unknown_type]',
    );
    expect(unknownTypeCall).toBeDefined();
    expect(unknownTypeCall).toHaveLength(1); // Only the category string, no extra args
  });
});

// ---------------------------------------------------------------------------
// Unread count increment (#228)
// ---------------------------------------------------------------------------

describe('unread count increment', () => {
  afterEach(() => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: testUUID('test-user'),
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      blockedUserIds: [],
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      contacts: {},
      threads: {},
    });
  });

  it('increments unread when viewingConversationId differs from groupId (new_thread)', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'new_thread',
        threadId: testUUID('thread-unread-1'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-1'),
        authorName: 'alice',
        encryptedTitle: 'enc-title',
        encryptedBody: 'enc-body',
        titleIv: 'title-iv',
        bodyIv: 'body-iv',
        createdAt: '2026-04-01T10:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    expect(mockIncrementUnreadCount).toHaveBeenCalledWith(testUUID('group-1'));
  });

  it('does NOT increment unread when viewingConversationId === groupId (new_thread)', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: testUUID('test-user'),
      viewingConversationId: testUUID('group-1'),
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      blockedUserIds: [],
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      contacts: {},
      threads: {},
    });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'new_thread',
        threadId: testUUID('thread-unread-2'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-1'),
        authorName: 'alice',
        encryptedTitle: 'enc-title',
        encryptedBody: 'enc-body',
        titleIv: 'title-iv',
        bodyIv: 'body-iv',
        createdAt: '2026-04-01T10:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    expect(mockIncrementUnreadCount).not.toHaveBeenCalled();
  });

  it('increments unread when viewingConversationId differs from groupId (new_reply)', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'new_reply',
        replyId: testUUID('reply-unread-1'),
        threadId: testUUID('thread-1'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-2'),
        authorName: 'bob',
        encryptedBody: 'enc-reply-body',
        bodyIv: 'reply-body-iv',
        parentReplyId: null,
        createdAt: '2026-04-01T11:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    expect(mockIncrementUnreadCount).toHaveBeenCalledWith(testUUID('group-1'));
  });

  it('does NOT increment unread when viewingConversationId === groupId (new_reply)', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: testUUID('test-user'),
      viewingConversationId: testUUID('group-1'),
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      blockedUserIds: [],
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      contacts: {},
      threads: {},
    });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'new_reply',
        replyId: testUUID('reply-unread-2'),
        threadId: testUUID('thread-1'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-2'),
        authorName: 'bob',
        encryptedBody: 'enc-reply-body',
        bodyIv: 'reply-body-iv',
        parentReplyId: null,
        createdAt: '2026-04-01T11:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    expect(mockIncrementUnreadCount).not.toHaveBeenCalled();
  });
});


// ---------------------------------------------------------------------------
// avatar_changed broadcast
// ---------------------------------------------------------------------------

describe('avatar_changed broadcast', () => {
  it('updates avatarDigest and clears localAvatarUri for known contact', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: testUUID('test-user'),
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      contacts: {
        [testUUID('user-avatar')]: {
          id: testUUID('user-avatar'),
          username: 'bob',
          displayName: 'Bob',
          avatarPath: '/old/path.jpg',
          conversationIds: [testUUID('group-1')],
          avatarDigest: 'old-digest',
          localAvatarUri: 'file:///old/local.jpg',
        },
      },
    });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000010000,
      data: {
        type: 'avatar_changed',
        userId: testUUID('user-avatar'),
        avatarDigest: 'new-digest-abc',
        timestamp: 1700000010000,
      },
    });

    await handleServerMessage(msg);

    expect(mockUpsertContact).toHaveBeenCalledWith(
      expect.objectContaining({
        id: testUUID('user-avatar'),
        avatarDigest: 'new-digest-abc',
        localAvatarUri: null,
      }),
    );
  });

  it('calls invalidateAvatarCache with correct userId', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000011000,
      data: {
        type: 'avatar_changed',
        userId: testUUID('user-cache-test'),
        avatarDigest: 'digest-123',
        timestamp: 1700000011000,
      },
    });

    await handleServerMessage(msg);

    const { invalidateAvatarCache } = require('../../avatarService');
    expect(invalidateAvatarCache).toHaveBeenCalledWith(testUUID('user-cache-test'));
  });

  it('calls refreshContactAvatar for known contact', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: testUUID('test-user'),
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      contacts: {
        [testUUID('user-refresh')]: {
          id: testUUID('user-refresh'),
          username: 'carol',
          displayName: 'Carol',
          avatarPath: null,
          conversationIds: [testUUID('group-1')],
        },
      },
    });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000012000,
      data: {
        type: 'avatar_changed',
        userId: testUUID('user-refresh'),
        avatarDigest: 'new-digest',
        timestamp: 1700000012000,
      },
    });

    await handleServerMessage(msg);

    const { refreshContactAvatar } = require('../../conversationService');
    expect(refreshContactAvatar).toHaveBeenCalledWith(testUUID('user-refresh'));
  });

  it('does not call upsertContact or refreshContactAvatar for unknown contact', async () => {
    const unknownUserId = testUUID('unknown-contact');
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000013000,
      data: {
        type: 'avatar_changed',
        userId: unknownUserId,
        avatarDigest: 'some-digest',
        timestamp: 1700000013000,
      },
    });

    await handleServerMessage(msg);

    expect(mockUpsertContact).not.toHaveBeenCalled();
    const { refreshContactAvatar } = require('../../conversationService');
    expect(refreshContactAvatar).not.toHaveBeenCalled();
    // Cache is still invalidated even for unknown contacts
    const { invalidateAvatarCache } = require('../../avatarService');
    expect(invalidateAvatarCache).toHaveBeenCalledWith(unknownUserId);
  });

  it('handles null avatarDigest (avatar removed)', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: testUUID('test-user'),
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      contacts: {
        [testUUID('user-remove-avatar')]: {
          id: testUUID('user-remove-avatar'),
          username: 'dave',
          displayName: 'Dave',
          avatarPath: '/old.jpg',
          conversationIds: [testUUID('group-1')],
          avatarDigest: 'old-digest',
          localAvatarUri: 'file:///old.jpg',
        },
      },
    });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000014000,
      data: {
        type: 'avatar_changed',
        userId: testUUID('user-remove-avatar'),
        avatarDigest: null,
        timestamp: 1700000014000,
      },
    });

    await handleServerMessage(msg);

    expect(mockUpsertContact).toHaveBeenCalledWith(
      expect.objectContaining({
        avatarDigest: null,
        localAvatarUri: null,
      }),
    );
  });

  it('is not blocked by the broadcast allow-list', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation();

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: 1700000015000,
      data: {
        type: 'avatar_changed',
        userId: testUUID('user-allowlist'),
        avatarDigest: 'digest-x',
        timestamp: 1700000015000,
      },
    });

    await handleServerMessage(msg);

    expect(consoleSpy).not.toHaveBeenCalledWith('[WS:unknown_broadcast]');
    consoleSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// clearMessageHandlerState (#204)
// ---------------------------------------------------------------------------

describe('clearMessageHandlerState', () => {
  it('clears dedup state so previously seen messages are processed again', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'new_thread',
        threadId: testUUID('thread-clear-test'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-1'),
        authorName: 'alice',
        encryptedTitle: 'enc-title',
        encryptedBody: 'enc-body',
        titleIv: 'title-iv',
        bodyIv: 'body-iv',
        createdAt: '2026-04-01T10:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);
    expect(mockUpsertThread).toHaveBeenCalledTimes(1);

    clearMessageHandlerState();

    await handleServerMessage(msg);
    expect(mockUpsertThread).toHaveBeenCalledTimes(2);
  });

  it("clears the dropped blocked-thread map so its replies are no longer dropped", async () => {
    // #906 review: the map is session state keyed by thread, and after a
    // logout those ids belong to someone else's account.
    const blockedAuthor = testUUID('blocked-clear');
    const threadId = testUUID('thread-clear-dropped');
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: testUUID('test-user'),
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      blockedUserIds: [blockedAuthor],
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      contacts: {},
      threads: {},
    });

    await handleServerMessage(
      JSON.stringify({
        type: 'new_message',
        conversationId: testUUID('group-1'),
        timestamp: Date.now(),
        data: {
          type: 'new_thread',
          threadId,
          groupId: testUUID('group-1'),
          authorId: blockedAuthor,
          authorName: 'baduser',
          encryptedTitle: 'enc-title',
          encryptedBody: 'enc-body',
          titleIv: 'iv',
          bodyIv: 'iv',
          createdAt: '2026-06-06T00:00:00Z',
          media: [],
        },
      }),
    );
    expect(mockUpsertThread).not.toHaveBeenCalled();

    clearMessageHandlerState();

    await handleServerMessage(
      JSON.stringify({
        type: 'new_message',
        conversationId: testUUID('group-1'),
        timestamp: Date.now(),
        data: {
          type: 'new_reply',
          replyId: testUUID('reply-after-clear'),
          threadId,
          groupId: testUUID('group-1'),
          authorId: testUUID('innocent-after-clear'),
          authorName: 'innocent',
          encryptedBody: 'enc-body',
          bodyIv: 'iv',
          parentReplyId: null,
          createdAt: '2026-06-06T00:00:00Z',
          media: [],
        },
      }),
    );

    expect(mockUpsertReply).toHaveBeenCalled();
  });
});

// ============================================================
// blocked user guard
// ============================================================

describe('blocked user guard', () => {
  it('drops new_thread from blocked user', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: testUUID('test-user'),
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      blockedUserIds: [testUUID('blocked-user-1')],
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      contacts: {},
      threads: {},
    });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'new_thread',
        threadId: testUUID('thread-blocked-1'),
        groupId: testUUID('group-1'),
        authorId: testUUID('blocked-user-1'),
        authorName: 'baduser',
        encryptedTitle: 'enc-title',
        encryptedBody: 'enc-body',
        titleIv: 'iv',
        bodyIv: 'iv',
        createdAt: '2026-06-06T00:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);
    expect(mockUpsertThread).not.toHaveBeenCalled();
    expect(mockIncrementUnreadCount).not.toHaveBeenCalled();
  });

  it('drops new_reply from blocked user', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: testUUID('test-user'),
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      setConnectionStatus: mockSetConnectionStatus,
      setLastConnectedAt: mockSetLastConnectedAt,
      setReconnectAttempt: mockSetReconnectAttempt,
      blockedUserIds: [testUUID('blocked-user-2')],
      addTypingUser: mockAddTypingUser,
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      contacts: {},
      threads: {},
    });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'new_reply',
        replyId: testUUID('reply-blocked-1'),
        threadId: testUUID('thread-1'),
        groupId: testUUID('group-1'),
        authorId: testUUID('blocked-user-2'),
        authorName: 'baduser2',
        encryptedBody: 'enc-body',
        bodyIv: 'iv',
        parentReplyId: null,
        createdAt: '2026-06-06T00:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);
    expect(mockUpsertReply).not.toHaveBeenCalled();
    expect(mockIncrementUnreadCount).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Parent-thread author guard (#897)
  // -------------------------------------------------------------------------

  const parentGuardState = (blockedUserIds: string[]) => ({
    userId: testUUID('test-user'),
    viewingConversationId: null,
    upsertThread: mockUpsertThread,
    upsertReply: mockUpsertReply,
    upsertContact: mockUpsertContact,
    setConnectionStatus: mockSetConnectionStatus,
    setLastConnectedAt: mockSetLastConnectedAt,
    setReconnectAttempt: mockSetReconnectAttempt,
    blockedUserIds,
    addTypingUser: mockAddTypingUser,
    bumpLastMessageAt: mockBumpLastMessageAt,
    bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
    incrementUnreadCount: mockIncrementUnreadCount,
    contacts: {},
    threads: {},
  });

  const newReplyMessage = (threadId: string, authorId: string, replyId: string) =>
    JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'new_reply',
        replyId,
        threadId,
        groupId: testUUID('group-1'),
        authorId,
        authorName: 'innocent',
        encryptedBody: 'enc-body',
        bodyIv: 'iv',
        parentReplyId: null,
        createdAt: '2026-06-06T00:00:00Z',
        media: [],
      },
    });

  it("drops new_reply on a blocked author's thread", async () => {
    const blockedAuthor = testUUID('blocked-parent-author');
    (useAppStore.getState as jest.Mock).mockReturnValue(
      parentGuardState([blockedAuthor]),
    );
    // The reply's OWN author is not blocked — only the thread's author is.
    mockGetKnownThreadAuthorId.mockReturnValue(blockedAuthor);

    await handleServerMessage(
      newReplyMessage(
        testUUID('thread-by-blocked'),
        testUUID('innocent-replier'),
        testUUID('reply-on-blocked-thread'),
      ),
    );

    expect(mockUpsertReply).not.toHaveBeenCalled();
    expect(mockIncrementUnreadCount).not.toHaveBeenCalled();
    expect(mockApplyReplyToParentThread).not.toHaveBeenCalled();
    expect(mockDbSaveReply).not.toHaveBeenCalled();
  });

  it("drops a reply on a thread whose new_thread was dropped for a blocked author", async () => {
    const blockedAuthor = testUUID('blocked-user-3');
    const threadId = testUUID('thread-never-stored');
    (useAppStore.getState as jest.Mock).mockReturnValue(
      parentGuardState([blockedAuthor]),
    );
    // Nothing about this thread is ever written locally, so its author stays
    // unresolvable — the dropped-id set is the only way to recognise it.
    mockGetKnownThreadAuthorId.mockReturnValue(null);

    await handleServerMessage(
      JSON.stringify({
        type: 'new_message',
        conversationId: testUUID('group-1'),
        timestamp: Date.now(),
        data: {
          type: 'new_thread',
          threadId,
          groupId: testUUID('group-1'),
          authorId: blockedAuthor,
          authorName: 'baduser3',
          encryptedTitle: 'enc-title',
          encryptedBody: 'enc-body',
          titleIv: 'iv',
          bodyIv: 'iv',
          createdAt: '2026-06-06T00:00:00Z',
          media: [],
        },
      }),
    );
    expect(mockUpsertThread).not.toHaveBeenCalled();

    await handleServerMessage(
      newReplyMessage(threadId, testUUID('innocent-replier-2'), testUUID('reply-2')),
    );

    expect(mockUpsertReply).not.toHaveBeenCalled();
    expect(mockIncrementUnreadCount).not.toHaveBeenCalled();
    expect(mockApplyReplyToParentThread).not.toHaveBeenCalled();
    expect(mockDbSaveReply).not.toHaveBeenCalled();
  });

  it('lets replies through again once the dropped thread\'s author is unblocked', async () => {
    // #906 review: the guard re-asks the CURRENT blocked set, so an unblock —
    // local or hydrated from another device — self-corrects with no teardown
    // hook. A bare id Set would have gone on dropping this thread's replies
    // for the rest of the session.
    const blockedAuthor = testUUID('blocked-then-unblocked');
    const threadId = testUUID('thread-released-by-unblock');
    (useAppStore.getState as jest.Mock).mockReturnValue(
      parentGuardState([blockedAuthor]),
    );
    mockGetKnownThreadAuthorId.mockReturnValue(null);

    await handleServerMessage(
      JSON.stringify({
        type: 'new_message',
        conversationId: testUUID('group-1'),
        timestamp: Date.now(),
        data: {
          type: 'new_thread',
          threadId,
          groupId: testUUID('group-1'),
          authorId: blockedAuthor,
          authorName: 'baduser',
          encryptedTitle: 'enc-title',
          encryptedBody: 'enc-body',
          titleIv: 'iv',
          bodyIv: 'iv',
          createdAt: '2026-06-06T00:00:00Z',
          media: [],
        },
      }),
    );
    expect(mockUpsertThread).not.toHaveBeenCalled();

    // The author is unblocked; the thread is still unknown locally.
    (useAppStore.getState as jest.Mock).mockReturnValue(parentGuardState([]));

    await handleServerMessage(
      newReplyMessage(threadId, testUUID('innocent-after-unblock'), testUUID('reply-4')),
    );

    expect(mockUpsertReply).toHaveBeenCalled();
    expect(mockApplyReplyToParentThread).toHaveBeenCalled();
  });

  it('lets a reply through when the parent is unknown and was never dropped', async () => {
    (useAppStore.getState as jest.Mock).mockReturnValue(
      parentGuardState([testUUID('someone-else')]),
    );
    mockGetKnownThreadAuthorId.mockReturnValue(null);

    await handleServerMessage(
      newReplyMessage(
        testUUID('thread-unknown-locally'),
        testUUID('innocent-replier-3'),
        testUUID('reply-3'),
      ),
    );

    expect(mockUpsertReply).toHaveBeenCalled();
    expect(mockApplyReplyToParentThread).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// UUID validation guards (#328)
// ---------------------------------------------------------------------------

describe('UUID validation guards', () => {
  let consoleSpy: jest.SpyInstance;

  beforeEach(() => {
    consoleSpy = jest.spyOn(console, 'error').mockImplementation();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it('drops new_thread with invalid groupId', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: 'bad',
      timestamp: Date.now(),
      data: {
        type: 'new_thread',
        threadId: testUUID('t1'),
        groupId: 'not-a-uuid',
        authorId: testUUID('u1'),
        authorName: 'a',
        encryptedTitle: 'x',
        encryptedBody: 'x',
        titleIv: 'x',
        bodyIv: 'x',
        createdAt: '2026-01-01T00:00:00Z',
        media: [],
      },
    });
    await handleServerMessage(msg);
    expect(consoleSpy).toHaveBeenCalledWith('[WS:invalid_uuid]');
    expect(mockUpsertThread).not.toHaveBeenCalled();
  });

  it('drops new_reply with invalid replyId', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('g1'),
      timestamp: Date.now(),
      data: {
        type: 'new_reply',
        replyId: 'bad-id',
        threadId: testUUID('t1'),
        groupId: testUUID('g1'),
        authorId: testUUID('u1'),
        authorName: 'a',
        encryptedBody: 'x',
        bodyIv: 'x',
        parentReplyId: null,
        createdAt: '2026-01-01T00:00:00Z',
        media: [],
      },
    });
    await handleServerMessage(msg);
    expect(consoleSpy).toHaveBeenCalledWith('[WS:invalid_uuid]');
    expect(mockUpsertReply).not.toHaveBeenCalled();
  });

  it('drops wrap_key_request with invalid targetUserId', async () => {
    const msg = JSON.stringify({
      type: 'wrap_key_request',
      groupId: testUUID('g1'),
      targetUserId: 'not-uuid',
      targetIdentityPublicKey: 'base64key',
    });
    await handleServerMessage(msg);
    expect(consoleSpy).toHaveBeenCalledWith('[WS:invalid_uuid]');
    expect(mockSubmitWrappedKey).not.toHaveBeenCalled();
  });

  it('drops wrapped_key_delivered with invalid groupId', async () => {
    const msg = JSON.stringify({
      type: 'wrapped_key_delivered',
      groupId: '../traversal',
      senderUserId: testUUID('u1'),
    });
    await handleServerMessage(msg);
    expect(consoleSpy).toHaveBeenCalledWith('[WS:invalid_uuid]');
    expect(mockGetOrFetchGroupKey).not.toHaveBeenCalled();
  });

  it('drops display_name_changed with invalid userId', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('g1'),
      timestamp: Date.now(),
      data: {
        type: 'display_name_changed',
        userId: '__proto__',
        displayName: 'hacked',
        timestamp: Date.now(),
      },
    });
    await handleServerMessage(msg);
    expect(consoleSpy).toHaveBeenCalledWith('[WS:invalid_uuid]');
    expect(mockUpsertContact).not.toHaveBeenCalled();
  });

  it('drops avatar_changed with invalid userId', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('g1'),
      timestamp: Date.now(),
      data: {
        type: 'avatar_changed',
        userId: 'not-a-uuid',
        avatarDigest: 'digest',
        timestamp: Date.now(),
      },
    });
    await handleServerMessage(msg);
    expect(consoleSpy).toHaveBeenCalledWith('[WS:invalid_uuid]');
    expect(mockUpsertContact).not.toHaveBeenCalled();
  });

  it('drops owner_changed with invalid groupId (#471)', async () => {
    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('g1'),
      timestamp: Date.now(),
      data: {
        type: 'owner_changed',
        groupId: 'not-a-uuid',
        newOwnerId: testUUID('user-1'),
        previousOwnerId: testUUID('user-2'),
        timestamp: Date.now(),
      },
    });
    await handleServerMessage(msg);
    expect(consoleSpy).toHaveBeenCalledWith('[WS:invalid_uuid]');
    expect(mockUpsertConversation).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// DB write-through: handleNewThread and handleNewReply
// ---------------------------------------------------------------------------

describe('DB write-through', () => {
  it('handleNewThread: dbSaveThread called after decrypt', async () => {
    await handleServerMessage(makeNewThreadMessage());

    expect(mockDbSaveThread).toHaveBeenCalledTimes(1);
    const savedThread = mockDbSaveThread.mock.calls[0][0];
    expect(savedThread.id).toBe(testUUID('thread-ws-1'));
    expect(savedThread.title).toBe('Decrypted Title');
    expect(savedThread.syncStatus).toBe('synced');
  });

  it('handleNewReply: dbSaveReply called after decrypt', async () => {
    await handleServerMessage(makeNewReplyMessage());

    expect(mockDbSaveReply).toHaveBeenCalledTimes(1);
    const savedReply = mockDbSaveReply.mock.calls[0][0];
    expect(savedReply.id).toBe(testUUID('reply-ws-1'));
    expect(savedReply.body).toBe('Decrypted Reply');
    expect(savedReply.syncStatus).toBe('synced');
  });

  it('DB throws on new_thread, store upsert still called', async () => {
    mockDbSaveThread.mockImplementationOnce(() => { throw new Error('disk full'); });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'new_thread',
        threadId: testUUID('thread-db-throw'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-1'),
        authorName: 'alice',
        encryptedTitle: 'enc-title',
        encryptedBody: 'enc-body',
        titleIv: 'title-iv',
        bodyIv: 'body-iv',
        createdAt: '2026-04-01T10:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    expect(mockDbSaveThread).toHaveBeenCalledTimes(1);
    expect(mockUpsertThread).toHaveBeenCalledTimes(1);
  });

  it('DB throws on new_reply, store upsert still called', async () => {
    mockDbSaveReply.mockImplementationOnce(() => { throw new Error('disk full'); });

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'new_reply',
        replyId: testUUID('reply-db-throw'),
        threadId: testUUID('thread-1'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-2'),
        authorName: 'bob',
        encryptedBody: 'enc-reply-body',
        bodyIv: 'reply-body-iv',
        parentReplyId: null,
        createdAt: '2026-04-01T11:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    expect(mockDbSaveReply).toHaveBeenCalledTimes(1);
    expect(mockUpsertReply).toHaveBeenCalledTimes(1);
  });

  it('isDatabaseInitialized false — DB calls skipped for new_thread', async () => {
    mockIsDatabaseInitialized.mockReturnValueOnce(false);

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'new_thread',
        threadId: testUUID('thread-no-db'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-1'),
        authorName: 'alice',
        encryptedTitle: 'enc-title',
        encryptedBody: 'enc-body',
        titleIv: 'title-iv',
        bodyIv: 'body-iv',
        createdAt: '2026-04-01T10:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    expect(mockDbSaveThread).not.toHaveBeenCalled();
    expect(mockUpsertThread).toHaveBeenCalledTimes(1);
  });

  it('isDatabaseInitialized false — DB calls skipped for new_reply', async () => {
    mockIsDatabaseInitialized.mockReturnValueOnce(false);

    const msg = JSON.stringify({
      type: 'new_message',
      conversationId: testUUID('group-1'),
      timestamp: Date.now(),
      data: {
        type: 'new_reply',
        replyId: testUUID('reply-no-db'),
        threadId: testUUID('thread-1'),
        groupId: testUUID('group-1'),
        authorId: testUUID('user-2'),
        authorName: 'bob',
        encryptedBody: 'enc-reply-body',
        bodyIv: 'reply-body-iv',
        parentReplyId: null,
        createdAt: '2026-04-01T11:00:00Z',
        media: [],
      },
    });

    await handleServerMessage(msg);

    expect(mockDbSaveReply).not.toHaveBeenCalled();
    expect(mockUpsertReply).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// import_completed (#927)
// ---------------------------------------------------------------------------

describe('handleBroadcast — import_completed', () => {
  const mockLoadThreadsForGroup = loadThreadsForGroup as jest.MockedFunction<
    typeof loadThreadsForGroup
  >;
  const mockLoadMoreThreadsForGroup = loadMoreThreadsForGroup as jest.MockedFunction<
    typeof loadMoreThreadsForGroup
  >;
  const ORBIT = testUUID('import-orbit');

  const orbitRow = {
    id: ORBIT,
    type: 'group' as const,
    name: 'My Orbit',
    memberCount: 5,
    active: true,
    lastMessageAt: 1700000000000,
    unreadCount: 0,
    lastReadAt: null,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  };

  /**
   * Seed the store. `loaded` false means this session never loaded that
   * orbit's threads — `threadIdsByConversation[ORBIT]` is absent, which is a
   * different thing from a loaded orbit with no threads (`[]`).
   */
  function seed(
    options: { conversation?: unknown; loaded?: boolean } = {},
  ): void {
    const conversation = 'conversation' in options ? options.conversation : orbitRow;
    (useAppStore.getState as jest.Mock).mockReturnValue({
      userId: TEST_USER_UUID,
      viewingConversationId: null,
      upsertThread: mockUpsertThread,
      upsertReply: mockUpsertReply,
      upsertContact: mockUpsertContact,
      upsertConversation: mockUpsertConversation,
      blockedUserIds: [],
      bumpLastMessageAt: mockBumpLastMessageAt,
      bumpGroupKeyGeneration: mockBumpGroupKeyGeneration,
      incrementUnreadCount: mockIncrementUnreadCount,
      markThreadViewed: jest.fn(),
      contacts: {},
      conversations: conversation ? { [ORBIT]: conversation } : {},
      threads: {},
      threadIdsByConversation: options.loaded === false ? {} : { [ORBIT]: [] },
    });
  }

  function message(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      type: 'new_message',
      conversationId: ORBIT,
      timestamp: 1700000010000,
      data: {
        type: 'import_completed',
        groupId: ORBIT,
        importId: testUUID('import-session'),
        authorId: testUUID('importer'),
        createdPosts: 12,
        ...overrides,
      },
    });
  }

  beforeEach(() => {
    mockLoadThreadsForGroup.mockClear();
    mockLoadThreadsForGroup.mockResolvedValue([]);
    mockLoadMoreThreadsForGroup.mockClear();
    seed();
  });

  it('refetches the orbit exactly once, with no options — it MERGES', async () => {
    await handleServerMessage(message());

    expect(mockLoadThreadsForGroup).toHaveBeenCalledTimes(1);
    // ANOTHER member's import, so the refetch merges rather than reopening
    // (#923): the default `tail` keeps whatever this member has paged in, and
    // their scroll position with it. Pinned as EXACTLY one argument — passing
    // `{ tail: 'drop' }` here would yank the list back to its head under a
    // member who is reading it.
    expect(mockLoadThreadsForGroup).toHaveBeenCalledWith(ORBIT);
    expect(mockLoadThreadsForGroup.mock.calls[0]).toHaveLength(1);
    // A socket event never spends the member's page budget on its own.
    expect(mockLoadMoreThreadsForGroup).not.toHaveBeenCalled();
  });

  it('has NO unread, badge, recency or notification side effects', async () => {
    await handleServerMessage(message());

    expect(mockIncrementUnreadCount).not.toHaveBeenCalled();
    expect(mockBumpLastMessageAt).not.toHaveBeenCalled();
    expect(mockUpsertConversation).not.toHaveBeenCalled();
    expect(mockUpsertThread).not.toHaveBeenCalled();
    expect(mockDbSaveThread).not.toHaveBeenCalled();
  });

  it('swallows a rejected refetch', async () => {
    mockLoadThreadsForGroup.mockRejectedValue(new Error('network down'));

    // An unhandled rejection here would fail the suite.
    await expect(handleServerMessage(message())).resolves.toBeUndefined();
    expect(mockLoadThreadsForGroup).toHaveBeenCalledTimes(1);
  });

  it('refuses a malformed groupId without touching the network', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await handleServerMessage(message({ groupId: 'not-a-uuid' }));

    expect(mockLoadThreadsForGroup).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('[WS:invalid_uuid]');
    errorSpy.mockRestore();
  });

  it('skips an unknown conversation', async () => {
    seed({ conversation: null });
    await handleServerMessage(message());
    expect(mockLoadThreadsForGroup).not.toHaveBeenCalled();
  });

  it('skips a conversation that is not an orbit', async () => {
    seed({ conversation: { ...orbitRow, type: 'direct' as const } });
    await handleServerMessage(message());
    expect(mockLoadThreadsForGroup).not.toHaveBeenCalled();
  });

  it('skips an orbit whose threads this session never loaded', async () => {
    seed({ loaded: false });
    await handleServerMessage(message());
    expect(mockLoadThreadsForGroup).not.toHaveBeenCalled();
  });

  it('refetches a LOADED but empty orbit — [] is not the same as absent', async () => {
    seed({ loaded: true });
    await handleServerMessage(message());
    expect(mockLoadThreadsForGroup).toHaveBeenCalledTimes(1);
  });

  it('skips a session that created no posts', async () => {
    await handleServerMessage(message({ createdPosts: 0 }));
    expect(mockLoadThreadsForGroup).not.toHaveBeenCalled();
  });
});
