import { open } from '@op-engineering/op-sqlite';
import type { DB } from '@op-engineering/op-sqlite';
import { closeDatabase, resetDatabaseForTesting } from '../connection';
import { runMigrations } from '../migrations';

jest.mock('@op-engineering/op-sqlite', () => ({
  open: jest.fn(() => ({
    executeSync: jest.fn(() => ({ rows: [], rowsAffected: 0 })),
    close: jest.fn(),
  })),
}));

const mockOpen = open as jest.MockedFunction<typeof open>;

function makeDb(executeSync: jest.Mock) {
  const mockDb = { executeSync, close: jest.fn() };
  mockOpen.mockReturnValueOnce(mockDb as unknown as DB);
  resetDatabaseForTesting();
  return mockDb;
}

describe('runMigrations', () => {
  afterEach(() => {
    closeDatabase();
    jest.clearAllMocks();
  });

  it('runs pending migration and wraps it in a transaction when user_version is 0', () => {
    const executeSync = jest.fn((sql: string) => {
      if (sql === 'PRAGMA user_version') {
        return { rows: [{ user_version: 0 }], rowsAffected: 0 };
      }
      return { rows: [], rowsAffected: 0 };
    });
    makeDb(executeSync);
    runMigrations();

    const sqls = (executeSync.mock.calls as unknown as [string][]).map(
      ([sql]) => sql,
    );
    expect(sqls).toContain('BEGIN TRANSACTION');
    expect(sqls).toContain('COMMIT');
  });

  it('sets user_version to 1 after running migration 001', () => {
    const appliedPragmas: string[] = [];
    const executeSync = jest.fn((sql: string) => {
      if (sql === 'PRAGMA user_version') {
        return { rows: [{ user_version: 0 }], rowsAffected: 0 };
      }
      if (sql.startsWith('PRAGMA user_version =')) {
        appliedPragmas.push(sql);
      }
      return { rows: [], rowsAffected: 0 };
    });
    makeDb(executeSync);
    runMigrations();
    expect(appliedPragmas).toContain('PRAGMA user_version = 1');
  });

  it('skips migration that has already been applied', () => {
    const executeSync = jest.fn((sql: string) => {
      if (sql === 'PRAGMA user_version') {
        // The CURRENT head version: this case is "nothing left to run", so it
        // has to move with every new migration.
        return { rows: [{ user_version: 12 }], rowsAffected: 0 };
      }
      return { rows: [], rowsAffected: 0 };
    });
    makeDb(executeSync);
    runMigrations();

    const sqls = (executeSync.mock.calls as unknown as [string][]).map(
      ([sql]) => sql,
    );
    expect(sqls).not.toContain('BEGIN TRANSACTION');
    expect(sqls).not.toContain('COMMIT');
  });

  it('runs v7 migration adding archive_confirmed column', () => {
    const executeSync = jest.fn((sql: string) => {
      if (sql === 'PRAGMA user_version') {
        return { rows: [{ user_version: 6 }], rowsAffected: 0 };
      }
      return { rows: [], rowsAffected: 0 };
    });
    makeDb(executeSync);
    runMigrations();

    const sqls = (executeSync.mock.calls as unknown as [string][]).map(
      ([sql]) => sql,
    );
    // V7 SQL runs and contains the archive_confirmed column
    const v7Sql = sqls.find((s) => s.includes('archive_confirmed'));
    expect(v7Sql).toBeDefined();
    expect(v7Sql).toContain('ALTER TABLE orbital_media ADD COLUMN archive_confirmed');
    expect(v7Sql).toContain('INTEGER NOT NULL DEFAULT 0');
    // user_version set to 7
    expect(sqls).toContain('PRAGMA user_version = 7');
    // V7 does NOT disable foreign keys (no disableForeignKeys flag)
    // Only one FK disable pair for the already-applied v4 migration is possible,
    // but since v6 was already applied, no FK disable should occur
    const fkOffCount = sqls.filter((s) => s === 'PRAGMA foreign_keys = OFF').length;
    expect(fkOffCount).toBe(0);
  });

  it('runs v8 migration dropping dead media sync tables', () => {
    const executeSync = jest.fn((sql: string) => {
      if (sql === 'PRAGMA user_version') {
        return { rows: [{ user_version: 7 }], rowsAffected: 0 };
      }
      return { rows: [], rowsAffected: 0 };
    });
    makeDb(executeSync);
    runMigrations();

    const sqls = (executeSync.mock.calls as unknown as [string][]).map(
      ([sql]) => sql,
    );
    // V8 SQL drops both media sync tables
    const v8Sql = sqls.find((s) => s.includes('orbital_media_sync_requests'));
    expect(v8Sql).toBeDefined();
    expect(v8Sql).toContain('DROP TABLE IF EXISTS orbital_media_sync_requests');
    expect(v8Sql).toContain('DROP TABLE IF EXISTS orbital_media_sync_pending_uploads');
    // user_version set to 8
    expect(sqls).toContain('PRAGMA user_version = 8');
    // V8 does NOT disable foreign keys (no disableForeignKeys flag)
    const fkOffCount = sqls.filter((s) => s === 'PRAGMA foreign_keys = OFF').length;
    expect(fkOffCount).toBe(0);
  });

  it('runs v9 migration creating the Meta import tables', () => {
    const executeSync = jest.fn((sql: string) => {
      if (sql === 'PRAGMA user_version') {
        return { rows: [{ user_version: 8 }], rowsAffected: 0 };
      }
      return { rows: [], rowsAffected: 0 };
    });
    makeDb(executeSync);
    runMigrations();

    const sqls = (executeSync.mock.calls as unknown as [string][]).map(([sql]) => sql);
    const v9Sql = sqls.find((s) => s.includes('CREATE TABLE import_jobs'));
    expect(v9Sql).toBeDefined();

    // All three tables
    expect(v9Sql).toContain('CREATE TABLE import_jobs');
    expect(v9Sql).toContain('CREATE TABLE import_items');
    expect(v9Sql).toContain('CREATE TABLE import_item_media');

    // The partial UNIQUE index that is the parse-time dedup (#924 import_key)
    expect(v9Sql).toContain(
      'CREATE UNIQUE INDEX idx_import_items_job_key ON import_items (job_id, import_key)',
    );
    expect(v9Sql).toContain('WHERE import_key IS NOT NULL');

    // Two-level cascade: job -> items -> media
    expect(v9Sql).toContain('REFERENCES import_jobs(id) ON DELETE CASCADE');
    expect(v9Sql).toContain('REFERENCES import_items(id) ON DELETE CASCADE');

    // key_fingerprint is NOT NULL from creation (resume compares it on every
    // transition, so a `ready` job's keys always carry their generation stamp)
    expect(v9Sql).toMatch(/key_fingerprint\s+TEXT\s+NOT NULL/);

    // user_version set to 9
    expect(sqls).toContain('PRAGMA user_version = 9');

    // 009 only CREATEs — no table rebuild, so no FK toggle
    const fkOffCount = sqls.filter((s) => s === 'PRAGMA foreign_keys = OFF').length;
    expect(fkOffCount).toBe(0);
  });

  it('runs v10 migration adding the thread import-display columns', () => {
    const executeSync = jest.fn((sql: string) => {
      if (sql === 'PRAGMA user_version') {
        return { rows: [{ user_version: 9 }], rowsAffected: 0 };
      }
      return { rows: [], rowsAffected: 0 };
    });
    makeDb(executeSync);
    runMigrations();

    const sqls = (executeSync.mock.calls as unknown as [string][]).map(([sql]) => sql);
    const v10Sql = sqls.find((s) => s.includes('is_import'));
    expect(v10Sql).toBeDefined();

    expect(v10Sql).toContain(
      'ALTER TABLE orbital_threads ADD COLUMN is_import INTEGER NOT NULL DEFAULT 0',
    );
    expect(v10Sql).toContain('ALTER TABLE orbital_threads ADD COLUMN import_source TEXT');
    expect(v10Sql).toContain('ALTER TABLE orbital_threads ADD COLUMN media_count INTEGER');

    // No import_id and no date column — the client reads neither (#927).
    expect(v10Sql).not.toMatch(/import_id|original_created_at/);

    expect(sqls).toContain('PRAGMA user_version = 10');

    // ADD COLUMN only: no table rebuild, so no FK toggle and the 005 FTS
    // triggers on orbital_threads are left standing.
    const fkOffCount = sqls.filter((s) => s === 'PRAGMA foreign_keys = OFF').length;
    expect(fkOffCount).toBe(0);
    expect(v10Sql).not.toMatch(/CREATE TABLE|DROP TABLE|RENAME TO/);
  });

  it('runs v11 migration re-keying both FTS5 tables on the parent rowid (#923)', () => {
    const executeSync = jest.fn((sql: string) => {
      if (sql === 'PRAGMA user_version') {
        return { rows: [{ user_version: 10 }], rowsAffected: 0 };
      }
      return { rows: [], rowsAffected: 0 };
    });
    makeDb(executeSync);
    runMigrations();

    const sqls = (executeSync.mock.calls as unknown as [string][]).map(([sql]) => sql);
    const v11Sql = sqls.find((s) => s.includes('DROP TRIGGER IF EXISTS thread_fts_ai'));
    expect(v11Sql).toBeDefined();

    // All six 005 triggers are dropped BY NAME — a trigger left standing would
    // keep writing FTS rows keyed the old way.
    for (const trigger of [
      'thread_fts_ai',
      'thread_fts_au',
      'thread_fts_ad',
      'reply_fts_ai',
      'reply_fts_au',
      'reply_fts_ad',
    ]) {
      expect(v11Sql).toContain(`DROP TRIGGER IF EXISTS ${trigger};`);
      expect(v11Sql).toContain(`CREATE TRIGGER ${trigger} `);
    }
    // Exactly six triggers exist afterwards — the same six names 005 created.
    expect(v11Sql!.match(/CREATE TRIGGER /g)).toHaveLength(6);

    // Both virtual tables are dropped and recreated (the rebuild below needs
    // an empty table, and rowids on an existing FTS table cannot be rewritten).
    expect(v11Sql).toContain('DROP TABLE IF EXISTS thread_fts;');
    expect(v11Sql).toContain('DROP TABLE IF EXISTS reply_fts;');
    expect(v11Sql).toContain('CREATE VIRTUAL TABLE thread_fts USING fts5(');
    expect(v11Sql).toContain('CREATE VIRTUAL TABLE reply_fts USING fts5(');

    // THE invariant: an FTS row's rowid IS its parent row's rowid.
    // DELETE triggers key on old.rowid (the whole point of 011 — the 005 form
    // deleted by an UNINDEXED column, a full FTS scan per row).
    expect(v11Sql).toMatch(
      /CREATE TRIGGER thread_fts_ad AFTER DELETE ON orbital_threads BEGIN\s+DELETE FROM thread_fts WHERE rowid = old\.rowid;/,
    );
    expect(v11Sql).toMatch(
      /CREATE TRIGGER reply_fts_ad AFTER DELETE ON orbital_replies BEGIN\s+DELETE FROM reply_fts WHERE rowid = old\.rowid;/,
    );
    // _ai and _au both delete by new.rowid FIRST (orphan tolerance: a stray row
    // at that rowid would otherwise fail the insert and abort the parent write),
    // then re-insert AT that rowid. Four triggers, four unconditional deletes.
    expect(v11Sql).toContain('DELETE FROM thread_fts WHERE rowid = new.rowid;');
    expect(v11Sql).toContain('DELETE FROM reply_fts WHERE rowid = new.rowid;');
    expect(v11Sql!.match(/WHERE rowid = new\.rowid;/g)).toHaveLength(4);
    expect(v11Sql!.match(/WHERE rowid = old\.rowid;/g)).toHaveLength(2);
    // Every insert names rowid as the first column and binds the parent's rowid.
    expect(v11Sql).toContain(
      'INSERT INTO thread_fts(rowid, thread_id, conversation_id, title, body, author_username)',
    );
    expect(v11Sql).toContain(
      'INSERT INTO reply_fts(rowid, reply_id, thread_id, conversation_id, body, author_username)',
    );
    expect(v11Sql).toContain('SELECT new.rowid, new.id,');
    // Counted, not just present: with `includes` alone, one trigger could quietly
    // drop `rowid` from its column list and the assertion above would still be
    // satisfied by the other trigger and the rebuild. Three inserts per table
    // (_ai, _au, rebuild) and four trigger-side SELECTs bind the parent rowid.
    expect(v11Sql!.match(/INSERT INTO thread_fts\(rowid,/g)).toHaveLength(3);
    expect(v11Sql!.match(/INSERT INTO reply_fts\(rowid,/g)).toHaveLength(3);
    expect(v11Sql!.match(/SELECT new\.rowid, new\.id,/g)).toHaveLength(4);

    // Both tables are rebuilt from the source rows, which also collapses every
    // duplicate the pre-011 REPLACE path accumulated.
    expect(v11Sql).toMatch(
      /INSERT INTO thread_fts\(rowid,[^)]*\)\s*\n\s*SELECT rowid, id, conversation_id, title, body, author_username\s*\n\s*FROM orbital_threads WHERE body IS NOT NULL;/,
    );
    expect(v11Sql).toMatch(
      /FROM orbital_replies r\s*\n\s*JOIN orbital_threads t ON r\.thread_id = t\.id/,
    );

    expect(sqls).toContain('PRAGMA user_version = 11');

    // 011 rewrites DERIVED content only: no parent table is rebuilt, so the
    // runner must not toggle foreign keys. The DROP/CREATE TABLE assertions are
    // scoped to the orbital_ tables, since 011 legitimately drops thread_fts.
    const fkOffCount = sqls.filter((s) => s === 'PRAGMA foreign_keys = OFF').length;
    expect(fkOffCount).toBe(0);
    expect(v11Sql).not.toMatch(/CREATE TABLE orbital_|DROP TABLE orbital_|RENAME TO/);
  });

  it('migration 009 persists no sourceItemId (plaintext-class, #921/#925)', () => {
    const executeSync = jest.fn((sql: string) => {
      if (sql === 'PRAGMA user_version') {
        return { rows: [{ user_version: 8 }], rowsAffected: 0 };
      }
      return { rows: [], rowsAffected: 0 };
    });
    makeDb(executeSync);
    runMigrations();

    const sqls = (executeSync.mock.calls as unknown as [string][]).map(([sql]) => sql);
    const v9Sql = sqls.find((s) => s.includes('CREATE TABLE import_jobs'));
    expect(v9Sql).toBeDefined();
    // Non-vacuous: the SQL above IS the table that would carry such a column.
    expect(v9Sql).toContain('CREATE TABLE import_items');
    expect(v9Sql).not.toMatch(/source_item_id|sourceItemId/);
  });

  it('disables foreign keys around V3 migration (table rebuild)', () => {
    const executeSync = jest.fn((sql: string) => {
      if (sql === 'PRAGMA user_version') {
        return { rows: [{ user_version: 2 }], rowsAffected: 0 };
      }
      return { rows: [], rowsAffected: 0 };
    });
    makeDb(executeSync);
    runMigrations();

    const sqls = (executeSync.mock.calls as unknown as [string][]).map(
      ([sql]) => sql,
    );

    const fkOff = sqls.indexOf('PRAGMA foreign_keys = OFF');
    const fkOn = sqls.lastIndexOf('PRAGMA foreign_keys = ON');
    const fkCheck = sqls.lastIndexOf('PRAGMA foreign_key_check');
    const v3Version = sqls.indexOf('PRAGMA user_version = 3');

    expect(fkOff).toBeGreaterThanOrEqual(0);
    expect(fkOn).toBeGreaterThan(v3Version);
    expect(fkCheck).toBeGreaterThan(fkOn);
    expect(v3Version).toBeGreaterThan(fkOff);
  });

  it('rolls back and rethrows on migration error', () => {
    const executeSync = jest.fn((sql: string) => {
      if (sql === 'PRAGMA user_version') {
        return { rows: [{ user_version: 0 }], rowsAffected: 0 };
      }
      if (sql.startsWith('PRAGMA user_version =')) {
        throw new Error('disk I/O error');
      }
      return { rows: [], rowsAffected: 0 };
    });
    makeDb(executeSync);
    expect(() => runMigrations()).toThrow('disk I/O error');

    const sqls = (executeSync.mock.calls as unknown as [string][]).map(
      ([sql]) => sql,
    );
    expect(sqls).toContain('ROLLBACK');
  });

  it('rethrows the ORIGINAL error when the ROLLBACK also throws', () => {
    // SQLite rolls some failures back on its own, after which ROLLBACK throws
    // "cannot rollback - no transaction is active". If that artifact replaced
    // the migration error, a bricked launch would reach Sentry with no
    // diagnosis at all — so the runner swallows it and rethrows the original.
    const executeSync = jest.fn((sql: string) => {
      if (sql === 'PRAGMA user_version') {
        return { rows: [{ user_version: 0 }], rowsAffected: 0 };
      }
      if (sql === 'ROLLBACK') {
        throw new Error('cannot rollback - no transaction is active');
      }
      if (sql === 'BEGIN TRANSACTION' || sql === 'COMMIT' || sql.startsWith('PRAGMA')) {
        return { rows: [], rowsAffected: 0 };
      }
      // Anything else is the migration SQL itself.
      throw new Error('no such column: body');
    });
    makeDb(executeSync);

    let caught: unknown;
    try {
      runMigrations();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('no such column: body');
    expect((caught as Error).message).not.toContain('cannot rollback');

    // The rollback was still attempted — swallowing its error must not mean
    // skipping the call.
    const sqls = (executeSync.mock.calls as unknown as [string][]).map(([sql]) => sql);
    expect(sqls).toContain('ROLLBACK');
    expect(sqls).not.toContain('COMMIT');
  });
});
