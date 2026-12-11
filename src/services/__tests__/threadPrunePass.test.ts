/**
 * Tests for threadPrunePass — the local thread prune's pass bookkeeping and its
 * P1-P10 decision conjunction (#923 PR B2).
 *
 * NOTHING HERE DELETES ANYTHING, and neither does the module: every assertion
 * below is about which ids are NOMINATED for §7a's 404 proof. The suite is the
 * mutation matrix's target — each clause of `resolveConfirmableIds` is flipped
 * in Verification 5 and must fail a named test in this file — so the test names
 * are a contract and every case asserts a RESULTING ID LIST wherever one
 * exists, never merely that a collaborator was called.
 *
 * `threadListWalk` and `mountedThreadDetails` are the REAL modules: the pass is
 * keyed on the walk's own epoch and shielded by the real mount registry, and a
 * stubbed epoch source would let the suite assert bookkeeping the production
 * walk cannot actually produce (a cursor-bearing walk, a reopen mid-read).
 * Only the store, the reply repository and the server blocked-list read are
 * mocked.
 */

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

// `mock`-prefixed so babel-plugin-jest-hoist lets the hoisted factory close
// over it.
const mockState = {
  userId: 'user-self' as string | null,
  blockedUserIds: [] as string[],
  blockedUsersGeneration: 0,
  activeThreadId: null as string | null,
  threads: {} as Record<string, { syncStatus: string }>,
  conversations: {} as Record<string, { contentRetentionDays?: number | null }>,
  setThreadListPaging: jest.fn(), // threadListWalk's commit() calls this
  clearThreadListPaging: jest.fn(), // ...and its clearThreadListPaging() this
};
jest.mock('../../stores/useAppStore', () => ({ useAppStore: { getState: () => mockState } }));

const mockGetThreadIdsWithUnsyncedReplies = jest.fn((_ids: readonly string[]) => [] as string[]);
jest.mock('../../database/repositories/replyRepository', () => ({
  getThreadIdsWithUnsyncedReplies: (ids: readonly string[]) =>
    mockGetThreadIdsWithUnsyncedReplies(ids),
}));

const mockFetchServerBlockedIds = jest.fn(async () => new Set<string>());
jest.mock('../blockedUsersSync', () => ({
  fetchServerBlockedIds: () => mockFetchServerBlockedIds(),
}));

import { PRUNE_RANGE_MARGIN_MS } from '../../config/pruneMode';
import type { ThreadPruneFacts } from '../../database/repositories/threadRepository';
import {
  clearMountedThreads,
  releaseMountedThread,
  retainMountedThread,
} from '../mountedThreadDetails';
import {
  applyWalkPage,
  beginWalkPage,
  clearThreadListPaging,
  discardWalkPage,
  failWalkPage,
  leaveWalk,
  noteInvalidCursor,
  openWalk,
  peekWalk,
  refreshWalk,
  reopenWalk,
} from '../threadListWalk';
import {
  PRUNE_BLOCKED_READ_ATTEMPTS,
  armPrunePass,
  clearPrunePasses,
  ensurePassBlockedIds,
  forgetPassCandidates,
  notePassPage,
  peekPrunePass,
  recordPassConfirm,
  resolveConfirmableIds,
  resolvePruneRetention,
  revalidatePass,
  selectPruneCandidates,
  voidPrunePass,
} from '../threadPrunePass';
import type { ArmPrunePassInput, PruneGate, PruneRetention } from '../threadPrunePass';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CONV = 'conv-1';
const OTHER_CONV = 'conv-2';
const SELF = 'user-self';

const THREAD_A = 'thread-a';
const THREAD_B = 'thread-b';
const THREAD_C = 'thread-c';
/** A served raw id that never decrypted: no store entity, no facts row. */
const RAW_UNDECRYPTABLE = 'raw-undecryptable';

// Real UUIDv4 fixtures, used where a test is about the blocked SETS (the
// module itself never validates an id's shape).
const UID_AUTHOR = '11111111-1111-4111-8111-111111111111';
const UID_BLOCKED_SERVER = '22222222-2222-4222-8222-222222222222';
const UID_BLOCKED_LOCAL = '33333333-3333-4333-8333-333333333333';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A valid epoch-ms timestamp; also the served pages' minimum in the P8 tests. */
const T0 = 1_700_000_000_000;
const PAGE_LOW = T0;
const PAGE_HIGH = T0 + 40 * DAY_MS;
/** Spelled out, so the P8b margin tests do not read the constant they pin. */
const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Open a REAL walk (cursorless, pageable) and return the epoch it issued. */
function openFor(options: { conversationId?: string; ids?: readonly string[] } = {}): number {
  const conversationId = options.conversationId ?? CONV;
  openWalk(conversationId, {
    ids: options.ids ?? [],
    hasMore: true,
    hasCursor: true,
    totalCount: 100,
  });
  const walk = peekWalk(conversationId);
  if (walk === null) throw new Error('openFor: the walk was not created');
  return walk.epoch;
}

/** Open a walk and page it forward once, so it now holds a cursor. */
function openWithCursor(conversationId = CONV): number {
  openFor({ conversationId, ids: ['head-1'] });
  const claim = beginWalkPage(conversationId);
  if (!claim.ok) throw new Error(`openWithCursor: expected a claim, got ${claim.status}`);
  applyWalkPage(conversationId, claim.epoch, {
    ids: ['tail-1'],
    hasMore: true,
    nextCursor: 'cursor-1',
    totalCount: 100,
  });
  const walk = peekWalk(conversationId);
  if (walk === null || !walk.hasCursor) throw new Error('openWithCursor: no cursor was adopted');
  return walk.epoch;
}

/** The arm input a healthy orbit would capture, with the field under test overridden. */
function armInput(overrides: Partial<ArmPrunePassInput> & { epoch: number }): ArmPrunePassInput {
  return {
    gate: 'orbit',
    userId: mockState.userId,
    candidateIds: [THREAD_A],
    headRawIds: [],
    complete: true,
    blockedGeneration: mockState.blockedUsersGeneration,
    retention: 'keep',
    ...overrides,
  };
}

interface ArmOptions {
  conversationId?: string;
  candidateIds?: readonly string[];
  headRawIds?: readonly string[];
  /** Defaults to `true`, so a test about another clause is not gated by P8. */
  complete?: boolean;
  retention?: PruneRetention;
  /** The WALK's own head ids, which `refreshWalk` is allowed to replace. */
  walkHeadIds?: readonly string[];
}

/** Open a walk, arm a pass on it, and return the epoch both share. */
function armed(options: ArmOptions = {}): number {
  const conversationId = options.conversationId ?? CONV;
  const epoch = openFor({ conversationId, ids: options.walkHeadIds });
  const ok = armPrunePass(
    conversationId,
    armInput({
      epoch,
      candidateIds: options.candidateIds ?? [THREAD_A],
      headRawIds: options.headRawIds ?? [],
      complete: options.complete ?? true,
      retention: options.retention ?? 'keep',
    }),
  );
  if (!ok) throw new Error('armed: armPrunePass refused to arm');
  return epoch;
}

/** A facts row, stating only the field the test is about. */
function facts(overrides: Partial<ThreadPruneFacts> & { id: string }): ThreadPruneFacts {
  return { createdAt: T0, authorId: UID_AUTHOR, syncStatus: 'synced', ...overrides };
}

/**
 * §7a's own order: the lazy blocked read, then the full conjunction with a live
 * gate.
 */
async function confirmable(
  rows: readonly ThreadPruneFacts[],
  options: { conversationId?: string; gate?: PruneGate } = {},
): Promise<string[]> {
  const conversationId = options.conversationId ?? CONV;
  const blocked = await ensurePassBlockedIds(conversationId);
  return resolveConfirmableIds(conversationId, rows, blocked, options.gate ?? 'orbit');
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  jest.clearAllMocks();
  mockState.userId = SELF;
  mockState.blockedUserIds = [];
  mockState.blockedUsersGeneration = 0;
  mockState.activeThreadId = null;
  mockState.threads = {};
  mockState.conversations = {};
  mockGetThreadIdsWithUnsyncedReplies.mockImplementation(() => []);
  mockFetchServerBlockedIds.mockImplementation(async () => new Set<string>());
  clearMountedThreads();
  clearPrunePasses();
  clearThreadListPaging();
});

// ---------------------------------------------------------------------------
// P1 — the orbit gate
// ---------------------------------------------------------------------------

describe('P1 orbit gate', () => {
  it("gate 'not-orbit' at arm arms no pass", () => {
    const epoch = openFor();

    expect(armPrunePass(CONV, armInput({ epoch, gate: 'not-orbit' }))).toBe(false);
    expect(peekPrunePass(CONV)).toBeNull();
    expect(selectPruneCandidates(CONV)).toEqual([]);
  });

  it("gate 'unknown' at arm arms no pass", () => {
    const epoch = openFor();

    expect(armPrunePass(CONV, armInput({ epoch, gate: 'unknown' }))).toBe(false);
    expect(peekPrunePass(CONV)).toBeNull();
    expect(selectPruneCandidates(CONV)).toEqual([]);
  });

  it("a live gate of 'not-orbit' at nomination time yields no candidates", async () => {
    armed({ candidateIds: [THREAD_A] });
    const rows = [facts({ id: THREAD_A })];

    expect(await confirmable(rows, { gate: 'not-orbit' })).toEqual([]);
    // The gate alone does not void: a conversation reload is recoverable.
    expect(peekPrunePass(CONV)).not.toBeNull();
    expect(await confirmable(rows)).toEqual([THREAD_A]);
  });

  it("a live gate of 'unknown' at nomination time yields no candidates", async () => {
    armed({ candidateIds: [THREAD_A] });
    const rows = [facts({ id: THREAD_A })];

    expect(await confirmable(rows, { gate: 'unknown' })).toEqual([]);
    expect(peekPrunePass(CONV)).not.toBeNull();
    expect(await confirmable(rows)).toEqual([THREAD_A]);
  });
});

// ---------------------------------------------------------------------------
// P2 — cached before the pass started
// ---------------------------------------------------------------------------

describe('P2 cached before the pass started', () => {
  it('a thread cached after the arm is never a candidate', async () => {
    armed({ candidateIds: [THREAD_A] });

    // THREAD_B arrived after the snapshot: the pass has no evidence about it.
    expect(await confirmable([facts({ id: THREAD_A }), facts({ id: THREAD_B })])).toEqual([
      THREAD_A,
    ]);
    expect(selectPruneCandidates(CONV)).toEqual([THREAD_A]);
  });

  it('a thread in the arm snapshot is a candidate', async () => {
    armed({ candidateIds: [THREAD_A, THREAD_B] });

    expect(await confirmable([facts({ id: THREAD_B })])).toEqual([THREAD_B]);
    expect(selectPruneCandidates(CONV)).toEqual([THREAD_A, THREAD_B]);
  });
});

// ---------------------------------------------------------------------------
// P3 — a synced row
// ---------------------------------------------------------------------------

describe('P3 synced thread', () => {
  it("a DB sync_status other than 'synced' shields the thread", async () => {
    armed({ candidateIds: [THREAD_A, THREAD_B, THREAD_C] });

    const resolved = await confirmable([
      facts({ id: THREAD_A, syncStatus: 'pending' }),
      facts({ id: THREAD_B, syncStatus: undefined }),
      facts({ id: THREAD_C }),
    ]);

    expect(resolved).toEqual([THREAD_C]);
  });

  it('a live store entity that is pending shields a synced DB row', async () => {
    mockState.threads = {
      [THREAD_A]: { syncStatus: 'pending' },
      [THREAD_B]: { syncStatus: 'synced' },
    };
    armed({ candidateIds: [THREAD_A, THREAD_B] });

    // Both rows are 'synced' in the DB; only the live entity separates them.
    const resolved = await confirmable([facts({ id: THREAD_A }), facts({ id: THREAD_B })]);

    expect(resolved).toEqual([THREAD_B]);
  });

  it('an absent store entity falls back to the DB value alone', async () => {
    armed({ candidateIds: [THREAD_A, THREAD_B] });

    const resolved = await confirmable([
      facts({ id: THREAD_A }),
      facts({ id: THREAD_B, syncStatus: 'pending' }),
    ]);

    expect(resolved).toEqual([THREAD_A]);
  });
});

// ---------------------------------------------------------------------------
// P4 — a timestamp worth reasoning about
// ---------------------------------------------------------------------------

describe('P4 valid timestamp', () => {
  it('a zero createdAt shields the thread', async () => {
    armed({ candidateIds: [THREAD_A, THREAD_B] });

    const resolved = await confirmable([
      facts({ id: THREAD_A, createdAt: 0 }),
      facts({ id: THREAD_B }),
    ]);

    expect(resolved).toEqual([THREAD_B]);
  });

  it('a non-finite createdAt shields the thread', async () => {
    armed({ candidateIds: [THREAD_A, THREAD_B, THREAD_C] });

    const resolved = await confirmable([
      facts({ id: THREAD_A, createdAt: Number.NaN }),
      facts({ id: THREAD_B, createdAt: Number.POSITIVE_INFINITY }),
      facts({ id: THREAD_C }),
    ]);

    expect(resolved).toEqual([THREAD_C]);
  });
});

// ---------------------------------------------------------------------------
// P5 — absent from every raw id the pass saw
// ---------------------------------------------------------------------------

describe('P5 absent from every raw id the pass saw', () => {
  it('a thread served on the head page is never a candidate', async () => {
    armed({ candidateIds: [THREAD_A, THREAD_B], headRawIds: [THREAD_A] });

    expect(selectPruneCandidates(CONV)).toEqual([THREAD_B]);
    expect(await confirmable([facts({ id: THREAD_A }), facts({ id: THREAD_B })])).toEqual([
      THREAD_B,
    ]);
  });

  it('a thread served on an applied walk page is never a candidate', async () => {
    armed({ candidateIds: [THREAD_A, THREAD_B] });

    const claim = beginWalkPage(CONV);
    if (!claim.ok) throw new Error(`expected a page claim, got ${claim.status}`);
    applyWalkPage(CONV, claim.epoch, {
      ids: [THREAD_A],
      hasMore: true,
      nextCursor: 'cursor-1',
      totalCount: 100,
    });
    notePassPage(CONV, { rawIds: [THREAD_A] });

    expect(selectPruneCandidates(CONV)).toEqual([THREAD_B]);
    expect(await confirmable([facts({ id: THREAD_A }), facts({ id: THREAD_B })])).toEqual([
      THREAD_B,
    ]);
  });

  it('an undecryptable row shields its own thread', async () => {
    // The raw id was served, but it never decrypted: no store entity, and no
    // facts row of its own. Only the RAW id in `seen` can shield it.
    armed({
      candidateIds: [RAW_UNDECRYPTABLE, THREAD_B],
      headRawIds: [RAW_UNDECRYPTABLE],
      walkHeadIds: [RAW_UNDECRYPTABLE],
    });

    expect(mockState.threads[RAW_UNDECRYPTABLE]).toBeUndefined();
    expect(peekPrunePass(CONV)?.seen.has(RAW_UNDECRYPTABLE)).toBe(true);
    expect(selectPruneCandidates(CONV)).toEqual([THREAD_B]);
    expect(await confirmable([facts({ id: THREAD_B })])).toEqual([THREAD_B]);
  });

  it('the pass keeps its own raw-id union: a refresh that overwrites the head does not un-see a served id', async () => {
    armed({
      candidateIds: [THREAD_A, THREAD_B],
      headRawIds: [THREAD_A],
      walkHeadIds: [THREAD_A],
    });

    refreshWalk(CONV, { ids: [THREAD_C], totalCount: 100 });

    expect(peekWalk(CONV)?.headIds).not.toContain(THREAD_A);
    expect(selectPruneCandidates(CONV)).toEqual([THREAD_B]);
    expect(await confirmable([facts({ id: THREAD_A }), facts({ id: THREAD_B })])).toEqual([
      THREAD_B,
    ]);
  });
});

// ---------------------------------------------------------------------------
// P6 — the blocked-author veto
// ---------------------------------------------------------------------------

describe('P6 blocked-author veto', () => {
  it('P6a a blocked generation bump after the arm voids the pass', async () => {
    armed({ candidateIds: [THREAD_A] });
    const blocked = await ensurePassBlockedIds(CONV);

    mockState.blockedUsersGeneration += 1;

    expect(selectPruneCandidates(CONV)).toEqual([]);
    expect(peekPrunePass(CONV)).toBeNull();
    expect(resolveConfirmableIds(CONV, [facts({ id: THREAD_A })], blocked, 'orbit')).toEqual([]);
  });

  it('P6a a userId change after the arm voids the pass', async () => {
    armed({ candidateIds: [THREAD_A] });
    const blocked = await ensurePassBlockedIds(CONV);

    mockState.userId = 'user-other';

    expect(selectPruneCandidates(CONV)).toEqual([]);
    expect(peekPrunePass(CONV)).toBeNull();
    expect(resolveConfirmableIds(CONV, [facts({ id: THREAD_A })], blocked, 'orbit')).toEqual([]);
  });

  it("P6b a server-blocked author's thread is never a candidate", async () => {
    mockFetchServerBlockedIds.mockImplementation(async () => new Set([UID_BLOCKED_SERVER]));
    armed({ candidateIds: [THREAD_A, THREAD_B] });

    const resolved = await confirmable([
      facts({ id: THREAD_A, authorId: UID_BLOCKED_SERVER }),
      facts({ id: THREAD_B, authorId: UID_AUTHOR }),
    ]);

    expect(resolved).toEqual([THREAD_B]);
  });

  it("P6b a locally blocked author's thread is never a candidate", async () => {
    mockState.blockedUserIds = [UID_BLOCKED_LOCAL];
    armed({ candidateIds: [THREAD_A, THREAD_B] });

    const resolved = await confirmable([
      facts({ id: THREAD_A, authorId: UID_BLOCKED_LOCAL }),
      facts({ id: THREAD_B, authorId: UID_AUTHOR }),
    ]);

    expect(resolved).toEqual([THREAD_B]);
  });

  it('P6b a server-blocked author supplied only by the caller is never a candidate', async () => {
    armed({ candidateIds: [THREAD_A, THREAD_B] });
    // The pass's own read came back empty; the caller holds a fresher list.
    expect(await ensurePassBlockedIds(CONV)).toEqual(new Set<string>());

    const resolved = resolveConfirmableIds(
      CONV,
      [
        facts({ id: THREAD_A, authorId: UID_BLOCKED_SERVER }),
        facts({ id: THREAD_B, authorId: UID_AUTHOR }),
      ],
      new Set([UID_BLOCKED_SERVER]),
      'orbit',
    );

    expect(resolved).toEqual([THREAD_B]);
  });

  it("P6b a server-blocked author from the pass's own cached read is never a candidate", async () => {
    mockFetchServerBlockedIds.mockImplementation(async () => new Set([UID_BLOCKED_SERVER]));
    armed({ candidateIds: [THREAD_A, THREAD_B] });
    expect(await ensurePassBlockedIds(CONV)).toEqual(new Set([UID_BLOCKED_SERVER]));

    // A caller that passed an emptier set than the pass cached still cannot
    // widen the veto's reach.
    const resolved = resolveConfirmableIds(
      CONV,
      [
        facts({ id: THREAD_A, authorId: UID_BLOCKED_SERVER }),
        facts({ id: THREAD_B, authorId: UID_AUTHOR }),
      ],
      new Set<string>(),
      'orbit',
    );

    expect(resolved).toEqual([THREAD_B]);
  });

  it('P6b a failed blocked read yields no candidates', async () => {
    mockFetchServerBlockedIds.mockImplementation(async () => {
      throw new Error('offline');
    });
    armed({ candidateIds: [THREAD_A] });

    const blocked = await ensurePassBlockedIds(CONV);

    expect(blocked).toBeNull();
    expect(resolveConfirmableIds(CONV, [facts({ id: THREAD_A })], blocked, 'orbit')).toEqual([]);
  });

  it('P6b a caller-supplied set with no successful pass read yields no candidates', async () => {
    armed({ candidateIds: [THREAD_A] });
    const rows = [facts({ id: THREAD_A })];

    // A caller that invented a set instead of awaiting the read.
    expect(resolveConfirmableIds(CONV, rows, new Set<string>(), 'orbit')).toEqual([]);

    // The same set, once the pass has its own successful read.
    await ensurePassBlockedIds(CONV);
    expect(resolveConfirmableIds(CONV, rows, new Set<string>(), 'orbit')).toEqual([THREAD_A]);
  });
});

// ---------------------------------------------------------------------------
// P7 — not open
// ---------------------------------------------------------------------------

describe('P7 not open', () => {
  it('a mounted thread detail shields its thread', async () => {
    retainMountedThread(THREAD_A);
    armed({ candidateIds: [THREAD_A, THREAD_B] });

    expect(selectPruneCandidates(CONV)).toEqual([THREAD_B]);
    expect(await confirmable([facts({ id: THREAD_A }), facts({ id: THREAD_B })])).toEqual([
      THREAD_B,
    ]);
  });

  it('activeThreadId shields its thread', async () => {
    mockState.activeThreadId = THREAD_A;
    armed({ candidateIds: [THREAD_A, THREAD_B] });

    expect(selectPruneCandidates(CONV)).toEqual([THREAD_B]);
    expect(await confirmable([facts({ id: THREAD_A }), facts({ id: THREAD_B })])).toEqual([
      THREAD_B,
    ]);
  });

  it('releasing the mount un-shields it', async () => {
    retainMountedThread(THREAD_A);
    armed({ candidateIds: [THREAD_A, THREAD_B] });
    expect(selectPruneCandidates(CONV)).toEqual([THREAD_B]);

    releaseMountedThread(THREAD_A);

    expect(selectPruneCandidates(CONV)).toEqual([THREAD_A, THREAD_B]);
    expect(await confirmable([facts({ id: THREAD_A }), facts({ id: THREAD_B })])).toEqual([
      THREAD_A,
      THREAD_B,
    ]);
  });
});

// ---------------------------------------------------------------------------
// P8 — the range proof
// ---------------------------------------------------------------------------

describe('P8 range proof', () => {
  it('P8a a complete pass proves the range with no bounds', async () => {
    armed({ candidateIds: [THREAD_A], complete: true });

    const view = peekPrunePass(CONV);
    expect(view?.complete).toBe(true);
    expect(view?.lowestServedCreatedAt).toBeNull();
    expect(view?.highestServedCreatedAt).toBeNull();
    expect(await confirmable([facts({ id: THREAD_A })])).toEqual([THREAD_A]);
  });

  it('P8a a merge-head note never completes the pass', async () => {
    armed({ candidateIds: [THREAD_A], complete: false });
    const rows = [facts({ id: THREAD_A })];

    // A refresh head: its `hasMore` describes activity_desc, so the field is
    // absent and must not read as "the list ended".
    notePassPage(CONV, { rawIds: ['head-raw-1'] });

    expect(peekPrunePass(CONV)?.complete).toBe(false);
    expect(await confirmable(rows)).toEqual([]);

    // An EXPLICIT true — a walk page that reached the end — does complete it.
    notePassPage(CONV, { rawIds: [], complete: true });

    expect(peekPrunePass(CONV)?.complete).toBe(true);
    expect(await confirmable(rows)).toEqual([THREAD_A]);
  });

  it('P8b a candidate above the page minimum plus the margin is nominated', async () => {
    armed({ candidateIds: [THREAD_A], complete: false });
    notePassPage(CONV, { rawIds: [], lowestCreatedAt: PAGE_LOW, highestCreatedAt: PAGE_HIGH });

    const resolved = await confirmable([
      facts({ id: THREAD_A, createdAt: PAGE_LOW + PRUNE_RANGE_MARGIN_MS + 1000 }),
    ]);

    expect(resolved).toEqual([THREAD_A]);
  });

  it('P8b the comparison is strict at the boundary', async () => {
    armed({ candidateIds: [THREAD_A], complete: false });
    notePassPage(CONV, { rawIds: [], lowestCreatedAt: PAGE_LOW, highestCreatedAt: PAGE_HIGH });

    // (KEY, t.id) keysets: an equal key with a lower id was never covered.
    const resolved = await confirmable([
      facts({ id: THREAD_A, createdAt: PAGE_LOW + PRUNE_RANGE_MARGIN_MS }),
    ]);

    expect(resolved).toEqual([]);
  });

  it('P8b the margin is 12h plus 1s, not a bare 12h', async () => {
    armed({ candidateIds: [THREAD_A], complete: false });
    notePassPage(CONV, { rawIds: [], lowestCreatedAt: PAGE_LOW, highestCreatedAt: PAGE_HIGH });

    // Inside the extra second that absorbs µs-to-ms truncation.
    const resolved = await confirmable([
      facts({ id: THREAD_A, createdAt: PAGE_LOW + TWELVE_HOURS_MS + 500 }),
    ]);

    expect(resolved).toEqual([]);
  });

  it('P8b the lower bound keeps the deepest page minimum', async () => {
    armed({ candidateIds: [THREAD_A], complete: false });
    notePassPage(CONV, { rawIds: [], lowestCreatedAt: PAGE_LOW, highestCreatedAt: PAGE_HIGH });
    // A page reporting a HIGHER minimum must not lift a bound that may only descend.
    notePassPage(CONV, { rawIds: [], lowestCreatedAt: PAGE_LOW + 30 * DAY_MS });

    expect(peekPrunePass(CONV)?.lowestServedCreatedAt).toBe(PAGE_LOW);
    const resolved = await confirmable([
      facts({ id: THREAD_A, createdAt: PAGE_LOW + PRUNE_RANGE_MARGIN_MS + 1000 }),
    ]);

    expect(resolved).toEqual([THREAD_A]);
  });

  it('P8b the upper bound keeps the highest page maximum', async () => {
    armed({ candidateIds: [THREAD_A], complete: false });
    notePassPage(CONV, { rawIds: [], lowestCreatedAt: PAGE_LOW, highestCreatedAt: PAGE_HIGH });
    // A page reporting a LOWER maximum must not lower the fence.
    notePassPage(CONV, { rawIds: [], highestCreatedAt: PAGE_LOW });

    expect(peekPrunePass(CONV)?.highestServedCreatedAt).toBe(PAGE_HIGH);
    expect(await confirmable([facts({ id: THREAD_A, createdAt: PAGE_HIGH })])).toEqual([THREAD_A]);
  });

  it('P8b with no served bounds nothing is nominated', async () => {
    armed({ candidateIds: [THREAD_A], complete: false });
    notePassPage(CONV, { rawIds: ['head-raw-1'] });

    expect(peekPrunePass(CONV)?.lowestServedCreatedAt).toBeNull();
    expect(await confirmable([facts({ id: THREAD_A })])).toEqual([]);
  });

  it('the 8b upper fence rejects a createdAt above every served row', async () => {
    armed({ candidateIds: [THREAD_A, THREAD_B], complete: false });
    notePassPage(CONV, { rawIds: [], lowestCreatedAt: PAGE_LOW, highestCreatedAt: PAGE_HIGH });

    // A device-clock future row: it clears the lower bound vacuously.
    const resolved = await confirmable([
      facts({ id: THREAD_A, createdAt: PAGE_HIGH + PRUNE_RANGE_MARGIN_MS + 1000 }),
      facts({ id: THREAD_B, createdAt: PAGE_HIGH }),
    ]);

    expect(resolved).toEqual([THREAD_B]);
  });
});

// ---------------------------------------------------------------------------
// P9 — no non-synced replies
// ---------------------------------------------------------------------------

describe('P9 no non-synced replies', () => {
  it('a thread with an unsynced reply is never a candidate', async () => {
    mockGetThreadIdsWithUnsyncedReplies.mockImplementation(() => [THREAD_A]);
    armed({ candidateIds: [THREAD_A, THREAD_B] });

    const resolved = await confirmable([facts({ id: THREAD_A }), facts({ id: THREAD_B })]);

    expect(resolved).toEqual([THREAD_B]);
  });

  it('the reply query is asked only about the survivors', async () => {
    armed({ candidateIds: [THREAD_A, THREAD_B, THREAD_C], headRawIds: [THREAD_A] });

    const resolved = await confirmable([
      facts({ id: THREAD_A }), // P5: served
      facts({ id: THREAD_B, syncStatus: 'pending' }), // P3
      facts({ id: THREAD_C }),
    ]);

    expect(resolved).toEqual([THREAD_C]);
    expect(mockGetThreadIdsWithUnsyncedReplies).toHaveBeenCalledTimes(1);
    expect(mockGetThreadIdsWithUnsyncedReplies).toHaveBeenCalledWith([THREAD_C]);
  });

  it('the reply query is not issued when nothing survives the earlier clauses', async () => {
    armed({ candidateIds: [THREAD_A], headRawIds: [THREAD_A] });

    expect(await confirmable([facts({ id: THREAD_A })])).toEqual([]);
    expect(mockGetThreadIdsWithUnsyncedReplies).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// P10 — retention
// ---------------------------------------------------------------------------

describe('P10 retention', () => {
  it('contentRetentionDays === null means teardown', () => {
    mockState.conversations = { [CONV]: { contentRetentionDays: null } };

    expect(resolvePruneRetention(CONV)).toBe('teardown');
  });

  it('a number means keep', () => {
    mockState.conversations = {
      [CONV]: { contentRetentionDays: 30 },
      [OTHER_CONV]: { contentRetentionDays: 0 },
    };

    expect(resolvePruneRetention(CONV)).toBe('keep');
    // Even a zero-day sweep is the server's own sweep.
    expect(resolvePruneRetention(OTHER_CONV)).toBe('keep');
  });

  it('undefined means keep', () => {
    mockState.conversations = { [CONV]: {} };

    expect(resolvePruneRetention(CONV)).toBe('keep');
  });

  it('an absent conversation means keep', () => {
    mockState.conversations = {};

    expect(resolvePruneRetention(CONV)).toBe('keep');
  });

  it('the retention is a function, re-readable after the arm', () => {
    mockState.conversations = { [CONV]: { contentRetentionDays: null } };
    armed({ retention: resolvePruneRetention(CONV) });
    expect(peekPrunePass(CONV)?.retention).toBe('teardown');

    // A group list landed mid-pass and gave the orbit a server sweep.
    mockState.conversations = { [CONV]: { contentRetentionDays: 30 } };

    expect(resolvePruneRetention(CONV)).toBe('keep');
    expect(peekPrunePass(CONV)?.retention).toBe('teardown');
  });
});

// ---------------------------------------------------------------------------
// The arm contract
// ---------------------------------------------------------------------------

describe('the arm contract', () => {
  it('arming over a walk with a cursor throws in __DEV__ and yields no pass', () => {
    const epoch = openWithCursor();

    expect(() => armPrunePass(CONV, armInput({ epoch }))).toThrow(
      /prefix from the top of the list/,
    );
    expect(peekPrunePass(CONV)).toBeNull();
  });

  it('arming over a walk with a cursor arms nothing in a release build', () => {
    const epoch = openWithCursor();
    const globalWithDev = global as unknown as { __DEV__: boolean };
    const previousDev = globalWithDev.__DEV__;
    globalWithDev.__DEV__ = false;
    try {
      expect(armPrunePass(CONV, armInput({ epoch }))).toBe(false);
    } finally {
      globalWithDev.__DEV__ = previousDev;
    }

    expect(peekPrunePass(CONV)).toBeNull();
  });

  it('arming with a stale epoch arms no pass', () => {
    const stale = openFor();
    reopenWalk(CONV);

    expect(armPrunePass(CONV, armInput({ epoch: stale }))).toBe(false);
    expect(peekPrunePass(CONV)).toBeNull();

    const fresh = peekWalk(CONV)?.epoch ?? -1;
    expect(fresh).not.toBe(stale);
    expect(armPrunePass(CONV, armInput({ epoch: fresh }))).toBe(true);
  });

  it('arming with no signed-in user arms no pass', () => {
    const epoch = openFor();

    expect(armPrunePass(CONV, armInput({ epoch, userId: null }))).toBe(false);
    expect(armPrunePass(CONV, armInput({ epoch, userId: '' }))).toBe(false);
    expect(peekPrunePass(CONV)).toBeNull();
  });

  it('arming replaces any previous pass', () => {
    const epoch = armed({ candidateIds: [THREAD_A] });
    expect(recordPassConfirm(CONV)).toBe(1);

    expect(armPrunePass(CONV, armInput({ epoch, candidateIds: [THREAD_B] }))).toBe(true);

    const view = peekPrunePass(CONV);
    expect([...(view?.candidateIds ?? [])]).toEqual([THREAD_B]);
    expect(view?.confirmsSpent).toBe(0);
    expect(selectPruneCandidates(CONV)).toEqual([THREAD_B]);
  });

  it('a refused arm still drops the previous pass', () => {
    const epoch = armed({ candidateIds: [THREAD_A] });

    expect(armPrunePass(CONV, armInput({ epoch, gate: 'not-orbit' }))).toBe(false);
    expect(peekPrunePass(CONV)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The blocked read
// ---------------------------------------------------------------------------

describe('the blocked read', () => {
  it('the blocked read is lazy', () => {
    armed({ candidateIds: [THREAD_A] });
    notePassPage(CONV, { rawIds: ['head-raw-1'], complete: true });
    selectPruneCandidates(CONV);
    resolveConfirmableIds(CONV, [facts({ id: THREAD_A })], new Set<string>(), 'orbit');

    expect(mockFetchServerBlockedIds).not.toHaveBeenCalled();
  });

  it('the blocked read is cached for the pass', async () => {
    armed({ candidateIds: [THREAD_A] });

    const first = await ensurePassBlockedIds(CONV);
    const second = await ensurePassBlockedIds(CONV);

    expect(mockFetchServerBlockedIds).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(peekPrunePass(CONV)?.blockedReadAttempts).toBe(1);
  });

  it('the blocked read is capped at 2 attempts', async () => {
    mockFetchServerBlockedIds.mockImplementation(async () => {
      throw new Error('offline');
    });
    armed({ candidateIds: [THREAD_A] });

    expect(await ensurePassBlockedIds(CONV)).toBeNull();
    expect(await ensurePassBlockedIds(CONV)).toBeNull();
    expect(await ensurePassBlockedIds(CONV)).toBeNull();

    expect(PRUNE_BLOCKED_READ_ATTEMPTS).toBe(2);
    expect(mockFetchServerBlockedIds).toHaveBeenCalledTimes(PRUNE_BLOCKED_READ_ATTEMPTS);
    expect(peekPrunePass(CONV)?.blockedReadAttempts).toBe(PRUNE_BLOCKED_READ_ATTEMPTS);
  });

  it("a failed blocked read vetoes the pass's candidates", async () => {
    mockFetchServerBlockedIds.mockImplementation(async () => {
      throw new Error('offline');
    });
    armed({ candidateIds: [THREAD_A] });
    const rows = [facts({ id: THREAD_A })];

    expect(await confirmable(rows)).toEqual([]);
    // Not even a fabricated set gets past the veto: the pass has no read.
    expect(resolveConfirmableIds(CONV, rows, new Set<string>(), 'orbit')).toEqual([]);
    expect(peekPrunePass(CONV)?.blockedServerIds).toBeNull();
  });

  it('a generation bump across the blocked read voids the pass', async () => {
    armed({ candidateIds: [THREAD_A] });
    mockFetchServerBlockedIds.mockImplementation(async () => {
      // A block landed while this very read was in flight.
      mockState.blockedUsersGeneration += 1;
      return new Set<string>();
    });

    expect(await ensurePassBlockedIds(CONV)).toBeNull();
    expect(peekPrunePass(CONV)).toBeNull();
  });

  it('a userId change across the blocked read voids the pass', async () => {
    armed({ candidateIds: [THREAD_A] });
    mockFetchServerBlockedIds.mockImplementation(async () => {
      mockState.userId = 'user-other';
      return new Set<string>();
    });

    expect(await ensurePassBlockedIds(CONV)).toBeNull();
    expect(peekPrunePass(CONV)).toBeNull();
  });

  it('a reopened walk across the blocked read voids the pass', async () => {
    armed({ candidateIds: [THREAD_A] });
    mockFetchServerBlockedIds.mockImplementation(async () => {
      reopenWalk(CONV);
      return new Set<string>();
    });

    expect(await ensurePassBlockedIds(CONV)).toBeNull();
    expect(peekPrunePass(CONV)).toBeNull();
  });

  it('a pass voided across the blocked read stays dead', async () => {
    armed({ candidateIds: [THREAD_A] });
    mockFetchServerBlockedIds.mockImplementation(async () => {
      voidPrunePass(CONV);
      return new Set([UID_BLOCKED_SERVER]);
    });

    expect(await ensurePassBlockedIds(CONV)).toBeNull();
    expect(peekPrunePass(CONV)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Pass lifecycle
// ---------------------------------------------------------------------------

describe('pass lifecycle', () => {
  it('void on a #906 discard drops the pass', () => {
    armed({ candidateIds: [THREAD_A] });
    const claim = beginWalkPage(CONV);
    if (!claim.ok) throw new Error(`expected a page claim, got ${claim.status}`);

    discardWalkPage(CONV);
    voidPrunePass(CONV);

    // The WALK survives a discard (the same page is re-requested); the pass does not.
    expect(peekWalk(CONV)?.status).toBe('idle');
    expect(peekPrunePass(CONV)).toBeNull();
    expect(selectPruneCandidates(CONV)).toEqual([]);
  });

  it('void on an INVALID_CURSOR stop drops the pass', () => {
    armed({ candidateIds: [THREAD_A] });

    expect(noteInvalidCursor(CONV)).toBe('reopen');
    expect(noteInvalidCursor(CONV)).toBe('stop');
    voidPrunePass(CONV);

    expect(peekPrunePass(CONV)).toBeNull();
    expect(selectPruneCandidates(CONV)).toEqual([]);
  });

  it('void on leaving the list drops the pass', () => {
    armed({ candidateIds: [THREAD_A] });

    leaveWalk(CONV);

    // The walk is gone, so the pass self-invalidates on the next read...
    expect(selectPruneCandidates(CONV)).toEqual([]);
    expect(peekPrunePass(CONV)).toBeNull();
    // ...and the caller's own void is idempotent.
    voidPrunePass(CONV);
    expect(peekPrunePass(CONV)).toBeNull();
  });

  it("a reopened walk's new epoch kills the old pass without an explicit void", () => {
    armed({ candidateIds: [THREAD_A] });

    reopenWalk(CONV);

    expect(selectPruneCandidates(CONV)).toEqual([]);
    expect(peekPrunePass(CONV)).toBeNull();
  });

  it('a note from a superseded walk voids the pass', () => {
    armed({ candidateIds: [THREAD_A] });

    reopenWalk(CONV);
    notePassPage(CONV, { rawIds: ['late-raw-1'], complete: true });

    expect(peekPrunePass(CONV)).toBeNull();
  });

  it('429 and error keep the pass', async () => {
    armed({ candidateIds: [THREAD_A] });

    failWalkPage(CONV, 'rate-limited');
    expect(peekWalk(CONV)?.status).toBe('rate-limited');
    expect(selectPruneCandidates(CONV)).toEqual([THREAD_A]);

    failWalkPage(CONV, 'error');
    expect(selectPruneCandidates(CONV)).toEqual([THREAD_A]);
    expect(await confirmable([facts({ id: THREAD_A })])).toEqual([THREAD_A]);
  });

  it('clearPrunePasses drops every pass', () => {
    armed({ candidateIds: [THREAD_A] });
    armed({ conversationId: OTHER_CONV, candidateIds: [THREAD_B] });
    expect(peekPrunePass(CONV)).not.toBeNull();
    expect(peekPrunePass(OTHER_CONV)).not.toBeNull();

    clearPrunePasses();

    expect(peekPrunePass(CONV)).toBeNull();
    expect(peekPrunePass(OTHER_CONV)).toBeNull();
    expect(selectPruneCandidates(CONV)).toEqual([]);
    expect(selectPruneCandidates(OTHER_CONV)).toEqual([]);
  });

  it('revalidatePass voids on a moved epoch, userId or generation and refuses a non-orbit gate', () => {
    expect(revalidatePass('conv-none', 'orbit')).toBe(false);

    // A non-orbit gate refuses the work but leaves the premises standing.
    armed({ candidateIds: [THREAD_A] });
    expect(revalidatePass(CONV, 'orbit')).toBe(true);
    expect(revalidatePass(CONV, 'not-orbit')).toBe(false);
    expect(revalidatePass(CONV, 'unknown')).toBe(false);
    expect(peekPrunePass(CONV)).not.toBeNull();
    expect(revalidatePass(CONV, 'orbit')).toBe(true);

    // A moved userId.
    mockState.userId = 'user-other';
    expect(revalidatePass(CONV, 'orbit')).toBe(false);
    expect(peekPrunePass(CONV)).toBeNull();

    // A moved blocked generation.
    mockState.userId = SELF;
    armed({ candidateIds: [THREAD_A] });
    mockState.blockedUsersGeneration += 1;
    expect(revalidatePass(CONV, 'orbit')).toBe(false);
    expect(peekPrunePass(CONV)).toBeNull();

    // A moved epoch.
    mockState.blockedUsersGeneration = 0;
    armed({ candidateIds: [THREAD_A] });
    reopenWalk(CONV);
    expect(revalidatePass(CONV, 'orbit')).toBe(false);
    expect(peekPrunePass(CONV)).toBeNull();
  });

  it('recordPassConfirm counts per pass', () => {
    armed({ candidateIds: [THREAD_A] });
    armed({ conversationId: OTHER_CONV, candidateIds: [THREAD_B] });

    expect(recordPassConfirm(CONV)).toBe(1);
    expect(recordPassConfirm(CONV)).toBe(2);
    expect(recordPassConfirm(OTHER_CONV)).toBe(1);

    expect(peekPrunePass(CONV)?.confirmsSpent).toBe(2);
    expect(peekPrunePass(OTHER_CONV)?.confirmsSpent).toBe(1);
    expect(recordPassConfirm('conv-none')).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Idempotence
// ---------------------------------------------------------------------------

describe('idempotence', () => {
  it('resolveConfirmableIds twice yields the same ids', async () => {
    armed({ candidateIds: [THREAD_A, THREAD_B] });
    const rows = [facts({ id: THREAD_A }), facts({ id: THREAD_B })];

    const first = await confirmable(rows);
    const second = await confirmable(rows);

    expect(first).toEqual([THREAD_A, THREAD_B]);
    expect(second).toEqual(first);
  });

  it('forgetPassCandidates makes a resolved id un-nominatable', async () => {
    armed({ candidateIds: [THREAD_A, THREAD_B] });
    const rows = [facts({ id: THREAD_A }), facts({ id: THREAD_B })];
    expect(await confirmable(rows)).toEqual([THREAD_A, THREAD_B]);

    forgetPassCandidates(CONV, [THREAD_A]);

    expect(await confirmable(rows)).toEqual([THREAD_B]);
    expect(selectPruneCandidates(CONV)).toEqual([THREAD_B]);
  });

  it('a duplicate facts row is nominated once', async () => {
    armed({ candidateIds: [THREAD_A] });

    const resolved = await confirmable([facts({ id: THREAD_A }), facts({ id: THREAD_A })]);

    expect(resolved).toEqual([THREAD_A]);
  });
});
