/**
 * An in-memory stand-in for `threadQuarantineRepository`, for the prune ENGINE
 * suites (#923 §7).
 *
 * The engine's gates are statements about the TABLE — "the first 404 must come
 * from an earlier session", "COALESCE keeps the first clock", "a bookkeeping
 * row hides nothing" — so a per-function `jest.fn()` returning a fixture can
 * only ever prove that the engine called something. This fake keeps real rows
 * and re-implements the handful of semantics the engine depends on, which is
 * what makes "a second 404 in the same session does not delete" a test of the
 * gate rather than of a mock's return value.
 *
 * The semantics themselves are pinned against REAL SQLite in
 * `src/database/__tests__/repositories/threadQuarantineRepository.test.ts`;
 * this file must track that suite, and any divergence is a bug here.
 *
 * Usage — the thin-wrapper form, because a `jest.mock` factory is hoisted above
 * the `const` and must not dereference it until a test body runs:
 *
 * ```ts
 * const mockQuarantine = createFakeQuarantineTable();
 * jest.mock('../../database/repositories/threadQuarantineRepository', () => ({
 *   recordThreadCheck: (a: never) => mockQuarantine.recordThreadCheck(a),
 *   // …one wrapper per function the module under test imports
 * }));
 * ```
 */

export interface FakeQuarantineRow {
  threadId: string;
  conversationId: string;
  first404AtMs: number | null;
  lastCheckedAtMs: number;
  lastOutcome: string;
  confirmations: number;
}

export interface FakeQuarantineTable {
  /** The rows, for seeding and for asserting on what the engine wrote. */
  readonly rows: Map<string, FakeQuarantineRow>;
  /** A hidden row: an actual quarantine, as a previous session left it. */
  seedHidden(args: {
    threadId: string;
    conversationId: string;
    first404AtMs: number;
    lastCheckedAtMs?: number;
    confirmations?: number;
  }): void;
  /** A bookkeeping row: checked, hiding nothing. */
  seedChecked(args: {
    threadId: string;
    conversationId: string;
    lastCheckedAtMs: number;
    lastOutcome?: string;
  }): void;
  /** Drop every row and reset the call records. */
  reset(): void;

  // --- The repository surface, as jest mocks over the rows above. ---
  recordThreadCheck: jest.Mock;
  quarantineThread: jest.Mock;
  getQuarantineFactsForIds: jest.Mock;
  getDueForHardDelete: jest.Mock;
  unquarantineThreads: jest.Mock;
  /** The `dry-run` launch reversal: un-hides every row, keeps bookkeeping. */
  unhideAllQuarantined: jest.Mock;
  deleteQuarantineRows: jest.Mock;
  getQuarantineCheckedCount: jest.Mock;
  /** Set `false` to stage a table whose write cannot be persisted. */
  quarantineWritesSucceed: { value: boolean };
}

export function createFakeQuarantineTable(): FakeQuarantineTable {
  const rows = new Map<string, FakeQuarantineRow>();
  const quarantineWritesSucceed = { value: true };

  const recordThreadCheck = jest.fn(
    (args: {
      threadId: string;
      conversationId: string;
      outcome: string;
      nowMs: number;
    }) => {
      const existing = rows.get(args.threadId);
      if (existing) {
        // Touches NEITHER first_404_at_ms NOR confirmations: a check over a
        // hidden row must not un-hide it or count as a confirmation.
        existing.conversationId = args.conversationId;
        existing.lastCheckedAtMs = args.nowMs;
        existing.lastOutcome = args.outcome;
        return;
      }
      rows.set(args.threadId, {
        threadId: args.threadId,
        conversationId: args.conversationId,
        first404AtMs: null,
        lastCheckedAtMs: args.nowMs,
        lastOutcome: args.outcome,
        confirmations: 0,
      });
    },
  );

  const quarantineThread = jest.fn(
    (args: { threadId: string; conversationId: string; nowMs: number }): boolean => {
      if (!quarantineWritesSucceed.value) return false;
      const existing = rows.get(args.threadId);
      if (existing) {
        existing.conversationId = args.conversationId;
        // COALESCE: the age gate measures from the FIRST 404.
        existing.first404AtMs = existing.first404AtMs ?? args.nowMs;
        existing.lastCheckedAtMs = args.nowMs;
        existing.lastOutcome = '404';
        existing.confirmations += 1;
        return true;
      }
      rows.set(args.threadId, {
        threadId: args.threadId,
        conversationId: args.conversationId,
        first404AtMs: args.nowMs,
        lastCheckedAtMs: args.nowMs,
        lastOutcome: '404',
        confirmations: 1,
      });
      return true;
    },
  );

  const getQuarantineFactsForIds = jest.fn((ids: readonly string[]) => {
    const facts = new Map<
      string,
      {
        threadId: string;
        first404AtMs: number | null;
        lastCheckedAtMs: number;
        confirmations: number;
      }
    >();
    for (const id of ids) {
      const row = rows.get(id);
      // Absence IS the never-checked state and is never defaulted.
      if (row === undefined) continue;
      facts.set(id, {
        threadId: row.threadId,
        first404AtMs: row.first404AtMs,
        lastCheckedAtMs: row.lastCheckedAtMs,
        confirmations: row.confirmations,
      });
    }
    return facts;
  });

  const getDueForHardDelete = jest.fn(
    (args: { now: number; sessionStartedAt: number; minAgeMs: number }) => {
      // Fails CLOSED, like the real read: a zero or negative bound would make
      // every row due at once.
      if (
        !Number.isFinite(args.now) ||
        !Number.isFinite(args.sessionStartedAt) ||
        !Number.isFinite(args.minAgeMs) ||
        args.minAgeMs <= 0
      ) {
        return [];
      }
      return [...rows.values()]
        .filter((row) => row.first404AtMs !== null)
        .filter((row) => (row.first404AtMs as number) < args.sessionStartedAt)
        .filter((row) => (row.first404AtMs as number) <= args.now - args.minAgeMs)
        .sort((a, b) => (a.first404AtMs as number) - (b.first404AtMs as number))
        .map((row) => ({ ...row }));
    },
  );

  const unquarantineThreads = jest.fn((ids: readonly string[]): string[] => {
    const restored: string[] = [];
    for (const id of new Set(ids)) {
      const row = rows.get(id);
      if (row === undefined || row.first404AtMs === null) continue;
      row.first404AtMs = null;
      row.confirmations = 0;
      // `last_checked_at_ms` / `last_outcome` deliberately survive a restore.
      restored.push(id);
    }
    return restored;
  });

  // Every row, hidden or not: `first_404_at_ms` NULL and `confirmations` 0,
  // with `last_checked_at_ms` / `last_outcome` / `conversation_id` untouched —
  // the real statement's restricted WHERE is equivalent to rewriting them all.
  const unhideAllQuarantined = jest.fn((): void => {
    for (const row of rows.values()) {
      row.first404AtMs = null;
      row.confirmations = 0;
    }
  });

  const deleteQuarantineRows = jest.fn((ids: readonly string[]) => {
    for (const id of ids) rows.delete(id);
  });

  const getQuarantineCheckedCount = jest.fn(() => rows.size);

  return {
    rows,
    quarantineWritesSucceed,
    seedHidden: ({ threadId, conversationId, first404AtMs, lastCheckedAtMs, confirmations }) => {
      rows.set(threadId, {
        threadId,
        conversationId,
        first404AtMs,
        lastCheckedAtMs: lastCheckedAtMs ?? first404AtMs,
        lastOutcome: '404',
        confirmations: confirmations ?? 1,
      });
    },
    seedChecked: ({ threadId, conversationId, lastCheckedAtMs, lastOutcome }) => {
      rows.set(threadId, {
        threadId,
        conversationId,
        first404AtMs: null,
        lastCheckedAtMs,
        lastOutcome: lastOutcome ?? '200',
        confirmations: 0,
      });
    },
    reset: () => {
      rows.clear();
      quarantineWritesSucceed.value = true;
      for (const fn of [
        recordThreadCheck,
        quarantineThread,
        getQuarantineFactsForIds,
        getDueForHardDelete,
        unquarantineThreads,
        unhideAllQuarantined,
        deleteQuarantineRows,
        getQuarantineCheckedCount,
      ]) {
        fn.mockClear();
      }
    },
    recordThreadCheck,
    quarantineThread,
    getQuarantineFactsForIds,
    getDueForHardDelete,
    unquarantineThreads,
    unhideAllQuarantined,
    deleteQuarantineRows,
    getQuarantineCheckedCount,
  };
}
