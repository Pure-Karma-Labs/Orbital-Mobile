import type { StateCreator } from 'zustand';
import type { AppState, MediaItem, MediaSlice } from '../../types/store';

export const createMediaSlice: StateCreator<
  AppState,
  [['zustand/devtools', never]],
  [],
  MediaSlice
> = (set, get) => ({
  // Initial state
  media: {},
  mediaIdsByThread: {},
  mediaIdsByReply: {},
  mediaPurgeGeneration: 0,

  // Actions

  mergeMediaForThread: (threadId, items) => {
    const { media, mediaIdsByThread } = get();
    const updated = { ...media };
    const existingIds = mediaIdsByThread[threadId] ?? [];
    const seen = new Set<string>(existingIds);
    const mergedIds = [...existingIds];
    for (const item of items) {
      const existing = updated[item.id];
      if (existing?.downloadState === 'downloading') {
        if (!seen.has(item.id)) {
          mergedIds.push(item.id);
          seen.add(item.id);
        }
        continue;
      }
      updated[item.id] = item;
      if (!seen.has(item.id)) {
        mergedIds.push(item.id);
        seen.add(item.id);
      }
    }
    set(
      {
        media: updated,
        mediaIdsByThread: {
          ...get().mediaIdsByThread,
          [threadId]: mergedIds,
        },
      },
      false,
      'media/mergeMediaForThread',
    );
  },

  mergeMediaForReply: (replyId, items) => {
    const { media, mediaIdsByReply } = get();
    const updated = { ...media };
    const existingIds = mediaIdsByReply[replyId] ?? [];
    const seen = new Set<string>(existingIds);
    const mergedIds = [...existingIds];
    for (const item of items) {
      const existing = updated[item.id];
      if (existing?.downloadState === 'downloading') {
        if (!seen.has(item.id)) {
          mergedIds.push(item.id);
          seen.add(item.id);
        }
        continue;
      }
      updated[item.id] = item;
      if (!seen.has(item.id)) {
        mergedIds.push(item.id);
        seen.add(item.id);
      }
    }
    set(
      {
        media: updated,
        mediaIdsByReply: {
          ...get().mediaIdsByReply,
          [replyId]: mergedIds,
        },
      },
      false,
      'media/mergeMediaForReply',
    );
  },

  mergeMediaBatch: (byParent) => {
    set((state) => {
      const updatedMedia = { ...state.media };
      const updatedThreadIndex = { ...state.mediaIdsByThread };
      const updatedReplyIndex = { ...state.mediaIdsByReply };

      for (const [parentId, { type, items }] of byParent) {
        const indexMap = type === 'thread' ? updatedThreadIndex : updatedReplyIndex;
        const existingIds = indexMap[parentId] ?? [];
        const seen = new Set<string>(existingIds);
        const mergedIds = [...existingIds];

        for (const item of items) {
          const existing = updatedMedia[item.id];
          if (existing?.downloadState === 'downloading') {
            if (!seen.has(item.id)) {
              mergedIds.push(item.id);
              seen.add(item.id);
            }
            continue;
          }
          updatedMedia[item.id] = item;
          if (!seen.has(item.id)) {
            mergedIds.push(item.id);
            seen.add(item.id);
          }
        }

        indexMap[parentId] = mergedIds;
      }

      return {
        media: updatedMedia,
        mediaIdsByThread: updatedThreadIndex,
        mediaIdsByReply: updatedReplyIndex,
      };
    }, false, 'media/mergeMediaBatch');
  },

  setMediaBatch: (items) => {
    set((state) => {
      const updated = { ...state.media };
      for (const item of items) {
        const existing = updated[item.id];
        // Don't clobber items that are actively downloading —
        // that would reset the download state and trigger abort/restart loops.
        if (existing?.downloadState === 'downloading') continue;
        updated[item.id] = item;
      }
      return { media: updated };
    }, false, 'media/setMediaBatch');
  },

  upsertMedia: (item) => {
    const { media, mediaIdsByThread, mediaIdsByReply } = get();
    const updatedMedia = { ...media, [item.id]: item };

    // Update thread index if item has a threadId
    let updatedThreadIndex = mediaIdsByThread;
    if (item.threadId) {
      const current = mediaIdsByThread[item.threadId] ?? [];
      if (!current.includes(item.id)) {
        updatedThreadIndex = {
          ...mediaIdsByThread,
          [item.threadId]: [...current, item.id],
        };
      }
    }

    // Update reply index if item has a replyId
    let updatedReplyIndex = mediaIdsByReply;
    if (item.replyId) {
      const current = mediaIdsByReply[item.replyId] ?? [];
      if (!current.includes(item.id)) {
        updatedReplyIndex = {
          ...mediaIdsByReply,
          [item.replyId]: [...current, item.id],
        };
      }
    }

    set(
      {
        media: updatedMedia,
        mediaIdsByThread: updatedThreadIndex,
        mediaIdsByReply: updatedReplyIndex,
      },
      false,
      'media/upsertMedia',
    );
  },

  updateMediaDownloadState: (id, state, localPath) => {
    const { media } = get();
    const existing = media[id];
    if (!existing) return;
    set(
      {
        media: {
          ...media,
          [id]: {
            ...existing,
            downloadState: state,
            ...(localPath !== undefined ? { localPath } : {}),
          },
        },
      },
      false,
      'media/updateMediaDownloadState',
    );
  },

  updateMediaUploadState: (id, state) => {
    const { media } = get();
    const existing = media[id];
    if (!existing) return;
    set(
      {
        media: {
          ...media,
          [id]: { ...existing, uploadState: state },
        },
      },
      false,
      'media/updateMediaUploadState',
    );
  },

  // One author is the one-element case of many (#906 review): a cross-device
  // hydrate learns several ids at once and must not pay a full scan per id.
  removeMediaForAuthor: (authorId) => {
    get().removeMediaForAuthors([authorId]);
  },

  removeMediaForAuthors: (authorIds) => {
    const { media, mediaIdsByThread, mediaIdsByReply, replies, threads } = get();
    const doomedAuthors = new Set(authorIds);
    if (doomedAuthors.size === 0) return;

    // Author resolution mirrors the repository's `AUTHOR_EXPR`: a reply's
    // author for reply media, the thread's author otherwise. A parent that is
    // not in the store resolves to null and the item is KEPT — the same
    // fail-open rule the SQL `COALESCE(…, '')` and `isBlockedAuthor` use.
    const doomed = new Set<string>();
    for (const item of Object.values(media)) {
      const author = item.replyId
        ? replies[item.replyId]?.authorId ?? null
        : item.threadId
          ? threads[item.threadId]?.authorId ?? null
          : null;
      if (author !== null && doomedAuthors.has(author)) doomed.add(item.id);
    }
    // No `set` at all when nothing matches: this runs on every block and on
    // every cross-device hydrate, and a new map identity would re-render every
    // gallery for nothing.
    if (doomed.size === 0) return;

    const updatedMedia: Record<string, MediaItem> = {};
    for (const [id, item] of Object.entries(media)) {
      if (!doomed.has(id)) updatedMedia[id] = item;
    }

    const pruneIndex = (
      index: Record<string, string[]>,
    ): Record<string, string[]> => {
      const next: Record<string, string[]> = {};
      for (const [parentId, ids] of Object.entries(index)) {
        next[parentId] = ids.some((id) => doomed.has(id))
          ? ids.filter((id) => !doomed.has(id))
          : ids;
      }
      return next;
    };

    set(
      {
        media: updatedMedia,
        mediaIdsByThread: pruneIndex(mediaIdsByThread),
        mediaIdsByReply: pruneIndex(mediaIdsByReply),
      },
      false,
      'media/removeMediaForAuthors',
    );
  },

  /**
   * One `set()` for many ids (#923). See {@link MediaActions.removeMediaBatch}.
   *
   * THE GENERATION IS BUMPED FOR EVERY NON-EMPTY BATCH, whether or not these
   * maps changed. File Library does not page from this slice — it pages from
   * SQLITE — and `teardownMediaIds` has already deleted those rows by the time
   * it calls here. The maps, meanwhile, are not persisted, so a perfectly
   * normal batch contains ids this session never hydrated and would change
   * nothing in memory while the rows behind the grid on screen are gone. Tying
   * the invalidation token to the in-memory diff meant exactly that case left a
   * stale page showing media whose files no longer exist. The cost of the other
   * direction is one SQLite page read per teardown.
   *
   * The map WRITES are still diffed, key by key: an unchanged map keeps its
   * identity, so no grid or lightbox selector re-renders for an id it never
   * held. Both indexes are checked, not just the entity map — one that only
   * clears a dangling index entry is still a change.
   */
  removeMediaBatch: (ids) => {
    const { media, mediaIdsByThread, mediaIdsByReply, mediaPurgeGeneration } =
      get();
    const doomed: ReadonlySet<string> =
      ids instanceof Set ? ids : new Set(ids as readonly string[]);
    if (doomed.size === 0) return;

    let removedEntity = false;
    const updatedMedia: Record<string, MediaItem> = {};
    for (const [id, item] of Object.entries(media)) {
      if (doomed.has(id)) removedEntity = true;
      else updatedMedia[id] = item;
    }

    const pruneIndex = (
      index: Record<string, string[]>,
    ): Record<string, string[]> => {
      let changed = false;
      const next: Record<string, string[]> = {};
      for (const [parentId, mediaIds] of Object.entries(index)) {
        if (mediaIds.some((id) => doomed.has(id))) {
          changed = true;
          next[parentId] = mediaIds.filter((id) => !doomed.has(id));
        } else {
          next[parentId] = mediaIds;
        }
      }
      // Identity preserved when nothing was pruned: a fresh object of the same
      // entries is a changed reference to every selector reading it.
      return changed ? next : index;
    };

    set(
      {
        media: removedEntity ? updatedMedia : media,
        mediaIdsByThread: pruneIndex(mediaIdsByThread),
        mediaIdsByReply: pruneIndex(mediaIdsByReply),
        mediaPurgeGeneration: mediaPurgeGeneration + 1,
      },
      false,
      'media/removeMediaBatch',
    );
  },

  removeMedia: (id) => {
    const { media, mediaIdsByThread, mediaIdsByReply } = get();
    const item = media[id];
    if (!item) return;

    const { [id]: _removed, ...rest } = media;

    // Remove from thread index
    let updatedThreadIndex = mediaIdsByThread;
    if (item.threadId && mediaIdsByThread[item.threadId]) {
      updatedThreadIndex = {
        ...mediaIdsByThread,
        [item.threadId]: mediaIdsByThread[item.threadId].filter((mid) => mid !== id),
      };
    }

    // Remove from reply index
    let updatedReplyIndex = mediaIdsByReply;
    if (item.replyId && mediaIdsByReply[item.replyId]) {
      updatedReplyIndex = {
        ...mediaIdsByReply,
        [item.replyId]: mediaIdsByReply[item.replyId].filter((mid) => mid !== id),
      };
    }

    set(
      {
        media: rest,
        mediaIdsByThread: updatedThreadIndex,
        mediaIdsByReply: updatedReplyIndex,
      },
      false,
      'media/removeMedia',
    );
  },
});
