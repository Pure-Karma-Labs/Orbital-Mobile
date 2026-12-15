/**
 * `removeThreadsLocally` — the local prune's removal mechanics (#923 §4).
 *
 * This is the one function in the app that destroys a member's cached threads,
 * so what this suite pins is not "it deletes" but the ORDER and the GRAIN that
 * make a partial failure survivable:
 *
 *  - NO DB, NO PRUNE — a vacuous "commit" must not unlink a file or hide a row
 *    whose record still exists;
 *  - a chunk's media is resolved BEFORE its rows go (reply media is reachable
 *    only through `orbital_replies`) and torn down in the SAME chunk, with an
 *    abort honoured only after that teardown finishes;
 *  - the store write is ONE per pass, applied on an abort too and covering only
 *    the chunks that actually committed — a rolled-back chunk must leave the
 *    store showing exactly the rows the database still holds.
 *
 * The yield between chunks is a real `setTimeout(0)`, so the abort cases run on
 * FAKE TIMERS: that is the only way "the world moved between chunks" is
 * actually reachable rather than asserted about code that never interleaves.
 */

const mockDbInitialized = { value: true };

jest.mock('../../database/connection', () => ({
  isDatabaseInitialized: () => mockDbInitialized.value,
}));

const mockDeleteThreadsWithReplies = jest.fn<{ threads: number; replies: number }, [string[]]>();

jest.mock('../../database/repositories/threadRepository', () => ({
  deleteThreadsWithReplies: (ids: string[]) => mockDeleteThreadsWithReplies(ids),
}));

const mockMediaForThreads = jest.fn<{ id: string }[], [string[]]>();
const mockMediaForReplies = jest.fn<{ id: string }[], [string[]]>();

jest.mock('../../database/repositories/mediaRepository', () => ({
  getMediaIdsForThreads: (ids: string[]) => mockMediaForThreads(ids),
  getMediaIdsForThreadReplies: (ids: string[]) => mockMediaForReplies(ids),
}));

const mockTeardownMediaIds = jest.fn<Promise<string[]>, [readonly string[]]>();

jest.mock('../media/mediaTeardown', () => ({
  teardownMediaIds: (ids: readonly string[]) => mockTeardownMediaIds(ids),
}));

const mockPurgeThreads = jest.fn();

jest.mock('../../stores/useAppStore', () => ({
  useAppStore: { getState: () => ({ purgeThreads: mockPurgeThreads }) },
}));

// The engine imports these; nothing in this suite exercises them.
jest.mock('../api/threads', () => ({ getThread: jest.fn() }));
jest.mock('../../database/repositories/threadQuarantineRepository', () => ({
  deleteQuarantineRows: jest.fn(),
  getDueForHardDelete: jest.fn(() => []),
  getQuarantineCheckedCount: jest.fn(() => 0),
  getQuarantineFactsForIds: jest.fn(() => new Map()),
  quarantineThread: jest.fn(() => true),
  recordThreadCheck: jest.fn(),
  unquarantineThreads: jest.fn(() => []),
}));

import { PRUNE_DELETE_CHUNK_SIZE, removeThreadsLocally } from '../threadPrune';

const CONVERSATION = 'orbit-1';

/** `n` thread ids, in order, so a chunk boundary is identifiable by index. */
function threadIds(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `t-${String(i).padStart(4, '0')}`);
}

/** Every id passed to a `deleteThreadsWithReplies` call, flattened. */
function deletedIds(): string[] {
  return mockDeleteThreadsWithReplies.mock.calls.flatMap((call) => call[0]);
}

describe('removeThreadsLocally', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDbInitialized.value = true;
    mockDeleteThreadsWithReplies.mockImplementation((ids) => ({
      threads: ids.length,
      replies: ids.length * 2,
    }));
    mockMediaForThreads.mockReturnValue([]);
    mockMediaForReplies.mockReturnValue([]);
    mockTeardownMediaIds.mockImplementation(async (ids) => [...ids]);
  });

  it('no DB: no store write, no unlink', async () => {
    mockDbInitialized.value = false;

    const result = await removeThreadsLocally(CONVERSATION, ['t1', 't2'], {
      media: 'teardown',
    });

    expect(result).toEqual({ removed: [], mediaIds: [], threads: 0, replies: 0 });
    expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
    expect(mockTeardownMediaIds).not.toHaveBeenCalled();
    expect(mockPurgeThreads).not.toHaveBeenCalled();
  });

  it('NULL retention tears media down, after the rows and inside the chunk', async () => {
    mockMediaForThreads.mockReturnValue([{ id: 'm1' }]);
    mockMediaForReplies.mockReturnValue([{ id: 'm2' }]);
    const order: string[] = [];
    mockMediaForThreads.mockImplementation(() => {
      order.push('collect');
      return [{ id: 'm1' }];
    });
    mockDeleteThreadsWithReplies.mockImplementation((ids) => {
      order.push('rows');
      return { threads: ids.length, replies: 1 };
    });
    mockTeardownMediaIds.mockImplementation(async (ids) => {
      order.push('media');
      return [...ids, 'thumb-of-m1'];
    });

    const result = await removeThreadsLocally(CONVERSATION, ['t1'], { media: 'teardown' });

    // Collection BEFORE the rows: reply media is only reachable through
    // `orbital_replies`, which the delete destroys.
    expect(order).toEqual(['collect', 'rows', 'media']);
    expect(result.removed).toEqual(['t1']);
    expect(result.threads).toBe(1);
    expect(result.replies).toBe(1);
    // The thumbnail child comes back from the teardown, which expands it — the
    // caller needs it for `forgetProcessedMediaIds`.
    expect(result.mediaIds).toEqual(['m1', 'm2', 'thumb-of-m1']);
  });

  it('one store write per pass, not one per chunk', async () => {
    const ids = threadIds(PRUNE_DELETE_CHUNK_SIZE * 2);

    await removeThreadsLocally(CONVERSATION, ids, { media: 'keep' });

    expect(mockDeleteThreadsWithReplies).toHaveBeenCalledTimes(2);
    expect(mockPurgeThreads).toHaveBeenCalledTimes(1);
    expect(mockPurgeThreads).toHaveBeenCalledWith(CONVERSATION, ids, 'hard-delete');
  });

  // `'keep'` is also what an UNKNOWN retention resolves to: §2 P10 maps
  // `contentRetentionDays === null` to `'teardown'` and both a `number` (a
  // retention orbit) and `undefined` (not loaded) to `'keep'`, so the caller
  // resolves that union and this function only ever sees the two words.
  it('a retention orbit — or an unknown one — keeps media rows and files', async () => {
    mockMediaForThreads.mockReturnValue([{ id: 'm1' }]);
    mockMediaForReplies.mockReturnValue([{ id: 'm2' }]);

    const result = await removeThreadsLocally(CONVERSATION, ['t1', 't2'], { media: 'keep' });

    // Not even READ: a `keep` orbit's media rows are not the prune's business,
    // so the set queries never run and nothing can be handed to a teardown.
    expect(mockMediaForThreads).not.toHaveBeenCalled();
    expect(mockMediaForReplies).not.toHaveBeenCalled();
    expect(mockTeardownMediaIds).not.toHaveBeenCalled();
    expect(result.mediaIds).toEqual([]);
    // The rows still go — `keep` is about media, not about the thread.
    expect(result.removed).toEqual(['t1', 't2']);
    expect(mockPurgeThreads).toHaveBeenCalledTimes(1);
    expect(mockPurgeThreads).toHaveBeenCalledWith(CONVERSATION, ['t1', 't2'], 'hard-delete');
  });

  it('the set queries reach reply media as well as thread media', async () => {
    const chunk = ['t1', 't2'];
    mockMediaForThreads.mockReturnValue([{ id: 'm-thread-a' }, { id: 'm-thread-b' }]);
    mockMediaForReplies.mockReturnValue([{ id: 'm-reply-a' }]);

    const result = await removeThreadsLocally(CONVERSATION, chunk, { media: 'teardown' });

    // Reply media hangs off `orbital_replies`, so the thread set query alone
    // would leave every reply attachment on disk with its row gone.
    expect(mockMediaForThreads).toHaveBeenCalledWith(chunk);
    expect(mockMediaForReplies).toHaveBeenCalledWith(chunk);
    expect(mockTeardownMediaIds).toHaveBeenCalledTimes(1);
    expect(mockTeardownMediaIds).toHaveBeenCalledWith([
      'm-thread-a',
      'm-thread-b',
      'm-reply-a',
    ]);
    expect(result.mediaIds).toEqual(['m-thread-a', 'm-thread-b', 'm-reply-a']);
  });

  it('a media id in both set queries is torn down once', async () => {
    // A thread's own media can also be attached to one of its replies, so the
    // two set queries overlap.
    mockMediaForThreads.mockReturnValue([{ id: 'm1' }, { id: 'm-both' }]);
    mockMediaForReplies.mockReturnValue([{ id: 'm-both' }, { id: 'm2' }]);

    const result = await removeThreadsLocally(CONVERSATION, ['t1'], { media: 'teardown' });

    expect(mockTeardownMediaIds).toHaveBeenCalledTimes(1);
    expect(mockTeardownMediaIds).toHaveBeenCalledWith(['m1', 'm-both', 'm2']);
    expect(result.mediaIds).toEqual(['m1', 'm-both', 'm2']);
  });

  it('a failed media read skips the chunk and deletes nothing', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockMediaForThreads.mockImplementation(() => {
      throw new Error('no such table: media');
    });

    const result = await removeThreadsLocally(CONVERSATION, ['t1', 't2'], {
      media: 'teardown',
    });

    // Once the rows are gone there is no way back to a `local_path`, so a
    // chunk whose media cannot be resolved must not be deleted at all.
    expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
    expect(mockPurgeThreads).not.toHaveBeenCalled();
    expect(mockTeardownMediaIds).not.toHaveBeenCalled();
    expect(result).toEqual({ removed: [], mediaIds: [], threads: 0, replies: 0 });

    warn.mockRestore();
  });

  it('an empty id list writes nothing', async () => {
    const result = await removeThreadsLocally(CONVERSATION, [], { media: 'teardown' });

    expect(result).toEqual({ removed: [], mediaIds: [], threads: 0, replies: 0 });
    expect(mockDeleteThreadsWithReplies).not.toHaveBeenCalled();
    expect(mockMediaForThreads).not.toHaveBeenCalled();
    expect(mockTeardownMediaIds).not.toHaveBeenCalled();
    expect(mockPurgeThreads).not.toHaveBeenCalled();
  });

  it('duplicate ids are deduped before anything is deleted', async () => {
    const result = await removeThreadsLocally(CONVERSATION, ['t1', 't2', 't1'], {
      media: 'keep',
    });

    expect(deletedIds()).toEqual(['t1', 't2']);
    expect(result.removed).toEqual(['t1', 't2']);
    // The counts come from the repository, so a duplicated id would otherwise
    // be reported twice and the store write would carry it twice.
    expect(result.threads).toBe(2);
    expect(mockPurgeThreads).toHaveBeenCalledWith(CONVERSATION, ['t1', 't2'], 'hard-delete');
  });

  describe('between chunks', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('chunks of 200 with a yield between', async () => {
      const ids = threadIds(PRUNE_DELETE_CHUNK_SIZE + 5);
      const pending = removeThreadsLocally(CONVERSATION, ids, { media: 'keep' });

      // The first chunk runs synchronously up to the yield.
      await Promise.resolve();
      expect(mockDeleteThreadsWithReplies).toHaveBeenCalledTimes(1);
      expect(mockDeleteThreadsWithReplies.mock.calls[0][0]).toHaveLength(
        PRUNE_DELETE_CHUNK_SIZE,
      );

      // Nothing more happens until the event loop gets its turn, which is the
      // whole point of the yield.
      await jest.advanceTimersByTimeAsync(0);
      const result = await pending;

      expect(mockDeleteThreadsWithReplies).toHaveBeenCalledTimes(2);
      expect(mockDeleteThreadsWithReplies.mock.calls[1][0]).toHaveLength(5);
      expect(result.removed).toEqual(ids);
    });

    it('aborts mid-chunk when stillValid goes false, keeping chunk 2 intact', async () => {
      const ids = threadIds(PRUNE_DELETE_CHUNK_SIZE * 2);
      const chunk1 = ids.slice(0, PRUNE_DELETE_CHUNK_SIZE);
      mockMediaForThreads.mockImplementation((asked) => asked.map((id) => ({ id: `m-${id}` })));

      // The world moves DURING chunk 1's media teardown — the narrowest window
      // there is. The teardown must still finish (a half-torn chunk would leave
      // decrypted frames with no row to reap them) and chunk 2 must never
      // start.
      let valid = true;
      mockTeardownMediaIds.mockImplementation(async (asked) => {
        valid = false;
        return [...asked];
      });

      const pending = removeThreadsLocally(CONVERSATION, ids, {
        media: 'teardown',
        stillValid: () => valid,
      });

      await jest.advanceTimersByTimeAsync(0);
      const result = await pending;

      expect(deletedIds()).toEqual(chunk1);
      expect(result.removed).toEqual(chunk1);
      expect(mockTeardownMediaIds).toHaveBeenCalledTimes(1);
      // The store write still happens on an abort, covering ONLY the chunk
      // that committed — the rows the database no longer holds.
      expect(mockPurgeThreads).toHaveBeenCalledTimes(1);
      expect(mockPurgeThreads).toHaveBeenCalledWith(CONVERSATION, chunk1, 'hard-delete');
    });

    it('aborts when a later chunk holds the open thread', async () => {
      const ids = threadIds(PRUNE_DELETE_CHUNK_SIZE * 2);
      const chunk1 = ids.slice(0, PRUNE_DELETE_CHUNK_SIZE);
      const openId = ids[PRUNE_DELETE_CHUNK_SIZE + 3];

      const pending = removeThreadsLocally(CONVERSATION, ids, {
        media: 'keep',
        isThreadOpen: (id) => id === openId,
      });

      await jest.advanceTimersByTimeAsync(0);
      const result = await pending;

      expect(result.removed).toEqual(chunk1);
      expect(deletedIds()).not.toContain(openId);
    });
  });

  describe('a rolled-back chunk', () => {
    let warn: jest.SpyInstance;

    beforeEach(() => {
      jest.useFakeTimers();
      warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      warn.mockRestore();
      jest.useRealTimers();
    });

    it('a rolled-back chunk is not reported removed and is not purged from the store', async () => {
      mockMediaForThreads.mockReturnValue([{ id: 'm1' }]);
      mockDeleteThreadsWithReplies.mockImplementation(() => {
        throw new Error('database is locked');
      });

      const result = await removeThreadsLocally(CONVERSATION, ['t1', 't2'], {
        media: 'teardown',
      });

      expect(result.removed).toEqual([]);
      expect(result.threads).toBe(0);
      expect(result.replies).toBe(0);
      // The store must keep showing exactly the rows the database still holds.
      expect(mockPurgeThreads).not.toHaveBeenCalled();
      // And a chunk whose rows survived must keep its media: the files are
      // still reachable from the rows that were rolled back.
      expect(mockTeardownMediaIds).not.toHaveBeenCalled();
    });

    it('a second-chunk rollback leaves the first chunk removed and purged', async () => {
      const ids = threadIds(PRUNE_DELETE_CHUNK_SIZE * 2);
      const chunk1 = ids.slice(0, PRUNE_DELETE_CHUNK_SIZE);
      mockDeleteThreadsWithReplies.mockImplementationOnce((asked) => ({
        threads: asked.length,
        replies: 0,
      }));
      mockDeleteThreadsWithReplies.mockImplementationOnce(() => {
        throw new Error('database is locked');
      });

      const pending = removeThreadsLocally(CONVERSATION, ids, { media: 'keep' });
      await jest.advanceTimersByTimeAsync(0);
      const result = await pending;

      expect(mockDeleteThreadsWithReplies).toHaveBeenCalledTimes(2);
      expect(result.removed).toEqual(chunk1);
      expect(result.threads).toBe(PRUNE_DELETE_CHUNK_SIZE);
      // One store write, covering the committed chunk only.
      expect(mockPurgeThreads).toHaveBeenCalledTimes(1);
      expect(mockPurgeThreads).toHaveBeenCalledWith(CONVERSATION, chunk1, 'hard-delete');
    });
  });
});
