/**
 * Migration 009 DDL, EXECUTED (#921).
 *
 * Every other migration test in this repo asserts on the SQL *string*, because
 * op-sqlite is mocked everywhere — which means no test has ever executed a
 * migration. A typo in a partial index, a misspelled `ON DELETE CASCADE` or a
 * `WHERE` clause SQLite rejects would ship, and the failure would surface as a
 * bricked bootstrap on a member's device.
 *
 * So this suite runs the real `SQL` export through `node:sqlite`'s
 * `DatabaseSync`, on whichever Node is running Jest:
 *
 *  - CI runs Node 22 (`.github/workflows/ci.yml`, `node-version: 22`), where
 *    `node:sqlite` is available WITHOUT `--experimental-sqlite` (verified on
 *    22.23.4: it imports with an ExperimentalWarning and nothing else). That
 *    is why `package.json` declares `engines.node >= 22`: on Node 20 the
 *    import throws `ERR_UNKNOWN_BUILTIN_MODULE` and this suite cannot run at
 *    all.
 *  - Local work runs the pinned 24.22.1.
 *
 * Both bundle SQLite 3.53.4 (measured), the series op-sqlite ships, so the DDL
 * dialect checked here is the dialect the device parses. Nothing in this file
 * needs anything newer than partial indexes (3.8.0) and `ON CONFLICT … DO
 * NOTHING` (3.24.0).
 *
 * 009 is executed ALONE: it only CREATEs, references no table from 001-008 and
 * takes no FK outside its own three tables, so a minimal in-memory DB is a
 * faithful stage — and one that does not depend on Node's SQLite being built
 * with FTS5 (migration 005).
 *
 * 010 CANNOT be staged that way. It is an `ALTER TABLE orbital_threads ADD
 * COLUMN`, so the table has to exist in the shape the device has it in, and
 * what the ALTER must not break (the 005 FTS5 triggers) only exists after 005.
 * So the 010 suite below execs the REAL chain that builds that table — 001,
 * then 004's rebuild with foreign keys off exactly as the runner does it, then
 * 005 — and only then the migration under test. A string-only pin would prove
 * nothing about an ALTER. FTS5 is required for that leg and is present in
 * Node's bundled SQLite on both 22 and 24 (verified).
 *
 * 011 (#923) extends that chain by one more step (001 → 004 → 005 → 010 → 011)
 * and is the reason this suite is a gate rather than a nicety. It rewrites both
 * FTS5 virtual tables and all six triggers so that an FTS row's rowid IS its
 * parent's rowid; the invariant is only observable by EXECUTING the DDL, and a
 * break in it is silent on a device (a delete or an update clears the wrong
 * row, and the plaintext it meant to clear stays searchable — searches
 * themselves stay self-consistent, because `searchAll` filters on the FTS
 * row's own conversation_id). The legs below pin the invariant, the UPSERT it
 * requires in threadRepository/replyRepository, and — in the last describe — a
 * committed bench that catches a return to the quadratic 005 delete shape.
 */

import { DatabaseSync } from 'node:sqlite';
import { SQL as SQL_V1 } from '../migrations/001_initial_schema';
import { SQL as SQL_V4 } from '../migrations/004_thread_reply_persistence';
import { SQL as SQL_V5 } from '../migrations/005_fts5_search';
import { SQL as SQL_V9, VERSION as V9 } from '../migrations/009_meta_import_tables';
import { SQL as SQL_V10, VERSION as V10 } from '../migrations/010_thread_import_display';
import { SQL as SQL_V11, VERSION as V11 } from '../migrations/011_fts_rowid_keyed';
import { SQL as SQL_V12, VERSION as V12 } from '../migrations/012_thread_prune_quarantine';
// The EXACT statements saveThread/saveReply bind, imported rather than copied:
// a hand copy here could drift out of the rowid coupling these legs exist to
// prove. Both are exported for this file alone.
import { SAVE_THREAD_SQL } from '../repositories/threadRepository';
import { SAVE_REPLY_SQL } from '../repositories/replyRepository';

const JOB = 'job-1';

function openDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SQL_V9);
  return db;
}

function insertJob(db: DatabaseSync, id = JOB): void {
  db.prepare(
    `INSERT INTO import_jobs (id, conversation_id, source, key_fingerprint, created_at, updated_at)
     VALUES (?, ?, 'facebook', 'fp-gen-1', 1700000000000, 1700000000000)`,
  ).run(id, 'orbit-1');
}

function insertItem(
  db: DatabaseSync,
  id: string,
  ordinal: number,
  importKey: Uint8Array | null,
  jobId = JOB,
): { changes: number } {
  const result = db
    .prepare(
      `INSERT INTO import_items (id, job_id, ordinal, import_key, status, body)
       VALUES (?, ?, ?, ?, 'pending', 'body text')
       ON CONFLICT (job_id, import_key) WHERE import_key IS NOT NULL DO NOTHING`,
    )
    .run(id, jobId, ordinal, importKey);
  return { changes: Number(result.changes) };
}

const KEY_A = new Uint8Array(16).fill(0xa1);
const KEY_B = new Uint8Array(16).fill(0xb2);

describe('migration 009 DDL (executed on node:sqlite)', () => {
  it('declares VERSION 9', () => {
    expect(V9).toBe(9);
  });

  it('creates the three tables and their four indexes', () => {
    const db = openDb();
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((r) => r.name);
    expect(tables).toEqual(['import_item_media', 'import_items', 'import_jobs']);

    const indexes = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name",
      )
      .all()
      .map((r) => r.name);
    expect(indexes).toEqual([
      'idx_import_items_job_key',
      'idx_import_items_job_reason',
      'idx_import_items_job_status',
      'idx_import_jobs_active',
    ]);
    db.close();
  });

  // The index the launch-time resume depends on. It was partial
  // (`WHERE status IN ('parsing','ready','in_progress')`) until the #990 fold
  // round, and a partial index is unusable by a query that BINDS its status
  // list: SQLite has to prove the index's WHERE clause from the query's own
  // terms, and it cannot see through `?`. Measured, not assumed — with the
  // WHERE clause these same two queries planned as `SCAN import_jobs`.
  //
  // Asserting on the PLAN rather than the DDL string is deliberate: a future
  // edit that reintroduces the predicate, or renames the index, or reorders
  // its columns so the status lookup stops being a prefix, all show up here.
  it('plans both bound status queries through idx_import_jobs_active (not a SCAN)', () => {
    const db = openDb();
    for (let i = 0; i < 20; i++) {
      insertJob(db, `job-${i}`);
    }

    const plan = (sql: string, params: string[]): string =>
      db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map((r) => String(r.detail))
        .join(' | ');

    const active = ['parsing', 'ready', 'in_progress'];

    // createImportJob's "is another job already live?" probe.
    const probe = plan('SELECT id FROM import_jobs WHERE status IN (?, ?, ?) LIMIT 1', active);
    expect(probe).toContain('idx_import_jobs_active');
    expect(probe).not.toContain('SCAN import_jobs');

    // getActiveImportJob. The ORDER BY still costs a temp B-tree — a
    // three-value IN is three index ranges — and that is accepted, documented
    // on the function, and asserted here so the comment cannot rot.
    const newest = plan(
      'SELECT * FROM import_jobs WHERE status IN (?, ?, ?) ORDER BY created_at DESC LIMIT 1',
      active,
    );
    expect(newest).toContain('idx_import_jobs_active');
    expect(newest).not.toContain('SCAN import_jobs');
    expect(newest).toContain('USE TEMP B-TREE FOR ORDER BY');

    db.close();
  });

  // The item-side indexes, same reasoning. `idx_import_items_job_status` is
  // the one the upload loop leans on, and it has to serve the ORDER BY too:
  // if `ordinal` ever left the index, every batch fetch would sort in memory.
  it('plans the pending-batch fetch through idx_import_items_job_status, ordinal included', () => {
    const db = openDb();
    insertJob(db);

    const detail = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM import_items
          WHERE job_id = ? AND status = 'pending' ORDER BY ordinal ASC LIMIT ?`,
      )
      .all(JOB, 100)
      .map((r) => String(r.detail))
      .join(' | ');

    expect(detail).toContain('idx_import_items_job_status');
    expect(detail).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    db.close();
  });

  it('rejects a second item with the same (job_id, import_key) — changes 0, first row kept', () => {
    const db = openDb();
    insertJob(db);

    expect(insertItem(db, 'item-1', 0, KEY_A).changes).toBe(1);
    // Same key, different id: the partial UNIQUE index catches it and
    // DO NOTHING keeps the FIRST row (parseArchive emits the settled item
    // before its duplicate_in_archive copies).
    expect(insertItem(db, 'item-2', 1, KEY_A).changes).toBe(0);
    expect(insertItem(db, 'item-3', 2, KEY_B).changes).toBe(1);

    const ids = db
      .prepare('SELECT id FROM import_items ORDER BY ordinal')
      .all()
      .map((r) => r.id);
    expect(ids).toEqual(['item-1', 'item-3']);
    db.close();
  });

  it('scopes the unique key to the job — the same import_key inserts under another job', () => {
    const db = openDb();
    insertJob(db, 'job-a');
    insertJob(db, 'job-b');

    expect(insertItem(db, 'item-a', 0, KEY_A, 'job-a').changes).toBe(1);
    expect(insertItem(db, 'item-b', 0, KEY_A, 'job-b').changes).toBe(1);
    db.close();
  });

  it('lets NULL-key skips coexist — the unique index is partial', () => {
    const db = openDb();
    insertJob(db);

    expect(insertItem(db, 'skip-1', 0, null).changes).toBe(1);
    expect(insertItem(db, 'skip-2', 1, null).changes).toBe(1);
    expect(insertItem(db, 'skip-3', 2, null).changes).toBe(1);

    const count = db
      .prepare('SELECT COUNT(*) AS n FROM import_items WHERE import_key IS NULL')
      .get();
    expect(Number(count!.n)).toBe(3);
    db.close();
  });

  it('round-trips a 16-byte import_key BLOB', () => {
    const db = openDb();
    insertJob(db);
    insertItem(db, 'item-1', 0, KEY_A);

    const row = db.prepare('SELECT import_key FROM import_items WHERE id = ?').get('item-1');
    const stored = row!.import_key as Uint8Array;
    expect(stored).toHaveLength(16);
    expect(Array.from(stored)).toEqual(Array.from(KEY_A));
    db.close();
  });

  it('cascades a job delete two levels, into items and their media', () => {
    const db = openDb();
    insertJob(db);
    insertItem(db, 'item-1', 0, KEY_A);
    db.prepare(
      `INSERT INTO import_item_media (item_id, ordinal, media_id, entry_id)
       VALUES (?, 0, '7f1d0b9e-1c1a-4a3e-9c1a-0b9e7f1d0b9e', 'entry-1')`,
    ).run('item-1');

    expect(Number(db.prepare('SELECT COUNT(*) AS n FROM import_item_media').get()!.n)).toBe(1);

    db.prepare('DELETE FROM import_jobs WHERE id = ?').run(JOB);

    expect(Number(db.prepare('SELECT COUNT(*) AS n FROM import_items').get()!.n)).toBe(0);
    expect(Number(db.prepare('SELECT COUNT(*) AS n FROM import_item_media').get()!.n)).toBe(0);
    db.close();
  });

  it('enforces the item -> job foreign key', () => {
    const db = openDb();
    expect(() => insertItem(db, 'orphan', 0, KEY_A, 'no-such-job')).toThrow(/FOREIGN KEY/i);
    db.close();
  });

  it('applies the column defaults the repository relies on', () => {
    const db = openDb();
    insertJob(db);
    insertItem(db, 'item-1', 0, KEY_A);
    db.prepare(
      `INSERT INTO import_item_media (item_id, ordinal, media_id, entry_id)
       VALUES (?, 0, 'media-1', 'entry-1')`,
    ).run('item-1');

    expect(db.prepare('SELECT status FROM import_jobs WHERE id = ?').get(JOB)!.status).toBe(
      'parsing',
    );
    expect(
      Number(
        db.prepare('SELECT dropped_duplicates AS d FROM import_jobs WHERE id = ?').get(JOB)!.d,
      ),
    ).toBe(0);
    expect(db.prepare('SELECT status FROM import_items WHERE id = ?').get('item-1')!.status).toBe(
      'pending',
    );
    expect(
      db.prepare('SELECT upload_state AS u FROM import_item_media WHERE item_id = ?').get('item-1')!
        .u,
    ).toBe('pending');
    db.close();
  });

  it('leaves the database consistent: integrity_check ok, no FK violations', () => {
    const db = openDb();
    insertJob(db);
    insertItem(db, 'item-1', 0, KEY_A);
    db.prepare(
      `INSERT INTO import_item_media (item_id, ordinal, media_id, entry_id)
       VALUES (?, 0, 'media-1', 'entry-1')`,
    ).run('item-1');

    const integrity = db.prepare('PRAGMA integrity_check').all();
    expect(integrity).toEqual([{ integrity_check: 'ok' }]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  });

  it('carries no source_item_id column on any of the three tables (#921/#925)', () => {
    const db = openDb();
    for (const table of ['import_jobs', 'import_items', 'import_item_media']) {
      const columns = db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((r) => String(r.name));
      expect(columns).not.toContain('source_item_id');
    }
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Migration 010 — the thread import-display columns (#927)
// ---------------------------------------------------------------------------

const THREAD_COLUMNS = [
  'id',
  'conversation_id',
  'author_id',
  'title',
  'body',
  'author_username',
  'content_type',
  'pinned',
  'reply_count',
  'last_reply_at',
  'created_at',
  'updated_at',
  'sync_status',
] as const;

/**
 * The orbital_threads chain as the device applies it, up to but NOT including
 * the migration under test: 001 creates the table, 004 rebuilds it without FKs
 * (foreign keys off, as `migrations/index.ts` does for that version), 005 hangs
 * the FTS5 triggers off it.
 */
function openThreadChain(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SQL_V1);
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(SQL_V4);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SQL_V5);
  return db;
}

/** Insert a thread naming ONLY the pre-010 columns. */
function insertLegacyThread(db: DatabaseSync, id: string, body: string | null = 'post body'): void {
  db.prepare(
    `INSERT INTO orbital_threads
       (${THREAD_COLUMNS.join(', ')})
     VALUES (?, ?, ?, ?, ?, ?, 'text', 0, 0, NULL, 1700000000000, 1700000000000, 'synced')`,
  ).run(id, 'conv-1', 'user-1', 'A title', body, 'alice');
}

describe('migration 010 DDL (executed on the real 001→004→005 chain)', () => {
  it('declares VERSION 10, one past 009', () => {
    expect(V10).toBe(10);
    expect(V10).toBe(V9 + 1);
  });

  it('adds exactly three columns, with the declared types and defaults', () => {
    const db = openThreadChain();
    const before = db
      .prepare('PRAGMA table_info(orbital_threads)')
      .all()
      .map((r) => String(r.name));
    expect(before).not.toContain('is_import');

    db.exec(SQL_V10);

    const after = db.prepare('PRAGMA table_info(orbital_threads)').all();
    const names = after.map((r) => String(r.name));
    expect(names.filter((n) => !before.includes(n))).toEqual([
      'is_import',
      'import_source',
      'media_count',
    ]);

    const byName = new Map(after.map((r) => [String(r.name), r]));
    const isImport = byName.get('is_import')!;
    expect(String(isImport.type)).toBe('INTEGER');
    expect(Number(isImport.notnull)).toBe(1);
    expect(String(isImport.dflt_value)).toBe('0');

    const source = byName.get('import_source')!;
    expect(String(source.type)).toBe('TEXT');
    expect(Number(source.notnull)).toBe(0);
    expect(source.dflt_value).toBeNull();

    const count = byName.get('media_count')!;
    expect(String(count.type)).toBe('INTEGER');
    expect(Number(count.notnull)).toBe(0);
    expect(count.dflt_value).toBeNull();

    db.close();
  });

  it('gives a row written BEFORE the migration the new defaults', () => {
    const db = openThreadChain();
    insertLegacyThread(db, 'thread-pre');
    db.exec(SQL_V10);

    const row = db
      .prepare('SELECT is_import, import_source, media_count FROM orbital_threads WHERE id = ?')
      .get('thread-pre')!;
    expect(Number(row.is_import)).toBe(0);
    expect(row.import_source).toBeNull();
    expect(row.media_count).toBeNull();
    db.close();
  });

  it('gives an INSERT that omits the new columns the same defaults', () => {
    const db = openThreadChain();
    db.exec(SQL_V10);
    insertLegacyThread(db, 'thread-post');

    const row = db
      .prepare('SELECT is_import, import_source, media_count FROM orbital_threads WHERE id = ?')
      .get('thread-post')!;
    expect(Number(row.is_import)).toBe(0);
    expect(row.import_source).toBeNull();
    expect(row.media_count).toBeNull();
    db.close();
  });

  it('round-trips the repository INSERT, including an imported row', () => {
    const db = openThreadChain();
    db.exec(SQL_V10);

    // The EXACT statement threadRepository.saveThread binds, imported rather
    // than copied, and its 16 positional params in their order — 13 existing
    // columns then the three 010 ones appended after sync_status.
    //
    // It was a hand-written `INSERT OR REPLACE` until #923: the migration-011
    // rowid coupling makes REPLACE unusable here (it assigns a new rowid and
    // orphans the FTS row — see the "would orphan" leg below), so the statement
    // is now an UPSERT. The purpose of this leg is unchanged: proof the three
    // appended params do not shift into sync_status.
    db.prepare(SAVE_THREAD_SQL).run(
      'thread-import',
      'conv-1',
      'user-1',
      '',
      'imported body',
      'alice',
      'media',
      0,
      0,
      null,
      1700000000000,
      1700000000000,
      'synced',
      1,
      'facebook',
      3,
    );

    const row = db
      .prepare(
        'SELECT sync_status, is_import, import_source, media_count FROM orbital_threads WHERE id = ?',
      )
      .get('thread-import')!;
    // sync_status still holds a sync status: proof the appended params did not
    // shift into it.
    expect(String(row.sync_status)).toBe('synced');
    expect(Number(row.is_import)).toBe(1);
    expect(String(row.import_source)).toBe('facebook');
    expect(Number(row.media_count)).toBe(3);
    db.close();
  });

  // The leg that used to sit here — "leaves the 005 FTS triggers firing on
  // insert, update and delete" — moved into the migration-011 describe below
  // and was re-pointed at the 011 triggers (#923). 005's triggers no longer
  // survive to the head of the chain: 011 drops all six by name immediately
  // after 010 runs, so "005 still fires after the ALTER" is no longer a state
  // any device reaches. The replacement leg runs the same insert/update/delete
  // sequence on the through-011 chain — which still contains 010's ALTER — and
  // additionally asserts the rowid coupling the 005 shape had no notion of.

  it('leaves the database consistent: integrity_check ok, no FK violations', () => {
    const db = openThreadChain();
    insertLegacyThread(db, 'thread-pre');
    db.exec(SQL_V10);
    insertLegacyThread(db, 'thread-post');

    expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  });

  it('adds no import_id and no date column', () => {
    const db = openThreadChain();
    db.exec(SQL_V10);
    const names = db
      .prepare('PRAGMA table_info(orbital_threads)')
      .all()
      .map((r) => String(r.name));
    expect(names).not.toContain('import_id');
    expect(names).not.toContain('original_created_at');
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Migration 011 — rowid-keyed FTS5 triggers (#923)
//
// The invariant: an FTS row's rowid IS its parent row's rowid.
//   thread_fts.rowid == orbital_threads.rowid
//   reply_fts.rowid  == orbital_replies.rowid
// ---------------------------------------------------------------------------

const TS = 1700000000000;

/** Every column 004 gave orbital_replies; 010 adds none to this table. */
const REPLY_COLUMNS = [
  'id',
  'thread_id',
  'author_id',
  'body',
  'author_username',
  'parent_reply_id',
  'depth',
  'created_at',
  'updated_at',
  'sync_status',
] as const;

/**
 * The chain a device ends up on after #923: openThreadChain()'s real
 * 001 → 004 → 005, then the real 010, then the real 011.
 *
 * 010 has to run before 011 even though 011 touches none of its columns:
 * `SAVE_THREAD_SQL` names is_import/import_source/media_count, so every leg
 * that binds the repository statement needs the ALTER to have happened.
 */
function openThreadChainThrough011(): DatabaseSync {
  const db = openThreadChain();
  db.exec(SQL_V10);
  db.exec(SQL_V11);
  return db;
}

/** One scalar aliased `n`, as a number. */
function scalar(db: DatabaseSync, sql: string, ...params: (string | number | null)[]): number {
  return Number(db.prepare(sql).get(...params)!.n);
}

const threadFtsRows = (db: DatabaseSync): number =>
  scalar(db, 'SELECT COUNT(*) AS n FROM thread_fts');
const replyFtsRows = (db: DatabaseSync): number =>
  scalar(db, 'SELECT COUNT(*) AS n FROM reply_fts');

const matchThreads = (db: DatabaseSync, term: string): number =>
  scalar(db, 'SELECT COUNT(*) AS n FROM thread_fts WHERE thread_fts MATCH ?', term);
const matchReplies = (db: DatabaseSync, term: string): number =>
  scalar(db, 'SELECT COUNT(*) AS n FROM reply_fts WHERE reply_fts MATCH ?', term);

/** The implicit rowid of a parent row. Both tables have a TEXT PRIMARY KEY. */
function rowidOf(
  db: DatabaseSync,
  table: 'orbital_threads' | 'orbital_replies',
  id: string,
): number {
  return scalar(db, `SELECT rowid AS n FROM ${table} WHERE id = ?`, id);
}

/**
 * The whole rowid coupling, in both directions, for both tables — four
 * queries, every one of which must come back 0:
 *
 *  - mis-keyed: an FTS row joined to its parent BY ID whose rowids differ.
 *    That row is the one `_ad`/`_au` can never reach.
 *  - orphaned: an FTS row whose rowid has no parent row at all. That row is
 *    stale plaintext nothing will ever delete, and it is also the rowid a
 *    later parent INSERT may collide with.
 *
 * It is VACUOUS on an empty index, so every caller asserts the row counts
 * first and then calls this.
 */
function expectFtsCoupled(db: DatabaseSync): void {
  expect(
    scalar(
      db,
      `SELECT COUNT(*) AS n FROM thread_fts f
         JOIN orbital_threads t ON t.id = f.thread_id
        WHERE t.rowid != f.rowid`,
    ),
  ).toBe(0);
  expect(
    scalar(
      db,
      `SELECT COUNT(*) AS n FROM reply_fts f
         JOIN orbital_replies r ON r.id = f.reply_id
        WHERE r.rowid != f.rowid`,
    ),
  ).toBe(0);
  expect(
    scalar(
      db,
      `SELECT COUNT(*) AS n FROM thread_fts f
         LEFT JOIN orbital_threads t ON t.rowid = f.rowid
        WHERE t.id IS NULL`,
    ),
  ).toBe(0);
  expect(
    scalar(
      db,
      `SELECT COUNT(*) AS n FROM reply_fts f
         LEFT JOIN orbital_replies r ON r.rowid = f.rowid
        WHERE r.id IS NULL`,
    ),
  ).toBe(0);
}

/** Bind `SAVE_THREAD_SQL` — the 16 positional params `saveThread` builds, in its order. */
function saveThreadRow(
  db: DatabaseSync,
  id: string,
  body: string | null = 'post body',
  title: string | null = 'A title',
): void {
  db.prepare(SAVE_THREAD_SQL).run(
    id,
    'conv-1',
    'user-1',
    title,
    body,
    'alice',
    'text',
    0,
    0,
    null,
    TS,
    TS,
    'synced',
    0,
    null,
    null,
  );
}

/** Bind `SAVE_REPLY_SQL` — the 10 positional params `saveReply` builds, in its order. */
function saveReplyRow(
  db: DatabaseSync,
  id: string,
  threadId: string,
  body: string | null = 'reply body',
): void {
  db.prepare(SAVE_REPLY_SQL).run(id, threadId, 'user-1', body, 'alice', null, 0, TS, TS, 'synced');
}

/** Insert a reply directly, naming every column — the WS/import path's shape. */
function insertLegacyReply(
  db: DatabaseSync,
  id: string,
  threadId: string,
  body: string | null = 'reply body',
): void {
  db.prepare(
    `INSERT INTO orbital_replies (${REPLY_COLUMNS.join(', ')})
     VALUES (?, ?, ?, ?, ?, NULL, 0, ${TS}, ${TS}, 'synced')`,
  ).run(id, threadId, 'user-1', body, 'alice');
}

describe('migration 011 DDL (executed on the real 001→004→005→010 chain)', () => {
  it('declares VERSION 11, one past 010', () => {
    expect(V11).toBe(11);
    expect(V11).toBe(V10 + 1);
  });

  // The point of the migration. Under 005 these deletes were keyed on the
  // UNINDEXED thread_id/reply_id columns (a full FTS scan each); here they are
  // keyed on the rowid, and the leg proves the new keying still reaches the
  // right row — a rowid mismatch would leave the FTS row behind.
  it('keys the delete on the rowid: deleting a thread or a reply clears its FTS row', () => {
    const db = openThreadChainThrough011();

    saveThreadRow(db, 'thread-1', 'alphabody');
    saveReplyRow(db, 'reply-1', 'thread-1', 'betabody');

    // Fixture: both rows are indexed, each at its parent's rowid.
    expect(threadFtsRows(db)).toBe(1);
    expect(replyFtsRows(db)).toBe(1);
    expect(scalar(db, 'SELECT rowid AS n FROM thread_fts')).toBe(
      rowidOf(db, 'orbital_threads', 'thread-1'),
    );
    expect(scalar(db, 'SELECT rowid AS n FROM reply_fts')).toBe(
      rowidOf(db, 'orbital_replies', 'reply-1'),
    );

    db.prepare('DELETE FROM orbital_replies WHERE id = ?').run('reply-1');
    expect(replyFtsRows(db)).toBe(0);
    // The thread's own index entry is untouched by a reply delete.
    expect(threadFtsRows(db)).toBe(1);

    db.prepare('DELETE FROM orbital_threads WHERE id = ?').run('thread-1');
    expect(threadFtsRows(db)).toBe(0);
    db.close();
  });

  // The moved `:472-499` leg, re-pointed from the 005 triggers at the 011 ones:
  // the same insert/update/delete sequence on the through-011 chain (which
  // still contains 010's ALTER), plus the rowid coupling 005 had no notion of.
  it('keeps FTS in sync on insert, update and delete, rowid-coupled throughout', () => {
    const db = openThreadChainThrough011();

    insertLegacyThread(db, 'thread-fts', 'searchable body');
    expect(threadFtsRows(db)).toBe(1);
    expect(matchThreads(db, 'searchable')).toBe(1);
    const rowid = rowidOf(db, 'orbital_threads', 'thread-fts');
    expect(scalar(db, 'SELECT rowid AS n FROM thread_fts')).toBe(rowid);

    db.prepare('UPDATE orbital_threads SET body = ? WHERE id = ?').run('rewritten', 'thread-fts');
    expect(matchThreads(db, 'rewritten')).toBe(1);
    expect(matchThreads(db, 'searchable')).toBe(0);
    // Still ONE row, still at the parent's rowid: the `_au` trigger deletes by
    // rowid before re-inserting, so an update can neither duplicate nor move it.
    expect(threadFtsRows(db)).toBe(1);
    expect(scalar(db, 'SELECT rowid AS n FROM thread_fts')).toBe(rowid);

    db.prepare('DELETE FROM orbital_threads WHERE id = ?').run('thread-fts');
    expect(threadFtsRows(db)).toBe(0);
    db.close();
  });

  it('keeps exactly one FTS row per parent across repeated UPSERTs, and updates its content', () => {
    const db = openThreadChainThrough011();

    // Neighbours so the row under test is not the highest rowid — that is the
    // case where a REPLACE would visibly renumber it (see the next leg).
    saveThreadRow(db, 'thread-other-1', 'neighbourbody');
    saveThreadRow(db, 'thread-other-2', 'neighbourbody');

    saveThreadRow(db, 'thread-up', 'threadbodyone');
    const threadRowid = rowidOf(db, 'orbital_threads', 'thread-up');
    saveReplyRow(db, 'reply-up', 'thread-up', 'replybodyone');
    const replyRowid = rowidOf(db, 'orbital_replies', 'reply-up');

    saveThreadRow(db, 'thread-up', 'threadbodytwo');
    saveReplyRow(db, 'reply-up', 'thread-up', 'replybodytwo');
    saveThreadRow(db, 'thread-up', 'threadbodythree');
    saveReplyRow(db, 'reply-up', 'thread-up', 'replybodythree');

    // One row per parent — the duplication the pre-#923 REPLACE path caused
    // (three re-saves left four thread_fts rows) cannot happen through an UPSERT.
    expect(
      scalar(db, 'SELECT COUNT(*) AS n FROM thread_fts WHERE thread_id = ?', 'thread-up'),
    ).toBe(1);
    expect(scalar(db, 'SELECT COUNT(*) AS n FROM reply_fts WHERE reply_id = ?', 'reply-up')).toBe(
      1,
    );
    expect(threadFtsRows(db)).toBe(3);
    expect(replyFtsRows(db)).toBe(1);

    // The rowid never moved, so the index row is still the parent's.
    expect(rowidOf(db, 'orbital_threads', 'thread-up')).toBe(threadRowid);
    expect(rowidOf(db, 'orbital_replies', 'reply-up')).toBe(replyRowid);
    expect(scalar(db, 'SELECT rowid AS n FROM thread_fts WHERE thread_id = ?', 'thread-up')).toBe(
      threadRowid,
    );
    expect(scalar(db, 'SELECT rowid AS n FROM reply_fts WHERE reply_id = ?', 'reply-up')).toBe(
      replyRowid,
    );

    // Content is the newest body, and no old body is still searchable.
    expect(matchThreads(db, 'threadbodythree')).toBe(1);
    expect(matchThreads(db, 'threadbodyone')).toBe(0);
    expect(matchThreads(db, 'threadbodytwo')).toBe(0);
    expect(matchReplies(db, 'replybodythree')).toBe(1);
    expect(matchReplies(db, 'replybodyone')).toBe(0);
    expect(matchReplies(db, 'replybodytwo')).toBe(0);
    db.close();
  });

  // WHY the UPSERT pairing is mandatory, not a style choice. This is the one
  // leg that deliberately hand-writes `INSERT OR REPLACE INTO orbital_threads`
  // — and the reason test files are exempt from the
  // `fts-rowid-coupling-no-replace` invariant clause.
  it('INSERT OR REPLACE would orphan an FTS row', () => {
    const db = openThreadChainThrough011();

    saveThreadRow(db, 'thread-r', 'originalbody');
    saveThreadRow(db, 'thread-tail-1', 'tailbody');
    saveThreadRow(db, 'thread-tail-2', 'tailbody');

    const oldRowid = rowidOf(db, 'orbital_threads', 'thread-r');
    expect(scalar(db, 'SELECT COUNT(*) AS n FROM thread_fts WHERE rowid = ?', oldRowid)).toBe(1);

    // The pre-#923 shape of saveThread, verbatim in spirit: REPLACE deletes the
    // row and inserts a new one. recursive_triggers is OFF (connection.ts), so
    // `thread_fts_ad` never fires on the delete half.
    db.prepare(
      `INSERT OR REPLACE INTO orbital_threads
         (${THREAD_COLUMNS.join(', ')}, is_import, import_source, media_count)
       VALUES (?, ?, ?, ?, ?, ?, 'text', 0, 0, NULL, ${TS}, ${TS}, 'synced', 0, NULL, NULL)`,
    ).run('thread-r', 'conv-1', 'user-1', 'A title', 'replacedbody', 'alice');

    const newRowid = rowidOf(db, 'orbital_threads', 'thread-r');
    expect(newRowid).not.toBe(oldRowid);

    // Two index rows for one thread: the orphan at the vacated rowid, and the
    // live one the `_ai` trigger wrote at the new rowid.
    expect(scalar(db, 'SELECT COUNT(*) AS n FROM thread_fts WHERE thread_id = ?', 'thread-r')).toBe(
      2,
    );
    expect(scalar(db, 'SELECT COUNT(*) AS n FROM thread_fts WHERE rowid = ?', oldRowid)).toBe(1);
    expect(scalar(db, 'SELECT COUNT(*) AS n FROM thread_fts WHERE rowid = ?', newRowid)).toBe(1);
    expect(matchThreads(db, 'originalbody')).toBe(1);

    // And it is PERMANENT: nothing can delete a rowid no row owns any more, so
    // even deleting the thread leaves the stale plaintext in the index.
    db.prepare('DELETE FROM orbital_threads WHERE id = ?').run('thread-r');
    expect(scalar(db, 'SELECT COUNT(*) AS n FROM thread_fts WHERE thread_id = ?', 'thread-r')).toBe(
      1,
    );
    expect(scalar(db, 'SELECT COUNT(*) AS n FROM thread_fts WHERE rowid = ?', oldRowid)).toBe(1);
    expect(matchThreads(db, 'originalbody')).toBe(1);
    db.close();
  });

  it('rebuilds both FTS tables, collapsing the duplicates the REPLACE path accumulated', () => {
    // Deliberately NOT through011: seed under the real 005 triggers so the
    // pre-migration state is the one devices are actually in.
    const db = openThreadChain();

    const N = 4;
    const REPLIES_PER_THREAD = 2;
    const PASSES = 3;

    const replaceThread = db.prepare(
      `INSERT OR REPLACE INTO orbital_threads (${THREAD_COLUMNS.join(', ')})
       VALUES (?, ?, ?, ?, ?, ?, 'text', 0, 0, NULL, ${TS}, ${TS}, 'synced')`,
    );
    const replaceReply = db.prepare(
      `INSERT OR REPLACE INTO orbital_replies (${REPLY_COLUMNS.join(', ')})
       VALUES (?, ?, ?, ?, ?, NULL, 0, ${TS}, ${TS}, 'synced')`,
    );

    for (let pass = 0; pass < PASSES; pass++) {
      for (let i = 0; i < N; i++) {
        replaceThread.run(`t-${i}`, 'conv-1', 'user-1', 'A title', `body pass ${pass}`, 'alice');
        for (let r = 0; r < REPLIES_PER_THREAD; r++) {
          replaceReply.run(`r-${i}-${r}`, `t-${i}`, 'user-1', `reply pass ${pass}`, 'alice');
        }
      }
    }

    // The fixture is non-vacuous: 005's `_ai` fires on every pass and its `_ad`
    // does not (recursive_triggers OFF), so three passes left three index rows
    // per source row.
    expect(scalar(db, 'SELECT COUNT(*) AS n FROM orbital_threads')).toBe(N);
    expect(scalar(db, 'SELECT COUNT(*) AS n FROM orbital_replies')).toBe(N * REPLIES_PER_THREAD);
    expect(threadFtsRows(db)).toBe(PASSES * N);
    expect(replyFtsRows(db)).toBe(PASSES * N * REPLIES_PER_THREAD);

    db.exec(SQL_V10);
    db.exec(SQL_V11);

    // Exactly one index row per source row, and every one of them keyed on its
    // parent's rowid.
    expect(threadFtsRows(db)).toBe(N);
    expect(replyFtsRows(db)).toBe(N * REPLIES_PER_THREAD);
    expect(
      scalar(
        db,
        `SELECT COUNT(*) AS n FROM (
           SELECT thread_id FROM thread_fts GROUP BY thread_id HAVING COUNT(*) > 1)`,
      ),
    ).toBe(0);
    expect(
      scalar(
        db,
        `SELECT COUNT(*) AS n FROM (
           SELECT reply_id FROM reply_fts GROUP BY reply_id HAVING COUNT(*) > 1)`,
      ),
    ).toBe(0);
    expectFtsCoupled(db);
    db.close();
  });

  // The orphan-tolerance clause in `_ai`/`_au`. A build with migrations up to
  // 010 can open a v11 database (the runner has no newer-DB guard). Triggers
  // live in the DATABASE, so that build runs THESE triggers — the orphan comes
  // from its own writer: pre-#923 `saveThread` issues `INSERT OR REPLACE`,
  // which re-inserts the row at a new rowid and leaves an FTS row stranded at
  // the vacated one, where this build's `_ad` can never reach it. If the
  // triggers inserted blindly, the next parent INSERT that landed on such a
  // rowid would hit an FTS5 constraint error and ABORT the parent write — a
  // thread that could never be cached again.
  it('does not let an orphaned FTS rowid block a later insert', () => {
    const db = openThreadChainThrough011();

    saveThreadRow(db, 'thread-1', 'firstbody');
    saveReplyRow(db, 'reply-1', 'thread-1', 'firstreply');

    const nextThreadRowid = scalar(
      db,
      'SELECT COALESCE(MAX(rowid), 0) + 1 AS n FROM orbital_threads',
    );
    const nextReplyRowid = scalar(
      db,
      'SELECT COALESCE(MAX(rowid), 0) + 1 AS n FROM orbital_replies',
    );

    // Stray rows exactly where the next parent INSERT will land. Hand-written
    // FTS writes are banned in src/ by `fts-rowid-coupling-no-direct-write`;
    // test files are exempt so this state can be staged at all.
    db.prepare(
      `INSERT INTO thread_fts(rowid, thread_id, conversation_id, title, body, author_username)
       VALUES (?, 'ghost-thread', 'conv-1', 'ghost title', 'ghostthreadbody', 'ghost')`,
    ).run(nextThreadRowid);
    db.prepare(
      `INSERT INTO reply_fts(rowid, reply_id, thread_id, conversation_id, body, author_username)
       VALUES (?, 'ghost-reply', 'thread-1', 'conv-1', 'ghostreplybody', 'ghost')`,
    ).run(nextReplyRowid);

    expect(matchThreads(db, 'ghostthreadbody')).toBe(1);
    expect(matchReplies(db, 'ghostreplybody')).toBe(1);

    // The writes must SUCCEED, not throw.
    expect(() => saveThreadRow(db, 'thread-2', 'secondbody')).not.toThrow();
    expect(() => saveReplyRow(db, 'reply-2', 'thread-2', 'secondreply')).not.toThrow();

    expect(rowidOf(db, 'orbital_threads', 'thread-2')).toBe(nextThreadRowid);
    expect(rowidOf(db, 'orbital_replies', 'reply-2')).toBe(nextReplyRowid);

    // The stray rows are gone — overwritten by the unconditional delete at the
    // head of each `_ai` trigger — and the real content is in their place.
    expect(matchThreads(db, 'ghostthreadbody')).toBe(0);
    expect(matchReplies(db, 'ghostreplybody')).toBe(0);
    expect(
      scalar(db, 'SELECT COUNT(*) AS n FROM thread_fts WHERE rowid = ?', nextThreadRowid),
    ).toBe(1);
    expect(
      db.prepare('SELECT thread_id FROM thread_fts WHERE rowid = ?').get(nextThreadRowid)!
        .thread_id,
    ).toBe('thread-2');
    expect(
      db.prepare('SELECT reply_id FROM reply_fts WHERE rowid = ?').get(nextReplyRowid)!.reply_id,
    ).toBe('reply-2');
    db.close();
  });

  // 005 guarded the whole `_au` trigger with `WHEN new.body IS NOT NULL`, so a
  // body that was cleared left its old plaintext in the index forever. 011
  // moves the guard onto the re-insert only.
  it('clears a body out of the index when the body goes NULL', () => {
    const db = openThreadChainThrough011();

    saveThreadRow(db, 'thread-1', 'keepthreadbody');
    saveReplyRow(db, 'reply-1', 'thread-1', 'keepreplybody');
    expect(matchThreads(db, 'keepthreadbody')).toBe(1);
    expect(matchReplies(db, 'keepreplybody')).toBe(1);

    saveThreadRow(db, 'thread-1', null);
    expect(threadFtsRows(db)).toBe(0);
    expect(matchThreads(db, 'keepthreadbody')).toBe(0);
    // The parent row is still there — only its index entry went away.
    expect(scalar(db, 'SELECT COUNT(*) AS n FROM orbital_threads WHERE id = ?', 'thread-1')).toBe(
      1,
    );

    saveReplyRow(db, 'reply-1', 'thread-1', null);
    expect(replyFtsRows(db)).toBe(0);
    expect(matchReplies(db, 'keepreplybody')).toBe(0);
    expect(scalar(db, 'SELECT COUNT(*) AS n FROM orbital_replies WHERE id = ?', 'reply-1')).toBe(1);
    db.close();
  });

  it('leaves exactly six triggers, every one of them rowid-keyed', () => {
    const db = openThreadChainThrough011();

    const triggers = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
      .all();
    expect(triggers.map((r) => String(r.name))).toEqual([
      'reply_fts_ad',
      'reply_fts_ai',
      'reply_fts_au',
      'thread_fts_ad',
      'thread_fts_ai',
      'thread_fts_au',
    ]);

    for (const trigger of triggers) {
      const sql = String(trigger.sql);
      // Every trigger reaches its FTS row through the rowid, nothing else.
      expect(sql).toMatch(/\b(?:new|old)\.rowid\b/);
      // And none of them carries the 005 keying, which scanned the whole FTS
      // table through an UNINDEXED column.
      expect(sql).not.toMatch(/thread_id\s*=\s*old\.id/i);
      expect(sql).not.toMatch(/reply_id\s*=\s*old\.id/i);
    }

    const byName = new Map(triggers.map((r) => [String(r.name), String(r.sql)]));
    expect(byName.get('thread_fts_ad')).toMatch(
      /DELETE\s+FROM\s+thread_fts\s+WHERE\s+rowid\s*=\s*old\.rowid/i,
    );
    expect(byName.get('reply_fts_ad')).toMatch(
      /DELETE\s+FROM\s+reply_fts\s+WHERE\s+rowid\s*=\s*old\.rowid/i,
    );
    // The orphan-tolerant head of `_ai`, and the unconditional delete in `_au`
    // that makes it the NULL-body arm: both delete by `new.rowid`.
    for (const name of ['thread_fts_ai', 'thread_fts_au']) {
      expect(byName.get(name)).toMatch(
        /DELETE\s+FROM\s+thread_fts\s+WHERE\s+rowid\s*=\s*new\.rowid/i,
      );
    }
    for (const name of ['reply_fts_ai', 'reply_fts_au']) {
      expect(byName.get(name)).toMatch(
        /DELETE\s+FROM\s+reply_fts\s+WHERE\s+rowid\s*=\s*new\.rowid/i,
      );
    }
    // `_au` must stay narrow: it fires only on the columns an FTS row is built
    // from, so a reply_count or pinned write costs no FTS work. That set is
    // wider than the indexed text — `thread_fts` stores conversation_id (which
    // `searchAll` filters on) and `reply_fts` stores thread_id plus the
    // conversation_id derived from it.
    expect(byName.get('thread_fts_au')).toMatch(
      /AFTER\s+UPDATE\s+OF\s+conversation_id,\s*title,\s*body,\s*author_username/i,
    );
    expect(byName.get('reply_fts_au')).toMatch(
      /AFTER\s+UPDATE\s+OF\s+thread_id,\s*body,\s*author_username/i,
    );
    // And no wider: the columns a reply_count/pinned write touches must not be
    // in either list.
    for (const name of ['thread_fts_au', 'reply_fts_au']) {
      const updateOf = /AFTER\s+UPDATE\s+OF\s+([\s\S]*?)\s+ON\s+/i.exec(byName.get(name)!)![1];
      expect(updateOf).not.toMatch(/\b(?:reply_count|pinned|updated_at|sync_status)\b/i);
    }
    db.close();
  });

  // The `AFTER UPDATE OF` lists have to cover the NON-TEXT columns an FTS row
  // carries, not just the searchable ones. `searchAll` filters
  // `conversation_id = ?` on the FTS row itself, and `reply_fts`'s
  // conversation_id is derived from the reply's thread_id — which
  // `SAVE_REPLY_SQL`'s `DO UPDATE SET` assigns. Were either column missing
  // from its trigger, moving a thread between orbits (or a reply between
  // threads) would leave the row indexed under the old orbit: unreachable
  // where it now lives, and reachable where it no longer is.
  it('re-indexes when a thread changes conversation_id, or a reply changes thread_id', () => {
    const db = openThreadChainThrough011();

    const inConversation = (term: string, conversationId: string): number =>
      scalar(
        db,
        'SELECT COUNT(*) AS n FROM thread_fts WHERE thread_fts MATCH ? AND conversation_id = ?',
        term,
        conversationId,
      );

    saveThreadRow(db, 'thread-1', 'movedthreadbody');
    saveThreadRow(db, 'thread-2', 'otherthreadbody');
    saveReplyRow(db, 'reply-1', 'thread-1', 'movedreplybody');

    // Fixture: both rows are indexed under conv-1, the only orbit so far.
    expect(inConversation('movedthreadbody', 'conv-1')).toBe(1);
    expect(inConversation('movedthreadbody', 'conv-2')).toBe(0);

    // A thread moves orbit. `_au` has to fire on conversation_id alone — no
    // title, body or author_username column is touched here.
    db.prepare('UPDATE orbital_threads SET conversation_id = ? WHERE id = ?').run(
      'conv-2',
      'thread-1',
    );
    expect(inConversation('movedthreadbody', 'conv-2')).toBe(1);
    expect(inConversation('movedthreadbody', 'conv-1')).toBe(0);
    expect(threadFtsRows(db)).toBe(2);

    // Its REPLIES keep the old conversation_id: `reply_fts` denormalises it,
    // and no trigger runs from a thread UPDATE onto reply_fts. Each reply
    // picks the new value up the next time that reply itself is written. Both
    // halves of this are latent today — nothing moves a thread between orbits
    // — and widening the trigger to walk every reply of an updated thread is
    // exactly the full-scan cost 011 exists to remove.
    const replyRow = db
      .prepare('SELECT thread_id, conversation_id FROM reply_fts WHERE reply_id = ?')
      .get('reply-1')!;
    expect(replyRow).toEqual({ thread_id: 'thread-1', conversation_id: 'conv-1' });

    // A reply moves thread, into a thread sitting in a third orbit. Its FTS
    // row has to pick up both the new thread_id and the derived
    // conversation_id, off an UPDATE that touches neither body nor
    // author_username.
    db.prepare('UPDATE orbital_threads SET conversation_id = ? WHERE id = ?').run(
      'conv-3',
      'thread-2',
    );
    db.prepare('UPDATE orbital_replies SET thread_id = ? WHERE id = ?').run('thread-2', 'reply-1');
    expect(
      db
        .prepare('SELECT thread_id, conversation_id FROM reply_fts WHERE reply_id = ?')
        .get('reply-1')!,
    ).toEqual({ thread_id: 'thread-2', conversation_id: 'conv-3' });
    expect(replyFtsRows(db)).toBe(1);

    // And neither re-index broke the coupling.
    expectFtsCoupled(db);
    db.close();
  });

  // 011 keeps 005's INNER JOIN onto orbital_threads in the reply rebuild
  // (011:83-88). A reply whose thread row is absent — a WS arrival out of
  // order — is indexed by the trigger with a NULL conversation_id, and
  // `searchAll` filters `conversation_id = ?`, so such a row is unreachable by
  // any search. The rebuild drops it rather than carrying it forward.
  it('leaves a reply with no parent thread out of reply_fts on the 011 rebuild', () => {
    const db = openThreadChain();
    db.exec(SQL_V10);

    insertLegacyThread(db, 'thread-1', 'realthreadbody');
    insertLegacyReply(db, 'reply-1', 'thread-1', 'realreplybody');
    // No orbital_threads row named `thread-ghost` — there is no FK on
    // orbital_replies.thread_id after 004, so this insert is allowed.
    insertLegacyReply(db, 'reply-orphan', 'thread-ghost', 'orphanreplybody');

    // Fixture: the 005 trigger DID index it, with a NULL conversation_id. So
    // the assertion after the migration is about the rebuild, not about an
    // empty table.
    expect(replyFtsRows(db)).toBe(2);
    expect(matchReplies(db, 'orphanreplybody')).toBe(1);

    db.exec(SQL_V11);

    expect(replyFtsRows(db)).toBe(1);
    expect(
      db
        .prepare('SELECT reply_id FROM reply_fts')
        .all()
        .map((r) => String(r.reply_id)),
    ).toEqual(['reply-1']);
    expect(matchReplies(db, 'orphanreplybody')).toBe(0);
    // The reply row itself is untouched — only its index entry went away.
    expect(scalar(db, 'SELECT COUNT(*) AS n FROM orbital_replies')).toBe(2);
    expectFtsCoupled(db);

    // A later save of that reply re-indexes it through `reply_fts_ai`/`_au`,
    // with a NULL conversation_id, which `searchAll`'s filter still excludes.
    saveReplyRow(db, 'reply-orphan', 'thread-ghost', 'orphanreplybody');
    expect(
      db.prepare('SELECT conversation_id FROM reply_fts WHERE reply_id = ?').get('reply-orphan')!
        .conversation_id,
    ).toBe(null);
    expect(
      scalar(
        db,
        'SELECT COUNT(*) AS n FROM reply_fts WHERE reply_fts MATCH ? AND conversation_id = ?',
        'orphanreplybody',
        'conv-1',
      ),
    ).toBe(0);
    db.close();
  });

  // The whole-chain detector: rows written before the migration (through the
  // 005 triggers, REPLACE duplicates included) and rows written after it, by
  // the repository statements and by direct INSERTs, must ALL end up coupled.
  it('ends with every FTS rowid equal to its parent rowid, and no parentless FTS row', () => {
    const db = openThreadChain();
    db.exec(SQL_V10);

    // Pre-011, under the 005 triggers — including a REPLACE pass, which leaves
    // the pre-migration index genuinely mis-keyed and duplicated.
    insertLegacyThread(db, 'pre-1', 'prebodyone');
    insertLegacyThread(db, 'pre-2', 'prebodytwo');
    insertLegacyReply(db, 'pre-r-1', 'pre-1', 'prereplyone');
    db.prepare(
      `INSERT OR REPLACE INTO orbital_threads (${THREAD_COLUMNS.join(', ')})
       VALUES (?, ?, ?, ?, ?, ?, 'text', 0, 0, NULL, ${TS}, ${TS}, 'synced')`,
    ).run('pre-1', 'conv-1', 'user-1', 'A title', 'prebodyone', 'alice');
    expect(threadFtsRows(db)).toBeGreaterThan(
      scalar(db, 'SELECT COUNT(*) AS n FROM orbital_threads'),
    );

    db.exec(SQL_V11);

    // Post-011: the repository statements, plus direct INSERTs (the WS path).
    saveThreadRow(db, 'post-1', 'postbodyone');
    saveThreadRow(db, 'post-2', 'postbodytwo');
    saveReplyRow(db, 'post-r-1', 'post-1', 'postreplyone');
    saveReplyRow(db, 'post-r-2', 'post-2', 'postreplytwo');
    insertLegacyThread(db, 'post-3', 'postbodythree');
    insertLegacyReply(db, 'post-r-3', 'post-3', 'postreplythree');
    // And a re-save, so at least one row has been through `_au`.
    saveThreadRow(db, 'post-1', 'postbodyoneagain');

    const threads = scalar(db, 'SELECT COUNT(*) AS n FROM orbital_threads');
    const replies = scalar(db, 'SELECT COUNT(*) AS n FROM orbital_replies');
    expect(threads).toBe(5);
    expect(replies).toBe(4);
    // Non-vacuous: there is one index row per source row to check.
    expect(threadFtsRows(db)).toBe(threads);
    expect(replyFtsRows(db)).toBe(replies);

    // No FTS row sits at a rowid other than its parent's, and no FTS row lacks
    // a parent at its rowid.
    expectFtsCoupled(db);
    db.close();
  });

  // The byte-equivalence pin for the move off `INSERT OR REPLACE`. REPLACE left
  // every unlisted column at its default — NULL for the four blob columns — so
  // the UPSERT's `DO UPDATE SET` has to null them explicitly or a re-save would
  // leave stale ciphertext beside fresh plaintext.
  it('clears the encrypted blob columns on a re-save, exactly as REPLACE did', () => {
    const db = openThreadChainThrough011();

    saveThreadRow(db, 'thread-1', 'threadbody');
    saveReplyRow(db, 'reply-1', 'thread-1', 'replybody');

    const blob = new Uint8Array(12).fill(0xc3);
    db.prepare(
      `UPDATE orbital_threads
          SET title_encrypted = ?, title_iv = ?, body_encrypted = ?, body_iv = ?
        WHERE id = ?`,
    ).run(blob, blob, blob, blob, 'thread-1');
    db.prepare('UPDATE orbital_replies SET body_encrypted = ?, body_iv = ? WHERE id = ?').run(
      blob,
      blob,
      'reply-1',
    );

    // Fixture: all six blob columns genuinely hold bytes before the act.
    const threadBlobsBefore = db
      .prepare(
        'SELECT title_encrypted, title_iv, body_encrypted, body_iv FROM orbital_threads WHERE id = ?',
      )
      .get('thread-1')!;
    for (const column of ['title_encrypted', 'title_iv', 'body_encrypted', 'body_iv']) {
      expect(threadBlobsBefore[column]).toHaveLength(12);
    }
    const replyBlobsBefore = db
      .prepare('SELECT body_encrypted, body_iv FROM orbital_replies WHERE id = ?')
      .get('reply-1')!;
    for (const column of ['body_encrypted', 'body_iv']) {
      expect(replyBlobsBefore[column]).toHaveLength(12);
    }

    saveThreadRow(db, 'thread-1', 'threadbody');
    saveReplyRow(db, 'reply-1', 'thread-1', 'replybody');

    const threadBlobsAfter = db
      .prepare(
        'SELECT title_encrypted, title_iv, body_encrypted, body_iv FROM orbital_threads WHERE id = ?',
      )
      .get('thread-1')!;
    expect(threadBlobsAfter).toEqual({
      title_encrypted: null,
      title_iv: null,
      body_encrypted: null,
      body_iv: null,
    });
    const replyBlobsAfter = db
      .prepare('SELECT body_encrypted, body_iv FROM orbital_replies WHERE id = ?')
      .get('reply-1')!;
    expect(replyBlobsAfter).toEqual({ body_encrypted: null, body_iv: null });
    db.close();
  });

  it('leaves the database consistent: integrity_check ok, no FK violations', () => {
    const db = openThreadChain();
    db.exec(SQL_V10);
    insertLegacyThread(db, 'pre-1', 'prebody');
    insertLegacyReply(db, 'pre-r-1', 'pre-1', 'prereply');
    db.exec(SQL_V11);
    saveThreadRow(db, 'post-1', 'postbody');
    saveReplyRow(db, 'post-r-1', 'post-1', 'postreply');
    db.prepare('DELETE FROM orbital_threads WHERE id = ?').run('pre-1');

    expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Migration 011 — committed bench
//
// THIS IS A CI SHAPE GATE, NOT A DEVICE BUDGET. It exists to catch a return to
// the quadratic 005 delete shape (a delete keyed on an UNINDEXED FTS column,
// which scans the whole index per row), not to measure what a phone feels like
// — the device number comes from the smoke, on real hardware.
//
// Measured on node:sqlite (Node 24.23.0 local), 10 000 threads × 5 replies,
// deleting 1 000 threads + their 5 000 replies in one transaction:
//
//   005 (UNINDEXED thread_id/reply_id keying) ......... 42 867 ms
//   011 (rowid keying) ...............................     ~47 ms
//   011 rebuild over the same 10k/50k fixture ........    ~153 ms
//
// The 005 shape is QUADRATIC in the cache size, which is what makes a fixed
// ceiling a valid detector. Probed on this chain with 005's triggers live,
// deleting 10% of the cache: 431 ms at 1 000 threads, 1 960 ms at 2 000 — 4.5x
// the work for 2x the rows. Extrapolated to this fixture's 10 000, ≈ 49 s,
// which is the 42.9 s measured.
//
// Inside this suite (Jest, same machine, fixture seeded through the real
// repository statements rather than the bench script's lean schema), three
// consecutive runs measured: delete 170 / 63 / 107 ms, rebuild 602 / 208 /
// 171 ms. The first run of each is a cold outlier — warm-up, not shape.
//
// The plan quotes a ≤ 100 ms target for the delete and ≤ 1 s for the rebuild.
// Both assertions below are deliberately loosened to a hard 2 000 ms ceiling:
// a hosted CI runner under load is an order of magnitude slower than a quiet
// Mac, and a flaky gate gets deleted. 2 s still leaves ~20x headroom over the
// warm 011 delete number (and >3x over the worst cold rebuild observed) while
// failing by more than 20x against the 42.9 s the 005 shape takes — the
// regression this gate is here to catch.
//
// The FTS row counts are the real assertion in the delete leg: they prove the
// triggers actually kept up rather than being dropped to make the clock happy.
// ---------------------------------------------------------------------------

const BENCH_THREADS = 10_000;
const BENCH_REPLIES_PER_THREAD = 5;
const BENCH_DELETE_THREADS = 1_000;
/** Hard ceiling, not a target. See the block comment above. */
const BENCH_CEILING_MS = 2_000;
const BENCH_TIMEOUT_MS = 60_000;

/**
 * Seed `BENCH_THREADS` threads × `BENCH_REPLIES_PER_THREAD` replies through the
 * REAL repository statements, in one transaction with prepared statements.
 */
function seedBenchFixture(db: DatabaseSync): void {
  const insertThread = db.prepare(SAVE_THREAD_SQL);
  const insertReply = db.prepare(SAVE_REPLY_SQL);
  const body =
    'Lorem ipsum dolor sit amet family picnic at the lake with grandma and the kids '.repeat(3);

  db.exec('BEGIN IMMEDIATE');
  for (let i = 0; i < BENCH_THREADS; i++) {
    insertThread.run(
      `t-${i}`,
      'conv-1',
      'user-1',
      `title ${i}`,
      `${body}${i}`,
      'alice',
      'text',
      0,
      BENCH_REPLIES_PER_THREAD,
      TS,
      TS,
      TS,
      'synced',
      0,
      null,
      null,
    );
    for (let r = 0; r < BENCH_REPLIES_PER_THREAD; r++) {
      insertReply.run(`r-${i}-${r}`, `t-${i}`, 'user-1', body, 'alice', null, 0, TS, TS, 'synced');
    }
  }
  db.exec('COMMIT');
}

describe('migration 011 — CI shape gate (committed bench)', () => {
  it(
    `CI shape gate: the 011 delete path stays linear at ${BENCH_THREADS} threads / ${
      BENCH_THREADS * BENCH_REPLIES_PER_THREAD
    } replies`,
    () => {
      const db = openThreadChainThrough011();
      seedBenchFixture(db);

      // Fixture: the triggers indexed every row on the way in.
      expect(threadFtsRows(db)).toBe(BENCH_THREADS);
      expect(replyFtsRows(db)).toBe(BENCH_THREADS * BENCH_REPLIES_PER_THREAD);

      const deleteReplies = db.prepare('DELETE FROM orbital_replies WHERE thread_id = ?');
      const deleteThread = db.prepare('DELETE FROM orbital_threads WHERE id = ?');

      const started = performance.now();
      db.exec('BEGIN IMMEDIATE');
      for (let i = 0; i < BENCH_DELETE_THREADS; i++) {
        deleteReplies.run(`t-${i}`);
        deleteThread.run(`t-${i}`);
      }
      db.exec('COMMIT');
      const elapsed = performance.now() - started;

      // The real assertion: the triggers kept up, by the rowid, for all 6 000
      // deleted rows.
      expect(threadFtsRows(db)).toBe(BENCH_THREADS - BENCH_DELETE_THREADS);
      expect(replyFtsRows(db)).toBe(
        (BENCH_THREADS - BENCH_DELETE_THREADS) * BENCH_REPLIES_PER_THREAD,
      );

      // eslint-disable-next-line no-console -- the measured number is the point of a bench; CI logs it beside the pass
      console.log(
        `[011 shape gate] delete ${BENCH_DELETE_THREADS} threads + ${
          BENCH_DELETE_THREADS * BENCH_REPLIES_PER_THREAD
        } replies: ${elapsed.toFixed(1)} ms (005 shape: 42 867 ms, 011 measured ~47 ms, ceiling ${BENCH_CEILING_MS} ms)`,
      );
      expect(elapsed).toBeLessThan(BENCH_CEILING_MS);
      db.close();
    },
    BENCH_TIMEOUT_MS,
  );

  it(
    `CI shape gate: the 011 rebuild stays bounded at ${BENCH_THREADS} threads / ${
      BENCH_THREADS * BENCH_REPLIES_PER_THREAD
    } replies`,
    () => {
      // Pre-011 chain: the 005 triggers index the fixture on the way in, which
      // is the state a real device's migration starts from.
      const db = openThreadChain();
      db.exec(SQL_V10);
      seedBenchFixture(db);

      expect(threadFtsRows(db)).toBe(BENCH_THREADS);
      expect(replyFtsRows(db)).toBe(BENCH_THREADS * BENCH_REPLIES_PER_THREAD);

      const started = performance.now();
      db.exec(SQL_V11);
      const elapsed = performance.now() - started;

      // One index row per source row afterwards, every one coupled.
      expect(threadFtsRows(db)).toBe(BENCH_THREADS);
      expect(replyFtsRows(db)).toBe(BENCH_THREADS * BENCH_REPLIES_PER_THREAD);
      expectFtsCoupled(db);

      // eslint-disable-next-line no-console -- the measured number is the point of a bench; CI logs it beside the pass
      console.log(
        `[011 shape gate] rebuild at ${BENCH_THREADS} threads / ${
          BENCH_THREADS * BENCH_REPLIES_PER_THREAD
        } replies: ${elapsed.toFixed(1)} ms (measured ~153 ms, ceiling ${BENCH_CEILING_MS} ms)`,
      );
      expect(elapsed).toBeLessThan(BENCH_CEILING_MS);
      db.close();
    },
    BENCH_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// Migration 012 — the thread-prune quarantine table (#923 PR B2)
//
// 012 only CREATEs, but it is executed on the REAL chain rather than alone:
// what has to be proved is that adding it leaves 011's FTS coupling and all
// six triggers in place, which is only observable with them present.
// ---------------------------------------------------------------------------

const QUARANTINE_COLUMNS: Record<string, { type: string; notnull: number; pk: number }> = {
  thread_id: { type: 'TEXT', notnull: 0, pk: 1 },
  conversation_id: { type: 'TEXT', notnull: 1, pk: 0 },
  first_404_at_ms: { type: 'INTEGER', notnull: 0, pk: 0 },
  last_checked_at_ms: { type: 'INTEGER', notnull: 1, pk: 0 },
  last_outcome: { type: 'TEXT', notnull: 1, pk: 0 },
  confirmations: { type: 'INTEGER', notnull: 1, pk: 0 },
};

function openChainThrough012(): DatabaseSync {
  const db = openThreadChainThrough011();
  db.exec(SQL_V12);
  return db;
}

describe('migration 012 DDL (executed on the real 001→004→005→010→011→012 chain)', () => {
  it('012 creates the table and index on the real chain', () => {
    expect(V12).toBe(12);
    expect(V12).toBe(V11 + 1);
    const db = openChainThrough012();

    const columns = db
      .prepare('PRAGMA table_info(thread_prune_quarantine)')
      .all() as { name: string; type: string; notnull: number; pk: number }[];

    // Exactly these six columns, no more: the repository binds them
    // positionally and the row shape is the quarantine contract.
    expect(columns.map((c) => c.name).sort()).toEqual(Object.keys(QUARANTINE_COLUMNS).sort());
    for (const col of columns) {
      const expected = QUARANTINE_COLUMNS[col.name];
      expect({ name: col.name, type: col.type, notnull: col.notnull, pk: col.pk }).toEqual({
        name: col.name,
        ...expected,
      });
    }

    // The index the per-orbit reads and the dissolved-orbit reconcile need,
    // on the column that is readable without joining a thread row.
    const indexes = db
      .prepare('PRAGMA index_list(thread_prune_quarantine)')
      .all() as { name: string }[];
    expect(indexes.map((i) => i.name)).toContain('idx_thread_prune_quarantine_conversation');
    const indexed = db
      .prepare('PRAGMA index_info(idx_thread_prune_quarantine_conversation)')
      .all() as { name: string }[];
    expect(indexed.map((c) => c.name)).toEqual(['conversation_id']);

    db.close();
  });

  it('accepts both row kinds: a bookkeeping row (first_404_at_ms NULL) and a quarantine', () => {
    const db = openChainThrough012();
    const insert = db.prepare(
      `INSERT INTO thread_prune_quarantine
         (thread_id, conversation_id, first_404_at_ms, last_checked_at_ms, last_outcome, confirmations)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insert.run('t-book', 'conv-1', null, TS, 'other', 0);
    insert.run('t-hidden', 'conv-1', TS, TS, '404', 1);

    expect(
      scalar(
        db,
        'SELECT COUNT(*) AS n FROM thread_prune_quarantine WHERE first_404_at_ms IS NOT NULL',
      ),
    ).toBe(1);
    // `confirmations` defaults to 0 when the writer omits it.
    db.prepare(
      `INSERT INTO thread_prune_quarantine
         (thread_id, conversation_id, last_checked_at_ms, last_outcome)
       VALUES ('t-default', 'conv-1', ?, '200')`,
    ).run(TS);
    expect(
      scalar(db, "SELECT confirmations AS n FROM thread_prune_quarantine WHERE thread_id = 't-default'"),
    ).toBe(0);

    db.close();
  });

  it('rejects a NULL last_checked_at_ms and a duplicate thread_id', () => {
    const db = openChainThrough012();
    expect(() =>
      db
        .prepare(
          `INSERT INTO thread_prune_quarantine
             (thread_id, conversation_id, last_checked_at_ms, last_outcome)
           VALUES ('t-1', 'conv-1', NULL, 'other')`,
        )
        .run(),
    ).toThrow(/NOT NULL/i);

    db.prepare(
      `INSERT INTO thread_prune_quarantine
         (thread_id, conversation_id, last_checked_at_ms, last_outcome)
       VALUES ('t-1', 'conv-1', ?, 'other')`,
    ).run(TS);
    expect(() =>
      db
        .prepare(
          `INSERT INTO thread_prune_quarantine
             (thread_id, conversation_id, last_checked_at_ms, last_outcome)
           VALUES ('t-1', 'conv-2', ?, 'other')`,
        )
        .run(TS),
    ).toThrow(/UNIQUE|PRIMARY KEY/i);

    db.close();
  });

  it('re-running 012 is a no-op (IF NOT EXISTS), and it touches nothing 011 built', () => {
    const db = openChainThrough012();
    // A thread and a reply indexed by the 011 triggers before 012 re-runs.
    insertLegacyThread(db, 'thread-012');
    insertLegacyReply(db, 'reply-012', 'thread-012');
    const threadRows = threadFtsRows(db);
    const replyRows = replyFtsRows(db);

    expect(() => db.exec(SQL_V12)).not.toThrow();

    // All six 011 triggers still exist, and the index content is untouched.
    const triggers = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
      .all() as { name: string }[];
    expect(triggers.map((t) => t.name)).toEqual([
      'reply_fts_ad',
      'reply_fts_ai',
      'reply_fts_au',
      'thread_fts_ad',
      'thread_fts_ai',
      'thread_fts_au',
    ]);
    expect(threadFtsRows(db)).toBe(threadRows);
    expect(replyFtsRows(db)).toBe(replyRows);
    expectFtsCoupled(db);

    db.close();
  });

  it('a quarantine row outlives the thread row it names (no FK, and the hard delete needs that)', () => {
    const db = openChainThrough012();
    insertLegacyThread(db, 'thread-doomed');
    db.prepare(
      `INSERT INTO thread_prune_quarantine
         (thread_id, conversation_id, first_404_at_ms, last_checked_at_ms, last_outcome, confirmations)
       VALUES ('thread-doomed', 'conv-1', ?, ?, '404', 2)`,
    ).run(TS, TS);

    // The hard-delete pass deletes the thread row first and clears the
    // quarantine afterwards; an FK here would abort that order (or cascade the
    // evidence away before it was acted on).
    db.exec("DELETE FROM orbital_threads WHERE id = 'thread-doomed'");

    expect(scalar(db, 'SELECT COUNT(*) AS n FROM thread_prune_quarantine')).toBe(1);
    db.close();
  });
});
