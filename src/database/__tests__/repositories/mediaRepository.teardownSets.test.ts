/**
 * The set-at-a-time media teardown legs (#923).
 *
 * TWO LAYERS, because op-sqlite is mocked in this suite and a mocked driver
 * cannot tell a working JOIN from a typo:
 *
 *  1. the usual mocked-`executeSync` layer, which pins the statement text, the
 *     bound parameters, the 200-id chunking and the `isDatabaseInitialized`
 *     guard;
 *  2. a `node:sqlite` layer that takes the CAPTURED statement — the real one
 *     the repository just built, not a hand-copy — and runs it against a small
 *     schema with real rows. That is the only way to show that the reply JOIN
 *     actually reaches media whose `thread_id` is NULL, and that a thumbnail
 *     child (NULL thread_id AND NULL reply_id) is reachable only through its
 *     parent's `thumbnail_media_id`. `node:sqlite` is available without a flag
 *     on the Node this repo pins — `migrations.ddl.test.ts` is the precedent.
 */

import { DatabaseSync } from 'node:sqlite';
import { open } from '@op-engineering/op-sqlite';
import type { DB } from '@op-engineering/op-sqlite';
import { closeDatabase, resetDatabaseForTesting } from '../../connection';
import {
  deleteMediaByIds,
  getMediaIdsForThreadReplies,
  getMediaIdsForThreads,
  getMediaTeardownRowsByIds,
} from '../../repositories/mediaRepository';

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

function armDb(): jest.Mock {
  const executeSync = jest.fn(() => ({ rows: [], rowsAffected: 0 }));
  makeDb(executeSync);
  return executeSync;
}

/** Every SQL statement the repository issued, with its parameters. */
function statements(executeSync: jest.Mock): [string, unknown[]][] {
  return executeSync.mock.calls
    .filter((c) => typeof c[0] === 'string')
    .map((c) => [c[0] as string, (c[1] ?? []) as unknown[]]);
}

function selectsOf(executeSync: jest.Mock): [string, unknown[]][] {
  return statements(executeSync).filter(([sql]) => /^\s*SELECT/i.test(sql));
}

afterEach(() => {
  closeDatabase();
  jest.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Layer 1 — statement text, parameters, chunking, guards
// ---------------------------------------------------------------------------

describe('getMediaIdsForThreads', () => {
  it('selects the three teardown columns by thread_id, with no is_thumbnail filter', () => {
    const executeSync = armDb();

    getMediaIdsForThreads(['thread-1', 'thread-2']);

    const [sql, params] = selectsOf(executeSync)[0];
    expect(sql).toContain('SELECT id, local_path, thumbnail_media_id');
    expect(sql).toContain('FROM orbital_media');
    expect(sql).toContain('WHERE thread_id IN (?, ?)');
    // A teardown must see thumbnail children: excluding them (as the LIBRARY
    // reads do) would leave a decrypted video frame on disk.
    expect(sql).not.toContain('is_thumbnail');
    expect(params).toEqual(['thread-1', 'thread-2']);
  });

  it('de-duplicates ids and chunks at 200 per statement', () => {
    const executeSync = armDb();
    const ids = Array.from({ length: 450 }, (_, i) => `t-${i}`);

    getMediaIdsForThreads([...ids, 't-0', 't-1']);

    const selects = selectsOf(executeSync);
    expect(selects).toHaveLength(3);
    expect(selects[0][1]).toHaveLength(200);
    expect(selects[1][1]).toHaveLength(200);
    expect(selects[2][1]).toHaveLength(50);
    // Every id exactly once across the chunks — a duplicate would be a wasted
    // bind, and the 999-variable ceiling is what the chunk size respects.
    const bound = selects.flatMap(([, params]) => params as string[]);
    expect(new Set(bound).size).toBe(450);
  });

  it('issues nothing for an empty list or an unopened database', () => {
    const executeSync = armDb();
    expect(getMediaIdsForThreads([])).toEqual([]);
    expect(selectsOf(executeSync)).toHaveLength(0);

    closeDatabase();
    expect(getMediaIdsForThreads(['thread-1'])).toEqual([]);
  });
});

describe('getMediaIdsForThreadReplies', () => {
  it('reaches reply media through the orbital_replies JOIN', () => {
    const executeSync = armDb();

    getMediaIdsForThreadReplies(['thread-1']);

    const [sql, params] = selectsOf(executeSync)[0];
    expect(sql).toContain('JOIN orbital_replies r ON m.reply_id = r.id');
    expect(sql).toContain('WHERE r.thread_id IN (?)');
    expect(sql).toContain('m.thumbnail_media_id AS thumbnail_media_id');
    expect(params).toEqual(['thread-1']);
  });

  it('chunks at 200 too', () => {
    const executeSync = armDb();

    getMediaIdsForThreadReplies(Array.from({ length: 201 }, (_, i) => `t-${i}`));

    const selects = selectsOf(executeSync);
    expect(selects).toHaveLength(2);
    expect(selects[1][1]).toHaveLength(1);
  });
});

describe('getMediaTeardownRowsByIds', () => {
  it('selects by media id, chunked, de-duplicated', () => {
    const executeSync = armDb();

    getMediaTeardownRowsByIds(['media-1', 'media-1', 'media-2']);

    const [sql, params] = selectsOf(executeSync)[0];
    expect(sql).toContain('SELECT id, local_path, thumbnail_media_id');
    expect(sql).toContain('WHERE id IN (?, ?)');
    expect(params).toEqual(['media-1', 'media-2']);
  });
});

describe('deleteMediaByIds', () => {
  it('deletes a whole chunk per statement', () => {
    const executeSync = armDb();

    deleteMediaByIds(['media-1', 'media-2', 'media-1']);

    const deletes = statements(executeSync).filter(([sql]) =>
      /^\s*DELETE/i.test(sql),
    );
    expect(deletes).toHaveLength(1);
    expect(deletes[0][0]).toContain('DELETE FROM orbital_media WHERE id IN (?, ?)');
    expect(deletes[0][1]).toEqual(['media-1', 'media-2']);
  });

  it('chunks at 200 and issues nothing for an empty list', () => {
    const executeSync = armDb();

    deleteMediaByIds(Array.from({ length: 401 }, (_, i) => `m-${i}`));
    deleteMediaByIds([]);

    const deletes = statements(executeSync).filter(([sql]) =>
      /^\s*DELETE/i.test(sql),
    );
    expect(deletes).toHaveLength(3);
    expect(deletes[2][1]).toHaveLength(1);
  });

  it('issues nothing when the database is not open', () => {
    const executeSync = armDb();
    closeDatabase();

    deleteMediaByIds(['media-1']);

    expect(
      statements(executeSync).filter(([sql]) => /^\s*DELETE/i.test(sql)),
    ).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Layer 2 — the captured statements, executed for real
// ---------------------------------------------------------------------------

describe('the collection set actually covers a thread (executed on node:sqlite)', () => {
  /** Enough of the real shape to answer these three statements. */
  function seed(): DatabaseSync {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE orbital_replies (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL
      );
      CREATE TABLE orbital_media (
        id TEXT PRIMARY KEY,
        thread_id TEXT,
        reply_id TEXT,
        local_path TEXT,
        thumbnail_media_id TEXT,
        is_thumbnail INTEGER DEFAULT 0
      );
      INSERT INTO orbital_replies (id, thread_id) VALUES
        ('reply-1', 'thread-doomed'),
        ('reply-keep', 'thread-keep');
      INSERT INTO orbital_media
        (id, thread_id, reply_id, local_path, thumbnail_media_id, is_thumbnail)
      VALUES
        -- thread-level image on the doomed thread
        ('m-thread', 'thread-doomed', NULL, 'media/m-thread.jpg', NULL, 0),
        -- thread-level VIDEO on the doomed thread, with a thumbnail child
        ('m-video', 'thread-doomed', NULL, 'media/m-video.mp4', 'm-thumb', 0),
        -- the child itself: NULL thread_id AND NULL reply_id
        ('m-thumb', NULL, NULL, 'media/m-thumb.jpg', NULL, 1),
        -- reply media on the doomed thread: thread_id is NULL on the row
        ('m-reply', NULL, 'reply-1', 'media/m-reply.jpg', NULL, 0),
        -- and one of each belonging to a thread that must NOT be collected
        ('m-other', 'thread-keep', NULL, 'media/m-other.jpg', NULL, 0),
        ('m-other-reply', NULL, 'reply-keep', 'media/m-other-reply.jpg', NULL, 0);
    `);
    return db;
  }

  function capture(run: () => void): [string, unknown[]][] {
    const executeSync = armDb();
    run();
    return selectsOf(executeSync);
  }

  it('finds thread media, reply media and the thumbnail child, and nothing else', () => {
    const db = seed();
    try {
      const [threadSql, threadParams] = capture(() =>
        getMediaIdsForThreads(['thread-doomed']),
      )[0];
      const [replySql, replyParams] = capture(() =>
        getMediaIdsForThreadReplies(['thread-doomed']),
      )[0];

      const threadRows = db
        .prepare(threadSql)
        .all(...(threadParams as string[])) as {
        id: string;
        thumbnail_media_id: string | null;
      }[];
      const replyRows = db.prepare(replySql).all(...(replyParams as string[])) as {
        id: string;
      }[];

      expect(threadRows.map((r) => r.id).sort()).toEqual(['m-thread', 'm-video']);
      // Reply media carries thread_id NULL, so the JOIN is the ONLY way to it.
      expect(replyRows.map((r) => r.id)).toEqual(['m-reply']);

      // The caller unions in each collected row's thumbnail_media_id, which is
      // the only link to a child row — it has neither a thread nor a reply.
      const children = [...threadRows, ...replyRows]
        .map((r) => (r as { thumbnail_media_id?: string | null }).thumbnail_media_id)
        .filter((id): id is string => Boolean(id));
      expect(children).toEqual(['m-thumb']);

      const union = new Set([
        ...threadRows.map((r) => r.id),
        ...replyRows.map((r) => r.id),
        ...children,
      ]);
      expect([...union].sort()).toEqual([
        'm-reply',
        'm-thread',
        'm-thumb',
        'm-video',
      ]);
      // The neighbouring thread's media is untouched by both statements.
      expect(union.has('m-other')).toBe(false);
      expect(union.has('m-other-reply')).toBe(false);
    } finally {
      db.close();
    }
  });

  it('deletes exactly that set and leaves the other thread alone', () => {
    const db = seed();
    try {
      const doomed = ['m-thread', 'm-video', 'm-thumb', 'm-reply'];
      const executeSync = armDb();
      deleteMediaByIds(doomed);
      const [deleteSql, deleteParams] = statements(executeSync).find(([sql]) =>
        /^\s*DELETE/i.test(sql),
      )!;

      db.prepare(deleteSql).run(...(deleteParams as string[]));

      const left = (
        db.prepare('SELECT id FROM orbital_media ORDER BY id').all() as {
          id: string;
        }[]
      ).map((r) => r.id);
      expect(left).toEqual(['m-other', 'm-other-reply']);
    } finally {
      db.close();
    }
  });
});
