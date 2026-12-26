/**
 * §7d — the mode gate (#923 PR B2).
 *
 * `PRUNE_MODE` is a compile-time constant with three values, and what each one
 * is allowed to do is the whole safety argument of this feature:
 *
 *  - `off` — the kill switch. No request, no snapshot, no write, no telemetry.
 *  - `dry-run` — WHAT 1.7.8 SHIPS. The entire pipeline runs, including the 404
 *    requests (the 200-vs-404 split is the evidence), and the only writes it
 *    may make are (i) bookkeeping rows and (ii) the restorative unquarantine on
 *    a 200. Nothing is hidden, quarantined or deleted. The fixture here is
 *    seeded WITH quarantine rows on purpose, so "writes nothing" is not
 *    vacuously true.
 *  - `on` — §7b and §7c take effect.
 *
 * And the `__DEV__` seam: the two overrides exist so a smoke build can exercise
 * `on` and a 60 s age gate, and `__DEV__` is the ONLY test in each constant's
 * expression, so no runtime value can reach a Release build. The last case
 * pins that from the ENGINE's side rather than the constant's.
 */

import { createFakeQuarantineTable } from '../../testUtils/fakeQuarantineTable';
import { withPruneMode } from '../../testUtils/withPruneMode';

import type { PruneModeOverrides } from '../../testUtils/withPruneMode';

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

jest.mock('../../database/repositories/mediaRepository', () => ({
  getMediaIdsForThreads: (ids: string[]) => mockMediaForThreads(ids),
  getMediaIdsForThreadReplies: () => [],
}));

const mockTeardownMediaIds = jest.fn<Promise<string[]>, [readonly string[]]>();

jest.mock('../media/mediaTeardown', () => ({
  teardownMediaIds: (ids: readonly string[]) => mockTeardownMediaIds(ids),
}));

type Engine = typeof import('../threadPrune');

/**
 * The two Sentry entry points this engine uses, as the manual mock in
 * `__mocks__/@sentry/react-native.ts` exposes them. Typed as mocks rather than
 * as the real module: `jest.resetModules()` hands back a fresh copy of that
 * mock, and its `.mock.calls` is what the telemetry cases read.
 */
interface SentryMock {
  captureMessage: jest.Mock;
  addBreadcrumb: jest.Mock;
}

const CONVERSATION = 'orbit-1';
const CONTROL = 'served-by-this-page';

const NOW = 1_770_000_000_000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SESSION_START = NOW - HOUR_MS;

/**
 * Load the engine under one mode and hand the body the engine, the fresh
 * Sentry mock and the error classes from the SAME module registry.
 *
 * All three have to come from inside: `withPruneMode` resets the registry, so a
 * top-level import would hold a different class (breaking `instanceof` in the
 * classifier) or a different `jest.fn()` (so the telemetry assertions would
 * read an empty one).
 */
async function inMode<T>(
  overrides: PruneModeOverrides,
  body: (ctx: {
    engine: Engine;
    sentry: SentryMock;
    errors: typeof import('../api/errors');
  }) => Promise<T>,
): Promise<T> {
  return withPruneMode(overrides, async () => {
    const engine = require('../threadPrune') as Engine;
    engine.resetPruneSessionForTesting();
    engine.setPruneSessionStartedAtForTesting(SESSION_START);
    return body({
      engine,
      sentry: require('@sentry/react-native') as unknown as SentryMock,
      errors: require('../api/errors') as typeof import('../api/errors'),
    });
  });
}

function makeCtx(overrides: Partial<import('../threadPrune').PruneRunContext> = {}) {
  return {
    conversationId: CONVERSATION,
    positiveControlId: CONTROL,
    cachedIdCount: 400,
    complete: true,
    stillValid: () => true,
    isThreadOpen: () => false,
    resolveRetention: () => 'teardown' as const,
    stillConfirmable: async (ids: string[]) => ids,
    onCandidateLive: jest.fn(),
    ...overrides,
  };
}

/** The control is alive; every other id 404s, unless named in `live`. */
function armAbsent(
  errors: typeof import('../api/errors'),
  live: readonly string[] = [],
): void {
  mockGetThread.mockImplementation(async (id) => {
    if (id === CONTROL || live.includes(id)) return { threadId: id };
    throw new errors.NotFoundError();
  });
}

/** A hidden row from an earlier session, already due by age. */
function seedDueHiddenRow(threadId: string): void {
  mockQuarantine.seedHidden({
    threadId,
    conversationId: CONVERSATION,
    first404AtMs: NOW - 2 * DAY_MS,
    lastCheckedAtMs: NOW - 2 * DAY_MS,
  });
}

describe('§7d — the mode gate', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    jest.clearAllMocks();
    mockQuarantine.reset();
    mockDeleteThreadsWithReplies.mockImplementation((ids) => ({
      threads: ids.length,
      replies: ids.length,
    }));
    mockMediaForThreads.mockReturnValue([{ id: 'm1' }]);
    mockTeardownMediaIds.mockImplementation(async (ids) => [...ids]);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('off', () => {
    it('makes no request, takes no snapshot and writes nothing', async () => {
      // Seeded with a hidden row AND a due row, so "did nothing" is a real
      // claim: `off` is the kill switch, and it must not even un-hide.
      seedDueHiddenRow('t1');

      const report = await inMode({ rawMode: 'off' }, async ({ engine, errors }) => {
        armAbsent(errors);
        return engine.runConfirmAndPrune(['t1', 't2'], makeCtx());
      });

      expect(mockGetThread).not.toHaveBeenCalled();
      expect(mockQuarantine.getQuarantineFactsForIds).not.toHaveBeenCalled();
      expect(mockQuarantine.recordThreadCheck).not.toHaveBeenCalled();
      expect(mockQuarantine.quarantineThread).not.toHaveBeenCalled();
      expect(mockQuarantine.unquarantineThreads).not.toHaveBeenCalled();
      expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
      expect(mockPurgeThreads).not.toHaveBeenCalled();
      expect(report.candidates).toBe(0);
    });

    it('emits no telemetry at all', async () => {
      const sentryCalls = await inMode({ rawMode: 'off' }, async ({ engine, sentry, errors }) => {
        armAbsent(errors);
        await engine.runConfirmAndPrune(['t1'], makeCtx());
        return {
          messages: sentry.captureMessage.mock.calls.length,
          breadcrumbs: sentry.addBreadcrumb.mock.calls.length,
        };
      });

      expect(sentryCalls).toEqual({ messages: 0, breadcrumbs: 0 });
    });
  });

  describe('dry-run', () => {
    it('runs the confirmation requests and makes only the permitted writes', async () => {
      seedDueHiddenRow('hidden');

      const report = await inMode({}, async ({ engine, errors }) => {
        armAbsent(errors);
        // `hidden` is due by age and from an earlier session: in `on` this
        // pass would hard-delete it. Here it must not even be touched.
        return engine.runConfirmAndPrune(['hidden', 't2'], makeCtx());
      });

      // The requests DO happen — the 200-vs-404 split is the evidence.
      expect(mockGetThread.mock.calls.map((c) => c[0])).toEqual([CONTROL, 'hidden', 't2']);
      expect(report.confirmed404).toBe(2);
      // (i) bookkeeping rows: allowed, and they hide nothing.
      expect(mockQuarantine.recordThreadCheck).toHaveBeenCalledTimes(2);
      expect(mockQuarantine.rows.get('t2')?.first404AtMs).toBeNull();
      // The seeded row's own clock is untouched: no new quarantine, and no
      // restart of the one it carries.
      expect(mockQuarantine.quarantineThread).not.toHaveBeenCalled();
      expect(mockQuarantine.rows.get('hidden')?.first404AtMs).toBe(NOW - 2 * DAY_MS);
      expect(mockQuarantine.rows.get('hidden')?.confirmations).toBe(1);
      // Nothing is hidden, deleted or unlinked.
      expect(mockPurgeThreads).not.toHaveBeenCalled();
      expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
      expect(mockTeardownMediaIds).not.toHaveBeenCalled();
      expect(mockQuarantine.deleteQuarantineRows).not.toHaveBeenCalled();
      expect(report.hiddenIds).toEqual([]);
      expect(report.deletedIds).toEqual([]);
    });

    it('(ii) a 200 still restores a hidden row', async () => {
      seedDueHiddenRow('hidden');

      const report = await inMode({}, async ({ engine, errors }) => {
        armAbsent(errors, ['hidden']);
        return engine.runConfirmAndPrune(['hidden'], makeCtx());
      });

      // Un-hiding is never destructive, and a build that drops back from `on`
      // to `dry-run` must still be able to restore.
      expect(report.restoredIds).toEqual(['hidden']);
      expect(mockQuarantine.rows.get('hidden')?.first404AtMs).toBeNull();
      expect(report.rejected200).toBe(1);
    });

    it('reports counts only, with no ids, budgeted at 3 per session', async () => {
      const captured = await inMode({}, async ({ engine, sentry, errors }) => {
        armAbsent(errors);
        for (let i = 0; i < 5; i += 1) {
          // Fresh ids per pass, so the cooldown does not empty the list.
          await engine.runConfirmAndPrune([`p${i}-t1`], makeCtx());
        }
        return sentry.captureMessage.mock.calls;
      });

      expect(captured).toHaveLength(3);
      for (const [message, options] of captured) {
        expect(message).toBe('thread prune dry-run');
        expect(options).toMatchObject({ level: 'info' });
        const extra = (options as { extra: Record<string, unknown> }).extra;
        expect(Object.keys(extra).sort()).toEqual(
          [
            'candidates',
            'capped',
            'complete',
            'confirmed404',
            'coverageCachedIds',
            'coverageDistinctIds',
            'errors',
            'otherOutcomes',
            'positiveControl',
            'rejected200',
            'retention',
          ].sort(),
        );
        // No id, anywhere in the payload.
        expect(JSON.stringify(extra)).not.toContain('t1');
        expect(JSON.stringify(extra)).not.toContain(CONVERSATION);
      }
    });

    it('rejected200 counts a 200 on a candidate, and coverage counts distinct ids checked', async () => {
      const report = await inMode({}, async ({ engine, errors }) => {
        armAbsent(errors, ['alive']);
        return engine.runConfirmAndPrune(['alive', 'gone'], makeCtx());
      });

      // The number the flip to `on` turns on: a thread the conjunction would
      // have destroyed.
      expect(report.rejected200).toBe(1);
      expect(report.confirmed404).toBe(1);
      expect(report.coverageDistinctIds).toBe(2);
      expect(report.coverageCachedIds).toBe(400);
    });

    // The three-per-session report budget, and what may spend it (#1042). Since
    // the cooldown now survives a launch, "every candidate is inside its 6 h
    // window" is the steady state for a recently sampled orbit — and three such
    // passes early in a session used to crowd out every informative one.
    describe('the report budget', () => {
      /** The `extra` payload of one `captureMessage` call. */
      function extraOf(call: unknown[]): Record<string, unknown> {
        return (call[1] as { extra: Record<string, unknown> }).extra;
      }

      it('a pass that asked nothing spends no report', async () => {
        const captured = await inMode({}, async ({ engine, sentry, errors }) => {
          armAbsent(errors);
          mockQuarantine.seedChecked({
            threadId: 'fresh',
            conversationId: CONVERSATION,
            lastCheckedAtMs: NOW - HOUR_MS,
          });

          // Three passes whose only candidate is inside the cooldown: each one
          // returns before its own positive control, so not even the control
          // request is spent.
          for (let i = 0; i < 3; i += 1) {
            await engine.runConfirmAndPrune(['fresh'], makeCtx());
          }
          expect(mockGetThread).not.toHaveBeenCalled();
          expect(sentry.captureMessage).not.toHaveBeenCalled();

          // ...so the budget is intact for the pass that did measure something.
          await engine.runConfirmAndPrune(['asked'], makeCtx());
          return sentry.captureMessage.mock.calls;
        });

        expect(captured).toHaveLength(1);
        expect(extraOf(captured[0])).toMatchObject({
          candidates: 1,
          confirmed404: 1,
          positiveControl: 'pass',
        });
      });

      it('a capped pass still spends a report', async () => {
        const captured = await inMode({}, async ({ engine, sentry, errors }) => {
          armAbsent(errors);
          // 20 never-checked ids against a 15-request dry-run cap: the pass
          // asked, and the fact that it ran out of budget is itself the signal.
          const ids = Array.from({ length: 20 }, (_, i) => `t-${i}`);
          await engine.runConfirmAndPrune(ids, makeCtx());
          return sentry.captureMessage.mock.calls;
        });

        expect(captured).toHaveLength(1);
        expect(extraOf(captured[0])).toMatchObject({ capped: true, candidates: 20 });
      });

      it('a pass with no positive control id still spends a report', async () => {
        const captured = await inMode({}, async ({ engine, sentry, errors }) => {
          armAbsent(errors);
          await engine.runConfirmAndPrune(['t1'], makeCtx({ positiveControlId: null }));
          return sentry.captureMessage.mock.calls;
        });

        // It asked nothing either, but for a reason that has to stay visible: a
        // pass with `candidates > 0` and `positiveControl: 'skipped'` is a
        // SKIPPED pass, not a clean one (#1043). This is why the guard reads
        // the cooldown flag rather than inferring "no request" from the
        // counters, which are zero here too.
        expect(captured).toHaveLength(1);
        expect(extraOf(captured[0])).toMatchObject({
          positiveControl: 'skipped',
          candidates: 1,
          capped: false,
        });
      });
    });
  });

  describe('on', () => {
    it('hides a first 404, and deletes through the gate', async () => {
      seedDueHiddenRow('due');

      const report = await inMode({ rawMode: 'on' }, async ({ engine, errors }) => {
        armAbsent(errors);
        return engine.runConfirmAndPrune(['due', 'fresh'], makeCtx());
      });

      // `fresh` 404s for the first time: hidden only.
      expect(report.hiddenIds).toEqual(['fresh']);
      expect(mockPurgeThreads).toHaveBeenCalledWith(CONVERSATION, ['fresh'], 'narrow');
      // `due` had its proof from an earlier session and 404'd again here.
      expect(report.deletedIds).toEqual(['due']);
      expect(mockDeleteThreadsWithReplies).toHaveBeenCalledWith(['due']);
      expect(mockPurgeThreads).toHaveBeenCalledWith(CONVERSATION, ['due'], 'hard-delete');
      expect(mockTeardownMediaIds).toHaveBeenCalledWith(['m1']);
    });

    it('leaves one breadcrumb of counts, with no ids', async () => {
      seedDueHiddenRow('due');

      const breadcrumbs = await inMode({ rawMode: 'on' }, async ({ engine, sentry, errors }) => {
        armAbsent(errors);
        await engine.runConfirmAndPrune(['due'], makeCtx());
        return sentry.addBreadcrumb.mock.calls;
      });

      expect(breadcrumbs).toHaveLength(1);
      const [crumb] = breadcrumbs[0] as [Record<string, unknown>];
      expect(crumb).toMatchObject({ category: 'thread-list' });
      expect(crumb.data).toEqual({
        threads: 1,
        replies: 1,
        media: 1,
        complete: true,
        retention: 'teardown',
      });
      expect(JSON.stringify(crumb)).not.toContain('due');
    });

    it('the over-threshold message is a tripwire the confirm caps keep out of reach', async () => {
      const { PRUNE_OVER_THRESHOLD } = require('../threadPrune') as Engine;
      const { PRUNE_CONFIRM_SESSION_CAP } = require('../../config/pruneMode') as {
        PRUNE_CONFIRM_SESSION_CAP: number;
      };

      // Stated rather than left as unexplained dead code: every hard delete
      // needs its own second 404, so no pass that goes through the confirm
      // stage can destroy 500 threads. The message guards a future caller that
      // reaches the removal by another path.
      expect(PRUNE_OVER_THRESHOLD).toBeGreaterThan(PRUNE_CONFIRM_SESSION_CAP);
    });

    it('emits no breadcrumb for a pass that destroyed nothing', async () => {
      const breadcrumbs = await inMode({ rawMode: 'on' }, async ({ engine, sentry, errors }) => {
        armAbsent(errors);
        // A first 404 hides, and a hide is not destruction.
        await engine.runConfirmAndPrune(['fresh'], makeCtx());
        return sentry.addBreadcrumb.mock.calls;
      });

      expect(breadcrumbs).toHaveLength(0);
    });
  });

  describe('the __DEV__ seam', () => {
    it('the override is ignored when __DEV__ is false', async () => {
      seedDueHiddenRow('due');

      const report = await inMode(
        { dev: false, rawMode: 'on' },
        async ({ engine, errors }) => {
          armAbsent(errors);
          return engine.runConfirmAndPrune(['due', 'fresh'], makeCtx());
        },
      );

      // A Release build reads `'dry-run'` whatever the env says, so the engine
      // runs the proof and then stops at the one mode gate.
      expect(report.confirmed404).toBe(2);
      expect(mockQuarantine.quarantineThread).not.toHaveBeenCalled();
      expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
      expect(mockPurgeThreads).not.toHaveBeenCalled();
    });

    it('the age override shortens the window a smoke must wait through', async () => {
      // A first 404 one minute ago, in an earlier session — due under a 60 s
      // override and nowhere near due under the 24 h default.
      mockQuarantine.seedHidden({
        threadId: 'due',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 10 * HOUR_MS,
        lastCheckedAtMs: NOW - 10 * HOUR_MS,
      });

      const underDefault = await inMode({ rawMode: 'on' }, async ({ engine, errors }) => {
        armAbsent(errors);
        return engine.runConfirmAndPrune(['due'], makeCtx());
      });
      expect(underDefault.deletedIds).toEqual([]);

      mockQuarantine.reset();
      mockQuarantine.seedHidden({
        threadId: 'due',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 10 * HOUR_MS,
        lastCheckedAtMs: NOW - 10 * HOUR_MS,
      });

      const underOverride = await inMode(
        { rawMode: 'on', rawQuarantineAgeMs: '60000' },
        async ({ engine, errors }) => {
          armAbsent(errors);
          return engine.runConfirmAndPrune(['due'], makeCtx());
        },
      );
      expect(underOverride.deletedIds).toEqual(['due']);
    });
  });
});
