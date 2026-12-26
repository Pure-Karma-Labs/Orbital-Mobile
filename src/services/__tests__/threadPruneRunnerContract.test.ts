/**
 * The two parts of the prune contract only `threadService` can keep (#923 PR B2).
 *
 * 1. `PruneRunContext.stillConfirmable` re-applies the FULL conjunction — P2
 *    (this pass's arm-time candidate snapshot) and P5 (absent from every raw id
 *    the pass saw) included. The hard-delete stage's input comes from the
 *    QUARANTINE TABLE, not from the pass, so no other layer can apply those two
 *    clauses: a widened answer here is the one way a live thread the current
 *    page just served could reach `removeThreadsLocally`.
 * 2. `forgetWalkIds` runs on an orbit 404 in EVERY mode, and takes nothing else
 *    with it: no `reopenCount` bump (the list's scroll-to-top signal) and no
 *    `hasMore` change.
 *
 * The engine (`threadPrune`) is mocked: these are wiring assertions, and the
 * 404 loop has its own suites (`threadPruneConfirm`, `threadQuarantine`,
 * `threadPruneMode`). `threadPrunePass` and `threadListWalk` are REAL — they
 * are the state the clauses read.
 */

// ---------------------------------------------------------------------------
// Module mocks — must be declared before imports
// ---------------------------------------------------------------------------

jest.mock('../../database/connection', () => ({
  isDatabaseInitialized: jest.fn(() => true),
}));

jest.mock('../../database/repositories/threadRepository', () => ({
  saveThread: jest.fn(),
  saveThreadBatch: jest.fn(),
  getRecentThreadsForConversation: jest.fn(() => []),
  getThreadsByIds: jest.fn(() => []),
  getThread: jest.fn(() => null),
  getThreadIdsForConversation: jest.fn(() => [] as string[]),
  getThreadPruneFacts: jest.fn(() => []),
}));

jest.mock('../../database/repositories/replyRepository', () => ({
  saveReply: jest.fn(),
  saveReplyBatch: jest.fn(),
  getRepliesForThread: jest.fn(() => []),
  deleteReply: jest.fn(),
  getThreadIdsWithUnsyncedReplies: jest.fn(() => [] as string[]),
}));

jest.mock('../../database/repositories/mediaRepository', () => ({
  getMedia: jest.fn(() => null),
  saveMedia: jest.fn(),
  getThreadLevelMedia: jest.fn(() => []),
  getMediaForReply: jest.fn(() => []),
  getMediaForThreadReplies: jest.fn(() => []),
  updateMediaParent: jest.fn(),
}));

jest.mock('../../database/repositories/threadQuarantineRepository', () => ({
  getQuarantinedIdSet: jest.fn(() => new Set<string>()),
  quarantineThread: jest.fn(() => true),
  recordThreadCheck: jest.fn(),
  unquarantineThreads: jest.fn(() => [] as string[]),
  clearQuarantine: jest.fn(),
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
  PendingWrapError: class PendingWrapError extends Error {},
  decryptContent: jest.fn(() => Promise.resolve('plain')),
  encryptContent: jest.fn(),
  getOrFetchGroupKey: jest.fn(() => Promise.resolve(new Uint8Array(32))),
}));

jest.mock('../crypto/importCrypto', () => ({
  openImportMetaWithKey: jest.fn(() => null),
}));

jest.mock('../blockedUsersSync', () => ({
  fetchServerBlockedIds: jest.fn(() => Promise.resolve(new Set<string>())),
}));

// The ENGINE. Mocked so these tests are about the context the service builds.
jest.mock('../threadPrune', () => ({
  runConfirmAndPrune: jest.fn(),
  clearPruneSession: jest.fn(),
}));

const mockPurgeThreads = jest.fn();
const mockRemoveThread = jest.fn();
const storeState: Record<string, unknown> = {};

jest.mock('../../stores/useAppStore', () => ({
  useAppStore: {
    getState: jest.fn(() => storeState),
  },
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import {
  dismissMissingThreadLocally,
  loadThreadsForGroup,
  leaveThreadList,
} from '../threadService';
import { clearThreadListPaging, peekWalk } from '../threadListWalk';
import { clearPrunePasses } from '../threadPrunePass';
import { clearMountedThreads } from '../mountedThreadDetails';
import { runConfirmAndPrune } from '../threadPrune';
import { NotFoundError, ThreadRowMissingError } from '../api/errors';
import { getGroupThreads } from '../api/threads';
import {
  getThreadIdsForConversation,
  getThreadPruneFacts,
} from '../../database/repositories/threadRepository';
import { PRUNE_MODE } from '../../config/pruneMode';
import type { PruneRunContext, PruneRunReport } from '../threadPrune';
import type { ListThreadsResponse, ThreadListItem } from '../../types/api';
import type { Thread } from '../../types/store';

const mockGetGroupThreads = getGroupThreads as jest.MockedFunction<typeof getGroupThreads>;
const mockRunConfirmAndPrune = runConfirmAndPrune as jest.MockedFunction<typeof runConfirmAndPrune>;
const mockGetThreadIdsForConversation = getThreadIdsForConversation as jest.MockedFunction<
  typeof getThreadIdsForConversation
>;
const mockGetThreadPruneFacts = getThreadPruneFacts as jest.MockedFunction<
  typeof getThreadPruneFacts
>;

const GROUP = 'group-1';
/** Cached before the pass started, and NOT served by the head page: a candidate. */
const CACHED = 'cached-thread';
/** Served by the head page: in `pass.seen`, and never in `candidateIds`. */
const SERVED = 'served-thread';

const CREATED_AT = '2026-06-01T10:00:00Z';
const CREATED_AT_MS = new Date(CREATED_AT).getTime();

function listItem(threadId: string): ThreadListItem {
  return {
    threadId,
    groupId: GROUP,
    authorId: 'author-1',
    authorUsername: 'alice',
    authorDisplayName: 'Alice',
    encryptedTitle: null,
    titleIv: null,
    encryptedBody: null,
    bodyIv: null,
    replyCount: 0,
    lastReplyAt: null,
    createdAt: CREATED_AT,
    mediaCount: 0,
  } as unknown as ThreadListItem;
}

function headPage(ids: readonly string[]): ListThreadsResponse {
  return {
    threads: ids.map(listItem),
    hasMore: false,
    totalCount: ids.length,
  } as unknown as ListThreadsResponse;
}

function emptyReport(): PruneRunReport {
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
    complete: true,
    restoredIds: [],
    hiddenIds: [],
    deletedIds: [],
    mediaIds: [],
    threadsRemoved: 0,
    repliesRemoved: 0,
  };
}

function storedThread(id: string): Thread {
  return {
    id,
    conversationId: GROUP,
    authorId: 'author-1',
    authorUsername: 'alice',
    title: null,
    body: null,
    contentType: 'text',
    pinned: false,
    replyCount: 0,
    lastReplyAt: null,
    createdAt: CREATED_AT_MS,
    updatedAt: CREATED_AT_MS,
    syncStatus: 'synced',
    isImport: false,
    importSource: null,
    mediaCount: 0,
  } as Thread;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();

  // The store first: `clearThreadListPaging` writes through to it.
  for (const key of Object.keys(storeState)) delete storeState[key];
  Object.assign(storeState, {
    userId: 'user-1',
    activeThreadId: null,
    blockedUsersGeneration: 0,
    blockedUserIds: [] as string[],
    blockedUserProfiles: {},
    threads: {} as Record<string, Thread>,
    threadIdsByConversation: {} as Record<string, string[]>,
    replies: {},
    replyIdsByThread: {},
    threadListPaging: {},
    contacts: {},
    // A retention orbit: `contentRetentionDays` is a number, so media is KEPT.
    conversations: { [GROUP]: { id: GROUP, type: 'group', contentRetentionDays: 7 } },
    setThreads: jest.fn(),
    mergeThreads: jest.fn(() => 0),
    cacheThreadEntities: jest.fn(),
    trimThreadsToHead: jest.fn(),
    setThreadListPaging: jest.fn(),
    clearThreadListPaging: jest.fn(),
    upsertThread: jest.fn(),
    purgeThreads: mockPurgeThreads,
    removeThread: mockRemoveThread,
    bumpLastMessageAt: jest.fn(),
  });

  clearThreadListPaging();
  clearPrunePasses();
  clearMountedThreads();
});

afterEach(() => {
  jest.useRealTimers();
});

// ---------------------------------------------------------------------------
// 1. stillConfirmable
// ---------------------------------------------------------------------------

/**
 * Open a complete head page over one cached id, let the detached runner start,
 * and hand back the context the service built for the engine.
 */
async function captureRunContext(): Promise<PruneRunContext> {
  mockGetThreadIdsForConversation.mockReturnValue([CACHED]);
  mockGetGroupThreads.mockResolvedValue(headPage([SERVED]));
  // P3/P4/P6b/P8: a synced row with a valid timestamp, inside the served range
  // of a COMPLETE pass (which short-circuits the range clause entirely).
  mockGetThreadPruneFacts.mockImplementation((ids) =>
    [...ids].map((id) => ({
      id,
      createdAt: CREATED_AT_MS,
      authorId: 'author-1',
      syncStatus: 'synced',
    })),
  );
  mockRunConfirmAndPrune.mockResolvedValue(emptyReport());

  await loadThreadsForGroup(GROUP);
  // The runner is DETACHED: nothing has run until the macrotask fires.
  expect(mockRunConfirmAndPrune).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(0);

  expect(mockRunConfirmAndPrune).toHaveBeenCalledTimes(1);
  const call = mockRunConfirmAndPrune.mock.calls[0];
  expect(call[0]).toEqual([CACHED]);
  return call[1];
}

describe('stillConfirmable re-applies the clauses only the caller can enforce', () => {
  it('answers with the candidate the pass actually nominated', async () => {
    const ctx = await captureRunContext();
    await expect(ctx.stillConfirmable([CACHED])).resolves.toEqual([CACHED]);
  });

  it('refuses an id the current page SERVED (P5, and P2)', async () => {
    const ctx = await captureRunContext();
    // The hard-delete stage reads the QUARANTINE TABLE, so it can legitimately
    // offer an id this pass never nominated. A served id is alive by
    // definition; answering with it would delete a row the member can see.
    await expect(ctx.stillConfirmable([SERVED])).resolves.toEqual([]);
  });

  it('refuses an id that was not cached when the pass was armed (P2)', async () => {
    const ctx = await captureRunContext();
    await expect(ctx.stillConfirmable(['never-cached'])).resolves.toEqual([]);
  });

  it('refuses everything once the pass is gone', async () => {
    const ctx = await captureRunContext();
    leaveThreadList(GROUP);
    await expect(ctx.stillConfirmable([CACHED])).resolves.toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. forgetWalkIds on a 404
// ---------------------------------------------------------------------------

describe('an orbit 404 forgets the walk id in every mode', () => {
  beforeEach(async () => {
    mockGetThreadIdsForConversation.mockReturnValue([]);
    mockGetGroupThreads.mockResolvedValue({
      ...headPage([SERVED, CACHED]),
      hasMore: true,
      nextCursor: 'cursor-2',
    } as unknown as ListThreadsResponse);
    await loadThreadsForGroup(GROUP);
    storeState.threads = { [SERVED]: storedThread(SERVED) };
  });

  it('drops the dismissed id from the walk keep-set, mode notwithstanding', () => {
    // The shipped mode for 1.7.8. The id has to leave the keep-set here too:
    // leaving it would make the next refresh keep listing a row the server
    // 404s, and a reopen would count a dropped tail and scroll to the top.
    expect(PRUNE_MODE).not.toBe('on');
    const before = peekWalk(GROUP);
    expect(before?.headIds).toEqual([SERVED, CACHED]);
    const paging = storeState.setThreadListPaging as jest.Mock;
    const pagingBefore = paging.mock.calls.at(-1)?.[1];
    const callsBefore = paging.mock.calls.length;

    const handled = dismissMissingThreadLocally(SERVED, new ThreadRowMissingError());

    expect(handled).toBe(true);
    const after = peekWalk(GROUP);
    expect(after?.headIds).toEqual([CACHED]);
    // Not a page: the footer and the scroll signal are untouched.
    expect(after?.status).toBe(before?.status);
    expect(after?.hasCursor).toBe(before?.hasCursor);
    expect(after?.totalCount).toBe(before?.totalCount);
    // A hide is not a page: whatever the walk mirrors after the dismissal is
    // byte-for-byte the state it mirrored before it — `reopenCount` and
    // `hasMore` above all. (The real slice drops an equal write entirely; this
    // mock records every call, so the assertion is on the VALUE.)
    for (const [, state] of paging.mock.calls.slice(callsBefore)) {
      expect(state).toEqual(pagingBefore);
    }
  });

  it('is a no-op for an error that is not a missing thread row', () => {
    const handled = dismissMissingThreadLocally(SERVED, new Error('nope'));

    expect(handled).toBe(false);
    expect(peekWalk(GROUP)?.headIds).toEqual([SERVED, CACHED]);
    expect(mockRemoveThread).not.toHaveBeenCalled();
    expect(mockPurgeThreads).not.toHaveBeenCalled();
  });

  it('is a no-op for a BASE NotFoundError — the other 404 legs', () => {
    // `loadThread` converts a 404 from the `getThread` call ALONE. A
    // `NotFoundError` reaching here came from the group-key leg or the replies
    // leg, and neither is evidence about the thread row: testing the base
    // class would dismiss a thread that is perfectly alive.
    const handled = dismissMissingThreadLocally(SERVED, new NotFoundError());

    expect(handled).toBe(false);
    expect(peekWalk(GROUP)?.headIds).toEqual([SERVED, CACHED]);
    expect(mockRemoveThread).not.toHaveBeenCalled();
    expect(mockPurgeThreads).not.toHaveBeenCalled();
  });
});
