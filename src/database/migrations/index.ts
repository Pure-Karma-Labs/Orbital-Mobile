import { getDatabase } from '../connection';
import { VERSION as V1, SQL as SQL_V1 } from './001_initial_schema';
import { VERSION as V2, SQL as SQL_V2 } from './002_media_blur_hash_expires';
import { VERSION as V3, SQL as SQL_V3 } from './003_drop_media_fks';
import { VERSION as V4, SQL as SQL_V4 } from './004_thread_reply_persistence';
import { VERSION as V5, SQL as SQL_V5 } from './005_fts5_search';
import { VERSION as V6, SQL as SQL_V6 } from './006_media_thumbnail_ref';
import { VERSION as V7, SQL as SQL_V7 } from './007_media_archive_confirmed';
import { VERSION as V8, SQL as SQL_V8 } from './008_drop_media_sync_tables';
import { VERSION as V9, SQL as SQL_V9 } from './009_meta_import_tables';
import { VERSION as V10, SQL as SQL_V10 } from './010_thread_import_display';
import { VERSION as V11, SQL as SQL_V11 } from './011_fts_rowid_keyed';
import { VERSION as V12, SQL as SQL_V12 } from './012_thread_prune_quarantine';

interface Migration {
  version: number;
  sql: string;
  disableForeignKeys?: boolean;
}

const migrations: Migration[] = [
  { version: V1, sql: SQL_V1 },
  { version: V2, sql: SQL_V2 },
  { version: V3, sql: SQL_V3, disableForeignKeys: true },
  { version: V4, sql: SQL_V4, disableForeignKeys: true },
  { version: V5, sql: SQL_V5 },
  { version: V6, sql: SQL_V6 },
  { version: V7, sql: SQL_V7 },
  { version: V8, sql: SQL_V8 },
  // 009 only CREATEs tables and indexes — no rebuild, so no disableForeignKeys.
  { version: V9, sql: SQL_V9 },
  // 010 is three ADD COLUMNs on orbital_threads — no rebuild, so the 005 FTS
  // triggers survive and no FK re-check is needed.
  { version: V10, sql: SQL_V10 },
  // 011 drops and recreates only the FTS5 tables and their six triggers — no
  // parent table is rebuilt, so no disableForeignKeys. It establishes
  // "FTS rowid IS the parent rowid"; see 011_fts_rowid_keyed.ts before adding
  // any migration that rebuilds or VACUUMs orbital_threads/orbital_replies.
  // `check-security-invariants` reports a migration numbered above 011 that
  // renumbers those rowids without re-running 011's FTS rebuild block.
  { version: V11, sql: SQL_V11 },
  // 012 CREATEs one new table and its index (#923 PR B2's quarantine). It
  // touches no existing table, row or trigger — so no disableForeignKeys, and
  // 011's FTS rowid coupling is unaffected.
  { version: V12, sql: SQL_V12 },
];

/**
 * Run all pending migrations in version order.
 *
 * Uses PRAGMA user_version to track the current schema version.
 * Each migration runs in its own transaction — if it throws, the transaction
 * is rolled back and the error propagates so bootstrap can fail loudly.
 */
export function runMigrations(): void {
  const db = getDatabase();
  const result = db.executeSync('PRAGMA user_version');
  const currentVersion = (result.rows[0]?.user_version as number | undefined) ?? 0;

  for (const migration of migrations) {
    if (migration.version <= currentVersion) continue;

    if (migration.disableForeignKeys) {
      db.executeSync('PRAGMA foreign_keys = OFF');
    }
    db.executeSync('BEGIN TRANSACTION');
    try {
      db.executeSync(migration.sql);
      db.executeSync(`PRAGMA user_version = ${migration.version}`);
      db.executeSync('COMMIT');
    } catch (error) {
      try {
        db.executeSync('ROLLBACK');
      } catch {
        // SQLite rolls some failures back on its own (a failed COMMIT, an
        // ON CONFLICT ROLLBACK, an I/O error that aborts the transaction), and
        // then this ROLLBACK throws "cannot rollback - no transaction is
        // active". Swallowing that is deliberate: the migration error below is
        // what bootstrap must report and what reaches Sentry — losing it to a
        // rollback artifact would leave a bricked launch with no diagnosis.
      }
      throw error;
    } finally {
      if (migration.disableForeignKeys) {
        db.executeSync('PRAGMA foreign_keys = ON');
        db.executeSync('PRAGMA foreign_key_check');
      }
    }
  }
}
