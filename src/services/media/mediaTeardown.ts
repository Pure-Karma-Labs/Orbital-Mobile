/**
 * Shared local media teardown — one id at a time, or a whole set at once.
 *
 * One media id has THREE local representations — the DB row, the plaintext
 * file on disk, and the Zustand entry — and every path that destroys one must
 * destroy all three in the same order:
 *   - {@link teardownLocalMedia} for a single id whose path the caller already
 *     holds (`mediaUploadService.rollbackOneMedia`, which keeps its store-first
 *     path on purpose — #721/#724);
 *   - {@link teardownMediaIds} for a SET, which is the shape every sweep
 *     actually has: the reply-takedown sweep, the historical thumbnail-orphan
 *     reaper (#724c) and the local thread prune (#923).
 *
 * This module is a LEAF: it imports the repository, the DB guard, the store,
 * the path resolver and RNFS, and nothing from the services that call it, so
 * it introduces no cycle (`src/services/media/` is already imported by both).
 */

import { unlink } from '@dr.pogodin/react-native-fs';
import {
  deleteMedia,
  deleteMediaByIds,
  getMediaTeardownRowsByIds,
} from '../../database/repositories/mediaRepository';
import { isDatabaseInitialized } from '../../database/connection';
import { useAppStore } from '../../stores/useAppStore';
import { resolveMediaPath } from './mediaPaths';

/**
 * Destroy the local half of one media id: DB row, plaintext file, store entry.
 *
 * ORDER IS LOAD-BEARING — deleteMedia runs BEFORE unlink. If the file were
 * unlinked first and deleteMedia then threw, the surviving row would be
 * re-armed for download by `cleanupOrphanedMedia`'s DB pass (it flips a
 * downloaded row whose file is missing back to 'pending', and
 * getPendingDownloadsWithKeys deliberately INCLUDES thumbnails), silently
 * re-materializing the very plaintext frame this teardown exists to destroy.
 * The opposite residue — a file with no row — is harmless and self-heals
 * through that same sweep's no-row branch.
 *
 * @param id Media id to tear down.
 * @param localPath ABSOLUTE plaintext path, or null when nothing is on disk.
 *   Callers resolve this themselves (store-first for rollback, the row's
 *   `local_path` via resolveMediaPath for the reaper) — the raw DB column must
 *   never reach unlink().
 *
 * Best-effort throughout: a teardown failure must never mask the caller's own
 * error.
 */
export async function teardownLocalMedia(
  id: string,
  localPath: string | null,
): Promise<void> {
  if (isDatabaseInitialized()) {
    try {
      deleteMedia(id);
    } catch {
      // Best-effort -- the store removal below still hides the ghost row
    }
  }
  if (localPath) {
    await unlink(localPath).catch(() => {});
  }
  try {
    useAppStore.getState().removeMedia(id);
  } catch {
    // Best-effort, like the two steps above: the row and the file are already
    // gone, and a throwing store must not turn a cleanup into the caller's
    // error. A stale entry is cosmetic and dies with the next hydration.
  }
}

/**
 * Destroy the local half of MANY media ids, in three batched phases (#923).
 *
 * THE ORDER IS THE SAME INVARIANT {@link teardownLocalMedia} documents, just
 * applied set-at-a-time:
 *
 *   1. resolve the files (a read, before anything is destroyed — once the rows
 *      are gone there is no way back to a `local_path`);
 *   2. DELETE the rows, in chunks of 200;
 *   3. unlink the files;
 *   4. ONE `removeMediaBatch` store write.
 *
 * Rows before files, for the reason spelled out on `teardownLocalMedia`: a
 * surviving row whose file is missing is re-armed for download by
 * `cleanupOrphanedMedia`, which would re-materialize the very plaintext frame
 * this call exists to destroy. A file with no row is the harmless residue and
 * self-heals through the same sweep.
 *
 * Store LAST, and only once: the media maps are not persisted, so the store is
 * the cheapest of the three to be wrong about, and a single write means the
 * grid, the lightbox and the throttle-free MMKV persist see one transition per
 * pass instead of one per file.
 *
 * A video's THUMBNAIL CHILD goes with its parent: the child row carries NULL
 * `thread_id`/`reply_id`, so no caller's set query can see it, and its
 * `local_path` is a decrypted frame of the video. Expanding here rather than in
 * each caller is what makes "no orphaned child frame" a property of the
 * teardown instead of a thing four call sites have to remember. One level deep
 * only — a thumbnail has no thumbnail.
 *
 * NO DB, NO TEARDOWN: without an open database there is no `local_path` to
 * resolve, so this returns `[]` having touched nothing. Unlinking blind is not
 * an option and a store write alone would only hide rows that still exist.
 *
 * Best-effort throughout, like the single-id form: a teardown failure must
 * never mask the caller's own error, and every phase is independently
 * recoverable by the bootstrap sweeps.
 *
 * @param ids Media ids to tear down. De-duplicated; unknown ids are harmless.
 * @returns every id actually torn down, thumbnail children included — the set
 *   the caller should pass to `forgetProcessedMediaIds`.
 */
export async function teardownMediaIds(
  ids: readonly string[],
): Promise<string[]> {
  if (ids.length === 0) return [];
  if (!isDatabaseInitialized()) return [];

  const requested = [...new Set(ids)];

  // Phase 1 — resolve, including one level of thumbnail children.
  let rows;
  try {
    rows = getMediaTeardownRowsByIds(requested);
  } catch {
    return [];
  }

  const doomed = new Set<string>(requested);
  const childIds: string[] = [];
  for (const row of rows) {
    if (row.thumbnail_media_id && !doomed.has(row.thumbnail_media_id)) {
      doomed.add(row.thumbnail_media_id);
      childIds.push(row.thumbnail_media_id);
    }
  }
  if (childIds.length > 0) {
    try {
      rows = [...rows, ...getMediaTeardownRowsByIds(childIds)];
    } catch {
      // The child's own path is lost, so its frame survives this pass and is
      // reaped by `reapOrphanedThumbnailRows` on a later launch. Its row still
      // goes below, which is what stops it being re-downloaded.
    }
  }

  const paths: string[] = [];
  for (const row of rows) {
    const resolved = resolveMediaPath(row.local_path);
    if (resolved) paths.push(resolved);
  }

  const doomedIds = [...doomed];

  // Phase 2 — rows.
  try {
    deleteMediaByIds(doomedIds);
  } catch {
    // Leave the files alone: a surviving row with a deleted file is the shape
    // that re-downloads, so a failed row delete must not take the file with it.
    return [];
  }

  // Phase 3 — files.
  for (const path of paths) {
    await unlink(path).catch(() => {});
  }

  // Phase 4 — store, once.
  try {
    useAppStore.getState().removeMediaBatch(doomedIds);
  } catch {
    // Cosmetic only, and it dies with the next hydration.
  }

  return doomedIds;
}
