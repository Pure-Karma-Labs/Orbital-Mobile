import { DatabaseSync } from 'node:sqlite';
import { closeDatabase } from '../../connection';
import { SECONDS_CEILING } from '../../timestampUnits';
import { makeDb } from '../../testUtils/dbMockHelpers';
import {
  saveThread,
  saveThreadBatch,
  getThreadIdsForConversation,
  getThreadPruneFacts,
  getRecentThreadsForConversation,
  getThreadsByIds,
  getThread,
  getConversationIdsWithThreads,
  deleteThread,
  deleteThreadsForConversation,
  clearAllThreads,
} from '../../repositories/threadRepository';
import { makeThread } from '../../../testUtils/makeThread';
import type { Thread } from '../../../types/store';

jest.mock('@op-engineering/op-sqlite', () => ({
  open: jest.fn(() => ({
    executeSync: jest.fn(() => ({ rows: [], rowsAffected: 0 })),
    close: jest.fn(),
  })),
}));

/**
 * The quarantine Set this suite controls (#923 PR B2).
 *
 * `threadRepository` imports `getQuarantinedIdSet` DIRECTLY, so the module is
 * mocked rather than seeded through SQLite: the exclusion contract under test
 * is "which reads consult the Set", and a mock states that without also
 * depending on migration 012, the session cache or the fail-open read path
 * (all of which `threadQuarantineRepository.test.ts` owns).
 */
let mockQuarantinedIds: Set<string> = new Set();

jest.mock('../../repositories/threadQuarantineRepository', () => ({
  getQuarantinedIdSet: () => mockQuarantinedIds,
}));

const sampleThread: Thread = makeThread({
  id: 'thread-1',
  conversationId: 'conv-1',
  authorId: 'user-1',
  authorUsername: 'alice',
  title: 'Hello world',
  body: 'First post',
  contentType: 'text',
  pinned: false,
  replyCount: 3,
  lastReplyAt: 1700000000000,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  syncStatus: 'synced',
});

/** A row as SQLite returns it, with the migration-010 columns present. */
function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'thread-1',
    conversation_id: 'conv-1',
    author_id: 'user-1',
    author_username: 'alice',
    title: 'Hello',
    body: 'World',
    content_type: 'text',
    pinned: 0,
    reply_count: 0,
    last_reply_at: null,
    created_at: 1758800000123,
    updated_at: 1758800000123,
    sync_status: 'synced',
    is_import: 0,
    import_source: null,
    media_count: 0,
    ...overrides,
  };
}

/** Run one SELECT-by-id through the repository and return the mapped Thread. */
function readRow(raw: Record<string, unknown>): Thread {
  const exec = jest.fn((sql: string) => {
    if (typeof sql === 'string' && sql.includes('WHERE id = ?')) {
      return { rows: [raw], rowsAffected: 0 };
    }
    return { rows: [], rowsAffected: 0 };
  });
  makeDb(exec);
  const thread = getThread('thread-1');
  expect(thread).not.toBeNull();
  return thread as Thread;
}

/**
 * The params array of the UPSERT a `saveThread` call emitted.
 *
 * Located by `ON CONFLICT(id) DO UPDATE` — the clause migration 011 depends on
 * (#923). REPLACE would take a new rowid and orphan the thread's FTS row, so
 * this locator fails loudly if the statement ever regresses to that form.
 */
function insertParams(thread: Thread): unknown[] {
  const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
  makeDb(exec);
  saveThread(thread);
  const insertCall = exec.mock.calls.find(
    (c) => typeof c[0] === 'string' && (c[0] as string).includes('ON CONFLICT(id) DO UPDATE'),
  ) as unknown as [string, unknown[]];
  expect(insertCall).toBeDefined();
  return insertCall[1];
}

/** A `getThreadPruneFacts` row: the four columns that read alone, nothing else. */
function factsRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'thread-1',
    author_id: 'user-1',
    created_at: 1758800000123,
    sync_status: 'synced',
    ...overrides,
  };
}

/**
 * Run one read through a SELECT-answering mock and hand back the statement it
 * emitted, so a case can assert on the SQL text as well as on the result.
 */
function captureSelect<T>(
  rows: Record<string, unknown>[],
  read: () => T,
): { result: T; sql: string; params: unknown[]; selects: [string, unknown[]][] } {
  const exec = jest.fn((sql: string) => {
    if (typeof sql === 'string' && sql.includes('SELECT')) {
      return { rows, rowsAffected: 0 };
    }
    return { rows: [], rowsAffected: 0 };
  });
  makeDb(exec);
  const result = read();
  const selects = exec.mock.calls.filter(
    (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT'),
  ) as unknown as [string, unknown[]][];
  return { result, sql: selects[0]?.[0], params: selects[0]?.[1], selects };
}

describe('threadRepository', () => {
  beforeEach(() => {
    mockQuarantinedIds = new Set();
  });

  afterEach(() => {
    closeDatabase();
    jest.clearAllMocks();
  });

  describe('saveThread', () => {
    it('executes the UPSERT with correct params and writes epoch MILLISECONDS (#844)', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      saveThread(sampleThread);

      const insertCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('ON CONFLICT(id) DO UPDATE'),
      ) as unknown as [string, unknown[]];
      expect(insertCall).toBeDefined();
      const params = insertCall[1];
      expect(params[0]).toBe('thread-1');
      expect(params[1]).toBe('conv-1');
      // No ms→s division since #844: the ms value is bound verbatim.
      // params: [9]=last_reply_at, [10]=created_at, [11]=updated_at
      expect(params[9]).toBe(1700000000000);
      expect(params[10]).toBe(1700000000000);
      expect(params[11]).toBe(1700000000000);
      // pinned false → 0
      expect(params[7]).toBe(0);
    });

    it('floors fractional ms without dividing', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      saveThread({
        ...sampleThread,
        lastReplyAt: 1758800000123.7,
        createdAt: 1758800000123.7,
        updatedAt: 1758800000456.2,
      });

      const insertCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('ON CONFLICT(id) DO UPDATE'),
      ) as unknown as [string, unknown[]];
      expect(insertCall).toBeDefined();
      const params = insertCall[1];
      expect(params[9]).toBe(1758800000123);
      expect(params[10]).toBe(1758800000123);
      expect(params[11]).toBe(1758800000456);
    });

    it('binds null for a null lastReplyAt', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      saveThread({ ...sampleThread, lastReplyAt: null });

      const insertCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('ON CONFLICT(id) DO UPDATE'),
      ) as unknown as [string, unknown[]];
      expect(insertCall).toBeDefined();
      expect(insertCall[1][9]).toBeNull();
    });

    it('upserts on id, never REPLACEs, and keeps every column in DO UPDATE SET (#923)', () => {
      // Migration 011 keys thread_fts on orbital_threads.rowid. `INSERT OR
      // REPLACE` deletes the row and inserts a new one — a NEW rowid — which
      // orphans the old FTS row permanently, so the statement MUST stay an
      // UPSERT. And because REPLACE used to reset every unlisted column to its
      // default, `DO UPDATE SET` has to name all of them; the four blob NULLs
      // at the end are exactly what makes the UPSERT byte-equivalent to the
      // REPLACE it replaced (a kept-stale title_encrypted would make
      // decryption-on-read disagree with the plaintext columns).
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      saveThread(sampleThread);

      const sql = (
        exec.mock.calls.find(
          (c) => typeof c[0] === 'string' && (c[0] as string).includes('INTO orbital_threads'),
        ) as unknown as [string, unknown[]]
      )[0];
      expect(sql).toBeDefined();
      expect(sql).toContain('ON CONFLICT(id) DO UPDATE SET');
      expect(sql).not.toContain('INSERT OR REPLACE');
      expect(sql).toMatch(/^INSERT INTO orbital_threads/);

      // Every non-id column takes the incoming value.
      for (const col of [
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
        'is_import',
        'import_source',
        'media_count',
      ]) {
        expect(sql).toContain(`${col} = excluded.${col}`);
      }

      // Every encrypted blob column is cleared.
      for (const col of ['title_encrypted', 'title_iv', 'body_encrypted', 'body_iv']) {
        expect(sql).toContain(`${col} = NULL`);
        expect(sql).not.toContain(`${col} = excluded.${col}`);
      }
    });

    it('a NULL reply_count does not abort the save (#923)', () => {
      // `replyCount` is typed `number`, so this is server/WS data that
      // VIOLATES the type — hence the cast. It matters because of the
      // statement form: under the old `INSERT OR REPLACE` a NULL bound into
      // this NOT NULL-with-default column silently took the column default,
      // while the UPSERT ABORTS on it. That abort propagates out of
      // `saveThreadBatch`'s transaction, which the caller catches per page —
      // so ONE thread arriving with a null replyCount cost the WHOLE page its
      // local cache, invisibly. Coalesced at the bind, not in the SQL.
      const nullParams = insertParams({
        ...sampleThread,
        replyCount: null,
      } as unknown as Thread);
      // Index 8 is the reply_count position: id, conversation_id, author_id,
      // title, body, author_username, content_type, pinned, reply_count.
      expect(nullParams[8]).toBe(0);
      expect(nullParams[8]).not.toBeNull();
      // Still 16 params, and still the UPSERT (insertParams locates the
      // statement by `ON CONFLICT(id) DO UPDATE`, so it is proof of both).
      expect(nullParams).toHaveLength(16);

      // `undefined` is the other shape a missing field arrives in.
      const undefParams = insertParams({
        ...sampleThread,
        replyCount: undefined,
      } as unknown as Thread);
      expect(undefParams[8]).toBe(0);

      // A real count is untouched — 0 is a floor, not an override.
      expect(insertParams({ ...sampleThread, replyCount: 3 })[8]).toBe(3);
    });

    it('a NULL content_type or sync_status does not abort the save either (#923)', () => {
      // The SAME regression as the reply_count case above, on the two sibling
      // NOT NULL-with-DEFAULT columns (migration 004: content_type TEXT NOT
      // NULL DEFAULT 'text', sync_status TEXT NOT NULL DEFAULT 'synced').
      // Measured on node:sqlite: REPLACE substituted the column default for a
      // NULL, the UPSERT raises "NOT NULL constraint failed" on BOTH the insert
      // and the DO UPDATE half. Each bind restores that column's own default.
      const params = insertParams({
        ...sampleThread,
        contentType: null,
        syncStatus: null,
      } as unknown as Thread);
      // [6] = content_type, [12] = sync_status.
      expect(params[6]).toBe('text');
      expect(params[12]).toBe('synced');
      expect(params).toHaveLength(16);

      const undef = insertParams({
        ...sampleThread,
        contentType: undefined,
        syncStatus: undefined,
      } as unknown as Thread);
      expect(undef[6]).toBe('text');
      expect(undef[12]).toBe('synced');

      // Real values ride through untouched.
      const real = insertParams({ ...sampleThread, contentType: 'media', syncStatus: 'pending' });
      expect(real[6]).toBe('media');
      expect(real[12]).toBe('pending');
    });

    it('keeps an empty-string syncStatus unsynced rather than defaulting it (#923)', () => {
      // `??`, never `||`. The prune treats anything other than 'synced' as a
      // SHIELD (getThreadPruneFacts returns the raw column), so coalescing ''
      // to 'synced' would quietly un-shield a thread — the one direction this
      // fold must not take.
      const params = insertParams({ ...sampleThread, syncStatus: '' } as unknown as Thread);
      expect(params[12]).toBe('');
    });

    it('no-ops when database is not initialized', () => {
      saveThread(sampleThread);
      // No crash, no calls — isDatabaseInitialized() returns false
    });
  });

  // -------------------------------------------------------------------------
  // Migration 010 import-display columns (#927)
  // -------------------------------------------------------------------------

  describe('import display columns (migration 010)', () => {
    it('appends is_import, import_source and media_count at params 14-16', () => {
      const params = insertParams(
        makeThread({ isImport: true, importSource: 'instagram', mediaCount: 4 }),
      );

      // The column list and the placeholder count must have grown together:
      // a mismatch binds media_count into sync_status.
      expect(params).toHaveLength(16);
      // The pre-existing positions are undisturbed — this is an APPEND.
      expect(params[12]).toBe('synced');
      expect(params[13]).toBe(1);
      expect(params[14]).toBe('instagram');
      expect(params[15]).toBe(4);
    });

    it('binds 0 / null / null for an ordinary thread with an unknown count', () => {
      const params = insertParams(
        makeThread({ isImport: false, importSource: null, mediaCount: null }),
      );
      expect(params[13]).toBe(0);
      expect(params[14]).toBeNull();
      expect(params[15]).toBeNull();
    });

    it('floors a fractional media count', () => {
      expect(insertParams(makeThread({ mediaCount: 3.9 }))[15]).toBe(3);
    });

    it('round-trips an imported row', () => {
      const thread = readRow(row({ is_import: 1, import_source: 'facebook', media_count: 2 }));
      expect(thread.isImport).toBe(true);
      expect(thread.importSource).toBe('facebook');
      expect(thread.mediaCount).toBe(2);
    });

    it('hydrates a pre-010 row (columns absent) as non-import with an unknown count', () => {
      const legacy = row();
      delete legacy.is_import;
      delete legacy.import_source;
      delete legacy.media_count;

      const thread = readRow(legacy);
      expect(thread.isImport).toBe(false);
      expect(thread.importSource).toBeNull();
      expect(thread.mediaCount).toBeNull();
    });

    it('reads a junk import_source as null', () => {
      expect(readRow(row({ is_import: 1, import_source: 'myspace' })).importSource).toBeNull();
      expect(readRow(row({ is_import: 1, import_source: 'Facebook' })).importSource).toBeNull();
      expect(readRow(row({ is_import: 1, import_source: 7 })).importSource).toBeNull();
    });

    it('accepts only an exact 1 as the import flag', () => {
      expect(readRow(row({ is_import: 0 })).isImport).toBe(false);
      expect(readRow(row({ is_import: null })).isImport).toBe(false);
      // A truthy-but-not-1 value is a value this app never wrote.
      expect(readRow(row({ is_import: 2 })).isImport).toBe(false);
      expect(readRow(row({ is_import: '1' })).isImport).toBe(false);
    });

    it('reads a negative, fractional or non-numeric media_count as unknown', () => {
      expect(readRow(row({ media_count: -1 })).mediaCount).toBeNull();
      expect(readRow(row({ media_count: 1.5 })).mediaCount).toBeNull();
      expect(readRow(row({ media_count: '3' })).mediaCount).toBeNull();
      expect(readRow(row({ media_count: null })).mediaCount).toBeNull();
      // Zero is a KNOWN count, not an unknown one.
      expect(readRow(row({ media_count: 0 })).mediaCount).toBe(0);
    });
  });

  describe('saveThreadBatch', () => {
    it('wraps inserts in BEGIN IMMEDIATE / COMMIT', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      saveThreadBatch('conv-1', [sampleThread]);

      const sqlCalls = exec.mock.calls.map((c) => c[0]);
      expect(sqlCalls).toContain('BEGIN IMMEDIATE');
      expect(sqlCalls).toContain('COMMIT');
    });

    it('ROLLBACKs on error', () => {
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('INSERT')) throw new Error('disk full');
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      expect(() => saveThreadBatch('conv-1', [sampleThread])).toThrow('disk full');
      const sqlCalls = exec.mock.calls.map((c) => c[0]);
      expect(sqlCalls).toContain('ROLLBACK');
      expect(sqlCalls).not.toContain('COMMIT');
    });

    it('no-ops on empty array', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 0 }));
      makeDb(exec);

      saveThreadBatch('conv-1', []);
      const sqlCalls = exec.mock.calls.map((c) => c[0]);
      expect(sqlCalls).not.toContain('BEGIN IMMEDIATE');
    });
  });

  // -------------------------------------------------------------------------
  // The two reads that replaced getThreadsForConversation (#923 PR B2)
  //
  // The unbounded, fully-mapped `getThreadsForConversation` is GONE. What used
  // to read every row of a conversation now reads the two shapes it actually
  // needs: ids only (`getThreadIdsForConversation`) and the four facts the
  // prune conjunction tests (`getThreadPruneFacts`). The #844 mixed-unit cases
  // that proved the old read normalised `created_at` live on the facts read —
  // it is the one that now compares that value against a server-derived ms
  // boundary. The row-MAPPER assertions from the same block (pinned /
  // authorUsername / a null last_reply_at stays null) moved onto
  // `getThreadsByIds`, the read that still maps full `Thread`s through
  // `mapRowToThread`; the facts shape carries neither column.
  // -------------------------------------------------------------------------

  describe('getThreadIdsForConversation (#923 PR B2)', () => {
    it('selects ids only, by conversation_id, and returns every cached id', () => {
      const { result, sql, params } = captureSelect(
        [{ id: 'thread-1' }, { id: 'thread-2' }, { id: 'thread-3' }],
        () => getThreadIdsForConversation('conv-1'),
      );

      expect(sql).toContain('SELECT id FROM orbital_threads');
      expect(sql).toContain('WHERE conversation_id = ?');
      expect(params).toEqual(['conv-1']);
      // EVERY cached id. This is the read a DECISION is taken on: a row the
      // pass never saw is a row it never considered.
      expect(result).toEqual(['thread-1', 'thread-2', 'thread-3']);
    });

    it('emits NO LIMIT, NO OFFSET and no range WHERE on the timestamp columns', () => {
      // The no-limit rule lives on this function (see its docstring). A bound
      // would silently shrink what "cached" means, and `created_at` is
      // MIXED-UNIT (#844), so a range predicate on it is not even meaningful
      // without a backfill migration. Asserted on the statement text, the way
      // the `getRecentThreadsForConversation` case asserts its own absences.
      const { sql } = captureSelect([{ id: 'thread-1' }], () =>
        getThreadIdsForConversation('conv-1'),
      );

      expect(sql).not.toContain('LIMIT');
      expect(sql).not.toContain('OFFSET');
      expect(sql).not.toContain('WHERE created_at');
      expect(sql).not.toContain('created_at >');
      expect(sql).not.toContain('created_at <');
      expect(sql).not.toContain('last_reply_at');
    });

    it('returns empty array when database not initialized', () => {
      expect(getThreadIdsForConversation('conv-1')).toEqual([]);
    });
  });

  describe('getThreadPruneFacts (#923 PR B2)', () => {
    it('tolerantly reads a legacy epoch-SECONDS row (< 1e11) as ms (#844)', () => {
      // Relocated from the deleted `getThreadsForConversation` block, and this
      // is now the read that MATTERS for it: the facts' `createdAt` is compared
      // against a millisecond boundary, so a raw seconds value would look ~55
      // years old and clear every lower bound the conjunction applies.
      const { result } = captureSelect([factsRow({ created_at: 1700000000 })], () =>
        getThreadPruneFacts(['thread-1']),
      );

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('thread-1');
      expect(result[0].authorId).toBe('user-1');
      expect(result[0].createdAt).toBe(1700000000000);
    });

    it('reads a post-#844 epoch-ms row (>= 1e11) unchanged', () => {
      const { result } = captureSelect([factsRow({ created_at: 1758800000123 })], () =>
        getThreadPruneFacts(['thread-1']),
      );

      expect(result).toHaveLength(1);
      // >= 1e11 → already ms, used as-is
      expect(result[0].createdAt).toBe(1758800000123);
    });

    it('maps a mixed-precision pair to the correct chronological order', () => {
      // thread-old was written before #844 (seconds); thread-new after (ms).
      // thread-old's wall-clock time is earlier, and the mapped values must
      // preserve that ordering despite the different raw precisions.
      const { result } = captureSelect(
        [
          factsRow({ id: 'thread-old', created_at: 1758800000 }), // seconds
          factsRow({ id: 'thread-new', created_at: 1758800000123 }), // ms: 123 ms later
        ],
        () => getThreadPruneFacts(['thread-old', 'thread-new']),
      );

      expect(result).toHaveLength(2);
      const older = result.find((f) => f.id === 'thread-old')!;
      const newer = result.find((f) => f.id === 'thread-new')!;
      expect(older.createdAt).toBe(1758800000000);
      expect(newer.createdAt).toBe(1758800000123);
      expect(older.createdAt).toBeLessThan(newer.createdAt);
    });

    it('binds one placeholder per id', () => {
      const { sql, params } = captureSelect(
        [factsRow({ id: 'thread-1' }), factsRow({ id: 'thread-2' })],
        () => getThreadPruneFacts(['thread-1', 'thread-2']),
      );

      expect(sql).toContain('WHERE id IN (?, ?)');
      expect(params).toEqual(['thread-1', 'thread-2']);
      // Four columns and no more: no decrypt, no `SELECT *`.
      expect(sql).toContain('SELECT id, author_id, created_at, sync_status');
      expect(sql).not.toContain('SELECT *');
    });

    it('de-duplicates ids', () => {
      const { params } = captureSelect([], () =>
        getThreadPruneFacts(['thread-1', 'thread-1', 'thread-2']),
      );
      expect(params).toEqual(['thread-1', 'thread-2']);
    });

    it('queries nothing for an empty id list', () => {
      // The healthy per-page case: the cheap set predicates leave no survivors,
      // so this read must cost no statement at all.
      const { result, selects } = captureSelect([], () => getThreadPruneFacts([]));
      expect(result).toEqual([]);
      expect(selects).toHaveLength(0);
    });

    it('chunks 250 ids into statements of 200 + 50 and unions the rows', () => {
      const ids = Array.from({ length: 250 }, (_, i) => `thread-${i}`);
      let call = 0;
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('SELECT')) {
          return { rows: [factsRow({ id: `chunk-${call++}` })], rowsAffected: 0 };
        }
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      const facts = getThreadPruneFacts(ids);

      const selects = exec.mock.calls.filter(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT'),
      ) as unknown as [string, unknown[]][];
      expect(selects).toHaveLength(2);
      expect(selects[0][1]).toHaveLength(200);
      expect(selects[1][1]).toHaveLength(50);
      expect(facts.map((f) => f.id)).toEqual(['chunk-0', 'chunk-1']);
    });

    it('returns the RAW sync_status and never defaults it to "synced"', () => {
      // `mapRowToThread` defaults a missing sync_status to 'synced' for
      // DISPLAY. On the decision path that fallback is the dangerous
      // direction: the caller tests `=== 'synced'`, so anything else SHIELDS
      // the thread, and reading "unknown" as "fully synced, safe to consider"
      // is exactly how an unsynced local thread would become prunable.
      const pending = captureSelect([factsRow({ sync_status: 'pending' })], () =>
        getThreadPruneFacts(['thread-1']),
      );
      expect(pending.result[0].syncStatus).toBe('pending');

      const junk = captureSelect([factsRow({ sync_status: 'wat' })], () =>
        getThreadPruneFacts(['thread-1']),
      );
      expect(junk.result[0].syncStatus).toBe('wat');
      expect(junk.result[0].syncStatus).not.toBe('synced');

      const noColumn = factsRow();
      delete noColumn.sync_status;
      const absent = captureSelect([noColumn], () => getThreadPruneFacts(['thread-1']));
      expect(absent.result[0].syncStatus).toBeUndefined();
      expect(absent.result[0].syncStatus).not.toBe('synced');
    });

    it('maps a non-finite created_at to 0, not NaN', () => {
      // `toMillis`' floor. 0 is a value `isValidTimestamp` REJECTS, so a junk
      // row fails the conjunction; a NaN would make every comparison false and
      // could clear a gate by accident depending on which way it is written.
      const nan = captureSelect([factsRow({ created_at: Number.NaN })], () =>
        getThreadPruneFacts(['thread-1']),
      );
      expect(nan.result[0].createdAt).toBe(0);
      expect(Number.isNaN(nan.result[0].createdAt)).toBe(false);

      // What SQLite actually stores for a NaN bind is NULL, so cover that too.
      const nul = captureSelect([factsRow({ created_at: null })], () =>
        getThreadPruneFacts(['thread-1']),
      );
      expect(nul.result[0].createdAt).toBe(0);
    });

    it('returns empty array when database not initialized', () => {
      expect(getThreadPruneFacts(['thread-1'])).toEqual([]);
    });
  });

  describe('getThread', () => {
    it('returns null when not found', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 0 }));
      makeDb(exec);
      expect(getThread('nonexistent')).toBeNull();
    });

    it('tolerantly reads a legacy epoch-SECONDS row fetched by id as ms (#844)', () => {
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('WHERE id = ?')) {
          return {
            rows: [{
              id: 'thread-legacy',
              conversation_id: 'conv-1',
              author_id: 'user-1',
              author_username: 'alice',
              title: 'Old',
              body: 'Row',
              content_type: 'text',
              pinned: 0,
              reply_count: 0,
              last_reply_at: 1700000000,
              created_at: 1700000000,
              updated_at: 1700000000,
              sync_status: 'synced',
            }],
            rowsAffected: 0,
          };
        }
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      const thread = getThread('thread-legacy');
      expect(thread).not.toBeNull();
      expect(thread!.createdAt).toBe(1700000000000);
      expect(thread!.updatedAt).toBe(1700000000000);
      expect(thread!.lastReplyAt).toBe(1700000000000);
    });
  });

  describe('getConversationIdsWithThreads', () => {
    it('returns distinct conversation IDs', () => {
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('DISTINCT')) {
          return { rows: [{ conversation_id: 'c1' }, { conversation_id: 'c2' }], rowsAffected: 0 };
        }
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);
      expect(getConversationIdsWithThreads()).toEqual(['c1', 'c2']);
    });
  });

  describe('delete operations', () => {
    it('deleteThread executes DELETE with id param', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);
      deleteThread('thread-1');
      const deleteCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('DELETE'),
      ) as unknown as [string, unknown[]];
      expect(deleteCall).toBeDefined();
      expect(deleteCall[1]).toEqual(['thread-1']);
    });

    it('deleteThreadsForConversation deletes by conversation_id', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 3 }));
      makeDb(exec);
      deleteThreadsForConversation('conv-1');
      const deleteCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('DELETE'),
      ) as unknown as [string, unknown[]];
      expect(deleteCall).toBeDefined();
      expect(deleteCall[1]).toEqual(['conv-1']);
    });

    it('clearAllThreads deletes all rows', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 10 }));
      makeDb(exec);
      clearAllThreads();
      const deleteCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('DELETE FROM orbital_threads'),
      ) as unknown as [string, unknown[]];
      expect(deleteCall).toBeDefined();
    });
  });

  describe('getRecentThreadsForConversation (#923)', () => {
    it('binds the conversation and the LIMIT, and orders by ACTIVITY', () => {
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('SELECT')) {
          return { rows: [row({ id: 'thread-1' })], rowsAffected: 0 };
        }
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      const threads = getRecentThreadsForConversation('conv-1', 200);

      const select = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT'),
      ) as unknown as [string, unknown[]];
      // Both lists sort by the newer of the two columns, so the bounded read
      // has to cut on that value and not on created_at alone.
      expect(select[0]).toContain('last_reply_at');
      expect(select[0]).toContain('LIMIT ?');
      // No range predicate on the mixed-unit columns (#844) — the LIMIT alone.
      // (The ORDER BY compares them against the seconds CEILING, which is a
      // unit normalisation, not a filter: it decides order, never existence.)
      expect(select[0]).not.toContain('WHERE created_at');
      expect(select[0]).not.toContain('created_at >');
      // The ceiling is BOUND, never interpolated into the statement.
      expect(select[0]).not.toContain('100000000000');
      expect(select[1]).toEqual(['conv-1', SECONDS_CEILING, SECONDS_CEILING, SECONDS_CEILING, 200]);
      expect(threads).toHaveLength(1);
      expect(threads[0].id).toBe('thread-1');
    });

    it('floors a fractional limit', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 0 }));
      makeDb(exec);

      getRecentThreadsForConversation('conv-1', 200.9);

      const select = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT'),
      ) as unknown as [string, unknown[]];
      expect(select[1][select[1].length - 1]).toBe(200);
    });

    it('EXECUTED: the activity order keeps a thread replied to today, in either unit', () => {
      // op-sqlite is mocked everywhere in this file, so the assertions above
      // prove only that a string was passed. The ORDER BY is the whole point
      // of this read, so the statement the repository actually emits is
      // captured and RUN, on the same SQLite series op-sqlite ships (see
      // migrations.ddl.test.ts for the Node version rationale).
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 0 }));
      makeDb(exec);
      getRecentThreadsForConversation('conv-1', 3);
      const [sql, params] = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT'),
      ) as unknown as [string, unknown[]];

      const db = new DatabaseSync(':memory:');
      db.exec(`CREATE TABLE orbital_threads (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        author_id TEXT,
        author_username TEXT,
        title TEXT,
        body TEXT,
        content_type TEXT,
        pinned INTEGER,
        reply_count INTEGER,
        last_reply_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        sync_status TEXT,
        is_import INTEGER,
        import_source TEXT,
        media_count INTEGER
      )`);
      const insert = db.prepare(
        `INSERT INTO orbital_threads (id, conversation_id, created_at, updated_at, last_reply_at)
         VALUES (?, 'conv-1', ?, ?, ?)`,
      );
      const DAY = 86_400_000;
      const NOW = 1_764_000_000_000;
      // Newest creation, never replied to.
      insert.run('fresh', NOW, NOW, null);
      // Created two years ago, replied to an hour ago: it renders FIRST but
      // sorts last by created_at — the row this fix exists for.
      insert.run('old-replied', NOW - 730 * DAY, NOW, NOW - 3_600_000);
      // A pre-#844 row in epoch SECONDS, created a week ago. Compared raw it
      // is ~1000x smaller than everything else and would be cut first.
      insert.run('legacy-seconds', (NOW - 7 * DAY) / 1000, NOW, null);
      // Created a year ago, no replies: the row the LIMIT of 3 should drop.
      insert.run('stale', NOW - 365 * DAY, NOW, null);

      const rows = db.prepare(sql).all(...(params as (string | number)[])) as { id: string }[];
      db.close();

      expect(rows.map((r) => r.id)).toEqual(['fresh', 'old-replied', 'legacy-seconds']);
    });

    it('queries nothing for a non-positive limit, rather than emitting LIMIT -1', () => {
      // SQLite reads a negative LIMIT as "no limit": a silent fall back to the
      // unbounded read is exactly what this function exists to avoid.
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 0 }));
      makeDb(exec);

      expect(getRecentThreadsForConversation('conv-1', 0)).toEqual([]);
      expect(getRecentThreadsForConversation('conv-1', -5)).toEqual([]);
      expect(getRecentThreadsForConversation('conv-1', Number.NaN)).toEqual([]);
      expect(
        exec.mock.calls.filter(
          (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT'),
        ),
      ).toHaveLength(0);
    });

    it('maps a legacy epoch-SECONDS row through toMillis like the unbounded read', () => {
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('SELECT')) {
          return {
            rows: [row({ created_at: 1700000000, updated_at: 1700000000, last_reply_at: 1700000000 })],
            rowsAffected: 0,
          };
        }
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      const threads = getRecentThreadsForConversation('conv-1', 200);

      expect(threads[0].createdAt).toBe(1700000000000);
      expect(threads[0].lastReplyAt).toBe(1700000000000);
    });
  });

  describe('getThreadsByIds (#923)', () => {
    it('binds one placeholder per id', () => {
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('SELECT')) {
          return { rows: [row({ id: 'thread-1' }), row({ id: 'thread-2' })], rowsAffected: 0 };
        }
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      const threads = getThreadsByIds(['thread-1', 'thread-2']);

      const select = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT'),
      ) as unknown as [string, unknown[]];
      expect(select[0]).toContain('WHERE id IN (?, ?)');
      expect(select[1]).toEqual(['thread-1', 'thread-2']);
      expect(threads.map((t) => t.id)).toEqual(['thread-1', 'thread-2']);
    });

    it('de-duplicates ids', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 0 }));
      makeDb(exec);

      getThreadsByIds(['thread-1', 'thread-1', 'thread-2']);

      const select = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT'),
      ) as unknown as [string, unknown[]];
      expect(select[1]).toEqual(['thread-1', 'thread-2']);
    });

    it('queries nothing for an empty id list', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 0 }));
      makeDb(exec);

      expect(getThreadsByIds([])).toEqual([]);
      expect(
        exec.mock.calls.filter(
          (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT'),
        ),
      ).toHaveLength(0);
    });

    it('chunks a long id list into several statements and unions the rows', () => {
      const ids = Array.from({ length: 450 }, (_, i) => `thread-${i}`);
      let call = 0;
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('SELECT')) {
          const id = `chunk-${call++}`;
          return { rows: [row({ id })], rowsAffected: 0 };
        }
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      const threads = getThreadsByIds(ids);

      const selects = exec.mock.calls.filter(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT'),
      ) as unknown as [string, unknown[]][];
      expect(selects).toHaveLength(3);
      expect(selects[0][1]).toHaveLength(200);
      expect(selects[1][1]).toHaveLength(200);
      expect(selects[2][1]).toHaveLength(50);
      expect(threads.map((t) => t.id)).toEqual(['chunk-0', 'chunk-1', 'chunk-2']);
    });

    it('maps pinned, authorUsername and a null last_reply_at through mapRowToThread', () => {
      // RELOCATED from the deleted `getThreadsForConversation` block (#923 PR
      // B2). Those two assertions were about the row MAPPER, not about that
      // read, and `ThreadPruneFacts` carries neither column — this read is the
      // batch one that still maps full `Thread`s through `mapRowToThread`, so
      // the coverage lands here.
      const { result } = captureSelect(
        [
          row({
            id: 'thread-1',
            pinned: 1,
            author_username: 'alice',
            last_reply_at: null,
            created_at: 1700000000, // legacy seconds row (#844)
            updated_at: 1700000000,
          }),
          row({ id: 'thread-2', pinned: 0, author_username: null }),
        ],
        () => getThreadsByIds(['thread-1', 'thread-2']),
      );

      const pinned = result.find((t) => t.id === 'thread-1')!;
      expect(pinned.pinned).toBe(true);
      expect(pinned.authorUsername).toBe('alice');
      // NULL stays null, never 0: a thread with no reply must not read as
      // "last replied to at the epoch".
      expect(pinned.lastReplyAt).toBeNull();
      expect(pinned.createdAt).toBe(1700000000000);
      expect(pinned.updatedAt).toBe(1700000000000);

      const plain = result.find((t) => t.id === 'thread-2')!;
      expect(plain.pinned).toBe(false);
      // A NULL author_username maps to '' — the display fallback.
      expect(plain.authorUsername).toBe('');
    });
  });

  // -------------------------------------------------------------------------
  // The quarantine exclusion contract (#923 PR B2)
  //
  // Exactly ONE read in this module filters hidden rows, and the other four
  // deliberately do not. The split is the whole safety argument of the prune:
  // a hidden thread disappears from the PAINT, stays findable by id, and stays
  // visible to the prune's own reads — the stage that will either restore it
  // or delete it. A filter added to the wrong one of these is either a leak
  // (a hidden thread flashes into a list) or a loss (the prune stops being
  // able to see the row it is reasoning about).
  // -------------------------------------------------------------------------

  describe('quarantine exclusion contract (#923 PR B2)', () => {
    it('getRecentThreadsForConversation excludes quarantined ids', () => {
      const rows = [row({ id: 'thread-1' }), row({ id: 'thread-2' })];
      mockQuarantinedIds = new Set(['thread-2']);

      const hidden = captureSelect(rows, () =>
        getRecentThreadsForConversation('conv-1', 200),
      );
      // SQLite returned both; only the un-hidden one is painted.
      expect(hidden.result.map((t) => t.id)).toEqual(['thread-1']);

      // With an EMPTY Set the result is untouched — and costs no membership
      // test at all: the repository takes the `size === 0` fast path, so the
      // common case (nothing quarantined) never touches the rows array.
      const empty = new Set<string>();
      const has = jest.spyOn(empty, 'has');
      mockQuarantinedIds = empty;

      const visible = captureSelect(rows, () =>
        getRecentThreadsForConversation('conv-1', 200),
      );
      expect(visible.result.map((t) => t.id)).toEqual(['thread-1', 'thread-2']);
      expect(has).not.toHaveBeenCalled();
    });

    it('getThreadsByIds does NOT filter', () => {
      // Deliberate: a shared batch read must not silently drop rows for every
      // caller. The exclusion is an opt-in at the call site that wants it, so
      // an export, a direct open or a reconciliation still gets the row.
      mockQuarantinedIds = new Set(['thread-2']);

      const { result } = captureSelect(
        [row({ id: 'thread-1' }), row({ id: 'thread-2' })],
        () => getThreadsByIds(['thread-1', 'thread-2']),
      );

      expect(result.map((t) => t.id)).toEqual(['thread-1', 'thread-2']);
    });

    it('getThread does NOT filter', () => {
      // `threadService.safeDbGetThread` is this read: a hidden row must still
      // be findable by a direct open or a deep link, where a 200 restores it
      // and a 404 is the second confirmation the quarantine is waiting for.
      mockQuarantinedIds = new Set(['thread-1']);

      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('WHERE id = ?')) {
          return { rows: [row({ id: 'thread-1' })], rowsAffected: 0 };
        }
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      const thread = getThread('thread-1');
      expect(thread).not.toBeNull();
      expect(thread!.id).toBe('thread-1');
    });

    it('getThreadIdsForConversation and getThreadPruneFacts are exclusion-free', () => {
      // The prune's OWN reads. Filtering a hidden row out of these would make
      // it invisible to the stage that would eventually restore or destroy
      // it — it is exactly the row being reasoned about.
      mockQuarantinedIds = new Set(['thread-2']);

      const ids = captureSelect([{ id: 'thread-1' }, { id: 'thread-2' }], () =>
        getThreadIdsForConversation('conv-1'),
      );
      expect(ids.result).toEqual(['thread-1', 'thread-2']);

      const facts = captureSelect(
        [factsRow({ id: 'thread-1' }), factsRow({ id: 'thread-2' })],
        () => getThreadPruneFacts(['thread-1', 'thread-2']),
      );
      expect(facts.result.map((f) => f.id)).toEqual(['thread-1', 'thread-2']);
    });
  });
});
