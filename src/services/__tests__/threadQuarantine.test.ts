/**
 * §7b/§7c — quarantine, and the gate in front of a hard delete (#923 PR B2).
 *
 * ENGINE-LEVEL ONLY: the DB semantics are pinned against real SQLite in
 * `src/database/__tests__/repositories/threadQuarantineRepository.test.ts`, and
 * the read-path exclusions, the restore seams and the screen's 404 exit belong
 * to their own owners. What this suite is for is the CONJUNCTION — that a first
 * 404 can only hide, and that destruction needs every one of: `PRUNE_MODE ===
 * 'on'`, a first 404 from an EARLIER app session, the age window, a SECOND 404
 * in this session, the caller's full P1-P10 re-check, and a retention value
 * re-resolved at that moment.
 *
 * Each case removes exactly one of those and asserts that nothing is destroyed,
 * because that is the shape of the mistake this feature exists to prevent:
 * Alex's standing requirement is that no doubt may ever resolve to a deletion.
 *
 * The mode has to be `'on'` here, which no shipped 1.7.8 build is: that is what
 * `withPruneMode` + a fresh `require` is doing in `onMode()`.
 */

import { createFakeQuarantineTable } from '../../testUtils/fakeQuarantineTable';
import { withPruneMode } from '../../testUtils/withPruneMode';

const mockQuarantine = createFakeQuarantineTable();

jest.mock('../../database/repositories/threadQuarantineRepository', () => ({
  recordThreadCheck: (a: never) => mockQuarantine.recordThreadCheck(a),
  quarantineThread: (a: never) => mockQuarantine.quarantineThread(a),
  getQuarantineFactsForIds: (a: never) => mockQuarantine.getQuarantineFactsForIds(a),
  getDueForHardDelete: (a: never) => mockQuarantine.getDueForHardDelete(a),
  unquarantineThreads: (a: never) => mockQuarantine.unquarantineThreads(a),
  deleteQuarantineRows: (a: never) => mockQuarantine.deleteQuarantineRows(a),
  getQuarantineCheckedCount: () => mockQuarantine.getQuarantineCheckedCount(),
}));

const mockGetThread = jest.fn<Promise<unknown>, [string, unknown?]>();

jest.mock('../api/threads', () => ({
  getThread: (id: string, options?: unknown) => mockGetThread(id, options),
}));

jest.mock('../../database/connection', () => ({ isDatabaseInitialized: () => true }));

const mockPurgeThreads = jest.fn();

jest.mock('../../stores/useAppStore', () => ({
  useAppStore: { getState: () => ({ purgeThreads: mockPurgeThreads }) },
}));

const mockDeleteThreadsWithReplies = jest.fn<{ threads: number; replies: number }, [string[]]>();

jest.mock('../../database/repositories/threadRepository', () => ({
  deleteThreadsWithReplies: (ids: string[]) => mockDeleteThreadsWithReplies(ids),
}));

const mockMediaForThreads = jest.fn<{ id: string }[], [string[]]>();
const mockMediaForReplies = jest.fn<{ id: string }[], [string[]]>();

jest.mock('../../database/repositories/mediaRepository', () => ({
  getMediaIdsForThreads: (ids: string[]) => mockMediaForThreads(ids),
  getMediaIdsForThreadReplies: (ids: string[]) => mockMediaForReplies(ids),
}));

const mockTeardownMediaIds = jest.fn<Promise<string[]>, [readonly string[]]>();

jest.mock('../media/mediaTeardown', () => ({
  teardownMediaIds: (ids: readonly string[]) => mockTeardownMediaIds(ids),
}));

type Engine = typeof import('../threadPrune');

const CONVERSATION = 'orbit-1';
const OTHER_CONVERSATION = 'orbit-2';
const CONTROL = 'served-by-this-page';

const NOW = 1_770_000_000_000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** A session that began an hour ago, so "an earlier session" is expressible. */
const SESSION_START = NOW - HOUR_MS;

/**
 * Run `body` against a freshly-loaded engine with `PRUNE_MODE = 'on'`.
 *
 * The mode is a module-load-time constant — that is the point of it — so the
 * only way into `'on'` is a reset registry and a fresh `require`. The session
 * bound is pinned at the same time: it is captured at module init, and a test
 * that could not pin it could not express "the 404 happened in an earlier
 * session" at all.
 */
async function onMode<T>(
  body: (engine: Engine) => Promise<T>,
  overrides: { rawQuarantineAgeMs?: string } = {},
): Promise<T> {
  return withPruneMode({ rawMode: 'on', ...overrides }, async () => {
    const engine = require('../threadPrune') as Engine;
    engine.resetPruneSessionForTesting();
    engine.setPruneSessionStartedAtForTesting(SESSION_START);
    return body(engine);
  });
}

function makeCtx(overrides: Partial<import('../threadPrune').PruneRunContext> = {}) {
  return {
    conversationId: CONVERSATION,
    positiveControlId: CONTROL,
    cachedIdCount: 100,
    complete: true,
    stillValid: () => true,
    isThreadOpen: () => false,
    resolveRetention: () => 'keep' as const,
    stillConfirmable: async (ids: string[]) => ids,
    onCandidateLive: jest.fn(),
    ...overrides,
  };
}

/**
 * The error classes AS THE CURRENTLY LOADED ENGINE SEES THEM.
 *
 * `onMode` resets the module registry, so a class captured by a top-level
 * `import` in this file belongs to a DIFFERENT module instance than the one the
 * fresh engine imported — and `e instanceof ApiError` would be false, sending
 * every 404 down the "unrecognised throw" branch. Requiring at throw time is
 * what keeps the classifier under test rather than the registry.
 */
function liveErrors(): typeof import('../api/errors') {
  return require('../api/errors') as typeof import('../api/errors');
}

/** Every id answers 404 except the control, which is alive. */
function armAbsent(live: readonly string[] = []): void {
  mockGetThread.mockImplementation(async (id) => {
    if (id === CONTROL || live.includes(id)) return { threadId: id };
    throw new (liveErrors().NotFoundError)();
  });
}

describe('§7b/§7c — quarantine and the hard-delete gate', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    jest.clearAllMocks();
    mockQuarantine.reset();
    mockDeleteThreadsWithReplies.mockImplementation((ids) => ({
      threads: ids.length,
      replies: ids.length * 3,
    }));
    mockMediaForThreads.mockReturnValue([]);
    mockMediaForReplies.mockReturnValue([]);
    mockTeardownMediaIds.mockImplementation(async (ids) => [...ids]);
    armAbsent();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('S2 — a first 404 can only hide', () => {
    it('hides the thread and keeps its rows, replies, FTS and media', async () => {
      const report = await onMode(async (engine) =>
        engine.runConfirmAndPrune(['t1'], makeCtx()),
      );

      // The proof reaches disk, keeping its first clock.
      expect(mockQuarantine.rows.get('t1')).toMatchObject({
        first404AtMs: NOW,
        confirmations: 1,
        conversationId: CONVERSATION,
      });
      // Hide = store only, and NARROW, so replies, the reply index, the read
      // watermark and every media row survive.
      expect(mockPurgeThreads).toHaveBeenCalledTimes(1);
      expect(mockPurgeThreads).toHaveBeenCalledWith(CONVERSATION, ['t1'], 'narrow');
      // Nothing on disk is touched.
      expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
      expect(mockMediaForThreads).not.toHaveBeenCalled();
      expect(mockTeardownMediaIds).not.toHaveBeenCalled();
      expect(report.hiddenIds).toEqual(['t1']);
      expect(report.deletedIds).toEqual([]);
    });

    it('applies the hide as ONE narrow purge per pass', async () => {
      await onMode(async (engine) => engine.runConfirmAndPrune(['t1', 't2', 't3'], makeCtx()));

      expect(mockPurgeThreads).toHaveBeenCalledTimes(1);
      expect(mockPurgeThreads).toHaveBeenCalledWith(CONVERSATION, ['t1', 't2', 't3'], 'narrow');
    });

    it('hides nothing when the quarantine write did not persist', async () => {
      const report = await onMode(async (engine) => {
        mockQuarantine.quarantineWritesSucceed.value = false;
        return engine.runConfirmAndPrune(['t1'], makeCtx());
      });

      // A row hidden on a proof that never reached disk would be un-hidden by
      // the next launch with no record of why it was ever hidden.
      expect(mockPurgeThreads).not.toHaveBeenCalled();
      expect(report.hiddenIds).toEqual([]);
    });

    it('hides nothing when the pass is aborted between the loop and the hide', async () => {
      let valid = true;

      const report = await onMode(async (engine) => {
        // The world moves the instant the last 404 is recorded. That is the
        // window the hide has to re-check for ITSELF: the loop's own
        // `stillValid()` already ran (before this write), and the loop then
        // ends — on a stop verdict, a cap, or simply running out of ids —
        // without the hide ever learning that the pass died.
        const base = mockQuarantine.recordThreadCheck.getMockImplementation();
        mockQuarantine.recordThreadCheck.mockImplementationOnce((args) => {
          base?.(args);
          valid = false;
        });
        return engine.runConfirmAndPrune(['t1'], makeCtx({ stillValid: () => valid }));
      });

      // The 404 was observed and recorded — and then nothing acted on it.
      expect(report.confirmed404).toBe(1);
      expect(mockQuarantine.quarantineThread).not.toHaveBeenCalled();
      expect(mockQuarantine.rows.get('t1')?.first404AtMs ?? null).toBeNull();
      expect(mockPurgeThreads).not.toHaveBeenCalled();
      expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
      expect(report.hiddenIds).toEqual([]);
    });

    it('does not hide a thread that was opened during the confirm loop', async () => {
      const open = new Set<string>();
      let openedId = '';

      const report = await onMode(async (engine) => {
        // The member taps a push for the first candidate the moment its 404
        // comes back. P7 was asked for it at the TOP of the loop, which by the
        // time the hide runs can be many requests ago.
        const base = mockQuarantine.recordThreadCheck.getMockImplementation();
        mockQuarantine.recordThreadCheck.mockImplementationOnce((args) => {
          base?.(args);
          openedId = args.threadId;
          open.add(args.threadId);
        });
        return engine.runConfirmAndPrune(
          ['t1', 't2'],
          makeCtx({ isThreadOpen: (id: string) => open.has(id) }),
        );
      });

      expect(report.confirmed404).toBe(2);
      // Exactly one of the two is hidden, and it is not the open one.
      expect(report.hiddenIds).toHaveLength(1);
      expect(report.hiddenIds).not.toContain(openedId);
      expect(mockPurgeThreads).toHaveBeenCalledWith(CONVERSATION, report.hiddenIds, 'narrow');
      // The open one keeps its BOOKKEEPING row and nothing more: no clock, no
      // confirmation. The next pass, with its own fresh 404, can hide it once
      // the screen is closed.
      expect(mockQuarantine.rows.get(openedId)?.first404AtMs ?? null).toBeNull();
      expect(mockQuarantine.rows.get(openedId)?.confirmations).toBe(0);
    });
  });

  describe('S3 — the gate', () => {
    it('a second 404 in the SAME session does not delete', async () => {
      await onMode(
        async (engine) => {
          // Pass one: the first 404, this session.
          await engine.runConfirmAndPrune(['t1'], makeCtx());
          expect(mockQuarantine.rows.get('t1')?.first404AtMs).toBe(NOW);

          // Seven hours later — past the re-check cooldown, and with the age
          // window overridden to 60 s the ONLY clause left is the session
          // bound.
          jest.setSystemTime(NOW + 7 * HOUR_MS);
          const report = await engine.runConfirmAndPrune(['t1'], makeCtx());

          expect(mockQuarantine.rows.get('t1')?.confirmations).toBe(2);
          expect(report.confirmed404).toBe(1);
          expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
          expect(report.deletedIds).toEqual([]);
        },
        { rawQuarantineAgeMs: '60000' },
      );
    });

    it('an id whose first 404 is under 24 h old does not delete', async () => {
      mockQuarantine.seedHidden({
        threadId: 't1',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 8 * HOUR_MS,
        lastCheckedAtMs: NOW - 8 * HOUR_MS,
      });

      const report = await onMode(async (engine) =>
        engine.runConfirmAndPrune(['t1'], makeCtx()),
      );

      // An earlier session (the proof predates SESSION_START) and a second
      // 404 — but 8 h is not 24 h.
      expect(report.confirmed404).toBe(1);
      expect(mockQuarantine.rows.get('t1')?.confirmations).toBe(2);
      expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
      expect(report.deletedIds).toEqual([]);
    });

    it('a due row with no second 404 this session does not delete', async () => {
      mockQuarantine.seedHidden({
        threadId: 't1',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 2 * DAY_MS,
        lastCheckedAtMs: NOW - 2 * DAY_MS,
        confirmations: 1,
      });
      // The route answers 403 this time: not evidence either way, so the
      // second confirmation never arrives.
      mockGetThread.mockImplementation(async (id) => {
        if (id === CONTROL) return { threadId: id };
        throw new (liveErrors().AuthError)(403);
      });

      const report = await onMode(async (engine) =>
        engine.runConfirmAndPrune(['t1'], makeCtx()),
      );

      expect(report.otherOutcomes).toBe(1);
      expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
      expect(mockQuarantine.rows.has('t1')).toBe(true);
    });

    it('24 h + a later session + a second 404 deletes, and tears media down in a NULL-retention orbit', async () => {
      mockQuarantine.seedHidden({
        threadId: 't1',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 2 * DAY_MS,
        lastCheckedAtMs: NOW - 2 * DAY_MS,
      });
      mockMediaForThreads.mockReturnValue([{ id: 'm1' }]);
      mockMediaForReplies.mockReturnValue([{ id: 'm2' }]);

      const report = await onMode(async (engine) =>
        engine.runConfirmAndPrune(['t1'], makeCtx({ resolveRetention: () => 'teardown' })),
      );

      expect(mockDeleteThreadsWithReplies).toHaveBeenCalledWith(['t1']);
      expect(mockTeardownMediaIds).toHaveBeenCalledWith(['m1', 'm2']);
      expect(mockPurgeThreads).toHaveBeenCalledTimes(1);
      expect(mockPurgeThreads).toHaveBeenCalledWith(CONVERSATION, ['t1'], 'hard-delete');
      // The evidence outlived its thread on purpose; now that the row is gone
      // it protects nothing.
      expect(mockQuarantine.deleteQuarantineRows).toHaveBeenCalledWith(['t1']);
      expect(report.deletedIds).toEqual(['t1']);
      expect(report.mediaIds).toEqual(['m1', 'm2']);
      expect(report.threadsRemoved).toBe(1);
      expect(report.repliesRemoved).toBe(3);
      // An id that was deleted is never also hidden: one store write, not two.
      expect(report.hiddenIds).toEqual([]);
    });

    it('the same delete KEEPS media in a retention orbit', async () => {
      mockQuarantine.seedHidden({
        threadId: 't1',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 2 * DAY_MS,
        lastCheckedAtMs: NOW - 2 * DAY_MS,
      });
      mockMediaForThreads.mockReturnValue([{ id: 'm1' }]);

      const report = await onMode(async (engine) =>
        engine.runConfirmAndPrune(['t1'], makeCtx({ resolveRetention: () => 'keep' })),
      );

      expect(report.deletedIds).toEqual(['t1']);
      // The server keeps the content, so the local media is not the only copy
      // and the rows and files stay.
      expect(mockMediaForThreads).not.toHaveBeenCalled();
      expect(mockTeardownMediaIds).not.toHaveBeenCalled();
      expect(report.mediaIds).toEqual([]);
    });

    it('retention is re-resolved at delete time, not trusted from nomination', async () => {
      mockQuarantine.seedHidden({
        threadId: 't1',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 2 * DAY_MS,
        lastCheckedAtMs: NOW - 2 * DAY_MS,
      });
      mockMediaForThreads.mockReturnValue([{ id: 'm1' }]);
      // 'teardown' at nomination, 'keep' by the time the delete runs: the
      // later answer is the one that counts (a stale 'teardown' is the one
      // value that could destroy media a retention orbit still keeps).
      const retention = jest.fn<'keep' | 'teardown', []>();
      retention.mockReturnValueOnce('teardown').mockReturnValue('keep');

      const report = await onMode(async (engine) =>
        engine.runConfirmAndPrune(['t1'], makeCtx({ resolveRetention: retention })),
      );

      expect(retention.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(report.deletedIds).toEqual(['t1']);
      expect(mockTeardownMediaIds).not.toHaveBeenCalled();
      expect(report.retention).toBe('keep');
    });

    it('a stillConfirmable veto leaves the row quarantined and undeleted', async () => {
      mockQuarantine.seedHidden({
        threadId: 't1',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 2 * DAY_MS,
        lastCheckedAtMs: NOW - 2 * DAY_MS,
      });

      const report = await onMode(async (engine) =>
        engine.runConfirmAndPrune(['t1'], makeCtx({ stillConfirmable: async () => [] })),
      );

      expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
      expect(report.deletedIds).toEqual([]);
      expect(mockQuarantine.rows.get('t1')?.first404AtMs).toBe(NOW - 2 * DAY_MS);
    });

    it('a widened stillConfirmable answer cannot add an id the gate never cleared', async () => {
      mockQuarantine.seedHidden({
        threadId: 't1',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 2 * DAY_MS,
        lastCheckedAtMs: NOW - 2 * DAY_MS,
      });

      const report = await onMode(async (engine) =>
        engine.runConfirmAndPrune(
          ['t1'],
          makeCtx({ stillConfirmable: async (ids) => [...ids, 'never-nominated'] }),
        ),
      );

      expect(mockDeleteThreadsWithReplies).toHaveBeenCalledWith(['t1']);
      expect(report.deletedIds).toEqual(['t1']);
    });

    it("a due row belonging to another orbit is not deleted by this orbit's pass", async () => {
      mockQuarantine.seedHidden({
        threadId: 'other-1',
        conversationId: OTHER_CONVERSATION,
        first404AtMs: NOW - 2 * DAY_MS,
        lastCheckedAtMs: NOW - 2 * DAY_MS,
      });
      mockQuarantine.seedHidden({
        threadId: 't1',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 2 * DAY_MS,
        lastCheckedAtMs: NOW - 2 * DAY_MS,
      });

      const report = await onMode(async (engine) =>
        engine.runConfirmAndPrune(['t1'], makeCtx()),
      );

      expect(report.deletedIds).toEqual(['t1']);
      expect(mockQuarantine.rows.has('other-1')).toBe(true);
    });

    it('a stillValid change before the gate stops the delete', async () => {
      mockQuarantine.seedHidden({
        threadId: 't1',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 2 * DAY_MS,
        lastCheckedAtMs: NOW - 2 * DAY_MS,
      });
      let valid = true;

      const report = await onMode(async (engine) =>
        engine.runConfirmAndPrune(
          ['t1'],
          makeCtx({
            stillValid: () => valid,
            stillConfirmable: async (ids) => {
              valid = false;
              return ids;
            },
          }),
        ),
      );

      expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
      expect(report.deletedIds).toEqual([]);
    });
  });

  describe('restore', () => {
    it('a 200 restores a hidden row and returns the ids to re-list', async () => {
      mockQuarantine.seedHidden({
        threadId: 't1',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 2 * DAY_MS,
        lastCheckedAtMs: NOW - 2 * DAY_MS,
      });
      armAbsent(['t1']);
      const onCandidateLive = jest.fn();

      const report = await onMode(async (engine) =>
        engine.runConfirmAndPrune(['t1'], makeCtx({ onCandidateLive })),
      );

      expect(report.rejected200).toBe(1);
      expect(report.restoredIds).toEqual(['t1']);
      expect(onCandidateLive).toHaveBeenCalledWith('t1');
      expect(mockQuarantine.rows.get('t1')?.first404AtMs).toBeNull();
      // A 200 is the safe direction: it can only preserve content.
      expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
      expect(report.deletedIds).toEqual([]);
    });

    it('reports only the ids that were actually hidden', async () => {
      // `t2` was merely checked before, never hidden, so restoring it is a
      // no-op the caller must not re-list.
      mockQuarantine.seedHidden({
        threadId: 't1',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 2 * DAY_MS,
        lastCheckedAtMs: NOW - 2 * DAY_MS,
      });
      mockQuarantine.seedChecked({
        threadId: 't2',
        conversationId: CONVERSATION,
        lastCheckedAtMs: NOW - 2 * DAY_MS,
      });
      armAbsent(['t1', 't2']);

      const report = await onMode(async (engine) =>
        engine.runConfirmAndPrune(['t1', 't2'], makeCtx()),
      );

      expect(report.rejected200).toBe(2);
      expect(report.restoredIds).toEqual(['t1']);
    });
  });

  describe('the __DEV__ smoke hook', () => {
    it('quarantineForTest hides one thread by hand', async () => {
      await onMode(async (engine) => {
        expect(engine.quarantineForTest('t9', CONVERSATION)).toBe(true);
        expect(mockQuarantine.rows.get('t9')?.first404AtMs).toBe(NOW);
        expect(mockPurgeThreads).toHaveBeenCalledWith(CONVERSATION, ['t9'], 'narrow');
      });
    });

    it('hides nothing when the write does not persist', async () => {
      await onMode(async (engine) => {
        mockQuarantine.quarantineWritesSucceed.value = false;
        expect(engine.quarantineForTest('t9', CONVERSATION)).toBe(false);
        expect(mockPurgeThreads).not.toHaveBeenCalled();
      });
    });
  });

  describe('clearPruneSession', () => {
    /**
     * Stage a due row, spend its second 404 on a pass the caller then vetoes,
     * and run a LATER pass whose own outcome is a 403 — not evidence either
     * way. Whether that pass may delete is exactly the question
     * `clearPruneSession` answers.
     */
    async function secondPassAfter(
      act: (engine: Engine) => void,
    ): Promise<import('../threadPrune').PruneRunReport> {
      mockQuarantine.seedHidden({
        threadId: 't1',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 2 * DAY_MS,
        lastCheckedAtMs: NOW - 2 * DAY_MS,
      });
      return onMode(async (engine) => {
        await engine.runConfirmAndPrune(['t1'], makeCtx({ stillConfirmable: async () => [] }));
        act(engine);
        mockDeleteThreadsWithReplies.mockClear();
        // Past the re-check cooldown, so the later pass actually runs.
        jest.setSystemTime(NOW + 7 * HOUR_MS);
        mockGetThread.mockImplementation(async (id) => {
          if (id === CONTROL) return { threadId: id };
          throw new (liveErrors().AuthError)(403);
        });
        return engine.runConfirmAndPrune(['t1'], makeCtx());
      });
    }

    it('the second 404 counts for the whole session, not just its own pass', async () => {
      const report = await secondPassAfter(() => {});

      // The second 404 already arrived in this session; a 403 afterwards says
      // nothing about the row, so the gate is still satisfied.
      expect(report.deletedIds).toEqual(['t1']);
    });

    it('clearPruneSession forgets it, so the later pass deletes nothing', async () => {
      const report = await secondPassAfter((engine) => engine.clearPruneSession());

      // The row is still due by age and by session, but the in-session proof
      // is gone — and a logout or a key recovery has just cleared the table it
      // belonged to.
      expect(report.deletedIds).toEqual([]);
      expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
    });
  });
});
