/**
 * Thread detail screen — shows the original post, nested reply tree, and reply composer.
 *
 * Data flow:
 * - On mount: retainMountedThread(threadId), setActiveThread(threadId),
 *   loadThread(), loadReplies()
 * - On unmount: releaseMountedThread(threadId), and setActiveThread(null) only
 *   while the scalar still names THIS screen's thread (#923 P7)
 * - Reads from store via useThreads() hook
 * - Pull-to-refresh: re-fetches from API
 * - onEndReached: loads next page of replies (pagination)
 *
 * Reply depth coloring follows getReplyDepthColors():
 *   Level 0 = original post (ThreadHeader, white card)
 *   Level 1 = top-level reply (blue 8%, blue border)
 *   Level 2 = nested (purple 8%, purple border)
 *   Level 3 = deeper (blue 12%, blue border)
 *   Level 4+ = deepest (purple 12%, purple border)
 *
 * Indentation: threadIndent.perLevel (24) * Math.min(depth, 4)
 *
 * Deep-link scroll: when `targetReplyId` is passed via route params (from a
 * push notification tap), the list auto-scrolls to and briefly highlights
 * the target reply once content loads.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Animated,
  FlatList,
  Keyboard,
  Platform,
  RefreshControl,
  Text,
  TouchableOpacity,
  View,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTheme } from '../theme';
import { useAuth, useThreads, useGroupKeyGeneration } from '../stores';
import { useAppStore } from '../stores/useAppStore';
import {
  loadThread,
  loadReplies,
  postReply,
  hydrateRepliesFromLocal,
  reconcileThreadReplies,
  dismissMissingThreadLocally,
} from '../services/threadService';
import {
  retainMountedThread,
  releaseMountedThread,
} from '../services/mountedThreadDetails';
import { buildReplyTree, visibleRows, type ParentState } from '../utils/replyTree';
import { isUploadCancellation } from '../services/mediaUploadService';
import {
  classifyCreateFailure,
  dispositionForCreateFailure,
} from '../services/media/uploadCacheDisposition';
import { captureUploadFailure, type PostPipelineStage } from '../services/uploadTelemetry';
import { QuotaExceededError, ValidationError } from '../services/api/errors';
import { updateMediaParent } from '../database/repositories/mediaRepository';
import { useMediaPicker } from '../hooks/useMediaPicker';
import { useMediaUploadProgress } from '../hooks/useMediaUploadProgress';
import { useDiscardUploadGuard } from '../hooks/useDiscardUploadGuard';
import { Header } from '../components/Header';
import {
  GroupKeyFailureNotice,
  GroupKeyPendingBanner,
  GroupKeyPendingNotice,
} from '../components/GroupKeyNotice';
import { groupKeyFailureCopy } from '../utils/groupKeyErrorCopy';
import { useGroupKeyLoadState } from '../hooks/useGroupKeyLoadState';
import { OrbitalKeyboardAvoidingView } from '../components/OrbitalKeyboardAvoidingView';
import { AsciiSection } from '../components/AsciiSeparator';
import { ThreadHeader } from './threadDetail/ThreadHeader';
import { ReplyItem } from './threadDetail/ReplyItem';
import { useReplyFocus, makeExpandAncestors } from './threadDetail/useReplyFocus';
import { ReplyComposer, type ReplyTarget } from './threadDetail/ReplyComposer';
import { EmojiPicker } from '../components/EmojiPicker';
import type { Reply, Thread } from '../types/store';
import type { ThreadsStackParamList } from '../navigation/types';
import { useBlockedSet } from '../hooks/useBlockedSet';
import {
  useBlockedDmPeer,
  useBlockedPeerTransition,
  getBlockedDmPeer,
} from '../hooks/useBlockedDmPeer';
import { useIsMuted } from '../hooks/useIsMuted';
import { useMuteActions } from '../hooks/useMuteActions';
import { Emoji } from '../components/Emoji';
import { OrbitalSpinner } from '../components/OrbitalSpinner';
import { PullToRefreshOverlay } from '../components/PullToRefreshOverlay';
import { usePullToRefresh } from '../hooks/usePullToRefresh';
import { useWebSocketSubscription } from '../hooks/useWebSocketSubscription';
import { threadHeadline } from '../utils/threadHeadline';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ThreadDetailScreenProps = NativeStackScreenProps<
  ThreadsStackParamList,
  'ThreadDetail'
>;

/** A row in the reply FlatList — a reply with its computed tree context */
type ReplyRow = {
  reply: Reply;
  /** Display depth from the tree, never the stored `depth` hint (#821) */
  depth: number;
  /** Normalized parent id — present even when the parent is not loaded */
  parentId: string | null;
  parentState: ParentState;
  /** Parent author, carried only when the parent is loaded and visible */
  parentAuthorId: string | null;
  parentAuthorUsername: string | null;
  /** Rendered descendants (blocked authors excluded) — drives the toggle */
  visibleDescendants: number;
  collapsed: boolean;
};

/**
 * Follow-up page cap for the zero-new-rows case. A page that adds no rows
 * leaves content length unchanged, so onEndReached will not fire again and
 * pagination would stall; the loop keeps going, but never unbounded.
 */
const MAX_FOLLOW_UP_PAGES = 5;


// ---------------------------------------------------------------------------
// Empty replies state
// ---------------------------------------------------------------------------

function EmptyReplies(): React.JSX.Element {
  const theme = useTheme();
  const textStyle: TextStyle = {
    fontFamily: theme.typography.fontFamily.body,
    fontSize: theme.typography.fontSize.sm,
    color: theme.colors.textTertiary,
    textAlign: 'center',
    marginTop: theme.spacing.lg,
    marginBottom: theme.spacing.md,
  };
  return (
    <View>
      <AsciiSection />
      <Text style={textStyle}>Be the first to reply</Text>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Main screen
// ---------------------------------------------------------------------------

export function ThreadDetailScreen({
  route,
  navigation,
}: ThreadDetailScreenProps): React.JSX.Element {
  const theme = useTheme();
  const { threadId, threadTitle, targetReplyId } = route.params;

  // Store selectors
  const {
    threads,
    replies: allReplies,
    replyIdsByThread,
    setActiveThread,
    markThreadViewed,
  } = useThreads();
  const { userId, username } = useAuth();

  // The current thread from the store
  const thread: Thread | undefined = threads[threadId];

  // Subscribe to real-time updates for this thread's conversation
  useWebSocketSubscription(thread?.conversationId ?? null);

  /**
   * Is this thread's conversation an ORBIT this device knows about? (#927)
   *
   * It gates the derived top-bar headline below. A DM's "thread" is a message,
   * and deriving a title from a message's body would put the message itself in
   * the header above it; an unknown conversation says nothing either way, and
   * guessing from a body is not an improvement on "Thread". A bare boolean, so
   * the selector cannot re-render this screen on unrelated conversation edits.
   */
  const isOrbitThread = useAppStore(
    (s) => thread !== undefined && s.conversations[thread.conversationId]?.type === 'group',
  );

  // Per-thread mute (#449) — header bell. Muting only stops PUSH; the thread
  // keeps receiving replies over WebSocket/sync.
  const isMuted = useIsMuted(threadId);
  const { toggleMuteFor } = useMuteActions();
  const handleToggleMute = useCallback(() => {
    toggleMuteFor(threadId, 'thread');
  }, [toggleMuteFor, threadId]);

  const blockedSet = useBlockedSet();

  // This thread's replies, in store (insertion) order. That order is NOT the
  // display order — replyTree.ts derives that below (#821).
  const threadReplies = useMemo((): Reply[] => {
    const ids = replyIdsByThread[threadId] ?? [];
    return ids.map((id) => allReplies[id]).filter((r): r is Reply => r != null);
  }, [allReplies, replyIdsByThread, threadId]);

  /**
   * Collapsed subtrees, per screen session — deliberately NOT persisted and
   * NOT in the store. Held as an immutable Set: the rows memo keys on its
   * identity, so every update goes through the functional setter and returns a
   * NEW Set (or, when nothing changed, the SAME one — see `expandAncestors`,
   * which relies on that bail-out to avoid a resolve/render loop).
   */
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );

  /**
   * The full tree, independent of blocking and collapse. Kept separate from
   * the rows so `byId` survives for ancestor walks on rows that are currently
   * collapsed away (and so toggling collapse does not rebuild the tree).
   */
  const tree = useMemo(() => {
    try {
      return buildReplyTree(threadReplies);
    } catch {
      return null;
    }
  }, [threadReplies]);

  const treeRef = useRef(tree);
  treeRef.current = tree;

  const replyRows = useMemo((): ReplyRow[] => {
    try {
      if (!tree) throw new Error('no tree');
      const { nodes } = tree;
      return visibleRows(nodes, {
        hiddenAuthorIds: blockedSet,
        collapsedIds,
      }).map((row) => {
        // Only a 'jumpable' parent may be named: 'hidden' means the author is
        // blocked, and naming them would put a blocked username back on screen.
        const parent =
          row.parentState === 'jumpable' && row.parentId
            ? allReplies[row.parentId]
            : undefined;
        return {
          reply: row.reply,
          depth: row.depth,
          parentId: row.parentId,
          parentState: row.parentState,
          parentAuthorId: parent?.authorId ?? null,
          parentAuthorUsername: parent?.authorUsername ?? null,
          visibleDescendants: row.visibleDescendants,
          collapsed: row.collapsed,
        };
      });
    } catch {
      // The tree functions are total, so this should be unreachable — but the
      // app has no ErrorBoundary, and a wrong ORDER is survivable where a blank
      // thread screen is not. Degrade to flat store order, naming no parent.
      const visible =
        blockedSet.size > 0
          ? threadReplies.filter((r) => !blockedSet.has(r.authorId))
          : threadReplies;
      return visible.map((r) => ({
        reply: r,
        depth: 0,
        parentId: r.parentReplyId ?? null,
        parentState: (r.parentReplyId ? 'orphan' : 'none') as ParentState,
        parentAuthorId: null,
        parentAuthorUsername: null,
        // A degraded flat list has no subtrees, so nothing is collapsible.
        visibleDescendants: 0,
        collapsed: false,
      }));
    }
  }, [tree, threadReplies, allReplies, blockedSet, collapsedIds]);

  // Render-synced mirrors for the async pagination loop: it runs across
  // awaits, where the values captured in its closure are already stale.
  const renderedCountRef = useRef(0);
  renderedCountRef.current = replyRows.length;
  const collapsedRef = useRef<ReadonlySet<string>>(collapsedIds);
  collapsedRef.current = collapsedIds;
  const blockedRef = useRef<ReadonlySet<string>>(blockedSet);
  blockedRef.current = blockedSet;

  // Local state
  const [loading, setLoading] = useState(true);
  /**
   * Group-key state for this thread's conversation (#912). `keyPending` is the
   * transient "a peer is re-wrapping" banner; `keyFailureMessage` is every
   * other outcome. Both replace `error`: "Could not load thread" is true but
   * useless when the real answer is "this device cannot open the key yet".
   *
   * Keyed on the thread id, which is the reset this screen lacked: a
   * params-in-place navigate to another thread keeps it mounted, so thread A's
   * verdict used to sit over thread B.
   */
  const { keyPending, keyFailureMessage, clearKeyState, applyKeyLoadError } =
    useGroupKeyLoadState(threadId);
  const [refreshing, setRefreshing] = useState(false);
  const { scrollY, scrollProps } = usePullToRefresh();
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [replyTarget, setReplyTarget] = useState<ReplyTarget | null>(null);
  const [sending, setSending] = useState(false);
  const { selectedMedia, pickMedia, removeMedia, clearMedia, isPicking } = useMediaPicker();
  const {
    progress: uploadProgress,
    cancel: cancelUpload,
    uploadBatch,
    releaseUploadCache,
    hasUnsentUpload,
  } = useMediaUploadProgress();
  const uploading = uploadProgress != null;

  // #722: leaving mid-upload aborts it, and leaving after a failed send strands
  // media that only this screen session can still attach. Both get a confirm.
  const handleDiscardUpload = useCallback(() => {
    cancelUpload();
    // The user said the reply is not happening, so any ids the cache still
    // holds are rolled back rather than left as FileLibrary ghosts (#724b).
    releaseUploadCache('discard');
  }, [cancelUpload, releaseUploadCache]);

  useDiscardUploadGuard({
    uploading: uploadProgress != null && !uploadProgress.cancelling,
    // Only while media is still selected (clearing the strip after a failed
    // send leaves nothing the prompt could be about), and never while a send is
    // in flight. `hasUnsentUpload` turns true the moment the batch lands, i.e.
    // BEFORE the unabortable create call; and on success releaseUploadCache()'s
    // setState is not yet committed when a navigation dispatches, while
    // usePreventRemove reads the last COMMITTED render. `sending` is still true on
    // that frame, so gating on it keeps the guard off the composer's own
    // success navigation (PR #839 review). The finally flips it false after a
    // failure, so the post-failure state still arms.
    unsent: hasUnsentUpload && selectedMedia.length > 0 && !sending,
    noun: 'reply',
    onDiscard: handleDiscardUpload,
  });

  // Live view of the selection for the hook's post-batch id filter — the batch
  // holds the array captured at call time, so an item removed mid-upload must
  // not end up attached to the reply.
  const selectedMediaRef = useRef(selectedMedia);
  useEffect(() => {
    selectedMediaRef.current = selectedMedia;
  }, [selectedMedia]);

  // Composer text — lifted here so EmojiPicker can insert into it
  const [composerText, setComposerText] = useState('');

  // Emoji picker state
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  /** Whether we are waiting for keyboard to hide before showing the picker */
  const pendingPickerShow = useRef(false);

  // ---------------------------------------------------------------------------
  // Blocked DM peer (#908)
  // ---------------------------------------------------------------------------

  // A DM thread whose peer the viewer blocked: the composer's input row is
  // replaced by the notice and every send path refuses. Null for orbit threads
  // and for an unblocked DM. No route hint — ThreadDetail is mounted on BOTH
  // stacks and its params carry no recipient id.
  const blockedPeer = useBlockedDmPeer(thread?.conversationId ?? null);
  const isBlocked = blockedPeer != null;

  // Render-synced mirror, for the [] -deps callbacks (handleReplyPress must
  // NEVER gain `thread` in its deps — that would change `renderRow`'s identity
  // and re-render every cell). Mirrors the blockedRef/collapsedRef idiom above.
  const blockedPeerRef = useRef(false);
  blockedPeerRef.current = isBlocked;
  // Read by the BlockedRecipientError alert, which runs in a [] -deps callback.
  const blockedLabelRef = useRef<string | null>(null);
  blockedLabelRef.current = blockedPeer?.label ?? null;
  // Render-synced too: the transition effect runs after a commit, where the
  // values captured in its closure would be a render behind.
  const sendingRef = useRef(false);
  sendingRef.current = sending;
  const uploadingRef = useRef(false);
  uploadingRef.current = uploading;

  // The false -> true transition, via the shared latch.
  useBlockedPeerTransition(blockedPeer, () => {
    // No stale reply chip, no surprise keyboard pop, and no emoji picker
    // springing open on unblock. `keyboardShouldPersistTaps="handled"` means
    // the input can still be focused when the block lands, and the input row
    // unmounts under the keyboard — Android does not guarantee it drops.
    Keyboard.dismiss();
    setReplyTarget(null);
    setShowEmojiPicker(false);
    pendingPickerShow.current = false;
    // A send already in flight with an upload: cancelling takes the existing
    // silent `isUploadCancellation` path, and the notice explains the rest.
    if (sendingRef.current && uploadingRef.current) cancelUpload();
  });

  // Pagination state (local — not stored in Zustand). Offsets count RAW server
  // rows, never decrypted ones: a row that fails to decrypt still occupies a
  // slot in the server's window, so counting decrypted rows drifts and skips.
  const offsetRef = useRef(0);
  const hasMoreRef = useRef(true);
  const loadingMoreRef = useRef(false);
  /** Raw server ids seen in the CURRENT pass — the reconcile keep-set. */
  const serverIdsSeenRef = useRef<Set<string>>(new Set());
  /**
   * Reply ids that existed when the current pass STARTED — the only ids the
   * reconcile may delete. A WebSocket reply or the user's own confirmed send
   * that lands mid-pass is newer than the server snapshot the pass compares
   * against, so it is not evidence of a removal and must survive.
   */
  const candidatesRef = useRef<Set<string>>(new Set());
  /** Rows covered contiguously from offset 0 in the current pass. */
  const coveredRef = useRef(0);
  /**
   * False once a page is fetched at an offset beyond what this pass has
   * covered (the refresh high-water jump). Such a pass has a HOLE in it, so
   * its id set is not a complete picture and must never drive a reconcile —
   * that would delete the rows sitting in the hole.
   */
  const passContiguousRef = useRef(true);

  // ---------------------------------------------------------------------------
  // Deep-link scroll + highlight
  // ---------------------------------------------------------------------------

  const listRef = useRef<FlatList<ReplyRow>>(null);
  const mountedRef = useRef(true);

  /**
   * Header height, fed to the focus fallback. VirtualizedList's
   * `averageItemLength * index` estimate measures CELLS only, so without this
   * the fallback offset lands a whole original post short. Only committed when
   * it actually moves — ThreadHeader relayouts as its media and link preview
   * paint, and each commit re-renders the list.
   */
  const [headerHeight, setHeaderHeight] = useState(0);
  const handleHeaderLayout = useCallback((event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.height;
    setHeaderHeight((prev) => (Math.abs(prev - next) > 1 ? next : prev));
  }, []);

  const handleToggleCollapse = useCallback((id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  /**
   * Expand every collapsed ancestor of a focus target. Returns the SAME set
   * when nothing was collapsed, so React bails out and the focus hook's
   * resolve effect does not re-run on its own output.
   */
  const expandAncestors = useMemo(
    () => makeExpandAncestors(() => treeRef.current?.byId ?? null, setCollapsedIds),
    [],
  );

  const {
    requestFocus,
    cancelFocus,
    highlightedId,
    onContentSizeChange,
    onScrollToIndexFailed,
  } = useReplyFocus({
      listRef,
      rows: replyRows,
      expandAncestors,
      headerHeight,
    });

  /**
   * Deep link from a push-notification tap. Keyed on the param, not on a
   * one-shot boolean, so a second notification for a DIFFERENT reply while the
   * screen is mounted still focuses — and does NOT call
   * `navigation.setParams`, which would re-enter this effect.
   */
  const deepLinkRequestedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!targetReplyId) return;
    if (deepLinkRequestedRef.current === targetReplyId) return;
    deepLinkRequestedRef.current = targetReplyId;
    requestFocus(targetReplyId, { source: 'deeplink' });
  }, [targetReplyId, requestFocus]);

  const handleParentPress = useCallback(
    (parentId: string) => {
      requestFocus(parentId, { source: 'jump' });
    },
    [requestFocus],
  );

  /**
   * A params-in-place navigate to another thread keeps this screen — and all
   * of this state — mounted (the same hazard paginationThreadRef guards). A
   * collapsed id, a consumed deep link or an in-flight focus all belong to the
   * thread that is going away.
   */
  const focusThreadRef = useRef(threadId);
  useEffect(() => {
    if (focusThreadRef.current === threadId) return;
    focusThreadRef.current = threadId;
    setCollapsedIds((prev) => (prev.size === 0 ? prev : new Set<string>()));
    deepLinkRequestedRef.current = null;
    cancelFocus();
  }, [threadId, cancelFocus]);

  // ---------------------------------------------------------------------------
  // Keyboard coordination
  // ---------------------------------------------------------------------------

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';

    const showSub = Keyboard.addListener(showEvent, (e) => {
      setKeyboardHeight(e.endCoordinates.height);
      // Don't hide picker here — the search TextInput inside the picker
      // also triggers keyboardWillShow. The composer's onFocus callback
      // (handleInputFocus) is the correct path to dismiss the picker.
      pendingPickerShow.current = false;
    });

    const hideSub = Keyboard.addListener(hideEvent, () => {
      // If we dismissed the keyboard to show the picker, now show it
      if (pendingPickerShow.current) {
        pendingPickerShow.current = false;
        setShowEmojiPicker(true);
      }
    });

    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  const handleToggleEmojiPicker = useCallback(() => {
    if (showEmojiPicker) {
      // Hide picker
      setShowEmojiPicker(false);
    } else {
      // Show picker — dismiss keyboard first if it's up
      if (keyboardHeight > 0) {
        pendingPickerShow.current = true;
        Keyboard.dismiss();
      } else {
        setShowEmojiPicker(true);
      }
    }
  }, [showEmojiPicker, keyboardHeight]);

  const handleInputFocus = useCallback(() => {
    // When user taps into TextInput, hide picker (keyboard will show via showEvent)
    setShowEmojiPicker(false);
    pendingPickerShow.current = false;
  }, []);

  const handleEmojiSelect = useCallback((native: string) => {
    setComposerText((prev) => prev + native);
  }, []);

  // ---------------------------------------------------------------------------
  // Data loading
  // ---------------------------------------------------------------------------

  /** Thread the pagination refs belong to — a params-in-place navigate to
   *  another thread keeps this screen (and its refs) mounted. */
  const paginationThreadRef = useRef(threadId);

  /**
   * The ids this pass may reconcile away, read from the store at the moment of
   * the call.
   *
   * LOAD-BEARING that callers take this BEFORE awaiting the page they are about
   * to fold in. Guard 3 of `reconcileReplies` is "only ids present at pass
   * START are candidates": a WebSocket reply or a confirmed send that lands
   * during the fetch+decrypt window postdates the server's snapshot, so a
   * snapshot taken AFTER the fetch would offer it up for deletion from the
   * store, SQLite and FTS (the #842 blocker).
   *
   * Read from the store rather than from the render-time selector value: this
   * runs inside an async load, where the captured value may already be a frame
   * old.
   */
  const snapshotPassCandidates = useCallback(
    (): Set<string> => new Set(useAppStore.getState().replyIdsByThread?.[threadId] ?? []),
    [threadId],
  );

  /**
   * Start a fresh pagination pass: the keep-set only spans one pass.
   *
   * @param candidates - A candidate set captured earlier, for callers that must
   *   open the pass only once their page has resolved (the refresh). Omitted,
   *   the snapshot is taken here, which is correct only when nothing has been
   *   awaited since.
   */
  const beginPaginationPass = useCallback(
    (candidates?: ReadonlySet<string>) => {
      if (paginationThreadRef.current !== threadId) {
        // Different thread: the high-water offset would otherwise skip straight
        // past the new thread's first pages.
        paginationThreadRef.current = threadId;
        offsetRef.current = 0;
        hasMoreRef.current = true;
      }
      serverIdsSeenRef.current = new Set();
      candidatesRef.current = candidates ? new Set(candidates) : snapshotPassCandidates();
      coveredRef.current = 0;
      passContiguousRef.current = true;
    },
    [threadId, snapshotPassCandidates],
  );

  /**
   * Fold one page into the pagination state.
   *
   * - The offset advances by RAW rows, as a high-water mark, so a refresh does
   *   not re-download the pages already loaded.
   * - `rawCount === 0` ends the pass: the server has nothing at this offset.
   * - When the pass ends AND it was contiguous, its accumulated raw ids are a
   *   complete picture of the thread, so anything else in the store was removed
   *   server-side and is reconciled away (store + SQLite + FTS).
   */
  const applyRepliesPage = useCallback(
    (
      offsetUsed: number,
      result: { rawCount: number; serverIds: string[]; hasMore: boolean },
    ) => {
      for (const id of result.serverIds) serverIdsSeenRef.current.add(id);

      if (offsetUsed <= coveredRef.current) {
        coveredRef.current = Math.max(coveredRef.current, offsetUsed + result.rawCount);
      } else {
        passContiguousRef.current = false;
      }

      offsetRef.current = Math.max(offsetRef.current, offsetUsed + result.rawCount);
      hasMoreRef.current = result.hasMore && result.rawCount > 0;

      // paginationThreadRef guards the in-place thread switch: a page that
      // resolves after the screen re-pointed at another thread must not
      // reconcile the new thread against the old thread's ids.
      if (
        !hasMoreRef.current &&
        passContiguousRef.current &&
        paginationThreadRef.current === threadId
      ) {
        try {
          reconcileThreadReplies(
            threadId,
            serverIdsSeenRef.current,
            candidatesRef.current,
          );
        } catch (e) {
          if (__DEV__) console.warn('[ThreadDetail] reconcile failed:', e instanceof Error ? e.message : e);
        }
      }
    },
    [threadId],
  );

  /**
   * The thread this render belongs to, read at SETTLE time. A params-in-place
   * navigate to another thread keeps this screen (and all of its state)
   * mounted — the same hazard `focusThreadRef` and `paginationThreadRef` guard
   * — so a load or refresh that rejects for thread A must not write its key
   * verdict onto thread B, where it would stick (#940).
   */
  const currentThreadRef = useRef(threadId);
  currentThreadRef.current = threadId;

  // Latest-ref for the dismissal below, which must keep an EMPTY dep array.
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;

  /**
   * The thread id this screen is dismissing, or null (#923 PR B2).
   *
   * The ID and not a boolean, compared against `threadId` at READ time: a
   * dismissal that could not pop (below) leaves this screen mounted, and the
   * member can then navigate it params-in-place to another thread. A boolean
   * would keep the new thread's body blank and its `markThreadViewed` skipped
   * for as long as the instance lived.
   */
  const dismissingRef = useRef<string | null>(null);

  /**
   * A render for the ref above, whose VALUE nothing reads (#923 PR B2 fold).
   *
   * The two directions are not symmetric. SETTING the latch needs no render of
   * its own: the store write inside `dismissMissingThreadLocally` and the
   * `setLoading(false)` in the caller's `finally` both produce one, and the ref
   * is already set by the time either lands — which is exactly why the body
   * reads the ref and not a state mirror, since a mirror would be a frame
   * behind that store write and the list would flash. CLEARING it produces
   * nothing: a reload's `setError(null)` fires before the load resolves, and on
   * the way out `setLoading(false)` / `setRefreshing(false)` are both no-op
   * writes of a value the screen already holds. So the clear schedules its own.
   */
  const [, bumpDismissalRender] = useState(0);

  /**
   * The dismissal is over: this thread loaded (#923 PR B2 fold).
   *
   * A refused pop — a cold-start deep link, where this screen IS the stack —
   * leaves the latch set on a screen that stays mounted, deliberately. What
   * must not survive is the latch itself: the thread coming back (a key-heal
   * reload, or a pull after a WebSocket re-upsert) is proof it exists, and left
   * latched the body stayed blank for the life of the instance and the unmount
   * kept skipping `markThreadViewed`.
   *
   * Takes the load's own target, not `threadId`: a load that resolves after a
   * params-in-place switch must not clear the NEW thread's latch.
   */
  const clearDismissal = useCallback((target: string) => {
    if (dismissingRef.current !== target) return;
    dismissingRef.current = null;
    bumpDismissalRender((n) => n + 1);
  }, []);

  /** Is the thread being rendered right now the one on its way out? */
  const isDismissing = dismissingRef.current === threadId;

  /**
   * A thread the server no longer has (#923).
   *
   * Paging is what makes this routine: once a walk exists, this device keeps
   * listing rows the server has dropped until the next open, so the tap that
   * opens one is where the stale row gets reconciled. The row leaves the list
   * and the screen pops — a 404 has nothing to show and nothing to retry.
   *
   * WHAT gets dismissed, and how, is `dismissMissingThreadLocally`'s decision
   * alone (#923 PR B2): it tests `instanceof ThreadRowMissingError` itself, so
   * exactly one place in the app decides what a destructive 404 is, and it
   * picks its treatment by orbit gate — in EVERY prune mode an orbit 404
   * records a bookkeeping row and hides the row in memory, and nothing here
   * can start the delete clock. This screen never touches the store for a 404
   * and never hard-deletes anything.
   *
   * SYNCHRONOUS, load-bearing: there is no `await` between the service's store
   * write and the pop, so the list behind this screen cannot paint the row
   * again on the way out, and no navigation can interleave between the two.
   *
   * Returns true only when the screen actually POPPED, so each caller's key
   * routing is skipped rather than reordered: a 404 is not a key verdict.
   *
   * With nothing to pop back to — a cold-start deep link or a notification
   * open, where this screen IS the stack — claiming the error was handled
   * suppressed the caller's `setError` and left a blank body with no copy and
   * no way out (#923 review). The dismissal still stands in that case; only
   * the verdict is handed back, so the existing "Could not load thread" path
   * renders.
   */
  const dismissMissingThread = useCallback(
    (target: string, e: unknown): boolean => {
      if (!dismissMissingThreadLocally(target, e)) return false;
      // Set even when the pop below cannot happen: the row may be gone from
      // the store, and the body must not flash "Be the first to reply" at a
      // thread that no longer exists. A refused pop therefore leaves it SET on
      // a screen that stays mounted — safe only because both callers end on
      // `setError` and the error branch outranks the dismissing body, and
      // because the next successful load of this thread clears it again.
      dismissingRef.current = target;
      const nav = navigationRef.current;
      if (!nav.canGoBack()) return false;
      nav.goBack();
      return true;
    },
    // EMPTY, load-bearing. This helper is in `fetchData`'s dependency chain,
    // and the mount effect re-runs on `fetchData`'s identity — so taking
    // `navigation` as a dependency would re-fetch the thread on any render
    // that handed back a new one.
    [],
  );

  const fetchData = useCallback(async () => {
    const target = threadId;
    try {
      setError(null);
      const loadedThread = await loadThread(threadId);
      // Reached only once the group key opened, so whatever key state this
      // screen was in is over. Cleared HERE and not at the top of the load, so
      // a reload attempt does not flash the empty state (#912).
      //
      // Gated on the thread as well as the mount, exactly like the catch below:
      // thread A's load resolving late must not clear the verdict thread B has
      // already recorded for itself.
      if (mountedRef.current && currentThreadRef.current === target) {
        clearKeyState();
        clearDismissal(target);
      }
      try {
        beginPaginationPass();
        const result = await loadReplies(
          threadId,
          loadedThread.conversationId,
        );
        applyRepliesPage(0, result);
      } catch (e) {
        if (__DEV__) console.warn('[ThreadDetail] replies failed:', e instanceof Error ? e.message : e);
        hasMoreRef.current = false;
      }
    } catch (e) {
      if (__DEV__) console.warn('[ThreadDetail]', e instanceof Error ? e.message : e);
      // Deliberately AFTER the warn: diagnostics stay unguarded, state writes
      // do not. An unmounted screen and a re-pointed one (params-in-place
      // thread switch) both drop the verdict (#940).
      if (!mountedRef.current || currentThreadRef.current !== target) return;
      // #923: the thread is GONE server-side. Checked before the key routing
      // because a 404 is not a key problem, and before `setError` because
      // "Could not load thread" invited a retry of something that will never
      // load again. Paging makes this reachable: once a walk exists, a row the
      // server removed stays listed until it is tapped, and this is where it
      // removes itself.
      if (dismissMissingThread(target, e)) return;
      // #912: a group-key failure is not "could not load thread". Pending gets
      // the transient banner and suppresses both the error text and the
      // "Be the first to reply" footer; every other outcome gets the copy for
      // its outcome in place of that text.
      if (!applyKeyLoadError(e)) setError('Could not load thread');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [
    threadId,
    beginPaginationPass,
    applyRepliesPage,
    clearKeyState,
    applyKeyLoadError,
    dismissMissingThread,
    clearDismissal,
  ]);

  // Mount/unmount lifecycle
  useEffect(() => {
    mountedRef.current = true;
    // #923 P7: the prune's PRIMARY open-thread guard. Retained and released
    // inside THIS effect, not a mount-only one, so a params-in-place switch
    // (A -> B on the same instance) moves the count instead of holding A
    // forever — React runs this cleanup before the next run, so the release of
    // A and the retain of B happen in the same commit, with no await between
    // them that a prune pass could observe.
    retainMountedThread(threadId);
    setActiveThread(threadId);
    markThreadViewed(threadId);
    // Instant hydration from local SQLCipher cache before async API fetch
    hydrateRepliesFromLocal(threadId);
    fetchData();
    return () => {
      mountedRef.current = false;
      releaseMountedThread(threadId);
      // Mark viewed again on cleanup — captures replies streamed while reading.
      // NOT for a thread this screen just dismissed (#923 PR B2): the entity
      // is gone, and `markThreadViewed` would write a fresh
      // `threadLastViewedAt` entry for a thread that no longer exists —
      // persisted state keyed on a row nothing will ever read again.
      if (dismissingRef.current !== threadId) markThreadViewed(threadId);
      // Only if it is still OURS (#923 P7). Thread details stack: opening B
      // from A leaves A mounted underneath, and A's cleanup clearing the
      // scalar would drop P7's backup guard for the thread B is showing.
      if (useAppStore.getState().activeThreadId === threadId) setActiveThread(null);
    };
  }, [threadId, setActiveThread, markThreadViewed, fetchData]);

  /**
   * Heal reload (#912 / D11). `handleWrappedKeyDelivered` bumps this group's
   * generation once a delivered key has actually been fetched, and the open
   * screen re-fetches itself — no re-entry, which is what B2 asked for.
   *
   * Keyed on this thread's conversation when it is known. Before that it reads
   * the TOTAL across groups (see `useGroupKeyGeneration`): a push deep link
   * into a thread whose key was dead never got a thread row, so there is no
   * conversationId to key on, and that is exactly the screen that must reload.
   *
   * A ref, not a dependency, carries the previous value: `fetchData`'s identity
   * changes with `threadId`, and the mount effect below already fetches, so
   * only a genuine CHANGE of the counter may trigger a second one.
   *
   * The ref carries the SCOPE with the value, because the two bases are not
   * comparable. On a deep link the first load resolves, the thread row lands,
   * and the basis flips from the cross-group total to this group's own count —
   * a drop from (say) 3 to 0 that is a change of units, not a delivery. Taken
   * as a bump it fetched the thread a second time. A scope change therefore
   * re-seeds the ref and fetches nothing; only a value change under the SAME
   * scope is a real delivery.
   */
  const keyGenerationScope = thread?.conversationId ?? null;
  const keyGeneration = useGroupKeyGeneration(keyGenerationScope);
  const keyGenerationRef = useRef<{ scope: string | null; value: number }>({
    scope: keyGenerationScope,
    value: keyGeneration,
  });
  useEffect(() => {
    const previous = keyGenerationRef.current;
    keyGenerationRef.current = { scope: keyGenerationScope, value: keyGeneration };
    if (previous.scope !== keyGenerationScope) return;
    if (previous.value === keyGeneration) return;
    fetchData();
  }, [keyGenerationScope, keyGeneration, fetchData]);

  // Track which conversation the user is viewing (for foreground push suppression)
  const conversationId = thread?.conversationId;
  useEffect(() => {
    if (conversationId) {
      useAppStore.getState().setViewingConversation(conversationId);
    }
    return () => {
      useAppStore.getState().setViewingConversation(null);
    };
  }, [conversationId]);

  /**
   * Pull-to-refresh. #940: this used to swallow EVERY error, so a group-key
   * banner survived the pull meant to re-classify it — most visibly after
   * #938's 24h bound turned a pending wrap into `stale_pending`, where the
   * screen kept promising a re-send that was never coming.
   */
  const handleRefresh = useCallback(async () => {
    const target = threadId;
    const isStale = (): boolean => !mountedRef.current || currentThreadRef.current !== target;
    setRefreshing(true);
    try {
      const loadedThread = await loadThread(threadId);
      // The thread opened, so the key did: clear as soon as that is known,
      // independently of how the replies page goes. The dismissing latch goes
      // with it, for the reason `clearDismissal` gives.
      if (!isStale()) {
        clearKeyState();
        clearDismissal(target);
      }
      try {
        // The candidate snapshot is taken BEFORE the fetch (a mid-flight
        // WebSocket reply must never become a deletion candidate), but the
        // pass is only OPENED once the page has resolved: opening first and
        // then rejecting left an empty, non-contiguous pass behind, and a
        // later `onEndReached` pass could no longer reconcile.
        const candidates = snapshotPassCandidates();
        const result = await loadReplies(threadId, loadedThread.conversationId);
        // A pass belongs to the thread on screen. After a params-in-place
        // switch this closure's `threadId` is the OLD one, and opening a pass
        // with it would re-point `paginationThreadRef` and reset the new
        // thread's offset mid-flight.
        if (isStale()) return;
        beginPaginationPass(candidates);
        applyRepliesPage(0, result);
      } catch (e) {
        // Silent, exactly as `fetchData`'s inner catch: a replies failure is
        // not a "this thread cannot be opened" verdict, so it must not reach
        // the key banner. `hasMoreRef` is left alone — unlike the first load,
        // a refresh has rows on screen and pagination still has somewhere to
        // go.
        if (__DEV__)
          console.warn(
            '[ThreadDetail] refresh replies failed:',
            e instanceof Error ? e.message : e,
          );
      }
    } catch (e) {
      if (__DEV__)
        console.warn('[ThreadDetail] refresh failed:', e instanceof Error ? e.message : e);
      // Only a `loadThread` rejection is a verdict about the key, and only
      // while this screen is still mounted and still on this thread.
      if (isStale()) return;
      // A pull on a thread the server no longer has takes the same exit as
      // the first load (#923).
      if (dismissMissingThread(target, e)) return;
      // Identical to `fetchData`'s tail, and that is the point (#923 PR B2
      // fold). A bare `applyKeyLoadError` answers false for a
      // `ThreadRowMissingError` and sets NOTHING, so a refused pop — a
      // cold-start deep link, where this screen is the whole stack — left
      // `error` null and the body fell through to the neutral dismissing one:
      // blank, no copy, no RefreshControl, and back does nothing. A refused
      // pop must always land on visible copy.
      if (!applyKeyLoadError(e)) setError('Could not load thread');
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }, [
    threadId,
    beginPaginationPass,
    snapshotPassCandidates,
    applyRepliesPage,
    clearKeyState,
    applyKeyLoadError,
    dismissMissingThread,
    clearDismissal,
  ]);

  // Pagination — load more replies
  const handleEndReached = useCallback(async () => {
    if (loadingMoreRef.current || !hasMoreRef.current || !conversationId) {
      return;
    }
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      for (let page = 0; page < MAX_FOLLOW_UP_PAGES; page++) {
        const offsetUsed = offsetRef.current;
        const result = await loadReplies(
          threadId,
          conversationId,
          offsetUsed > 0 ? offsetUsed : undefined,
        );
        const renderedBefore = renderedCountRef.current;
        applyRepliesPage(offsetUsed, result);
        if (!hasMoreRef.current) break;
        // Stop as soon as the list actually GREW: new rendered rows extend the
        // content, so onEndReached fires again on its own. Two things break
        // that equivalence — new ids can land inside a collapsed subtree, or
        // belong to a blocked author. Either way the content length is
        // unchanged and onEndReached will never re-fire, so while a filter is
        // active we require real rendered growth before trusting newIdCount
        // and otherwise keep paging to the cap (#843 review).
        const filtersActive = collapsedRef.current.size > 0 || blockedRef.current.size > 0;
        const renderedGrew = renderedCountRef.current > renderedBefore;
        if (result.newIdCount > 0 && (renderedGrew || !filtersActive)) break;
        if (!mountedRef.current) break;
      }
    } catch {
      hasMoreRef.current = false;
    } finally {
      loadingMoreRef.current = false;
      if (mountedRef.current) setLoadingMore(false);
    }
  }, [threadId, conversationId, applyRepliesPage]);

  // ---------------------------------------------------------------------------
  // Reply handling
  // ---------------------------------------------------------------------------

  const handleReplyPress = useCallback(
    (replyId: string, authorUsername: string, depth: number) => {
      // Blocked peer: the reply arrows do nothing rather than silently setting
      // a target for a composer that cannot send (#908). Read from the
      // render-synced ref so this callback keeps its EMPTY dep array.
      if (blockedPeerRef.current) return;
      // LOAD-BEARING: a FRESH object every press. ReplyComposer keys its
      // focus effect on replyTarget identity, so memoizing or reusing the
      // object here would silently stop the composer re-focusing when the
      // same row's arrow is pressed again after the keyboard was dismissed.
      setReplyTarget({ replyId, authorUsername, depth });
    },
    [],
  );

  const handleClearReplyTarget = useCallback(() => {
    setReplyTarget(null);
  }, []);

  const handleSend = useCallback(
    async (body: string) => {
      if (!thread || !userId || !username) return;
      // UX guard (#908): the input row is replaced while blocked, so this is
      // only reachable from a queued press. postReply refuses regardless —
      // this just avoids a pointless upload. Read imperatively from the store,
      // through the same derivation the render path uses.
      if (getBlockedDmPeer(thread.conversationId)) return;
      // #745: DM vs orbit discriminator for post-failure telemetry. Tri-state:
      // undefined (tag omitted) when the conversation is not in the store, so
      // dm:'false' always means "known orbit", never "unknown".
      const conversation = useAppStore.getState().conversations[thread.conversationId];
      const dm = conversation ? conversation.type === 'direct' : undefined;
      setSending(true);
      setShowEmojiPicker(false);
      // Which half of the send failed — reported as the Sentry `stage` tag so a
      // release event separates a media-pipeline failure from a postReply
      // failure without symbolicated frames (#738).
      let stage: PostPipelineStage = 'media-upload';
      try {
        let mediaIds: string[] | undefined;
        if (selectedMedia.length > 0) {
          // scopeKey = threadId: a params-in-place navigate to another thread
          // keeps this screen mounted, and those ids belong to the old thread.
          mediaIds = await uploadBatch(
            selectedMedia,
            thread.conversationId,
            () => selectedMediaRef.current,
            threadId,
          );
        } else {
          // Nothing attached: any held ids are from an abandoned send, so they
          // are rolled back, not just forgotten (#724b).
          releaseUploadCache('discard');
        }
        const parentReplyId = replyTarget?.replyId ?? null;
        const depth = replyTarget ? replyTarget.depth + 1 : 0;
        stage = 'reply-create';
        const reply = await postReply(
          threadId,
          thread.conversationId,
          body,
          parentReplyId,
          depth,
          { authorId: userId, authorUsername: username },
          mediaIds ? { mediaIds } : undefined,
        );

        // The ids are attached now, so the reuse cache must not survive into
        // the next send (mount-guarded inside the hook).
        releaseUploadCache('attached');

        // Reset composer immediately on successful post
        if (mountedRef.current) {
          setComposerText('');
          clearMedia();
          setReplyTarget(null);
        }

        // Best-effort: update local media rows with confirmed reply/thread IDs
        if (mediaIds && mediaIds.length > 0) {
          for (const mid of mediaIds) {
            try {
              updateMediaParent(mid, threadId, reply.id);
            } catch (e) {
              captureUploadFailure(e, {
                stage: 'local-commit',
                surface: 'thread-reply',
                level: 'warning',
                dm,
              });
            }
          }
        }

        // Land on the reply just sent (#821). Issued AFTER the media reparent
        // loop on purpose: those rows are what make the gallery render, and
        // the landing window re-resolves on each content-size change, so the
        // row stays in view once the gallery paints. The keyboard stays up.
        if (mountedRef.current) {
          requestFocus(reply.id, { source: 'landing' });
        }
      } catch (e) {
        // #912: resolved BEFORE the chain so the group-key branch below can sit
        // above `captureUploadFailure` with no duplicated condition. Pure and
        // cheap; non-null only for a group-key failure.
        const keyCopy = groupKeyFailureCopy(e);
        // A self-cancel raises no Alert. The composer text, the selected media
        // and the reply target are all left untouched (the reset block above
        // runs on the success path only), so the user can just send again.
        if (isUploadCancellation(e)) {
          if (__DEV__) console.warn('[Reply] upload cancelled by user');
        } else if (e instanceof Error && e.name === 'BlockedRecipientError') {
          // A refusal the client made on purpose (#908) — a sibling of the
          // cancellation branch and deliberately ABOVE the capture: nothing
          // went wrong, so there is no telemetry, no failure classification,
          // and the blocked peer's id never reaches Sentry. The draft, media
          // and reply target survive. Matched on `name`, never `instanceof`:
          // threadService is factory-mocked in several suites.
          if (mountedRef.current) {
            Alert.alert(
              'Not Sent',
              `Not sent — you blocked ${blockedLabelRef.current ?? 'this person'}.`,
            );
          }
        } else if (keyCopy) {
          // A group-key failure (#912), deliberately ABOVE the capture and a
          // sibling of the blocked-recipient branch: the budgeted reporter in
          // `services/groupKeyTelemetry` already captured it once per (group,
          // outcome) with content-free codes, so capturing again here would
          // double-report it AND attach this screen's upload tags to a failure
          // that has nothing to do with the upload. No cache classification
          // either: the reply never reached the server.
          if (mountedRef.current) {
            Alert.alert(keyCopy.title, keyCopy.message);
          }
        } else {
          captureUploadFailure(e, { stage, surface: 'thread-reply', dm });
          // One classification drives both the cache and the alert, so the two
          // can never disagree about whether the reply may exist. Stage-gated:
          // a media-stage failure never reached postReply, and the backend maps
          // every unique-key violation to 409, so only a create-stage error
          // carries this meaning.
          const verdict = stage === 'reply-create' ? classifyCreateFailure(e) : 'no';
          // Cache state, not screen state -- deliberately outside the mounted
          // block below. 'committed'/'maybe-committed' flag the cached ids so a
          // later Discard does not roll back media that is in fact on a reply;
          // a 'no' verdict keeps the cache too, it simply stays
          // rollback-eligible (#724b).
          const disposition = dispositionForCreateFailure(verdict);
          if (disposition) {
            releaseUploadCache(disposition);
          }
          // Telemetry above fires unconditionally; the alerts must not —
          // postReply is not abortable, so a rejection can land after the user
          // navigated away, and an unguarded Alert pops over whatever screen
          // they're on now (panel finding, PR #744).
          if (mountedRef.current) {
            if (e instanceof ValidationError && e.reason === 'MEDIA_IMPORT_RESERVED') {
              // A media row reserved by a Meta import was attached (Backend
              // `routes/threads.js`). An Alert, not `setError`: this screen's
              // `error`/`setError` is the thread-LOAD channel, rendered only
              // under `error && !thread`, so it would show nothing on the
              // reply path. `e.message` IS the curated copy -- the copy map in
              // `api/errors.ts` is its single home.
              Alert.alert("Couldn't Attach", e.message);
            } else if (e instanceof QuotaExceededError) {
              Alert.alert('Upload Failed', e.message);
            } else if (verdict !== 'no') {
              // The send may have landed: a 409 is near-proof of it, and a
              // network or 5xx failure leaves it genuinely unknown. Never
              // invite a blind retry here -- the cache is deliberately kept so
              // a repeat press draws another 409 instead of posting a
              // duplicate.
              Alert.alert(
                'Reply May Have Been Sent',
                'Your reply may already have been sent. Pull to refresh before sending again.',
              );
            } else {
              // Every remaining failure (a local-pipeline error, a 4xx the
              // server rejected outright) used to just stop the spinner,
              // leaving the user unsure whether the reply went out (#612). The
              // draft, media and reply target all survive (the reset block runs
              // on the success path only), so this is signal, not recovery.
              Alert.alert('Reply Failed', 'Failed to send your reply. Please try again.');
            }
          }
          if (__DEV__) console.warn('[Reply] failed:', e instanceof Error ? e.message : e);
        }
      } finally {
        if (mountedRef.current) setSending(false);
      }
    },
    [thread, threadId, userId, username, replyTarget, selectedMedia, clearMedia, uploadBatch, releaseUploadCache, requestFocus],
  );

  // ---------------------------------------------------------------------------
  // Render helpers
  // ---------------------------------------------------------------------------

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<ReplyRow>) => {
      return (
        <ReplyItem
          replyId={item.reply.id}
          body={item.reply.body}
          authorUsername={item.reply.authorUsername}
          authorId={item.reply.authorId}
          groupId={thread?.conversationId ?? null}
          currentUserId={userId}
          depth={item.depth}
          createdAt={item.reply.createdAt}
          syncStatus={item.reply.syncStatus}
          parentState={item.parentState}
          parentId={item.parentId}
          parentAuthorId={item.parentAuthorId}
          parentAuthorUsername={item.parentAuthorUsername}
          onReplyPress={handleReplyPress}
          onParentPress={handleParentPress}
          visibleDescendants={item.visibleDescendants}
          collapsed={item.collapsed}
          onToggleCollapse={handleToggleCollapse}
          isHighlighted={highlightedId === item.reply.id}
        />
      );
    },
    [
      handleReplyPress,
      handleParentPress,
      handleToggleCollapse,
      highlightedId,
      userId,
      thread?.conversationId,
    ],
  );

  const keyExtractor = useCallback((item: ReplyRow) => item.reply.id, []);

  /**
   * `extraData` must be a PRIMITIVE: VirtualizedList compares it by identity,
   * so a Set or an array would re-render every cell on every commit. Collapse
   * state is folded in because it changes a row's rendered footer without
   * changing the row object for rows that stayed visible.
   */
  const collapsedKey = useMemo(
    () => Array.from(collapsedIds).sort().join(','),
    [collapsedIds],
  );
  const listExtraData = useMemo(
    () => `${highlightedId ?? ''}|${collapsedKey}`,
    [highlightedId, collapsedKey],
  );

  const listHeader = useMemo(() => {
    if (!thread) return null;
    return (
      // onLayout wrapper: the header's height is the offset correction the
      // scroll fallback needs, and only this wrapper can measure it.
      <View onLayout={handleHeaderLayout}>
        <ThreadHeader
          threadId={threadId}
          title={thread.title}
          body={thread.body}
          authorUsername={thread.authorUsername}
          authorId={thread.authorId}
          groupId={thread.conversationId}
          currentUserId={userId}
          createdAt={thread.createdAt}
          isImport={thread.isImport}
          importSource={thread.importSource}
        />
      </View>
    );
  }, [thread, threadId, userId, handleHeaderLayout]);

  const listFooter = useMemo(() => {
    if (loadingMore) {
      return (
        <View style={{ paddingVertical: theme.spacing.base }}>
          <OrbitalSpinner size={20} />
        </View>
      );
    }
    // #912: a terminal key failure with a STALE thread row still in the store
    // renders the list, not the body notice below — so the footer is the only
    // place the explanation can go, and without it the copy was dropped
    // entirely. In place of "Be the first to reply", which is the same lie as
    // the inbox's empty state when the replies simply could not be decrypted.
    if (keyFailureMessage !== null) {
      return (
        <GroupKeyFailureNotice
          message={keyFailureMessage}
          inline
          testID="group-key-failure-footer"
        />
      );
    }
    // Pending needs no footer: the banner above the list is already saying it,
    // and this state resolves itself.
    if (keyPending) {
      return null;
    }
    // #923 PR B2: not while this thread is being dismissed. The body below
    // normally replaces the whole list in that state, but a quarantine write
    // that never reached disk hides nothing — the entity survives, the list
    // renders, and "Be the first to reply" would flash over a thread the
    // server has already dropped.
    if (replyRows.length === 0 && !loading && !refreshing && !isDismissing) {
      return <EmptyReplies />;
    }
    return null;
  }, [
    loadingMore,
    replyRows.length,
    loading,
    refreshing,
    keyPending,
    keyFailureMessage,
    isDismissing,
    theme,
  ]);

  // ---------------------------------------------------------------------------
  // Styles
  // ---------------------------------------------------------------------------

  const containerStyle: ViewStyle = {
    flex: 1,
    backgroundColor: theme.colors.background,
  };

  const centerStyle: ViewStyle = {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  };

  const errorTextStyle: TextStyle = {
    fontFamily: theme.typography.fontFamily.body,
    fontSize: theme.typography.fontSize.base,
    color: theme.colors.error,
    textAlign: 'center',
    padding: theme.spacing.lg,
  };

  /**
   * The top bar, in order of preference (#927): the stored title; a headline
   * derived from the thread itself, but only for an orbit thread; the title
   * the navigation param carried in; and finally "Thread".
   *
   * The derived headline is NOT written back into the nav param — that param
   * stays the stored title, so no decrypted body text enters navigation
   * state. It is also the only place the derivation happens on this screen:
   * the body below still renders no title line for an empty title, because
   * the headline would be the first line of the body printed over itself.
   */
  const headerTitle =
    thread?.title ||
    (isOrbitThread && thread ? threadHeadline(thread) : null) ||
    threadTitle ||
    'Thread';

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <View style={containerStyle} testID="thread-detail-screen">
      <SafeAreaView edges={['top']} style={{ backgroundColor: theme.colors.background }}>
        <Header
          title={headerTitle}
          onBack={() => navigation.goBack()}
          right={
            <TouchableOpacity
              onPress={handleToggleMute}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel={isMuted ? 'Unmute this thread' : 'Mute this thread'}
              accessibilityState={{ selected: isMuted }}
              testID="thread-mute-bell"
            >
              <Emoji unified={isMuted ? '1F515' : '1F514'} size={20} />
            </TouchableOpacity>
          }
        />
      </SafeAreaView>

      {/* Below the header, matching the inbox surfaces (#912). */}
      {keyPending && <GroupKeyPendingBanner />}

      <OrbitalKeyboardAvoidingView keyboardVerticalOffset={0}>
        {loading && !thread ? (
          <View style={centerStyle}>
            <OrbitalSpinner size={32} />
          </View>
        ) : keyFailureMessage !== null && !thread ? (
          // Ahead of `error`: a key failure sets this instead of `error`, and
          // the explanation is the only thing on screen that is actionable.
          <GroupKeyFailureNotice message={keyFailureMessage} />
        ) : keyPending && !thread ? (
          // With no thread row there is no list, no header and no footer, so
          // without this the body was BLANK under a one-line banner — which
          // reads as a load that silently gave up (#912).
          <GroupKeyPendingNotice />
        ) : error && (!thread || isDismissing) ? (
          // `|| isDismissing` (#923 PR B2): a dismissal that could not pop
          // hands its verdict back and this screen is the whole stack, so its
          // copy is the only way out — and the entity does NOT always leave
          // with the dismissal (a quarantine write that never reached disk
          // hides nothing). Without the clause that case rendered the neutral
          // body below: blank, with no copy and nowhere to go.
          <View style={centerStyle}>
            <Text style={errorTextStyle}>{error}</Text>
          </View>
        ) : isDismissing ? (
          // #923 PR B2: the pop is already on its way out, so the body has one
          // job — say nothing. With the entity gone the list renders headerless
          // and, with no replies, invites the member to be the first to reply to
          // a thread that does not exist. Ordered AFTER `error`: a dismissal
          // that could not pop (a cold-start deep link) hands its verdict back
          // and that screen must show the copy, not a blank.
          <View style={{ flex: 1 }} testID="thread-dismissing-body" />
        ) : (
          <View style={{ flex: 1 }}>
            <PullToRefreshOverlay scrollY={scrollY} refreshing={refreshing} />
            <Animated.FlatList
              ref={listRef as React.RefObject<FlatList<ReplyRow>>}
              style={{ flex: 1 }}
              data={replyRows}
              keyExtractor={keyExtractor}
              renderItem={renderRow}
              ListHeaderComponent={listHeader}
              ListFooterComponent={listFooter}
              contentContainerStyle={{ flexGrow: 1 }}
              refreshControl={
                <RefreshControl
                  refreshing={refreshing}
                  onRefresh={handleRefresh}
                  tintColor="transparent"
                />
              }
              {...scrollProps}
              // AFTER the spread on purpose. usePullToRefresh only supplies
              // onScroll + scrollEventThrottle today, but if it ever grows an
              // onScrollBeginDrag this must still win: once the user is
              // dragging, a landing re-resolve would yank the list away from
              // their thumb.
              onScrollBeginDrag={cancelFocus}
              onEndReached={handleEndReached}
              onEndReachedThreshold={0.3}
              onContentSizeChange={onContentSizeChange}
              // NO maintainVisibleContentPosition here, deliberately. Tree order
              // does insert mid-list, but RN 0.82.1's VirtualizedList adds +1 to
              // minIndexForVisible whenever a ListHeaderComponent exists, so even
              // minIndexForVisible: 0 anchors on the FIRST REPLY, not on offset 0.
              // ThreadHeader grows after its first layout (LinkPreviewCard and
              // MediaGallery load late), and the anchor then scrolls the original
              // post off screen on open — a worse bug than the one this would fix.
              // Revisit only with on-device verification (#821).
              onScrollToIndexFailed={onScrollToIndexFailed}
              extraData={listExtraData}
              initialNumToRender={20}
              maxToRenderPerBatch={10}
              windowSize={5}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="interactive"
            />
          </View>
        )}

        <ReplyComposer
          blockedPeerId={blockedPeer?.peerId}
          blockedLabel={blockedPeer?.label}
          // #912: `handleSend` returns silently with no thread row — a pending
          // or dead group key is the case that lasts. Disabled rather than
          // alerting on press: the banner and the body notice above already
          // say why, and a greyed Send never promises a send it cannot make.
          sendDisabled={!thread}
          replyTarget={replyTarget}
          onClearReplyTarget={handleClearReplyTarget}
          onSend={handleSend}
          sending={sending || uploading}
          text={composerText}
          onChangeText={setComposerText}
          media={selectedMedia}
          onPickMedia={pickMedia}
          // #971: the app-wide pick lock. A second launch while the first is
          // still loading assets is what overwrote the native callback, so the
          // attach button dims rather than taking a press the lock will drop.
          pickMediaDisabled={isPicking}
          onRemoveMedia={removeMedia}
          showEmojiPicker={showEmojiPicker}
          onToggleEmojiPicker={handleToggleEmojiPicker}
          onInputFocus={handleInputFocus}
          uploadProgress={uploadProgress}
          onCancelUpload={cancelUpload}
        />
        <EmojiPicker
          visible={showEmojiPicker && !isBlocked}
          onSelectEmoji={handleEmojiSelect}
          height={keyboardHeight > 0 ? keyboardHeight : 300}
        />
      </OrbitalKeyboardAvoidingView>
    </View>
  );
}

export default ThreadDetailScreen;
