/**
 * A REAL SQLite database with migration 012 applied, wired in where
 * `src/database/connection` expects op-sqlite (#923 PR B2, #1042).
 *
 * Moved here verbatim from
 * `src/database/__tests__/repositories/threadQuarantineRepository.test.ts` so
 * the cross-launch suite (`src/services/__tests__/threadPruneCrossLaunch.test.ts`)
 * can drive the REAL repository instead of a fake table: that suite's whole
 * claim — "the cooldown and the coverage count survive a relaunch" — is a
 * statement about rows on disk, so a mock could only ever restate it.
 *
 * The importing suite still owns the op-sqlite mock itself, because
 * `jest.mock` is hoisted per file:
 *
 * ```ts
 * jest.mock('@op-engineering/op-sqlite', () => ({ open: jest.fn() }));
 * ```
 *
 * and must close what it opened:
 *
 * ```ts
 * afterEach(() => {
 *   closeDatabase();        // from src/database/connection
 *   closeQuarantineDbs();
 * });
 * ```
 */

import { DatabaseSync } from 'node:sqlite';

import { makeDb } from './dbMockHelpers';
import { SQL as SQL_012 } from '../migrations/012_thread_prune_quarantine';

import type { Scalar } from '@op-engineering/op-sqlite';

/** What op-sqlite's `executeSync` returns, as `queryHelpers` reads it. */
export interface SyncResult {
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

export function runSql(sqlite: DatabaseSync, sql: string, params?: unknown[]): SyncResult {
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

export interface QuarantineDb {
  /** The underlying database, for seeding and for reading raw rows back. */
  readonly sqlite: DatabaseSync;
  /** Every statement the repository issued, in order. */
  readonly executeSync: jest.Mock;
}

/** Every DatabaseSync this harness opened, for the suite's `afterEach`. */
const openedDbs: DatabaseSync[] = [];

/**
 * An in-memory database with migration 012 applied, wired into the op-sqlite
 * mock through `makeDb` so `src/database/connection` serves it.
 *
 * `migrated: false` stages the pre-012 device: the table simply is not there,
 * which is the only way to exercise the fail-open read for real.
 */
export function openQuarantineDb(options: { migrated?: boolean } = {}): QuarantineDb {
  const sqlite = new DatabaseSync(':memory:');
  openedDbs.push(sqlite);
  if (options.migrated !== false) sqlite.exec(SQL_012);

  const executeSync = jest.fn((sql: string, params?: unknown[]) => runSql(sqlite, sql, params));
  makeDb(executeSync);
  return { sqlite, executeSync };
}

/** Close every database this harness opened. Call it from `afterEach`. */
export function closeQuarantineDbs(): void {
  for (const sqlite of openedDbs) sqlite.close();
  openedDbs.length = 0;
}
