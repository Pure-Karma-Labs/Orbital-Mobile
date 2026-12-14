import { closeDatabase } from '../../connection';
import { makeDb } from '../../testUtils/dbMockHelpers';
import {
  saveReply,
  saveReplyBatch,
  getRepliesForThread,
  deleteReply,
  deleteRepliesForThread,
  deleteRepliesForConversation,
  clearAllReplies,
  getThreadIdsWithUnsyncedReplies,
} from '../../repositories/replyRepository';
import type { Reply } from '../../../types/store';

jest.mock('@op-engineering/op-sqlite', () => ({
  open: jest.fn(() => ({
    executeSync: jest.fn(() => ({ rows: [], rowsAffected: 0 })),
    close: jest.fn(),
  })),
}));

const sampleReply: Reply = {
  id: 'reply-1',
  threadId: 'thread-1',
  authorId: 'user-1',
  authorUsername: 'alice',
  body: 'Hello world',
  parentReplyId: null,
  depth: 0,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  syncStatus: 'synced',
};

describe('replyRepository', () => {
  afterEach(() => {
    closeDatabase();
    jest.clearAllMocks();
  });

  // =========================================================================
  // saveReply
  // =========================================================================

  describe('saveReply', () => {
    it('executes the UPSERT with correct params, writing epoch MILLISECONDS (#821)', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      saveReply(sampleReply);

      const insertCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('ON CONFLICT(id) DO UPDATE'),
      ) as unknown as [string, unknown[]];
      expect(insertCall).toBeDefined();
      const params = insertCall[1];

      // Column order: id, thread_id, author_id, body, author_username,
      //               parent_reply_id, depth, created_at, updated_at, sync_status
      expect(params[0]).toBe('reply-1');
      expect(params[1]).toBe('thread-1');
      expect(params[2]).toBe('user-1');
      expect(params[3]).toBe('Hello world');
      expect(params[4]).toBe('alice');
      expect(params[5]).toBeNull();    // parentReplyId
      expect(params[6]).toBe(0);       // depth
      // #821: writes ms directly (Math.floor(reply.createdAt)), no /1000
      expect(params[7]).toBe(1700000000000);
      expect(params[8]).toBe(1700000000000);
      expect(params[9]).toBe('synced');
    });

    it('floors a fractional ms createdAt/updatedAt rather than dividing by 1000', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      saveReply({ ...sampleReply, createdAt: 1758800000123.7, updatedAt: 1758800000456.2 });

      const insertCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('ON CONFLICT(id) DO UPDATE'),
      ) as unknown as [string, unknown[]];
      expect(insertCall).toBeDefined();
      expect(insertCall[1][7]).toBe(1758800000123);
      expect(insertCall[1][8]).toBe(1758800000456);
    });

    it('writes null body when reply.body is null', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      saveReply({ ...sampleReply, body: null });

      const insertCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('ON CONFLICT(id) DO UPDATE'),
      ) as unknown as [string, unknown[]];
      expect(insertCall).toBeDefined();
      expect(insertCall[1][3]).toBeNull();
    });

    it('writes parentReplyId when present', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      saveReply({ ...sampleReply, parentReplyId: 'parent-reply-1' });

      const insertCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('ON CONFLICT(id) DO UPDATE'),
      ) as unknown as [string, unknown[]];
      expect(insertCall).toBeDefined();
      expect(insertCall[1][5]).toBe('parent-reply-1');
    });

    it('upserts on id, never REPLACEs, and keeps every column in DO UPDATE SET (#923)', () => {
      // Migration 011 keys reply_fts on orbital_replies.rowid. `INSERT OR
      // REPLACE` deletes the row and inserts a new one — a NEW rowid — which
      // orphans the old FTS row permanently, so the statement MUST stay an
      // UPSERT. And because REPLACE used to reset every unlisted column to its
      // default, `DO UPDATE SET` has to name all of them; the two blob NULLs at
      // the end are exactly what makes the UPSERT byte-equivalent to the
      // REPLACE it replaced (a kept-stale body_encrypted would make
      // decryption-on-read disagree with the plaintext body).
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      saveReply(sampleReply);

      const sql = (
        exec.mock.calls.find(
          (c) => typeof c[0] === 'string' && (c[0] as string).includes('INTO orbital_replies'),
        ) as unknown as [string, unknown[]]
      )[0];
      expect(sql).toBeDefined();
      expect(sql).toContain('ON CONFLICT(id) DO UPDATE SET');
      expect(sql).not.toContain('INSERT OR REPLACE');
      expect(sql).toMatch(/^INSERT INTO orbital_replies/);

      // Every non-id column takes the incoming value.
      for (const col of [
        'thread_id',
        'author_id',
        'body',
        'author_username',
        'parent_reply_id',
        'depth',
        'created_at',
        'updated_at',
        'sync_status',
      ]) {
        expect(sql).toContain(`${col} = excluded.${col}`);
      }

      // Every encrypted blob column is cleared.
      for (const col of ['body_encrypted', 'body_iv']) {
        expect(sql).toContain(`${col} = NULL`);
        expect(sql).not.toContain(`${col} = excluded.${col}`);
      }
    });

    it('no-ops when database is not initialized', () => {
      // No makeDb call — database is null
      saveReply(sampleReply);
      // No crash; isDatabaseInitialized() returns false
    });

    it('a NULL depth or sync_status does not abort the save (#923)', () => {
      // Migration 004 gives orbital_replies `depth INTEGER NOT NULL DEFAULT 0`
      // and `sync_status TEXT NOT NULL DEFAULT 'synced'`. `INSERT OR REPLACE`
      // substituted those defaults for a NULL; the #923 UPSERT aborts, and the
      // abort propagates out of saveReplyBatch's transaction — so one malformed
      // reply cost a whole thread's replies their local cache. Each bind
      // restores the column's own default.
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      saveReply({ ...sampleReply, depth: null, syncStatus: null } as unknown as Reply);

      const call = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('ON CONFLICT(id) DO UPDATE'),
      ) as unknown as [string, unknown[]];
      expect(call).toBeDefined();
      // [6] = depth, [9] = sync_status.
      expect(call[1][6]).toBe(0);
      expect(call[1][9]).toBe('synced');
      expect(call[1]).toHaveLength(10);
    });

    it('keeps an empty-string syncStatus unsynced rather than defaulting it (#923)', () => {
      // `??`, never `||`: a non-'synced' status shields its thread from the
      // prune (getThreadIdsWithUnsyncedReplies), and '' must keep doing so.
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      saveReply({ ...sampleReply, syncStatus: '' } as unknown as Reply);

      const call = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('ON CONFLICT(id) DO UPDATE'),
      ) as unknown as [string, unknown[]];
      expect(call[1][9]).toBe('');
    });
  });

  // =========================================================================
  // saveReplyBatch
  // =========================================================================

  describe('saveReplyBatch', () => {
    it('wraps inserts in BEGIN IMMEDIATE / COMMIT', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      saveReplyBatch('thread-1', [sampleReply]);

      const sqlCalls = exec.mock.calls.map((c) => c[0]);
      expect(sqlCalls).toContain('BEGIN IMMEDIATE');
      expect(sqlCalls).toContain('COMMIT');
    });

    it('inserts each reply in the batch', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      const reply2: Reply = { ...sampleReply, id: 'reply-2' };
      saveReplyBatch('thread-1', [sampleReply, reply2]);

      const insertCalls = exec.mock.calls.filter(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('ON CONFLICT(id) DO UPDATE'),
      );
      expect(insertCalls).toHaveLength(2);
    });

    it('ROLLBACKs on error', () => {
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('INSERT')) throw new Error('disk full');
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      expect(() => saveReplyBatch('thread-1', [sampleReply])).toThrow('disk full');
      const sqlCalls = exec.mock.calls.map((c) => c[0]);
      expect(sqlCalls).toContain('ROLLBACK');
      expect(sqlCalls).not.toContain('COMMIT');
    });

    it('no-ops on empty array', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 0 }));
      makeDb(exec);

      saveReplyBatch('thread-1', []);

      const sqlCalls = exec.mock.calls.map((c) => c[0]);
      expect(sqlCalls).not.toContain('BEGIN IMMEDIATE');
    });

    it('no-ops when database is not initialized', () => {
      // No makeDb call — database is null
      saveReplyBatch('thread-1', [sampleReply]);
      // No crash
    });

    it('normalises threadId for replies that have a different threadId', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      const wrongThread: Reply = { ...sampleReply, threadId: 'thread-other' };
      saveReplyBatch('thread-1', [wrongThread]);

      const insertCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('ON CONFLICT(id) DO UPDATE'),
      ) as unknown as [string, unknown[]];
      expect(insertCall).toBeDefined();
      // thread_id should be the declared batch threadId, not the reply's threadId
      expect(insertCall[1][1]).toBe('thread-1');
    });
  });

  // =========================================================================
  // getRepliesForThread
  // =========================================================================

  describe('getRepliesForThread', () => {
    it('tolerantly reads a legacy epoch-SECONDS row (< 1e11) as seconds, converting to ms', () => {
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('SELECT')) {
          return {
            rows: [
              {
                id: 'reply-1',
                thread_id: 'thread-1',
                author_id: 'user-1',
                body: 'Hello',
                author_username: 'alice',
                parent_reply_id: null,
                depth: 0,
                created_at: 1700000000,
                updated_at: 1700000000,
                sync_status: 'synced',
              },
            ],
            rowsAffected: 0,
          };
        }
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      const replies = getRepliesForThread('thread-1');
      expect(replies).toHaveLength(1);
      // < 1e11 -> treated as seconds: 1700000000 * 1000 = 1700000000000
      expect(replies[0].createdAt).toBe(1700000000000);
      expect(replies[0].updatedAt).toBe(1700000000000);
      expect(replies[0].authorUsername).toBe('alice');
      expect(replies[0].body).toBe('Hello');
      expect(replies[0].depth).toBe(0);
      expect(replies[0].syncStatus).toBe('synced');
    });

    it('reads a post-#821 epoch-MILLISECONDS row (>= 1e11) unchanged', () => {
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('SELECT')) {
          return {
            rows: [
              {
                id: 'reply-ms',
                thread_id: 'thread-1',
                author_id: 'user-1',
                body: 'Hello ms',
                author_username: 'alice',
                parent_reply_id: null,
                depth: 0,
                created_at: 1758800000123,
                updated_at: 1758800000123,
                sync_status: 'synced',
              },
            ],
            rowsAffected: 0,
          };
        }
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      const replies = getRepliesForThread('thread-1');
      expect(replies).toHaveLength(1);
      // >= 1e11 -> already ms, used as-is
      expect(replies[0].createdAt).toBe(1758800000123);
      expect(replies[0].updatedAt).toBe(1758800000123);
    });

    it('maps a mixed-precision sibling pair to the correct chronological order', () => {
      // reply-old was written before #821 (seconds); reply-new after (ms).
      // reply-old's wall-clock time is earlier, and the mapped values must
      // preserve that ordering despite the different raw precisions.
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('SELECT')) {
          return {
            rows: [
              {
                id: 'reply-old',
                thread_id: 'thread-1',
                author_id: 'user-1',
                body: 'Old (seconds row)',
                author_username: 'alice',
                parent_reply_id: null,
                depth: 0,
                created_at: 1758800000, // seconds: 2025-09-25T...Z
                updated_at: 1758800000,
                sync_status: 'synced',
              },
              {
                id: 'reply-new',
                thread_id: 'thread-1',
                author_id: 'user-1',
                body: 'New (ms row)',
                author_username: 'bob',
                parent_reply_id: null,
                depth: 0,
                created_at: 1758800000123, // ms: same second, 123ms later
                updated_at: 1758800000123,
                sync_status: 'synced',
              },
            ],
            rowsAffected: 0,
          };
        }
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      const replies = getRepliesForThread('thread-1');
      const older = replies.find((r) => r.id === 'reply-old')!;
      const newer = replies.find((r) => r.id === 'reply-new')!;

      expect(older.createdAt).toBe(1758800000000);
      expect(newer.createdAt).toBe(1758800000123);
      expect(older.createdAt).toBeLessThan(newer.createdAt);
    });

    it('returns empty array when no rows match', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 0 }));
      makeDb(exec);

      const replies = getRepliesForThread('thread-no-replies');
      expect(replies).toEqual([]);
    });

    it('defaults authorUsername to empty string when null in DB', () => {
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('SELECT')) {
          return {
            rows: [
              {
                id: 'reply-1',
                thread_id: 'thread-1',
                author_id: 'user-1',
                body: null,
                author_username: null,
                parent_reply_id: null,
                depth: 1,
                created_at: 1700000000,
                updated_at: 1700000000,
                sync_status: 'synced',
              },
            ],
            rowsAffected: 0,
          };
        }
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      const replies = getRepliesForThread('thread-1');
      expect(replies[0].authorUsername).toBe('');
    });

    it('returns empty array when database not initialized', () => {
      // No makeDb call — database is null
      expect(getRepliesForThread('thread-1')).toEqual([]);
    });
  });

  // =========================================================================
  // delete operations
  // =========================================================================

  // =========================================================================
  // getThreadIdsWithUnsyncedReplies (#923 PR B2, predicate P9)
  //
  // One set query per chunk, ids only. ANY hit shields its thread from the
  // prune: an unsynced reply is plaintext the member wrote that the server has
  // never acknowledged, it can never send (the thread is gone server-side,
  // which is the hypothesis under test), and a stale local row is the
  // recoverable direction.
  // =========================================================================

  describe('getThreadIdsWithUnsyncedReplies', () => {
    it('binds one placeholder per id and filters on sync_status != synced', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 0 }));
      makeDb(exec);

      getThreadIdsWithUnsyncedReplies(['thread-1', 'thread-2', 'thread-3']);

      const select = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT DISTINCT thread_id'),
      ) as unknown as [string, unknown[]];
      expect(select).toBeDefined();
      expect(select[0]).toContain('FROM orbital_replies');
      expect(select[0]).toContain("sync_status != 'synced'");
      expect(select[0]).toContain('IN (?, ?, ?)');
      expect(select[1]).toEqual(['thread-1', 'thread-2', 'thread-3']);
    });

    it('returns the shielded thread ids, de-duplicated across chunks', () => {
      const exec = jest.fn((sql: string) => {
        if (typeof sql === 'string' && sql.includes('SELECT DISTINCT thread_id')) {
          return {
            rows: [{ thread_id: 'thread-2' }, { thread_id: 'thread-2' }],
            rowsAffected: 0,
          };
        }
        return { rows: [], rowsAffected: 0 };
      });
      makeDb(exec);

      expect(getThreadIdsWithUnsyncedReplies(['thread-1', 'thread-2'])).toEqual(['thread-2']);
    });

    it('de-duplicates the input ids', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 0 }));
      makeDb(exec);

      getThreadIdsWithUnsyncedReplies(['thread-1', 'thread-1', 'thread-2']);

      const select = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT DISTINCT thread_id'),
      ) as unknown as [string, unknown[]];
      expect(select[1]).toEqual(['thread-1', 'thread-2']);
    });

    it('chunks a long id list into statements of at most 200 ids', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 0 }));
      makeDb(exec);

      const ids = Array.from({ length: 250 }, (_, i) => `thread-${i}`);
      getThreadIdsWithUnsyncedReplies(ids);

      const selects = exec.mock.calls.filter(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT DISTINCT thread_id'),
      ) as unknown as [string, unknown[]][];
      expect(selects).toHaveLength(2);
      expect(selects[0][1]).toHaveLength(200);
      expect(selects[1][1]).toHaveLength(50);
    });

    it('queries nothing for an empty id list', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 0 }));
      makeDb(exec);
      exec.mockClear();

      expect(getThreadIdsWithUnsyncedReplies([])).toEqual([]);
      expect(
        exec.mock.calls.filter(
          (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT'),
        ),
      ).toHaveLength(0);
    });

    it('returns empty array when database is not initialized', () => {
      expect(getThreadIdsWithUnsyncedReplies(['thread-1'])).toEqual([]);
    });
  });

  describe('delete operations', () => {
    it('deleteReply executes DELETE with id param', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 1 }));
      makeDb(exec);

      deleteReply('reply-1');

      const deleteCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('DELETE'),
      ) as unknown as [string, unknown[]];
      expect(deleteCall).toBeDefined();
      expect(deleteCall[1]).toEqual(['reply-1']);
    });

    it('deleteRepliesForThread deletes by thread_id', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 3 }));
      makeDb(exec);

      deleteRepliesForThread('thread-1');

      const deleteCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('DELETE'),
      ) as unknown as [string, unknown[]];
      expect(deleteCall).toBeDefined();
      expect(deleteCall[1]).toEqual(['thread-1']);
    });

    it('deleteRepliesForConversation uses subquery on orbital_threads', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 5 }));
      makeDb(exec);

      deleteRepliesForConversation('conv-1');

      const deleteCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('SELECT id FROM orbital_threads'),
      ) as unknown as [string, unknown[]];
      expect(deleteCall).toBeDefined();
      expect(deleteCall[1]).toEqual(['conv-1']);
    });

    it('clearAllReplies deletes all rows', () => {
      const exec = jest.fn((_sql: string, _params?: unknown[]) => ({ rows: [], rowsAffected: 10 }));
      makeDb(exec);

      clearAllReplies();

      const deleteCall = exec.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('DELETE FROM orbital_replies'),
      ) as unknown as [string, unknown[]];
      expect(deleteCall).toBeDefined();
    });

    it('deleteReply no-ops when database is not initialized', () => {
      deleteReply('reply-1');
      // No crash
    });

    it('deleteRepliesForThread no-ops when database is not initialized', () => {
      deleteRepliesForThread('thread-1');
      // No crash
    });

    it('deleteRepliesForConversation no-ops when database is not initialized', () => {
      deleteRepliesForConversation('conv-1');
      // No crash
    });

    it('clearAllReplies no-ops when database is not initialized', () => {
      clearAllReplies();
      // No crash
    });
  });
});
