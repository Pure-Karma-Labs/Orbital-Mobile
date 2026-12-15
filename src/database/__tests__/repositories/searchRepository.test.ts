import { open } from '@op-engineering/op-sqlite';
import type { DB } from '@op-engineering/op-sqlite';
import { closeDatabase, resetDatabaseForTesting } from '../../connection';
import { sanitizeFtsQuery, searchAll } from '../../repositories/searchRepository';
import { resetQuarantineCacheForTesting } from '../../repositories/threadQuarantineRepository';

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

// ---------------------------------------------------------------------------
// sanitizeFtsQuery
// ---------------------------------------------------------------------------

describe('sanitizeFtsQuery', () => {
  it('tokenizes and quotes each word with prefix on last token', () => {
    expect(sanitizeFtsQuery('hello world')).toBe('"hello" "world"*');
  });

  it('appends prefix wildcard to single token', () => {
    expect(sanitizeFtsQuery('hello')).toBe('"hello"*');
  });

  it('supports prefix matching on partial words', () => {
    expect(sanitizeFtsQuery('hel')).toBe('"hel"*');
    expect(sanitizeFtsQuery('hello wor')).toBe('"hello" "wor"*');
  });

  it('strips special characters and quotes are removed', () => {
    expect(sanitizeFtsQuery('say "hello"')).toBe('"say" "hello"*');
  });

  it('trims whitespace', () => {
    expect(sanitizeFtsQuery('  search term  ')).toBe('"search" "term"*');
  });

  it('returns empty quoted string for blank input', () => {
    expect(sanitizeFtsQuery('')).toBe('""');
    expect(sanitizeFtsQuery('   ')).toBe('""');
  });

  it('filters FTS5 reserved words', () => {
    expect(sanitizeFtsQuery('NOT a*')).toBe('""'); // 'a' is single char after filtering
    expect(sanitizeFtsQuery('cats AND dogs')).toBe('"cats" "dogs"*');
    expect(sanitizeFtsQuery('NOT hello')).toBe('"hello"*');
  });

  it('returns empty for all-reserved-word input', () => {
    expect(sanitizeFtsQuery('NOT')).toBe('""');
    expect(sanitizeFtsQuery('NOT AND OR')).toBe('""');
  });

  it('filters reserved words case-insensitively', () => {
    expect(sanitizeFtsQuery('not applicable')).toBe('"applicable"*');
    expect(sanitizeFtsQuery('near here')).toBe('"here"*');
  });

  it('strips FTS5 operators from input', () => {
    expect(sanitizeFtsQuery('NEAR/2')).toBe('""'); // '2' is single char after filtering
    expect(sanitizeFtsQuery('hello*')).toBe('"hello"*');
    expect(sanitizeFtsQuery('(test)')).toBe('"test"*');
  });

  it('returns empty for single-character input', () => {
    expect(sanitizeFtsQuery('a')).toBe('""');
    expect(sanitizeFtsQuery('x')).toBe('""');
  });

  it('allows single token of 2+ characters', () => {
    expect(sanitizeFtsQuery('ab')).toBe('"ab"*');
    expect(sanitizeFtsQuery('hi')).toBe('"hi"*');
  });
});

// ---------------------------------------------------------------------------
// searchAll
// ---------------------------------------------------------------------------

/**
 * A dispatching `executeSync`: it answers on the STATEMENT, never on a call
 * index (#923 PR B2).
 *
 * `searchAll` now issues a third statement — the quarantine id read — after the
 * two MATCHes, and that Set is cached for the session. A handler that counted
 * calls would hand the quarantine SELECT the reply page's rows, read every
 * result id as hidden, and only pass because an earlier test in the file had
 * already filled the cache. Hence both this dispatcher and the
 * `resetQuarantineCacheForTesting()` below.
 */
function dispatchingExec(rows: {
  threads?: { thread_id: string; rank: number }[];
  replies?: { thread_id: string; rank: number }[];
  quarantined?: string[];
  quarantineThrows?: boolean;
}) {
  return jest.fn((sql: string, _params?: unknown[]) => {
    if (typeof sql !== 'string' || sql.startsWith('PRAGMA')) {
      return { rows: [] as Record<string, unknown>[], rowsAffected: 0 };
    }
    if (sql.includes('thread_prune_quarantine')) {
      if (rows.quarantineThrows) throw new Error('no such table: thread_prune_quarantine');
      return {
        rows: (rows.quarantined ?? []).map((thread_id) => ({ thread_id })),
        rowsAffected: 0,
      };
    }
    if (sql.includes('thread_fts MATCH')) {
      return { rows: (rows.threads ?? []) as Record<string, unknown>[], rowsAffected: 0 };
    }
    if (sql.includes('reply_fts MATCH')) {
      return { rows: (rows.replies ?? []) as Record<string, unknown>[], rowsAffected: 0 };
    }
    return { rows: [] as Record<string, unknown>[], rowsAffected: 0 };
  });
}

describe('searchAll', () => {
  beforeEach(() => {
    // The quarantine id Set is module state and survives a mocked DB.
    resetQuarantineCacheForTesting();
  });

  afterEach(() => {
    closeDatabase();
    jest.clearAllMocks();
  });

  it('returns empty array when database is not initialized', () => {
    const result = searchAll('conv-1', 'test');
    expect(result).toEqual([]);
  });

  it('returns empty array for blank query', () => {
    const executeSync = jest.fn(() => ({ rows: [], rowsAffected: 0 }));
    makeDb(executeSync);
    executeSync.mockClear();

    const result = searchAll('conv-1', '');
    expect(result).toEqual([]);
    expect(executeSync).not.toHaveBeenCalled();
  });

  it('returns empty array for whitespace-only query', () => {
    const executeSync = jest.fn(() => ({ rows: [], rowsAffected: 0 }));
    makeDb(executeSync);
    executeSync.mockClear();

    const result = searchAll('conv-1', '   ');
    expect(result).toEqual([]);
    expect(executeSync).not.toHaveBeenCalled();
  });

  it('returns empty array for input that sanitizes to empty', () => {
    const executeSync = jest.fn(() => ({ rows: [], rowsAffected: 0 }));
    makeDb(executeSync);
    executeSync.mockClear();

    expect(searchAll('conv-1', 'a')).toEqual([]);
    expect(searchAll('conv-1', 'NOT')).toEqual([]);
    expect(searchAll('conv-1', 'NOT AND OR')).toEqual([]);
    expect(executeSync).not.toHaveBeenCalled();
  });

  it('executes thread and reply FTS5 queries with sanitized input', () => {
    const executeSync = dispatchingExec({});
    makeDb(executeSync);
    executeSync.mockClear();

    searchAll('conv-1', 'hello');

    // Three statements: the two MATCHes, then the quarantine id read — which
    // runs AFTER them, so neither MATCH can be reordered behind it.
    expect(executeSync).toHaveBeenCalledTimes(3);

    expect(executeSync).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('thread_fts MATCH ?'),
      ['"hello"*', 'conv-1'],
    );
    expect(executeSync).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('reply_fts MATCH ?'),
      ['"hello"*', 'conv-1'],
    );
    // No bound parameters at all: one unparameterised full-table read, so the
    // size of the quarantine can never approach SQLITE_MAX_VARIABLE_NUMBER.
    expect(executeSync).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('thread_prune_quarantine'),
      undefined,
    );
  });

  it('reads the quarantine once per session, not once per search (#923)', () => {
    const executeSync = dispatchingExec({});
    makeDb(executeSync);
    executeSync.mockClear();

    searchAll('conv-1', 'hello');
    searchAll('conv-1', 'hello again');

    // The Set is loaded on the first search and cached: the second search pays
    // the two MATCHes only. FTS itself is never touched by the exclusion.
    const quarantineReads = executeSync.mock.calls.filter(
      (c) => typeof c[0] === 'string' && (c[0] as string).includes('thread_prune_quarantine'),
    );
    expect(quarantineReads).toHaveLength(1);
    expect(executeSync).toHaveBeenCalledTimes(5);
  });

  it('searchAll drops quarantined result ids (#923)', () => {
    const executeSync = dispatchingExec({
      threads: [
        { thread_id: 'thread-1', rank: -1.5 },
        { thread_id: 'thread-hidden', rank: -1.2 },
        { thread_id: 'thread-2', rank: -1.0 },
      ],
      replies: [
        { thread_id: 'thread-hidden-2', rank: -2.0 },
        { thread_id: 'thread-3', rank: -0.5 },
      ],
      quarantined: ['thread-hidden', 'thread-hidden-2'],
    });
    makeDb(executeSync);

    // A hidden thread keeps its FTS rows (hiding writes nothing to disk, so a
    // restore is free) — it is the RESULT ids that are filtered, in JS, on both
    // the thread leg and the reply-surfaced leg.
    expect(searchAll('conv-1', 'hello')).toEqual(['thread-1', 'thread-2', 'thread-3']);

    // And the MATCH statements themselves carry no exclusion: no subquery, no
    // id list, nothing that could fail closed.
    const matches = executeSync.mock.calls
      .map((c) => String(c[0]))
      .filter((sql) => sql.includes('MATCH'));
    expect(matches).toHaveLength(2);
    for (const sql of matches) {
      expect(sql).not.toContain('thread_prune_quarantine');
      expect(sql).not.toContain('NOT IN');
    }
  });

  it('returns every hit when the quarantine read fails (fails open, #923)', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const executeSync = dispatchingExec({
        threads: [{ thread_id: 'thread-1', rank: -1.5 }],
        replies: [{ thread_id: 'thread-2', rank: -1.0 }],
        quarantineThrows: true,
      });
      makeDb(executeSync);

      // An unreadable quarantine table hides NOTHING: a search that silently
      // lost rows would look like data loss to the member.
      expect(searchAll('conv-1', 'hello')).toEqual(['thread-1', 'thread-2']);
    } finally {
      warn.mockRestore();
    }
  });

  it('returns deduplicated thread IDs with thread matches first', () => {
    const executeSync = dispatchingExec({
      threads: [
        { thread_id: 'thread-1', rank: -1.5 },
        { thread_id: 'thread-2', rank: -1.0 },
      ],
      replies: [
        { thread_id: 'thread-1', rank: -2.0 },
        { thread_id: 'thread-3', rank: -0.5 },
      ],
    });
    makeDb(executeSync);

    const result = searchAll('conv-1', 'hello');

    expect(result).toEqual(['thread-1', 'thread-2', 'thread-3']);
  });

  it('returns only reply-surfaced threads when no thread matches', () => {
    const executeSync = dispatchingExec({
      replies: [{ thread_id: 'thread-5', rank: -1.0 }],
    });
    makeDb(executeSync);

    const result = searchAll('conv-1', 'reply text');
    expect(result).toEqual(['thread-5']);
  });
});
