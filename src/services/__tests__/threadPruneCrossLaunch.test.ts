/**
 * The dry-run pass ACROSS LAUNCHES (#1042).
 *
 * Bootstrap's reversal used to be `clearQuarantine()`, and a release build
 * always resolves to `dry-run`, so every cold launch deleted the bookkeeping
 * the confirmation stage reads: the 6 h per-id cooldown and the coverage count.
 * Each launch then re-asked the same leading slice of candidates and coverage
 * never accumulated, which is exactly the evidence 1.7.8's dry-run exists to
 * collect.
 *
 * So this suite runs the REAL repository on a REAL `node:sqlite` database
 * (migration 012's own `SQL`, through `src/database/testUtils/quarantineDbHarness`)
 * underneath the REAL engine, and relaunches by resetting only what a process
 * restart resets: the repository's session Set and the engine's session state.
 * A fake table could not make the claim — "the rows survive the relaunch" is a
 * statement about rows on disk.
 *
 * The candidates all answer 403, so nothing is ever confirmed absent and the
 * candidate list stays whole from launch to launch; the positive control
 * answers a well-formed 200, so the stage is licensed to run in the first
 * place. What is under test is WHICH ids each launch asks about.
 */

import { AuthError } from '../api/errors';
import {
  clearQuarantine,
  getQuarantinedIdSet,
  resetQuarantineCacheForTesting,
  unhideAllQuarantined,
} from '../../database/repositories/threadQuarantineRepository';
import { closeDatabase } from '../../database/connection';
import { closeQuarantineDbs, openQuarantineDb } from '../../database/testUtils/quarantineDbHarness';

import type { QuarantineDb } from '../../database/testUtils/quarantineDbHarness';

jest.mock('@op-engineering/op-sqlite', () => ({ open: jest.fn() }));

const mockGetThread = jest.fn<Promise<unknown>, [string, unknown?]>();

jest.mock('../api/threads', () => ({
  getThread: (id: string, options?: unknown) => mockGetThread(id, options),
}));

const mockPurgeThreads = jest.fn();

jest.mock('../../stores/useAppStore', () => ({
  useAppStore: { getState: () => ({ purgeThreads: mockPurgeThreads }) },
}));

jest.mock('../../database/repositories/threadRepository', () => ({
  deleteThreadsWithReplies: () => ({ threads: 0, replies: 0 }),
}));

jest.mock('../../database/repositories/mediaRepository', () => ({
  getMediaIdsForThreads: () => [],
  getMediaIdsForThreadReplies: () => [],
}));

jest.mock('../media/mediaTeardown', () => ({ teardownMediaIds: async () => [] }));

import { PRUNE_CONFIRM_CAP, PRUNE_MODE } from '../../config/pruneMode';
import {
  resetPruneSessionForTesting,
  runConfirmAndPrune,
  type PruneRunContext,
} from '../threadPrune';

const CONVERSATION = 'orbit-1';
const CONTROL = 'served-by-this-page';

const NOW = 1_770_000_000_000;
const HOUR_MS = 60 * 60 * 1000;

/** More candidates than three dry-run passes can ask about. */
const CANDIDATES = Array.from({ length: 40 }, (_, i) => `t-${String(i).padStart(2, '0')}`);

function makeCtx(overrides: Partial<PruneRunContext> = {}): PruneRunContext {
  return {
    conversationId: CONVERSATION,
    positiveControlId: CONTROL,
    cachedIdCount: 500,
    complete: true,
    stillValid: () => true,
    isThreadOpen: () => false,
    resolveRetention: () => 'keep',
    stillConfirmable: async (ids) => ids,
    onCandidateLive: jest.fn(),
    ...overrides,
  };
}

/** The candidate ids this pass asked about, the control excluded. */
function askedIds(): string[] {
  return mockGetThread.mock.calls.map((call) => call[0]).filter((id) => id !== CONTROL);
}

/**
 * A process restart, with `step` standing in for bootstrap's reversal.
 *
 * Exactly the two pieces of state a relaunch drops: the repository's session
 * Set and the engine's session budgets / in-session 404 proofs. The DATABASE is
 * deliberately not reopened — that is the whole point of the test.
 */
function relaunch(step: () => void): void {
  resetQuarantineCacheForTesting();
  resetPruneSessionForTesting();
  step();
}

/** A hidden row as a previous `on` build would have left it. */
function seedHiddenRow(db: QuarantineDb, threadId: string, at: number): void {
  db.sqlite
    .prepare(
      `INSERT INTO thread_prune_quarantine
         (thread_id, conversation_id, first_404_at_ms, last_checked_at_ms, last_outcome, confirmations)
       VALUES (?, ?, ?, ?, '404', 1)`,
    )
    .run(threadId, CONVERSATION, at, at);
}

function rawCount(db: QuarantineDb, where = ''): number {
  return Number(
    db.sqlite.prepare(`SELECT COUNT(*) AS n FROM thread_prune_quarantine ${where}`).get()?.n ?? -1,
  );
}

describe('the dry-run pass across launches (#1042)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    jest.clearAllMocks();
    resetQuarantineCacheForTesting();
    resetPruneSessionForTesting();
    // The control is alive; every candidate answers 403, which is KEPT: nothing
    // is confirmed, so the candidate list is the same on every launch.
    mockGetThread.mockImplementation(async (id) => {
      if (id === CONTROL) return { threadId: id };
      throw new AuthError(403);
    });
  });

  afterEach(() => {
    closeDatabase();
    closeQuarantineDbs();
    jest.useRealTimers();
  });

  it('is running the mode a release build ships', () => {
    // Everything below describes `dry-run` behaviour; under `on` the same
    // sequence would hide and delete, and the suite would be measuring
    // something else entirely.
    expect(PRUNE_MODE).toBe('dry-run');
    expect(PRUNE_CONFIRM_CAP).toBe(15);
  });

  it('each launch samples NEW ids and coverage accumulates', async () => {
    const db = openQuarantineDb();

    // --- Launch 1 ---
    const first = await runConfirmAndPrune(CANDIDATES, makeCtx());
    const asked1 = askedIds();
    expect(asked1).toHaveLength(15);
    expect(first.coverageDistinctIds).toBe(15);

    // --- Launch 2, one hour later. The 15 ids above are inside the 6 h
    // cooldown, which now survives the relaunch. ---
    jest.setSystemTime(NOW + HOUR_MS);
    relaunch(unhideAllQuarantined);
    mockGetThread.mockClear();
    const second = await runConfirmAndPrune(CANDIDATES, makeCtx());
    const asked2 = askedIds();

    expect(asked2).toHaveLength(15);
    expect(asked2.filter((id) => asked1.includes(id))).toEqual([]);
    expect(second.coverageDistinctIds).toBe(30);
    expect(rawCount(db)).toBe(30);

    // --- Launch 3, seven hours in: the 10 ids never checked, then the oldest
    // stale ones (launch 1's, whose cooldown has expired). ---
    jest.setSystemTime(NOW + 7 * HOUR_MS);
    relaunch(unhideAllQuarantined);
    mockGetThread.mockClear();
    const third = await runConfirmAndPrune(CANDIDATES, makeCtx());
    const asked3 = askedIds();

    const neverChecked = CANDIDATES.filter((id) => !asked1.includes(id) && !asked2.includes(id));
    expect(neverChecked).toHaveLength(10);
    expect(asked3.slice(0, 10)).toEqual(neverChecked);
    expect(asked3.slice(10)).toEqual(asked1.slice(0, 5));
    expect(third.coverageDistinctIds).toBe(40);
    // Still one row per distinct id, and not one of them is hidden.
    expect(rawCount(db)).toBe(40);
    expect(rawCount(db, 'WHERE first_404_at_ms IS NOT NULL')).toBe(0);
  });

  it('the clearQuarantine reversal re-asks the same slice and restarts coverage', async () => {
    const db = openQuarantineDb();

    const first = await runConfirmAndPrune(CANDIDATES, makeCtx());
    const asked1 = askedIds();
    expect(first.coverageDistinctIds).toBe(15);

    // The bug #1042 fixes, kept as a contrast: the DELETE takes the cooldown
    // and the coverage count with it, so the next launch starts over.
    jest.setSystemTime(NOW + HOUR_MS);
    relaunch(clearQuarantine);
    mockGetThread.mockClear();
    const second = await runConfirmAndPrune(CANDIDATES, makeCtx());

    expect(askedIds()).toEqual(asked1);
    expect(second.coverageDistinctIds).toBe(15);
    expect(rawCount(db)).toBe(15);
  });

  it('a row hidden by an earlier build is un-hidden, not deleted', async () => {
    const db = openQuarantineDb();
    seedHiddenRow(db, CANDIDATES[0], NOW - 48 * HOUR_MS);
    expect(getQuarantinedIdSet().size).toBe(1);

    jest.setSystemTime(NOW + HOUR_MS);
    relaunch(unhideAllQuarantined);

    // Nothing is hidden...
    expect(getQuarantinedIdSet().size).toBe(0);
    // ...and the row itself is still there, with its bookkeeping, which is what
    // makes this an UPDATE and not a DELETE.
    expect(rawCount(db)).toBe(1);
    const row = db.sqlite
      .prepare('SELECT * FROM thread_prune_quarantine WHERE thread_id = ?')
      .get(CANDIDATES[0]) as unknown as {
      first_404_at_ms: number | null;
      last_checked_at_ms: number;
      confirmations: number;
    };
    expect(row.first_404_at_ms).toBeNull();
    expect(row.confirmations).toBe(0);
    expect(row.last_checked_at_ms).toBe(NOW - 48 * HOUR_MS);

    // And the surviving bookkeeping still counts: the row's check is 49 h old,
    // so the id is outside the cooldown and this launch may ask about it again
    // — behind the never-checked id, as a stale one.
    const report = await runConfirmAndPrune([CANDIDATES[0], CANDIDATES[1]], makeCtx());
    expect(askedIds()).toEqual([CANDIDATES[1], CANDIDATES[0]]);
    expect(report.coverageDistinctIds).toBe(2);
  });
});
