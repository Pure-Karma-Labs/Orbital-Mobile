/**
 * Tests for the shared id-level media teardown (#724).
 *
 * The one invariant worth a dedicated suite is ORDER: the DB row must be
 * deleted BEFORE the plaintext file is unlinked. Reversed, a mid-teardown
 * failure leaves a row whose file is gone, which cleanupOrphanedMedia's DB pass
 * re-arms as 'pending' — silently re-downloading the very frame the teardown
 * existed to destroy.
 */

jest.mock('@dr.pogodin/react-native-fs');

const mockDeleteMedia = jest.fn();
const mockDeleteMediaByIds = jest.fn();
const mockGetTeardownRows = jest.fn();

jest.mock('../../database/repositories/mediaRepository', () => ({
  deleteMedia: (...args: unknown[]) => mockDeleteMedia(...args),
  deleteMediaByIds: (...args: unknown[]) => mockDeleteMediaByIds(...args),
  getMediaTeardownRowsByIds: (...args: unknown[]) => mockGetTeardownRows(...args),
}));

// `mock`-prefixed so the jest.mock factory may close over it.
const mockDbInitialized = { value: true };

jest.mock('../../database/connection', () => ({
  isDatabaseInitialized: () => mockDbInitialized.value,
}));

const mockRemoveMedia = jest.fn();
const mockRemoveMediaBatch = jest.fn();

jest.mock('../../stores/useAppStore', () => ({
  useAppStore: {
    getState: jest.fn(() => ({
      removeMedia: mockRemoveMedia,
      removeMediaBatch: mockRemoveMediaBatch,
    })),
  },
}));

import { teardownLocalMedia, teardownMediaIds } from '../media/mediaTeardown';
import { MEDIA_DIR } from '../media/mediaPaths';

interface TeardownRow {
  id: string;
  local_path: string | null;
  thumbnail_media_id: string | null;
}

/**
 * Arm the repository's teardown-row read with a fixture table.
 *
 * `getMediaTeardownRowsByIds` is a SET query, so the mock answers exactly the
 * ids it is asked about — which is what lets the thumbnail-child case assert
 * that the child is reached through its PARENT's `thumbnail_media_id` and not
 * through a thread or reply link it does not have.
 */
function armTeardownRows(rows: readonly TeardownRow[]): void {
  const byId = new Map(rows.map((row) => [row.id, row]));
  mockGetTeardownRows.mockImplementation((ids: readonly string[]) =>
    ids.map((id) => byId.get(id)).filter((row): row is TeardownRow => row !== undefined),
  );
}

function teardownRow(
  id: string,
  localPath: string | null,
  thumbnailMediaId: string | null = null,
): TeardownRow {
  return { id, local_path: localPath, thumbnail_media_id: thumbnailMediaId };
}

const rnfs = require('@dr.pogodin/react-native-fs');

beforeEach(() => {
  jest.clearAllMocks();
  mockDbInitialized.value = true;
  rnfs.unlink.mockResolvedValue(undefined);
});

describe('teardownLocalMedia', () => {
  it('deletes the row, then unlinks the file, then drops the store entry', async () => {
    await teardownLocalMedia('media-1', '/tmp/media/media-1.jpg');

    expect(mockDeleteMedia).toHaveBeenCalledWith('media-1');
    expect(rnfs.unlink).toHaveBeenCalledWith('/tmp/media/media-1.jpg');
    expect(mockRemoveMedia).toHaveBeenCalledWith('media-1');

    expect(mockDeleteMedia.mock.invocationCallOrder[0]).toBeLessThan(
      rnfs.unlink.mock.invocationCallOrder[0],
    );
  });

  it('skips the unlink when there is no local path', async () => {
    await teardownLocalMedia('media-2', null);

    expect(mockDeleteMedia).toHaveBeenCalledWith('media-2');
    expect(rnfs.unlink).not.toHaveBeenCalled();
    expect(mockRemoveMedia).toHaveBeenCalledWith('media-2');
  });

  it('skips the row delete when the database is not initialized', async () => {
    mockDbInitialized.value = false;

    await teardownLocalMedia('media-3', '/tmp/media/media-3.jpg');

    expect(mockDeleteMedia).not.toHaveBeenCalled();
    // The file and the store entry still go: a ghost row is recoverable,
    // a surviving plaintext frame is not.
    expect(rnfs.unlink).toHaveBeenCalledWith('/tmp/media/media-3.jpg');
    expect(mockRemoveMedia).toHaveBeenCalledWith('media-3');
  });

  it('still unlinks and clears the store when the row delete throws', async () => {
    mockDeleteMedia.mockImplementationOnce(() => {
      throw new Error('db locked');
    });

    await teardownLocalMedia('media-4', '/tmp/media/media-4.jpg');

    expect(rnfs.unlink).toHaveBeenCalledWith('/tmp/media/media-4.jpg');
    expect(mockRemoveMedia).toHaveBeenCalledWith('media-4');
  });

  it('swallows a removeMedia failure', async () => {
    // The store is the last of the three steps and the only one whose failure
    // could still reach the caller. A rollback that throws here would mask the
    // original upload error the caller is about to classify.
    mockRemoveMedia.mockImplementationOnce(() => {
      throw new Error('store exploded');
    });

    await expect(
      teardownLocalMedia('media-6', '/tmp/media/media-6.jpg'),
    ).resolves.toBeUndefined();
    expect(mockDeleteMedia).toHaveBeenCalledWith('media-6');
    expect(rnfs.unlink).toHaveBeenCalledWith('/tmp/media/media-6.jpg');
  });

  it('swallows an unlink failure and still clears the store', async () => {
    rnfs.unlink.mockRejectedValueOnce(new Error('ENOENT'));

    await expect(
      teardownLocalMedia('media-5', '/tmp/media/media-5.jpg'),
    ).resolves.toBeUndefined();
    expect(mockRemoveMedia).toHaveBeenCalledWith('media-5');
  });
});

// ---------------------------------------------------------------------------
// teardownMediaIds — the batched form (#923)
// ---------------------------------------------------------------------------

describe('teardownMediaIds', () => {
  it('keeps the row -> file -> store order, with ONE store write', async () => {
    armTeardownRows([
      teardownRow('media-1', 'media/media-1.jpg'),
      teardownRow('media-2', 'media/media-2.jpg'),
    ]);

    const torn = await teardownMediaIds(['media-1', 'media-2']);

    expect(torn.sort()).toEqual(['media-1', 'media-2']);

    // One set delete for the whole batch, not one per id.
    expect(mockDeleteMediaByIds).toHaveBeenCalledTimes(1);
    expect(mockDeleteMediaByIds.mock.calls[0][0].sort()).toEqual([
      'media-1',
      'media-2',
    ]);
    expect(mockDeleteMedia).not.toHaveBeenCalled();

    // Relative columns resolved before they reach unlink: the raw value would
    // have been a silent no-op, leaving the plaintext on disk.
    expect(rnfs.unlink).toHaveBeenCalledWith(`${MEDIA_DIR}/media-1.jpg`);
    expect(rnfs.unlink).toHaveBeenCalledWith(`${MEDIA_DIR}/media-2.jpg`);

    // ONE store write for the batch, covering every id.
    expect(mockRemoveMediaBatch).toHaveBeenCalledTimes(1);
    expect(mockRemoveMediaBatch.mock.calls[0][0].sort()).toEqual([
      'media-1',
      'media-2',
    ]);
    expect(mockRemoveMedia).not.toHaveBeenCalled();

    // Rows first: reversed, a failure here leaves a row whose file is gone,
    // which cleanupOrphanedMedia re-arms as 'pending' and re-downloads.
    const firstUnlink = rnfs.unlink.mock.invocationCallOrder[0];
    expect(mockDeleteMediaByIds.mock.invocationCallOrder[0]).toBeLessThan(firstUnlink);
    // Store last.
    const lastUnlink = rnfs.unlink.mock.invocationCallOrder[
      rnfs.unlink.mock.invocationCallOrder.length - 1
    ];
    expect(lastUnlink).toBeLessThan(
      mockRemoveMediaBatch.mock.invocationCallOrder[0],
    );
  });

  it("takes a video's thumbnail child down with its parent", async () => {
    // The child carries NULL thread_id and NULL reply_id, so no caller's set
    // query can see it: `thumbnail_media_id` on the parent is the only link,
    // and its file is a decrypted frame of the video.
    armTeardownRows([
      teardownRow('video-1', 'media/video-1.mp4', 'thumb-1'),
      teardownRow('thumb-1', 'media/thumb-1.jpg'),
    ]);

    const torn = await teardownMediaIds(['video-1']);

    expect(torn.sort()).toEqual(['thumb-1', 'video-1']);
    expect(mockDeleteMediaByIds.mock.calls[0][0].sort()).toEqual([
      'thumb-1',
      'video-1',
    ]);
    expect(rnfs.unlink).toHaveBeenCalledWith(`${MEDIA_DIR}/thumb-1.jpg`);
    expect(mockRemoveMediaBatch.mock.calls[0][0].sort()).toEqual([
      'thumb-1',
      'video-1',
    ]);
    // Still one store write, children included.
    expect(mockRemoveMediaBatch).toHaveBeenCalledTimes(1);
  });

  it('does not tear the same child down twice when both ids are passed', async () => {
    armTeardownRows([
      teardownRow('video-1', 'media/video-1.mp4', 'thumb-1'),
      teardownRow('thumb-1', 'media/thumb-1.jpg'),
    ]);

    const torn = await teardownMediaIds(['video-1', 'thumb-1', 'video-1']);

    expect(torn.sort()).toEqual(['thumb-1', 'video-1']);
    expect(mockDeleteMediaByIds.mock.calls[0][0].sort()).toEqual([
      'thumb-1',
      'video-1',
    ]);
  });

  it('deletes the row and attempts no unlink when local_path is NULL', async () => {
    armTeardownRows([teardownRow('media-1', null)]);

    await teardownMediaIds(['media-1']);

    expect(mockDeleteMediaByIds).toHaveBeenCalledWith(['media-1']);
    expect(rnfs.unlink).not.toHaveBeenCalled();
    expect(mockRemoveMediaBatch).toHaveBeenCalledWith(['media-1']);
  });

  it('touches NOTHING when the database is not initialized', async () => {
    mockDbInitialized.value = false;
    armTeardownRows([teardownRow('media-1', 'media/media-1.jpg')]);

    const torn = await teardownMediaIds(['media-1']);

    // No path can be resolved without the DB, so unlinking blind is not an
    // option and a store write alone would only hide rows that still exist.
    expect(torn).toEqual([]);
    expect(mockGetTeardownRows).not.toHaveBeenCalled();
    expect(mockDeleteMediaByIds).not.toHaveBeenCalled();
    expect(rnfs.unlink).not.toHaveBeenCalled();
    expect(mockRemoveMediaBatch).not.toHaveBeenCalled();
  });

  it('is a no-op for an empty id list', async () => {
    const torn = await teardownMediaIds([]);

    expect(torn).toEqual([]);
    expect(mockGetTeardownRows).not.toHaveBeenCalled();
    expect(mockDeleteMediaByIds).not.toHaveBeenCalled();
    expect(mockRemoveMediaBatch).not.toHaveBeenCalled();
  });

  it('leaves the files alone when the row delete fails', async () => {
    armTeardownRows([teardownRow('media-1', 'media/media-1.jpg')]);
    mockDeleteMediaByIds.mockImplementationOnce(() => {
      throw new Error('db exploded');
    });

    const torn = await teardownMediaIds(['media-1']);

    // A surviving row whose file is gone is the shape that re-downloads, so a
    // failed row delete must NOT take the file with it.
    expect(torn).toEqual([]);
    expect(rnfs.unlink).not.toHaveBeenCalled();
    expect(mockRemoveMediaBatch).not.toHaveBeenCalled();
  });

  it('still deletes rows and unlinks when the path read fails', async () => {
    mockGetTeardownRows.mockImplementationOnce(() => {
      throw new Error('query exploded');
    });

    const torn = await teardownMediaIds(['media-1']);

    // Nothing can be unlinked without the rows, and tearing the rows down
    // blind would strand the files with no row to find them by, so the whole
    // call backs off and the bootstrap sweep gets it next launch.
    expect(torn).toEqual([]);
    expect(mockDeleteMediaByIds).not.toHaveBeenCalled();
    expect(rnfs.unlink).not.toHaveBeenCalled();
  });

  it('swallows an unlink failure and still makes the store write', async () => {
    armTeardownRows([
      teardownRow('media-1', 'media/media-1.jpg'),
      teardownRow('media-2', 'media/media-2.jpg'),
    ]);
    rnfs.unlink.mockRejectedValueOnce(new Error('EPERM'));

    const torn = await teardownMediaIds(['media-1', 'media-2']);

    expect(torn.sort()).toEqual(['media-1', 'media-2']);
    expect(rnfs.unlink).toHaveBeenCalledTimes(2);
    expect(mockRemoveMediaBatch).toHaveBeenCalledTimes(1);
  });

  it('swallows a store failure without failing the caller', async () => {
    armTeardownRows([teardownRow('media-1', 'media/media-1.jpg')]);
    mockRemoveMediaBatch.mockImplementationOnce(() => {
      throw new Error('store exploded');
    });

    await expect(teardownMediaIds(['media-1'])).resolves.toEqual(['media-1']);
    expect(mockDeleteMediaByIds).toHaveBeenCalledWith(['media-1']);
    expect(rnfs.unlink).toHaveBeenCalledWith(`${MEDIA_DIR}/media-1.jpg`);
  });
});
