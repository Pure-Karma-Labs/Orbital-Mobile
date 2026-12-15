/**
 * `threadQuarantineRepository` against a REAL SQLite database (#923 PR B2).
 *
 * This module is the last thing standing between a client-side inference and
 * the destruction of a member's content, and every gate it owns is a SQL
 * predicate: `COALESCE` keeping the FIRST 404, `first_404_at_ms IS NOT NULL`
 * separating a hidden row from a bookkeeping row, and the two bounds in
 * `getDueForHardDelete`. A mocked `executeSync` can only prove the strings were
 * emitted — it cannot prove that a second `quarantineThread` leaves the clock
 * alone, or that a boundary timestamp lands on the inclusive side. So this
 * suite execs the REAL `SQL` export of migration 012 on `node:sqlite` and
 * routes the repository's own statements into it, the way
 * `src/database/__tests__/migrations.ddl.test.ts` and the Meta-import suites do
 * (same SQLite series op-sqlite ships).
 *
 * The one thing the real DB cannot show is the absence of a query, which is
 * half of this module's hot-path contract ("an empty quarantine costs no
 * query"). That is asserted by counting the adapter `jest.fn()`'s calls.
 */

import { DatabaseSync } from 'node:sqlite';
import { closeDatabase } from '../../connection';
import { makeDb } from '../../testUtils/dbMockHelpers';
import { SQL as SQL_012 } from '../../migrations/012_thread_prune_quarantine';
import {
  clearQuarantine,
  deleteQuarantineRows,
  getDueForHardDelete,
  getQuarantineFactsForIds,
  getQuarantineCheckedCount,
  getQuarantinedIdSet,
  quarantineThread,
  recordThreadCheck,
  resetQuarantineCacheForTesting,
  unquarantineThreads,
} from '../../repositories/threadQuarantineRepository';

import type { QuarantineOutcome } from '../../repositories/threadQuarantineRepository';
import type { Scalar } from '@op-engineering/op-sqlite';

jest.mock('@op-engineering/op-sqlite', () => ({ open: jest.fn() }));

// ============================================================
// The harness
// ============================================================

/** What op-sqlite's `executeSync` returns, as `queryHelpers` reads it. */
interface SyncResult {
  rows: Record<string, Scalar>[];
  rowsAffected: number;
}

type Bindable = null | number | bigint | string | Uint8Array;

/** Statements `node:sqlite` will not prepare, or that return nothing. */
const DIRECT_EXEC = /^(BEGIN|COMMIT|ROLLBACK|PRAGMA)/i;

/** Statements whose answer is rows rather than a change count. */
const READ = /^(SELECT|WITH|EXPLAIN)/i;

function bindables(params?: unknown[]): Bindable[] {
  return (params ?? []).map((p) => (p === undefined ? null : (p as Bindable)));
}

function runSql(sqlite: DatabaseSync, sql: string, params?: unknown[]): SyncResult {
  const text = sql.trim();
  if (DIRECT_EXEC.test(text)) {
    sqlite.exec(text);
    return { rows: [], rowsAffected: 0 };
  }
  const statement = sqlite.prepare(text);
  if (READ.test(text)) {
    return {
      rows: statement.all(...bindables(params)) as unknown as Record<string, Scalar>[],
      rowsAffected: 0,
    };
  }
  const result = statement.run(...bindables(params));
  // `changes` is a BigInt on some node:sqlite builds; op-sqlite hands callers a
  // number, and `execute()` compares it as one.
  return { rows: [], rowsAffected: Number(result.changes) };
}

interface QuarantineDb {
  /** The underlying database, for seeding and for reading raw rows back. */
  readonly sqlite: DatabaseSync;
  /** Every statement the repository issued, in order. */
  readonly executeSync: jest.Mock;
}

/** Every DatabaseSync this file opened, closed in `afterEach`. */
const openedDbs: DatabaseSync[] = [];

/**
 * An in-memory database with migration 012 applied, wired into the op-sqlite
 * mock through `makeDb` so `src/database/connection` serves it.
 *
 * `migrated: false` stages the pre-012 device: the table simply is not there,
 * which is the only way to exercise the fail-open read for real.
 */
function openQuarantineDb(options: { migrated?: boolean } = {}): QuarantineDb {
  const sqlite = new DatabaseSync(':memory:');
  openedDbs.push(sqlite);
  if (options.migrated !== false) sqlite.exec(SQL_012);

  const executeSync = jest.fn((sql: string, params?: unknown[]) => runSql(sqlite, sql, params));
  makeDb(executeSync);
  return { sqlite, executeSync };
}

/** One row exactly as it sits on disk — the only hand-written SQL here. */
interface RawRow {
  thread_id: string;
  conversation_id: string;
  first_404_at_ms: number | null;
  last_checked_at_ms: number;
  last_outcome: string;
  confirmations: number;
}

function rawRow(db: QuarantineDb, threadId: string): RawRow | undefined {
  return db.sqlite
    .prepare('SELECT * FROM thread_prune_quarantine WHERE thread_id = ?')
    .get(threadId) as unknown as RawRow | undefined;
}

function rawCount(db: QuarantineDb, where = ''): number {
  return Number(
    db.sqlite.prepare(`SELECT COUNT(*) AS n FROM thread_prune_quarantine ${where}`).get()?.n ?? -1,
  );
}

/** Seed a hidden row WITHOUT the repository, so a read cannot be short-circuited. */
function seedHiddenRow(db: QuarantineDb, threadId: string, conversationId: string, at: number) {
  db.sqlite
    .prepare(
      `INSERT INTO thread_prune_quarantine
         (thread_id, conversation_id, first_404_at_ms, last_checked_at_ms, last_outcome, confirmations)
       VALUES (?, ?, ?, ?, '404', 1)`,
    )
    .run(threadId, conversationId, at, at);
}

/** The SQL text of every statement the repository has issued so far. */
function statements(db: QuarantineDb): string[] {
  return db.executeSync.mock.calls.map((call) => String(call[0]));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** A pinned "now". Every timestamp in this suite is derived from it. */
const NOW = 1_770_000_000_000;

/** More than `ID_CHUNK_SIZE` (200), so a chunking bug cannot hide. */
const MANY = Array.from({ length: 250 }, (_, i) => `t-${String(i).padStart(3, '0')}`);

describe('threadQuarantineRepository', () => {
  beforeEach(() => {
    // The hidden-id Set is module state and outlives a mocked DB.
    resetQuarantineCacheForTesting();
  });

  afterEach(() => {
    closeDatabase();
    for (const sqlite of openedDbs) sqlite.close();
    openedDbs.length = 0;
    jest.clearAllMocks();
  });

  describe('quarantineThread', () => {
    it('upsert is idempotent and bumps confirmations/last_checked_at', () => {
      const db = openQuarantineDb();

      expect(quarantineThread({ threadId: 't1', conversationId: 'c1', nowMs: NOW })).toBe(true);
      expect(quarantineThread({ threadId: 't1', conversationId: 'c1', nowMs: NOW + 60_000 })).toBe(
        true,
      );

      expect(rawCount(db)).toBe(1);
      const row = rawRow(db, 't1');
      // COALESCE: the 24 h age gate measures from the FIRST 404, so a later
      // confirmation must not restart that clock.
      expect(row?.first_404_at_ms).toBe(NOW);
      expect(row?.confirmations).toBe(2);
      expect(row?.last_checked_at_ms).toBe(NOW + 60_000);
      expect(row?.last_outcome).toBe('404');
      expect(getQuarantinedIdSet().has('t1')).toBe(true);
    });

    it('a non-finite nowMs is refused', () => {
      const db = openQuarantineDb();

      expect(quarantineThread({ threadId: 't1', conversationId: 'c1', nowMs: NaN })).toBe(false);
      expect(
        quarantineThread({
          threadId: 't2',
          conversationId: 'c1',
          nowMs: Number.POSITIVE_INFINITY,
        }),
      ).toBe(false);

      expect(rawCount(db)).toBe(0);
      expect(getQuarantinedIdSet().size).toBe(0);
      // Same guard on the bookkeeping write: a row with a NaN
      // last_checked_at_ms would poison the cooldown ordering.
      recordThreadCheck({ threadId: 't3', conversationId: 'c1', outcome: '404', nowMs: NaN });
      expect(rawCount(db)).toBe(0);
    });
  });

  describe('getDueForHardDelete', () => {
    it('honours the age and session bounds', () => {
      const db = openQuarantineDb();
      const old404 = NOW - DAY_MS - 1;
      quarantineThread({ threadId: 't-fresh', conversationId: 'c1', nowMs: NOW });
      quarantineThread({ threadId: 't-inside', conversationId: 'c1', nowMs: NOW - DAY_MS + 1 });
      quarantineThread({ threadId: 't-edge', conversationId: 'c2', nowMs: NOW - DAY_MS });
      quarantineThread({ threadId: 't-old', conversationId: 'c3', nowMs: old404 });
      expect(rawCount(db)).toBe(4);

      // sessionStartedAt after every 404, so only the age bound can reject:
      // exactly `now - 24h` is due (`<=`), one ms later is not.
      const due = getDueForHardDelete({ now: NOW, sessionStartedAt: NOW + 1, minAgeMs: DAY_MS });
      expect(due.map((r) => r.threadId)).toEqual(['t-old', 't-edge']);
      expect(due[0]).toEqual({
        threadId: 't-old',
        conversationId: 'c3',
        first404AtMs: old404,
        lastCheckedAtMs: old404,
        lastOutcome: '404',
        confirmations: 1,
      });

      // Session bound: t-edge's 404 is not strictly older than this session's
      // start, so it drops out even though its age qualifies.
      expect(
        getDueForHardDelete({
          now: NOW,
          sessionStartedAt: NOW - DAY_MS,
          minAgeMs: DAY_MS,
        }).map((r) => r.threadId),
      ).toEqual(['t-old']);

      // sessionStartedAt at/below t-old's own 404: the 404 was seen in THIS
      // session, so nothing may be destroyed.
      expect(getDueForHardDelete({ now: NOW, sessionStartedAt: old404, minAgeMs: DAY_MS })).toEqual(
        [],
      );
      expect(
        getDueForHardDelete({ now: NOW, sessionStartedAt: old404 - 1, minAgeMs: DAY_MS }),
      ).toEqual([]);
    });

    it('a non-positive or non-finite bound makes nothing due', () => {
      const db = openQuarantineDb();
      quarantineThread({ threadId: 't-ancient', conversationId: 'c1', nowMs: NOW - 30 * DAY_MS });
      expect(rawCount(db, 'WHERE first_404_at_ms IS NOT NULL')).toBe(1);

      const session = NOW - DAY_MS;
      // Fail CLOSED here: a zero or negative age bound would make every
      // quarantined row due at once, the exact mistake the gate prevents.
      expect(getDueForHardDelete({ now: NOW, sessionStartedAt: session, minAgeMs: 0 })).toEqual([]);
      expect(getDueForHardDelete({ now: NOW, sessionStartedAt: session, minAgeMs: -1 })).toEqual(
        [],
      );
      expect(getDueForHardDelete({ now: NOW, sessionStartedAt: session, minAgeMs: NaN })).toEqual(
        [],
      );
      expect(
        getDueForHardDelete({ now: NaN, sessionStartedAt: session, minAgeMs: DAY_MS }),
      ).toEqual([]);
      expect(getDueForHardDelete({ now: NOW, sessionStartedAt: NaN, minAgeMs: DAY_MS })).toEqual(
        [],
      );

      // The bound itself was the only thing wrong: a sane call still sees it.
      expect(
        getDueForHardDelete({ now: NOW, sessionStartedAt: session, minAgeMs: DAY_MS }).map(
          (r) => r.threadId,
        ),
      ).toEqual(['t-ancient']);
    });

    it('maps an outcome the vocabulary does not know to "other"', () => {
      // Migration 012 deliberately carries no CHECK constraint, so a future
      // build's outcome word can be read back by an older one; the gate reads
      // the timestamps, never this column.
      const db = openQuarantineDb();
      const at = NOW - 2 * DAY_MS;
      seedHiddenRow(db, 't1', 'c1', at);
      db.sqlite.prepare('UPDATE thread_prune_quarantine SET last_outcome = ?').run('410-gone');

      const due = getDueForHardDelete({ now: NOW, sessionStartedAt: NOW, minAgeMs: DAY_MS });

      expect(due).toHaveLength(1);
      expect(due[0].lastOutcome).toBe('other');
    });
  });

  describe('recordThreadCheck', () => {
    it('a bookkeeping row hides nothing', () => {
      const db = openQuarantineDb();
      const outcomes: QuarantineOutcome[] = ['404', '200', 'other'];
      outcomes.forEach((outcome, i) => {
        recordThreadCheck({
          threadId: `book-${i}`,
          conversationId: 'c1',
          outcome,
          nowMs: NOW + i,
        });
      });

      outcomes.forEach((outcome, i) => {
        const row = rawRow(db, `book-${i}`);
        // Even outcome '404' hides nothing: hiding has one entry point.
        expect(row?.first_404_at_ms).toBeNull();
        expect(row?.last_outcome).toBe(outcome);
        expect(row?.last_checked_at_ms).toBe(NOW + i);
        expect(row?.confirmations).toBe(0);
      });

      expect(getQuarantinedIdSet().size).toBe(0);
      expect(
        getDueForHardDelete({
          now: NOW + 30 * DAY_MS,
          sessionStartedAt: NOW + 29 * DAY_MS,
          minAgeMs: DAY_MS,
        }),
      ).toEqual([]);
      // Every row counts towards coverage — that is the dry-run denominator.
      expect(getQuarantineCheckedCount()).toBe(3);
    });

    it('a bookkeeping check over a hidden row neither un-hides it nor confirms it', () => {
      const db = openQuarantineDb();
      quarantineThread({ threadId: 't1', conversationId: 'c1', nowMs: NOW });

      recordThreadCheck({
        threadId: 't1',
        conversationId: 'c1',
        outcome: '200',
        nowMs: NOW + 60_000,
      });

      const row = rawRow(db, 't1');
      expect(row?.first_404_at_ms).toBe(NOW);
      expect(row?.confirmations).toBe(1);
      expect(row?.last_outcome).toBe('200');
      expect(row?.last_checked_at_ms).toBe(NOW + 60_000);
      expect(getQuarantinedIdSet().has('t1')).toBe(true);
    });
  });

  describe('getQuarantinedIdSet', () => {
    it('is chunk-safe', () => {
      const db = openQuarantineDb();
      for (const id of MANY) {
        expect(quarantineThread({ threadId: id, conversationId: 'c1', nowMs: NOW })).toBe(true);
      }

      // Reload from the table rather than trusting the incremental adds, so the
      // SELECT is what is under test.
      resetQuarantineCacheForTesting();
      db.executeSync.mockClear();
      const hidden = getQuarantinedIdSet();

      expect(hidden.size).toBe(MANY.length);
      expect(MANY.every((id) => hidden.has(id))).toBe(true);
      // One unparameterised full-table SELECT: an `IN (…)` of hidden ids would
      // have needed chunking, and a bug there would un-hide a silent slice.
      expect(db.executeSync.mock.calls).toHaveLength(1);
      expect(statements(db)[0]).toContain('FROM thread_prune_quarantine');
      expect(db.executeSync.mock.calls[0][1]).toBeUndefined();
    });

    it('the exclusion read fails open when the table is missing', () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const db = openQuarantineDb({ migrated: false });

        expect(getQuarantinedIdSet().size).toBe(0);

        db.executeSync.mockClear();
        // The empty result is cached: a broken DB must not be re-queried on
        // every list read.
        expect(getQuarantinedIdSet().size).toBe(0);
        expect(db.executeSync.mock.calls).toHaveLength(0);
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('unquarantineThreads', () => {
    it('an empty quarantine costs no query on unquarantine', () => {
      const db = openQuarantineDb();
      expect(getQuarantinedIdSet().size).toBe(0);

      db.executeSync.mockClear();
      expect(unquarantineThreads(['t1', 't2'])).toEqual([]);
      // The hot path (the page-apply loop) pays a Set.size check, not SQL.
      expect(db.executeSync.mock.calls).toHaveLength(0);
    });

    it('returns only the ids that were actually hidden', () => {
      const db = openQuarantineDb();
      quarantineThread({ threadId: 't1', conversationId: 'c1', nowMs: NOW });
      quarantineThread({ threadId: 't2', conversationId: 'c1', nowMs: NOW });
      recordThreadCheck({ threadId: 'book', conversationId: 'c1', outcome: '200', nowMs: NOW });

      expect(unquarantineThreads(['t1', 't2', 'never-seen', 'book'])).toEqual(['t1', 't2']);

      for (const id of ['t1', 't2']) {
        const row = rawRow(db, id);
        expect(row?.first_404_at_ms).toBeNull();
        expect(row?.confirmations).toBe(0);
        // The cooldown and the coverage count survive a restore.
        expect(row?.last_checked_at_ms).toBe(NOW);
        expect(row?.last_outcome).toBe('404');
      }
      expect(getQuarantinedIdSet().size).toBe(0);
      expect(getQuarantineCheckedCount()).toBe(3);
    });

    it('chunks a restore of more ids than one statement can bind', () => {
      const db = openQuarantineDb();
      for (const id of MANY) {
        quarantineThread({ threadId: id, conversationId: 'c1', nowMs: NOW });
      }
      expect(getQuarantinedIdSet().size).toBe(MANY.length);

      db.executeSync.mockClear();
      expect(unquarantineThreads(MANY)).toEqual(MANY);

      const updates = db.executeSync.mock.calls;
      expect(updates).toHaveLength(2);
      expect(statements(db).every((sql) => sql.includes('UPDATE thread_prune_quarantine'))).toBe(
        true,
      );
      expect(updates[0][1]).toHaveLength(200);
      expect(updates[1][1]).toHaveLength(50);
      expect(rawCount(db, 'WHERE first_404_at_ms IS NOT NULL')).toBe(0);
      expect(getQuarantinedIdSet().size).toBe(0);
    });
  });

  describe('clearQuarantine', () => {
    it('with no argument empties the table and the Set', () => {
      const db = openQuarantineDb();
      quarantineThread({ threadId: 't1', conversationId: 'c1', nowMs: NOW });
      quarantineThread({ threadId: 't2', conversationId: 'c2', nowMs: NOW });
      expect(getQuarantinedIdSet().size).toBe(2);

      clearQuarantine();

      expect(rawCount(db)).toBe(0);
      expect(getQuarantinedIdSet().size).toBe(0);
      expect(getQuarantineCheckedCount()).toBe(0);
    });

    it('with a conversationId deletes only that conversation and leaves the rest hidden', () => {
      const db = openQuarantineDb();
      quarantineThread({ threadId: 't1', conversationId: 'c1', nowMs: NOW });
      quarantineThread({ threadId: 't2', conversationId: 'c2', nowMs: NOW });
      expect(getQuarantinedIdSet().size).toBe(2);

      clearQuarantine('c1');

      expect(rawRow(db, 't1')).toBeUndefined();
      expect(rawRow(db, 't2')?.first_404_at_ms).toBe(NOW);
      // Which ids went is not known to the module, so the Set is reloaded.
      const hidden = getQuarantinedIdSet();
      expect(hidden.has('t1')).toBe(false);
      expect(hidden.has('t2')).toBe(true);
      expect(getQuarantineCheckedCount()).toBe(1);
    });
  });

  describe('getQuarantineFactsForIds', () => {
    it('returns a row per checked id and omits the never-checked ones', () => {
      openQuarantineDb();
      recordThreadCheck({ threadId: 't1', conversationId: 'c1', outcome: '200', nowMs: NOW });
      quarantineThread({ threadId: 't2', conversationId: 'c1', nowMs: NOW - DAY_MS });
      quarantineThread({ threadId: 't2', conversationId: 'c1', nowMs: NOW });

      const facts = getQuarantineFactsForIds(['t1', 't2', 'never-checked']);

      expect([...facts.keys()].sort()).toEqual(['t1', 't2']);
      // A bookkeeping row: checked, hiding nothing, never confirmed.
      expect(facts.get('t1')).toEqual({
        threadId: 't1',
        first404AtMs: null,
        lastCheckedAtMs: NOW,
        confirmations: 0,
      });
      // A hidden row keeps its FIRST 404 and carries the second confirmation.
      expect(facts.get('t2')).toEqual({
        threadId: 't2',
        first404AtMs: NOW - DAY_MS,
        lastCheckedAtMs: NOW,
        confirmations: 2,
      });
      // Absence is the "never checked" state and must not be defaulted.
      expect(facts.has('never-checked')).toBe(false);
    });

    it('chunks a read of more ids than one statement can bind', () => {
      const db = openQuarantineDb();
      for (const id of MANY) {
        recordThreadCheck({ threadId: id, conversationId: 'c1', outcome: 'other', nowMs: NOW });
      }
      db.executeSync.mockClear();

      const facts = getQuarantineFactsForIds(MANY);

      expect(facts.size).toBe(MANY.length);
      const reads = statements(db).filter((s) => s.includes('FROM thread_prune_quarantine'));
      expect(reads.length).toBe(2);
    });

    it('fails open to an empty Map when the table is missing', () => {
      openQuarantineDb({ migrated: false });

      expect(getQuarantineFactsForIds(['t1']).size).toBe(0);
    });

    it('issues no statement for an empty id list', () => {
      const db = openQuarantineDb();
      db.executeSync.mockClear();

      expect(getQuarantineFactsForIds([]).size).toBe(0);
      expect(db.executeSync).not.toHaveBeenCalled();
    });
  });

  describe('deleteQuarantineRows', () => {
    it('deletes only the named ids and drops them from the Set', () => {
      const db = openQuarantineDb();
      quarantineThread({ threadId: 't1', conversationId: 'c1', nowMs: NOW });
      quarantineThread({ threadId: 't2', conversationId: 'c1', nowMs: NOW });
      recordThreadCheck({ threadId: 't3', conversationId: 'c1', outcome: '200', nowMs: NOW });
      expect(getQuarantinedIdSet().size).toBe(2);

      deleteQuarantineRows(['t1']);

      expect(rawRow(db, 't1')).toBeUndefined();
      // The other orbit members keep their evidence and their bookkeeping.
      expect(rawRow(db, 't2')?.first_404_at_ms).toBe(NOW);
      expect(rawRow(db, 't3')).toBeDefined();
      const hidden = getQuarantinedIdSet();
      expect(hidden.has('t1')).toBe(false);
      expect(hidden.has('t2')).toBe(true);
    });

    it('chunks a delete of more ids than one statement can bind', () => {
      const db = openQuarantineDb();
      for (const id of MANY) {
        quarantineThread({ threadId: id, conversationId: 'c1', nowMs: NOW });
      }
      db.executeSync.mockClear();

      deleteQuarantineRows(MANY);

      expect(rawCount(db)).toBe(0);
      expect(statements(db).filter((s) => s.startsWith('DELETE')).length).toBe(2);
    });

    it('issues no statement for an empty id list', () => {
      const db = openQuarantineDb();
      db.executeSync.mockClear();

      deleteQuarantineRows([]);

      expect(db.executeSync).not.toHaveBeenCalled();
    });
  });

  describe('without an initialized database', () => {
    it('every entry point is inert', () => {
      expect(getQuarantinedIdSet().size).toBe(0);
      expect(quarantineThread({ threadId: 't1', conversationId: 'c1', nowMs: NOW })).toBe(false);
      expect(() =>
        recordThreadCheck({ threadId: 't1', conversationId: 'c1', outcome: '404', nowMs: NOW }),
      ).not.toThrow();
      expect(() => clearQuarantine()).not.toThrow();
      expect(() => clearQuarantine('c1')).not.toThrow();
      expect(
        getDueForHardDelete({ now: NOW, sessionStartedAt: NOW - DAY_MS, minAgeMs: DAY_MS }),
      ).toEqual([]);
      expect(getQuarantineCheckedCount()).toBe(0);
      expect(getQuarantineFactsForIds(['t1']).size).toBe(0);
      expect(() => deleteQuarantineRows(['t1'])).not.toThrow();
    });

    it('does not cache the empty Set it returns before bootstrap', () => {
      expect(getQuarantinedIdSet().size).toBe(0);

      // Seeded raw, so only a real post-bootstrap SELECT can find it.
      const db = openQuarantineDb();
      seedHiddenRow(db, 't1', 'c1', NOW);

      expect([...getQuarantinedIdSet()]).toEqual(['t1']);
    });
  });
});
