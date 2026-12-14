/**
 * FileLibraryScreen — browse all media across orbits.
 *
 * Accessible from Settings > File Library. Shows a paginated 3-column grid
 * of media files with filter chips (content type, orbit) and sort controls.
 *
 * CRITICAL: Does NOT use MediaItemView in the grid — it auto-downloads via
 * useMediaDownload. Instead, FileLibraryCell shows blurHash/placeholder for
 * non-downloaded items and triggers download only on tap.
 *
 * ## "Save all" (#878 PR 2)
 *
 * The header's right slot starts a BATCH save of everything matching the
 * active filters — not just the loaded page. This screen owns the whole
 * conversation with the user (disclosure, the zero and low-storage arms, the
 * confirm Alert, the permission) and `media/bulkExportRunner` owns the run.
 *
 * The run deliberately outlives this screen: its state lives in a vanilla
 * zustand store read through `useStore`, so navigating away and back
 * REATTACHES to a batch in flight instead of orphaning it. Nothing about the
 * run is component state.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  Pressable,
  ScrollView,
  Text,
  View,
  useWindowDimensions,
  type ImageStyle,
  type ListRenderItemInfo,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useStore } from 'zustand';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTheme } from '../theme';
import { useConversations } from '../stores';
import { useAppStore } from '../stores/useAppStore';
import { Header } from '../components/Header';
import { QuotaBar } from './settings/QuotaBar';
import { BulkExportStatus } from './settings/BulkExportPanel';
import { OrbitalSpinner } from '../components/OrbitalSpinner';
import { MediaLightbox } from '../components/MediaLightbox';
import { mediaRowToItem } from '../database/repositories/mediaMapper';
import {
  getAllMedia,
  getMediaConversationIds,
  type MediaRowWithConversation,
} from '../database/repositories/mediaRepository';
import { isDatabaseInitialized } from '../database/connection';
import { downloadAndDecryptMedia, recoverStalePaths } from '../services/mediaDownloadService';
import { MEDIA_DIR, resolveMediaPath } from '../services/media/mediaPaths';
import { isExportableConversation } from '../services/media/exportAccess';
import { resolveDmPeerId } from '../utils/dmPeer';
import {
  ensureBulkExportPermission,
  ensureExportDisclosure,
} from '../services/mediaExportService';
import {
  bulkExportStore,
  checkBulkExportSpace,
  describeBulkConfirm,
  prepareBulkExport,
  startBulkExport,
} from '../services/media/bulkExportRunner';
import { formatMB } from '../utils/formatBytes';
import { getGroupQuota } from '../services/api/groups';
import type { GroupQuotaResponse } from '../types/api';
import type { SettingsStackParamList } from '../navigation/types';
import type { MediaItem } from '../types/store';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PAGE_SIZE = 30;
const NUM_COLUMNS = 3;
const GRID_GAP = 2;

type Props = NativeStackScreenProps<SettingsStackParamList, 'FileLibrary'>;

type ContentFilter = 'all' | 'image' | 'video' | 'document';

interface SortState {
  sortBy: 'date' | 'size';
  sortOrder: 'asc' | 'desc';
  label: string;
}

const SORT_CYCLE: SortState[] = [
  { sortBy: 'date', sortOrder: 'desc', label: 'Newest' },
  { sortBy: 'date', sortOrder: 'asc', label: 'Oldest' },
  { sortBy: 'size', sortOrder: 'desc', label: 'Largest' },
  { sortBy: 'size', sortOrder: 'asc', label: 'Smallest' },
];

/**
 * The confirm Alert for a batch save.
 *
 * Its own dialog, never merged with the disclosure: one button must not
 * approve two different decisions (see `ensureExportDisclosure`). `onDismiss`
 * resolves false so an Android back-press is a refusal, not a hang.
 */
function confirmSaveAll(body: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    Alert.alert(
      'Save all',
      body,
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        { text: 'Save', onPress: () => resolve(true) },
      ],
      { onDismiss: () => resolve(false) },
    );
  });
}

// ---------------------------------------------------------------------------
// FileLibraryCell — lightweight grid cell (no auto-download)
// ---------------------------------------------------------------------------

interface FileLibraryCellProps {
  row: MediaRowWithConversation;
  cellSize: number;
  onPress: (row: MediaRowWithConversation) => void;
}

const FileLibraryCell = React.memo(function FileLibraryCell({
  row,
  cellSize,
  onPress,
}: FileLibraryCellProps): React.JSX.Element {
  const theme = useTheme();
  const storeItem = useAppStore((s) => s.media[row.id]);
  const downloadState = storeItem?.downloadState ?? row.download_state;
  const localPath = storeItem?.localPath ?? resolveMediaPath(row.local_path);

  const isImage = row.content_type.startsWith('image/');
  const isVideo = row.content_type.startsWith('video/');
  const isDownloaded = downloadState === 'downloaded' && localPath;
  const isDownloading = downloadState === 'downloading';
  const isUnavailable = downloadState === 'unavailable';

  const handlePress = useCallback(() => {
    onPress(row);
  }, [onPress, row]);

  const cellStyle: ViewStyle = {
    width: cellSize,
    height: cellSize,
    backgroundColor: theme.colors.borderSubtle,
    borderRadius: theme.borderRadius.base,
    overflow: 'hidden',
  };

  const imageStyle: ImageStyle = {
    width: cellSize,
    height: cellSize,
    borderRadius: theme.borderRadius.base,
  };

  const overlayStyle: ViewStyle = {
    ...cellStyle,
    alignItems: 'center',
    justifyContent: 'center',
  };

  const iconTextStyle: TextStyle = {
    fontFamily: theme.typography.fontFamily.mono,
    fontSize: theme.typography.fontSize.sm,
    color: theme.colors.textTertiary,
    marginTop: theme.spacing.xs,
  };

  if (isDownloaded) {
    if (isImage) {
      return (
        <Pressable onPress={handlePress} testID={`file-cell-${row.id}`}>
          <View style={cellStyle}>
            <Image
              source={{ uri: `file://${localPath}` }}
              style={imageStyle}
              resizeMode="cover"
            />
          </View>
        </Pressable>
      );
    }

    // Video: show thumbnail with play icon overlay
    if (isVideo) {
      return (
        <Pressable onPress={handlePress} testID={`file-cell-${row.id}`}>
          <View style={overlayStyle}>
            <Text style={{ fontSize: 28 }}>{'▶'}</Text>
            <Text style={iconTextStyle}>{row.file_name ?? 'Video'}</Text>
          </View>
        </Pressable>
      );
    }

    // Document: show file icon with extension
    const ext = row.file_name?.split('.').pop()?.toUpperCase() ?? 'FILE';
    return (
      <Pressable onPress={handlePress} testID={`file-cell-${row.id}`}>
        <View style={overlayStyle}>
          <Text style={{ fontSize: 28 }}>{'📄'}</Text>
          <Text style={iconTextStyle}>{ext}</Text>
        </View>
      </Pressable>
    );
  }

  // [panel M2] Unavailable — non-pressable "No longer available" tile
  if (isUnavailable && !localPath) {
    return (
      <View style={overlayStyle} testID={`file-cell-${row.id}-unavailable`}>
        <Text style={iconTextStyle}>{'No longer available'}</Text>
      </View>
    );
  }

  return (
    <Pressable onPress={handlePress} testID={`file-cell-${row.id}`}>
      <View style={overlayStyle}>
        {isDownloading ? (
          <OrbitalSpinner size={20} />
        ) : (
          <>
            <Text style={{ fontSize: 24 }}>{'↓'}</Text>
            <Text style={iconTextStyle}>
              {isImage ? 'IMG' : isVideo ? 'VID' : 'DOC'}
            </Text>
          </>
        )}
      </View>
    </Pressable>
  );
});

// ---------------------------------------------------------------------------
// Main screen component
// ---------------------------------------------------------------------------

export function FileLibraryScreen({ navigation }: Props): React.JSX.Element {
  const theme = useTheme();
  const { width: screenWidth } = useWindowDimensions();
  const cellSize = Math.floor((screenWidth - GRID_GAP * (NUM_COLUMNS - 1) - GRID_GAP * 2) / NUM_COLUMNS);
  const { activeConversationId, conversations } = useConversations();

  // The BARE field selector (#897). Never `?? []` inside the selector: that
  // would hand back a fresh array on every store change, change `loadPage`'s
  // identity on every render and loop the reset effect below. The two derived
  // memos collapse an identity-only change (e.g. a hydrate that added nothing
  // new) to the same `excludeAuthorIds` reference, so only a REAL block or
  // unblock re-runs page 0. `?? []` outside the selector is for the screen
  // test's store mock, which resolves selectors against a partial state.
  const blockedUserIds = useAppStore((s) => s.blockedUserIds);
  // A NUMBER, so zustand's default `Object.is` comparison is right and the
  // grid re-reads SQLite exactly once per prune that removed something (#923).
  // The rows below live in component state, read straight from SQLite, so a
  // local prune is otherwise invisible here: the grid would keep rendering
  // rows whose files are gone and the lightbox would keep opening them. `?? 0`
  // is for the screen test's partial store mock, the same reason as
  // `blockedUserIds` above.
  const mediaPurgeGeneration = useAppStore((s) => s.mediaPurgeGeneration) ?? 0;
  const blockedKey = useMemo(
    () => [...(blockedUserIds ?? [])].sort().join(','),
    [blockedUserIds],
  );
  const excludeAuthorIds = useMemo(
    () => (blockedKey ? blockedKey.split(',') : []),
    [blockedKey],
  );

  // Same idiom for `contacts`: the chip effect below resolves DM peers through
  // the contact reverse-scan, so it must re-run when a LATE contacts hydration
  // first maps a pre-#908 DM row to its peer. Collapsed to a string key over
  // the only thing that effect reads — which contact owns which conversation
  // id — so an avatar or display-name write does not re-run it. Empty (and so
  // free) while nothing is blocked, which is nearly every session.
  const contacts = useAppStore((s) => s.contacts);
  const contactConvKey = useMemo(() => {
    if (excludeAuthorIds.length === 0) return '';
    return Object.values(contacts ?? {})
      .map((c) => `${c.id}:${(c.conversationIds ?? []).join('|')}`)
      .sort()
      .join(',');
  }, [contacts, excludeAuthorIds]);

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  const [contentFilter, setContentFilter] = useState<ContentFilter>('all');
  const [orbitFilter, setOrbitFilter] = useState<string | null>(null);
  const [sortIndex, setSortIndex] = useState(0);
  const [mediaRows, setMediaRows] = useState<MediaRowWithConversation[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const hasMoreRef = useRef(true);
  const loadingMoreRef = useRef(false);
  const [lightboxVisible, setLightboxVisible] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [quota, setQuota] = useState<GroupQuotaResponse | null>(null);
  const [orbitOptions, setOrbitOptions] = useState<Array<{ id: string; name: string }>>([]);

  const sortState = SORT_CYCLE[sortIndex];

  /**
   * Guards every post-await UI effect on this screen (setState, Alert, nav).
   * The Save-all flow awaits four times before it starts anything, and each
   * await is long enough for the user to walk away.
   */
  const mountedRef = useRef(true);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

  // ---------------------------------------------------------------------------
  // Save all (#878 PR 2)
  // ---------------------------------------------------------------------------

  /**
   * PHASE ONLY. The run emits up to four times a second for its whole
   * duration, and this screen renders a 3-column grid plus an unmemoized
   * `MediaLightbox`; subscribing to `completed` here re-rendered both on every
   * tick (#889 review). `BulkExportStatus` holds the full-state subscription.
   */
  const bulkPhase = useStore(bulkExportStore, (s) => s.phase);
  const bulkRunActive = bulkPhase === 'running' || bulkPhase === 'paused';

  /** True between the tap and the run starting (or being refused). */
  const [preparingSaveAll, setPreparingSaveAll] = useState(false);
  const preparingRef = useRef(false);

  const handleSaveAll = useCallback(() => {
    // Ref, not state: two taps in one React batch would both see `false`.
    if (preparingRef.current || bulkRunActive) return;
    preparingRef.current = true;
    setPreparingSaveAll(true);

    void (async () => {
      try {
        // Gate 1: the disclosure, before any DB work and any download.
        if (!(await ensureExportDisclosure())) return;

        // The snapshot is the whole filtered set, not the loaded page.
        const plan = await prepareBulkExport({
          contentTypeFilter: contentFilter === 'all' ? null : contentFilter,
          conversationId: orbitFilter,
          sortBy: sortState.sortBy,
          sortOrder: sortState.sortOrder,
        });
        if (!mountedRef.current) return;

        if (plan === null) {
          // Persisted membership never arrived, so the blocked-author
          // exclusion cannot be trusted. Refusing is the fail-CLOSED choice.
          Alert.alert(
            "Can't save yet",
            'Orbital is still loading your orbits. Try again in a moment.',
          );
          return;
        }

        if (plan.count === 0) {
          Alert.alert(
            'Nothing to save',
            'None of the files shown here can be saved to this device.',
          );
          return;
        }

        const space = await checkBulkExportSpace(plan);
        if (!mountedRef.current) return;
        if (!space.ok) {
          // Blocking, not a warning: starting a batch that cannot finish would
          // fill the device and then stop halfway.
          Alert.alert(
            'Not enough storage',
            `Saving these files needs about ${formatMB(space.requiredBytes)} of free space. ` +
              'Free up some space and try again.',
          );
          return;
        }

        if (!(await confirmSaveAll(describeBulkConfirm(plan)))) return;
        if (!mountedRef.current) return;

        // Gate 2: the permission, once for the whole batch.
        const permission = await ensureBulkExportPermission(plan.needs);
        if (!mountedRef.current || !permission.granted) return;

        startBulkExport(plan, permission);
      } catch {
        // Nothing above is expected to throw — the snapshot is the realistic
        // candidate (SQLite can throw on a closed or corrupt handle). Without
        // this the tap was an unhandled rejection with no feedback at all.
        // The copy names nothing: no path, no id, no driver message.
        if (mountedRef.current) {
          Alert.alert("Couldn't start saving", 'Something went wrong. Please try again.');
        }
      } finally {
        preparingRef.current = false;
        if (mountedRef.current) setPreparingSaveAll(false);
      }
    })();
  }, [bulkRunActive, contentFilter, orbitFilter, sortState.sortBy, sortState.sortOrder]);


  // ---------------------------------------------------------------------------
  // Data loading
  // ---------------------------------------------------------------------------

  const loadPage = useCallback(
    (offset: number, append: boolean) => {
      if (!isDatabaseInitialized()) {
        setLoading(false);
        return;
      }

      const rows = getAllMedia({
        limit: PAGE_SIZE,
        offset,
        sortBy: sortState.sortBy,
        sortOrder: sortState.sortOrder,
        contentTypeFilter: contentFilter === 'all' ? null : contentFilter,
        conversationId: orbitFilter,
        excludeAuthorIds,
      });

      if (rows.length < PAGE_SIZE) {
        hasMoreRef.current = false;
      }

      // Hydrate the Zustand store so MediaLightbox (which uses useMediaDownload)
      // can find these items.
      const items = rows.map(mediaRowToItem);
      useAppStore.getState().setMediaBatch(items);

      if (append) {
        setMediaRows((prev) => [...prev, ...rows]);
      } else {
        setMediaRows(rows);
      }
      setLoading(false);
      setLoadingMore(false);
      loadingMoreRef.current = false;

      // Async recovery: check if files exist on disk for stale rows.
      // Updates DB + store, then refreshes any recovered rows in local state.
      recoverStalePaths(rows).then((recoveredIds) => {
        if (recoveredIds.length === 0) return;
        setMediaRows((prev) =>
          prev.map((r) => {
            if (!recoveredIds.includes(r.id)) return r;
            const ext = r.file_name?.split('.').pop() ?? 'dat';
            return { ...r, download_state: 'downloaded', local_path: `${MEDIA_DIR}/${r.id}.${ext}` };
          }),
        );
      });
    },
    // `mediaPurgeGeneration` is read for its IDENTITY effect only (#923): a
    // bump changes `loadPage`, which re-runs the reset effect below and drops
    // the destroyed rows. It is deliberately not used in the body.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mediaPurgeGeneration is an invalidation token, not an input
    [sortState.sortBy, sortState.sortOrder, contentFilter, orbitFilter, excludeAuthorIds, mediaPurgeGeneration],
  );

  // Reset + reload on filter/sort change (and on a real block/unblock, which
  // changes `excludeAuthorIds` and so `loadPage`'s identity — #897)
  useEffect(() => {
    setMediaRows([]);
    setLoading(true);
    hasMoreRef.current = true;
    loadPage(0, false);
  }, [loadPage]);

  // Load quota + orbit options on mount
  useEffect(() => {
    if (!isDatabaseInitialized()) return;

    // Fetch server-side quota from the active orbit
    if (activeConversationId) {
      const activeConv = conversations[activeConversationId];
      if (activeConv?.type === 'group') {
        getGroupQuota(activeConversationId)
          .then(setQuota)
          .catch(() => {});
      }
    }

    const convIds = getMediaConversationIds();
    // These chips are built from conversation NAMES, DMs included, so a
    // blocked peer's handle would otherwise stay on screen here (#908).
    // Resolved through the single DM-peer resolver, which returns null for
    // group rows — so legitimate DM chips and every orbit chip stay. Keyed on
    // the existing `excludeAuthorIds` identity (#897 idiom), which only
    // changes on a REAL block or unblock, plus `contactConvKey` so a late
    // contacts hydration cannot leave a blocked peer's handle on a chip.
    const blocked = excludeAuthorIds.length > 0 ? new Set(excludeAuthorIds) : null;
    // Read imperatively: `contactConvKey` is what makes this effect REACT to
    // contacts, and getState() is the freshest value at effect time.
    const contactsNow = blocked ? useAppStore.getState().contacts : undefined;
    const opts: Array<{ id: string; name: string }> = [];
    for (const cId of convIds) {
      const conv = conversations[cId];
      const name = conv?.name ?? null;
      if (!name) continue;
      if (blocked) {
        const peerId = resolveDmPeerId(cId, conv, contactsNow);
        if (peerId !== null && blocked.has(peerId)) continue;
      }
      opts.push({ id: cId, name });
    }
    setOrbitOptions(opts);
    // A chip that just disappeared must not leave the grid scoped to it: with
    // no chip selected, "All" would read as active while the query — and "Save
    // all" — still ran over the hidden conversation. Functional update so this
    // effect does not have to depend on `orbitFilter`.
    setOrbitFilter((prev) => (prev != null && !opts.some((o) => o.id === prev) ? null : prev));
  }, [activeConversationId, conversations, excludeAuthorIds, contactConvKey]);

  // ---------------------------------------------------------------------------
  // Pagination
  // ---------------------------------------------------------------------------

  const handleEndReached = useCallback(() => {
    if (loading || loadingMoreRef.current || !hasMoreRef.current || mediaRows.length === 0) {
      return;
    }
    loadingMoreRef.current = true;
    setLoadingMore(true);
    loadPage(mediaRows.length, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ref-based guard replaces loadingMore state dep
  }, [loading, mediaRows.length, loadPage]);

  // ---------------------------------------------------------------------------
  // Sort cycle
  // ---------------------------------------------------------------------------

  const handleCycleSort = useCallback(() => {
    setSortIndex((prev) => (prev + 1) % SORT_CYCLE.length);
  }, []);

  // ---------------------------------------------------------------------------
  // Cell press — download on tap if needed, then open lightbox
  // ---------------------------------------------------------------------------

  const handleCellPress = useCallback(
    (row: MediaRowWithConversation) => {
      const storeItem = useAppStore.getState().media[row.id];
      const dlState = storeItem?.downloadState ?? row.download_state;
      const lp = storeItem?.localPath ?? row.local_path;

      if (dlState === 'downloaded' && lp) {
        // Already downloaded — open lightbox
        const idx = mediaRows.findIndex((r) => r.id === row.id);
        if (idx >= 0) {
          setLightboxIndex(idx);
          setLightboxVisible(true);
        }
        return;
      }

      if (dlState === 'downloading' || dlState === 'unavailable') {
        // Already in progress or unavailable — do nothing
        return;
      }

      // Not downloaded — trigger download, then open lightbox
      downloadAndDecryptMedia(row.id)
        .then(() => {
          const newIdx = mediaRows.findIndex((r) => r.id === row.id);
          if (newIdx >= 0) {
            setLightboxIndex(newIdx);
            setLightboxVisible(true);
          }
        })
        .catch(() => {
          // Download failed — state already set to 'failed' by the service
        });
    },
    [mediaRows],
  );

  // ---------------------------------------------------------------------------
  // Lightbox media items (converted from rows)
  // ---------------------------------------------------------------------------

  const storeMedia = useAppStore((s) => s.media);
  const lightboxItems: MediaItem[] = useMemo(() => {
    return mediaRows.map((row) => storeMedia[row.id] ?? mediaRowToItem(row));
  }, [mediaRows, storeMedia]);

  const handleCloseLightbox = useCallback(() => {
    setLightboxVisible(false);
  }, []);

  /**
   * Exportable ids for the loaded page (#878).
   *
   * This screen is the ONE lightbox host that has to supply `canExport`: it
   * lists media from the whole library, including ORPHANS — leaving an orbit
   * deletes its threads and replies but leaves `orbital_media` rows behind, so
   * their resolved `conversation_id` is NULL and the grid still shows them
   * under "All Orbits" (deliberate, Alex 2026-10-09: the grid is unchanged).
   *
   * Projected from the page rows already in hand through the SHARED predicate
   * in `media/exportAccess` — the store, not SQL, is the membership authority
   * (DMs are threads and live in the same map; the SQLite `conversations`
   * table is a group-key store that keeps rows for orbits you have left). So
   * the lightbox gets a synchronous Set lookup and never queries the DB.
   *
   * `conversations` stays in the dependency list even though the predicate
   * reads the store itself: it is what makes this memo recompute when
   * membership changes.
   */
  const exportableIds = useMemo(() => {
    const ids = new Set<string>();
    for (const row of mediaRows) {
      if (isExportableConversation(row.conversation_id)) {
        ids.add(row.id);
      }
    }
    return ids;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- conversations is the deliberate invalidation signal; the predicate reads the store, so the rule sees it as unused
  }, [mediaRows, conversations]);

  const canExportMedia = useCallback(
    (mediaId: string) => exportableIds.has(mediaId),
    [exportableIds],
  );

  // ---------------------------------------------------------------------------
  // Render helpers
  // ---------------------------------------------------------------------------

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<MediaRowWithConversation>) => {
      return <FileLibraryCell row={item} cellSize={cellSize} onPress={handleCellPress} />;
    },
    [cellSize, handleCellPress],
  );

  const keyExtractor = useCallback(
    (item: MediaRowWithConversation) => item.id,
    [],
  );

  const handleBack = useCallback(() => {
    navigation.goBack();
  }, [navigation]);

  /** Disabled while a run is in flight, and while one is being set up. */
  const saveAllDisabled = bulkRunActive || preparingSaveAll;

  // ---------------------------------------------------------------------------
  // Styles
  // ---------------------------------------------------------------------------

  const containerStyle: ViewStyle = {
    flex: 1,
    backgroundColor: theme.colors.background,
  };

  const filterSectionStyle: ViewStyle = {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: GRID_GAP,
    paddingVertical: theme.spacing.xs,
  };

  const filterLabelStyle: TextStyle = {
    fontFamily: theme.typography.fontFamily.body,
    fontSize: theme.typography.fontSize.sm,
    color: theme.colors.textSecondary,
    marginRight: theme.spacing.sm,
  };

  const filterChipsStyle: ViewStyle = {
    alignItems: 'center',
  };

  const chipBaseStyle: ViewStyle = {
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.xs,
    borderRadius: theme.borderRadius.full,
    marginRight: theme.spacing.sm,
  };

  const chipTextBase: TextStyle = {
    fontFamily: theme.typography.fontFamily.body,
    fontSize: theme.typography.fontSize.sm,
  };

  const sortValueStyle: TextStyle = {
    fontFamily: theme.typography.fontFamily.bodyBold,
    fontSize: theme.typography.fontSize.sm,
    color: theme.colors.blue,
    marginLeft: theme.spacing.xs,
  };

  const emptyContainerStyle: ViewStyle = {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: theme.spacing['2xl'],
  };

  const emptyTextStyle: TextStyle = {
    fontFamily: theme.typography.fontFamily.body,
    fontSize: theme.typography.fontSize.base,
    color: theme.colors.textSecondary,
  };

  // MOBILE-PATTERNS "Right Action Button": the same style as the Back button —
  // blue text at fontSize.base in the body face, inside a 44pt touch target
  // (the Header's own back button uses exactly this minHeight).
  const saveAllTextStyle: TextStyle = {
    fontFamily: theme.typography.fontFamily.body,
    fontSize: theme.typography.fontSize.base,
    color: saveAllDisabled ? theme.colors.textTertiary : theme.colors.blue,
  };

  const saveAllTouchStyle: ViewStyle = {
    minHeight: 44,
    justifyContent: 'center',
  };

  const columnWrapperStyle: ViewStyle = {
    gap: GRID_GAP,
    paddingHorizontal: GRID_GAP,
  };

  const contentContainerStyle: ViewStyle = {
    gap: GRID_GAP,
    paddingBottom: theme.spacing.lg,
  };

  // ---------------------------------------------------------------------------
  // Filter chip helper
  // ---------------------------------------------------------------------------

  function renderChip(
    label: string,
    active: boolean,
    onPress: () => void,
    testID: string,
    activeColor?: string,
  ): React.JSX.Element {
    const tint = activeColor ?? theme.colors.blue;
    return (
      <Pressable
        key={testID}
        onPress={onPress}
        testID={testID}
        style={{
          ...chipBaseStyle,
          backgroundColor: active ? tint : theme.colors.borderSubtle,
        }}
      >
        <Text
          style={{
            ...chipTextBase,
            color: active ? '#FFFFFF' : theme.colors.textPrimary,
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  // ---------------------------------------------------------------------------
  // Empty state message
  // ---------------------------------------------------------------------------

  const emptyMessage = useMemo(() => {
    if (contentFilter === 'image') return 'No images found';
    if (contentFilter === 'video') return 'No videos found';
    if (contentFilter === 'document') return 'No documents found';
    return 'No files yet';
  }, [contentFilter]);

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <SafeAreaView style={containerStyle} edges={['top']} testID="file-library-screen">
      <Header
        title="File Library"
        onBack={handleBack}
        right={
          <Pressable
            onPress={handleSaveAll}
            disabled={saveAllDisabled}
            style={saveAllTouchStyle}
            testID="save-all-button"
            accessibilityRole="button"
            accessibilityLabel="Save all files to this device"
            accessibilityState={{ disabled: saveAllDisabled, busy: preparingSaveAll }}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <Text
              style={saveAllTextStyle}
              numberOfLines={1}
              // Header's right slot is a fixed 88x44 box, so the label cannot
              // be allowed to grow without bound at large Dynamic Type.
              maxFontSizeMultiplier={1.4}
            >
              {'Save all'}
            </Text>
          </Pressable>
        }
      />

      {/* Storage quota bar */}
      {quota && (
        <QuotaBar
          usedBytes={quota.storage.used}
          limitBytes={quota.storage.limit}
          percentage={quota.storage.percentage}
        />
      )}

      {/* Save-all progress, or the summary of the run that just finished.
          Subscribes to the run state itself, so progress ticks re-render this
          row and not the grid. */}
      <BulkExportStatus />

      {/* Filter by type */}
      <View style={filterSectionStyle}>
        <Text style={filterLabelStyle}>Filter by:</Text>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={filterChipsStyle}
          testID="content-filter-row"
        >
          {renderChip('All', contentFilter === 'all', () => setContentFilter('all'), 'filter-all')}
          {renderChip('Images', contentFilter === 'image', () => setContentFilter('image'), 'filter-images')}
          {renderChip('Videos', contentFilter === 'video', () => setContentFilter('video'), 'filter-videos')}
          {renderChip('Documents', contentFilter === 'document', () => setContentFilter('document'), 'filter-documents')}
        </ScrollView>
      </View>

      {/* Orbit filter chips */}
      {orbitOptions.length > 0 && (
        <View style={filterSectionStyle}>
          <Text style={filterLabelStyle}>Orbit:</Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={filterChipsStyle}
            testID="orbit-filter-row"
          >
            {renderChip(
              'All Orbits',
              orbitFilter === null,
              () => setOrbitFilter(null),
              'orbit-all',
            )}
            {orbitOptions.map((opt) =>
              renderChip(
                opt.name,
                orbitFilter === opt.id,
                () => setOrbitFilter(opt.id),
                `orbit-${opt.id}`,
              ),
            )}
          </ScrollView>
        </View>
      )}

      {/* Sort by */}
      <View style={filterSectionStyle}>
        <Text style={filterLabelStyle}>Sort by:</Text>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={filterChipsStyle}
          testID="sort-row"
        >
          {SORT_CYCLE.map((s, i) =>
            renderChip(s.label, sortIndex === i, () => setSortIndex(i), `sort-${s.label.toLowerCase()}`, theme.colors.purple),
          )}
        </ScrollView>
      </View>

      {/* LEGACY — hidden sort toggle kept for test compatibility */}
      <View style={{ display: 'none' }} testID="sort-row-legacy">
        <Pressable onPress={handleCycleSort} testID="sort-toggle">
          <Text style={sortValueStyle}>{SORT_CYCLE[sortIndex].label}</Text>
        </Pressable>
      </View>

      {/* Grid or loading state */}
      {loading ? (
        <View style={emptyContainerStyle} testID="loading-spinner">
          <OrbitalSpinner size={32} />
        </View>
      ) : (
        <FlatList<MediaRowWithConversation>
          data={mediaRows}
          renderItem={renderItem}
          keyExtractor={keyExtractor}
          numColumns={NUM_COLUMNS}
          windowSize={5}
          maxToRenderPerBatch={9}
          onEndReached={handleEndReached}
          onEndReachedThreshold={0.5}
          columnWrapperStyle={columnWrapperStyle}
          contentContainerStyle={contentContainerStyle}
          ListEmptyComponent={
            <View style={emptyContainerStyle} testID="empty-state">
              <Text style={emptyTextStyle}>{emptyMessage}</Text>
            </View>
          }
          ListFooterComponent={
            loadingMore ? (
              <View style={{ padding: theme.spacing.base, alignItems: 'center' }}>
                <ActivityIndicator />
              </View>
            ) : null
          }
          testID="file-library-grid"
        />
      )}

      {/* Lightbox */}
      <MediaLightbox
        visible={lightboxVisible}
        mediaItems={lightboxItems}
        initialIndex={lightboxIndex}
        onClose={handleCloseLightbox}
        canExport={canExportMedia}
      />
    </SafeAreaView>
  );
}

export default FileLibraryScreen;
