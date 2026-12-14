/**
 * §7a — the per-thread 404 PROOF (#923 PR B2).
 *
 * The paging conjunction can only NOMINATE. This stage is what turns a
 * nomination into evidence, and everything it does is a guard:
 *
 *  - a per-pass POSITIVE CONTROL (an id this pass's own list page served) must
 *    answer 200 before any 404 in the pass is trusted, so a catch-all proxy
 *    404 or a route-shape change cannot look like a deletion;
 *  - the classifier switches on `statusCode`, never on message text: 404
 *    confirms, 200 proves life, 403/5xx/a malformed body are KEPT, and
 *    401/429/network END the loop;
 *  - the budget is three-fold — per pass, per session and a 6 h per-id
 *    cooldown — and the ordering plus that cooldown are what make a dry-run
 *    pass sample NEW ids instead of re-asking the newest slice forever (the
 *    anti-regression for plan rev. 5's blocker 1).
 *
 * The default mode in this suite is the SHIPPED one, `dry-run`: these requests
 * and the bookkeeping rows are exactly what 1.7.8 does. The quarantine and
 * hard-delete stages have their own suites.
 */

import {
  ApiError,
  AuthError,
  NetworkError,
  NotFoundError,
  RateLimitError,
  ServerError,
} from '../api/errors';
import { createFakeQuarantineTable } from '../../testUtils/fakeQuarantineTable';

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

const mockDeleteThreadsWithReplies = jest.fn(() => ({ threads: 0, replies: 0 }));

jest.mock('../../database/repositories/threadRepository', () => ({
  deleteThreadsWithReplies: () => mockDeleteThreadsWithReplies(),
}));

jest.mock('../../database/repositories/mediaRepository', () => ({
  getMediaIdsForThreads: () => [],
  getMediaIdsForThreadReplies: () => [],
}));

jest.mock('../media/mediaTeardown', () => ({ teardownMediaIds: async () => [] }));

import { PRUNE_CONFIRM_CAP, PRUNE_CONFIRM_SESSION_CAP } from '../../config/pruneMode';
import {
  resetPruneSessionForTesting,
  runConfirmAndPrune,
  type PruneRunContext,
} from '../threadPrune';

const CONVERSATION = 'orbit-1';
const CONTROL = 'served-by-this-page';

/** A 200 body in the shape `apiGetThread` resolves with. */
function threadBody(id: string): { threadId: string } {
  return { threadId: id };
}

/**
 * What the detail route answers for one id: a live thread, or a failure.
 *
 * Real error classes, not hand-made objects: the classifier reads
 * `instanceof ApiError` and `statusCode`, and a fixture that drifted from the
 * class hierarchy would silently exercise the "unrecognised throw" branch.
 */
type Answer = 'live' | 'malformed' | ApiError | Error;

const ANSWER_404 = (): ApiError => new NotFoundError();
const ANSWER_403 = (): ApiError => new AuthError(403);
const ANSWER_401 = (): ApiError => new AuthError(401);
const ANSWER_429 = (): ApiError => new RateLimitError();
const ANSWER_500 = (): ApiError => new ServerError(500);
/** A transport failure — a dead connection or a timeout. `statusCode === 0`. */
const ANSWER_NETWORK = (): ApiError => new NetworkError();
/** Not an `ApiError` at all: a bug, or a mock that drifted. */
const ANSWER_THROW = (): Error => new Error('boom');

function armAnswers(answers: Record<string, Answer>, fallback: Answer = ANSWER_404()): void {
  mockGetThread.mockImplementation(async (id) => {
    const answer = Object.prototype.hasOwnProperty.call(answers, id) ? answers[id] : fallback;
    if (answer === 'live') return threadBody(id);
    if (answer === 'malformed') return { ok: true } as unknown;
    throw answer;
  });
}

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

/** The candidate ids the loop actually asked about, control excluded. */
function askedIds(): string[] {
  return mockGetThread.mock.calls.map((call) => call[0]).filter((id) => id !== CONTROL);
}

const NOW = 1_770_000_000_000;
const HOUR_MS = 60 * 60 * 1000;

describe('§7a — the 404 proof', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    jest.clearAllMocks();
    mockQuarantine.reset();
    resetPruneSessionForTesting();
    armAnswers({ [CONTROL]: 'live' });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('the positive control', () => {
    it('runs once per pass, before any candidate, and licenses the stage on a 200', async () => {
      armAnswers({ [CONTROL]: 'live' }, ANSWER_404());

      const report = await runConfirmAndPrune(['t1', 't2'], makeCtx());

      expect(mockGetThread.mock.calls[0][0]).toBe(CONTROL);
      expect(mockGetThread.mock.calls.filter((c) => c[0] === CONTROL)).toHaveLength(1);
      expect(report.positiveControl).toBe('pass');
      expect(report.confirmed404).toBe(2);
    });

    it('must return 200 or the stage aborts — including when it 404s', async () => {
      armAnswers({ [CONTROL]: ANSWER_404() }, ANSWER_404());

      const report = await runConfirmAndPrune(['t1', 't2'], makeCtx());

      // A catch-all / proxy 404 answers every path, the control included. It
      // must read as "the route is wrong", never as "the threads are gone".
      expect(report.positiveControl).toBe('fail');
      expect(report.otherOutcomes).toBe(1);
      expect(report.confirmed404).toBe(0);
      expect(askedIds()).toEqual([]);
      expect(mockQuarantine.recordThreadCheck).not.toHaveBeenCalled();
    });

    it('a malformed control body aborts the stage too', async () => {
      armAnswers({ [CONTROL]: 'malformed' }, ANSWER_404());

      const report = await runConfirmAndPrune(['t1'], makeCtx());

      expect(report.positiveControl).toBe('fail');
      expect(askedIds()).toEqual([]);
    });

    it('a null control id runs no request at all', async () => {
      const report = await runConfirmAndPrune(['t1'], makeCtx({ positiveControlId: null }));

      expect(mockGetThread).not.toHaveBeenCalled();
      expect(report.positiveControl).toBe('skipped');
      expect(report.candidates).toBe(1);
      expect(report.confirmed404).toBe(0);
    });
  });

  describe('the classifier', () => {
    it('a 404 from apiGetThread confirms', async () => {
      armAnswers({ [CONTROL]: 'live', t1: ANSWER_404() });

      const report = await runConfirmAndPrune(['t1'], makeCtx());

      expect(report.confirmed404).toBe(1);
      expect(report.rejected200).toBe(0);
      expect(report.otherOutcomes).toBe(0);
      expect(report.errors).toBe(0);
      expect(mockQuarantine.recordThreadCheck).toHaveBeenCalledWith({
        threadId: 't1',
        conversationId: CONVERSATION,
        outcome: '404',
        nowMs: NOW,
      });
    });

    it('apiGetThread is called with retryOn429: false', async () => {
      armAnswers({ [CONTROL]: 'live', t1: ANSWER_404() });

      await runConfirmAndPrune(['t1'], makeCtx());

      for (const call of mockGetThread.mock.calls) {
        expect(call[1]).toEqual({ retryOn429: false });
      }
    });

    it('a 200 with a well-formed body proves the thread alive and the loop continues', async () => {
      armAnswers({ [CONTROL]: 'live', t1: 'live', t2: ANSWER_404() });
      const ctx = makeCtx();

      const report = await runConfirmAndPrune(['t1', 't2'], ctx);

      expect(report.rejected200).toBe(1);
      // The caller drops a live id from its own candidate list; without this
      // the pass would re-nominate it on every visit.
      expect(ctx.onCandidateLive).toHaveBeenCalledWith('t1');
      expect(mockQuarantine.recordThreadCheck).toHaveBeenCalledWith({
        threadId: 't1',
        conversationId: CONVERSATION,
        outcome: '200',
        nowMs: NOW,
      });
      expect(mockQuarantine.unquarantineThreads).toHaveBeenCalledWith(['t1']);
      expect(askedIds()).toEqual(['t1', 't2']);
      expect(report.confirmed404).toBe(1);
    });

    it('a 200 over a hidden row restores it, in dry-run too', async () => {
      mockQuarantine.seedHidden({
        threadId: 'hidden',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 48 * HOUR_MS,
      });
      armAnswers({ [CONTROL]: 'live', hidden: 'live' });

      const report = await runConfirmAndPrune(['hidden'], makeCtx());

      // Un-hiding is never destructive, so no mode gate stands before it: the
      // caller re-lists exactly these ids and the proof behind the hide is gone.
      expect(report.restoredIds).toEqual(['hidden']);
      expect(mockQuarantine.rows.get('hidden')?.first404AtMs).toBeNull();
    });

    it('a 403 is kept, not confirmed, and the loop continues', async () => {
      armAnswers({ [CONTROL]: 'live', t1: ANSWER_403(), t2: 'live' });

      const report = await runConfirmAndPrune(['t1', 't2'], makeCtx());

      expect(report.otherOutcomes).toBe(1);
      expect(report.confirmed404).toBe(0);
      expect(mockQuarantine.recordThreadCheck).toHaveBeenCalledWith({
        threadId: 't1',
        conversationId: CONVERSATION,
        outcome: 'other',
        nowMs: NOW,
      });
      expect(mockQuarantine.quarantineThread).not.toHaveBeenCalled();
      expect(askedIds()).toEqual(['t1', 't2']);
    });

    it('a 500 is kept, not confirmed, and the loop continues', async () => {
      armAnswers({ [CONTROL]: 'live', t1: ANSWER_500(), t2: 'live' });

      const report = await runConfirmAndPrune(['t1', 't2'], makeCtx());

      expect(report.otherOutcomes).toBe(1);
      expect(report.confirmed404).toBe(0);
      expect(mockQuarantine.recordThreadCheck).toHaveBeenCalledWith({
        threadId: 't1',
        conversationId: CONVERSATION,
        outcome: 'other',
        nowMs: NOW,
      });
      expect(mockQuarantine.quarantineThread).not.toHaveBeenCalled();
      expect(askedIds()).toEqual(['t1', 't2']);
    });

    it('a malformed 200 body is kept, not confirmed, and the loop continues', async () => {
      // "The route answered, but not with a thread" — the shape a proxy or a
      // captive portal produces. Evidence of nothing, in either direction.
      armAnswers({ [CONTROL]: 'live', t1: 'malformed', t2: 'live' });

      const report = await runConfirmAndPrune(['t1', 't2'], makeCtx());

      expect(report.otherOutcomes).toBe(1);
      expect(report.confirmed404).toBe(0);
      expect(report.rejected200).toBe(1); // t2 only — a malformed body is not life.
      expect(mockQuarantine.recordThreadCheck).toHaveBeenCalledWith({
        threadId: 't1',
        conversationId: CONVERSATION,
        outcome: 'other',
        nowMs: NOW,
      });
      expect(mockQuarantine.quarantineThread).not.toHaveBeenCalled();
      expect(askedIds()).toEqual(['t1', 't2']);
    });

    it('a non-ApiError throw is kept, not confirmed, and the loop continues', async () => {
      armAnswers({ [CONTROL]: 'live', t1: ANSWER_THROW(), t2: 'live' });

      const report = await runConfirmAndPrune(['t1', 't2'], makeCtx());

      expect(report.otherOutcomes).toBe(1);
      expect(report.confirmed404).toBe(0);
      expect(mockQuarantine.recordThreadCheck).toHaveBeenCalledWith({
        threadId: 't1',
        conversationId: CONVERSATION,
        outcome: 'other',
        nowMs: NOW,
      });
      expect(mockQuarantine.quarantineThread).not.toHaveBeenCalled();
      expect(askedIds()).toEqual(['t1', 't2']);
    });

    it('a 401 ends the loop, recording nothing for the interrupted id', async () => {
      armAnswers({ [CONTROL]: 'live', t1: ANSWER_401() }, ANSWER_404());

      const report = await runConfirmAndPrune(['t1', 't2'], makeCtx());

      expect(report.errors).toBe(1);
      expect(report.confirmed404).toBe(0);
      expect(report.otherOutcomes).toBe(0);
      expect(mockQuarantine.recordThreadCheck).not.toHaveBeenCalled();
      // t2 would have 404'd: the proof the loop stopped rather than carried on.
      expect(askedIds()).toEqual(['t1']);
    });

    it('a 429 ends the loop, recording nothing for the interrupted id', async () => {
      armAnswers({ [CONTROL]: 'live', t1: ANSWER_429() }, ANSWER_404());

      const report = await runConfirmAndPrune(['t1', 't2'], makeCtx());

      expect(report.errors).toBe(1);
      expect(report.confirmed404).toBe(0);
      expect(report.otherOutcomes).toBe(0);
      expect(mockQuarantine.recordThreadCheck).not.toHaveBeenCalled();
      expect(askedIds()).toEqual(['t1']);
    });

    it('a network or timeout failure ends the loop, recording nothing for the interrupted id', async () => {
      armAnswers({ [CONTROL]: 'live', t1: ANSWER_NETWORK() }, ANSWER_404());

      const report = await runConfirmAndPrune(['t1', 't2'], makeCtx());

      // statusCode 0: the request never got an answer, so it says nothing
      // about the row — and the next request probably will not either.
      expect(report.errors).toBe(1);
      expect(report.confirmed404).toBe(0);
      expect(report.otherOutcomes).toBe(0);
      expect(mockQuarantine.recordThreadCheck).not.toHaveBeenCalled();
      expect(askedIds()).toEqual(['t1']);
    });
  });

  describe('the budget', () => {
    it('requests are serial — never two in flight', async () => {
      let inflight = 0;
      let peak = 0;
      mockGetThread.mockImplementation(async (id) => {
        inflight += 1;
        peak = Math.max(peak, inflight);
        await Promise.resolve();
        inflight -= 1;
        if (id === CONTROL) return threadBody(id);
        throw ANSWER_404();
      });

      await runConfirmAndPrune(['t1', 't2', 't3'], makeCtx());

      expect(peak).toBe(1);
      expect(askedIds()).toEqual(['t1', 't2', 't3']);
    });

    it('is capped per pass at PRUNE_CONFIRM_CAP (15 in dry-run)', async () => {
      expect(PRUNE_CONFIRM_CAP).toBe(15);
      const ids = Array.from({ length: PRUNE_CONFIRM_CAP + 7 }, (_, i) => `t-${i}`);

      const report = await runConfirmAndPrune(ids, makeCtx());

      expect(askedIds()).toHaveLength(PRUNE_CONFIRM_CAP);
      expect(report.capped).toBe(true);
      expect(report.confirmed404).toBe(PRUNE_CONFIRM_CAP);
    });

    it('is capped per session at PRUNE_CONFIRM_SESSION_CAP across passes', async () => {
      expect(PRUNE_CONFIRM_SESSION_CAP).toBe(100);
      // Fresh ids per pass, so only the session budget can stop it. Each pass
      // also spends one request on the positive control.
      let spent = 0;
      for (let pass = 0; pass < 20; pass += 1) {
        const ids = Array.from({ length: PRUNE_CONFIRM_CAP }, (_, i) => `p${pass}-t${i}`);
        await runConfirmAndPrune(ids, makeCtx());
        spent = mockGetThread.mock.calls.length;
        if (spent >= PRUNE_CONFIRM_SESSION_CAP) break;
      }

      expect(spent).toBe(PRUNE_CONFIRM_SESSION_CAP);
    });

    it('an open thread is never asked about', async () => {
      await runConfirmAndPrune(['t1', 't2', 't3'], makeCtx({ isThreadOpen: (id) => id === 't2' }));

      expect(askedIds()).toEqual(['t1', 't3']);
    });
  });

  describe('ordering and the cooldown', () => {
    it('orders due second-confirmations, then never-checked, then least-recently-checked', async () => {
      // A hidden row from an earlier session, past the 24 h window: the only
      // shape that can actually finish, so it goes first — and it bypasses the
      // cooldown even though it was checked seconds ago.
      resetPruneSessionForTesting();
      mockQuarantine.seedHidden({
        threadId: 'due',
        conversationId: CONVERSATION,
        first404AtMs: NOW - 48 * HOUR_MS,
        lastCheckedAtMs: NOW - 1000,
      });
      mockQuarantine.seedChecked({
        threadId: 'old',
        conversationId: CONVERSATION,
        lastCheckedAtMs: NOW - 40 * HOUR_MS,
      });
      mockQuarantine.seedChecked({
        threadId: 'older',
        conversationId: CONVERSATION,
        lastCheckedAtMs: NOW - 50 * HOUR_MS,
      });

      await runConfirmAndPrune(['old', 'never', 'older', 'due'], makeCtx());

      expect(askedIds()).toEqual(['due', 'never', 'older', 'old']);
    });

    it('an id inside the 6 h cooldown is skipped', async () => {
      mockQuarantine.seedChecked({
        threadId: 'fresh',
        conversationId: CONVERSATION,
        lastCheckedAtMs: NOW - HOUR_MS,
      });

      await runConfirmAndPrune(['fresh', 'never'], makeCtx());

      expect(askedIds()).toEqual(['never']);
    });

    it('successive passes sample NEW ids', async () => {
      const ids = Array.from({ length: PRUNE_CONFIRM_CAP * 2 }, (_, i) => `t-${i}`);
      // 403 so nothing is confirmed and the candidate list stays whole — the
      // regression this guards is "every visit re-asks the same slice".
      armAnswers({ [CONTROL]: 'live' }, ANSWER_403());

      await runConfirmAndPrune(ids, makeCtx());
      const first = askedIds();
      mockGetThread.mockClear();
      await runConfirmAndPrune(ids, makeCtx());
      const second = askedIds();

      expect(first).toHaveLength(PRUNE_CONFIRM_CAP);
      expect(second).toHaveLength(PRUNE_CONFIRM_CAP);
      expect(second.filter((id) => first.includes(id))).toEqual([]);
    });
  });

  describe('the post-await re-check', () => {
    it('a stillValid change after an await ends the loop with no further writes', async () => {
      let valid = true;
      mockGetThread.mockImplementation(async (id) => {
        if (id === CONTROL) return threadBody(id);
        // The world moves during the very request whose outcome we are about
        // to record: that outcome must not be written either.
        valid = false;
        throw ANSWER_404();
      });

      const report = await runConfirmAndPrune(['t1', 't2', 't3'], makeCtx({ stillValid: () => valid }));

      expect(askedIds()).toEqual(['t1']);
      expect(report.confirmed404).toBe(0);
      expect(mockQuarantine.recordThreadCheck).not.toHaveBeenCalled();
    });

    it('a stillValid change before the loop stops it before the control', async () => {
      const report = await runConfirmAndPrune(['t1'], makeCtx({ stillValid: () => false }));

      expect(mockGetThread).not.toHaveBeenCalled();
      expect(report.candidates).toBe(0);
    });
  });

  describe('the report', () => {
    it('carries coverage counts and no ids in its telemetry fields', async () => {
      mockQuarantine.seedChecked({
        threadId: 'already',
        conversationId: CONVERSATION,
        lastCheckedAtMs: NOW - 40 * HOUR_MS,
      });

      const report = await runConfirmAndPrune(['already', 'never'], makeCtx());

      expect(report.coverageCachedIds).toBe(500);
      // Two distinct ids have a bookkeeping row once the pass is done.
      expect(report.coverageDistinctIds).toBe(2);
      expect(report.complete).toBe(true);
    });

    it('an empty candidate list issues no request and reports nothing', async () => {
      const report = await runConfirmAndPrune([], makeCtx());

      expect(mockGetThread).not.toHaveBeenCalled();
      expect(report.candidates).toBe(0);
      expect(mockQuarantine.getQuarantineFactsForIds).not.toHaveBeenCalled();
    });
  });
});
