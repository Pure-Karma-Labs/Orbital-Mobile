/**
 * Tests for threadService — fetch, decrypt, and store orchestration for threads and replies.
 */

// ---------------------------------------------------------------------------
// Module mocks — must be declared before imports
// ---------------------------------------------------------------------------

jest.mock('../../database/repositories/threadRepository', () => ({
  saveThread: jest.fn(),
  saveThreadBatch: jest.fn(),
  getRecentThreadsForConversation: jest.fn(() => []),
  getThreadsByIds: jest.fn(() => []),
  getThread: jest.fn(() => null),
  // #923 PR B2 — the two reads the pruning pass's premises come from.
  getThreadIdsForConversation: jest.fn(() => []),
  getThreadPruneFacts: jest.fn(() => []),
}));

jest.mock('../../database/repositories/replyRepository', () => ({
  saveReply: jest.fn(),
  saveReplyBatch: jest.fn(),
  getRepliesForThread: jest.fn(() => []),
  deleteReply: jest.fn(),
  // P9's shield, read by the REAL threadPrunePass this suite runs against.
  getThreadIdsWithUnsyncedReplies: jest.fn(() => []),
}));

// #923 PR B2 — the quarantine table. The DB semantics are pinned against real
// SQLite in `threadQuarantineRepository.test.ts`; here it is a seam.
jest.mock('../../database/repositories/threadQuarantineRepository', () => ({
  getQuarantinedIdSet: jest.fn(() => new Set<string>()),
  quarantineThread: jest.fn(() => true),
  recordThreadCheck: jest.fn(),
  unquarantineThreads: jest.fn(() => [] as string[]),
  clearQuarantine: jest.fn(),
}));

// #923 PR B2 — P6b's veto read, issued by the real `threadPrunePass`. The real
// module would reach the API client.
jest.mock('../blockedUsersSync', () => ({
  fetchServerBlockedIds: jest.fn(() => Promise.resolve(new Set<string>())),
}));

// #923 PR B2 — THE ENGINE, mocked: these cases are about the service's WIRING
// (when a pass may run, what it may reason from, what it does with the report),
// never about the 404 loop. That loop has its own suites —
// `threadPruneConfirm.test.ts`, `threadQuarantine.test.ts`,
// `threadPruneMode.test.ts`. `../threadPrunePass` stays REAL: it is the state
// machine these cases reason about.
jest.mock('../threadPrune', () => ({
  runConfirmAndPrune: jest.fn(),
  clearPruneSession: jest.fn(),
}));

jest.mock('../../database/connection', () => ({
  isDatabaseInitialized: jest.fn(() => true),
}));

// Only the surface threadService imports. The real module would need a live
// DB handle (connection is mocked above), so nothing here may hit SQLite.
jest.mock('../../database/repositories/mediaRepository', () => ({
  getMedia: jest.fn(() => null),
  saveMedia: jest.fn(),
  getThreadLevelMedia: jest.fn(() => []),
  getMediaForReply: jest.fn(() => []),
  getMediaForThreadReplies: jest.fn(() => []),
  updateMediaParent: jest.fn(),
}));

// `processMediaMetadata` ends with a dynamic `import('./mediaPrefetchService')`
// whose drain is a long `setTimeout`, which outlives the suite.
jest.mock('../mediaPrefetchService', () => ({
  schedulePendingMediaDrain: jest.fn(),
}));

jest.mock('../media/mediaTeardown', () => ({
  teardownLocalMedia: jest.fn(() => Promise.resolve()),
  teardownMediaIds: jest.fn(() => Promise.resolve([])),
}));

jest.mock('../api/threads', () => ({
  getThread: jest.fn(),
  getGroupThreads: jest.fn(),
  getThreadReplies: jest.fn(),
  createReply: jest.fn(),
  createThread: jest.fn(),
}));

jest.mock('../crypto/contentCrypto', () => ({
  PendingWrapError: class PendingWrapError extends Error {
    constructor() {
      super('Group key not yet available (pending wrap)');
      this.name = 'PendingWrapError';
    }
  },
  decryptContent: jest.fn(),
  encryptContent: jest.fn(),
  getOrFetchGroupKey: jest.fn(),
}));

jest.mock('../../utils/uuid', () => ({
  generateUUID: jest.fn(() => 'client-uuid-000'),
}));

// Mock the zustand store — provide getState with mock actions
const mockUpsertThread = jest.fn();
const mockMarkThreadViewed = jest.fn();
const mockSetReplies = jest.fn();
const mockAppendReplies = jest.fn();
const mockAddOptimisticReply = jest.fn();
const mockUpdateReplySyncStatus = jest.fn();
const mockRemoveReply = jest.fn();
const mockUpsertReply = jest.fn();
const mockReplaceReply = jest.fn();
const mockReconcileReplies = jest.fn(() => [] as string[]);
const mockAddOptimisticThread = jest.fn();
const mockRemoveThread = jest.fn();
const mockSetThreads = jest.fn();
// #923 — the additive paging half of the slice, plus the paging slot the walk
// module is the single writer of.
const mockMergeThreads = jest.fn(() => 0);
const mockTrimThreadsToHead = jest.fn();
const mockCacheThreadEntities = jest.fn();
const mockSetThreadListPaging = jest.fn();
const mockClearThreadListPagingSlot = jest.fn();
const mockUpdateThreadSyncStatus = jest.fn();
const mockBumpLastMessageAt = jest.fn();
// #923 PR B2 — the narrow, reversible HIDE a quarantine applies.
const mockPurgeThreads = jest.fn();
// The media-index write `processMediaMetadata` makes. Supplied by the ONE case
// that drives that pipeline (see `… forgets processedMediaIds`) rather than in
// the shared state: with it present everywhere, every pre-existing case that
// maps a row carrying media would silently start running the whole media
// pipeline instead of bailing at this missing action.
const mockMergeMediaForThread = jest.fn();

jest.mock('../../stores/useAppStore', () => mockStoreModule());

/**
 * ONE store-mock module object, however many times this factory runs.
 *
 * `withPruneMode` (the `dismissMissingThreadLocally` section) calls
 * `jest.resetModules()`, which re-invokes every mock factory in this file. A
 * second `getState` jest.fn would split the suite in half: the top-level
 * `threadService` import stays bound to the FIRST store instance, while
 * `jest.requireMock` — the `beforeEach` and every helper below — would
 * configure the SECOND. State a case then set would simply not be the state
 * the code under test reads, and the case would fail (or worse, pass) for a
 * reason nowhere near itself.
 *
 * Cached on `globalThis` rather than in a module-scope `const`, because the
 * hoisted factory runs before any declaration in this file is initialised. A
 * FUNCTION DECLARATION for the same reason.
 */
function mockStoreModule(): { useAppStore: { getState: jest.Mock } } {
  const g = globalThis as {
    __threadServiceStoreMock?: { useAppStore: { getState: jest.Mock } };
  };
  g.__threadServiceStoreMock ??= {
    useAppStore: { getState: jest.fn(() => defaultStoreState()) },
  };
  return g.__threadServiceStoreMock;
}

/**
 * The state every case starts from — the ONE definition, used by the factory
 * default above and re-installed by the `beforeEach` below.
 *
 * A fresh object each call: cases mutate their copy through `setStoreThreads`
 * and friends, which replace the whole map.
 */
function defaultStoreState() {
  return {
    threads: {},
    replies: {},
    replyIdsByThread: {},
    markThreadViewed: mockMarkThreadViewed,
    upsertThread: mockUpsertThread,
    setReplies: mockSetReplies,
    appendReplies: mockAppendReplies,
    addOptimisticReply: mockAddOptimisticReply,
    updateReplySyncStatus: mockUpdateReplySyncStatus,
    removeReply: mockRemoveReply,
    upsertReply: mockUpsertReply,
    replaceReply: mockReplaceReply,
    reconcileReplies: mockReconcileReplies,
    addOptimisticThread: mockAddOptimisticThread,
    removeThread: mockRemoveThread,
    setThreads: mockSetThreads,
    mergeThreads: mockMergeThreads,
    trimThreadsToHead: mockTrimThreadsToHead,
    cacheThreadEntities: mockCacheThreadEntities,
    setThreadListPaging: mockSetThreadListPaging,
    clearThreadListPaging: mockClearThreadListPagingSlot,
    threadListPaging: {},
    updateThreadSyncStatus: mockUpdateThreadSyncStatus,
    bumpLastMessageAt: mockBumpLastMessageAt,
    // #906 review: the request-ordering token the recency reconcile reads.
    blockedUsersGeneration: 0,
    // #908: the slices deriveBlockedDmPeer reads on every send. It tolerates
    // missing ones by returning null, so they are supplied explicitly rather
    // than relied on to be absent.
    conversations: {},
    contacts: {},
    blockedUserIds: [],
    blockedUserProfiles: {},
    // #923 PR B2 — what the pruning seams read: the arm-time user snapshot
    // (`null` by default, which arms NO pass, so every pre-existing case stays
    // unpruned), P7's backup open-thread guard, the list keys a restore
    // re-lists into, and the narrow purge a hide applies.
    userId: null as string | null,
    activeThreadId: null as string | null,
    threadIdsByConversation: {} as Record<string, string[] | undefined>,
    purgeThreads: mockPurgeThreads,
  };
}

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { loadThread, loadReplies, postReply, hydrateThreadsFromLocal, hydrateRepliesFromLocal, loadThreadsForGroup, loadMoreThreadsForGroup, leaveThreadList, ensureThreadEntitiesCached, createNewThread, reconcileThreadReplies, applyReplyToParentThread, getKnownThreadAuthorId, dismissMissingThreadLocally, setPruneSuspended, processMediaMetadata, clearProcessedMediaIds, restoreQuarantinedThreads } from '../threadService';
import { saveThread as dbSaveThread, saveThreadBatch, getRecentThreadsForConversation, getThreadsByIds, getThread as dbGetThread, getThreadIdsForConversation, getThreadPruneFacts } from '../../database/repositories/threadRepository';
import { saveReply as dbSaveReply, saveReplyBatch, getRepliesForThread, deleteReply as dbDeleteReply, getThreadIdsWithUnsyncedReplies } from '../../database/repositories/replyRepository';
import { getQuarantinedIdSet, quarantineThread, unquarantineThreads } from '../../database/repositories/threadQuarantineRepository';
import { fetchServerBlockedIds } from '../blockedUsersSync';
import { runConfirmAndPrune } from '../threadPrune';
import { clearPrunePasses, peekPrunePass } from '../threadPrunePass';
import { withPruneMode } from '../../testUtils/withPruneMode';
import { isDatabaseInitialized } from '../../database/connection';
import { getMedia, getMediaForReply, saveMedia } from '../../database/repositories/mediaRepository';
import { teardownLocalMedia, teardownMediaIds } from '../media/mediaTeardown';
import { NotFoundError, RateLimitError, ServerError, ThreadRowMissingError, ValidationError } from '../api/errors';
import * as Sentry from '@sentry/react-native';
import { PendingWrapError } from '../crypto/contentCrypto';
import { getThread, getGroupThreads, getThreadReplies, createReply, createThread } from '../api/threads';
import {
  decryptContent,
  encryptContent,
  getOrFetchGroupKey,
} from '../crypto/contentCrypto';
import { clearThreadListPaging, peekWalk, walkHasMore } from '../threadListWalk';
import { PRUNE_RANGE_MARGIN_MS } from '../../config/pruneMode';
import { makeThread } from '../../testUtils/makeThread';
import type { MediaMetadata, ThreadResponse, ReplyResponse, ListRepliesResponse, CreateReplyResponse, CreateThreadResponse, ListThreadsResponse, ThreadListItem } from '../../types/api';
import type { Thread, Conversation, Contact } from '../../types/store';
import type { PruneRunContext, PruneRunReport } from '../threadPrune';

const mockGetThread = getThread as jest.MockedFunction<typeof getThread>;
const mockGetGroupThreads = getGroupThreads as jest.MockedFunction<typeof getGroupThreads>;
const mockGetThreadReplies = getThreadReplies as jest.MockedFunction<typeof getThreadReplies>;
const mockCreateReply = createReply as jest.MockedFunction<typeof createReply>;
const mockCreateThread = createThread as jest.MockedFunction<typeof createThread>;
const mockDecryptContent = decryptContent as jest.MockedFunction<typeof decryptContent>;
const mockEncryptContent = encryptContent as jest.MockedFunction<typeof encryptContent>;
const mockGetOrFetchGroupKey = getOrFetchGroupKey as jest.MockedFunction<typeof getOrFetchGroupKey>;

const mockDbSaveThread = dbSaveThread as jest.MockedFunction<typeof dbSaveThread>;
const mockSaveThreadBatch = saveThreadBatch as jest.MockedFunction<typeof saveThreadBatch>;
const mockGetRecentThreadsForConversation = getRecentThreadsForConversation as jest.MockedFunction<typeof getRecentThreadsForConversation>;
const mockGetThreadsByIds = getThreadsByIds as jest.MockedFunction<typeof getThreadsByIds>;
const mockDbGetThread = dbGetThread as jest.MockedFunction<typeof dbGetThread>;
const mockDbSaveReply = dbSaveReply as jest.MockedFunction<typeof dbSaveReply>;
const mockSaveReplyBatch = saveReplyBatch as jest.MockedFunction<typeof saveReplyBatch>;
const mockGetRepliesForThread = getRepliesForThread as jest.MockedFunction<typeof getRepliesForThread>;
const mockDbDeleteReply = dbDeleteReply as jest.MockedFunction<typeof dbDeleteReply>;
const mockGetMediaForReply = getMediaForReply as jest.MockedFunction<typeof getMediaForReply>;
const mockGetMedia = getMedia as jest.MockedFunction<typeof getMedia>;
const mockSaveMedia = saveMedia as jest.MockedFunction<typeof saveMedia>;
const mockTeardownLocalMedia = teardownLocalMedia as jest.MockedFunction<typeof teardownLocalMedia>;
const mockTeardownMediaIds = teardownMediaIds as jest.MockedFunction<typeof teardownMediaIds>;
const mockIsDatabaseInitialized = isDatabaseInitialized as jest.MockedFunction<typeof isDatabaseInitialized>;
// #923 PR B2
const mockGetThreadIdsForConversation = getThreadIdsForConversation as jest.MockedFunction<typeof getThreadIdsForConversation>;
const mockGetThreadPruneFacts = getThreadPruneFacts as jest.MockedFunction<typeof getThreadPruneFacts>;
const mockGetThreadIdsWithUnsyncedReplies = getThreadIdsWithUnsyncedReplies as jest.MockedFunction<typeof getThreadIdsWithUnsyncedReplies>;
const mockGetQuarantinedIdSet = getQuarantinedIdSet as jest.MockedFunction<typeof getQuarantinedIdSet>;
const mockQuarantineThread = quarantineThread as jest.MockedFunction<typeof quarantineThread>;
const mockUnquarantineThreads = unquarantineThreads as jest.MockedFunction<typeof unquarantineThreads>;
const mockFetchServerBlockedIds = fetchServerBlockedIds as jest.MockedFunction<typeof fetchServerBlockedIds>;
const mockRunConfirmAndPrune = runConfirmAndPrune as jest.MockedFunction<typeof runConfirmAndPrune>;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const fakeGroupKey = new Uint8Array(32).fill(0xab);

function makeThreadResponse(overrides: Partial<ThreadResponse> = {}): ThreadResponse {
  return {
    threadId: 'thread-1',
    groupId: 'group-1',
    authorId: 'user-1',
    authorUsername: 'alice',
    authorDisplayName: 'Alice',
    encryptedTitle: 'enc-title-base64',
    titleIv: 'title-iv-base64',
    encryptedBody: 'enc-body-base64',
    bodyIv: 'body-iv-base64',
    replyCount: 2,
    createdAt: '2026-04-01T10:00:00Z',
    media: [],
    ...overrides,
  };
}

function makeReplyResponse(overrides: Partial<ReplyResponse> = {}): ReplyResponse {
  return {
    replyId: 'reply-1',
    threadId: 'thread-1',
    authorId: 'user-2',
    authorUsername: 'bob',
    authorDisplayName: 'Bob',
    encryptedBody: 'enc-reply-base64',
    bodyIv: 'reply-iv-base64',
    parentReplyId: null,
    level: 0,
    createdAt: '2026-04-01T11:00:00Z',
    media: [],
    ...overrides,
  };
}

function makeThreadListItem(overrides: Partial<ThreadListItem> = {}): ThreadListItem {
  return {
    threadId: 'thread-1',
    groupId: 'group-1',
    authorId: 'user-1',
    authorUsername: 'alice',
    authorDisplayName: 'Alice',
    encryptedTitle: 'enc-title-base64',
    titleIv: 'title-iv-base64',
    encryptedBody: 'enc-body-base64',
    bodyIv: 'body-iv-base64',
    replyCount: 0,
    mediaCount: 0,
    createdAt: '2026-04-01T10:00:00Z',
    lastReplyAt: null,
    ...overrides,
  };
}

/**
 * What the mocked engine hands back (#923 PR B2).
 *
 * Counts only, plus the four id lists the SERVICE is responsible for acting on:
 * `restoredIds` (re-list), `hiddenIds` / `deletedIds` (idempotence) and
 * `mediaIds` (the dedup set). Everything defaults to "the engine did nothing",
 * so a case states only the field it is about.
 */
function pruneReport(overrides: Partial<PruneRunReport> = {}): PruneRunReport {
  return {
    candidates: 0,
    confirmed404: 0,
    rejected200: 0,
    otherOutcomes: 0,
    errors: 0,
    capped: false,
    positiveControl: 'skipped',
    allInsideCooldown: false,
    coverageDistinctIds: 0,
    coverageCachedIds: 0,
    retention: 'keep',
    complete: false,
    restoredIds: [],
    hiddenIds: [],
    deletedIds: [],
    mediaIds: [],
    threadsRemoved: 0,
    repliesRemoved: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  jest.clearAllMocks();
  mockMergeThreads.mockReturnValue(0);
  mockIsDatabaseInitialized.mockReturnValue(true);
  const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
    useAppStore: { getState: jest.Mock };
  };
  mockReconcileReplies.mockReset();
  mockReconcileReplies.mockReturnValue([]);
  // ONE definition of the starting state (see `defaultStoreState`), re-installed
  // per case because every helper below replaces the whole object.
  useAppStore.getState.mockReturnValue(defaultStoreState());
  // #923: the walk map is module state. Without this, one test's walked tail
  // makes the next test's `loadThreadsForGroup` merge instead of replace. It
  // runs AFTER the store mock above, because it writes through the slice.
  clearThreadListPaging();
  mockSetThreadListPaging.mockClear();
  mockClearThreadListPagingSlot.mockClear();
  // #923 PR B2: the pass map is module state too, and `pruneSuspended` is a
  // module Set. Cleared here so a stray timer from an earlier case can only
  // ever find a dead pass, and so one case's suspension cannot silence the next.
  clearPrunePasses();
  setPruneSuspended('group-1', false);
  // Defaults for the prune seams. `clearAllMocks` keeps implementations, so a
  // case's `mockReturnValue` would otherwise leak into every later case.
  mockGetThreadIdsForConversation.mockReturnValue([]);
  mockGetThreadPruneFacts.mockReturnValue([]);
  mockGetThreadIdsWithUnsyncedReplies.mockReturnValue([]);
  mockGetQuarantinedIdSet.mockReturnValue(new Set<string>());
  mockQuarantineThread.mockReturnValue(true);
  mockUnquarantineThreads.mockReturnValue([]);
  mockFetchServerBlockedIds.mockResolvedValue(new Set<string>());
  mockRunConfirmAndPrune.mockResolvedValue(pruneReport());
  clearProcessedMediaIds();
  mockGetOrFetchGroupKey.mockResolvedValue(fakeGroupKey);
  mockDecryptContent.mockImplementation((ciphertext: string) => {
    if (ciphertext.includes('title')) return 'Decrypted Title';
    if (ciphertext.includes('reply')) return 'Decrypted Reply Body';
    return 'Decrypted Body';
  });
  mockEncryptContent.mockReturnValue({
    ciphertext: 'encrypted-ciphertext',
    iv: 'encrypted-iv',
  });
});

// ---------------------------------------------------------------------------
// loadThread
// ---------------------------------------------------------------------------

describe('loadThread', () => {
  it('fetches thread, decrypts content, and upserts into store', async () => {
    const apiResponse = makeThreadResponse();
    mockGetThread.mockResolvedValue(apiResponse);

    const result = await loadThread('thread-1');

    expect(mockGetThread).toHaveBeenCalledWith('thread-1');
    expect(mockGetOrFetchGroupKey).toHaveBeenCalledWith('group-1');

    expect(mockDecryptContent).toHaveBeenCalledTimes(2);
    expect(mockDecryptContent).toHaveBeenCalledWith(
      'enc-title-base64',
      'title-iv-base64',
      fakeGroupKey,
      'group-1',
    );
    expect(mockDecryptContent).toHaveBeenCalledWith(
      'enc-body-base64',
      'body-iv-base64',
      fakeGroupKey,
      'group-1',
    );

    expect(mockUpsertThread).toHaveBeenCalledTimes(1);
    const upsertedThread = mockUpsertThread.mock.calls[0][0];
    expect(upsertedThread.id).toBe('thread-1');
    expect(upsertedThread.title).toBe('Decrypted Title');
    expect(upsertedThread.body).toBe('Decrypted Body');
    expect(upsertedThread.authorUsername).toBe('alice');
    expect(upsertedThread.conversationId).toBe('group-1');
    expect(upsertedThread.syncStatus).toBe('synced');

    expect(result.id).toBe('thread-1');
    expect(result.title).toBe('Decrypted Title');
  });

  it('handles null title and body gracefully', async () => {
    const apiResponse = makeThreadResponse({
      encryptedTitle: null,
      titleIv: null,
      encryptedBody: null,
      bodyIv: null,
    });
    mockGetThread.mockResolvedValue(apiResponse);

    const result = await loadThread('thread-1');

    expect(mockDecryptContent).not.toHaveBeenCalled();
    expect(result.title).toBeNull();
    expect(result.body).toBeNull();
  });

  it('converts ISO date strings to timestamps', async () => {
    const apiResponse = makeThreadResponse({
      createdAt: '2026-04-01T10:00:00Z',
    });
    mockGetThread.mockResolvedValue(apiResponse);

    const result = await loadThread('thread-1');

    expect(typeof result.createdAt).toBe('number');
    expect(result.createdAt).toBe(new Date('2026-04-01T10:00:00Z').getTime());
  });
});

// ---------------------------------------------------------------------------
// loadReplies
// ---------------------------------------------------------------------------

describe('loadReplies', () => {
  it('fetches replies, decrypts, and ALWAYS appends — even for the first page (#821)', async () => {
    const response: ListRepliesResponse = {
      replies: [makeReplyResponse({ replyId: 'reply-1' }), makeReplyResponse({ replyId: 'reply-2' })],
      media: [],
      totalCount: 5,
      hasMore: true,
    };
    mockGetThreadReplies.mockResolvedValue(response);

    const result = await loadReplies('thread-1', 'group-1');

    expect(mockGetThreadReplies).toHaveBeenCalledWith('thread-1', undefined);
    expect(mockGetOrFetchGroupKey).toHaveBeenCalledWith('group-1');
    expect(mockDecryptContent).toHaveBeenCalledTimes(2);

    // Page 1 no longer calls setReplies — appendReplies is the only path (#821)
    expect(mockAppendReplies).toHaveBeenCalledTimes(1);
    expect(mockSetReplies).not.toHaveBeenCalled();

    expect(result.replies).toHaveLength(2);
    expect(result.hasMore).toBe(true);
  });

  it('uses appendReplies for paginated (offset) requests', async () => {
    const response: ListRepliesResponse = {
      replies: [makeReplyResponse({ replyId: 'reply-3' })],
      media: [],
      totalCount: 3,
      hasMore: false,
    };
    mockGetThreadReplies.mockResolvedValue(response);

    const result = await loadReplies('thread-1', 'group-1', 20);

    expect(mockGetThreadReplies).toHaveBeenCalledWith('thread-1', 20);

    expect(mockAppendReplies).toHaveBeenCalledTimes(1);
    expect(mockSetReplies).not.toHaveBeenCalled();

    expect(result.hasMore).toBe(false);
  });

  it('returns rawCount and raw serverIds, including a reply that fails to decrypt', async () => {
    mockDecryptContent.mockImplementation((ciphertext: string) => {
      if (ciphertext === 'enc-reply-bad') {
        throw new Error('decrypt failed');
      }
      if (ciphertext.includes('reply')) return 'Decrypted Reply Body';
      return 'Decrypted Body';
    });
    const response: ListRepliesResponse = {
      replies: [
        makeReplyResponse({ replyId: 'reply-good' }),
        makeReplyResponse({ replyId: 'reply-bad', encryptedBody: 'enc-reply-bad' }),
      ],
      media: [],
      totalCount: 2,
      hasMore: false,
    };
    mockGetThreadReplies.mockResolvedValue(response);

    const result = await loadReplies('thread-1', 'group-1');

    // rawCount counts ALL server rows, decrypted or not
    expect(result.rawCount).toBe(2);
    // serverIds is raw, in response order, including the decrypt failure
    expect(result.serverIds).toEqual(['reply-good', 'reply-bad']);
    // The failed row never makes it into the decrypted replies
    expect(result.replies.map((r) => r.id)).toEqual(['reply-good']);
    expect(result.replies.find((r) => r.id === 'reply-bad')).toBeUndefined();
  });

  it('newIdCount is 0 when the page only re-returns ids already in the store', async () => {
    const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
      useAppStore: { getState: jest.Mock };
    };
    useAppStore.getState.mockReturnValue({
      threads: {},
      replies: {},
      replyIdsByThread: { 'thread-1': ['reply-1', 'reply-2'] },
      markThreadViewed: mockMarkThreadViewed,
      upsertThread: mockUpsertThread,
      setReplies: mockSetReplies,
      appendReplies: mockAppendReplies,
      addOptimisticReply: mockAddOptimisticReply,
      updateReplySyncStatus: mockUpdateReplySyncStatus,
      removeReply: mockRemoveReply,
      upsertReply: mockUpsertReply,
      replaceReply: mockReplaceReply,
      reconcileReplies: mockReconcileReplies,
      bumpLastMessageAt: mockBumpLastMessageAt,
    });
    const response: ListRepliesResponse = {
      replies: [makeReplyResponse({ replyId: 'reply-1' }), makeReplyResponse({ replyId: 'reply-2' })],
      media: [],
      totalCount: 2,
      hasMore: false,
    };
    mockGetThreadReplies.mockResolvedValue(response);

    const result = await loadReplies('thread-1', 'group-1');

    expect(result.newIdCount).toBe(0);
  });

  it('newIdCount counts only decrypted rows not already known to the store', async () => {
    const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
      useAppStore: { getState: jest.Mock };
    };
    useAppStore.getState.mockReturnValue({
      threads: {},
      replies: {},
      replyIdsByThread: { 'thread-1': ['reply-1'] },
      markThreadViewed: mockMarkThreadViewed,
      upsertThread: mockUpsertThread,
      setReplies: mockSetReplies,
      appendReplies: mockAppendReplies,
      addOptimisticReply: mockAddOptimisticReply,
      updateReplySyncStatus: mockUpdateReplySyncStatus,
      removeReply: mockRemoveReply,
      upsertReply: mockUpsertReply,
      replaceReply: mockReplaceReply,
      reconcileReplies: mockReconcileReplies,
      bumpLastMessageAt: mockBumpLastMessageAt,
    });
    const response: ListRepliesResponse = {
      replies: [makeReplyResponse({ replyId: 'reply-1' }), makeReplyResponse({ replyId: 'reply-2' })],
      media: [],
      totalCount: 2,
      hasMore: false,
    };
    mockGetThreadReplies.mockResolvedValue(response);

    const result = await loadReplies('thread-1', 'group-1');

    expect(result.newIdCount).toBe(1);
  });

  it('throws on a malformed 200 instead of reading it as an empty thread', async () => {
    // An empty `replies` array from a broken response would end the pass with
    // an empty keep-set and hand every loaded reply to the reconcile.
    mockGetThreadReplies.mockResolvedValue({
      media: [],
      totalCount: 0,
      hasMore: false,
    } as unknown as ListRepliesResponse);

    await expect(loadReplies('thread-1', 'group-1')).rejects.toThrow(/malformed/i);
    expect(mockAppendReplies).not.toHaveBeenCalled();
  });

  it('throws when hasMore is not a boolean', async () => {
    mockGetThreadReplies.mockResolvedValue({
      replies: [],
      media: [],
      totalCount: 0,
    } as unknown as ListRepliesResponse);

    await expect(loadReplies('thread-1', 'group-1')).rejects.toThrow(/malformed/i);
    expect(mockAppendReplies).not.toHaveBeenCalled();
  });

  it('maps reply fields correctly including authorUsername and level', async () => {
    const response: ListRepliesResponse = {
      replies: [
        makeReplyResponse({
          replyId: 'reply-1',
          authorUsername: 'charlie',
          level: 2,
          parentReplyId: 'reply-parent',
        }),
      ],
      media: [],
      totalCount: 1,
      hasMore: false,
    };
    mockGetThreadReplies.mockResolvedValue(response);

    const result = await loadReplies('thread-1', 'group-1');

    const reply = result.replies[0];
    expect(reply.authorUsername).toBe('charlie');
    expect(reply.depth).toBe(2);
    expect(reply.parentReplyId).toBe('reply-parent');
    expect(reply.syncStatus).toBe('synced');
  });
});

// ---------------------------------------------------------------------------
// reconcileThreadReplies
// ---------------------------------------------------------------------------

describe('reconcileThreadReplies', () => {
  it('removes dropped ids from the store and calls deleteReply for each', () => {
    mockReconcileReplies.mockReturnValue(['dropped-1', 'dropped-2']);

    const dropped = reconcileThreadReplies('thread-1', ['keep-1'], ['keep-1', 'dropped-1', 'dropped-2']);

    expect(mockReconcileReplies).toHaveBeenCalledWith(
      'thread-1',
      ['keep-1'],
      ['keep-1', 'dropped-1', 'dropped-2'],
    );
    expect(dropped).toEqual(['dropped-1', 'dropped-2']);
    expect(mockDbDeleteReply).toHaveBeenCalledTimes(2);
    expect(mockDbDeleteReply).toHaveBeenCalledWith('dropped-1');
    expect(mockDbDeleteReply).toHaveBeenCalledWith('dropped-2');
  });

  it('never deletes a decrypt-failed id that is in the keep set (store never drops it)', () => {
    // A decrypt-failed id is still a raw serverId, so it is passed in keepIds
    // and the store's reconcileReplies never drops it — deleteReply is never
    // called for it.
    mockReconcileReplies.mockReturnValue([]);

    const dropped = reconcileThreadReplies(
      'thread-1',
      ['decrypt-failed-id', 'keep-2'],
      ['decrypt-failed-id', 'keep-2'],
    );

    expect(dropped).toEqual([]);
    expect(mockDbDeleteReply).not.toHaveBeenCalled();
  });

  it('never deletes a pending row (store keeps it, so it is never in the dropped list)', () => {
    // reconcileReplies (the store action) already excludes pending rows from
    // what it drops; the service simply deletes whatever the store reports.
    mockReconcileReplies.mockReturnValue([]);

    const dropped = reconcileThreadReplies('thread-1', [], ['pending-1']);

    expect(dropped).toEqual([]);
    expect(mockDbDeleteReply).not.toHaveBeenCalled();
  });

  it('does not touch the DB when nothing drops', () => {
    mockReconcileReplies.mockReturnValue([]);

    reconcileThreadReplies('thread-1', ['a', 'b'], ['a', 'b']);

    expect(mockDbDeleteReply).not.toHaveBeenCalled();
  });

  it('hands the local media of every pruned reply to ONE batched teardown', async () => {
    mockReconcileReplies.mockReturnValue(['dropped-1', 'dropped-2']);
    mockGetMediaForReply.mockImplementation(
      (replyId: string) =>
        [
          {
            id: replyId === 'dropped-1' ? 'media-1' : 'media-2',
            local_path: `file:///whatever/media/${replyId}.jpg`,
            thumbnail_media_id: replyId === 'dropped-1' ? 'thumb-1' : null,
          },
        ] as unknown as ReturnType<typeof getMediaForReply>,
    );

    reconcileThreadReplies('thread-1', [], ['dropped-1', 'dropped-2']);
    // Teardown is detached (async, best-effort) — flush the microtask queue.
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockGetMediaForReply).toHaveBeenCalledWith('dropped-1');
    expect(mockGetMediaForReply).toHaveBeenCalledWith('dropped-2');
    // One call for the whole prune, carrying every collected id (#923) — the
    // per-id form must not be reached.
    expect(mockTeardownMediaIds).toHaveBeenCalledTimes(1);
    expect(mockTeardownMediaIds).toHaveBeenCalledWith(['media-1', 'media-2']);
    expect(mockTeardownLocalMedia).not.toHaveBeenCalled();
    // The thumbnail child is NOT expanded here any more: `teardownMediaIds`
    // follows `thumbnail_media_id` itself, so this service never reads the
    // child row (and cannot forget to).
    expect(mockGetMedia).not.toHaveBeenCalled();
  });

  it('does not tear down media when nothing was pruned', async () => {
    mockReconcileReplies.mockReturnValue([]);

    reconcileThreadReplies('thread-1', ['a'], ['a']);
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockGetMediaForReply).not.toHaveBeenCalled();
    expect(mockTeardownMediaIds).not.toHaveBeenCalled();
    expect(mockTeardownLocalMedia).not.toHaveBeenCalled();
  });

  it('skips DB deletes when the database is not initialized', () => {
    mockIsDatabaseInitialized.mockReturnValue(false);
    mockReconcileReplies.mockReturnValue(['dropped-1']);

    const dropped = reconcileThreadReplies('thread-1', [], ['dropped-1']);

    expect(dropped).toEqual(['dropped-1']);
    expect(mockDbDeleteReply).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// postReply
// ---------------------------------------------------------------------------

describe('postReply', () => {
  it('encrypts body, adds optimistic reply, and calls API', async () => {
    const createResponse: CreateReplyResponse = {
      replyId: 'server-reply-id',
      threadId: 'thread-1',
      createdAt: '2026-04-01T12:00:00Z',
      media: [],
    };
    mockCreateReply.mockResolvedValue(createResponse);

    const result = await postReply(
      'thread-1',
      'group-1',
      'Hello world',
      null,
      0,
      { authorId: 'user-1', authorUsername: 'alice' },
    );

    expect(mockEncryptContent).toHaveBeenCalledWith('Hello world', fakeGroupKey, 'group-1');

    expect(mockAddOptimisticReply).toHaveBeenCalledTimes(1);
    const optimistic = mockAddOptimisticReply.mock.calls[0][0];
    expect(optimistic.id).toBe('client-uuid-000');
    expect(optimistic.body).toBe('Hello world');
    expect(optimistic.authorUsername).toBe('alice');
    expect(optimistic.syncStatus).toBe('pending');
    expect(optimistic.parentReplyId).toBeNull();
    expect(optimistic.depth).toBe(0);

    expect(mockCreateReply).toHaveBeenCalledWith('thread-1', {
      encryptedBody: 'encrypted-ciphertext',
      bodyIv: 'encrypted-iv',
      parentReplyId: null,
    });

    // #821: ONE atomic swap via replaceReply, not removeReply + upsertReply
    expect(mockReplaceReply).toHaveBeenCalledTimes(1);
    expect(mockReplaceReply).toHaveBeenCalledWith(
      'client-uuid-000',
      expect.objectContaining({ id: 'server-reply-id', syncStatus: 'synced' }),
    );
    expect(mockRemoveReply).not.toHaveBeenCalled();
    expect(mockUpsertReply).not.toHaveBeenCalled();

    expect(result.syncStatus).toBe('synced');
    expect(result.id).toBe('server-reply-id');
  });

  it('removes the optimistic row and rethrows the ORIGINAL error on failure (#749/#747)', async () => {
    // The rethrow must be the same object: uploadTelemetry reads `instanceof
    // ApiError` off it for the status / api_code tags, which a rewrapped
    // `new Error('Failed to post reply')` erased.
    const err = new ServerError(500);
    mockCreateReply.mockRejectedValue(err);

    await expect(
      postReply('thread-1', 'group-1', 'Hello', null, 0, { authorId: 'user-1', authorUsername: 'alice' }),
    ).rejects.toBe(err);

    expect(mockAddOptimisticReply).toHaveBeenCalledTimes(1);

    // #749: failure path removes the optimistic row rather than marking it 'failed'
    expect(mockRemoveReply).toHaveBeenCalledTimes(1);
    expect(mockRemoveReply).toHaveBeenCalledWith('client-uuid-000');
    // upsertReply only fires on the success path — never reached when createReply rejects
    expect(mockUpsertReply).not.toHaveBeenCalled();
    // updateReplySyncStatus has no production caller after #749
    expect(mockUpdateReplySyncStatus).not.toHaveBeenCalled();
  });

  it('removes the optimistic row and rethrows a PendingWrapError from the key fetch (#749/#747)', async () => {
    const err = new PendingWrapError();
    mockGetOrFetchGroupKey.mockRejectedValue(err);

    await expect(
      postReply('thread-1', 'group-1', 'Hello', null, 0, { authorId: 'user-1', authorUsername: 'alice' }),
    ).rejects.toBe(err);

    // addOptimisticReply fires before the try block, so the row exists and must be removed
    expect(mockAddOptimisticReply).toHaveBeenCalledTimes(1);
    expect(mockRemoveReply).toHaveBeenCalledTimes(1);
    expect(mockRemoveReply).toHaveBeenCalledWith('client-uuid-000');
    expect(mockUpdateReplySyncStatus).not.toHaveBeenCalled();
  });

  it('bumps the parent thread replyCount and lastReplyAt after a successful post (#329)', async () => {
    const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
      useAppStore: { getState: jest.Mock };
    };
    useAppStore.getState.mockReturnValue({
      threads: {
        'thread-1': {
          id: 'thread-1',
          conversationId: 'group-1',
          authorId: 'user-1',
          authorUsername: 'alice',
          title: 'T',
          body: null,
          contentType: 'text',
          pinned: false,
          replyCount: 4,
          lastReplyAt: 1000,
          createdAt: 900,
          updatedAt: 1000,
          syncStatus: 'synced',
        },
      },
      replies: {},
      replyIdsByThread: {},
      markThreadViewed: mockMarkThreadViewed,
      upsertThread: mockUpsertThread,
      setReplies: mockSetReplies,
      appendReplies: mockAppendReplies,
      addOptimisticReply: mockAddOptimisticReply,
      updateReplySyncStatus: mockUpdateReplySyncStatus,
      removeReply: mockRemoveReply,
      upsertReply: mockUpsertReply,
      replaceReply: mockReplaceReply,
      reconcileReplies: mockReconcileReplies,
      bumpLastMessageAt: mockBumpLastMessageAt,
    });
    mockCreateReply.mockResolvedValue({
      replyId: 'server-reply-id',
      threadId: 'thread-1',
      createdAt: '2026-04-01T12:00:00Z',
      media: [],
    });

    await postReply('thread-1', 'group-1', 'Hi', null, 0, {
      authorId: 'user-1',
      authorUsername: 'alice',
    });

    expect(mockUpsertThread).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'thread-1',
        replyCount: 5,
        lastReplyAt: new Date('2026-04-01T12:00:00Z').getTime(),
      }),
    );
    expect(mockMarkThreadViewed).toHaveBeenCalledWith('thread-1');
  });

  it('does not crash when the parent thread is not in the store', async () => {
    mockCreateReply.mockResolvedValue({
      replyId: 'server-reply-id',
      threadId: 'thread-unknown',
      createdAt: '2026-04-01T12:00:00Z',
      media: [],
    });

    await expect(
      postReply('thread-unknown', 'group-1', 'Hi', null, 0, {
        authorId: 'user-1',
        authorUsername: 'alice',
      }),
    ).resolves.toBeDefined();

    expect(mockUpsertThread).not.toHaveBeenCalled();
    expect(mockMarkThreadViewed).toHaveBeenCalledWith('thread-unknown');
  });

  it('passes parentReplyId and depth for nested replies', async () => {
    const createResponse: CreateReplyResponse = {
      replyId: 'server-nested-reply',
      threadId: 'thread-1',
      createdAt: '2026-04-01T12:00:00Z',
      media: [],
    };
    mockCreateReply.mockResolvedValue(createResponse);

    await postReply(
      'thread-1',
      'group-1',
      'Nested reply',
      'parent-reply-1',
      2,
      { authorId: 'user-1', authorUsername: 'alice' },
    );

    const optimistic = mockAddOptimisticReply.mock.calls[0][0];
    expect(optimistic.parentReplyId).toBe('parent-reply-1');
    expect(optimistic.depth).toBe(2);

    expect(mockCreateReply).toHaveBeenCalledWith('thread-1', {
      encryptedBody: 'encrypted-ciphertext',
      bodyIv: 'encrypted-iv',
      parentReplyId: 'parent-reply-1',
    });
  });

  it('clamps the optimistic createdAt past the newest sibling when Date.now() is older (#821)', async () => {
    const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
      useAppStore: { getState: jest.Mock };
    };
    useAppStore.getState.mockReturnValue({
      threads: {},
      replies: {
        'sib-1': {
          id: 'sib-1',
          threadId: 'thread-1',
          parentReplyId: null,
          createdAt: 5_000,
        },
        // A different parent — must NOT count as a sibling
        'other-parent-1': {
          id: 'other-parent-1',
          threadId: 'thread-1',
          parentReplyId: 'some-other-parent',
          createdAt: 9_000,
        },
      },
      replyIdsByThread: { 'thread-1': ['sib-1', 'other-parent-1'] },
      markThreadViewed: mockMarkThreadViewed,
      upsertThread: mockUpsertThread,
      setReplies: mockSetReplies,
      appendReplies: mockAppendReplies,
      addOptimisticReply: mockAddOptimisticReply,
      updateReplySyncStatus: mockUpdateReplySyncStatus,
      removeReply: mockRemoveReply,
      upsertReply: mockUpsertReply,
      replaceReply: mockReplaceReply,
      reconcileReplies: mockReconcileReplies,
      bumpLastMessageAt: mockBumpLastMessageAt,
    });

    const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      mockCreateReply.mockResolvedValue({
        replyId: 'server-reply-id',
        threadId: 'thread-1',
        createdAt: '2026-04-01T12:00:00Z',
        media: [],
      });

      await postReply('thread-1', 'group-1', 'Hi', null, 0, {
        authorId: 'user-1',
        authorUsername: 'alice',
      });

      const optimistic = mockAddOptimisticReply.mock.calls[0][0];
      // newestSiblingCreatedAt (same threadId + parentReplyId=null) is 5000,
      // NOT 9000 (that row has a different parent) — clamp is 5000 + 1, not
      // Date.now()'s 1000.
      expect(optimistic.createdAt).toBe(5_001);
      expect(optimistic.updatedAt).toBe(5_001);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('uses Date.now() when it is newer than the newest sibling', async () => {
    const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
      useAppStore: { getState: jest.Mock };
    };
    useAppStore.getState.mockReturnValue({
      threads: {},
      replies: {
        'sib-1': {
          id: 'sib-1',
          threadId: 'thread-1',
          parentReplyId: null,
          createdAt: 1_000,
        },
      },
      replyIdsByThread: { 'thread-1': ['sib-1'] },
      markThreadViewed: mockMarkThreadViewed,
      upsertThread: mockUpsertThread,
      setReplies: mockSetReplies,
      appendReplies: mockAppendReplies,
      addOptimisticReply: mockAddOptimisticReply,
      updateReplySyncStatus: mockUpdateReplySyncStatus,
      removeReply: mockRemoveReply,
      upsertReply: mockUpsertReply,
      replaceReply: mockReplaceReply,
      reconcileReplies: mockReconcileReplies,
      bumpLastMessageAt: mockBumpLastMessageAt,
    });

    const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(50_000);
    try {
      mockCreateReply.mockResolvedValue({
        replyId: 'server-reply-id',
        threadId: 'thread-1',
        createdAt: '2026-04-01T12:00:00Z',
        media: [],
      });

      await postReply('thread-1', 'group-1', 'Hi', null, 0, {
        authorId: 'user-1',
        authorUsername: 'alice',
      });

      const optimistic = mockAddOptimisticReply.mock.calls[0][0];
      expect(optimistic.createdAt).toBe(50_000);
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// createNewThread failure
// ---------------------------------------------------------------------------

describe('createNewThread', () => {
  it('removes the optimistic row and rethrows the ORIGINAL error on failure (#749/#747)', async () => {
    const err = new ServerError(500);
    mockCreateThread.mockRejectedValue(err);

    await expect(
      createNewThread('group-1', 'My Thread Title', 'My thread body', {
        authorId: 'user-1',
        authorUsername: 'alice',
      }),
    ).rejects.toBe(err);

    expect(mockAddOptimisticThread).toHaveBeenCalledTimes(1);
    // #749: failure path removes the optimistic row rather than marking it 'failed'
    expect(mockRemoveThread).toHaveBeenCalledTimes(1);
    expect(mockRemoveThread).toHaveBeenCalledWith('client-uuid-000');
    // upsertThread only fires on the success path — never reached when createThread rejects
    expect(mockUpsertThread).not.toHaveBeenCalled();
    // updateThreadSyncStatus has no production caller after #749
    expect(mockUpdateThreadSyncStatus).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// contentType derivation (camera-icon fix)
// ---------------------------------------------------------------------------

describe('contentType derivation', () => {
  it('mapThreadListItem: mediaCount > 0 yields contentType "media"', async () => {
    const listResponse: ListThreadsResponse = {
      threads: [makeThreadListItem({ threadId: 'thread-media', mediaCount: 2 })],
      totalCount: 1,
      hasMore: false,
    };
    mockGetGroupThreads.mockResolvedValue(listResponse);

    const threads = await loadThreadsForGroup('group-1');

    expect(threads[0].contentType).toBe('media');
  });

  it('mapThreadListItem: mediaCount 0 yields contentType "text"', async () => {
    const listResponse: ListThreadsResponse = {
      threads: [makeThreadListItem({ threadId: 'thread-text', mediaCount: 0 })],
      totalCount: 1,
      hasMore: false,
    };
    mockGetGroupThreads.mockResolvedValue(listResponse);

    const threads = await loadThreadsForGroup('group-1');

    expect(threads[0].contentType).toBe('text');
  });

  it('mapThreadResponse/loadThread: non-empty media array yields contentType "media"', async () => {
    const apiResponse = makeThreadResponse({
      threadId: 'thread-with-media',
      media: [
        {
          mediaId: 'media-1',
          encryptedMetadata: null,
          sizeBytes: 1024,
          uploadedAt: '2026-04-01T10:00:00Z',
          expiresAt: null,
          contentType: 'image/jpeg',
          fileName: 'photo.jpg',
          blurHash: undefined,
          width: 100,
          height: 100,
          duration: undefined,
        },
      ],
    });
    mockGetThread.mockResolvedValue(apiResponse);

    const result = await loadThread('thread-with-media');

    expect(result.contentType).toBe('media');
  });

  it('mapThreadResponse/loadThread: empty media array yields contentType "text"', async () => {
    const apiResponse = makeThreadResponse({
      threadId: 'thread-no-media',
      media: [],
    });
    mockGetThread.mockResolvedValue(apiResponse);

    const result = await loadThread('thread-no-media');

    expect(result.contentType).toBe('text');
  });
});

// ---------------------------------------------------------------------------
// persistence write-through
// ---------------------------------------------------------------------------

describe('persistence write-through', () => {
  it('loadThread calls dbSaveThread after decrypt', async () => {
    const apiResponse = makeThreadResponse();
    mockGetThread.mockResolvedValue(apiResponse);

    await loadThread('thread-1');

    expect(mockDbSaveThread).toHaveBeenCalledTimes(1);
    const savedThread = mockDbSaveThread.mock.calls[0][0];
    expect(savedThread.id).toBe('thread-1');
    expect(savedThread.title).toBe('Decrypted Title');
    expect(savedThread.syncStatus).toBe('synced');
  });

  it('loadReplies calls saveReplyBatch with decrypted replies', async () => {
    const response: ListRepliesResponse = {
      replies: [makeReplyResponse({ replyId: 'reply-1' }), makeReplyResponse({ replyId: 'reply-2' })],
      media: [],
      totalCount: 2,
      hasMore: false,
    };
    mockGetThreadReplies.mockResolvedValue(response);

    await loadReplies('thread-1', 'group-1');

    expect(mockSaveReplyBatch).toHaveBeenCalledTimes(1);
    const [batchThreadId, batchReplies] = mockSaveReplyBatch.mock.calls[0];
    expect(batchThreadId).toBe('thread-1');
    expect(batchReplies).toHaveLength(2);
    expect(batchReplies[0].syncStatus).toBe('synced');
  });

  it('postReply calls dbSaveReply on server confirmation', async () => {
    const createResponse: CreateReplyResponse = {
      replyId: 'server-reply-id',
      threadId: 'thread-1',
      createdAt: '2026-04-01T12:00:00Z',
      media: [],
    };
    mockCreateReply.mockResolvedValue(createResponse);

    await postReply('thread-1', 'group-1', 'Hello', null, 0, { authorId: 'user-1', authorUsername: 'alice' });

    expect(mockDbSaveReply).toHaveBeenCalledTimes(1);
    const savedReply = mockDbSaveReply.mock.calls[0][0];
    expect(savedReply.id).toBe('server-reply-id');
    expect(savedReply.syncStatus).toBe('synced');
  });

  it('DB throws during loadThread, store upsert still called', async () => {
    mockDbSaveThread.mockImplementationOnce(() => { throw new Error('disk full'); });
    const apiResponse = makeThreadResponse();
    mockGetThread.mockResolvedValue(apiResponse);

    await expect(loadThread('thread-1')).resolves.toBeDefined();

    expect(mockUpsertThread).toHaveBeenCalledTimes(1);
  });

  it('DB throws during postReply, store upsert still called', async () => {
    mockDbSaveReply.mockImplementationOnce(() => { throw new Error('disk full'); });
    const createResponse: CreateReplyResponse = {
      replyId: 'server-reply-id',
      threadId: 'thread-1',
      createdAt: '2026-04-01T12:00:00Z',
      media: [],
    };
    mockCreateReply.mockResolvedValue(createResponse);

    const result = await postReply('thread-1', 'group-1', 'Hello', null, 0, { authorId: 'user-1', authorUsername: 'alice' });

    expect(result.id).toBe('server-reply-id');
    expect(mockReplaceReply).toHaveBeenCalledWith(
      'client-uuid-000',
      expect.objectContaining({ id: 'server-reply-id' }),
    );
  });

  it('isDatabaseInitialized false — DB functions not called, store still updated (loadThread)', async () => {
    // mockReturnValue, not ...Once: loadThread now asks twice — once for the
    // #883 recency fallback read, once for the write-through.
    mockIsDatabaseInitialized.mockReturnValue(false);
    const apiResponse = makeThreadResponse();
    mockGetThread.mockResolvedValue(apiResponse);

    const result = await loadThread('thread-1');

    expect(mockDbSaveThread).not.toHaveBeenCalled();
    expect(mockUpsertThread).toHaveBeenCalledTimes(1);
    expect(result.id).toBe('thread-1');
  });

  it('isDatabaseInitialized false — DB functions not called, store still updated (loadReplies)', async () => {
    mockIsDatabaseInitialized.mockReturnValueOnce(false);
    const response: ListRepliesResponse = {
      replies: [makeReplyResponse()],
      media: [],
      totalCount: 1,
      hasMore: false,
    };
    mockGetThreadReplies.mockResolvedValue(response);

    await loadReplies('thread-1', 'group-1');

    expect(mockSaveReplyBatch).not.toHaveBeenCalled();
    expect(mockAppendReplies).toHaveBeenCalledTimes(1);
  });

  it('loadThreadsForGroup calls saveThreadBatch with decrypted threads', async () => {
    const listResponse: ListThreadsResponse = {
      threads: [
        makeThreadListItem({ threadId: 'thread-1' }),
        makeThreadListItem({ threadId: 'thread-2' }),
      ],
      totalCount: 2,
      hasMore: false,
    };
    mockGetGroupThreads.mockResolvedValue(listResponse);

    await loadThreadsForGroup('group-1');

    expect(mockGetGroupThreads).toHaveBeenCalledWith('group-1', { sort: 'activity_desc' });
    expect(mockSaveThreadBatch).toHaveBeenCalledTimes(1);
    const [batchGroupId, batchThreads] = mockSaveThreadBatch.mock.calls[0];
    expect(batchGroupId).toBe('group-1');
    expect(batchThreads).toHaveLength(2);
    expect(batchThreads[0].syncStatus).toBe('synced');
    expect(mockSetThreads).toHaveBeenCalledWith(
      'group-1',
      expect.arrayContaining([
        expect.objectContaining({ id: 'thread-1' }),
        expect.objectContaining({ id: 'thread-2' }),
      ]),
      // The service reconciles recency itself (#897), so the slice must not
      // re-apply its never-lower merge on top of the decision.
      { authoritativeRecency: true },
    );
  });

  it('createNewThread calls dbSaveThread with the server-confirmed thread', async () => {
    const createResponse = {
      threadId: 'server-thread-id',
      groupId: 'group-1',
      createdAt: '2026-04-01T10:00:00Z',
      media: [],
    };
    mockCreateThread.mockResolvedValue(createResponse);

    const result = await createNewThread(
      'group-1',
      'My Thread Title',
      'My thread body',
      { authorId: 'user-1', authorUsername: 'alice' },
    );

    expect(mockDbSaveThread).toHaveBeenCalledTimes(1);
    const savedThread = mockDbSaveThread.mock.calls[0][0];
    expect(savedThread.id).toBe('server-thread-id');
    expect(savedThread.syncStatus).toBe('synced');
    expect(savedThread.conversationId).toBe('group-1');
    expect(result.id).toBe('server-thread-id');
    expect(result.syncStatus).toBe('synced');
  });

  it('createNewThread persists contentType "media" when the server response carries media', async () => {
    const createResponse = {
      threadId: 'server-thread-media',
      groupId: 'group-1',
      createdAt: '2026-04-01T10:00:00Z',
      media: [{ mediaId: 'media-1' }],
    } as unknown as CreateThreadResponse;
    mockCreateThread.mockResolvedValue(createResponse);

    const result = await createNewThread(
      'group-1',
      'Media Thread',
      'body',
      { authorId: 'user-1', authorUsername: 'alice' },
      { mediaIds: ['media-1'] },
    );

    expect(result.contentType).toBe('media');
    const savedThread = mockDbSaveThread.mock.calls[0][0];
    expect(savedThread.contentType).toBe('media');
  });
});

// ---------------------------------------------------------------------------
// hydration
// ---------------------------------------------------------------------------

describe('hydration', () => {
  it('hydrateThreadsFromLocal reads the BOUNDED local page and populates store (#923)', () => {
    const fakeThreads = [
      makeThread({
        id: 'thread-1',
        conversationId: 'conv-1',
        authorId: 'user-1',
        authorUsername: 'alice',
        title: 'Cached thread',
        body: null,
        contentType: 'text',
        pinned: false,
        replyCount: 0,
        lastReplyAt: null,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        syncStatus: 'synced',
      }),
    ];
    mockGetRecentThreadsForConversation.mockReturnValueOnce(fakeThreads);

    const mockSetThreads = jest.fn();
    const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
      useAppStore: { getState: jest.Mock };
    };
    useAppStore.getState.mockReturnValueOnce({
      threads: {},
      markThreadViewed: mockMarkThreadViewed,
      upsertThread: mockUpsertThread,
      setReplies: mockSetReplies,
      appendReplies: mockAppendReplies,
      addOptimisticReply: mockAddOptimisticReply,
      updateReplySyncStatus: mockUpdateReplySyncStatus,
      removeReply: mockRemoveReply,
      upsertReply: mockUpsertReply,
      setThreads: mockSetThreads,
    });

    hydrateThreadsFromLocal('conv-1');

    expect(mockGetRecentThreadsForConversation).toHaveBeenCalledWith('conv-1', 200);
    expect(mockSetThreads).toHaveBeenCalledWith('conv-1', fakeThreads);
  });

  it('hydrateThreadsFromLocal returns without store update when DB returns empty', () => {
    mockGetRecentThreadsForConversation.mockReturnValueOnce([]);

    // Do NOT queue a getState once-value here: hydrateThreadsFromLocal guards
    // behind `threads.length > 0`, so getState() is never called on the empty
    // path.  A stale once-value left in the queue would be consumed by the
    // next test and cause localSetReplies to receive the wrong mock object.
    hydrateThreadsFromLocal('conv-1');

    expect(mockSetReplies).not.toHaveBeenCalled();
  });

  it('hydrateRepliesFromLocal calls getRepliesForThread and populates store', () => {
    const fakeReplies = [
      {
        id: 'reply-1',
        threadId: 'thread-1',
        authorId: 'user-1',
        authorUsername: 'alice',
        body: 'Cached reply',
        parentReplyId: null,
        depth: 0,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        syncStatus: 'synced' as const,
      },
    ];
    mockGetRepliesForThread.mockReturnValueOnce(fakeReplies);

    const localSetReplies = jest.fn();
    const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
      useAppStore: { getState: jest.Mock };
    };
    useAppStore.getState.mockReturnValueOnce({
      setReplies: localSetReplies,
    });

    hydrateRepliesFromLocal('thread-1');

    expect(mockGetRepliesForThread).toHaveBeenCalledWith('thread-1');
    expect(localSetReplies).toHaveBeenCalledWith('thread-1', fakeReplies);
  });

  it('hydrateRepliesFromLocal returns without store update when DB returns empty', () => {
    mockGetRepliesForThread.mockReturnValueOnce([]);

    hydrateRepliesFromLocal('thread-1');

    expect(mockSetReplies).not.toHaveBeenCalled();
  });

  it('hydrateThreadsFromLocal swallows errors', () => {
    mockGetRecentThreadsForConversation.mockImplementationOnce(() => { throw new Error('DB error'); });

    expect(() => hydrateThreadsFromLocal('conv-1')).not.toThrow();
  });

  it('hydrateRepliesFromLocal swallows errors', () => {
    mockGetRepliesForThread.mockImplementationOnce(() => { throw new Error('DB error'); });

    expect(() => hydrateRepliesFromLocal('thread-1')).not.toThrow();
  });

  it('hydrateThreadsFromLocal no-ops when database not initialized', () => {
    mockIsDatabaseInitialized.mockReturnValueOnce(false);

    hydrateThreadsFromLocal('conv-1');

    expect(mockGetRecentThreadsForConversation).not.toHaveBeenCalled();
  });

  it('hydrateRepliesFromLocal no-ops when database not initialized', () => {
    mockIsDatabaseInitialized.mockReturnValueOnce(false);

    hydrateRepliesFromLocal('thread-1');

    expect(mockGetRepliesForThread).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #883 — activity recency never goes backwards
// ---------------------------------------------------------------------------

function makeStoredThread(overrides: Partial<Thread> = {}): Thread {
  return makeThread({
    id: 'thread-1',
    conversationId: 'group-1',
    authorId: 'user-1',
    authorUsername: 'alice',
    title: 'T',
    body: null,
    contentType: 'text',
    pinned: false,
    replyCount: 1,
    lastReplyAt: null,
    createdAt: 900,
    updatedAt: 900,
    syncStatus: 'synced',
    ...overrides,
  });
}

function setStoreThreads(threads: Record<string, Thread>): void {
  const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
    useAppStore: { getState: jest.Mock };
  };
  const current = useAppStore.getState();
  useAppStore.getState.mockReturnValue({ ...current, threads });
}

/**
 * Install a counting view of the store's `conversations` map.
 *
 * `conversationGate` is the ONLY reader of that slice on the thread-list page
 * path, so a property getter counts gate resolutions exactly — which is the
 * #927 invariant: the gate is a property of the conversation, not of the row,
 * so it is resolved once per PAGE no matter how many rows the page carries.
 */
function countConversationGateReads(
  conversations: Record<string, Conversation>,
): () => number {
  const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
    useAppStore: { getState: jest.Mock };
  };
  const current = useAppStore.getState();
  let reads = 0;
  // `defineProperty` on a copy, NOT a getter inside an object literal: Babel
  // compiles `{ ...spread, get x() {} }` by READING the getter once into a
  // plain value, which silently turns this counter into a constant 1 — it
  // passed a per-row mutation of the code under test before this was found.
  const state: Record<string, unknown> = { ...current };
  Object.defineProperty(state, 'conversations', {
    get: () => {
      reads += 1;
      return conversations;
    },
  });
  useAppStore.getState.mockReturnValue(state);
  return () => reads;
}

/** An orbit row, the gate answer that makes import flags readable. */
function orbitConversation(): Conversation {
  return {
    id: 'group-1',
    type: 'group',
    name: 'Family',
    memberCount: 3,
    active: true,
    lastMessageAt: null,
    unreadCount: 0,
    lastReadAt: null,
    createdAt: 900,
    updatedAt: 1000,
  };
}

/** Simulate a block/unblock landing: the generation token moves (#906 review). */
function setStoreBlockedGeneration(generation: number): void {
  const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
    useAppStore: { getState: jest.Mock };
  };
  const current = useAppStore.getState();
  useAppStore.getState.mockReturnValue({ ...current, blockedUsersGeneration: generation });
}

// ---------------------------------------------------------------------------
// One page, two paths (#923)
//
// `fetchAndApplyThreadPage` is the SINGLE pipeline behind the head refresh and
// every load-more page, and #883 / #897 / #906 are per-PAGE invariants — so the
// describes below run each case against BOTH paths. The modes differ only in
// how a page is requested and how it is written:
//
//  - head refresh: `{ sort: 'activity_desc' }`, two arguments, and the list is
//    REPLACED (`setThreads`);
//  - load-more page: `{ sort: 'created_desc', limit: 100 }` (plus `before` once
//    a cursor exists) with `{ retryOn429: false }`, merged ADDITIVELY
//    (`mergeThreads`) onto an already-open walk.
//
// The helpers these share with the #923 section at the end of the file live
// here because the parametrised describes run first.
// ---------------------------------------------------------------------------

/** One page of the list route, with the fields the walk reads. */
function listPage(overrides: Partial<ListThreadsResponse> = {}): ListThreadsResponse {
  return {
    threads: [makeThreadListItem()],
    totalCount: 1,
    hasMore: false,
    ...overrides,
  };
}

/** Open a conversation whose server has cursors and more rows than one page. */
async function openWalkedList(headIds: string[] = ['head-1']): Promise<void> {
  mockGetGroupThreads.mockResolvedValueOnce(
    listPage({
      threads: headIds.map((id) => makeThreadListItem({ threadId: id })),
      totalCount: 500,
      hasMore: true,
      nextCursor: 'head-cursor',
    }),
  );
  await loadThreadsForGroup('group-1');
  // The open itself replaced the list; tests here assert what the WALK does.
  mockGetGroupThreads.mockClear();
  mockSetThreads.mockClear();
  mockMergeThreads.mockClear();
  mockTrimThreadsToHead.mockClear();
  mockSaveThreadBatch.mockClear();
}

/** The arguments of the Nth getGroupThreads call. */
function listCall(index = 0): unknown[] {
  return mockGetGroupThreads.mock.calls[index] as unknown as unknown[];
}

/** The rows the Nth mergeThreads call was handed. */
function mergedRows(index = 0): Thread[] {
  const call = mockMergeThreads.mock.calls[index] as unknown as [string, Thread[], unknown];
  return call[1];
}

/** One way of fetching and applying a single thread-list page. */
interface ThreadPageMode {
  /** Names the mode in every parametrised test. */
  name: string;
  /** Put the conversation into the state this mode pages from. */
  open: () => Promise<void>;
  /** Fetch ONE page; resolves with the rows the service applied. */
  load: (groupId: string) => Promise<Thread[]>;
  /** The store write this mode makes — authoritative on both paths (#897). */
  write: jest.Mock;
  /** The full getGroupThreads argument list one page of this mode sends. */
  callArgs: (groupId: string) => unknown[];
  /** Whether a page that straddled a block is discarded whole (#906). */
  discardsOnBlockedChange: boolean;
  /**
   * How many times ONE page of this mode resolves the conversation gate (#927,
   * re-pinned for #923 PR B2).
   *
   * The invariant is per page MAPPING, never per row — see the describe below.
   * The head path resolves it TWICE for a different reason, and both are
   * deliberate: `capturePruneArmInput` asks P1 BEFORE the request goes out
   * (every premise a pass reasons from has to predate the response), and
   * `fetchAndApplyThreadPage` then asks again for the page it maps. A walk page
   * arms nothing, so it still resolves the gate exactly once.
   */
  gateReadsPerPage: number;
}

const THREAD_PAGE_MODES: ThreadPageMode[] = [
  {
    name: 'head refresh',
    // Nothing to open: the head page IS the open.
    open: () => Promise.resolve(),
    load: (groupId) => loadThreadsForGroup(groupId),
    write: mockSetThreads,
    callArgs: (groupId) => [groupId, { sort: 'activity_desc' }],
    discardsOnBlockedChange: false,
    // The arm-time P1 plus the page's own. See `gateReadsPerPage`.
    gateReadsPerPage: 2,
  },
  {
    name: 'load-more page',
    open: () => openWalkedList(),
    load: async (groupId) => {
      const result = await loadMoreThreadsForGroup(groupId);
      // Asserted here so a case can never pass on a page that was silently
      // skipped: every parametrised case below is about an APPLIED page.
      expect(result.status).toBe('loaded');
      return mergedRows();
    },
    write: mockMergeThreads,
    callArgs: (groupId) => [
      groupId,
      { sort: 'created_desc', limit: 100 },
      { retryOn429: false },
    ],
    discardsOnBlockedChange: true,
    gateReadsPerPage: 1,
  },
];

describe('#883 loadThread recency merge', () => {
  it('keeps the store lastReplyAt when the server OMITS the field', async () => {
    setStoreThreads({ 'thread-1': makeStoredThread({ lastReplyAt: 5000 }) });
    // `makeThreadResponse` omits lastReplyAt entirely — a 1.7.6-era backend.
    // Absent is NOT the same as null (#897): there is no server answer to be
    // authoritative about, so the never-lower merge still rules.
    mockGetThread.mockResolvedValue(makeThreadResponse());

    const result = await loadThread('thread-1');

    expect(result.lastReplyAt).toBe(5000);
    expect(mockDbSaveThread.mock.calls[0][0].lastReplyAt).toBe(5000);
    expect(mockUpsertThread.mock.calls[0][0].lastReplyAt).toBe(5000);
    // The decision was made here, so the slice is told not to merge again.
    expect(mockUpsertThread.mock.calls[0][1]).toEqual({ authoritativeRecency: true });
  });

  it('takes an explicit null lastReplyAt, lowering the stored value (#897)', async () => {
    // `last_reply_at: null` means "no reply counts for THIS viewer" since
    // Backend #306 — blocking the author of the only reply produces exactly
    // this response, and it has to clear the activity slot everywhere.
    setStoreThreads({ 'thread-1': makeStoredThread({ lastReplyAt: 5000 }) });
    mockGetThread.mockResolvedValue(makeThreadResponse({ lastReplyAt: null }));

    const result = await loadThread('thread-1');

    expect(result.lastReplyAt).toBeNull();
    expect(mockDbSaveThread.mock.calls[0][0].lastReplyAt).toBeNull();
    expect(mockUpsertThread.mock.calls[0][0].lastReplyAt).toBeNull();
    expect(mockUpsertThread.mock.calls[0][1]).toEqual({ authoritativeRecency: true });
  });

  it('takes the server lastReplyAt when it is newer than the store value', async () => {
    setStoreThreads({ 'thread-1': makeStoredThread({ lastReplyAt: 1000 }) });
    mockGetThread.mockResolvedValue(
      makeThreadResponse({ lastReplyAt: '2026-04-01T12:00:00Z' }),
    );

    const result = await loadThread('thread-1');

    expect(result.lastReplyAt).toBe(new Date('2026-04-01T12:00:00Z').getTime());
  });

  it('falls back to the SQLite row when the store is empty (cold push open)', async () => {
    // Seeded TWICE: on the cold-open path (no conversation row yet) the
    // import carry-forward reads the same row before the recency merge does
    // (#927), so a single `Once` would be consumed by the wrong caller.
    mockDbGetThread
      .mockReturnValueOnce(makeStoredThread({ lastReplyAt: 7000 }))
      .mockReturnValueOnce(makeStoredThread({ lastReplyAt: 7000 }));
    // Field omitted: the legacy never-lower path, now against the disk row.
    mockGetThread.mockResolvedValue(makeThreadResponse());

    const result = await loadThread('thread-1');

    expect(mockDbGetThread).toHaveBeenCalledWith('thread-1');
    expect(result.lastReplyAt).toBe(7000);
    // The DB write must carry the merged value — dbSaveThread runs before the
    // store upsert, so it has no slice-level guard behind it.
    expect(mockDbSaveThread.mock.calls[0][0].lastReplyAt).toBe(7000);
  });

  it('lets an explicit null lower a value that exists only on disk (#897)', async () => {
    // A DB-only row can never carry a mid-request bump (the WS path upserts
    // the store before it persists), so the server value wins outright.
    // Seeded TWICE: on the cold-open path (no conversation row yet) the
    // import carry-forward reads the same row before the recency merge does
    // (#927), so a single `Once` would be consumed by the wrong caller.
    mockDbGetThread
      .mockReturnValueOnce(makeStoredThread({ lastReplyAt: 7000 }))
      .mockReturnValueOnce(makeStoredThread({ lastReplyAt: 7000 }));
    mockGetThread.mockResolvedValue(makeThreadResponse({ lastReplyAt: null }));

    const result = await loadThread('thread-1');

    expect(result.lastReplyAt).toBeNull();
    expect(mockDbSaveThread.mock.calls[0][0].lastReplyAt).toBeNull();
    expect(mockUpsertThread.mock.calls[0][0].lastReplyAt).toBeNull();
  });

  it('does not read SQLite when the database is not initialized', async () => {
    mockIsDatabaseInitialized.mockReturnValue(false);
    mockGetThread.mockResolvedValue(makeThreadResponse({ lastReplyAt: null }));

    const result = await loadThread('thread-1');

    expect(mockDbGetThread).not.toHaveBeenCalled();
    expect(result.lastReplyAt).toBeNull();
  });

  it('still resolves when the SQLite read throws', async () => {
    mockDbGetThread.mockImplementationOnce(() => {
      throw new Error('DB error');
    });
    mockGetThread.mockResolvedValue(
      makeThreadResponse({ lastReplyAt: '2026-04-01T12:00:00Z' }),
    );

    const result = await loadThread('thread-1');

    expect(result.lastReplyAt).toBe(new Date('2026-04-01T12:00:00Z').getTime());
    expect(mockUpsertThread).toHaveBeenCalledTimes(1);
  });

  it('maps an unparseable server lastReplyAt to null, never NaN', async () => {
    mockGetThread.mockResolvedValue(makeThreadResponse({ lastReplyAt: 'not-a-date' }));

    const result = await loadThread('thread-1');

    expect(result.lastReplyAt).toBeNull();
  });
});

describe.each(THREAD_PAGE_MODES)('#883 thread list page — $name', (mode) => {
  beforeEach(() => mode.open());

  it('requests the sort this page mode is defined by', async () => {
    // The head page is `activity_desc` (#883): both screens order by latest
    // activity, so the server's page has to be the most ACTIVE threads. The
    // walk runs on `created_desc` instead — its cursor is a creation position,
    // and the head cursor is bound to the other sort — and opts out of the 429
    // retry, because the member taps to retry a parked walk.
    mockGetGroupThreads.mockResolvedValue(listPage());

    await mode.load('group-1');

    expect(listCall()).toEqual(mode.callArgs('group-1'));
  });

  it('maps an unparseable list lastReplyAt to null, never NaN', async () => {
    mockGetGroupThreads.mockResolvedValue(
      listPage({ threads: [makeThreadListItem({ lastReplyAt: 'garbage' })] }),
    );

    const threads = await mode.load('group-1');

    expect(threads[0].lastReplyAt).toBeNull();
  });

  it('keeps a reply applied DURING the request, lastReplyAt and replyCount together', async () => {
    // thread-1 is at 1000/4 when the request goes out; a WS reply bumps the
    // store row to 9000/5 while it is in flight, and the response (computed
    // before that reply) carries null/0. Only the pre-request snapshot can
    // tell this apart from a per-viewer lowering (#897) — and the pair has to
    // move together, or the slot and the count disagree. saveThreadBatch
    // overwrites every non-id column (an UPSERT since migration 011), so the
    // live pair must reach SQLite too. The snapshot
    // is taken per PAGE, so a walk page protects a mid-request reply exactly
    // as the head refresh does.
    setStoreThreads({
      'thread-1': makeStoredThread({ lastReplyAt: 1000, replyCount: 4 }),
    });
    mockGetGroupThreads.mockImplementationOnce(async () => {
      setStoreThreads({
        'thread-1': makeStoredThread({ lastReplyAt: 9000, replyCount: 5 }),
      });
      return listPage({
        threads: [makeThreadListItem({ lastReplyAt: null, replyCount: 0 })],
      });
    });

    const threads = await mode.load('group-1');

    expect(threads[0].lastReplyAt).toBe(9000);
    expect(threads[0].replyCount).toBe(5);
    const [, batchThreads] = mockSaveThreadBatch.mock.calls[0];
    expect(batchThreads[0].lastReplyAt).toBe(9000);
    expect(batchThreads[0].replyCount).toBe(5);
    expect(mode.write).toHaveBeenCalledWith(
      'group-1',
      [expect.objectContaining({ lastReplyAt: 9000, replyCount: 5 })],
      { authoritativeRecency: true },
    );
  });

  it('falls back to the SQLite row for the batch merge when the field is omitted', async () => {
    // TWO readers, two mocks (#923): the cold-open import carry-forward still
    // reads one row at a time (`dbGetThread`), while the page's recency
    // fallback is now ONE batched read for every row the store does not hold.
    mockDbGetThread.mockReturnValueOnce(makeStoredThread({ lastReplyAt: 7000 }));
    mockGetThreadsByIds.mockReturnValueOnce([makeStoredThread({ lastReplyAt: 7000 })]);
    mockGetGroupThreads.mockResolvedValue(
      // Explicitly omitted: the fixture default is `null`, which is now an
      // authoritative "no counted reply" rather than "not sent" (#897).
      listPage({ threads: [makeThreadListItem({ lastReplyAt: undefined })] }),
    );

    await mode.load('group-1');

    const [, batchThreads] = mockSaveThreadBatch.mock.calls[0];
    expect(batchThreads[0].lastReplyAt).toBe(7000);
  });

  it('lets an explicit null lower a batch value that exists only on disk (#897)', async () => {
    // TWO readers, two mocks (#923): the cold-open import carry-forward still
    // reads one row at a time (`dbGetThread`), while the page's recency
    // fallback is now ONE batched read for every row the store does not hold.
    mockDbGetThread.mockReturnValueOnce(makeStoredThread({ lastReplyAt: 7000 }));
    mockGetThreadsByIds.mockReturnValueOnce([makeStoredThread({ lastReplyAt: 7000 })]);
    mockGetGroupThreads.mockResolvedValue(
      listPage({ threads: [makeThreadListItem({ lastReplyAt: null })] }),
    );

    await mode.load('group-1');

    const [, batchThreads] = mockSaveThreadBatch.mock.calls[0];
    expect(batchThreads[0].lastReplyAt).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #897 — a per-viewer server value may LOWER the stored recency
// ---------------------------------------------------------------------------

describe.each(THREAD_PAGE_MODES)(
  '#897 thread list page authoritative recency — $name',
  (mode) => {
  beforeEach(() => mode.open());

  it('stores the server null over a higher local value when nothing moved mid-request', async () => {
    // THE ISSUE: blocking the member whose reply lifted thread-1 drops that
    // reply from this viewer's last_reply_at/reply_count (Backend #306). The
    // old unconditional max-merge pinned the thread at 9000 forever while the
    // count fell to 0, so the activity slot and the badge disagreed.
    setStoreThreads({
      'thread-1': makeStoredThread({ lastReplyAt: 9000, replyCount: 5 }),
    });
    mockGetGroupThreads.mockResolvedValue(
      listPage({ threads: [makeThreadListItem({ lastReplyAt: null, replyCount: 0 })] }),
    );

    const threads = await mode.load('group-1');

    expect(threads[0].lastReplyAt).toBeNull();
    expect(threads[0].replyCount).toBe(0);
    const [, batchThreads] = mockSaveThreadBatch.mock.calls[0];
    expect(batchThreads[0].lastReplyAt).toBeNull();
    expect(batchThreads[0].replyCount).toBe(0);
    // The recency decision was made against the pre-request snapshot, so the
    // slice is told not to re-apply its never-lower merge — on either path.
    expect(mode.write).toHaveBeenCalledWith(
      'group-1',
      [expect.objectContaining({ lastReplyAt: null, replyCount: 0 })],
      { authoritativeRecency: true },
    );
  });

  it('stores an OLDER server timestamp over a higher local value', async () => {
    // Same lowering, one surviving reply: the slot moves back to that reply.
    const older = Date.parse('2026-04-01T11:00:00Z');
    setStoreThreads({
      'thread-1': makeStoredThread({
        lastReplyAt: Date.parse('2026-04-05T10:00:00Z'),
        replyCount: 5,
      }),
    });
    mockGetGroupThreads.mockResolvedValue(
      listPage({
        threads: [
          makeThreadListItem({ lastReplyAt: '2026-04-01T11:00:00Z', replyCount: 3 }),
        ],
      }),
    );

    const threads = await mode.load('group-1');

    expect(threads[0].lastReplyAt).toBe(older);
    expect(threads[0].replyCount).toBe(3);
    const [, batchThreads] = mockSaveThreadBatch.mock.calls[0];
    expect(batchThreads[0].lastReplyAt).toBe(older);
    expect(batchThreads[0].replyCount).toBe(3);
    expect(mode.write).toHaveBeenCalledWith(
      'group-1',
      [expect.objectContaining({ lastReplyAt: older, replyCount: 3 })],
      { authoritativeRecency: true },
    );
  });

  it('degrades to the never-lower merge for a mapped row the raw payload does not key', async () => {
    // `serverSentById` is keyed off the RAW payload by id, never positionally,
    // and the lookup is `=== true` — a mapped row with no entry has no server
    // answer and must take the legacy path. The mapper is identity on the id
    // today, so the only way to produce such a row is to make the raw item
    // report a different id for the map build than for the mapping.
    setStoreThreads({ 'thread-1': makeStoredThread({ lastReplyAt: 9000 }) });
    const item = makeThreadListItem({ lastReplyAt: null });
    let idReads = 0;
    Object.defineProperty(item, 'threadId', {
      get: () => (idReads++ === 0 ? 'thread-ghost' : 'thread-1'),
    });
    mockGetGroupThreads.mockResolvedValue(listPage({ threads: [item] }));

    const threads = await mode.load('group-1');

    expect(threads[0].id).toBe('thread-1');
    expect(threads[0].lastReplyAt).toBe(9000);
    const [, batchThreads] = mockSaveThreadBatch.mock.calls[0];
    expect(batchThreads[0].lastReplyAt).toBe(9000);
  });
});

// ---------------------------------------------------------------------------
// #906 review — a block landing MID-REQUEST makes the response unusable
// ---------------------------------------------------------------------------

describe.each(THREAD_PAGE_MODES)(
  '#906 blocked-set generation guard — $name',
  (mode) => {
  beforeEach(() => mode.open());

  /**
   * A walk page whose request straddled a block: nothing applied, cursor
   * intact. The head refresh has no such branch — it applies the page with the
   * live row kept — so the two paths part company here, and only here.
   */
  async function expectWalkPageDiscarded(): Promise<void> {
    const before = peekWalk('group-1');

    const result = await loadMoreThreadsForGroup('group-1');

    expect(result).toEqual({ status: 'skipped', newIdCount: 0, hasMore: true });
    // NOTHING was applied — not the store, not SQLite — and the walk is byte
    // for byte where it started (cursor, tail and all), so the same page is
    // re-requested next time.
    expect(mockMergeThreads).not.toHaveBeenCalled();
    expect(mockSaveThreadBatch).not.toHaveBeenCalled();
    expect(peekWalk('group-1')).toEqual(before);
  }

  it('protects the live row from a blocked-set change during the request', async () => {
    // The response left the server BEFORE the block, so its per-viewer values
    // are pre-block and must not be written authoritatively. Nothing moved in
    // the store, so only the generation token can tell.
    //
    // The head refresh still applies the page, keeping the live 9000/5 pair. A
    // WALK page is thrown away whole instead: the server filtered it for the
    // pre-block viewer, so it may carry rows that are now blocked, and
    // appending them would need a second pass to remove.
    setStoreThreads({
      'thread-1': makeStoredThread({ lastReplyAt: 9000, replyCount: 5 }),
    });
    mockGetGroupThreads.mockImplementationOnce(async () => {
      setStoreBlockedGeneration(1);
      return listPage({
        threads: [makeThreadListItem({ lastReplyAt: null, replyCount: 0 })],
      });
    });

    if (mode.discardsOnBlockedChange) {
      await expectWalkPageDiscarded();
      return;
    }

    const threads = await mode.load('group-1');

    expect(threads[0].lastReplyAt).toBe(9000);
    expect(threads[0].replyCount).toBe(5);
    const [, batchThreads] = mockSaveThreadBatch.mock.calls[0];
    expect(batchThreads[0].lastReplyAt).toBe(9000);
    expect(batchThreads[0].replyCount).toBe(5);
    expect(mode.write).toHaveBeenCalledWith(
      'group-1',
      [expect.objectContaining({ lastReplyAt: 9000, replyCount: 5 })],
      { authoritativeRecency: true },
    );
  });

  it('handles a generation change with no live row to keep', async () => {
    // Head: nothing live to keep, so the disk row is protected by the legacy
    // never-lower path and the refresh that bumped the generation supplies the
    // real values. Walk: the discard is unconditional — a straddling page goes
    // whether or not a live row exists, so the disk fallback never runs at all.
    mockGetGroupThreads.mockImplementationOnce(async () => {
      setStoreBlockedGeneration(1);
      return listPage({
        threads: [makeThreadListItem({ lastReplyAt: null, replyCount: 0 })],
      });
    });

    if (mode.discardsOnBlockedChange) {
      await expectWalkPageDiscarded();
      return;
    }

    // TWO readers, two mocks (#923): the cold-open import carry-forward still
    // reads one row at a time (`dbGetThread`), while the page's recency
    // fallback is now ONE batched read for every row the store does not hold.
    // Queued only on the path that consumes them: an unconsumed `Once` would
    // survive `clearAllMocks` and leak into the next test.
    mockDbGetThread.mockReturnValueOnce(makeStoredThread({ lastReplyAt: 7000 }));
    mockGetThreadsByIds.mockReturnValueOnce([makeStoredThread({ lastReplyAt: 7000 })]);

    await mode.load('group-1');

    const [, batchThreads] = mockSaveThreadBatch.mock.calls[0];
    expect(batchThreads[0].lastReplyAt).toBe(7000);
  });
});

// The single-thread detail path has no pages and no walk, so it stays
// unparametrised: `loadThread` takes the same snapshot for ONE row.
// ---------------------------------------------------------------------------
// #927 — ONE conversation gate per page, on both paths
//
// The gate decides whether a server-flagged row may display as an import, and
// it is a property of the CONVERSATION. Resolving it per row was the original
// shape; a 100-row walk page would do that 100 times, and a future gate that
// reads SQLite would do it 100 times there. The invariant held on the
// load-more path only by shared code, so it is asserted on both.
//
// WHAT THE NUMBER IS (#923 PR B2): one resolution per page MAPPING, which is
// what `mode.gateReadsPerPage` names — not one per page REQUEST. The head path
// now resolves the gate TWICE because `capturePruneArmInput` asks P1 before the
// request goes out, and that read has to predate the response; the walk path
// arms no pass and still resolves it exactly once. A per-ROW regression would
// multiply whichever number applies by the row count, which is why the
// four-row case below is the one that can fail and the one-row case is the
// floor that keeps it honest.
// ---------------------------------------------------------------------------

describe.each(THREAD_PAGE_MODES)('#927 one conversation gate per page — $name', (mode) => {
  beforeEach(() => mode.open());

  it('resolves the gate ONCE, however many rows the page carries', async () => {
    const gateReads = countConversationGateReads({ 'group-1': orbitConversation() });
    mockGetGroupThreads.mockResolvedValue(
      listPage({
        threads: ['row-1', 'row-2', 'row-3', 'row-4'].map((id) =>
          makeThreadListItem({ threadId: id, isImport: true }),
        ),
        totalCount: 4,
        hasMore: true,
        nextCursor: 'cursor-2',
      }),
    );

    const threads = await mode.load('group-1');

    expect(threads).toHaveLength(4);
    // Per MAPPING, not per row: 2 on the head path (the arm-time P1 plus the
    // page's own), 1 on the walk path. Four rows change neither.
    expect(gateReads()).toBe(mode.gateReadsPerPage);
  });

  it('still resolves it once when the page has a single row', async () => {
    // The counter would read 1 per row as well on a one-row page, so the
    // multi-row case above is the one that can fail — this pins the floor.
    const gateReads = countConversationGateReads({ 'group-1': orbitConversation() });
    mockGetGroupThreads.mockResolvedValue(
      listPage({
        threads: [makeThreadListItem({ threadId: 'row-1', isImport: true })],
        totalCount: 1,
        hasMore: true,
        nextCursor: 'cursor-2',
      }),
    );

    await mode.load('group-1');

    expect(gateReads()).toBe(mode.gateReadsPerPage);
  });
});

describe('#906 blocked-set generation guard (loadThread)', () => {
  it('keeps the live row when the blocked set changed during loadThread', async () => {
    setStoreThreads({
      'thread-1': makeStoredThread({ lastReplyAt: 9000, replyCount: 5 }),
    });
    mockGetThread.mockImplementationOnce(async () => {
      setStoreBlockedGeneration(1);
      return makeThreadResponse({ lastReplyAt: null, replyCount: 0 });
    });

    const result = await loadThread('thread-1');

    expect(result.lastReplyAt).toBe(9000);
    expect(result.replyCount).toBe(5);
    expect(mockDbSaveThread.mock.calls[0][0].lastReplyAt).toBe(9000);
    expect(mockDbSaveThread.mock.calls[0][0].replyCount).toBe(5);
    expect(mockUpsertThread.mock.calls[0][0].lastReplyAt).toBe(9000);
    expect(mockUpsertThread.mock.calls[0][0].replyCount).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// #906 review — the mid-request bump keeps the HIGHER replyCount
// ---------------------------------------------------------------------------

describe('#906 mid-request bump replyCount', () => {
  it('keeps a bump that starts from a null snapshot recency', async () => {
    // The QA shape: the thread had no counted reply at all when the request
    // went out, and the first reply landed while it was in flight. An invalid
    // (null) snapshot value still reads as "moved forward".
    setStoreThreads({
      'thread-1': makeStoredThread({ lastReplyAt: null, replyCount: 0 }),
    });
    mockGetGroupThreads.mockImplementationOnce(async () => {
      setStoreThreads({
        'thread-1': makeStoredThread({ lastReplyAt: 9000, replyCount: 1 }),
      });
      return {
        threads: [makeThreadListItem({ lastReplyAt: null, replyCount: 0 })],
        totalCount: 1,
        hasMore: false,
      };
    });

    const threads = await loadThreadsForGroup('group-1');

    expect(threads[0].lastReplyAt).toBe(9000);
    expect(threads[0].replyCount).toBe(1);
    const [, batchThreads] = mockSaveThreadBatch.mock.calls[0];
    expect(batchThreads[0].lastReplyAt).toBe(9000);
    expect(batchThreads[0].replyCount).toBe(1);
  });

  it('takes the SERVER count when it is higher than the single local bump', async () => {
    // The local bump is +1; the server may already count more replies than
    // this device ever saw, so the pair takes the higher of the two.
    setStoreThreads({
      'thread-1': makeStoredThread({ lastReplyAt: 1000, replyCount: 4 }),
    });
    mockGetGroupThreads.mockImplementationOnce(async () => {
      setStoreThreads({
        'thread-1': makeStoredThread({ lastReplyAt: 9000, replyCount: 5 }),
      });
      return {
        threads: [makeThreadListItem({ lastReplyAt: null, replyCount: 9 })],
        totalCount: 1,
        hasMore: false,
      };
    });

    const threads = await loadThreadsForGroup('group-1');

    expect(threads[0].lastReplyAt).toBe(9000);
    expect(threads[0].replyCount).toBe(9);
  });
});

// ---------------------------------------------------------------------------
// #897 — getKnownThreadAuthorId (the WS new_reply block guard's lookup)
// ---------------------------------------------------------------------------

describe('#897 getKnownThreadAuthorId', () => {
  it('reads the author from the store without touching SQLite', () => {
    setStoreThreads({ 'thread-1': makeStoredThread({ authorId: 'user-store' }) });

    expect(getKnownThreadAuthorId('thread-1')).toBe('user-store');
    expect(mockDbGetThread).not.toHaveBeenCalled();
  });

  it('falls back to the SQLite row when the store has no such thread', () => {
    mockDbGetThread.mockReturnValueOnce(
      makeStoredThread({ id: 'thread-2', authorId: 'user-disk' }),
    );

    expect(getKnownThreadAuthorId('thread-2')).toBe('user-disk');
    expect(mockDbGetThread).toHaveBeenCalledWith('thread-2');
  });

  it('returns null when neither the store nor SQLite knows the thread', () => {
    // `null` is "unknown here", and the WS guard fails OPEN on it.
    expect(getKnownThreadAuthorId('thread-missing')).toBeNull();
    expect(mockDbGetThread).toHaveBeenCalledWith('thread-missing');
  });

  it('returns null without reading SQLite when the database is not initialized', () => {
    mockIsDatabaseInitialized.mockReturnValue(false);

    expect(getKnownThreadAuthorId('thread-1')).toBeNull();
    expect(mockDbGetThread).not.toHaveBeenCalled();
  });
});

describe('#883 applyReplyToParentThread', () => {
  it('upserts the parent with replyCount+1 and the max lastReplyAt, persists it, and bumps the conversation', () => {
    setStoreThreads({
      'thread-1': makeStoredThread({ replyCount: 4, lastReplyAt: 1000 }),
    });

    applyReplyToParentThread('group-1', 'thread-1', 2000);

    expect(mockUpsertThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'thread-1', replyCount: 5, lastReplyAt: 2000 }),
    );
    expect(mockDbSaveThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'thread-1', lastReplyAt: 2000 }),
    );
    expect(mockBumpLastMessageAt).toHaveBeenCalledWith('group-1', 2000);
  });

  it('never lowers lastReplyAt with an older reply timestamp', () => {
    setStoreThreads({ 'thread-1': makeStoredThread({ lastReplyAt: 9000 }) });

    applyReplyToParentThread('group-1', 'thread-1', 2000);

    expect(mockUpsertThread).toHaveBeenCalledWith(
      expect.objectContaining({ lastReplyAt: 9000 }),
    );
  });

  it('resolves the parent from SQLite when it is not in the store', () => {
    mockDbGetThread.mockReturnValueOnce(
      makeStoredThread({ id: 'thread-2', replyCount: 2, lastReplyAt: 100 }),
    );

    applyReplyToParentThread('group-1', 'thread-2', 3000);

    expect(mockUpsertThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'thread-2', replyCount: 3, lastReplyAt: 3000 }),
    );
    expect(mockBumpLastMessageAt).toHaveBeenCalledWith('group-1', 3000);
  });

  it('still bumps the conversation when the parent is nowhere to be found', () => {
    applyReplyToParentThread('group-1', 'thread-missing', 3000);

    expect(mockUpsertThread).not.toHaveBeenCalled();
    expect(mockDbSaveThread).not.toHaveBeenCalled();
    expect(mockBumpLastMessageAt).toHaveBeenCalledWith('group-1', 3000);
  });

  it('is a complete no-op for an unparseable reply timestamp', () => {
    setStoreThreads({ 'thread-1': makeStoredThread({ lastReplyAt: 1000 }) });

    applyReplyToParentThread('group-1', 'thread-1', NaN);
    applyReplyToParentThread('group-1', 'thread-1', Infinity);

    expect(mockUpsertThread).not.toHaveBeenCalled();
    expect(mockDbSaveThread).not.toHaveBeenCalled();
    expect(mockBumpLastMessageAt).not.toHaveBeenCalled();
  });
});

describe('#883 createNewThread conversation bump', () => {
  it('bumps lastMessageAt with the SERVER createdAt on success', async () => {
    const createdAt = '2026-04-02T09:30:00Z';
    mockCreateThread.mockResolvedValue({
      threadId: 'server-thread-id',
      groupId: 'group-1',
      createdAt,
      media: [],
    } as CreateThreadResponse);

    await createNewThread('group-1', 'Title', 'Body', {
      authorId: 'user-1',
      authorUsername: 'alice',
    });

    expect(mockBumpLastMessageAt).toHaveBeenCalledWith(
      'group-1',
      new Date(createdAt).getTime(),
    );
  });

  it('does not bump when the post fails', async () => {
    mockCreateThread.mockRejectedValue(new ServerError(500));

    await expect(
      createNewThread('group-1', 'Title', 'Body', {
        authorId: 'user-1',
        authorUsername: 'alice',
      }),
    ).rejects.toBeDefined();

    expect(mockBumpLastMessageAt).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #908 blocked-DM-peer send refusal
// ---------------------------------------------------------------------------

describe('#908 blocked DM peer refuses the send', () => {
  function baseStoreState() {
    return {
      threads: {},
      replies: {},
      replyIdsByThread: {},
      markThreadViewed: mockMarkThreadViewed,
      upsertThread: mockUpsertThread,
      setReplies: mockSetReplies,
      appendReplies: mockAppendReplies,
      addOptimisticReply: mockAddOptimisticReply,
      updateReplySyncStatus: mockUpdateReplySyncStatus,
      removeReply: mockRemoveReply,
      upsertReply: mockUpsertReply,
      replaceReply: mockReplaceReply,
      reconcileReplies: mockReconcileReplies,
      addOptimisticThread: mockAddOptimisticThread,
      removeThread: mockRemoveThread,
      setThreads: mockSetThreads,
      mergeThreads: mockMergeThreads,
      trimThreadsToHead: mockTrimThreadsToHead,
      cacheThreadEntities: mockCacheThreadEntities,
      setThreadListPaging: mockSetThreadListPaging,
      clearThreadListPaging: mockClearThreadListPagingSlot,
      threadListPaging: {},
      updateThreadSyncStatus: mockUpdateThreadSyncStatus,
      bumpLastMessageAt: mockBumpLastMessageAt,
      blockedUsersGeneration: 0,
      blockedUserProfiles: {},
    };
  }

  function seedStore(state: {
    conversations?: Record<string, Conversation>;
    contacts?: Record<string, Contact>;
    blockedUserIds?: string[];
  }): void {
    const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
      useAppStore: { getState: jest.Mock };
    };
    useAppStore.getState.mockReturnValue({
      ...baseStoreState(),
      conversations: state.conversations ?? {},
      contacts: state.contacts ?? {},
      blockedUserIds: state.blockedUserIds ?? [],
    });
  }

  function makeDmRow(overrides: Partial<Conversation> = {}): Conversation {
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
      peerUserId: 'user-2',
      ...overrides,
    };
  }

  function makeContact(overrides: Partial<Contact> = {}): Contact {
    return {
      id: 'user-2',
      username: 'bob',
      displayName: null,
      avatarPath: null,
      conversationIds: ['dm-1'],
      ...overrides,
    };
  }

  /** Nothing may have been encrypted, enqueued or sent. */
  function expectNoSendSideEffects(): void {
    expect(mockGetOrFetchGroupKey).not.toHaveBeenCalled();
    expect(mockEncryptContent).not.toHaveBeenCalled();
    expect(mockBumpLastMessageAt).not.toHaveBeenCalled();
  }

  it('createNewThread rejects with BlockedRecipientError (peer from peerUserId)', async () => {
    seedStore({ conversations: { 'dm-1': makeDmRow() }, blockedUserIds: ['user-2'] });

    // `name`, not `instanceof`: the suites that factory-mock this service can
    // leave the error class undefined.
    await expect(
      createNewThread('dm-1', 'Title', 'Body', {
        authorId: 'user-1',
        authorUsername: 'alice',
      }),
    ).rejects.toMatchObject({
      name: 'BlockedRecipientError',
      recipientId: 'user-2',
      message: 'You blocked this person.',
    });

    // The refusal is the FIRST statement: no network call and — because it is
    // ahead of addOptimisticThread — no row to roll back either.
    expect(mockCreateThread).not.toHaveBeenCalled();
    expect(mockAddOptimisticThread).not.toHaveBeenCalled();
    expect(mockRemoveThread).not.toHaveBeenCalled();
    expectNoSendSideEffects();
  });

  it('postReply rejects with BlockedRecipientError (peer from peerUserId)', async () => {
    seedStore({ conversations: { 'dm-1': makeDmRow() }, blockedUserIds: ['user-2'] });

    await expect(
      postReply('thread-1', 'dm-1', 'Hello', null, 0, {
        authorId: 'user-1',
        authorUsername: 'alice',
      }),
    ).rejects.toMatchObject({
      name: 'BlockedRecipientError',
      recipientId: 'user-2',
    });

    expect(mockCreateReply).not.toHaveBeenCalled();
    expect(mockAddOptimisticReply).not.toHaveBeenCalled();
    expect(mockRemoveReply).not.toHaveBeenCalled();
    expectNoSendSideEffects();
  });

  it('resolves the peer from the contact fallback when the row predates #908', async () => {
    // A DM row persisted before peerUserId existed: the contact reverse-scan
    // is the only way to the peer, and the send must still be refused.
    const { peerUserId: _legacy, ...legacyRow } = makeDmRow();
    seedStore({
      conversations: { 'dm-1': legacyRow },
      contacts: { 'user-2': makeContact() },
      blockedUserIds: ['user-2'],
    });

    await expect(
      postReply('thread-1', 'dm-1', 'Hello', null, 0, {
        authorId: 'user-1',
        authorUsername: 'alice',
      }),
    ).rejects.toMatchObject({
      name: 'BlockedRecipientError',
      recipientId: 'user-2',
    });

    expect(mockCreateReply).not.toHaveBeenCalled();
    expect(mockAddOptimisticReply).not.toHaveBeenCalled();
  });

  it('createNewThread into an ORBIT proceeds even when a member is blocked', async () => {
    // An orbit id is never reverse-looked-up to a member: posting to a forum
    // the blocked person happens to be in is not a send to them.
    seedStore({
      conversations: {
        'group-1': makeDmRow({ id: 'group-1', type: 'group', name: 'Family', peerUserId: undefined }),
      },
      contacts: { 'user-2': makeContact({ conversationIds: ['group-1'] }) },
      blockedUserIds: ['user-2'],
    });
    mockCreateThread.mockResolvedValue({
      threadId: 'server-thread-id',
      groupId: 'group-1',
      createdAt: '2026-04-02T09:30:00Z',
      media: [],
    } as CreateThreadResponse);

    await expect(
      createNewThread('group-1', 'Title', 'Body', {
        authorId: 'user-1',
        authorUsername: 'alice',
      }),
    ).resolves.toMatchObject({ id: 'server-thread-id' });

    expect(mockAddOptimisticThread).toHaveBeenCalledTimes(1);
    expect(mockCreateThread).toHaveBeenCalledTimes(1);
  });

  it('postReply into a DM whose peer is NOT blocked proceeds', async () => {
    seedStore({
      conversations: { 'dm-1': makeDmRow() },
      contacts: { 'user-2': makeContact() },
      blockedUserIds: ['someone-else'],
    });
    mockCreateReply.mockResolvedValue({
      replyId: 'server-reply-id',
      threadId: 'thread-1',
      createdAt: '2026-04-01T12:00:00Z',
      media: [],
    } as CreateReplyResponse);

    await expect(
      postReply('thread-1', 'dm-1', 'Hello', null, 0, {
        authorId: 'user-1',
        authorUsername: 'alice',
      }),
    ).resolves.toMatchObject({ id: 'server-reply-id' });

    expect(mockAddOptimisticReply).toHaveBeenCalledTimes(1);
    expect(mockCreateReply).toHaveBeenCalledTimes(1);
  });

  it('createNewThread into a DM whose peer is NOT blocked proceeds', async () => {
    seedStore({ conversations: { 'dm-1': makeDmRow() }, blockedUserIds: [] });
    mockCreateThread.mockResolvedValue({
      threadId: 'server-thread-id',
      groupId: 'dm-1',
      createdAt: '2026-04-02T09:30:00Z',
      media: [],
    } as CreateThreadResponse);

    await expect(
      createNewThread('dm-1', 'Title', 'Body', {
        authorId: 'user-1',
        authorUsername: 'alice',
      }),
    ).resolves.toMatchObject({ id: 'server-thread-id' });

    expect(mockCreateThread).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// #927 — import display fields (isImport / importSource / mediaCount)
// ---------------------------------------------------------------------------

describe('#927 import display mapping', () => {
  const META = 'enc-import-meta-base64';
  const META_IV = 'import-meta-iv-base64';

  /** Merge a conversations map into the store mock's state. */
  function setStoreConversations(conversations: Record<string, Conversation>): void {
    const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
      useAppStore: { getState: jest.Mock };
    };
    const current = useAppStore.getState();
    useAppStore.getState.mockReturnValue({ ...current, conversations });
  }

  function makeOrbitRow(overrides: Partial<Conversation> = {}): Conversation {
    return {
      id: 'group-1',
      type: 'group',
      name: 'Family',
      memberCount: 3,
      active: true,
      lastMessageAt: null,
      unreadCount: 0,
      lastReadAt: null,
      createdAt: 900,
      updatedAt: 1000,
      ...overrides,
    };
  }

  /**
   * Route the import-meta ciphertext to `plaintext` (a string), or make the
   * decrypt THROW (an Error), while title and body keep decrypting normally.
   */
  function withEnvelope(plaintext: string | Error): void {
    mockDecryptContent.mockImplementation((ciphertext: string) => {
      if (ciphertext === META) {
        if (plaintext instanceof Error) throw plaintext;
        return plaintext;
      }
      if (ciphertext.includes('title')) return 'Decrypted Title';
      if (ciphertext.includes('reply')) return 'Decrypted Reply Body';
      return 'Decrypted Body';
    });
  }

  const V1_FACEBOOK = JSON.stringify({
    v: 1,
    source: 'facebook',
    // Deliberately a DIFFERENT instant from the served createdAt below: the
    // envelope's date is never read, so nothing may ever show it.
    originalCreatedAt: 1345982400000,
  });

  async function loadOneListRow(overrides: Partial<ThreadListItem>): Promise<Thread> {
    mockGetGroupThreads.mockResolvedValue({
      threads: [makeThreadListItem(overrides)],
      totalCount: 1,
      hasMore: false,
    });
    const threads = await loadThreadsForGroup('group-1');
    return threads[0];
  }

  beforeEach(() => {
    setStoreConversations({ 'group-1': makeOrbitRow() });
    withEnvelope(V1_FACEBOOK);
  });

  describe('list rows (mapThreadListItem)', () => {
    it('maps an absent is_import to a non-import row', async () => {
      // `makeThreadListItem` omits the key entirely — a 1.7.7-era backend.
      const thread = await loadOneListRow({});
      expect(thread.isImport).toBe(false);
      expect(thread.importSource).toBeNull();
    });

    it('maps is_import false to a non-import row, envelope or not', async () => {
      const thread = await loadOneListRow({
        isImport: false,
        encryptedImportMeta: META,
        importMetaIv: META_IV,
      });
      expect(thread.isImport).toBe(false);
      expect(thread.importSource).toBeNull();
      // The envelope is not even opened for a row the server did not flag.
      expect(mockDecryptContent).not.toHaveBeenCalledWith(META, META_IV, fakeGroupKey, 'group-1');
    });

    it('never derives "imported" from importId (#927: the client does not read it)', async () => {
      // `import_id` is served and deliberately unread. A row carrying one with
      // is_import false is an ordinary row.
      const raw = { ...makeThreadListItem({ isImport: false }), importId: 'import-123' };
      mockGetGroupThreads.mockResolvedValue({ threads: [raw], totalCount: 1, hasMore: false });

      const threads = await loadThreadsForGroup('group-1');

      expect(threads[0].isImport).toBe(false);
      expect(threads[0]).not.toHaveProperty('importId');
    });

    it('opens the envelope for a flagged row and carries only the source', async () => {
      const thread = await loadOneListRow({
        isImport: true,
        encryptedImportMeta: META,
        importMetaIv: META_IV,
      });

      expect(thread.isImport).toBe(true);
      expect(thread.importSource).toBe('facebook');
      expect(mockDecryptContent).toHaveBeenCalledWith(META, META_IV, fakeGroupKey, 'group-1');
      // The SERVED createdAt, never the envelope's originalCreatedAt.
      expect(thread.createdAt).toBe(new Date('2026-04-01T10:00:00Z').getTime());
    });

    it('carries the instagram source', async () => {
      withEnvelope(JSON.stringify({ v: 1, source: 'instagram', originalCreatedAt: 1 }));
      const thread = await loadOneListRow({
        isImport: true,
        encryptedImportMeta: META,
        importMetaIv: META_IV,
      });
      expect(thread.importSource).toBe('instagram');
    });

    it.each([
      ['a null envelope', null, null],
      ['a null IV', META, null],
      ['an empty envelope', '', META_IV],
    ])('stays imported with an unknown source for %s', async (_label, sealed, iv) => {
      const thread = await loadOneListRow({
        isImport: true,
        encryptedImportMeta: sealed,
        importMetaIv: iv,
      });
      expect(thread.isImport).toBe(true);
      expect(thread.importSource).toBeNull();
    });

    it('stays imported with an unknown source when the envelope is not v1', async () => {
      withEnvelope(JSON.stringify({ v: 2, source: 'facebook', originalCreatedAt: 1 }));
      const thread = await loadOneListRow({
        isImport: true,
        encryptedImportMeta: META,
        importMetaIv: META_IV,
      });
      expect(thread.isImport).toBe(true);
      expect(thread.importSource).toBeNull();
    });

    it('stays imported with an unknown source when the envelope fails to authenticate', async () => {
      withEnvelope(new Error('auth tag mismatch'));
      const thread = await loadOneListRow({
        isImport: true,
        encryptedImportMeta: META,
        importMetaIv: META_IV,
      });
      expect(thread.isImport).toBe(true);
      expect(thread.importSource).toBeNull();
    });

    it('carries the server media count', async () => {
      const thread = await loadOneListRow({ mediaCount: 4 });
      expect(thread.mediaCount).toBe(4);
      expect(thread.contentType).toBe('media');
    });
  });

  // The gate that keeps a server-supplied plaintext flag from suppressing a
  // DM's unread dot (`getThreadState` keys read state on `isImport`).
  describe('known-orbit gate', () => {
    it('refuses to flag a row in a DM conversation', async () => {
      setStoreConversations({
        'group-1': makeOrbitRow({ id: 'group-1', type: 'direct', peerUserId: 'user-2' }),
      });

      const thread = await loadOneListRow({
        isImport: true,
        encryptedImportMeta: META,
        importMetaIv: META_IV,
      });

      expect(thread.isImport).toBe(false);
      expect(thread.importSource).toBeNull();
      expect(mockDecryptContent).not.toHaveBeenCalledWith(META, META_IV, fakeGroupKey, 'group-1');
    });

    it('refuses to flag a row in a conversation the store does not know', async () => {
      setStoreConversations({});

      const thread = await loadOneListRow({
        isImport: true,
        encryptedImportMeta: META,
        importMetaIv: META_IV,
      });

      expect(thread.isImport).toBe(false);
      expect(thread.importSource).toBeNull();
    });

    it('refuses to flag a detail response for a DM', async () => {
      setStoreConversations({
        'group-1': makeOrbitRow({ id: 'group-1', type: 'direct', peerUserId: 'user-2' }),
      });
      mockGetThread.mockResolvedValue(
        makeThreadResponse({ isImport: true, encryptedImportMeta: META, importMetaIv: META_IV }),
      );

      const thread = await loadThread('thread-1');

      expect(thread.isImport).toBe(false);
      expect(thread.importSource).toBeNull();
    });
  });

  // A cold open straight into thread detail (push notification, deep link)
  // reaches loadThread before the conversation list has loaded. The orbit
  // cannot be confirmed — but loadThread write-throughs to the store AND to
  // SQLite, so answering "not an import" there would downgrade a correctly
  // flagged cached row.
  describe('unknown conversation carries the cached flag forward', () => {
    beforeEach(() => {
      setStoreConversations({});
      // `clearAllMocks` does not reset implementations, so the DB default is
      // restated here rather than leaked between these cases.
      mockDbGetThread.mockReturnValue(null);
      mockGetThread.mockResolvedValue(
        makeThreadResponse({ isImport: true, encryptedImportMeta: META, importMetaIv: META_IV }),
      );
    });

    it('keeps a cached import row imported, in the store upsert AND the DB write', async () => {
      setStoreThreads({
        'thread-1': makeStoredThread({ isImport: true, importSource: 'instagram' }),
      });

      const thread = await loadThread('thread-1');

      expect(thread.isImport).toBe(true);
      expect(thread.importSource).toBe('instagram');
      expect((mockUpsertThread.mock.calls[0][0] as Thread).isImport).toBe(true);
      expect((mockDbSaveThread.mock.calls[0][0] as Thread).isImport).toBe(true);
      expect((mockDbSaveThread.mock.calls[0][0] as Thread).importSource).toBe('instagram');
      // Withheld, not accepted: the payload's envelope is never opened here.
      expect(mockDecryptContent).not.toHaveBeenCalledWith(META, META_IV, fakeGroupKey, 'group-1');
    });

    it('falls back to the SQLite row when the store has none', async () => {
      mockDbGetThread.mockReturnValueOnce(
        makeStoredThread({ isImport: true, importSource: 'facebook' }),
      );

      const thread = await loadThread('thread-1');

      expect(thread.isImport).toBe(true);
      expect(thread.importSource).toBe('facebook');
    });

    it('does not carry a flag cached under a DIFFERENT conversation', async () => {
      // The cached row passed the orbit gate for `other-orbit`. The server now
      // serves the same thread id under `group-1`, which the store does not
      // know: the flag is not evidence about this conversation.
      setStoreThreads({
        'thread-1': makeStoredThread({
          conversationId: 'other-orbit',
          isImport: true,
          importSource: 'facebook',
        }),
      });

      const thread = await loadThread('thread-1');

      expect(thread.isImport).toBe(false);
      expect(thread.importSource).toBeNull();
      expect((mockDbSaveThread.mock.calls[0][0] as Thread).isImport).toBe(false);
    });

    it('maps as a non-import when nothing is cached', async () => {
      const thread = await loadThread('thread-1');

      expect(thread.isImport).toBe(false);
      expect(thread.importSource).toBeNull();
    });

    it('does not invent a source for a cached import that had none', async () => {
      setStoreThreads({ 'thread-1': makeStoredThread({ isImport: true, importSource: null }) });

      const thread = await loadThread('thread-1');

      expect(thread.isImport).toBe(true);
      expect(thread.importSource).toBeNull();
    });

    it('still refuses a DM, even over a cached true', async () => {
      setStoreConversations({
        'group-1': makeOrbitRow({ id: 'group-1', type: 'direct', peerUserId: 'user-2' }),
      });
      setStoreThreads({
        'thread-1': makeStoredThread({ isImport: true, importSource: 'facebook' }),
      });

      const thread = await loadThread('thread-1');

      expect(thread.isImport).toBe(false);
      expect(thread.importSource).toBeNull();
    });

    it('carries the cached flag forward on the LIST path too', async () => {
      setStoreThreads({
        'thread-1': makeStoredThread({ isImport: true, importSource: 'facebook' }),
      });

      const thread = await loadOneListRow({
        isImport: true,
        encryptedImportMeta: META,
        importMetaIv: META_IV,
      });

      expect(thread.isImport).toBe(true);
      expect(thread.importSource).toBe('facebook');
    });
  });

  describe('detail responses (mapThreadResponse)', () => {
    it('opens the envelope and keeps the served createdAt', async () => {
      mockGetThread.mockResolvedValue(
        makeThreadResponse({ isImport: true, encryptedImportMeta: META, importMetaIv: META_IV }),
      );

      const thread = await loadThread('thread-1');

      expect(thread.isImport).toBe(true);
      expect(thread.importSource).toBe('facebook');
      expect(thread.createdAt).toBe(new Date('2026-04-01T10:00:00Z').getTime());
    });

    it('derives mediaCount from the media array', async () => {
      mockGetThread.mockResolvedValue(makeThreadResponse());
      expect((await loadThread('thread-1')).mediaCount).toBe(0);
    });
  });

  describe('one bad envelope cannot fail the load', () => {
    /** Three rows; only the middle one's envelope throws. */
    function threeRowsWithOneBadEnvelope(): void {
      mockDecryptContent.mockImplementation((ciphertext: string, iv: string) => {
        if (ciphertext === META) {
          if (iv === 'bad-iv') throw new Error('auth tag mismatch');
          return V1_FACEBOOK;
        }
        if (ciphertext.includes('title')) return 'Decrypted Title';
        return 'Decrypted Body';
      });

      mockGetGroupThreads.mockResolvedValue({
        threads: [
          makeThreadListItem({
            threadId: 'thread-a',
            isImport: true,
            encryptedImportMeta: META,
            importMetaIv: META_IV,
          }),
          makeThreadListItem({
            threadId: 'thread-b',
            isImport: true,
            encryptedImportMeta: META,
            importMetaIv: 'bad-iv',
          }),
          makeThreadListItem({
            threadId: 'thread-c',
            isImport: true,
            encryptedImportMeta: META,
            importMetaIv: META_IV,
          }),
        ],
        totalCount: 3,
        hasMore: false,
      });
    }

    it('resolves with all three rows and loses only the bad row\'s source', async () => {
      threeRowsWithOneBadEnvelope();

      const threads = await loadThreadsForGroup('group-1');

      expect(threads.map((t) => t.id)).toEqual(['thread-a', 'thread-b', 'thread-c']);
      expect(threads.map((t) => t.importSource)).toEqual(['facebook', null, 'facebook']);
      // Every row is still imported, and the page was still written through.
      expect(threads.every((t) => t.isImport)).toBe(true);
      expect(mockSaveThreadBatch).toHaveBeenCalledTimes(1);
      expect(mockSetThreads).toHaveBeenCalledTimes(1);
    });

    it('warns ONCE per load, with a count and nothing else', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      threeRowsWithOneBadEnvelope();

      await loadThreadsForGroup('group-1');

      const importWarns = warn.mock.calls.filter(
        (call) => typeof call[0] === 'string' && call[0].includes('import metadata'),
      );
      expect(importWarns).toHaveLength(1);
      const [message, ...rest] = importWarns[0] as [string, ...unknown[]];
      expect(rest).toEqual([]);
      expect(message).toContain('1 row(s)');
      // No ids, no ciphertext, no IV, no source.
      expect(message).not.toContain('thread-b');
      expect(message).not.toContain(META);
      expect(message).not.toContain('bad-iv');
      warn.mockRestore();
    });

    it('stays silent when every envelope opens', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      await loadOneListRow({
        isImport: true,
        encryptedImportMeta: META,
        importMetaIv: META_IV,
      });

      expect(
        warn.mock.calls.filter(
          (call) => typeof call[0] === 'string' && call[0].includes('import metadata'),
        ),
      ).toHaveLength(0);
      warn.mockRestore();
    });
  });

  describe('locally composed threads', () => {
    it('marks the optimistic and the confirmed row as non-imports', async () => {
      mockCreateThread.mockResolvedValue({
        threadId: 'server-thread-id',
        groupId: 'group-1',
        createdAt: '2026-04-02T09:30:00Z',
        media: [],
      } as CreateThreadResponse);

      const created = await createNewThread('group-1', 'Title', 'Body', {
        authorId: 'user-1',
        authorUsername: 'alice',
      });

      const optimistic = mockAddOptimisticThread.mock.calls[0][0] as Thread;
      expect(optimistic.isImport).toBe(false);
      expect(optimistic.importSource).toBeNull();
      expect(created.isImport).toBe(false);
      expect(created.importSource).toBeNull();
      expect(created.mediaCount).toBe(0);
    });
  });
});

// ---------------------------------------------------------------------------
// #923 — cursor paging
//
// `listPage`, `openWalkedList` and `listCall` live further up the file: the
// parametrised #883/#897/#906 describes drive a load-more page through them.
// ---------------------------------------------------------------------------

describe('#923 loadMoreThreadsForGroup', () => {
  it('sends created_desc with no before on the walk first page, opted out of the 429 retry', async () => {
    // The head cursor is bound to `activity_desc`; the walk runs on
    // `created_desc`, so its first page has to start from the top.
    await openWalkedList();
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'tail-1' })], hasMore: true, nextCursor: 'cursor-2' }),
    );

    const result = await loadMoreThreadsForGroup('group-1');

    expect(listCall()).toEqual([
      'group-1',
      { sort: 'created_desc', limit: 100 },
      { retryOn429: false },
    ]);
    expect(result.status).toBe('loaded');
    expect(result.hasMore).toBe(true);
  });

  it('sends before only once a page has returned a nextCursor', async () => {
    await openWalkedList();
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'tail-1' })], hasMore: true, nextCursor: 'cursor-2' }),
    );
    await loadMoreThreadsForGroup('group-1');
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'tail-2' })], hasMore: true, nextCursor: 'cursor-3' }),
    );

    await loadMoreThreadsForGroup('group-1');

    expect(listCall(1)).toEqual([
      'group-1',
      { sort: 'created_desc', limit: 100, before: 'cursor-2' },
      { retryOn429: false },
    ]);
  });

  it('merges the page additively and reports the new-id count', async () => {
    await openWalkedList();
    mockMergeThreads.mockReturnValue(3);
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'tail-1' })], hasMore: true, nextCursor: 'cursor-2' }),
    );

    const result = await loadMoreThreadsForGroup('group-1');

    expect(mockMergeThreads).toHaveBeenCalledWith(
      'group-1',
      [expect.objectContaining({ id: 'tail-1' })],
      { authoritativeRecency: true },
    );
    expect(mockSetThreads).not.toHaveBeenCalled();
    expect(result.newIdCount).toBe(3);
  });

  it('is single-flight: a second call joins the page already in flight', async () => {
    await openWalkedList();
    let release: (value: ListThreadsResponse) => void = () => {};
    mockGetGroupThreads.mockImplementationOnce(
      () => new Promise<ListThreadsResponse>((resolve) => { release = resolve; }),
    );

    const first = loadMoreThreadsForGroup('group-1');
    const second = loadMoreThreadsForGroup('group-1');
    release(listPage({ threads: [makeThreadListItem({ threadId: 'tail-1' })], hasMore: false }));
    const [a, b] = await Promise.all([first, second]);

    expect(mockGetGroupThreads).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it('skips a conversation whose list was never opened', async () => {
    const result = await loadMoreThreadsForGroup('group-never-opened');

    expect(mockGetGroupThreads).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'skipped', newIdCount: 0, hasMore: false });
  });

  it('a 429 parks the walk without chaining another request', async () => {
    await openWalkedList();
    mockGetGroupThreads.mockRejectedValueOnce(new RateLimitError());

    const result = await loadMoreThreadsForGroup('group-1');

    expect(result).toEqual({ status: 'rate-limited', newIdCount: 0, hasMore: true });
    expect(mockGetGroupThreads).toHaveBeenCalledTimes(1);
    // Still retryable, and the cursor is intact: the footer offers a tap.
    expect(peekWalk('group-1')).toMatchObject({ status: 'rate-limited', failed: true });
  });

  it('rethrows any other failure with the footer already marked failed', async () => {
    await openWalkedList();
    mockGetGroupThreads.mockRejectedValueOnce(new ServerError(500));

    await expect(loadMoreThreadsForGroup('group-1')).rejects.toBeInstanceOf(ServerError);

    expect(peekWalk('group-1')).toMatchObject({ status: 'idle', failed: true });
  });

  it('discards a page whose request straddled a block, keeping the cursor (#906)', async () => {
    await openWalkedList();
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'tail-1' })], hasMore: true, nextCursor: 'cursor-2' }),
    );
    await loadMoreThreadsForGroup('group-1');
    mockMergeThreads.mockClear();
    mockSaveThreadBatch.mockClear();
    mockGetGroupThreads.mockImplementationOnce(async () => {
      setStoreBlockedGeneration(1);
      return listPage({
        threads: [makeThreadListItem({ threadId: 'tail-2' })],
        hasMore: true,
        nextCursor: 'cursor-3',
      });
    });

    const result = await loadMoreThreadsForGroup('group-1');

    expect(result).toEqual({ status: 'skipped', newIdCount: 0, hasMore: true });
    // NOTHING was applied — not the store, not SQLite — and the walk did not
    // advance, so the same page is re-requested next time.
    expect(mockMergeThreads).not.toHaveBeenCalled();
    expect(mockSaveThreadBatch).not.toHaveBeenCalled();
    expect(peekWalk('group-1')).toMatchObject({ status: 'idle', hasCursor: true, tailSize: 1 });
  });
});

describe('#923 no-cursor fallback', () => {
  it('offers no load-more when the server reports more rows without a cursor', async () => {
    // A pre-Backend#313 server: behaviour is exactly what it was before #923.
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ totalCount: 500, hasMore: true }),
    );
    await loadThreadsForGroup('group-1');
    mockGetGroupThreads.mockClear();

    const result = await loadMoreThreadsForGroup('group-1');

    expect(mockGetGroupThreads).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'unsupported', newIdCount: 0, hasMore: false });
  });

  it('ends the walk on hasMore false, which is the only end signal', async () => {
    await openWalkedList();
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'tail-1' })], hasMore: false }),
    );

    const loaded = await loadMoreThreadsForGroup('group-1');
    expect(loaded).toMatchObject({ status: 'loaded', hasMore: false });

    mockGetGroupThreads.mockClear();
    const again = await loadMoreThreadsForGroup('group-1');

    expect(mockGetGroupThreads).not.toHaveBeenCalled();
    expect(again).toEqual({ status: 'exhausted', newIdCount: 0, hasMore: false });
  });

  it('a walk page that claims more rows without a cursor stops the walk', async () => {
    await openWalkedList();
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'tail-1' })], hasMore: true }),
    );

    const result = await loadMoreThreadsForGroup('group-1');

    expect(result).toMatchObject({ status: 'loaded', hasMore: false });
    expect(peekWalk('group-1')?.status).toBe('unsupported');
  });
});

describe('#923 head refresh keeps the walked tail', () => {
  async function walkOnce(): Promise<void> {
    await openWalkedList();
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'tail-1' })], hasMore: true, nextCursor: 'cursor-2' }),
    );
    await loadMoreThreadsForGroup('group-1');
    mockGetGroupThreads.mockClear();
    mockSetThreads.mockClear();
    mockMergeThreads.mockClear();
  }

  it('merges the head page and keeps the cursor when a tail exists', async () => {
    await walkOnce();
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'head-1' })], totalCount: 501, hasMore: true, nextCursor: 'head-cursor-2' }),
    );

    await loadThreadsForGroup('group-1');

    // The request is UNCHANGED from the pre-#923 one.
    expect(listCall()).toEqual(['group-1', { sort: 'activity_desc' }]);
    expect(mockMergeThreads).toHaveBeenCalledWith(
      'group-1',
      [expect.objectContaining({ id: 'head-1' })],
      { authoritativeRecency: true },
    );
    expect(mockSetThreads).not.toHaveBeenCalled();
    // The walk is untouched: same cursor, same tail.
    expect(peekWalk('group-1')).toMatchObject({ hasCursor: true, tailSize: 1, status: 'idle' });
  });

  it('an explicit tail: keep behaves the same', async () => {
    await walkOnce();
    mockGetGroupThreads.mockResolvedValueOnce(listPage({ totalCount: 500, hasMore: true, nextCursor: 'x' }));

    await loadThreadsForGroup('group-1', { tail: 'keep' });

    expect(mockMergeThreads).toHaveBeenCalled();
    expect(peekWalk('group-1')?.tailSize).toBe(1);
  });

  it('a refresh never re-enables an exhausted walk from the head response', async () => {
    await openWalkedList();
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'tail-1' })], hasMore: false }),
    );
    await loadMoreThreadsForGroup('group-1');
    mockGetGroupThreads.mockClear();
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ totalCount: 500, hasMore: true, nextCursor: 'head-cursor-2' }),
    );

    await loadThreadsForGroup('group-1');

    expect(peekWalk('group-1')?.status).toBe('exhausted');
  });
});

describe('#923 open and reopen', () => {
  it('replaces on a first open, with no walk to keep', async () => {
    mockGetGroupThreads.mockResolvedValueOnce(listPage({ totalCount: 500, hasMore: true, nextCursor: 'head-cursor' }));

    await loadThreadsForGroup('group-1');

    expect(mockSetThreads).toHaveBeenCalled();
    expect(mockMergeThreads).not.toHaveBeenCalled();
    expect(mockTrimThreadsToHead).not.toHaveBeenCalled();
  });

  it('tail: drop trims the store to the head page BEFORE the request and replaces after', async () => {
    await openWalkedList(['head-1']);
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'tail-1' })], hasMore: true, nextCursor: 'cursor-2' }),
    );
    await loadMoreThreadsForGroup('group-1');
    mockGetGroupThreads.mockClear();
    mockSetThreads.mockClear();
    mockMergeThreads.mockClear();
    mockGetGroupThreads.mockResolvedValueOnce(listPage({ totalCount: 500, hasMore: true, nextCursor: 'head-cursor-2' }));

    await loadThreadsForGroup('group-1', { tail: 'drop' });

    expect(mockTrimThreadsToHead).toHaveBeenCalledWith('group-1', ['head-1']);
    expect(mockSetThreads).toHaveBeenCalled();
    expect(mockMergeThreads).not.toHaveBeenCalled();
    expect(peekWalk('group-1')).toMatchObject({ tailSize: 0, hasCursor: false, status: 'idle' });
  });

  it('tail: keep with no walked tail still replaces — there is nothing to keep', async () => {
    mockGetGroupThreads.mockResolvedValueOnce(listPage({ totalCount: 500, hasMore: true, nextCursor: 'head-cursor' }));
    await loadThreadsForGroup('group-1');
    mockGetGroupThreads.mockClear();
    mockSetThreads.mockClear();
    mockGetGroupThreads.mockResolvedValueOnce(listPage({ totalCount: 500, hasMore: true, nextCursor: 'head-cursor-2' }));

    await loadThreadsForGroup('group-1', { tail: 'keep' });

    expect(mockSetThreads).toHaveBeenCalled();
    expect(mockMergeThreads).not.toHaveBeenCalled();
  });

  it('leaveThreadList forgets the walk and trims the tail out of the store', async () => {
    await openWalkedList(['head-1']);
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'tail-1' })], hasMore: true, nextCursor: 'cursor-2' }),
    );
    await loadMoreThreadsForGroup('group-1');

    leaveThreadList('group-1');

    expect(mockTrimThreadsToHead).toHaveBeenCalledWith('group-1', ['head-1']);
    expect(peekWalk('group-1')).toBeNull();
    expect(mockSetThreadListPaging).toHaveBeenLastCalledWith('group-1', null);
  });

  it('leaveThreadList is a no-op for a conversation with no walk', () => {
    leaveThreadList('group-never-opened');

    expect(mockTrimThreadsToHead).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #923 review — the reopen signal the list screens scroll on
// ---------------------------------------------------------------------------

describe('#923 reopen signal', () => {
  /** The reopenCount the paging slot carries after the last write. */
  function reopenCount(): number {
    const calls = mockSetThreadListPaging.mock.calls as unknown as [string, unknown][];
    const last = calls[calls.length - 1][1] as { reopenCount: number } | null;
    if (last === null) throw new Error('the slot was cleared, not written');
    return last.reopenCount;
  }

  async function headPage(options?: { tail?: 'keep' | 'drop' }): Promise<void> {
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({
        threads: [makeThreadListItem({ threadId: 'head-1' })],
        totalCount: 500,
        hasMore: true,
        nextCursor: 'head-cursor-2',
      }),
    );
    await loadThreadsForGroup('group-1', options);
  }

  async function walkOnce(): Promise<void> {
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({
        threads: [makeThreadListItem({ threadId: 'tail-1' })],
        totalCount: 500,
        hasMore: true,
        nextCursor: 'cursor-2',
      }),
    );
    await loadMoreThreadsForGroup('group-1');
  }

  it('moves when a tail: drop refresh trims rows from under the list', async () => {
    await openWalkedList(['head-1']);
    await walkOnce();
    expect(reopenCount()).toBe(0);

    await headPage({ tail: 'drop' });

    expect(reopenCount()).toBe(1);
  });

  it('does not move on a first open, or on a drop with nothing walked', async () => {
    await openWalkedList(['head-1']);
    expect(reopenCount()).toBe(0);

    await headPage({ tail: 'drop' });

    expect(reopenCount()).toBe(0);
  });

  it('does not move on a refresh that keeps the walked tail', async () => {
    await openWalkedList(['head-1']);
    await walkOnce();

    await headPage();

    expect(reopenCount()).toBe(0);
  });

  it('moves on the INVALID_CURSOR reopen, which trims the same rows', async () => {
    await openWalkedList(['head-1']);
    await walkOnce();
    mockGetGroupThreads.mockRejectedValueOnce(
      new ValidationError(400, JSON.stringify({ details: { code: 'INVALID_CURSOR' } })),
    );

    await loadMoreThreadsForGroup('group-1');

    expect(reopenCount()).toBe(1);
  });
});

describe('#923 response validation', () => {
  it.each([
    ['threads is not an array', { threads: null as unknown as ThreadListItem[], totalCount: 0, hasMore: false }],
    ['threads is missing', { totalCount: 0, hasMore: false } as unknown as ListThreadsResponse],
    ['hasMore is missing', { threads: [], totalCount: 0 } as unknown as ListThreadsResponse],
    ['hasMore is not a boolean', { threads: [], totalCount: 0, hasMore: 'yes' as unknown as boolean }],
  ])('throws and applies nothing when %s', async (_label, body) => {
    mockGetGroupThreads.mockResolvedValueOnce(body as ListThreadsResponse);

    await expect(loadThreadsForGroup('group-1')).rejects.toThrow(/malformed thread list response/);

    expect(mockSetThreads).not.toHaveBeenCalled();
    expect(mockMergeThreads).not.toHaveBeenCalled();
    expect(mockSaveThreadBatch).not.toHaveBeenCalled();
    // A malformed 200 must not read as "the list ends here" either.
    expect(peekWalk('group-1')).toBeNull();
  });

  it('a malformed walk page leaves the cursor untouched', async () => {
    await openWalkedList();
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'tail-1' })], hasMore: true, nextCursor: 'cursor-2' }),
    );
    await loadMoreThreadsForGroup('group-1');
    mockGetGroupThreads.mockResolvedValueOnce({ threads: [], totalCount: 1 } as unknown as ListThreadsResponse);

    await expect(loadMoreThreadsForGroup('group-1')).rejects.toThrow(/malformed thread list response/);

    expect(peekWalk('group-1')).toMatchObject({ status: 'idle', hasCursor: true, failed: true, tailSize: 1 });
  });
});

describe('#923 INVALID_CURSOR reopen', () => {
  function invalidCursor(): ValidationError {
    return new ValidationError(400, JSON.stringify({ details: { code: 'INVALID_CURSOR' } }));
  }

  async function walkOnePage(): Promise<void> {
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ threads: [makeThreadListItem({ threadId: 'tail-1' })], hasMore: true, nextCursor: 'cursor-2' }),
    );
    await loadMoreThreadsForGroup('group-1');
  }

  it('returns the list to its head and keeps paging available', async () => {
    await openWalkedList(['head-1']);
    await walkOnePage();
    mockTrimThreadsToHead.mockClear();
    mockGetGroupThreads.mockRejectedValueOnce(invalidCursor());

    const result = await loadMoreThreadsForGroup('group-1');

    expect(result).toEqual({ status: 'reopened', newIdCount: 0, hasMore: true });
    expect(mockTrimThreadsToHead).toHaveBeenCalledWith('group-1', ['head-1']);
    expect(peekWalk('group-1')).toMatchObject({ tailSize: 0, hasCursor: false, status: 'idle' });
  });

  it('stops paging after the second one in the same viewing', async () => {
    await openWalkedList(['head-1']);
    await walkOnePage();
    mockGetGroupThreads.mockRejectedValueOnce(invalidCursor());
    await loadMoreThreadsForGroup('group-1');
    await walkOnePage();
    mockGetGroupThreads.mockRejectedValueOnce(invalidCursor());

    const result = await loadMoreThreadsForGroup('group-1');

    expect(result).toEqual({ status: 'unsupported', newIdCount: 0, hasMore: false });
    mockGetGroupThreads.mockClear();
    await loadMoreThreadsForGroup('group-1');
    expect(mockGetGroupThreads).not.toHaveBeenCalled();
  });

  it('never carries the cursor into the breadcrumb', async () => {
    await openWalkedList();
    await walkOnePage();
    mockGetGroupThreads.mockRejectedValueOnce(invalidCursor());

    await loadMoreThreadsForGroup('group-1');

    const serialized = JSON.stringify(
      (Sentry.addBreadcrumb as jest.Mock).mock.calls,
    );
    expect(serialized).not.toContain('cursor-2');
    expect(serialized).toContain('thread-list');
  });
});

// ---------------------------------------------------------------------------
// #923 review — a page in flight across a reopen or a leave
//
// A request cannot be cancelled. Before the walk epoch, a page that landed
// after the list was reopened (own-import settle, unblock, INVALID_CURSOR) or
// left was still merged: it re-added the rows the reopen had just dropped and
// adopted a cursor from a walk that no longer existed, leaving a hole in the
// list until the next leave — or, after a leave, re-listed up to 100 rows that
// nothing would ever trim.
// ---------------------------------------------------------------------------

describe('#923 a page in flight across a reset', () => {
  /** A load-more whose response this test releases by hand. */
  function deferWalkPage(): {
    settle: (body: ListThreadsResponse) => void;
    fail: (e: Error) => void;
  } {
    let settle: (body: ListThreadsResponse) => void = () => {};
    let fail: (e: Error) => void = () => {};
    mockGetGroupThreads.mockImplementationOnce(
      () =>
        new Promise<ListThreadsResponse>((resolve, reject) => {
          settle = resolve;
          fail = reject;
        }),
    );
    return { settle: (body) => settle(body), fail: (e) => fail(e) };
  }

  /** The page the walk was asking for — one row beyond the head. */
  function walkPageBody(): ListThreadsResponse {
    return listPage({
      threads: [makeThreadListItem({ threadId: 'tail-1' })],
      totalCount: 500,
      hasMore: true,
      nextCursor: 'deep-cursor',
    });
  }

  /** The slot the walk last wrote for this conversation. */
  function lastSlot(): Record<string, unknown> {
    const calls = mockSetThreadListPaging.mock.calls as unknown as [string, unknown][];
    return calls[calls.length - 1][1] as Record<string, unknown>;
  }

  it('drops a page superseded by a tail: drop reopen, cursor and rows together', async () => {
    await openWalkedList(['head-1']);
    const pending = deferWalkPage();
    const page = loadMoreThreadsForGroup('group-1');

    // The reopen lands first: an own import settling, or an unblock.
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({
        threads: [makeThreadListItem({ threadId: 'head-1' })],
        totalCount: 500,
        hasMore: true,
        nextCursor: 'head-cursor-2',
      }),
    );
    await loadThreadsForGroup('group-1', { tail: 'drop' });
    mockMergeThreads.mockClear();
    mockSaveThreadBatch.mockClear();

    pending.settle(walkPageBody());
    const result = await page;

    expect(result).toEqual({ status: 'skipped', newIdCount: 0, hasMore: true });
    // Nothing applied — not the store, not SQLite — so the reopened list is
    // still exactly its head page.
    expect(mockMergeThreads).not.toHaveBeenCalled();
    expect(mockSaveThreadBatch).not.toHaveBeenCalled();
    // And the deep cursor was NOT adopted: the walk is back at its start.
    expect(peekWalk('group-1')).toMatchObject({
      tailSize: 0,
      hasCursor: false,
      status: 'idle',
      failed: false,
    });
    expect(lastSlot()).toMatchObject({ loadingMore: false, loadMoreFailed: false });
  });

  it('drops a page superseded by leaveThreadList, re-listing nothing', async () => {
    await openWalkedList(['head-1']);
    const pending = deferWalkPage();
    const page = loadMoreThreadsForGroup('group-1');

    leaveThreadList('group-1');
    mockMergeThreads.mockClear();
    mockSaveThreadBatch.mockClear();

    pending.settle(walkPageBody());
    const result = await page;

    expect(result).toEqual({ status: 'skipped', newIdCount: 0, hasMore: false });
    expect(mockMergeThreads).not.toHaveBeenCalled();
    expect(mockSaveThreadBatch).not.toHaveBeenCalled();
    // The walk stays forgotten: a late page must not resurrect a slot for a
    // list no screen is showing.
    expect(peekWalk('group-1')).toBeNull();
    expect(mockSetThreadListPaging).toHaveBeenLastCalledWith('group-1', null);
  });

  it('drops a page superseded by a leave AND a re-open of the same conversation', async () => {
    await openWalkedList(['head-1']);
    const pending = deferWalkPage();
    const page = loadMoreThreadsForGroup('group-1');

    leaveThreadList('group-1');
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({
        threads: [makeThreadListItem({ threadId: 'head-1' })],
        totalCount: 500,
        hasMore: true,
        nextCursor: 'head-cursor',
      }),
    );
    await loadThreadsForGroup('group-1');
    mockMergeThreads.mockClear();
    mockSaveThreadBatch.mockClear();

    pending.settle(walkPageBody());
    const result = await page;

    expect(result.status).toBe('skipped');
    expect(mockMergeThreads).not.toHaveBeenCalled();
    expect(mockSaveThreadBatch).not.toHaveBeenCalled();
    expect(peekWalk('group-1')).toMatchObject({
      tailSize: 0,
      hasCursor: false,
      status: 'idle',
      failed: false,
    });
    // The NEW walk is neither stuck loading nor wearing the old page's
    // failure: the footer of the re-opened list is clean.
    expect(lastSlot()).toMatchObject({ loadingMore: false, loadMoreFailed: false });
  });

  it('swallows the failure of a superseded page instead of marking the new walk failed', async () => {
    await openWalkedList(['head-1']);
    const pending = deferWalkPage();
    const page = loadMoreThreadsForGroup('group-1');

    leaveThreadList('group-1');
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ totalCount: 500, hasMore: true, nextCursor: 'head-cursor' }),
    );
    await loadThreadsForGroup('group-1');

    pending.fail(new ServerError(500));

    await expect(page).resolves.toEqual({ status: 'skipped', newIdCount: 0, hasMore: true });
    expect(peekWalk('group-1')).toMatchObject({ failed: false, status: 'idle' });
  });

  it('a superseded page does not take the new walk out of loading', async () => {
    // The stale page settles while the REPLACEMENT walk has a page of its own
    // in flight. Discarding it as if it were ours (#906's path) would clear
    // `loadingMore` under a spinner that is still waiting for its response.
    await openWalkedList(['head-1']);
    const stalePage = deferWalkPage();
    const stale = loadMoreThreadsForGroup('group-1');

    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ totalCount: 500, hasMore: true, nextCursor: 'head-cursor-2' }),
    );
    await loadThreadsForGroup('group-1', { tail: 'drop' });

    const freshPage = deferWalkPage();
    const fresh = loadMoreThreadsForGroup('group-1');
    expect(peekWalk('group-1')?.status).toBe('loading');

    stalePage.settle(walkPageBody());
    await expect(stale).resolves.toMatchObject({ status: 'skipped' });

    expect(peekWalk('group-1')?.status).toBe('loading');
    expect(lastSlot()).toMatchObject({ loadingMore: true, loadMoreFailed: false });

    freshPage.settle(
      listPage({
        threads: [makeThreadListItem({ threadId: 'tail-9' })],
        totalCount: 500,
        hasMore: true,
        nextCursor: 'cursor-9',
      }),
    );
    await expect(fresh).resolves.toMatchObject({ status: 'loaded' });
  });

  it('a reopen frees the single-flight slot, so the new walk can page at once', async () => {
    await openWalkedList(['head-1']);
    const pending = deferWalkPage();
    const stale = loadMoreThreadsForGroup('group-1');

    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ totalCount: 500, hasMore: true, nextCursor: 'head-cursor-2' }),
    );
    await loadThreadsForGroup('group-1', { tail: 'drop' });

    // The new walk's first page goes out while the stale one is still open.
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({
        threads: [makeThreadListItem({ threadId: 'tail-9' })],
        totalCount: 500,
        hasMore: true,
        nextCursor: 'cursor-9',
      }),
    );
    const fresh = await loadMoreThreadsForGroup('group-1');

    expect(fresh.status).toBe('loaded');
    expect(peekWalk('group-1')).toMatchObject({ tailSize: 1, hasCursor: true });

    // …and the stale one settling afterwards still changes nothing.
    pending.settle(walkPageBody());
    await expect(stale).resolves.toMatchObject({ status: 'skipped' });
    expect(peekWalk('group-1')).toMatchObject({ tailSize: 1, hasCursor: true });
  });
});

describe('#923 search reaches rows outside the entity map', () => {
  it('loads missing ids from SQLite and caches them as entities only', () => {
    const cached = makeStoredThread({ id: 'thread-cold' });
    mockGetThreadsByIds.mockReturnValueOnce([cached]);

    const count = ensureThreadEntitiesCached(['thread-cold', 'thread-cold']);

    expect(mockGetThreadsByIds).toHaveBeenCalledWith(['thread-cold']);
    expect(mockCacheThreadEntities).toHaveBeenCalledWith([cached]);
    expect(count).toBe(1);
  });

  it('reads nothing when every id is already in the store', () => {
    setStoreThreads({ 'thread-1': makeStoredThread() });

    expect(ensureThreadEntitiesCached(['thread-1'])).toBe(0);
    expect(mockGetThreadsByIds).not.toHaveBeenCalled();
  });

  it('reads nothing for an empty id list', () => {
    expect(ensureThreadEntitiesCached([])).toBe(0);
    expect(mockGetThreadsByIds).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #923 PR B2 — §5, the pruning pass's ORCHESTRATION
//
// What is under test here is WIRING, never the 404 loop: when a pass may be
// armed, what it is allowed to reason from, when the detached runner may start,
// and what the service does with the report it gets back. The engine
// (`runConfirmAndPrune`) is mocked for exactly that reason — its own conjunction
// lives in `threadPruneConfirm.test.ts`, `threadQuarantine.test.ts` and
// `threadPruneMode.test.ts`. `threadPrunePass` stays REAL, because the pass
// state machine is half of the wiring these cases are about.
//
// The mode is this suite's default, `'dry-run'` — what 1.7.8 ships — except in
// the `dismissMissingThreadLocally` section, which is about the modes
// themselves and loads the config afresh per case.
// ---------------------------------------------------------------------------

/** Merge a partial state into the store mock, keeping everything else. */
function setStoreState(partial: Record<string, unknown>): void {
  const { useAppStore } = jest.requireMock('../../stores/useAppStore') as {
    useAppStore: { getState: jest.Mock };
  };
  const current = useAppStore.getState();
  useAppStore.getState.mockReturnValue({ ...current, ...partial });
}

/** A DM row — the gate answer that must never nominate anything. */
function dmConversation(): Conversation {
  return { ...orbitConversation(), id: 'group-1', type: 'direct' };
}

/** The last paging slot the walk mirrored into the store. */
function lastPagingSlot(): unknown {
  const calls = mockSetThreadListPaging.mock.calls as unknown as [string, unknown][];
  return calls.length === 0 ? null : calls[calls.length - 1][1];
}

/**
 * The facts the repository would hydrate for these ids, keyed id -> createdAt.
 *
 * Everything else is the shape the conjunction needs to let a row through:
 * synced, and an author nobody has blocked. Ids the map does not name come back
 * ABSENT, which is what an unknown row looks like.
 */
function stubPruneFacts(byId: Record<string, number>): void {
  mockGetThreadPruneFacts.mockImplementation((ids) =>
    [...ids]
      .filter((id) => byId[id] !== undefined)
      .map((id) => ({ id, createdAt: byId[id], authorId: 'user-other', syncStatus: 'synced' })),
  );
}

/** A `createdAt` well inside anything these cases serve. */
const CACHED_CREATED_AT = Date.parse('2026-02-01T00:00:00Z');

// One walk page's served range. The lower fence is STRICT and carries the
// server's 12 h + 1 s import-key margin, so `IN_RANGE_CREATED_AT` is the
// cheapest value that clears it.
const WALK_LOW_ISO = '2026-01-10T00:00:00Z';
const WALK_HIGH_ISO = '2026-03-01T00:00:00Z';
const WALK_LOW = Date.parse(WALK_LOW_ISO);
const WALK_HIGH = Date.parse(WALK_HIGH_ISO);
const IN_RANGE_CREATED_AT = WALK_LOW + PRUNE_RANGE_MARGIN_MS + 1000;

/**
 * Make `group-1` an orbit whose pass can actually be armed: the gate, the
 * signed-in user and the cached-id snapshot `capturePruneArmInput` reads before
 * the head request goes out, plus the facts the conjunction hydrates later.
 */
function armPrunableOrbit(options: {
  cachedIds: string[];
  facts?: Record<string, number>;
}): void {
  setStoreState({ userId: 'user-me', conversations: { 'group-1': orbitConversation() } });
  mockGetThreadIdsForConversation.mockReturnValue([...options.cachedIds]);
  stubPruneFacts(
    options.facts ??
      Object.fromEntries(options.cachedIds.map((id) => [id, CACHED_CREATED_AT])),
  );
}

/** A head page that ENDS the list: `hasMore: false`, so the pass is complete. */
function completeHeadPage(ids: string[] = ['head-1']): ListThreadsResponse {
  return listPage({
    threads: ids.map((id) => makeThreadListItem({ threadId: id })),
    totalCount: ids.length,
    hasMore: false,
  });
}

/** The arguments of the Nth engine run. */
function engineCall(index = 0): [readonly string[], PruneRunContext] {
  return mockRunConfirmAndPrune.mock.calls[index] as [readonly string[], PruneRunContext];
}

/** An engine run this test resolves BY HAND, so "still in flight" is provable. */
interface DeferredEngineRun {
  resolve: (report?: PruneRunReport) => void;
  settled: () => boolean;
}

function deferPruneEngine(): DeferredEngineRun {
  let release: (report: PruneRunReport) => void = () => {};
  let settled = false;
  const pending = new Promise<PruneRunReport>((resolve) => {
    release = resolve;
  }).then((report) => {
    settled = true;
    return report;
  });
  // A mock that resolved immediately would make the single-flight and
  // "does not delay the page" cases prove nothing at all.
  mockRunConfirmAndPrune.mockImplementation(() => pending);
  return {
    resolve: (report = pruneReport()) => release(report),
    settled: () => settled,
  };
}

describe('#923 PR B2 the detached pruning runner', () => {
  let engine: DeferredEngineRun | null = null;

  beforeEach(() => {
    // `schedulePrune` is a `setTimeout(0)`: nothing prunes until timers move.
    jest.useFakeTimers();
    engine = null;
  });

  afterEach(async () => {
    // A run left in flight would occupy the single-flight slot for the next
    // case — the slot is module state with no reset hook.
    engine?.resolve();
    engine = null;
    await jest.advanceTimersByTimeAsync(0);
    jest.useRealTimers();
  });

  /** Let the scheduled runner start (and finish, unless the engine is deferred). */
  async function flushPruneRunner(): Promise<void> {
    await jest.advanceTimersByTimeAsync(0);
  }

  /** An orbit with a walked list and nothing but prunable rows cached. */
  async function openPrunableWalk(cachedIds: string[]): Promise<void> {
    armPrunableOrbit({
      cachedIds,
      facts: Object.fromEntries(cachedIds.map((id) => [id, IN_RANGE_CREATED_AT])),
    });
    await openWalkedList(['head-1']);
  }

  /** Apply one walk page whose served range licenses `IN_RANGE_CREATED_AT`. */
  async function applyRangedWalkPage(name = 'walk-1'): Promise<void> {
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({
        threads: [
          makeThreadListItem({ threadId: `${name}-low`, createdAt: WALK_LOW_ISO }),
          makeThreadListItem({ threadId: `${name}-high`, createdAt: WALK_HIGH_ISO }),
        ],
        totalCount: 500,
        hasMore: true,
        nextCursor: `cursor-${name}`,
      }),
    );
    await expect(loadMoreThreadsForGroup('group-1')).resolves.toMatchObject({
      status: 'loaded',
    });
  }

  it('a prune in progress does not delay the next page', async () => {
    await openPrunableWalk(['stale-1']);
    engine = deferPruneEngine();
    await applyRangedWalkPage('walk-1');
    await flushPruneRunner();
    expect(mockRunConfirmAndPrune).toHaveBeenCalledTimes(1);
    expect(engine.settled()).toBe(false);

    // The member scrolls on while the confirmation loop is open.
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({
        threads: [makeThreadListItem({ threadId: 'walk-2-low', createdAt: WALK_LOW_ISO })],
        totalCount: 500,
        hasMore: true,
        nextCursor: 'cursor-walk-2',
      }),
    );
    const page = loadMoreThreadsForGroup('group-1');

    await expect(page).resolves.toMatchObject({ status: 'loaded' });
    // The page's own promise settled with the engine still unresolved: the
    // runner is not on the paging path at all.
    expect(engine.settled()).toBe(false);
  });

  it('two applied pages run one confirmation loop', async () => {
    await openPrunableWalk(['stale-1']);
    engine = deferPruneEngine();

    await applyRangedWalkPage('walk-1');
    await flushPruneRunner();
    expect(mockRunConfirmAndPrune).toHaveBeenCalledTimes(1);

    await applyRangedWalkPage('walk-2');
    await flushPruneRunner();

    // The first run is provably still in flight, so the second page's request
    // is DROPPED — not queued. A queue would let a scroll spend the request
    // budget several times over on evidence the open pass already covers.
    expect(engine.settled()).toBe(false);
    expect(mockRunConfirmAndPrune).toHaveBeenCalledTimes(1);

    engine.resolve();
    await flushPruneRunner();
    expect(mockRunConfirmAndPrune).toHaveBeenCalledTimes(1);
  });

  it('runPrune is never awaited inside runWalkPage', async () => {
    await openPrunableWalk(['stale-1']);
    engine = deferPruneEngine();
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({
        threads: [
          makeThreadListItem({ threadId: 'walk-1-low', createdAt: WALK_LOW_ISO }),
          makeThreadListItem({ threadId: 'walk-1-high', createdAt: WALK_HIGH_ISO }),
        ],
        totalCount: 500,
        hasMore: true,
        nextCursor: 'cursor-walk-1',
      }),
    );

    await expect(loadMoreThreadsForGroup('group-1')).resolves.toMatchObject({
      status: 'loaded',
    });

    // The page has RESOLVED and the runner has not even started: the timer
    // callback runs after the current stack AND after the microtask queue, so
    // the caller already has its `LoadMoreResult` before the first prune
    // statement. A microtask or a bare call would both have run by now.
    expect(mockRunConfirmAndPrune).not.toHaveBeenCalled();

    await flushPruneRunner();
    expect(mockRunConfirmAndPrune).toHaveBeenCalledTimes(1);
  });

  it('a suspended conversation does not run', async () => {
    await openPrunableWalk(['stale-1']);
    // ThreadsScreen suspends while its search overlay is open or the list is
    // unfocused: a hide under an open search would take away a row the member
    // is looking at.
    setPruneSuspended('group-1', true);

    await applyRangedWalkPage('walk-1');
    await flushPruneRunner();

    expect(mockRunConfirmAndPrune).not.toHaveBeenCalled();

    // Resuming is all it takes — the premises were never discarded.
    setPruneSuspended('group-1', false);
    await applyRangedWalkPage('walk-2');
    await flushPruneRunner();
    expect(mockRunConfirmAndPrune).toHaveBeenCalledTimes(1);
  });
});

describe('#923 PR B2 when a pass may run', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(async () => {
    await jest.advanceTimersByTimeAsync(0);
    jest.useRealTimers();
  });

  async function flushPruneRunner(): Promise<void> {
    await jest.advanceTimersByTimeAsync(0);
  }

  it('prune after a complete head page', async () => {
    armPrunableOrbit({ cachedIds: ['stale-1', 'head-1'], facts: { 'stale-1': CACHED_CREATED_AT } });
    mockGetGroupThreads.mockResolvedValue(completeHeadPage(['head-1']));

    await loadThreadsForGroup('group-1');
    // Detached: the head page's own promise has already resolved.
    expect(mockRunConfirmAndPrune).not.toHaveBeenCalled();
    await flushPruneRunner();

    expect(mockRunConfirmAndPrune).toHaveBeenCalledTimes(1);
    const [ids, ctx] = engineCall();
    // `head-1` was SERVED, so P5 shields it; only the cached row the server
    // did not serve is nominated.
    expect([...ids]).toEqual(['stale-1']);
    expect(ctx).toMatchObject({
      conversationId: 'group-1',
      // An id THIS page served — never a cached one.
      positiveControlId: 'head-1',
      complete: true,
      cachedIdCount: 2,
    });
  });

  it('… after an applied walk page, range-scoped', async () => {
    // An INCOMPLETE pass: `hasMore` was never false, so P8's range proof is
    // the only thing that can license a candidate, and the range is exactly
    // what the applied page served.
    armPrunableOrbit({
      cachedIds: ['in-range', 'older-than-the-page', 'newer-than-the-page'],
      facts: {
        'in-range': IN_RANGE_CREATED_AT,
        // On the fence, which is STRICT: the server's keyset is (KEY, id), so
        // a row level with the boundary was never covered.
        'older-than-the-page': WALK_LOW,
        // Above everything the page served — a device-clock future row, which
        // would clear the lower bound vacuously.
        'newer-than-the-page': WALK_HIGH + PRUNE_RANGE_MARGIN_MS + 1000,
      },
    });
    await openWalkedList(['head-1']);
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({
        threads: [
          makeThreadListItem({ threadId: 'walk-low', createdAt: WALK_LOW_ISO }),
          makeThreadListItem({ threadId: 'walk-high', createdAt: WALK_HIGH_ISO }),
        ],
        totalCount: 500,
        hasMore: true,
        nextCursor: 'cursor-2',
      }),
    );

    await expect(loadMoreThreadsForGroup('group-1')).resolves.toMatchObject({
      status: 'loaded',
    });
    await flushPruneRunner();

    // The `notePassPage` range reached the engine as the candidate set it
    // licenses — not as a bound the engine is trusted to re-apply.
    const [ids, ctx] = engineCall();
    expect([...ids]).toEqual(['in-range']);
    expect(ctx).toMatchObject({ complete: false, positiveControlId: 'walk-low' });
  });

  it('… never for a DM list', async () => {
    // A DM thread row IS a message: there is no "the server removed this
    // thread" inference to make about one.
    setStoreState({ userId: 'user-me', conversations: { 'group-1': dmConversation() } });
    mockGetThreadIdsForConversation.mockReturnValue(['stale-1']);
    stubPruneFacts({ 'stale-1': CACHED_CREATED_AT });
    mockGetGroupThreads.mockResolvedValue(completeHeadPage(['msg-1']));

    await loadThreadsForGroup('group-1');
    await flushPruneRunner();

    expect(mockRunConfirmAndPrune).not.toHaveBeenCalled();
    // Not even the id snapshot: the gate is read before anything else is, so a
    // DM list costs one map lookup and no query.
    expect(mockGetThreadIdsForConversation).not.toHaveBeenCalled();
  });

  it("… never on gate 'unknown'", async () => {
    // No conversation row — a cold open straight into a list. Unresolved is
    // NOT the same fact as "not an orbit", and both arm nothing.
    setStoreState({ userId: 'user-me', conversations: {} });
    mockGetThreadIdsForConversation.mockReturnValue(['stale-1']);
    stubPruneFacts({ 'stale-1': CACHED_CREATED_AT });
    mockGetGroupThreads.mockResolvedValue(completeHeadPage(['head-1']));

    await loadThreadsForGroup('group-1');
    await flushPruneRunner();

    expect(mockRunConfirmAndPrune).not.toHaveBeenCalled();
    expect(mockGetThreadIdsForConversation).not.toHaveBeenCalled();

    // And the live re-read, which is the one that matters: armed as an orbit,
    // then the conversations map answers 'unknown' before the detached runner
    // starts (a conversations reload). The runner refuses on its own P1.
    mockGetGroupThreads.mockClear();
    armPrunableOrbit({ cachedIds: ['stale-1'], facts: { 'stale-1': CACHED_CREATED_AT } });
    mockGetGroupThreads.mockResolvedValue(completeHeadPage(['head-1']));
    await loadThreadsForGroup('group-1');
    setStoreState({ conversations: {} });

    await flushPruneRunner();

    expect(mockRunConfirmAndPrune).not.toHaveBeenCalled();
    // And it costs NOTHING: the live gate is read before the lazy blocked-list
    // read, so an unresolved conversation does not spend a request to find out
    // that it has nothing to do. (The pass's own `revalidatePass` would refuse
    // too — but only after that request had already gone out.)
    expect(mockFetchServerBlockedIds).not.toHaveBeenCalled();
  });

  it('… not after a discarded or superseded page', async () => {
    // SUPERSEDED: the page lands after the list was reopened (an own import
    // settling, an unblock). Its rows were not applied, so it may neither
    // widen a pass nor schedule a run.
    await openWalkedList(['head-1']);
    armPrunableOrbit({ cachedIds: ['stale-1'], facts: { 'stale-1': IN_RANGE_CREATED_AT } });
    let settleStale: (body: ListThreadsResponse) => void = () => {};
    mockGetGroupThreads.mockImplementationOnce(
      () =>
        new Promise<ListThreadsResponse>((resolve) => {
          settleStale = resolve;
        }),
    );
    const stale = loadMoreThreadsForGroup('group-1');
    // The reopen's own head page keeps `hasMore`, so IT schedules nothing.
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({ totalCount: 500, hasMore: true, nextCursor: 'head-cursor-2' }),
    );
    await loadThreadsForGroup('group-1', { tail: 'drop' });

    settleStale(
      listPage({
        threads: [makeThreadListItem({ threadId: 'walk-low', createdAt: WALK_LOW_ISO })],
        totalCount: 500,
        hasMore: true,
        nextCursor: 'deep-cursor',
      }),
    );
    await expect(stale).resolves.toMatchObject({ status: 'skipped' });
    await flushPruneRunner();

    expect(mockRunConfirmAndPrune).not.toHaveBeenCalled();
    // The stale page taught the pass NOTHING: a page the walk no longer owns
    // may not widen the coverage a range proof is read from.
    expect(peekPrunePass('group-1')?.seen.has('walk-low')).toBe(false);

    // DISCARDED (#906): a block landed while the page was in flight, so the
    // response's per-viewer values are stale — and a reason to distrust the
    // premises already gathered, not merely to drop the rows.
    armPrunableOrbit({ cachedIds: ['stale-1'], facts: { 'stale-1': IN_RANGE_CREATED_AT } });
    await openWalkedList(['head-1']);
    mockGetGroupThreads.mockImplementationOnce(async () => {
      setStoreBlockedGeneration(1);
      return listPage({
        threads: [makeThreadListItem({ threadId: 'walk-low', createdAt: WALK_LOW_ISO })],
        totalCount: 500,
        hasMore: true,
        nextCursor: 'cursor-2',
      });
    });

    await expect(loadMoreThreadsForGroup('group-1')).resolves.toMatchObject({
      status: 'skipped',
    });
    await flushPruneRunner();

    expect(mockRunConfirmAndPrune).not.toHaveBeenCalled();
    // The pass is GONE, not merely idle: the reason the page was not applied
    // is also a reason to distrust the premises already gathered.
    expect(peekPrunePass('group-1')).toBeNull();
  });

  it('… not after 429 / INVALID_CURSOR', async () => {
    // A 429 has just told this device to stop asking. The applied page before
    // it DID schedule a run; the 429 lands first, and a parked walk is not one
    // the runner may read a pass from.
    await openPrunableWalkWithPage();
    mockGetGroupThreads.mockRejectedValueOnce(new RateLimitError());
    await expect(loadMoreThreadsForGroup('group-1')).resolves.toMatchObject({
      status: 'rate-limited',
    });

    await flushPruneRunner();

    expect(mockRunConfirmAndPrune).not.toHaveBeenCalled();

    // INVALID_CURSOR: the server rejected the cursor, so paging either returns
    // to the head (a new epoch) or stops outright. Either way the coverage
    // this pass reasons from can never be completed.
    await openPrunableWalkWithPage();
    mockGetGroupThreads.mockRejectedValueOnce(
      new ValidationError(400, JSON.stringify({ details: { code: 'INVALID_CURSOR' } })),
    );
    await expect(loadMoreThreadsForGroup('group-1')).resolves.toMatchObject({
      status: 'reopened',
    });

    await flushPruneRunner();

    expect(mockRunConfirmAndPrune).not.toHaveBeenCalled();
  });

  /** An armed, walked orbit with ONE applied page whose run is not yet flushed. */
  async function openPrunableWalkWithPage(): Promise<void> {
    armPrunableOrbit({ cachedIds: ['stale-1'], facts: { 'stale-1': IN_RANGE_CREATED_AT } });
    await openWalkedList(['head-1']);
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({
        threads: [
          makeThreadListItem({ threadId: 'walk-low', createdAt: WALK_LOW_ISO }),
          makeThreadListItem({ threadId: 'walk-high', createdAt: WALK_HIGH_ISO }),
        ],
        totalCount: 500,
        hasMore: true,
        nextCursor: 'cursor-2',
      }),
    );
    await expect(loadMoreThreadsForGroup('group-1')).resolves.toMatchObject({
      status: 'loaded',
    });
  }

  it('… forgets processedMediaIds', async () => {
    armPrunableOrbit({ cachedIds: ['stale-1', 'head-1'], facts: { 'stale-1': CACHED_CREATED_AT } });
    // The media pipeline's own store surface, supplied for this case only.
    setStoreState({ media: {}, mergeMediaForThread: mockMergeMediaForThread });
    const meta: MediaMetadata = {
      mediaId: 'media-9',
      encryptedMetadata: null,
      sizeBytes: 2048,
      uploadedAt: '2026-04-01T10:00:00Z',
      expiresAt: null,
      contentType: 'image/jpeg',
      fileName: 'photo.jpg',
      blurHash: undefined,
      width: 640,
      height: 480,
      duration: undefined,
    };

    // Seeded into the session dedup set…
    await processMediaMetadata([meta], fakeGroupKey, 'group-1', { threadId: 'thread-1' });
    expect(mockSaveMedia).toHaveBeenCalledTimes(1);
    // …which is what makes a second call for the same id free.
    mockSaveMedia.mockClear();
    await processMediaMetadata([meta], fakeGroupKey, 'group-1', { threadId: 'thread-1' });
    expect(mockSaveMedia).not.toHaveBeenCalled();

    // A pass reports that media torn down. Leaving the id in the dedup set
    // would make a later re-import re-seed NOTHING: the row and the file are
    // gone, and the set would say there is nothing to do.
    mockRunConfirmAndPrune.mockResolvedValue(pruneReport({ mediaIds: ['media-9'] }));
    mockGetGroupThreads.mockResolvedValue(completeHeadPage(['head-1']));
    await loadThreadsForGroup('group-1');
    await flushPruneRunner();
    expect(mockRunConfirmAndPrune).toHaveBeenCalledTimes(1);

    await processMediaMetadata([meta], fakeGroupKey, 'group-1', { threadId: 'thread-1' });

    expect(mockSaveMedia).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// #923 PR B2 — `dismissMissingThreadLocally`, by MODE and by GATE
//
// The screen's 404 exit is the one seam a member can reach in one tap, and it
// is UNCONTROLLED: no positive control stands behind it. So in every mode it
// may record that a check happened and hide the row in memory, and it may
// never start the delete clock:
//
//  - an ORBIT thread, in EVERY mode: a BOOKKEEPING row (`recordThreadCheck`,
//    which leaves `first_404_at_ms` NULL and does not count a confirmation)
//    plus a narrow store purge. `quarantineThread` is never called from here —
//    one uncontrolled 404 plus one controlled one would otherwise satisfy §7c;
//  - a DM or an unresolved conversation, in EVERY mode: today's store-only
//    `removeThread`;
//  - `forgetWalkIds` runs on an orbit 404 in every mode, so the dismissed id
//    does not sit in the walk's keep-set bumping `reopenCount`.
//
// `withPruneMode` resets the module registry, so every module these cases
// assert on is required INSIDE the body: a class captured by a top-level import
// is a DIFFERENT class from the freshly required one, and
// `e instanceof ThreadRowMissingError` would then silently read false — the
// case would pass for the wrong reason.
// ---------------------------------------------------------------------------

interface PruneModeHarness {
  service: typeof import('../threadService');
  errors: typeof import('../api/errors');
  quarantine: jest.Mocked<typeof import('../../database/repositories/threadQuarantineRepository')>;
  walk: typeof import('../threadListWalk');
  api: jest.Mocked<typeof import('../api/threads')>;
  /** Merge a partial state into the FRESH store mock. */
  setState: (partial: Record<string, unknown>) => void;
}

async function inPruneMode<T>(
  rawMode: string,
  body: (h: PruneModeHarness) => Promise<T> | T,
): Promise<T> {
  return withPruneMode({ rawMode }, async () => {
    // A fresh `require` IS the mechanism here — see this section's header.
    const service = require('../threadService') as typeof import('../threadService');
    const errors = require('../api/errors') as typeof import('../api/errors');
    const quarantine = require('../../database/repositories/threadQuarantineRepository') as jest.Mocked<
      typeof import('../../database/repositories/threadQuarantineRepository')
    >;
    const walk = require('../threadListWalk') as typeof import('../threadListWalk');
    const api = require('../api/threads') as jest.Mocked<typeof import('../api/threads')>;
    const crypto = require('../crypto/contentCrypto') as jest.Mocked<
      typeof import('../crypto/contentCrypto')
    >;
    const { useAppStore } = require('../../stores/useAppStore') as {
      useAppStore: { getState: jest.Mock };
    };

    // The fresh factories hand back bare `jest.fn()`s; the few the list path
    // needs are given the same defaults the top-level `beforeEach` installs.
    crypto.getOrFetchGroupKey.mockResolvedValue(fakeGroupKey);
    crypto.decryptContent.mockReturnValue('Decrypted');

    const setState = (partial: Record<string, unknown>): void => {
      useAppStore.getState.mockReturnValue({ ...useAppStore.getState(), ...partial });
    };

    return body({ service, errors, quarantine, walk, api, setState });
  });
}

/** The cached row whose 404 every case below dismisses. */
function missingThread(): Thread {
  return makeStoredThread({ id: 'thread-404', conversationId: 'group-1' });
}

describe.each(['on', 'dry-run', 'off'] as const)(
  "#923 PR B2 dismissMissingThreadLocally — PRUNE_MODE '%s'",
  (mode) => {
    it('an orbit 404 records a check and hides narrowly, in every mode', async () => {
      await inPruneMode(mode, (h) => {
        h.setState({
          threads: { 'thread-404': missingThread() },
          conversations: { 'group-1': orbitConversation() },
        });

        const handled = h.service.dismissMissingThreadLocally(
          'thread-404',
          new h.errors.ThreadRowMissingError('gone'),
        );

        expect(handled).toBe(true);
        // A BOOKKEEPING row, which hides nothing on disk and counts no
        // confirmation, plus a narrow store purge: the SQLite row, its
        // replies, its FTS rows, its watermark and every media file stay
        // exactly where they are. Nothing in this function can reach a delete.
        expect(h.quarantine.recordThreadCheck).toHaveBeenCalledWith({
          threadId: 'thread-404',
          conversationId: 'group-1',
          outcome: '404',
          nowMs: expect.any(Number),
        });
        expect(mockPurgeThreads).toHaveBeenCalledWith('group-1', ['thread-404'], 'narrow');
        expect(mockRemoveThread).not.toHaveBeenCalled();
      });
    });

    it('an orbit 404 NEVER starts the delete clock, in every mode', async () => {
      await inPruneMode(mode, (h) => {
        h.setState({
          threads: { 'thread-404': missingThread() },
          conversations: { 'group-1': orbitConversation() },
        });

        h.service.dismissMissingThreadLocally(
          'thread-404',
          new h.errors.ThreadRowMissingError('gone'),
        );

        // THE CLAUSE. `quarantineThread` writes `first_404_at_ms` and
        // increments `confirmations`; reaching it from an uncontrolled screen
        // 404 would let one tap plus one controlled engine 404 satisfy §7c's
        // "a second explicit 404".
        expect(h.quarantine.quarantineThread).not.toHaveBeenCalled();
      });
    });

    it('a DM 404 stays store-only, and leaves the walk alone', async () => {
      await inPruneMode(mode, async (h) => {
        h.setState({
          threads: { 'thread-404': missingThread() },
          conversations: { 'group-1': dmConversation() },
        });
        h.api.getGroupThreads.mockResolvedValue({
          threads: [
            makeThreadListItem({ threadId: 'keep-1' }),
            makeThreadListItem({ threadId: 'thread-404' }),
          ],
          totalCount: 2,
          hasMore: false,
        });
        await h.service.loadThreadsForGroup('group-1');

        h.service.dismissMissingThreadLocally(
          'thread-404',
          new h.errors.ThreadRowMissingError(),
        );

        expect(mockRemoveThread).toHaveBeenCalledWith('thread-404');
        expect(h.quarantine.quarantineThread).not.toHaveBeenCalled();
        // A DM is never pruned, so there is no bookkeeping to keep about it.
        expect(h.quarantine.recordThreadCheck).not.toHaveBeenCalled();
        expect(mockPurgeThreads).not.toHaveBeenCalled();
        // `forgetWalkIds` is for an ORBIT 404 only.
        expect(h.walk.peekWalk('group-1')?.headIds).toEqual(['keep-1', 'thread-404']);
      });
    });

    it("an unresolved conversation ('unknown') stays store-only", async () => {
      await inPruneMode(mode, (h) => {
        // A cold-start deep link resolves `'unknown'`: the conversation list
        // has not loaded, so the orbit cannot be CONFIRMED — which is not the
        // same fact as "this is not an orbit".
        h.setState({ threads: { 'thread-404': missingThread() }, conversations: {} });

        expect(
          h.service.dismissMissingThreadLocally(
            'thread-404',
            new h.errors.ThreadRowMissingError(),
          ),
        ).toBe(true);

        expect(mockRemoveThread).toHaveBeenCalledWith('thread-404');
        expect(h.quarantine.quarantineThread).not.toHaveBeenCalled();
        // Nothing is recorded either: the row would be scoped to a
        // conversation this path cannot name as an orbit.
        expect(h.quarantine.recordThreadCheck).not.toHaveBeenCalled();
        expect(mockPurgeThreads).not.toHaveBeenCalled();
      });
    });

    it('a bare NotFoundError is not destructive and returns false', async () => {
      await inPruneMode(mode, (h) => {
        h.setState({
          threads: { 'thread-404': missingThread() },
          conversations: { 'group-1': orbitConversation() },
        });

        // The group-key leg and the replies leg can 404 too, and neither is
        // evidence that the thread ROW is gone.
        const handled = h.service.dismissMissingThreadLocally(
          'thread-404',
          new h.errors.NotFoundError('group key 404'),
        );

        expect(handled).toBe(false);
        expect(h.quarantine.quarantineThread).not.toHaveBeenCalled();
        expect(h.quarantine.recordThreadCheck).not.toHaveBeenCalled();
        expect(mockPurgeThreads).not.toHaveBeenCalled();
        expect(mockRemoveThread).not.toHaveBeenCalled();
      });
    });

    it('an orbit 404 drops the id from the walk keep-set', async () => {
      await inPruneMode(mode, async (h) => {
        h.setState({
          threads: { 'thread-404': missingThread() },
          conversations: { 'group-1': orbitConversation() },
        });
        h.api.getGroupThreads.mockResolvedValue({
          threads: [
            makeThreadListItem({ threadId: 'keep-1' }),
            makeThreadListItem({ threadId: 'thread-404' }),
          ],
          totalCount: 2,
          hasMore: false,
        });
        await h.service.loadThreadsForGroup('group-1');
        expect(h.walk.peekWalk('group-1')?.headIds).toEqual(['keep-1', 'thread-404']);

        h.service.dismissMissingThreadLocally(
          'thread-404',
          new h.errors.ThreadRowMissingError(),
        );

        // In EVERY mode: the dismissed id is in the keep-set, and leaving it
        // there would make the next refresh keep it listed and count a dropped
        // tail on the reopen.
        expect(h.walk.peekWalk('group-1')?.headIds).toEqual(['keep-1']);
      });
    });
  },
);

// The engine's "hide nothing whose proof never reached disk" rule is pinned
// where that hide lives, in `threadQuarantine.test.ts` (S2). The screen path
// no longer writes a proof at all, so it has no such rule to pin.

describe("#923 PR B2 loadThread's 404 is the thread row's alone", () => {
  it('converts a 404 from the thread call into the dismissible subclass', async () => {
    mockGetThread.mockRejectedValueOnce(new NotFoundError('thread gone'));

    const error = await loadThread('thread-1').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ThreadRowMissingError);
    setStoreThreads({ 'thread-1': makeStoredThread() });
    expect(dismissMissingThreadLocally('thread-1', error)).toBe(true);
  });

  it('leaves a key-leg 404 as a bare NotFoundError, which dismisses nothing', async () => {
    // One line wider a try and this 404 would reach the quarantine path.
    mockGetThread.mockResolvedValue(makeThreadResponse());
    mockGetOrFetchGroupKey.mockRejectedValueOnce(new NotFoundError('no key'));

    const error = await loadThread('thread-1').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundError);
    expect(error).not.toBeInstanceOf(ThreadRowMissingError);
    expect(dismissMissingThreadLocally('thread-1', error)).toBe(false);
    expect(mockRemoveThread).not.toHaveBeenCalled();
    expect(mockQuarantineThread).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #923 PR B2 — the read paths, and the restore seams
//
// A hide is only reversible if every path that is evidence of life un-hides,
// and only safe if no painting path puts a hidden row back on screen. The
// EXCLUSION itself belongs to the repositories (`getRecentThreadsForConversation`
// filters, `getThreadsByIds` deliberately does not) and is pinned against real
// SQLite in `threadQuarantineRepository.test.ts` / `threadRepository.test.ts`.
// What is this module's to get wrong — and what these cases pin — is WHICH read
// each path goes through, in which ORDER relative to its own writes.
// ---------------------------------------------------------------------------

describe('#923 PR B2 read paths and restore seams', () => {
  afterEach(() => {
    // These cases install call-order implementations, and `clearAllMocks` keeps
    // implementations. Restoring the factory defaults here keeps them from
    // leaking into anything that runs after.
    for (const mock of [mockSetThreads, mockUpsertThread, mockSaveThreadBatch, mockDbSaveThread]) {
      mock.mockReset();
    }
    mockGetThreadsByIds.mockReset();
    mockGetThreadsByIds.mockReturnValue([]);
    mockUnquarantineThreads.mockReset();
    mockUnquarantineThreads.mockReturnValue([]);
  });

  it('hydrateThreadsFromLocal does not paint a quarantined row', () => {
    // The filter is the repository's; the READ is this module's choice. The
    // bounded paint read is the one whose contract applies the exclusion —
    // `getThreadsByIds` is exclusion-free BY CONTRACT, and a paint that merged
    // instead of replacing would leave a hidden row listed from the previous
    // paint. Both are mutations of this function, and both are caught here.
    mockGetQuarantinedIdSet.mockReturnValue(new Set(['hidden-1']));
    const visible = makeStoredThread({ id: 'visible-1' });
    mockGetRecentThreadsForConversation.mockReturnValueOnce([visible]);

    hydrateThreadsFromLocal('group-1');

    expect(mockGetRecentThreadsForConversation).toHaveBeenCalledWith('group-1', 200);
    expect(mockGetThreadsByIds).not.toHaveBeenCalled();
    expect(mockSetThreads).toHaveBeenCalledWith('group-1', [visible]);
    expect(mockMergeThreads).not.toHaveBeenCalled();
  });

  it('ensureThreadEntitiesCached excludes only with the opt-in', () => {
    mockGetQuarantinedIdSet.mockReturnValue(new Set(['hidden-1']));

    ensureThreadEntitiesCached(['hidden-1', 'ok-1']);
    // The DEFAULT is exclusion-free: a deep link, an export, the recency
    // fallback and the prune's own facts all still have to reach a hidden row.
    expect(mockGetThreadsByIds).toHaveBeenLastCalledWith(['hidden-1', 'ok-1']);

    ensureThreadEntitiesCached(['hidden-1', 'ok-1'], {});
    expect(mockGetThreadsByIds).toHaveBeenLastCalledWith(['hidden-1', 'ok-1']);

    // The search hydrate is the one caller that opts in.
    ensureThreadEntitiesCached(['hidden-1', 'ok-1'], { excludeQuarantined: true });
    expect(mockGetThreadsByIds).toHaveBeenLastCalledWith(['ok-1']);
  });

  it('a served page un-quarantines before the recency fallback read', async () => {
    const order: string[] = [];
    mockUnquarantineThreads.mockImplementation((ids) => {
      order.push(`restore:${[...ids].join(',')}`);
      return [];
    });
    mockGetThreadsByIds.mockImplementation((ids) => {
      order.push(`fallback:${[...ids].join(',')}`);
      return [];
    });
    mockSaveThreadBatch.mockImplementation(() => {
      order.push('persist');
    });
    mockSetThreads.mockImplementation(() => {
      order.push('write');
    });
    mockGetGroupThreads.mockResolvedValue(listPage());

    await loadThreadsForGroup('group-1');

    // Every RAW id the server served is evidence the thread is alive, and the
    // un-hide runs BEFORE the fallback read and the store write, so neither
    // reads a row that is about to come back.
    expect(order).toEqual(['restore:thread-1', 'fallback:thread-1', 'persist', 'write']);
  });

  it('applyReplyToParentThread un-quarantines before its upsert', () => {
    const order: string[] = [];
    mockUnquarantineThreads.mockImplementation(() => {
      order.push('restore');
      return [];
    });
    mockUpsertThread.mockImplementation(() => {
      order.push('upsert');
    });
    setStoreThreads({ 'thread-1': makeStoredThread() });

    applyReplyToParentThread('group-1', 'thread-1', 5000);

    // Restoring first means the upsert lands on an un-hidden row, rather than
    // re-listing one the exclusion Set would hide again on the next hydrate.
    expect(mockUnquarantineThreads).toHaveBeenCalledWith(['thread-1']);
    expect(order).toEqual(['restore', 'upsert']);
  });

  it('a successful loadThread restores', () => {
    const order: string[] = [];
    mockDbSaveThread.mockImplementation(() => {
      order.push('persist');
    });
    mockUnquarantineThreads.mockImplementation(() => {
      order.push('restore');
      return [];
    });
    mockUpsertThread.mockImplementation(() => {
      order.push('upsert');
    });
    mockGetThread.mockResolvedValue(makeThreadResponse());

    return loadThread('thread-1').then(() => {
      // A 200 from the detail route is the strongest evidence there is. After
      // the write, so the re-list lands on a row that is already current.
      expect(mockUnquarantineThreads).toHaveBeenCalledWith(['thread-1']);
      expect(order).toEqual(['persist', 'restore', 'upsert']);
    });
  });

  it('a restore re-lists the row without a remount', () => {
    const restored = makeStoredThread({ id: 'thread-hidden', conversationId: 'group-1' });
    setStoreState({ threadIdsByConversation: { 'group-1': ['head-1'] } });
    mockUnquarantineThreads.mockReturnValue(['thread-hidden']);
    mockGetThreadsByIds.mockReturnValue([restored]);

    expect(restoreQuarantinedThreads(['thread-hidden'])).toEqual(['thread-hidden']);

    // ADDITIVE, into a list that already exists: no replace, no trim, and no
    // paging-slot write — each of those is something the member would see as
    // the list jumping under them.
    expect(mockMergeThreads).toHaveBeenCalledWith('group-1', [restored]);
    expect(mockSetThreads).not.toHaveBeenCalled();
    expect(mockTrimThreadsToHead).not.toHaveBeenCalled();
    expect(mockSetThreadListPaging).not.toHaveBeenCalled();
    expect(mockCacheThreadEntities).not.toHaveBeenCalled();

    // A conversation whose id list is ABSENT gets the ENTITY only: `undefined`
    // there means "never loaded in this session", and creating the key would
    // turn a restore into a list refetch for a list nobody is looking at.
    mockMergeThreads.mockClear();
    setStoreState({ threadIdsByConversation: {} });

    restoreQuarantinedThreads(['thread-hidden']);

    expect(mockCacheThreadEntities).toHaveBeenCalledWith([restored]);
    expect(mockMergeThreads).not.toHaveBeenCalled();
  });

  it('hiding does not change hasMore or reopenCount', async () => {
    // This suite's mode is `dry-run`, where the dismissal is store-only — and
    // `forgetWalkIds` still runs, because the keep-set question is the same in
    // every mode.
    await openWalkedList(['head-1', 'thread-404']);
    mockGetGroupThreads.mockResolvedValueOnce(
      listPage({
        threads: [makeThreadListItem({ threadId: 'tail-1' })],
        totalCount: 500,
        hasMore: true,
        nextCursor: 'cursor-2',
      }),
    );
    await loadMoreThreadsForGroup('group-1');
    setStoreState({
      threads: { 'thread-404': missingThread() },
      conversations: { 'group-1': orbitConversation() },
    });
    const before = peekWalk('group-1');
    const slotBefore = lastPagingSlot();

    expect(dismissMissingThreadLocally('thread-404', new ThreadRowMissingError())).toBe(true);

    const after = peekWalk('group-1');
    // The id is gone from the keep-set…
    expect(after?.headIds).toEqual(['head-1']);
    // …and NOTHING else moved: a dismissal is not a page. A `reopenWalk` here
    // would bump the slot's `reopenCount`, which is the screen's
    // scroll-to-top signal, and drop the walked tail with it.
    expect(after?.status).toBe(before?.status);
    expect(after?.hasCursor).toBe(true);
    expect(after?.tailSize).toBe(before?.tailSize);
    expect(after?.totalCount).toBe(before?.totalCount);
    expect(after?.epoch).toBe(before?.epoch);
    expect(walkHasMore('group-1')).toBe(true);
    expect(lastPagingSlot()).toEqual(slotBefore);
  });
});
