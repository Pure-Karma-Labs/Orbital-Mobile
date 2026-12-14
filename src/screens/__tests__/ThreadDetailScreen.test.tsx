/**
 * Tests for ThreadDetailScreen — thread detail view with nested replies and composer.
 */

// ---------------------------------------------------------------------------
// @react-navigation/native — useDiscardUploadGuard calls useNavigation() and
// usePreventRemove(). Without this mock, every render throws "Couldn't find a
// navigation object." The hook navigation uses the prop mockNavigation so that
// dispatch() calls from the guard are observable on the same mock.
// ---------------------------------------------------------------------------
const mockUsePreventRemove = jest.fn();
// #908: `useBlockedPeerTransition` calls `useIsFocused()`, which the real
// module can only answer from inside a navigation container. Driven from this
// flag so a test can prove the announcement — and ONLY the announcement — is
// gated on focus.
let mockIsFocused = true;
jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  usePreventRemove: (preventRemove: boolean, cb: unknown) =>
    mockUsePreventRemove(preventRemove, cb),
  useNavigation: () => mockNavigation,
  useIsFocused: () => mockIsFocused,
}));

jest.mock('@sentry/react-native', () => ({
  captureException: jest.fn(),
  addBreadcrumb: jest.fn(),
  setUser: jest.fn(),
  wrap: (c: unknown) => c,
}));

jest.mock('react-native-gesture-handler', () => {
  const { View } = require('react-native');
  return {
    Gesture: { Tap: () => ({ onEnd: () => ({ runOnJS: () => ({}) }) }) },
    GestureDetector: ({ children }: { children: React.ReactNode }) => children,
    GestureHandlerRootView: View,
  };
});

let mockBlockedSet = new Set<string>();

// Backs useAppStore.getState().replyIdsByThread — the screen snapshots this at
// the start of every pagination pass to build the reconcile candidate set.
let mockStoreReplyIds: Record<string, string[]> = {};
jest.mock('../../hooks/useBlockedSet', () => ({
  useBlockedSet: () => mockBlockedSet,
}));

// Mutable so a test can render the muted bell (#449).
let mockMutedTargets: Record<string, string> = {};

/**
 * `activeThreadId` as the STORE holds it, read imperatively by the unmount
 * cleanup (#923 P7): the scalar is cleared only while it still names this
 * screen's thread, so a stacked detail cannot drop P7's backup guard for the
 * thread underneath it. Defaults to the fixture thread, which is what the
 * screen itself writes on mount.
 */
let mockStoreActiveThreadId: string | null = 'thread-1';

// Mutable so a test can make the thread's conversation a DM or an orbit (#745).
// Left empty by default: handleSend then reads undefined out of the map and the
// `dm` tag is omitted entirely.
// #908 widened the row shape: the blocked-DM-peer derivation reads
// `peerUserId` and (for the label) `name` off it.
let mockConversations: Record<
  string,
  { type: 'group' | 'direct'; peerUserId?: string; name?: string | null }
> = {};

// #908: the blocked set and contacts the real useBlockedDmPeer derives from.
let mockBlockedUserIds: string[] = [];
let mockContacts: Record<string, unknown> = {};

// #908: BlockedPeerNotice -> confirmUnblock -> blockedContentRefresh reaches
// the store singleton (MMKV), which does not load under jest.
jest.mock('../../services/blockedContentRefresh', () => ({
  unblockUserAndRefresh: jest.fn(),
}));

jest.mock('../../services/notificationSettingsSync', () => ({
  toggleMute: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../stores/useAppStore', () => ({
  useAppStore: Object.assign(
    jest.fn((selector: (s: Record<string, unknown>) => unknown) =>
      selector({
        userId: 'user-1',
        displayName: null,
        contacts: mockContacts,
        blockedUserIds: mockBlockedUserIds,
        blockedUserProfiles: {},
        blockUser: jest.fn(),
        mutedTargets: mockMutedTargets,
        conversations: mockConversations,
      }),
    ),
    {
      getState: jest.fn(() => ({
        userId: 'user-1',
        displayName: null,
        contacts: mockContacts,
        blockedUserIds: mockBlockedUserIds,
        blockedUserProfiles: {},
        blockUser: jest.fn(),
        viewingConversationId: null,
        setViewingConversation: jest.fn(),
        mutedTargets: mockMutedTargets,
        conversations: mockConversations,
        // #923 P7: read by the unmount cleanup, never by render.
        activeThreadId: mockStoreActiveThreadId,
        // Read live: a test can mutate this mid-pass to simulate a WebSocket
        // reply landing between the pass start and its terminal page.
        replyIdsByThread: mockStoreReplyIds,
      })),
    },
  ),
}));

jest.mock('../../database/repositories/mediaRepository', () => ({
  updateMediaParent: jest.fn(),
}));

jest.mock('../../components/MediaGallery', () => ({
  MediaGallery: () => null,
}));

jest.mock('../../components/MediaLightbox', () => ({
  MediaLightbox: () => null,
}));

jest.mock('../../components/EmojiPicker', () => ({
  EmojiPicker: () => null,
}));

jest.mock('../../components/MediaThumbnailStrip', () => {
  const React = require('react');
  const { View } = require('react-native');
  return {
    MediaThumbnailStrip: () => React.createElement(View, { testID: 'mock-media-strip' }),
  };
});

jest.mock('../../components/Emoji', () => {
  const React = require('react');
  const { View } = require('react-native');
  return {
    Emoji: (props: { unified: string }) =>
      React.createElement(View, { testID: `mock-emoji-${props.unified}` }),
  };
});

import React from 'react';
import { AccessibilityInfo, Alert, Keyboard } from 'react-native';
import * as Sentry from '@sentry/react-native';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { ThemeProvider } from '../../theme';
import { ThreadDetailScreen } from '../ThreadDetailScreen';
import {
  ConflictError,
  NetworkError,
  NotFoundError,
  QuotaExceededError,
  ServerError,
  ThreadRowMissingError,
  ValidationError,
} from '../../services/api/errors';
import {
  clearMountedThreads,
  isThreadMounted,
  peekMountedThreadCount,
} from '../../services/mountedThreadDetails';
import { toggleMute } from '../../services/notificationSettingsSync';
import { UPLOAD_CANCELLED_MESSAGE } from '../../services/media/uploadCancellation';
import { makeThread } from '../../testUtils/makeThread';
import type { BatchUploadProgressEvent } from '../../services/mediaUploadService';
import type { Thread } from '../../types/store';

const mockToggleMute = toggleMute as jest.Mock;

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

const mockLoadThread = jest.fn();
const mockLoadReplies = jest.fn();
const mockPostReply = jest.fn();
const mockReconcileThreadReplies = jest.fn();
/**
 * The ONE place that decides what a destructive 404 is (#923 PR B2).
 *
 * Mocked at the screen level on purpose: the mode-and-gate split (quarantine
 * in `on`, store-only in `dry-run`/`off`, store-only for a DM in every mode)
 * is threadService's own contract and is pinned in its suite. What the SCREEN
 * owns is the routing — it hands the error over without pre-filtering it, pops
 * on `true`, falls through on `false`, and does nothing destructive of its own
 * in any mode. The default implementation below mirrors the real one's class
 * test so the routing cases stay honest.
 */
const mockDismissMissingThreadLocally = jest.fn();

jest.mock('../../services/threadService', () => ({
  loadThread: (...args: unknown[]) => mockLoadThread(...args),
  loadReplies: (...args: unknown[]) => mockLoadReplies(...args),
  postReply: (...args: unknown[]) => mockPostReply(...args),
  reconcileThreadReplies: (...args: unknown[]) => mockReconcileThreadReplies(...args),
  hydrateRepliesFromLocal: jest.fn(),
  dismissMissingThreadLocally: (...args: unknown[]) =>
    mockDismissMissingThreadLocally(...args),
}));

const mockUploadMediaBatch = jest.fn();
/**
 * The REAL useMediaUploadProgress runs in this suite, so its #724b rollback
 * seam has to exist in the factory: an omitted export is handed to the hook as
 * `undefined`, and the fire-and-forget `.catch` would swallow the TypeError,
 * making every rollback assertion vacuously pass.
 */
const mockRollbackUploadedMedia = jest.fn();

jest.mock('../../services/mediaUploadService', () => ({
  uploadMediaBatch: (...args: unknown[]) => mockUploadMediaBatch(...args),
  rollbackUploadedMedia: (...args: unknown[]) => mockRollbackUploadedMedia(...args),
  // Real implementation — handleSend's catch uses it to suppress the Alert on a
  // self-cancel. A jest.fn() would silently route cancels into the error branch.
  isUploadCancellation: (e: unknown) =>
    require('orbital-media-transcoder').isCancellation(e) ||
    (e instanceof Error && e.message === require('../../services/media/uploadCancellation').UPLOAD_CANCELLED_MESSAGE),
}));

const mockPickMedia = jest.fn();
const mockRemoveMedia = jest.fn();
const mockClearMedia = jest.fn();
let mockSelectedMedia: unknown[] = [];
/**
 * #971: the app-wide pick lock the real hook exposes. Mutable and read at call
 * time (same shape as `mockSelectedMedia` above) so a test can flip it before
 * rendering and prove the composer's attach button dims with it.
 *
 * The factory keys here MUST match `useMediaPicker`'s real return shape —
 * before #971 this mock named the pick function something the hook never
 * exported, so `onPickMedia` arrived at ReplyComposer as `undefined` and the
 * attach button was never rendered in this suite at all.
 */
let mockIsPicking = false;

jest.mock('../../hooks/useMediaPicker', () => ({
  useMediaPicker: () => ({
    selectedMedia: mockSelectedMedia,
    pickMedia: mockPickMedia,
    isPicking: mockIsPicking,
    removeMedia: mockRemoveMedia,
    clearMedia: mockClearMedia,
  }),
}));

jest.mock('../../hooks/useWebSocketSubscription', () => ({
  useWebSocketSubscription: jest.fn(),
}));

const mockSetActiveThread = jest.fn();

/**
 * #912: the per-group heal counters. The real `useGroupKeyGeneration` reads the
 * store singleton (MMKV), which does not load under jest; a test writes a group
 * in here and re-renders to stand in for `wrapped_key_delivered` landing.
 *
 * KEYED, mirroring the real selector: this screen reads the cross-group TOTAL
 * until it knows its own conversation and that group's count afterwards, and a
 * flat value would hide the difference between the two bases.
 */
let mockKeyGenerations: Record<string, number> = {};

jest.mock('../../stores', () => {
  const getState = () => ({
    userId: 'user-1',
    displayName: 'Alice',
    contacts: {},
    blockedUserIds: [],
    blockUser: jest.fn(),
    mutedTargets: mockMutedTargets,
  });
  return {
  useAppStore: Object.assign(
    (selector: (s: ReturnType<typeof getState>) => unknown) => selector(getState()),
    { getState: jest.fn(getState) },
  ),
  useAuth: () => ({
    isAuthenticated: true,
    userId: 'user-1',
    username: 'alice',
    displayName: 'Alice',
    avatarPath: null,
  }),
  useThreads: jest.fn(() => ({
    threads: {},
    threadIdsByConversation: {},
    replies: {},
    replyIdsByThread: {},
    activeThreadId: null,
    setThreads: jest.fn(),
    upsertThread: jest.fn(),
    removeThread: jest.fn(),
    setActiveThread: mockSetActiveThread,
    markThreadViewed: jest.fn(),
    setReplies: jest.fn(),
    appendReplies: jest.fn(),
    upsertReply: jest.fn(),
    addOptimisticThread: jest.fn(),
    addOptimisticReply: jest.fn(),
    updateThreadSyncStatus: jest.fn(),
    updateReplySyncStatus: jest.fn(),
  })),
  useConversations: () => ({
    conversations: {},
    conversationIds: [],
    activeConversationId: null,
  }),
  useMediaForThread: () => [],
  useMediaForReply: () => [],
  useGroupKeyGeneration: (groupId: string | null) =>
    groupId === null
      ? Object.values(mockKeyGenerations).reduce((sum, n) => sum + n, 0)
      : mockKeyGenerations[groupId] ?? 0,
};});

jest.mock('@react-navigation/native-stack', () => ({
  createNativeStackNavigator: jest.fn(),
}));

// ---------------------------------------------------------------------------
// Minimal navigation prop mock
// ---------------------------------------------------------------------------

const mockNavigation = {
  push: jest.fn(),
  navigate: jest.fn(),
  goBack: jest.fn(),
  setOptions: jest.fn(),
  addListener: jest.fn(() => () => {}),
  removeListener: jest.fn(),
  canGoBack: jest.fn(() => true),
  dispatch: jest.fn(),
  isFocused: jest.fn(() => true),
  reset: jest.fn(),
  replace: jest.fn(),
  popToTop: jest.fn(),
  pop: jest.fn(),
  getParent: jest.fn(),
  getState: jest.fn(() => ({ routes: [], index: 0, key: 'stack', type: 'stack' })),
  getId: jest.fn(),
  setParams: jest.fn(),
};

const mockRoute = {
  key: 'ThreadDetail',
  name: 'ThreadDetail' as const,
  params: { threadId: 'thread-1', threadTitle: 'Test Thread' },
};

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const now = Date.now();

const fakeThread = makeThread({
  id: 'thread-1',
  conversationId: 'group-1',
  authorId: 'user-1',
  authorUsername: 'alice',
  title: 'Test Thread Title',
  body: 'This is the thread body content',
  contentType: 'text',
  pinned: false,
  replyCount: 2,
  lastReplyAt: now,
  createdAt: now - 3600000, // 1 hour ago
  updatedAt: now - 3600000,
  syncStatus: 'synced',
});

const fakeReplies = [
  {
    id: 'reply-1',
    threadId: 'thread-1',
    authorId: 'user-2',
    authorUsername: 'bob',
    body: 'First reply content',
    parentReplyId: null,
    depth: 0,
    createdAt: now - 1800000,
    updatedAt: now - 1800000,
    syncStatus: 'synced' as const,
  },
  {
    id: 'reply-2',
    threadId: 'thread-1',
    authorId: 'user-3',
    authorUsername: 'charlie',
    body: 'Nested reply content',
    parentReplyId: 'reply-1',
    depth: 1,
    createdAt: now - 900000,
    updatedAt: now - 900000,
    syncStatus: 'synced' as const,
  },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Last renderer created by renderScreen(), unmounted in the global afterEach.
//
// Assigned synchronously inside renderScreen's first act() callback rather than
// after the awaits (#731), so a test that exceeds the 5000 ms timeout mid-flush
// still leaves its renderer registered for teardown. Unmounting inside act()
// runs component cleanups synchronously, which is what stops any recursive
// Animated chain in the tree: the RN jest mock's startAnimatingNode fires an
// uncancellable 16 ms timer and stopAnimation is a no-op jest.fn(), so an
// `alive` ref flipped on unmount is the only brake.
//
// This does NOT contain the ~30-failure cascade that follows a timeout in CI
// ("Can't access .root on unmounted test renderer"). That was measured: force
// the first test to time out inside act and every later test still fails
// identically, whether this afterEach unmounts or is disabled entirely. Once a
// test is abandoned inside an async act(), React's act state is corrupted for
// the rest of the file and every subsequent create() yields an already
// unmounted root. The only lever the harness has is to not time out in the
// first place — see the warm-up in beforeAll below.
let currentRenderer: ReactTestRenderer | null = null;

/** The screen element, with optional extra route params (e.g. targetReplyId). */
function screenElement(extraParams: Record<string, unknown> = {}): React.ReactElement {
  const route =
    Object.keys(extraParams).length === 0
      ? mockRoute
      : { ...mockRoute, params: { ...mockRoute.params, ...extraParams } };
  return React.createElement(
    ThemeProvider,
    { colorSchemeOverride: 'light' },
    React.createElement(ThreadDetailScreen, {
      navigation: mockNavigation as unknown as React.ComponentProps<typeof ThreadDetailScreen>['navigation'],
      route: route as unknown as React.ComponentProps<typeof ThreadDetailScreen>['route'],
    }),
  );
}

/** Re-render in place with new route params — a params-in-place navigate. */
async function updateScreen(
  renderer: ReactTestRenderer,
  extraParams: Record<string, unknown>,
): Promise<void> {
  await act(async () => {
    renderer.update(screenElement(extraParams));
  });
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

async function renderScreen(
  extraParams: Record<string, unknown> = {},
): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(screenElement(extraParams));
    // Register for teardown before the first await: see the note above.
    currentRenderer = renderer;
  });
  // Flush pending microtasks (async effects from useEffect: loadThread/loadReplies)
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
  return renderer;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

function applyDefaultMocks(): void {
  jest.clearAllMocks();
  mockSelectedMedia = [];
  mockIsPicking = false;
  mockBlockedSet = new Set<string>();
  mockStoreReplyIds = {};
  mockMutedTargets = {};
  mockConversations = {};
  mockBlockedUserIds = [];
  mockContacts = {};
  mockIsFocused = true;
  mockKeyGenerations = {};
  mockStoreActiveThreadId = 'thread-1';
  // #923 P7: a module-level registry, so a renderer a test discarded without
  // unmounting would otherwise shield its thread for the rest of the file.
  clearMountedThreads();
  // Mirrors the real decision: ONLY the narrow subclass is a missing row.
  mockDismissMissingThreadLocally.mockImplementation(
    (_threadId: string, e: unknown) => e instanceof ThreadRowMissingError,
  );
  // The guard mock has no implementation — clearAllMocks() above already resets
  // its call history. Explicitly clear in case a test overrides its behaviour.
  mockUsePreventRemove.mockReset();
  // Default: loadThread and loadReplies resolve but store stays empty
  // (store is mocked separately)
  mockLoadThread.mockResolvedValue(fakeThread);
  // #821 shape: offsets and the reconcile keep-set are driven by the RAW
  // server rows, so every stub has to carry rawCount/serverIds/newIdCount.
  mockLoadReplies.mockResolvedValue({
    replies: [],
    rawCount: 0,
    serverIds: [],
    newIdCount: 0,
    hasMore: false,
  });
  mockReconcileThreadReplies.mockReturnValue([]);
  mockPostReply.mockResolvedValue({
    id: 'reply-new',
    threadId: 'thread-1',
    authorId: 'user-1',
    authorUsername: 'alice',
    body: 'test',
    parentReplyId: null,
    depth: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    syncStatus: 'synced',
  });
  mockUploadMediaBatch.mockResolvedValue(['media-id-1']);
}

// Pay the cold-render cost once, outside any test (#731). The first render of
// this screen used to cost ~20x a warm one (measured: 147 ms vs 7-15 ms
// locally; 9 ms with this warm-up in place), and under CI contention that
// margin is what pushed the suite's first test past the 5000 ms default —
// the trigger for every occurrence of this flake since 2026-07-22. It carries
// its own generous timeout so the per-test default stays 5000 ms and a genuine
// regression still fails loudly.
beforeAll(async () => {
  applyDefaultMocks();
  const renderer = await renderScreen();
  act(() => {
    renderer.unmount();
  });
  currentRenderer = null;
}, 15000);

beforeEach(() => {
  applyDefaultMocks();
});

afterEach(() => {
  if (currentRenderer) {
    act(() => {
      currentRenderer!.unmount();
    });
    currentRenderer = null;
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — initial render', () => {
  it('has testID "thread-detail-screen"', async () => {
    const renderer = await renderScreen();
    const found = renderer.root.findAll(
      (node) => node.props.testID === 'thread-detail-screen',
    );
    expect(found.length).toBeGreaterThan(0);
  });

  it('renders the header with thread title from route params', async () => {
    const renderer = await renderScreen();
    const allText = renderer.root.findAllByType(
      'Text' as unknown as React.ComponentType,
    );
    const headerTitle = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children === 'Test Thread',
    );
    expect(headerTitle).toBeDefined();
  });

  it('renders the reply composer', async () => {
    const renderer = await renderScreen();
    const composer = renderer.root.findAll(
      (node) => node.props.testID === 'reply-composer',
    );
    expect(composer.length).toBeGreaterThan(0);
  });

  it('renders the reply input', async () => {
    const renderer = await renderScreen();
    const input = renderer.root.findAll(
      (node) => node.props.testID === 'reply-input',
    );
    expect(input.length).toBeGreaterThan(0);
  });

  it('calls setActiveThread on mount', async () => {
    await renderScreen();
    expect(mockSetActiveThread).toHaveBeenCalledWith('thread-1');
  });

  it('calls loadThread and loadReplies on mount', async () => {
    await renderScreen();
    expect(mockLoadThread).toHaveBeenCalledWith('thread-1');
  });
});

describe('ThreadDetailScreen — with thread data', () => {
  beforeEach(() => {
    const storesMock = jest.requireMock('../../stores') as {
      useThreads: jest.Mock;
    };
    storesMock.useThreads.mockReturnValue({
      threads: { 'thread-1': fakeThread },
      threadIdsByConversation: { 'group-1': ['thread-1'] },
      replies: {
        'reply-1': fakeReplies[0],
        'reply-2': fakeReplies[1],
      },
      replyIdsByThread: { 'thread-1': ['reply-1', 'reply-2'] },
      activeThreadId: 'thread-1',
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
  });

  afterEach(() => {
    const storesMock = jest.requireMock('../../stores') as {
      useThreads: jest.Mock;
    };
    storesMock.useThreads.mockReturnValue({
      threads: {},
      threadIdsByConversation: {},
      replies: {},
      replyIdsByThread: {},
      activeThreadId: null,
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
  });

  it('renders the thread header with title', async () => {
    const renderer = await renderScreen();
    const found = renderer.root.findAll(
      (node) => node.props.testID === 'thread-header',
    );
    expect(found.length).toBeGreaterThan(0);
  });

  it('renders thread title text in the thread header', async () => {
    const renderer = await renderScreen();
    const allText = renderer.root.findAllByType(
      'Text' as unknown as React.ComponentType,
    );
    const titleNode = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children === 'Test Thread Title',
    );
    expect(titleNode).toBeDefined();
  });

  it('renders the author display name in the thread header', async () => {
    const renderer = await renderScreen();
    const allText = renderer.root.findAllByType(
      'Text' as unknown as React.ComponentType,
    );
    const authorNode = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children === 'Alice',
    );
    expect(authorNode).toBeDefined();
  });

  it('renders reply items for each reply', async () => {
    const renderer = await renderScreen();
    const reply1 = renderer.root.findAll(
      (node) => node.props.testID === 'reply-item-reply-1',
    );
    const reply2 = renderer.root.findAll(
      (node) => node.props.testID === 'reply-item-reply-2',
    );
    expect(reply1.length).toBeGreaterThan(0);
    expect(reply2.length).toBeGreaterThan(0);
  });

  it('renders reply author usernames', async () => {
    const renderer = await renderScreen();
    const allText = renderer.root.findAllByType(
      'Text' as unknown as React.ComponentType,
    );
    const bobNode = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children === 'bob',
    );
    const charlieNode = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children === 'charlie',
    );
    expect(bobNode).toBeDefined();
    expect(charlieNode).toBeDefined();
  });

  it('renders the send button', async () => {
    const renderer = await renderScreen();
    const sendBtn = renderer.root.findAll(
      (node) => node.props.testID === 'send-button',
    );
    expect(sendBtn.length).toBeGreaterThan(0);
  });

  it('shows "Replying to @bob" for nested reply-2 (parentReplyId: reply-1)', async () => {
    const renderer = await renderScreen();
    const allText = renderer.root.findAllByType(
      'Text' as unknown as React.ComponentType,
    );
    const contextNode = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children === '↳ Replying to @bob',
    );
    expect(contextNode).toBeDefined();
  });

  it('sets the composer reply target when a reply row\'s arrow is pressed (#518)', async () => {
    const renderer = await renderScreen();

    // No reply context before any press.
    expect(
      renderer.root.findAll((node) => node.props.testID === 'reply-context'),
    ).toHaveLength(0);

    const arrow = renderer.root
      .findAll((node) => node.props.testID === 'reply-item-reply-1-reply-button')
      .find((node) => typeof node.props.onPress === 'function');
    expect(arrow).toBeDefined();

    await act(async () => {
      arrow!.props.onPress();
    });

    const context = renderer.root.findAll(
      (node) => node.props.testID === 'reply-context',
    );
    expect(context.length).toBeGreaterThan(0);

    const allText = renderer.root.findAllByType(
      'Text' as unknown as React.ComponentType,
    );
    const contextLabel = allText.find(
      (node) =>
        Array.isArray(node.props.children) &&
        node.props.children.join('') === 'Replying to @bob',
    );
    expect(contextLabel).toBeDefined();
  });

  it('hands ReplyComposer a FRESH replyTarget object on every arrow press (#518 re-focus)', async () => {
    const renderer = await renderScreen();

    const findComposerTarget = (): unknown => {
      const composers = renderer.root.findAll(
        (node) =>
          node.props != null &&
          'replyTarget' in node.props &&
          typeof node.props.onClearReplyTarget === 'function',
      );
      expect(composers.length).toBeGreaterThan(0);
      return composers[0].props.replyTarget;
    };

    const pressArrow = async (): Promise<void> => {
      const arrow = renderer.root
        .findAll((node) => node.props.testID === 'reply-item-reply-1-reply-button')
        .find((node) => typeof node.props.onPress === 'function');
      expect(arrow).toBeDefined();
      await act(async () => {
        arrow!.props.onPress();
      });
    };

    await pressArrow();
    const first = findComposerTarget();
    await pressArrow();
    const second = findComposerTarget();

    // Same reply, but a NEW object each time — ReplyComposer's focus effect
    // keys on identity, so memoizing this would kill re-focus.
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  it('does not show "Replying to" for top-level reply-1', async () => {
    const renderer = await renderScreen();
    const allText = renderer.root.findAllByType(
      'Text' as unknown as React.ComponentType,
    );
    // Only reply-2 has a parent — exactly one "Replying to" line should exist
    const contextNodes = allText.filter(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children.startsWith('↳ Replying to'),
    );
    expect(contextNodes.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Media send integration
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — media send', () => {
  beforeEach(() => {
    const storesMock = jest.requireMock('../../stores') as {
      useThreads: jest.Mock;
    };
    storesMock.useThreads.mockReturnValue({
      threads: { 'thread-1': fakeThread },
      threadIdsByConversation: { 'group-1': ['thread-1'] },
      replies: {},
      replyIdsByThread: {},
      activeThreadId: 'thread-1',
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
  });

  afterEach(() => {
    const storesMock = jest.requireMock('../../stores') as {
      useThreads: jest.Mock;
    };
    storesMock.useThreads.mockReturnValue({
      threads: {},
      threadIdsByConversation: {},
      replies: {},
      replyIdsByThread: {},
      activeThreadId: null,
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
    mockSelectedMedia = [];
  });

  it('calls uploadMediaBatch and passes mediaIds to postReply on send with media', async () => {
    mockSelectedMedia = [
      {
        uri: 'file:///photo1.jpg',

        type: 'image/jpeg',
        fileName: 'photo1.jpg',
        fileSize: 100,
        width: 50,
        height: 50,
      },
    ];

    const renderer = await renderScreen();

    // Type text into the composer
    const input = renderer.root.findAll(
      (node) => node.props.testID === 'reply-input',
    );
    expect(input.length).toBeGreaterThan(0);
    await act(async () => {
      input[0].props.onChangeText('hello with media');
    });

    // Press send
    const sendBtn = renderer.root.findAll(
      (node) => node.props.testID === 'send-button',
    );
    await act(async () => {
      sendBtn[0].props.onPress();
    });

    // Wait for async send
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    // The hook now threads an abort signal and a progress callback into the batch.
    expect(mockUploadMediaBatch).toHaveBeenCalledWith(
      mockSelectedMedia,
      'group-1',
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        onProgress: expect.any(Function),
      }),
    );
    expect(mockPostReply).toHaveBeenCalled();
    const postReplyArgs = mockPostReply.mock.calls[0];
    // 7th arg is options with mediaIds
    expect(postReplyArgs[6]).toEqual({ mediaIds: ['media-id-1'] });
  });

  it('clears text and media on successful send', async () => {
    mockSelectedMedia = [
      {
        uri: 'file:///photo1.jpg',

        type: 'image/jpeg',
        fileName: 'photo1.jpg',
        fileSize: 100,
      },
    ];

    const renderer = await renderScreen();

    const input = renderer.root.findAll(
      (node) => node.props.testID === 'reply-input',
    );
    await act(async () => {
      input[0].props.onChangeText('test msg');
    });

    const sendBtn = renderer.root.findAll(
      (node) => node.props.testID === 'send-button',
    );
    await act(async () => {
      sendBtn[0].props.onPress();
    });

    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(mockClearMedia).toHaveBeenCalled();
  });

  it('does not clear media on failed send', async () => {
    mockPostReply.mockRejectedValue(new Error('Server error'));
    mockSelectedMedia = [
      {
        uri: 'file:///photo1.jpg',

        type: 'image/jpeg',
        fileName: 'photo1.jpg',
        fileSize: 100,
      },
    ];

    const renderer = await renderScreen();

    const input = renderer.root.findAll(
      (node) => node.props.testID === 'reply-input',
    );
    await act(async () => {
      input[0].props.onChangeText('will fail');
    });

    const sendBtn = renderer.root.findAll(
      (node) => node.props.testID === 'send-button',
    );
    await act(async () => {
      sendBtn[0].props.onPress();
    });

    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(mockClearMedia).not.toHaveBeenCalled();
  });

  it('keeps the unsent guard off while postReply is in flight and arms it after a failure (PR #839 review)', async () => {
    let rejectReply: (e: Error) => void = () => {};
    mockPostReply.mockImplementation(
      () => new Promise((_resolve, reject) => { rejectReply = reject; }),
    );
    mockSelectedMedia = [
      { uri: 'file:///photo1.jpg', type: 'image/jpeg', fileName: 'photo1.jpg', fileSize: 100 },
    ];

    const renderer = await renderScreen();
    const input = renderer.root.findAll((node) => node.props.testID === 'reply-input');
    await act(async () => {
      input[0].props.onChangeText('will fail');
    });
    const sendBtn = renderer.root.findAll((node) => node.props.testID === 'send-button');
    await act(async () => {
      sendBtn[0].props.onPress();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    // Upload landed, reply-create pending: the unabortable create is not guarded.
    expect(mockPostReply).toHaveBeenCalled();
    expect(mockUsePreventRemove.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      rejectReply(new Error('Server error'));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    // Failed with media still selected: the unsent arm is live.
    expect(mockUsePreventRemove.mock.calls.at(-1)?.[0]).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Pick lock (#971)
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — pick lock (#971)', () => {
  /**
   * The screen reads `isPicking` off `useMediaPicker` and hands it down as
   * ReplyComposer's `pickMediaDisabled`, which the attach button ORs with
   * `sending`. ReplyComposer is NOT mocked in this suite, so these assertions
   * read the real button's own `disabled` prop.
   */
  it('disables the composer attach button while a pick is in flight', async () => {
    mockIsPicking = true;
    const renderer = await renderScreen();
    const btn = renderer.root.findAll(
      (node) => node.props.testID === 'media-picker-button',
    );
    expect(btn.length).toBeGreaterThan(0);
    expect(btn[0].props.disabled).toBe(true);
  });

  it('leaves the composer attach button enabled when no pick is in flight', async () => {
    // Negative control for the case above — before #971 the stale mock key
    // left `onPickMedia` undefined and this button was never rendered at all,
    // which made the positive assertion unreachable.
    mockIsPicking = false;
    const renderer = await renderScreen();
    const btn = renderer.root.findAll(
      (node) => node.props.testID === 'media-picker-button',
    );
    expect(btn.length).toBeGreaterThan(0);
    expect(btn[0].props.disabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Block filtering — replies
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — block filtering', () => {
  const blockedReply = {
    id: 'reply-blocked',
    threadId: 'thread-1',
    authorId: 'u-blocked',
    authorUsername: 'blockedUser',
    body: 'Blocked reply content',
    parentReplyId: null,
    depth: 0,
    createdAt: now - 1800000,
    updatedAt: now - 1800000,
    syncStatus: 'synced' as const,
  };

  const okReply = {
    id: 'reply-ok',
    threadId: 'thread-1',
    authorId: 'u-ok',
    authorUsername: 'okUser',
    body: 'Allowed reply content',
    parentReplyId: null,
    depth: 0,
    createdAt: now - 900000,
    updatedAt: now - 900000,
    syncStatus: 'synced' as const,
  };

  beforeEach(() => {
    const storesMock = jest.requireMock('../../stores') as {
      useThreads: jest.Mock;
    };
    storesMock.useThreads.mockReturnValue({
      threads: { 'thread-1': fakeThread },
      threadIdsByConversation: { 'group-1': ['thread-1'] },
      replies: {
        'reply-blocked': blockedReply,
        'reply-ok': okReply,
      },
      replyIdsByThread: { 'thread-1': ['reply-blocked', 'reply-ok'] },
      activeThreadId: 'thread-1',
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
  });

  afterEach(() => {
    const storesMock = jest.requireMock('../../stores') as {
      useThreads: jest.Mock;
    };
    storesMock.useThreads.mockReturnValue({
      threads: {},
      threadIdsByConversation: {},
      replies: {},
      replyIdsByThread: {},
      activeThreadId: null,
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
  });

  it('hides replies authored by blocked users', async () => {
    mockBlockedSet = new Set(['u-blocked']);
    const renderer = await renderScreen();

    const blockedItem = renderer.root.findAll(
      (node) => node.props.testID === 'reply-item-reply-blocked',
    );
    expect(blockedItem.length).toBe(0);
  });

  it('still renders replies from non-blocked authors alongside the thread header', async () => {
    mockBlockedSet = new Set(['u-blocked']);
    const renderer = await renderScreen();

    // The ok reply should be visible
    const okItem = renderer.root.findAll(
      (node) => node.props.testID === 'reply-item-reply-ok',
    );
    expect(okItem.length).toBeGreaterThan(0);

    // The thread header should also be visible (blocked filter applies to replies, not thread)
    const header = renderer.root.findAll(
      (node) => node.props.testID === 'thread-header',
    );
    expect(header.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// QuotaExceededError — Alert.alert on upload failure
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — quota error', () => {
  beforeEach(() => {
    const storesMock = jest.requireMock('../../stores') as {
      useThreads: jest.Mock;
    };
    storesMock.useThreads.mockReturnValue({
      threads: { 'thread-1': fakeThread },
      threadIdsByConversation: { 'group-1': ['thread-1'] },
      replies: {},
      replyIdsByThread: {},
      activeThreadId: 'thread-1',
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
  });

  afterEach(() => {
    const storesMock = jest.requireMock('../../stores') as {
      useThreads: jest.Mock;
    };
    storesMock.useThreads.mockReturnValue({
      threads: {},
      threadIdsByConversation: {},
      replies: {},
      replyIdsByThread: {},
      activeThreadId: null,
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
    mockSelectedMedia = [];
  });

  it('shows Alert.alert with quota message on QuotaExceededError during send', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const quotaBody = JSON.stringify({
      error: 'QUOTA_EXCEEDED',
      details: {
        quota: {
          storage_bytes: 500 * 1024 * 1024,
          max_bytes: 500 * 1024 * 1024,
          file_count: 42,
          max_files: 1000,
          storage_percent: 100,
          files_percent: 4.2,
          evictable_bytes: 0,
        },
      },
    });

    mockSelectedMedia = [
      {
        uri: 'file:///photo1.jpg',
        type: 'image/jpeg',
        fileName: 'photo1.jpg',
        fileSize: 100,
        width: 50,
        height: 50,
      },
    ];
    mockUploadMediaBatch.mockRejectedValue(new QuotaExceededError(quotaBody));

    const renderer = await renderScreen();

    // Type text into the composer
    const input = renderer.root.findAll(
      (node) => node.props.testID === 'reply-input',
    );
    expect(input.length).toBeGreaterThan(0);
    await act(async () => {
      input[0].props.onChangeText('hello with media');
    });

    // Press send
    const sendBtn = renderer.root.findAll(
      (node) => node.props.testID === 'send-button',
    );
    await act(async () => {
      sendBtn[0].props.onPress();
    });

    // Wait for async send
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(alertSpy).toHaveBeenCalledWith(
      'Upload Failed',
      'Orbit storage is full. Delete old photos or videos to make room.',
    );

    alertSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Header mute bell (#449)
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — header mute bell', () => {
  function bell(renderer: ReactTestRenderer): ReactTestInstance {
    const found = renderer.root.findAll((n) => n.props.testID === 'thread-mute-bell');
    expect(found.length).toBeGreaterThan(0);
    return found[0];
  }

  it('renders the bell in the header with an unmuted label', async () => {
    const renderer = await renderScreen();
    const button = bell(renderer);

    expect(button.props.accessibilityLabel).toBe('Mute this thread');
    expect(button.props.accessibilityState).toEqual({ selected: false });
  });

  it('reflects the muted state in label, a11y state, and glyph', async () => {
    mockMutedTargets = { 'thread-1': 'thread' };
    const renderer = await renderScreen();
    const button = bell(renderer);

    expect(button.props.accessibilityLabel).toBe('Unmute this thread');
    expect(button.props.accessibilityState).toEqual({ selected: true });

    const glyphs = renderer.root.findAll(
      (n) => n.props.unified === '1F515' || n.props.unified === '1F514',
    );
    expect(glyphs.some((g) => g.props.unified === '1F515')).toBe(true);
  });

  it('renders the unmuted glyph when the thread is not muted', async () => {
    const renderer = await renderScreen();
    const glyphs = renderer.root.findAll((n) => n.props.unified === '1F514');
    expect(glyphs.length).toBeGreaterThan(0);
  });

  it('tapping the bell toggles the thread mute', async () => {
    const renderer = await renderScreen();

    await act(async () => {
      bell(renderer).props.onPress();
    });

    expect(mockToggleMute).toHaveBeenCalledWith('thread-1', 'thread');
  });
});

// ---------------------------------------------------------------------------
// Unmount aborts an in-flight upload (#645)
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — unmount aborts in-flight upload', () => {
  beforeEach(() => {
    const storesMock = jest.requireMock('../../stores') as {
      useThreads: jest.Mock;
    };
    storesMock.useThreads.mockReturnValue({
      threads: { 'thread-1': fakeThread },
      threadIdsByConversation: { 'group-1': ['thread-1'] },
      replies: {},
      replyIdsByThread: {},
      activeThreadId: 'thread-1',
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
  });

  afterEach(() => {
    const storesMock = jest.requireMock('../../stores') as {
      useThreads: jest.Mock;
    };
    storesMock.useThreads.mockReturnValue({
      threads: {},
      threadIdsByConversation: {},
      replies: {},
      replyIdsByThread: {},
      activeThreadId: null,
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
    mockSelectedMedia = [];
  });

  /**
   * Arms mockUploadMediaBatch to capture the batch's AbortSignal and hold the
   * batch open until that signal aborts, at which point it rejects with the
   * same sentinel the real service throws on a cancelled upload — mirroring
   * what uploadMediaBatch does for a real signal-driven abort.
   */
  function armInFlightUpload(): { getSignal: () => AbortSignal | undefined } {
    let capturedSignal: AbortSignal | undefined;
    mockUploadMediaBatch.mockImplementation(
      (
        _items: unknown,
        _groupId: unknown,
        opts: { signal: AbortSignal; onProgress?: (e: BatchUploadProgressEvent) => void },
      ) => {
        capturedSignal = opts.signal;
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            reject(new Error(UPLOAD_CANCELLED_MESSAGE));
          });
        });
      },
    );
    return { getSignal: () => capturedSignal };
  }

  async function beginMidUploadSend(renderer: ReactTestRenderer): Promise<void> {
    const input = renderer.root.findAll(
      (node) => node.props.testID === 'reply-input',
    );
    await act(async () => {
      input[0].props.onChangeText('mid-upload unmount');
    });

    const sendBtn = renderer.root.findAll(
      (node) => node.props.testID === 'send-button',
    );
    await act(async () => {
      sendBtn[0].props.onPress();
    });

    // Let the batch call land so the mock captures the signal.
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }

  it('aborts the in-flight upload signal when the screen unmounts mid-upload', async () => {
    mockSelectedMedia = [
      {
        uri: 'file:///photo1.jpg',
        type: 'image/jpeg',
        fileName: 'photo1.jpg',
        fileSize: 100,
        width: 50,
        height: 50,
      },
    ];
    const { getSignal } = armInFlightUpload();

    const renderer = await renderScreen();
    await beginMidUploadSend(renderer);

    expect(getSignal()).toBeDefined();
    expect(getSignal()!.aborted).toBe(false);

    act(() => {
      renderer.unmount();
    });
    currentRenderer = null; // already unmounted — keep afterEach from double-unmounting

    expect(getSignal()!.aborted).toBe(true);

    // Flush the abort-triggered rejection so it does not leak into later tests.
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  });

  it('never posts the reply and logs no unmounted-update warning after the unmount-abort rejects', async () => {
    mockSelectedMedia = [
      {
        uri: 'file:///photo1.jpg',
        type: 'image/jpeg',
        fileName: 'photo1.jpg',
        fileSize: 100,
        width: 50,
        height: 50,
      },
    ];
    const { getSignal } = armInFlightUpload();
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const renderer = await renderScreen();
    await beginMidUploadSend(renderer);
    expect(getSignal()).toBeDefined();

    act(() => {
      renderer.unmount();
    });
    currentRenderer = null; // already unmounted — keep afterEach from double-unmounting

    // Flush the microtask chain the abort-triggered rejection propagates through
    // (uploadBatch's finally -> handleSend's catch/finally).
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(mockPostReply).not.toHaveBeenCalled();

    const unmountedWarning = consoleErrorSpy.mock.calls.some((args) =>
      args.some((a) => typeof a === 'string' && /unmounted|not wrapped in act/i.test(a)),
    );
    expect(unmountedWarning).toBe(false);

    consoleErrorSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Send failures — user-facing Alert (#612) + Sentry report (#738)
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — send failure signal', () => {
  const mockCaptureException = Sentry.captureException as unknown as jest.Mock;
  let alertSpy: jest.SpyInstance;

  function threadsState(): Record<string, unknown> {
    return {
      threads: { 'thread-1': fakeThread },
      threadIdsByConversation: { 'group-1': ['thread-1'] },
      replies: {},
      replyIdsByThread: {},
      activeThreadId: 'thread-1',
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    };
  }

  beforeEach(() => {
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    storesMock.useThreads.mockReturnValue(threadsState());
    alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  });

  afterEach(() => {
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    storesMock.useThreads.mockReturnValue({ ...threadsState(), threads: {}, threadIdsByConversation: {}, activeThreadId: null });
    alertSpy.mockRestore();
    mockSelectedMedia = [];
  });

  const oneImage = [
    {
      uri: 'file:///photo1.jpg',
      type: 'image/jpeg',
      fileName: 'photo1.jpg',
      fileSize: 100,
      width: 50,
      height: 50,
    },
  ];

  async function sendReply(): Promise<void> {
    const renderer = await renderScreen();
    const input = renderer.root.findAll((node) => node.props.testID === 'reply-input');
    await act(async () => {
      input[0].props.onChangeText('hello');
    });
    const sendBtn = renderer.root.findAll((node) => node.props.testID === 'send-button');
    await act(async () => {
      sendBtn[0].props.onPress();
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }

  /** Tags of the first Sentry capture. */
  function captureTags(): Record<string, string> {
    return (mockCaptureException.mock.calls[0][1] as { tags: Record<string, string> }).tags;
  }

  it('alerts and reports with the media-upload stage when the upload fails for a non-quota reason', async () => {
    mockSelectedMedia = oneImage;
    mockUploadMediaBatch.mockRejectedValue(new NetworkError());

    await sendReply();

    expect(alertSpy).toHaveBeenCalledWith(
      'Reply Failed',
      'Failed to send your reply. Please try again.',
    );
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(captureTags()).toMatchObject({
      feature: 'media-upload',
      stage: 'media-upload',
      surface: 'thread-reply',
    });
    expect(mockPostReply).not.toHaveBeenCalled();
  });

  it('alerts and reports with the reply-create stage when postReply fails', async () => {
    // A typed ApiError reaches the catch intact since #747 stopped rewrapping
    // service errors, so status/api_code ride along with the stage.
    mockPostReply.mockRejectedValue(new ServerError(500));

    await sendReply();

    // A create-stage 5xx may have committed before the handler failed, so the
    // copy is the "may have been sent" one, not the generic failure (#840).
    expect(alertSpy).toHaveBeenCalledWith(
      'Reply May Have Been Sent',
      'Your reply may already have been sent. Pull to refresh before sending again.',
    );
    expect(captureTags()).toMatchObject({
      stage: 'reply-create',
      surface: 'thread-reply',
      status: '500',
      api_code: 'SERVER_ERROR',
    });
    // Conversation absent from the store — the tag is omitted rather than
    // guessed, so dm:'false' always means "known orbit" (#745).
    expect(captureTags().dm).toBeUndefined();
  });

  it('tags an orbit reply failure with dm:false', async () => {
    mockConversations = { 'group-1': { type: 'group' } };
    mockPostReply.mockRejectedValue(new ServerError(500));

    await sendReply();

    expect(captureTags().dm).toBe('false');
  });

  it('tags a DM reply failure with dm:true', async () => {
    mockConversations = { 'group-1': { type: 'direct' } };
    mockPostReply.mockRejectedValue(new ServerError(500));

    await sendReply();

    expect(captureTags().dm).toBe('true');
  });

  it('captures but does not alert when postReply fails after the screen unmounted', async () => {
    // postReply is not abortable, so its rejection can land after the user
    // navigated away. Telemetry must still fire; the modal must not (it would
    // pop over an unrelated screen — panel finding, PR #744).
    let rejectPostReply!: (e: Error) => void;
    mockPostReply.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectPostReply = reject;
        }),
    );

    const renderer = await renderScreen();
    const input = renderer.root.findAll((node) => node.props.testID === 'reply-input');
    await act(async () => {
      input[0].props.onChangeText('hello');
    });
    const sendBtn = renderer.root.findAll((node) => node.props.testID === 'send-button');
    await act(async () => {
      sendBtn[0].props.onPress();
    });

    await act(async () => {
      renderer.unmount();
    });
    currentRenderer = null; // already unmounted — keep afterEach from double-unmounting

    await act(async () => {
      rejectPostReply(new Error('Server error'));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(alertSpy).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(captureTags()).toMatchObject({ stage: 'reply-create', surface: 'thread-reply' });
  });

  it('keeps the quota path exactly as it was, reported at warning level', async () => {
    mockSelectedMedia = oneImage;
    const quotaBody = JSON.stringify({
      error: 'QUOTA_EXCEEDED',
      details: {
        quota: {
          storage_bytes: 500 * 1024 * 1024,
          max_bytes: 500 * 1024 * 1024,
          file_count: 42,
          max_files: 1000,
          storage_percent: 100,
          files_percent: 4.2,
          evictable_bytes: 0,
        },
      },
    });
    mockUploadMediaBatch.mockRejectedValue(new QuotaExceededError(quotaBody));

    await sendReply();

    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith(
      'Upload Failed',
      'Orbit storage is full. Delete old photos or videos to make room.',
    );
    const context = mockCaptureException.mock.calls[0][1] as { level: string };
    expect(context.level).toBe('warning');
  });

  it('shows no alert and reports nothing when the user cancels the upload', async () => {
    mockSelectedMedia = oneImage;
    mockUploadMediaBatch.mockRejectedValue(new Error(UPLOAD_CANCELLED_MESSAGE));

    await sendReply();

    expect(alertSpy).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Upload cache reuse (#749/#724)
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — upload cache reuse', () => {
  let alertSpy: jest.SpyInstance;

  const oneImage = [
    {
      uri: 'file:///photo1.jpg',
      type: 'image/jpeg',
      fileName: 'photo1.jpg',
      fileSize: 100,
      width: 50,
      height: 50,
    },
  ];

  function cacheThreadsState(extras: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      threads: { 'thread-1': fakeThread },
      threadIdsByConversation: { 'group-1': ['thread-1'] },
      replies: {},
      replyIdsByThread: {},
      activeThreadId: 'thread-1',
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
      ...extras,
    };
  }

  beforeEach(() => {
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    storesMock.useThreads.mockReturnValue(cacheThreadsState());
    alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  });

  afterEach(() => {
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    storesMock.useThreads.mockReturnValue({
      ...cacheThreadsState(),
      threads: {},
      threadIdsByConversation: {},
      activeThreadId: null,
    });
    alertSpy.mockRestore();
    mockSelectedMedia = [];
  });

  async function doSend(renderer: ReactTestRenderer): Promise<void> {
    const input = renderer.root.findAll((node) => node.props.testID === 'reply-input');
    await act(async () => {
      input[0].props.onChangeText('hello');
    });
    const sendBtn = renderer.root.findAll((node) => node.props.testID === 'send-button');
    await act(async () => {
      sendBtn[0].props.onPress();
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }

  it('reuses uploaded media ids on a second send after a postReply failure', async () => {
    // mockSelectedMedia is a module-level array; useMediaPicker returns the same
    // reference on every render so array identity is stable — the cache hit
    // condition `cached.source === items` is satisfied on the second send.
    mockSelectedMedia = oneImage;
    mockPostReply
      .mockRejectedValueOnce(new Error('Server error'))
      .mockResolvedValueOnce({
        id: 'reply-new',
        threadId: 'thread-1',
        authorId: 'user-1',
        authorUsername: 'alice',
        body: 'hello',
        parentReplyId: null,
        depth: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        syncStatus: 'synced',
      });

    const renderer = await renderScreen();

    // First send — upload runs, postReply fails, cache is populated.
    await doSend(renderer);
    expect(mockUploadMediaBatch).toHaveBeenCalledTimes(1);

    // Second send — same items reference, same groupId, same scopeKey (thread-1):
    // uploadBatch returns the cached ids without calling uploadMediaBatch again.
    await doSend(renderer);
    expect(mockUploadMediaBatch).toHaveBeenCalledTimes(1);

    // Both postReply calls must carry the same mediaIds.
    const firstMediaArg = mockPostReply.mock.calls[0][6] as { mediaIds: string[] };
    const secondMediaArg = mockPostReply.mock.calls[1][6] as { mediaIds: string[] };
    expect(secondMediaArg).toEqual({ mediaIds: ['media-id-1'] });
    expect(secondMediaArg).toEqual(firstMediaArg);
  });

  it('alerts with the conflict copy and keeps the cache alive on a ConflictError (409)', async () => {
    mockSelectedMedia = oneImage;
    // A 409 deliberately does NOT drop the cache — see releaseUploadCache's
    // 'may-be-attached' arm — so the second press re-attaches the same ids and
    // draws another 409 rather than uploading a duplicate set.
    mockPostReply.mockRejectedValue(new ConflictError());

    const renderer = await renderScreen();

    // First send: upload runs once, postReply throws ConflictError.
    await doSend(renderer);
    expect(alertSpy).toHaveBeenCalledWith(
      'Reply May Have Been Sent',
      'Your reply may already have been sent. Pull to refresh before sending again.',
    );
    expect(mockUploadMediaBatch).toHaveBeenCalledTimes(1);

    // Second send: cache entry is still alive → no re-upload.
    await doSend(renderer);
    expect(mockUploadMediaBatch).toHaveBeenCalledTimes(1);
  });

  it('re-uploads when the threadId (scopeKey) changes after a failed send', async () => {
    // Set up both thread-1 and thread-2 in the store so handleSend can resolve
    // `thread` and proceed after the route is updated to thread-2.
    const fakeThread2 = { ...fakeThread, id: 'thread-2' };
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    storesMock.useThreads.mockReturnValue(
      cacheThreadsState({
        threads: { 'thread-1': fakeThread, 'thread-2': fakeThread2 },
        threadIdsByConversation: { 'group-1': ['thread-1', 'thread-2'] },
        replyIdsByThread: { 'thread-1': [], 'thread-2': [] },
      }),
    );

    mockSelectedMedia = oneImage;
    mockPostReply
      .mockRejectedValueOnce(new Error('Server error'))
      .mockResolvedValueOnce({
        id: 'reply-new',
        threadId: 'thread-2',
        authorId: 'user-1',
        authorUsername: 'alice',
        body: 'hello',
        parentReplyId: null,
        depth: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        syncStatus: 'synced',
      });

    const renderer = await renderScreen(); // thread-1

    // First send on thread-1 — fails at postReply; cache populated with scopeKey='thread-1'.
    await doSend(renderer);
    expect(mockUploadMediaBatch).toHaveBeenCalledTimes(1);

    // Update the route to thread-2 in-place. React reconciles the same component
    // type at the same position without remounting (no key change), so the hook
    // instance and its cacheRef survive. A new scopeKey ('thread-2') makes the
    // cache entry a miss on the next uploadBatch call.
    //
    // If ThreadDetailScreen or a navigator ancestor keys on threadId and DOES
    // remount on the update, the re-upload still happens — the hook instance is
    // fresh, the cache is empty, and uploadMediaBatch is called again. The
    // user-visible outcome (fresh upload on the new thread) is the same; only
    // the mechanism differs (no-cache vs. scopeKey miss).
    const thread2Route = {
      key: 'ThreadDetail',
      name: 'ThreadDetail' as const,
      params: { threadId: 'thread-2', threadTitle: 'Thread Two' },
    };
    await act(async () => {
      renderer.update(
        React.createElement(
          ThemeProvider,
          { colorSchemeOverride: 'light' },
          React.createElement(ThreadDetailScreen, {
            navigation: mockNavigation as unknown as React.ComponentProps<typeof ThreadDetailScreen>['navigation'],
            route: thread2Route as unknown as React.ComponentProps<typeof ThreadDetailScreen>['route'],
          }),
        ),
      );
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    // Second send on thread-2 — scopeKey mismatch (or remount) → re-upload.
    await doSend(renderer);
    expect(mockUploadMediaBatch).toHaveBeenCalledTimes(2);
  });

  it('fires exactly one Alert.alert on a postReply failure', async () => {
    mockPostReply.mockRejectedValue(new Error('Server error'));

    const renderer = await renderScreen();
    await doSend(renderer);

    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith(
      'Reply Failed',
      'Failed to send your reply. Please try again.',
    );
  });

  // -------------------------------------------------------------------------
  // Uploaded-media rollback (#724b)
  // -------------------------------------------------------------------------

  /** Drive the discard guard: trigger the prevented-remove callback, press Discard. */
  async function confirmDiscard(): Promise<void> {
    const onPrevented = mockUsePreventRemove.mock.calls.at(-1)?.[1] as (
      e: { data: { action: unknown } },
    ) => void;
    act(() => {
      onPrevented({ data: { action: { type: 'POP' } } });
    });
    const discardCall = alertSpy.mock.calls.find((c) =>
      String(c[0]).startsWith('Discard'),
    );
    const buttons = discardCall?.[2] as { text: string; onPress?: () => void }[];
    const discard = buttons.find((b) => b.text === 'Discard');
    await act(async () => {
      discard?.onPress?.();
      // The rollback is scheduled on a microtask.
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('rolls the held media ids back when the user confirms Discard', async () => {
    mockSelectedMedia = oneImage;
    // 400 is a definitely-not-committed failure, so the cache stays
    // rollback-eligible.
    mockPostReply.mockRejectedValue(new ValidationError(400));

    const renderer = await renderScreen();
    await doSend(renderer);
    expect(mockUsePreventRemove.mock.calls.at(-1)?.[0]).toBe(true);

    await confirmDiscard();

    expect(mockRollbackUploadedMedia).toHaveBeenCalledWith(['media-id-1']);
  });

  // #926: a reply attached a media row reserved by a Meta import. The channel
  // is an Alert, NOT `setError`: this screen's `error`/`setError` is the
  // thread-LOAD channel, rendered only under `error && !thread`, so a reply
  // failure routed there would show the member nothing.
  it('alerts "Couldn\'t Attach" on an import-reserved 400 and never touches the load banner', async () => {
    mockSelectedMedia = oneImage;
    const copy = "Those photos can't be attached — select them again";
    mockPostReply.mockRejectedValue(
      new ValidationError(
        400,
        JSON.stringify({ error: 'VALIDATION_ERROR', details: { code: 'MEDIA_IMPORT_RESERVED' } }),
      ),
    );

    const renderer = await renderScreen();
    await doSend(renderer);

    expect(alertSpy).toHaveBeenCalledWith("Couldn't Attach", copy);
    expect(alertSpy).not.toHaveBeenCalledWith(
      'Reply Failed',
      'Failed to send your reply. Please try again.',
    );

    // The load-error channel stays empty: nothing on screen renders the copy,
    // so the Alert above is the only place the member sees it.
    const rendered = renderer.root
      .findAllByType('Text' as unknown as React.ComponentType)
      .map((node) => node.props.children)
      .filter((c): c is string => typeof c === 'string');
    expect(rendered).not.toContain(copy);

    // Cache disposition 'no', the assertion ComposeThreadScreen's twin makes:
    // B#316 retyped this refusal from a 409 to a 400 precisely so the uploaded
    // ids stay rollback-eligible, and the only way to see that from the screen
    // is that Discard still deletes them rather than flagging them
    // maybe-on-a-post. The guard must be armed for Discard to be reachable.
    expect(mockUsePreventRemove.mock.calls.at(-1)?.[0]).toBe(true);
    await confirmDiscard();
    expect(mockRollbackUploadedMedia).toHaveBeenCalledWith(['media-id-1']);
  });

  it('rolls nothing back on a successful send', async () => {
    mockSelectedMedia = oneImage;
    mockPostReply.mockResolvedValue({
      id: 'reply-new',
      threadId: 'thread-1',
      authorId: 'user-1',
      authorUsername: 'alice',
      body: 'hello',
      parentReplyId: null,
      depth: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      syncStatus: 'synced',
    });

    const renderer = await renderScreen();
    await doSend(renderer);

    expect(mockRollbackUploadedMedia).not.toHaveBeenCalled();
  });

  it('after a 409 leaves the guard disarmed and never rolls the ids back', async () => {
    mockSelectedMedia = oneImage;
    mockPostReply.mockRejectedValue(new ConflictError());

    const renderer = await renderScreen();
    await doSend(renderer);

    // The reply probably committed, so Back must navigate with no prompt.
    expect(mockUsePreventRemove.mock.calls.at(-1)?.[0]).toBe(false);

    await confirmDiscard();
    expect(mockRollbackUploadedMedia).not.toHaveBeenCalled();
  });

  it('after a create-stage network failure KEEPS the guard armed but still rolls nothing back', async () => {
    mockSelectedMedia = oneImage;
    mockPostReply.mockRejectedValue(new NetworkError());

    const renderer = await renderScreen();
    await doSend(renderer);

    // Unlike a 409, a network failure leaves it genuinely unknown whether the
    // reply exists, so the user may still be holding unattached media: the
    // "Discard unsent reply?" prompt has to survive (Alex, PR #840 review).
    expect(mockUsePreventRemove.mock.calls.at(-1)?.[0]).toBe(true);
    // ...but the ids are flagged, so discarding must not delete media that may
    // be on a reply.
    await confirmDiscard();
    expect(mockRollbackUploadedMedia).not.toHaveBeenCalled();
  });

  it('shows the "may have been sent" alert for a network failure, not just a 409', async () => {
    mockSelectedMedia = oneImage;
    mockPostReply.mockRejectedValue(new NetworkError());

    const renderer = await renderScreen();
    await doSend(renderer);

    expect(alertSpy).toHaveBeenCalledWith(
      'Reply May Have Been Sent',
      'Your reply may already have been sent. Pull to refresh before sending again.',
    );
  });

  it('keeps the generic alert, and the rollback, when the failure provably never committed', async () => {
    mockSelectedMedia = oneImage;
    // neverSent: the rate-limit backoff abort never issued the request, so
    // nothing can have been sent and the media stays rollback-eligible.
    mockPostReply.mockRejectedValue(
      new NetworkError('Request aborted during rate-limit backoff', true),
    );

    const renderer = await renderScreen();
    await doSend(renderer);

    expect(alertSpy).toHaveBeenCalledWith(
      'Reply Failed',
      'Failed to send your reply. Please try again.',
    );
    await confirmDiscard();
    expect(mockRollbackUploadedMedia).toHaveBeenCalledWith(['media-id-1']);
  });
});

// ---------------------------------------------------------------------------
// Tree order + pagination (#821)
// ---------------------------------------------------------------------------

/** Store-shaped useThreads mock with an explicit reply set. */
function mockThreadsStore(
  replies: Record<string, (typeof fakeReplies)[number]>,
  ids: string[],
): void {
  const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
  storesMock.useThreads.mockReturnValue({
    threads: { 'thread-1': fakeThread },
    threadIdsByConversation: { 'group-1': ['thread-1'] },
    replies,
    replyIdsByThread: { 'thread-1': ids },
    activeThreadId: 'thread-1',
    setThreads: jest.fn(),
    upsertThread: jest.fn(),
    removeThread: jest.fn(),
    setActiveThread: mockSetActiveThread,
    markThreadViewed: jest.fn(),
    setReplies: jest.fn(),
    appendReplies: jest.fn(),
    upsertReply: jest.fn(),
    replaceReply: jest.fn(),
    reconcileReplies: jest.fn(() => []),
    addOptimisticThread: jest.fn(),
    addOptimisticReply: jest.fn(),
    updateThreadSyncStatus: jest.fn(),
    updateReplySyncStatus: jest.fn(),
  });
}

function resetThreadsStore(): void {
  const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
  storesMock.useThreads.mockReturnValue({
    threads: {},
    threadIdsByConversation: {},
    replies: {},
    replyIdsByThread: {},
    activeThreadId: null,
    setThreads: jest.fn(),
    upsertThread: jest.fn(),
    removeThread: jest.fn(),
    setActiveThread: mockSetActiveThread,
    markThreadViewed: jest.fn(),
    setReplies: jest.fn(),
    appendReplies: jest.fn(),
    upsertReply: jest.fn(),
    replaceReply: jest.fn(),
    reconcileReplies: jest.fn(() => []),
    addOptimisticThread: jest.fn(),
    addOptimisticReply: jest.fn(),
    updateThreadSyncStatus: jest.fn(),
    updateReplySyncStatus: jest.fn(),
  });
}

function makeReply(
  id: string,
  parentReplyId: string | null,
  createdAt: number,
  authorId = 'user-2',
): (typeof fakeReplies)[number] {
  return {
    id,
    threadId: 'thread-1',
    authorId,
    authorUsername: authorId,
    body: `body of ${id}`,
    parentReplyId,
    // Deliberately wrong: the screen must take depth from the tree, never here.
    depth: 9,
    createdAt,
    updatedAt: createdAt,
    syncStatus: 'synced' as const,
  };
}

/** The reply rows the FlatList was actually handed, in render order. */
function listData(renderer: ReactTestRenderer): Array<{
  reply: { id: string };
  depth: number;
  parentState: string;
}> {
  const list = renderer.root.find(
    (n) => Array.isArray(n.props.data) && typeof n.props.onEndReached === 'function',
  );
  return list.props.data;
}

function flatList(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.find(
    (n) => Array.isArray(n.props.data) && typeof n.props.onEndReached === 'function',
  );
}

function page(over: Partial<{
  replies: unknown[];
  rawCount: number;
  serverIds: string[];
  newIdCount: number;
  hasMore: boolean;
}>) {
  return {
    replies: [],
    rawCount: 0,
    serverIds: [],
    newIdCount: 0,
    hasMore: false,
    ...over,
  };
}

describe('ThreadDetailScreen — tree order (#821)', () => {
  afterEach(resetThreadsStore);

  it('renders store order A, B, A1 as A, A1, B with tree depths', async () => {
    // Exactly the #821 shape: the confirmed nested reply was appended last.
    mockThreadsStore(
      {
        A: makeReply('A', null, now - 3000),
        B: makeReply('B', null, now - 2000),
        A1: makeReply('A1', 'A', now - 1000),
      },
      ['A', 'B', 'A1'],
    );

    const renderer = await renderScreen();

    expect(listData(renderer)).toHaveLength(3);
    expect(listData(renderer).map((r) => [r.reply.id, r.depth])).toEqual([
      ['A', 0],
      ['A1', 1],
      ['B', 0],
    ]);

    // ...and the rendered rows follow that order, not the store's.
    // Host nodes only: a testID also shows up on the composite wrappers above it.
    const rendered = renderer.root
      .findAll(
        (n) =>
          typeof n.type === 'string' &&
          typeof n.props.testID === 'string' &&
          /^reply-item-[A-Z0-9]+$/.test(n.props.testID),
      )
      .map((n) => n.props.testID as string);
    expect(rendered.slice(0, 3)).toEqual([
      'reply-item-A',
      'reply-item-A1',
      'reply-item-B',
    ]);
  });

  it('renders a blocked parent\'s child with "a hidden reply"', async () => {
    mockBlockedSet = new Set(['u-blocked']);
    mockThreadsStore(
      {
        A: makeReply('A', null, now - 3000),
        H: makeReply('H', 'A', now - 2000, 'u-blocked'),
        C: makeReply('C', 'H', now - 1000),
      },
      ['A', 'H', 'C'],
    );

    const renderer = await renderScreen();

    expect(listData(renderer).map((r) => [r.reply.id, r.parentState])).toEqual([
      ['A', 'none'],
      ['C', 'hidden'],
    ]);

    const context = renderer.root.findAll(
      (n) => n.props.testID === 'reply-item-C-parent-context',
    );
    expect(context.length).toBeGreaterThan(0);
    expect(context[0].props.children).toBe('↳ Replying to a hidden reply');

    // The blocked author's name must not survive anywhere in the tree.
    expect(
      renderer.root.findAll(
        (n) => typeof n.props.children === 'string' && n.props.children.includes('u-blocked'),
      ),
    ).toHaveLength(0);
  });

  it('renders a reply whose parent is not loaded with "an earlier reply"', async () => {
    mockThreadsStore(
      { X: makeReply('X', 'parent-on-another-page', now - 1000) },
      ['X'],
    );

    const renderer = await renderScreen();

    expect(listData(renderer).map((r) => r.parentState)).toEqual(['orphan']);
    const context = renderer.root.findAll(
      (n) => n.props.testID === 'reply-item-X-parent-context',
    );
    expect(context[0].props.children).toBe('↳ Replying to an earlier reply');
  });
});

describe('ThreadDetailScreen — pagination (#821)', () => {
  afterEach(resetThreadsStore);

  beforeEach(() => {
    mockThreadsStore({ A: makeReply('A', null, now - 3000) }, ['A']);
  });

  it('advances the offset by rawCount, not by the decrypted row count', async () => {
    // Page 1: 3 server rows, only 2 decrypted. Counting decrypted rows would
    // ask for offset 2 and silently re-serve (then skip) a reply.
    mockLoadReplies.mockResolvedValueOnce(
      page({ rawCount: 3, serverIds: ['s1', 's2', 's3'], newIdCount: 2, hasMore: true }),
    );
    mockLoadReplies.mockResolvedValueOnce(
      page({ rawCount: 1, serverIds: ['s4'], newIdCount: 1, hasMore: false }),
    );

    const renderer = await renderScreen();
    await act(async () => {
      await flatList(renderer).props.onEndReached();
    });

    expect(mockLoadReplies).toHaveBeenNthCalledWith(1, 'thread-1', 'group-1');
    expect(mockLoadReplies).toHaveBeenNthCalledWith(2, 'thread-1', 'group-1', 3);
  });

  it('fetches the next page immediately when a page adds no new rows', async () => {
    mockLoadReplies.mockResolvedValueOnce(
      page({ rawCount: 2, serverIds: ['s1', 's2'], newIdCount: 2, hasMore: true }),
    );
    // A page of rows the store already has: content length does not change, so
    // onEndReached will never fire again on its own.
    mockLoadReplies.mockResolvedValueOnce(
      page({ rawCount: 2, serverIds: ['s1', 's2'], newIdCount: 0, hasMore: true }),
    );
    mockLoadReplies.mockResolvedValueOnce(
      page({ rawCount: 2, serverIds: ['s5', 's6'], newIdCount: 2, hasMore: true }),
    );

    const renderer = await renderScreen();
    await act(async () => {
      await flatList(renderer).props.onEndReached();
    });

    // 1 initial + the stalled page + its follow-up.
    expect(mockLoadReplies).toHaveBeenCalledTimes(3);
    expect(mockLoadReplies).toHaveBeenNthCalledWith(3, 'thread-1', 'group-1', 4);
  });

  it('stops paging and reconciles when the server reports no more rows', async () => {
    mockStoreReplyIds = { 'thread-1': ['s1', 'gone-1'] };
    mockLoadReplies.mockResolvedValueOnce(
      page({ rawCount: 2, serverIds: ['s1', 's2'], newIdCount: 2, hasMore: false }),
    );

    await renderScreen();

    expect(mockReconcileThreadReplies).toHaveBeenCalledTimes(1);
    const [threadIdArg, keepIds, candidateIds] = mockReconcileThreadReplies.mock.calls[0];
    expect(threadIdArg).toBe('thread-1');
    expect([...(keepIds as Set<string>)]).toEqual(['s1', 's2']);
    // Candidates are the ids that existed when the pass began.
    expect([...(candidateIds as Set<string>)].sort()).toEqual(['gone-1', 's1']);
  });

  it('never offers a mid-pass arrival as a deletion candidate (#821 review)', async () => {
    mockStoreReplyIds = { 'thread-1': ['old-1'] };
    mockLoadReplies.mockImplementationOnce(async () => {
      // A WebSocket reply (or the user's own confirmed send) lands after the
      // pass captured its candidate snapshot but before the page resolves.
      mockStoreReplyIds = { 'thread-1': ['old-1', 'ws-1'] };
      return page({ rawCount: 1, serverIds: ['s1'], newIdCount: 1, hasMore: false });
    });

    await renderScreen();

    expect(mockReconcileThreadReplies).toHaveBeenCalledTimes(1);
    const candidateIds = mockReconcileThreadReplies.mock.calls[0][2] as Set<string>;
    expect([...candidateIds]).toEqual(['old-1']);
    expect(candidateIds.has('ws-1')).toBe(false);
  });

  it('stops paging when a page comes back empty even though hasMore is true', async () => {
    mockLoadReplies.mockResolvedValueOnce(
      page({ rawCount: 0, serverIds: [], newIdCount: 0, hasMore: true }),
    );

    const renderer = await renderScreen();
    await act(async () => {
      await flatList(renderer).props.onEndReached();
    });

    expect(mockLoadReplies).toHaveBeenCalledTimes(1);
  });

  it('keeps the offset high-water mark across a refresh', async () => {
    mockLoadReplies
      .mockResolvedValueOnce(
        page({ rawCount: 2, serverIds: ['s1', 's2'], newIdCount: 2, hasMore: true }),
      )
      .mockResolvedValueOnce(
        page({ rawCount: 2, serverIds: ['s3', 's4'], newIdCount: 2, hasMore: true }),
      )
      // Refresh — page 1 again.
      .mockResolvedValueOnce(
        page({ rawCount: 2, serverIds: ['s1', 's2'], newIdCount: 0, hasMore: true }),
      )
      .mockResolvedValueOnce(
        page({ rawCount: 1, serverIds: ['s5'], newIdCount: 1, hasMore: false }),
      );

    const renderer = await renderScreen();
    await act(async () => {
      await flatList(renderer).props.onEndReached();
    });
    expect(mockLoadReplies).toHaveBeenNthCalledWith(2, 'thread-1', 'group-1', 2);

    await act(async () => {
      await flatList(renderer).props.refreshControl.props.onRefresh();
    });
    await act(async () => {
      await flatList(renderer).props.onEndReached();
    });

    // Not 2: the refresh must not rewind past the pages already loaded.
    expect(mockLoadReplies).toHaveBeenNthCalledWith(4, 'thread-1', 'group-1', 4);
  });

  it('does not reconcile after a pass that skipped a page (the refresh jump)', async () => {
    mockLoadReplies
      .mockResolvedValueOnce(
        page({ rawCount: 2, serverIds: ['s1', 's2'], newIdCount: 2, hasMore: true }),
      )
      .mockResolvedValueOnce(
        page({ rawCount: 2, serverIds: ['s3', 's4'], newIdCount: 2, hasMore: true }),
      )
      .mockResolvedValueOnce(
        page({ rawCount: 2, serverIds: ['s1', 's2'], newIdCount: 0, hasMore: true }),
      )
      // Fetched at the high-water offset: rows 2-3 were never seen in THIS
      // pass, so its id set is incomplete and must not drive a delete.
      .mockResolvedValueOnce(
        page({ rawCount: 0, serverIds: [], newIdCount: 0, hasMore: false }),
      );

    const renderer = await renderScreen();
    await act(async () => {
      await flatList(renderer).props.onEndReached();
    });
    mockReconcileThreadReplies.mockClear();

    await act(async () => {
      await flatList(renderer).props.refreshControl.props.onRefresh();
    });
    await act(async () => {
      await flatList(renderer).props.onEndReached();
    });

    expect(mockReconcileThreadReplies).not.toHaveBeenCalled();
  });

  it('sets NO maintainVisibleContentPosition (it would scroll the OP away)', async () => {
    // RN 0.82.1's VirtualizedList adds +1 to minIndexForVisible when a
    // ListHeaderComponent exists, so even minIndexForVisible: 0 anchors on the
    // first reply rather than offset 0. ThreadHeader grows after first layout
    // (LinkPreviewCard/MediaGallery), which then pushes the original post off
    // screen on open. Deferred to a device-verified change (#821 PR review).
    const renderer = await renderScreen();
    expect(flatList(renderer).props.maintainVisibleContentPosition).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Jump, collapse and post-send landing (#821 PR2)
//
// REAL TIMERS, like the rest of this file: renderScreen's flush helper awaits a
// setTimeout(0), so fake timers deadlock it. That means the 2s highlight clear
// and the 3s focus windows are never reached here — they belong to
// useReplyFocus.test.tsx, which owns the timing contract.
// ---------------------------------------------------------------------------

/** Spy on the imperative scroll the focus hook drives through the list ref. */
function spyOnScrollToIndex(): jest.SpyInstance {
  const { FlatList } = require('react-native');
  return jest
    .spyOn(FlatList.prototype, 'scrollToIndex')
    .mockImplementation(() => {});
}

/** The pressable node for a testID (TouchableOpacity spreads props downward). */
function pressable(renderer: ReactTestRenderer, testID: string): ReactTestInstance {
  const tagged = renderer.root.findAll((n) => n.props.testID === testID, { deep: true });
  const pressables = tagged.filter((n) => typeof n.props.onPress === 'function');
  expect(pressables.length).toBeGreaterThan(0);
  return pressables[0];
}

describe('ThreadDetailScreen — jump to parent (#821)', () => {
  afterEach(resetThreadsStore);

  it("scrolls to the parent's CURRENT index when the context line is pressed", async () => {
    const scrollToIndex = spyOnScrollToIndex();
    try {
      // Rows render as A, A1, B — so A sits at index 0 and A1's jump must
      // target 0, not the store position of its parent.
      mockThreadsStore(
        {
          A: makeReply('A', null, now - 3000),
          B: makeReply('B', null, now - 2000),
          A1: makeReply('A1', 'A', now - 1000),
        },
        ['A', 'B', 'A1'],
      );
      const renderer = await renderScreen();
      expect(listData(renderer).map((r) => r.reply.id)).toEqual(['A', 'A1', 'B']);

      scrollToIndex.mockClear();
      await act(async () => {
        pressable(renderer, 'reply-item-A1-parent-jump').props.onPress();
      });

      expect(scrollToIndex).toHaveBeenCalledWith(
        expect.objectContaining({ index: 0, viewPosition: 0.3 }),
      );
      // ...and the parent is highlighted, via the primitive extraData key.
      expect(flatList(renderer).props.extraData).toBe('A|');
    } finally {
      scrollToIndex.mockRestore();
    }
  });

  it('offers no jump control on an orphan row — there is nowhere to go', async () => {
    mockThreadsStore({ X: makeReply('X', 'unloaded-parent', now - 1000) }, ['X']);
    const renderer = await renderScreen();
    expect(
      renderer.root.findAll((n) => n.props.testID === 'reply-item-X-parent-jump'),
    ).toHaveLength(0);
  });
});

describe('ThreadDetailScreen — collapse (#821)', () => {
  afterEach(resetThreadsStore);

  it('hides the subtree and switches the toggle to "[+] N"', async () => {
    mockThreadsStore(
      {
        A: makeReply('A', null, now - 4000),
        A1: makeReply('A1', 'A', now - 3000),
        A2: makeReply('A2', 'A1', now - 2000),
        B: makeReply('B', null, now - 1000),
      },
      ['A', 'A1', 'A2', 'B'],
    );
    const renderer = await renderScreen();
    expect(listData(renderer).map((r) => r.reply.id)).toEqual(['A', 'A1', 'A2', 'B']);

    await act(async () => {
      pressable(renderer, 'reply-item-A-collapse-toggle').props.onPress();
    });

    // The whole contiguous subtree goes, and the siblings stay.
    expect(listData(renderer).map((r) => r.reply.id)).toEqual(['A', 'B']);
    const toggle = pressable(renderer, 'reply-item-A-collapse-toggle');
    expect(toggle.props.accessibilityState).toEqual({ expanded: false });
    expect(toggle.props.accessibilityLabel).toBe('Show 2 replies to user-2');
    expect(flatList(renderer).props.extraData).toBe('|A');

    // ...and expanding again restores them.
    await act(async () => {
      pressable(renderer, 'reply-item-A-collapse-toggle').props.onPress();
    });
    expect(listData(renderer).map((r) => r.reply.id)).toEqual(['A', 'A1', 'A2', 'B']);
    expect(flatList(renderer).props.extraData).toBe('|');
  });

  it('offers no toggle on a leaf row', async () => {
    mockThreadsStore({ A: makeReply('A', null, now - 1000) }, ['A']);
    const renderer = await renderScreen();
    expect(
      renderer.root.findAll((n) => n.props.testID === 'reply-item-A-collapse-toggle'),
    ).toHaveLength(0);
  });
});

describe('ThreadDetailScreen — landing after send (#821)', () => {
  afterEach(resetThreadsStore);

  it('focuses the CONFIRMED reply id once the row is in the list', async () => {
    const scrollToIndex = spyOnScrollToIndex();
    try {
      // The store already carries the confirmed row (postReply resolves with
      // 'reply-new', and the real service inserts it before returning).
      mockThreadsStore(
        {
          A: makeReply('A', null, now - 3000),
          'reply-new': makeReply('reply-new', null, now - 1000, 'user-1'),
        },
        ['A', 'reply-new'],
      );
      const renderer = await renderScreen();
      scrollToIndex.mockClear();

      const input = renderer.root.findAll((n) => n.props.testID === 'reply-input');
      await act(async () => {
        input[0].props.onChangeText('hello');
      });
      const sendBtn = renderer.root.findAll((n) => n.props.testID === 'send-button');
      await act(async () => {
        sendBtn[0].props.onPress();
      });
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });

      expect(mockPostReply).toHaveBeenCalled();
      expect(scrollToIndex).toHaveBeenCalledWith(
        expect.objectContaining({ index: 1, viewPosition: 0.3 }),
      );
      expect(flatList(renderer).props.extraData).toBe('reply-new|');
    } finally {
      scrollToIndex.mockRestore();
    }
  });

  it('requests no landing when the send fails', async () => {
    const scrollToIndex = spyOnScrollToIndex();
    try {
      mockThreadsStore({ A: makeReply('A', null, now - 3000) }, ['A']);
      mockPostReply.mockRejectedValueOnce(new ValidationError(400, 'nope'));
      const renderer = await renderScreen();
      scrollToIndex.mockClear();

      const input = renderer.root.findAll((n) => n.props.testID === 'reply-input');
      await act(async () => {
        input[0].props.onChangeText('hello');
      });
      const sendBtn = renderer.root.findAll((n) => n.props.testID === 'send-button');
      await act(async () => {
        sendBtn[0].props.onPress();
      });
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });

      expect(scrollToIndex).not.toHaveBeenCalled();
      expect(flatList(renderer).props.extraData).toBe('|');
    } finally {
      scrollToIndex.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Deep-link focus via route params (#843 review)
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — targetReplyId deep link (#821)', () => {
  afterEach(resetThreadsStore);

  beforeEach(() => {
    mockThreadsStore(
      {
        A: makeReply('A', null, now - 4000),
        A1: makeReply('A1', 'A', now - 3000),
        A2: makeReply('A2', 'A1', now - 2000),
        B: makeReply('B', null, now - 1000),
      },
      ['A', 'A1', 'A2', 'B'],
    );
  });

  it('scrolls to and highlights the reply named in the route params', async () => {
    const scrollToIndex = spyOnScrollToIndex();
    try {
      const renderer = await renderScreen({ targetReplyId: 'B' });
      // Rows are A, A1, A2, B — the target is the LAST row, index 3.
      expect(scrollToIndex).toHaveBeenCalledWith(
        expect.objectContaining({ index: 3, viewPosition: 0.3 }),
      );
      expect(flatList(renderer).props.extraData).toBe('B|');
    } finally {
      scrollToIndex.mockRestore();
    }
  });

  it('focuses again when a second notification names a different reply', async () => {
    const scrollToIndex = spyOnScrollToIndex();
    try {
      const renderer = await renderScreen({ targetReplyId: 'B' });
      scrollToIndex.mockClear();

      // A params-in-place navigate: the screen never unmounts, so the
      // idempotency guard has to be keyed on the param VALUE, not on a
      // one-shot boolean.
      await updateScreen(renderer, { targetReplyId: 'A1' });

      expect(scrollToIndex).toHaveBeenCalledWith(
        expect.objectContaining({ index: 1, viewPosition: 0.3 }),
      );
      expect(flatList(renderer).props.extraData).toBe('A1|');
    } finally {
      scrollToIndex.mockRestore();
    }
  });

  it('expands a collapsed ancestor so the target can be focused', async () => {
    const scrollToIndex = spyOnScrollToIndex();
    try {
      const renderer = await renderScreen();

      // Collapse A: A1 and A2 leave the list entirely.
      await act(async () => {
        pressable(renderer, 'reply-item-A-collapse-toggle').props.onPress();
      });
      expect(listData(renderer).map((r) => r.reply.id)).toEqual(['A', 'B']);
      scrollToIndex.mockClear();

      // Deep link into the collapsed branch.
      await updateScreen(renderer, { targetReplyId: 'A2' });

      expect(listData(renderer).map((r) => r.reply.id)).toEqual(['A', 'A1', 'A2', 'B']);
      expect(scrollToIndex).toHaveBeenCalledTimes(1);
      expect(scrollToIndex).toHaveBeenCalledWith(
        expect.objectContaining({ index: 2, viewPosition: 0.3 }),
      );
      expect(flatList(renderer).props.extraData).toBe('A2|');
    } finally {
      scrollToIndex.mockRestore();
    }
  });

  it('cancels the focus as soon as the user starts dragging', async () => {
    const renderer = await renderScreen({ targetReplyId: 'B' });
    expect(flatList(renderer).props.extraData).toBe('B|');

    await act(async () => {
      flatList(renderer).props.onScrollBeginDrag();
    });
    expect(flatList(renderer).props.extraData).toBe('|');
  });
});

// ---------------------------------------------------------------------------
// Pagination when rows can't render (#843 review)
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — pagination under a collapse (#821)', () => {
  afterEach(resetThreadsStore);

  beforeEach(() => {
    mockThreadsStore(
      {
        A: makeReply('A', null, now - 3000),
        A1: makeReply('A1', 'A', now - 2000),
      },
      ['A', 'A1'],
    );
    mockLoadReplies.mockResolvedValue(
      page({ rawCount: 2, serverIds: ['s1', 's2'], newIdCount: 2, hasMore: true }),
    );
  });

  it('stops after one page while nothing is filtered out', async () => {
    const renderer = await renderScreen();
    mockLoadReplies.mockClear();
    await act(async () => {
      await flatList(renderer).props.onEndReached();
    });
    // New ids arrived and nothing can be hiding them, so the content grew and
    // onEndReached will fire again on its own.
    expect(mockLoadReplies).toHaveBeenCalledTimes(1);
  });

  it('keeps paging to the cap when a collapse can be swallowing the new rows', async () => {
    const renderer = await renderScreen();
    await act(async () => {
      pressable(renderer, 'reply-item-A-collapse-toggle').props.onPress();
    });
    mockLoadReplies.mockClear();

    await act(async () => {
      await flatList(renderer).props.onEndReached();
    });

    // newIdCount > 0 every time, but rows landing inside the collapsed subtree
    // add no rendered content, so onEndReached would never re-fire. The loop
    // runs to MAX_FOLLOW_UP_PAGES instead of stalling.
    expect(mockLoadReplies).toHaveBeenCalledTimes(5);
  });

  it('keeps paging to the cap when a block can be swallowing the new rows', async () => {
    mockBlockedSet = new Set(['someone-blocked']);
    const renderer = await renderScreen();
    mockLoadReplies.mockClear();

    await act(async () => {
      await flatList(renderer).props.onEndReached();
    });

    expect(mockLoadReplies).toHaveBeenCalledTimes(5);
  });
});

// ---------------------------------------------------------------------------
// Params-in-place thread switch (#843 review)
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — thread switch resets focus state (#821)', () => {
  afterEach(resetThreadsStore);

  it('drops collapse state, the consumed deep link and any in-flight focus', async () => {
    mockThreadsStore(
      {
        A: makeReply('A', null, now - 3000),
        A1: makeReply('A1', 'A', now - 2000),
      },
      ['A', 'A1'],
    );
    const renderer = await renderScreen({ targetReplyId: 'A1' });
    await act(async () => {
      pressable(renderer, 'reply-item-A-collapse-toggle').props.onPress();
    });
    expect(listData(renderer).map((r) => r.reply.id)).toEqual(['A']);
    // Deep-link highlight on A1 (still inside its 2s window, real timers) plus
    // the collapsed id — both are thread-1 state.
    expect(flatList(renderer).props.extraData).toBe('A1|A');

    // Same screen instance, different thread: none of that state belongs to
    // the new thread.
    await act(async () => {
      renderer.update(
        React.createElement(
          ThemeProvider,
          { colorSchemeOverride: 'light' },
          React.createElement(ThreadDetailScreen, {
            navigation: mockNavigation as unknown as React.ComponentProps<typeof ThreadDetailScreen>['navigation'],
            route: {
              ...mockRoute,
              params: { threadId: 'thread-2', threadTitle: 'Other' },
            } as unknown as React.ComponentProps<typeof ThreadDetailScreen>['route'],
          }),
        ),
      );
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(flatList(renderer).props.extraData).toBe('|');
  });
});

// ---------------------------------------------------------------------------
// Blocked DM peer (#908)
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — blocked DM peer', () => {
  // Installed per test, NOT in the describe body: `jest.spyOn` hands back the
  // existing mock when the property is already spied, so an earlier describe's
  // `mockRestore()` in its afterEach would uninstall a body-level spy.
  let alertSpy: jest.SpyInstance;
  const mockCaptureException = Sentry.captureException as unknown as jest.Mock;

  const oneImage = [
    {
      uri: 'file:///photo1.jpg',
      type: 'image/jpeg',
      fileName: 'photo1.jpg',
      fileSize: 100,
      width: 50,
      height: 50,
    },
  ];

  const peerReply = {
    id: 'reply-1',
    threadId: 'thread-1',
    authorId: 'u-bob',
    authorUsername: 'bob',
    body: 'peer reply',
    parentReplyId: null,
    depth: 0,
    createdAt: now - 1800000,
    updatedAt: now - 1800000,
    syncStatus: 'synced' as const,
  };

  function seedThread(): void {
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    storesMock.useThreads.mockReturnValue({
      threads: { 'thread-1': fakeThread },
      threadIdsByConversation: { 'group-1': ['thread-1'] },
      replies: { 'reply-1': peerReply },
      replyIdsByThread: { 'thread-1': ['reply-1'] },
      activeThreadId: 'thread-1',
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
  }

  /** Make 'group-1' a DM with `u-bob` as the peer. */
  function makeDm(): void {
    mockConversations = { 'group-1': { type: 'direct', peerUserId: 'u-bob', name: 'bob' } };
  }

  function blockPeer(): void {
    mockBlockedUserIds = ['u-bob'];
  }

  function find(renderer: ReactTestRenderer, testID: string): ReactTestInstance[] {
    return renderer.root.findAll((node) => node.props.testID === testID);
  }

  /** Re-render in place, which is what a store write does to this screen. */
  async function rerender(renderer: ReactTestRenderer): Promise<void> {
    await act(async () => {
      renderer.update(screenElement());
    });
  }

  beforeEach(() => {
    alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    seedThread();
  });

  afterEach(() => {
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    storesMock.useThreads.mockReturnValue({
      threads: {},
      threadIdsByConversation: {},
      replies: {},
      replyIdsByThread: {},
      activeThreadId: null,
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
    alertSpy.mockRestore();
    mockSelectedMedia = [];
  });

  it('renders the notice inside the composer region instead of the input row', async () => {
    makeDm();
    blockPeer();

    const renderer = await renderScreen();

    const composer = find(renderer, 'reply-composer');
    expect(composer.length).toBeGreaterThan(0);
    expect(
      composer[0].findAll((node) => node.props.testID === 'blocked-peer-notice').length,
    ).toBeGreaterThan(0);
    expect(find(renderer, 'reply-input').length).toBe(0);
    expect(find(renderer, 'send-button').length).toBe(0);
  });

  it('keeps the upload bar, its cancel X and the media strip mounted mid-upload', async () => {
    makeDm();
    mockSelectedMedia = oneImage;
    let capturedOnProgress: ((e: BatchUploadProgressEvent) => void) | undefined;
    mockUploadMediaBatch.mockImplementation(
      (
        _items: unknown,
        _groupId: unknown,
        opts: { signal: AbortSignal; onProgress: (e: BatchUploadProgressEvent) => void },
      ) => {
        capturedOnProgress = opts.onProgress;
        return new Promise(() => {});
      },
    );

    const renderer = await renderScreen();
    await act(async () => {
      find(renderer, 'reply-input')[0].props.onChangeText('hello');
    });
    await act(async () => {
      find(renderer, 'send-button')[0].props.onPress();
    });
    await act(async () => {
      capturedOnProgress!({
        fraction: 0.5,
        phase: 'uploading',
        bytesSent: 1024,
        totalBytes: 2048,
        itemIndex: 0,
        itemCount: 1,
      });
    });

    blockPeer();
    await rerender(renderer);

    expect(find(renderer, 'blocked-peer-notice').length).toBeGreaterThan(0);
    expect(find(renderer, 'upload-progress').length).toBeGreaterThan(0);
    // The bar and its cancel X survive the swap — that is the #722/#724b
    // invariant. The X reads `disabled` here only because the transition
    // effect already auto-cancelled this upload; ReplyComposer.test covers
    // its tappability for the blocked-with-live-upload case.
    expect(find(renderer, 'upload-cancel-button').length).toBeGreaterThan(0);
    expect(find(renderer, 'mock-media-strip').length).toBeGreaterThan(0);
  });

  it('clears the reply target and cancels the in-flight upload on the block transition', async () => {
    makeDm();
    mockSelectedMedia = oneImage;
    let capturedSignal: AbortSignal | undefined;
    mockUploadMediaBatch.mockImplementation(
      (_items: unknown, _groupId: unknown, opts: { signal: AbortSignal }) => {
        capturedSignal = opts.signal;
        return new Promise(() => {});
      },
    );

    const renderer = await renderScreen();

    // Arm a reply target through the row's own callback.
    const row = renderer.root.findAll((node) => typeof node.props.onReplyPress === 'function');
    await act(async () => {
      row[0].props.onReplyPress('reply-1', 'bob', 0);
    });
    expect(find(renderer, 'reply-context').length).toBeGreaterThan(0);

    await act(async () => {
      find(renderer, 'reply-input')[0].props.onChangeText('hello');
    });
    await act(async () => {
      find(renderer, 'send-button')[0].props.onPress();
    });
    expect(capturedSignal!.aborted).toBe(false);

    blockPeer();
    await rerender(renderer);

    // The chip is gone (it is also not rendered while blocked) and the upload
    // took the existing silent cancellation path.
    expect(find(renderer, 'reply-context').length).toBe(0);
    expect(capturedSignal!.aborted).toBe(true);
  });

  it('does not re-cancel when an unrelated store write churns the blocked object', async () => {
    makeDm();
    mockSelectedMedia = oneImage;
    let abortCount = 0;
    mockUploadMediaBatch.mockImplementation(
      (_items: unknown, _groupId: unknown, opts: { signal: AbortSignal }) => {
        opts.signal.addEventListener('abort', () => {
          abortCount++;
        });
        return new Promise(() => {});
      },
    );

    const renderer = await renderScreen();
    await act(async () => {
      find(renderer, 'reply-input')[0].props.onChangeText('hello');
    });
    await act(async () => {
      find(renderer, 'send-button')[0].props.onPress();
    });

    blockPeer();
    await rerender(renderer);
    expect(abortCount).toBe(1);

    // A contacts write: the derived object is rebuilt, the latch swallows it.
    mockContacts = { 'u-other': { id: 'u-other', username: 'carol', conversationIds: [] } };
    await rerender(renderer);
    expect(abortCount).toBe(1);
  });

  it('dismisses the keyboard on the false -> true block transition', async () => {
    const dismissSpy = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {});
    try {
      makeDm();
      const renderer = await renderScreen();
      expect(dismissSpy).not.toHaveBeenCalled();

      blockPeer();
      await rerender(renderer);

      // `keyboardShouldPersistTaps="handled"` means the input can still hold
      // focus when the block lands, and the input row unmounts under the
      // keyboard — Android does not guarantee it drops on its own.
      expect(dismissSpy).toHaveBeenCalledTimes(1);
    } finally {
      dismissSpy.mockRestore();
    }
  });

  it('announces the block exactly once, however many renders follow', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      makeDm();
      const renderer = await renderScreen();
      expect(announceSpy).not.toHaveBeenCalled();

      blockPeer();
      await rerender(renderer);
      expect(announceSpy).toHaveBeenCalledTimes(1);
      expect(announceSpy).toHaveBeenCalledWith('You blocked @bob. Sending is turned off.');

      // Three more committed renders while still blocked, including the
      // contacts write that rebuilds the derived object and a label change.
      // The `wasBlockedRef` latch has to swallow all of them — without it
      // VoiceOver repeats the sentence on every unrelated store write.
      await rerender(renderer);
      mockContacts = { 'u-other': { id: 'u-other', username: 'carol', conversationIds: [] } };
      await rerender(renderer);
      mockContacts = { 'u-bob': { id: 'u-bob', username: 'robert', conversationIds: ['group-1'] } };
      await rerender(renderer);

      expect(announceSpy).toHaveBeenCalledTimes(1);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('re-announces after an unblock and a re-block', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      makeDm();
      const renderer = await renderScreen();
      blockPeer();
      await rerender(renderer);
      mockBlockedUserIds = [];
      await rerender(renderer);
      blockPeer();
      await rerender(renderer);

      // The latch resets on true -> false, so the second block is a real edge.
      expect(announceSpy).toHaveBeenCalledTimes(2);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('skips the announcement while unfocused but still runs the screen resets', async () => {
    // ThreadDetail, ChatDetail and the composer can all be mounted on the same
    // stack. Only the focused one speaks — but every one of them still has to
    // drop its reply chip, its keyboard and its in-flight upload.
    mockIsFocused = false;
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const dismissSpy = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {});
    try {
      makeDm();
      mockSelectedMedia = oneImage;
      let capturedSignal: AbortSignal | undefined;
      mockUploadMediaBatch.mockImplementation(
        (_items: unknown, _groupId: unknown, opts: { signal: AbortSignal }) => {
          capturedSignal = opts.signal;
          return new Promise(() => {});
        },
      );

      const renderer = await renderScreen();
      const row = renderer.root.findAll((node) => typeof node.props.onReplyPress === 'function');
      await act(async () => {
        row[0].props.onReplyPress('reply-1', 'bob', 0);
      });
      expect(find(renderer, 'reply-context').length).toBeGreaterThan(0);
      await act(async () => {
        find(renderer, 'reply-input')[0].props.onChangeText('hello');
      });
      await act(async () => {
        find(renderer, 'send-button')[0].props.onPress();
      });
      expect(capturedSignal!.aborted).toBe(false);

      blockPeer();
      await rerender(renderer);

      expect(announceSpy).not.toHaveBeenCalled();
      // The resets are NOT focus-gated.
      expect(find(renderer, 'reply-context').length).toBe(0);
      expect(capturedSignal!.aborted).toBe(true);
      expect(dismissSpy).toHaveBeenCalled();
    } finally {
      announceSpy.mockRestore();
      dismissSpy.mockRestore();
    }
  });

  it('starts no upload and posts no reply from a press queued before the block', async () => {
    // The block lands between the press and the handler running, so the
    // composer still holds the pre-block render: the input row and the Send
    // button are both on screen and the closure believes it may send. Only
    // `handleSend`'s imperative `getBlockedDmPeer` read can refuse here.
    makeDm();
    mockSelectedMedia = oneImage;
    const renderer = await renderScreen();
    await act(async () => {
      find(renderer, 'reply-input')[0].props.onChangeText('hello');
    });

    blockPeer();
    await act(async () => {
      find(renderer, 'send-button')[0].props.onPress();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(mockUploadMediaBatch).not.toHaveBeenCalled();
    expect(mockPostReply).not.toHaveBeenCalled();

    // Positive control on the SAME renderer and the SAME button: with the
    // block lifted, that press does go through — so the zero counts above are
    // the guard's doing and not a broken press.
    mockBlockedUserIds = [];
    await act(async () => {
      find(renderer, 'send-button')[0].props.onPress();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(mockUploadMediaBatch).toHaveBeenCalledTimes(1);
    expect(mockPostReply).toHaveBeenCalledTimes(1);
  });

  it('makes the reply arrows a no-op while blocked', async () => {
    makeDm();
    blockPeer();

    const renderer = await renderScreen();
    const row = renderer.root.findAll((node) => typeof node.props.onReplyPress === 'function');
    expect(row.length).toBeGreaterThan(0);

    await act(async () => {
      row[0].props.onReplyPress('reply-1', 'bob', 0);
    });

    // No chip, and nothing to unblock-surprise the user with afterwards.
    expect(find(renderer, 'reply-context').length).toBe(0);
    mockBlockedUserIds = [];
    await rerender(renderer);
    expect(find(renderer, 'reply-context').length).toBe(0);
  });

  it('shows the blocked Alert and reports nothing when postReply refuses', async () => {
    makeDm();
    const err = new Error('You blocked this person.');
    err.name = 'BlockedRecipientError';
    mockPostReply.mockRejectedValue(err);

    const renderer = await renderScreen();
    await act(async () => {
      find(renderer, 'reply-input')[0].props.onChangeText('hello');
    });
    await act(async () => {
      find(renderer, 'send-button')[0].props.onPress();
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy.mock.calls[0][0]).toBe('Not Sent');
    expect(String(alertSpy.mock.calls[0][1])).toContain('Not sent —');
    // (The old `not.toBe('Reply Failed')` line lived here. It could never
    // fail: the two assertions above already pin the title to 'Not Sent' and
    // the call count to one.)
    // R3-3: a deliberate client refusal is not a failure, so nothing is
    // captured and the peer id never reaches Sentry.
    expect(mockCaptureException).not.toHaveBeenCalled();
    // The draft survives.
    expect(find(renderer, 'reply-input')[0].props.value).toBe('hello');
  });

  it('leaves an orbit thread untouched even when a member is blocked', async () => {
    mockConversations = { 'group-1': { type: 'group', name: 'Family' } };
    mockContacts = { 'u-bob': { id: 'u-bob', username: 'bob', conversationIds: ['group-1'] } };
    blockPeer();

    const renderer = await renderScreen();

    expect(find(renderer, 'blocked-peer-notice').length).toBe(0);
    expect(find(renderer, 'reply-input').length).toBeGreaterThan(0);
    expect(find(renderer, 'send-button').length).toBeGreaterThan(0);
  });

  it('resolves the peer from contacts when the DM row has no peerUserId', async () => {
    mockConversations = { 'group-1': { type: 'direct', name: 'bob' } };
    mockContacts = { 'u-bob': { id: 'u-bob', username: 'bob', conversationIds: ['group-1'] } };
    blockPeer();

    const renderer = await renderScreen();

    expect(find(renderer, 'blocked-peer-notice').length).toBeGreaterThan(0);
    expect(find(renderer, 'reply-input').length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Group-key failures (#912)
//
// In THIS suite, not a new file, so the cases inherit the #731 warm-up above.
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — group key (#912)', () => {
  const mockCaptureException = Sentry.captureException as unknown as jest.Mock;

  // The exact strings the user sees, pinned as literals (not imported from
  // utils/errorMessages) so a wording change shows up as a diff here.
  const RESENDING =
    "This conversation's encryption key is being re-sent by another member. Please try again in a moment.";
  const UNREADABLE =
    "This device can't open this conversation's encryption key. Another member needs to open Orbital to re-send it.";
  const RETRY_LATER =
    "Couldn't recover this conversation's encryption key right now. Please try again in a few minutes.";
  const DEVICE_KEY =
    "This device's encryption keys need to be restored before this conversation can be opened.";
  const GENERIC_REPLY_FAILURE = 'Failed to send your reply. Please try again.';

  let alertSpy: jest.SpyInstance;

  /** `contentCrypto.PendingWrapError`: only the `name` is load-bearing. */
  function pendingWrap(): Error {
    const e = new Error('Group key not yet available (pending wrap)');
    e.name = 'PendingWrapError';
    return e;
  }

  /**
   * `crypto/groupKeyErrors.GroupKeyUnwrapError` — built by hand rather than
   * imported, for the same reason the screen matches on `name`: the class is
   * not reachable from a suite that factory-mocks the service modules.
   */
  function unwrapFailure(selfHeal: string): Error {
    const e = new Error(`Group key unwrap failed: recipient_mismatch / ${selfHeal}`);
    e.name = 'GroupKeyUnwrapError';
    (e as unknown as { selfHeal: string }).selfHeal = selfHeal;
    return e;
  }

  function find(renderer: ReactTestRenderer, testID: string): ReactTestInstance[] {
    return renderer.root.findAll((node) => node.props.testID === testID);
  }

  /** Every rendered string in the tree. */
  function texts(renderer: ReactTestRenderer): string[] {
    return renderer.root
      .findAllByType('Text' as unknown as React.ComponentType)
      .map((node) => node.props.children)
      .filter((c): c is string => typeof c === 'string');
  }

  function seedThread(): void {
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    storesMock.useThreads.mockReturnValue({
      threads: { 'thread-1': fakeThread },
      threadIdsByConversation: { 'group-1': ['thread-1'] },
      replies: {},
      replyIdsByThread: {},
      activeThreadId: 'thread-1',
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
  }

  /** Re-render in place, which is what a store write does to this screen. */
  async function rerender(renderer: ReactTestRenderer): Promise<void> {
    await act(async () => {
      renderer.update(screenElement());
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }

  beforeEach(() => {
    alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  });

  afterEach(() => {
    alertSpy.mockRestore();
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    storesMock.useThreads.mockReturnValue({
      threads: {},
      threadIdsByConversation: {},
      replies: {},
      replyIdsByThread: {},
      activeThreadId: null,
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
  });

  // --- the reply composer ---

  async function sendReply(renderer: ReactTestRenderer): Promise<void> {
    await act(async () => {
      renderer.root
        .findAll((node) => node.props.testID === 'reply-input')[0]
        .props.onChangeText('hello');
    });
    await act(async () => {
      renderer.root
        .findAll((node) => node.props.testID === 'send-button')[0]
        .props.onPress();
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }

  it('shows the RESENDING copy and reports nothing when the reply hits a pending wrap', async () => {
    seedThread();
    mockPostReply.mockRejectedValue(pendingWrap());

    const renderer = await renderScreen();
    await sendReply(renderer);

    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith('Not Sent Yet', RESENDING);
    // Never the generic retry prompt — the D5 regression this test exists for.
    expect(alertSpy).not.toHaveBeenCalledWith('Reply Failed', GENERIC_REPLY_FAILURE);
    // The budgeted group-key reporter is the only emitter: captureUploadFailure
    // (which forwards to Sentry) must not run.
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it.each([
    ['refused', UNREADABLE, 'Not Sent'],
    ['failed', RETRY_LATER, 'Not Sent'],
    ['identity_mismatch', DEVICE_KEY, 'Device Key Problem'],
  ])('routes a %s unwrap failure to its own copy, with no capture', async (outcome, message, title) => {
    seedThread();
    mockPostReply.mockRejectedValue(unwrapFailure(outcome));

    const renderer = await renderScreen();
    await sendReply(renderer);

    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith(title, message);
    expect(alertSpy).not.toHaveBeenCalledWith('Reply Failed', GENERIC_REPLY_FAILURE);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  // --- the read surface ---

  it('shows the pending banner instead of the empty-replies state', async () => {
    mockLoadThread.mockRejectedValue(pendingWrap());

    const renderer = await renderScreen();

    // >0, not ===1: findAll matches the composite AND its host View.
    expect(find(renderer, 'group-key-pending-banner').length).toBeGreaterThan(0);
    const rendered = texts(renderer);
    expect(rendered).toContain('Re-sending encryption key…');
    // Neither lie: not "could not load", not "be the first to reply".
    expect(rendered).not.toContain('Could not load thread');
    expect(rendered).not.toContain('Be the first to reply');
  });

  it('shows the outcome copy instead of the generic load error', async () => {
    mockLoadThread.mockRejectedValue(unwrapFailure('refused'));

    const renderer = await renderScreen();

    expect(find(renderer, 'group-key-failure-notice').length).toBeGreaterThan(0);
    const rendered = texts(renderer);
    expect(rendered).toContain(UNREADABLE);
    expect(rendered).not.toContain('Could not load thread');
    expect(find(renderer, 'group-key-pending-banner').length).toBe(0);
  });

  it('keeps the generic load error for a failure that is not a key failure', async () => {
    mockLoadThread.mockRejectedValue(new Error('network down'));

    const renderer = await renderScreen();

    expect(texts(renderer)).toContain('Could not load thread');
    expect(find(renderer, 'group-key-pending-banner').length).toBe(0);
    expect(find(renderer, 'group-key-failure-notice').length).toBe(0);
  });

  it('reloads and clears the banner when the generation is bumped (D11)', async () => {
    mockLoadThread.mockRejectedValue(pendingWrap());

    const renderer = await renderScreen();
    // >0, not ===1: findAll matches the composite AND its host View.
    expect(find(renderer, 'group-key-pending-banner').length).toBeGreaterThan(0);
    expect(mockLoadThread).toHaveBeenCalledTimes(1);

    // The heal lands: handleWrappedKeyDelivered fetched the delivered key and
    // bumped the counter. The screen must re-fetch with NO re-entry (B2).
    mockLoadThread.mockResolvedValue(fakeThread);
    // Deliberately NOT seedThread(): it hands useThreads a fresh
    // `markThreadViewed` identity, which re-runs the mount effect and would
    // make a third fetch look like the heal reload.
    mockKeyGenerations = { 'group-1': 1 };
    await rerender(renderer);

    expect(mockLoadThread).toHaveBeenCalledTimes(2);
    expect(find(renderer, 'group-key-pending-banner').length).toBe(0);
  });

  it('does not re-fetch while the generation is unchanged', async () => {
    seedThread();

    const renderer = await renderScreen();
    expect(mockLoadThread).toHaveBeenCalledTimes(1);

    await rerender(renderer);

    // A plain re-render (any store write) must not re-run the load.
    expect(mockLoadThread).toHaveBeenCalledTimes(1);
  });

  /**
   * `useThreads` value whose EFFECT-RELEVANT callbacks keep one identity
   * across calls. The mount effect depends on `markThreadViewed`, so handing
   * it a fresh `jest.fn()` re-runs that effect and re-fetches — which would
   * mask the very double fetch the case below exists to catch.
   */
  const stableMarkThreadViewed = jest.fn();
  function setThreadRow(present: boolean): void {
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    storesMock.useThreads.mockReturnValue({
      threads: present ? { 'thread-1': fakeThread } : {},
      threadIdsByConversation: present ? { 'group-1': ['thread-1'] } : {},
      replies: {},
      replyIdsByThread: {},
      activeThreadId: present ? 'thread-1' : null,
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: stableMarkThreadViewed,
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
  }

  // A push deep link mounts with no thread row, so the generation is read as
  // the cross-group TOTAL; when the load lands and the row appears, the basis
  // flips to this group's own count. That flip is a change of units, not a
  // delivery, and taking it for one fetched the thread twice.
  it('does not re-fetch when the generation basis flips to this group', async () => {
    // A sibling group healed earlier this session: the total is non-zero.
    mockKeyGenerations = { 'group-other': 3 };
    setThreadRow(false);

    const renderer = await renderScreen();
    expect(mockLoadThread).toHaveBeenCalledTimes(1);

    setThreadRow(true);
    await rerender(renderer);

    expect(mockLoadThread).toHaveBeenCalledTimes(1);

    // Not by switching the mechanism off: a real delivery for THIS group,
    // under the same scope, still reloads.
    mockKeyGenerations = { 'group-other': 3, 'group-1': 1 };
    await rerender(renderer);

    expect(mockLoadThread).toHaveBeenCalledTimes(2);
  });

  // With no thread row there is no list, no header and no footer, so the body
  // was BLANK under the one-line banner — which reads as a load that gave up.
  it('explains the pending state instead of leaving the body blank', async () => {
    mockLoadThread.mockRejectedValue(pendingWrap());

    const renderer = await renderScreen();

    expect(find(renderer, 'group-key-pending-notice').length).toBeGreaterThan(0);
    expect(texts(renderer)).toContain(RESENDING);
  });

  // `handleSend` returns silently with no thread row, so Send took the press
  // and did nothing. The text stays in the box: it has to survive the wait.
  it('holds Send down while there is no thread to reply to', async () => {
    mockLoadThread.mockRejectedValue(pendingWrap());

    const renderer = await renderScreen();
    await act(async () => {
      find(renderer, 'reply-input')[0].props.onChangeText('hello');
    });

    expect(find(renderer, 'send-button')[0].props.disabled).toBe(true);
    expect(find(renderer, 'reply-input')[0].props.value).toBe('hello');
  });

  it('leaves Send live once there is a thread row', async () => {
    seedThread();

    const renderer = await renderScreen();
    await act(async () => {
      find(renderer, 'reply-input')[0].props.onChangeText('hello');
    });

    expect(find(renderer, 'send-button')[0].props.disabled).toBe(false);
  });

  // A stale row from a previous session renders the list, so the body notice
  // above never shows — and the copy was dropped entirely.
  it('explains a terminal failure under a stale thread row', async () => {
    seedThread();
    mockLoadThread.mockRejectedValue(unwrapFailure('refused'));

    const renderer = await renderScreen();

    expect(find(renderer, 'group-key-failure-footer').length).toBeGreaterThan(0);
    const rendered = texts(renderer);
    expect(rendered).toContain(UNREADABLE);
    expect(rendered).not.toContain('Be the first to reply');
    // The stale content it explains is still on screen.
    expect(rendered).toContain(fakeThread.title);
  });

  // -------------------------------------------------------------------------
  // Pull-to-refresh (#940)
  //
  // The refresh used to swallow EVERY error, so a key verdict survived the
  // pull that was meant to re-classify it — most visibly after #938's 24h
  // bound turned a pending wrap into `stale_pending`, where the screen kept
  // promising a re-send that was never coming.
  //
  // The RefreshControl only exists on the LIST branch, so every case here
  // needs a thread row in the store; reply rows come with it, so a footer
  // assertion is about the key copy and never about "Be the first to reply".
  //
  // Rejections are queued with `*Once` only, and both service mocks are reset
  // to their resolved defaults afterwards: `jest.clearAllMocks()` in the global
  // beforeEach clears call history but NOT a leftover once-queue, so an
  // unconsumed rejection would surface inside the next test's load.
  //
  // REAL TIMERS, like the rest of this file (#731).
  // -------------------------------------------------------------------------

  describe('pull-to-refresh (#940)', () => {
    /** Thread + reply rows — the refresh control lives on the list branch. */
    function seedThreadWithReplies(): void {
      mockThreadsStore(
        {
          A: makeReply('A', null, now - 3000),
          A1: makeReply('A1', 'A', now - 2000),
        },
        ['A', 'A1'],
      );
    }

    /**
     * Fire the pull-to-refresh. The list node comes from this file's existing
     * `flatList()` helper, which is built on `root.find` — that THROWS on a
     * second match, so the single Animated.FlatList it returns is unambiguous.
     */
    async function refresh(renderer: ReactTestRenderer): Promise<void> {
      await flatList(renderer).props.refreshControl.props.onRefresh();
    }

    /** Flush the microtasks a settle queued, the way renderScreen does. */
    async function flush(): Promise<void> {
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
    }

    beforeEach(() => {
      seedThreadWithReplies();
    });

    afterEach(() => {
      mockLoadThread.mockReset();
      mockLoadReplies.mockReset();
      mockLoadThread.mockResolvedValue(fakeThread);
      mockLoadReplies.mockResolvedValue(page({}));
      resetThreadsStore();
    });

    // The #938 case itself: the wrap the banner was promising went past its
    // 24h bound, so the SAME dead key now raises `stale_pending`. The pull is
    // the only thing that can re-ask, so it has to be allowed to answer.
    it('replaces the pending banner with the failure footer when the refresh re-classifies the key', async () => {
      mockLoadThread.mockRejectedValueOnce(pendingWrap());

      const renderer = await renderScreen();
      expect(find(renderer, 'group-key-pending-banner').length).toBeGreaterThan(0);

      mockLoadThread.mockRejectedValueOnce(unwrapFailure('stale_pending'));
      await act(async () => {
        await refresh(renderer);
      });
      await flush();

      expect(find(renderer, 'group-key-pending-banner').length).toBe(0);
      expect(find(renderer, 'group-key-failure-footer').length).toBeGreaterThan(0);
      expect(texts(renderer)).toContain(UNREADABLE);
    });

    it('clears the pending banner on a refresh that succeeds', async () => {
      mockLoadThread.mockRejectedValueOnce(pendingWrap());

      const renderer = await renderScreen();
      expect(find(renderer, 'group-key-pending-banner').length).toBeGreaterThan(0);

      // Both service mocks keep their resolved defaults: the key opened.
      await act(async () => {
        await refresh(renderer);
      });
      await flush();

      expect(find(renderer, 'group-key-pending-banner').length).toBe(0);
      expect(find(renderer, 'group-key-failure-footer').length).toBe(0);
    });

    // A network blip must neither clear a key verdict nor claim to be one.
    // `applyKeyLoadError` returns false here and writes nothing, and the
    // refresh has no `error` text of its own — the stale rows stay.
    it('keeps the pending banner when the refresh fails for a non-key reason', async () => {
      mockLoadThread.mockRejectedValueOnce(pendingWrap());

      const renderer = await renderScreen();
      expect(find(renderer, 'group-key-pending-banner').length).toBeGreaterThan(0);

      mockLoadThread.mockRejectedValueOnce(new Error('network down'));
      await act(async () => {
        await refresh(renderer);
      });
      await flush();

      expect(find(renderer, 'group-key-pending-banner').length).toBeGreaterThan(0);
      expect(find(renderer, 'group-key-failure-footer').length).toBe(0);
      expect(texts(renderer)).not.toContain('Could not load thread');
    });

    // Only a `loadThread` rejection is a verdict about the key. `loadThread`
    // RESOLVING is proof the key opened, so the banner goes down — and the
    // replies error that follows is routed nowhere, even though it is an error
    // `applyKeyLoadError` would happily have turned into failure copy.
    it('clears the banner and renders no verdict when only the replies page fails', async () => {
      mockLoadThread.mockRejectedValueOnce(pendingWrap());

      const renderer = await renderScreen();
      expect(find(renderer, 'group-key-pending-banner').length).toBeGreaterThan(0);

      mockLoadReplies.mockRejectedValueOnce(unwrapFailure('stale_pending'));
      await act(async () => {
        await refresh(renderer);
      });
      await flush();

      expect(find(renderer, 'group-key-pending-banner').length).toBe(0);
      expect(find(renderer, 'group-key-failure-footer').length).toBe(0);
      expect(texts(renderer)).not.toContain(UNREADABLE);
    });

    // A refresh that loses its replies page must not cost the pass its
    // contiguity: `beginPaginationPass()` now runs AFTER the awaited
    // `loadReplies`, so a rejection leaves no empty pass behind and the next
    // `onEndReached` page can still reconcile. Opening the pass first set
    // `covered` back to 0, and the offset-2 page below then looked exactly
    // like the refresh high-water JUMP that is forbidden to delete rows.
    it('leaves the pagination pass able to reconcile after a refresh loses its replies page', async () => {
      mockLoadReplies.mockResolvedValueOnce(
        page({ rawCount: 2, serverIds: ['s1', 's2'], newIdCount: 2, hasMore: true }),
      );

      const renderer = await renderScreen();
      expect(mockReconcileThreadReplies).not.toHaveBeenCalled();

      mockLoadReplies.mockRejectedValueOnce(new Error('replies offline'));
      await act(async () => {
        await refresh(renderer);
      });
      await flush();

      mockLoadReplies.mockResolvedValueOnce(
        page({ rawCount: 1, serverIds: ['s3'], newIdCount: 1, hasMore: false }),
      );
      await act(async () => {
        await flatList(renderer).props.onEndReached();
      });

      expect(mockReconcileThreadReplies).toHaveBeenCalledTimes(1);
      const [threadIdArg, keepIds] = mockReconcileThreadReplies.mock.calls[0];
      expect(threadIdArg).toBe('thread-1');
      // Every raw id of the one pass that was never interrupted.
      expect([...(keepIds as Set<string>)]).toEqual(['s1', 's2', 's3']);
    });

    // A params-in-place navigate keeps this screen MOUNTED, so a refresh that
    // settles after the switch belongs to a thread that is no longer on
    // screen. Nothing it learned may be written, and thread A's own banner
    // goes with it (the resetKey this screen lacked before #940).
    it('writes nothing when a thread switch beats the refresh home', async () => {
      mockLoadThread.mockRejectedValueOnce(pendingWrap());

      const renderer = await renderScreen();
      expect(find(renderer, 'group-key-pending-banner').length).toBeGreaterThan(0);

      // Deferred so the switch lands while the refresh is still in flight.
      // `mockImplementationOnce` for the same reason every rejection here is
      // `*Once`: nothing can leak past this case.
      let rejectLoad!: (e: unknown) => void;
      mockLoadThread.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectLoad = reject;
          }),
      );
      let refreshDone!: Promise<void>;
      await act(async () => {
        refreshDone = refresh(renderer);
      });

      // Thread B's own load fails for a NON-key reason, which is the case that
      // used to last forever: the values clear only on a success, so without
      // the resetKey thread A's banner sat over thread B indefinitely.
      mockLoadThread.mockRejectedValueOnce(new Error('network down'));
      await updateScreen(renderer, { threadId: 'thread-2' });

      await act(async () => {
        rejectLoad(unwrapFailure('refused'));
        await refreshDone;
      });
      await flush();

      expect(find(renderer, 'group-key-pending-banner').length).toBe(0);
      expect(find(renderer, 'group-key-failure-footer').length).toBe(0);
      expect(find(renderer, 'group-key-failure-notice').length).toBe(0);
      // Thread B wears its own honest, non-key failure instead.
      expect(texts(renderer)).toContain('Could not load thread');
    });

    // Thread A's load resolving late must not clear the verdict thread B has
    // already recorded: the success path carries the same thread-identity
    // guard as the catch path.
    it('does not clear thread B’s verdict when thread A’s load resolves late', async () => {
      // A's load is held open past the switch.
      let resolveA!: (t: unknown) => void;
      mockLoadThread.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveA = resolve;
          }),
      );
      const renderer = await renderScreen();

      // B's own load records a terminal verdict for B.
      mockLoadThread.mockRejectedValueOnce(unwrapFailure('refused'));
      await updateScreen(renderer, { threadId: 'thread-2' });
      expect(find(renderer, 'group-key-failure-notice').length).toBeGreaterThan(0);

      await act(async () => {
        resolveA(fakeThread);
      });
      await flush();

      // B's verdict survives A's late success.
      expect(find(renderer, 'group-key-failure-notice').length).toBeGreaterThan(0);
      expect(texts(renderer)).toContain(UNREADABLE);
    });

    // #842, the invariant the contiguity fix must not cost: guard 3 of
    // `reconcileReplies` is "only ids present at pass START are candidates".
    // A WebSocket reply or a send ack that lands inside the fetch+decrypt
    // window postdates the server snapshot, so a candidate snapshot taken
    // AFTER the page resolved would offer it up for deletion from the store,
    // SQLite and FTS (with media teardown) on any single-page refresh.
    it('never offers a reply that landed mid-refresh as a deletion candidate', async () => {
      mockStoreReplyIds = { 'thread-1': ['old-1'] };

      const renderer = await renderScreen();
      // The mount's own pass has reconciled already; this case is the pull.
      mockReconcileThreadReplies.mockClear();

      mockLoadReplies.mockImplementationOnce(async () => {
        // The arrival, mid-flight: messageHandler's upsertReply, or a send
        // ack's replaceReply. Either way `syncStatus` is 'synced', so the
        // pending-row guard would not save it.
        mockStoreReplyIds = { 'thread-1': ['old-1', 'ws-1'] };
        return page({ rawCount: 1, serverIds: ['s1'], newIdCount: 1, hasMore: false });
      });
      await act(async () => {
        await refresh(renderer);
      });
      await flush();

      expect(mockReconcileThreadReplies).toHaveBeenCalledTimes(1);
      const [threadIdArg, keepIds, candidateIds] = mockReconcileThreadReplies.mock.calls[0];
      expect(threadIdArg).toBe('thread-1');
      expect([...(keepIds as Set<string>)]).toEqual(['s1']);
      // 'ws-1' is absent from BOTH sets, which is the whole point: it is not a
      // candidate, so no keep-set membership is needed to save it.
      expect([...(candidateIds as Set<string>)]).toEqual(['old-1']);
      expect((candidateIds as Set<string>).has('ws-1')).toBe(false);
    });

    // The other half of "open the pass only when it is still ours": a refresh
    // that settles after a params-in-place switch must not re-point
    // `paginationThreadRef` at the old thread, which would reset the new
    // thread's high-water offset and reconcile the OLD thread's ids.
    it('leaves the new thread’s pagination untouched when a stale refresh settles', async () => {
      // Both threads in the store, so the switch has a thread row to render.
      const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
      const seeded = storesMock.useThreads();
      storesMock.useThreads.mockReturnValue({
        ...seeded,
        threads: { 'thread-1': fakeThread, 'thread-2': { ...fakeThread, id: 'thread-2' } },
        threadIdsByConversation: { 'group-1': ['thread-1', 'thread-2'] },
        replyIdsByThread: { 'thread-1': ['A', 'A1'], 'thread-2': [] },
      });

      // Thread A's own pass: offset 2, more to come.
      mockLoadReplies.mockResolvedValueOnce(
        page({ rawCount: 2, serverIds: ['a1', 'a2'], newIdCount: 2, hasMore: true }),
      );
      const renderer = await renderScreen();

      // A's refresh page is held open across the switch.
      let resolveStale!: (p: unknown) => void;
      mockLoadReplies.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStale = resolve;
          }),
      );
      let refreshDone!: Promise<void>;
      await act(async () => {
        refreshDone = flatList(renderer).props.refreshControl.props.onRefresh();
      });

      // Thread B's own pass takes the offset to 3.
      mockLoadReplies.mockResolvedValueOnce(
        page({ rawCount: 3, serverIds: ['b1', 'b2', 'b3'], newIdCount: 3, hasMore: true }),
      );
      await updateScreen(renderer, { threadId: 'thread-2' });
      mockReconcileThreadReplies.mockClear();

      await act(async () => {
        resolveStale(page({ rawCount: 1, serverIds: ['a1'], newIdCount: 0, hasMore: false }));
        await refreshDone;
      });
      await flush();

      // No pass was opened for A, so nothing reconciled against A's ids...
      expect(mockReconcileThreadReplies).not.toHaveBeenCalled();
      // ...and B's high-water offset is intact: an unguarded
      // `beginPaginationPass()` on A's closure would have reset it to 0.
      mockLoadReplies.mockResolvedValueOnce(
        page({ rawCount: 1, serverIds: ['b4'], newIdCount: 1, hasMore: false }),
      );
      await act(async () => {
        await flatList(renderer).props.onEndReached();
      });

      expect(mockLoadReplies).toHaveBeenLastCalledWith('thread-2', 'group-1', 3);
    });
  });
});

// ---------------------------------------------------------------------------
// Top-bar title (#927)
//
// An imported post has no stored title, so the bar would otherwise read
// "Thread" above a screen full of content. It derives a headline instead —
// but only for a thread in a known ORBIT: a DM's "thread" is a message, and
// deriving a header from a message's body prints the message over itself.
// ---------------------------------------------------------------------------

describe('ThreadDetailScreen — top-bar title', () => {
  const BODY = 'Back from the lake.';

  /** Point the store at one titleless thread in `group-1`. */
  function useTitlelessThread(overrides: Partial<Thread> = {}): void {
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    const thread = makeThread({
      ...fakeThread,
      title: '',
      body: BODY,
      ...overrides,
    });
    storesMock.useThreads.mockReturnValue({
      ...storesMock.useThreads(),
      threads: { 'thread-1': thread },
      threadIdsByConversation: { 'group-1': ['thread-1'] },
      activeThreadId: 'thread-1',
    });
    mockLoadThread.mockResolvedValue(thread);
  }

  function hasText(renderer: ReactTestRenderer, value: string): boolean {
    return renderer.root
      .findAllByType('Text' as unknown as React.ComponentType)
      .some((node) => node.props.children === value);
  }

  it('shows the derived headline for an orbit thread with no title', async () => {
    mockConversations = { 'group-1': { type: 'group', name: 'Family' } };
    useTitlelessThread();

    const renderer = await renderScreen();

    expect(hasText(renderer, BODY)).toBe(true);
    // It beats the navigation param, which carried the previous screen's
    // (empty) stored title and fell back to this fixture's 'Test Thread'.
    expect(hasText(renderer, 'Test Thread')).toBe(false);
  });

  it('shows "Thread" for a DM thread with the very same body', async () => {
    mockConversations = { 'group-1': { type: 'direct', name: 'bob' } };
    useTitlelessThread();

    const renderer = await renderScreen({ threadTitle: undefined });

    expect(hasText(renderer, 'Thread')).toBe(true);
    // The body is on screen, as the post. It is simply not the header.
    const headerish = renderer.root
      .findAllByType('Text' as unknown as React.ComponentType)
      .filter((node) => node.props.children === BODY);
    expect(headerish).toHaveLength(1);
  });

  it('shows "Thread" when the conversation is not in the store at all', async () => {
    mockConversations = {};
    useTitlelessThread();

    const renderer = await renderScreen({ threadTitle: undefined });

    expect(hasText(renderer, 'Thread')).toBe(true);
    expect(hasText(renderer, BODY)).toBe(true); // rendered as the body, once
    expect(
      renderer.root
        .findAllByType('Text' as unknown as React.ComponentType)
        .filter((node) => node.props.children === BODY),
    ).toHaveLength(1);
  });

  it('prefers a stored title over any derivation', async () => {
    mockConversations = { 'group-1': { type: 'group', name: 'Family' } };
    useTitlelessThread({ title: 'Lake weekend' });

    const renderer = await renderScreen();

    expect(hasText(renderer, 'Lake weekend')).toBe(true);
  });

  it('falls back to the navigation param when the thread is not loaded yet', async () => {
    mockConversations = { 'group-1': { type: 'group', name: 'Family' } };
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    storesMock.useThreads.mockReturnValue({
      ...storesMock.useThreads(),
      threads: {},
      threadIdsByConversation: {},
      activeThreadId: null,
    });

    const renderer = await renderScreen();

    expect(hasText(renderer, 'Test Thread')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// A thread the server no longer has (#923)
// ---------------------------------------------------------------------------

/**
 * Paging is what makes this routine: once a walk exists, a row the server
 * removed stays listed on this device until the next open, so the tap that
 * opens it is where the stale row has to reconcile itself.
 */
describe('ThreadDetailScreen — NotFound (#923)', () => {
  const mockRemoveThread = jest.fn();
  const mockMarkThreadViewed = jest.fn();

  /**
   * The store as this suite sees it. `threads` is handed in explicitly because
   * the screen's body branch, its footer and its dismissal all read it: a
   * dismissal whose quarantine write never reached disk hides NOTHING, so the
   * entity surviving the dismissal is a real state and the one the
   * "Be the first to reply" flash came from.
   */
  function seedStore(
    opts: {
      threads?: Record<string, Thread>;
      replies?: Record<string, (typeof fakeReplies)[number]>;
      replyIdsByThread?: Record<string, string[]>;
    } = {},
  ): void {
    const threads = opts.threads ?? {};
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    storesMock.useThreads.mockReturnValue({
      threads,
      threadIdsByConversation: { 'group-1': Object.keys(threads) },
      replies: opts.replies ?? {},
      replyIdsByThread: opts.replyIdsByThread ?? {},
      activeThreadId: Object.keys(threads)[0] ?? null,
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: mockRemoveThread,
      setActiveThread: mockSetActiveThread,
      markThreadViewed: mockMarkThreadViewed,
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
  }

  /** Every string this tree renders, for the copy assertions. */
  function texts(renderer: ReactTestRenderer): string[] {
    return renderer.root
      .findAllByType('Text' as unknown as React.ComponentType)
      .map((node) => node.props.children)
      .filter((c): c is string => typeof c === 'string');
  }

  /**
   * HOST nodes only: RN's `View` is a composite that forwards its props to a
   * host `View`, so an unfiltered `findAll` reports every neutral body twice.
   */
  function dismissingBodies(renderer: ReactTestRenderer): ReactTestInstance[] {
    return renderer.root.findAll(
      (n) => typeof n.type === 'string' && n.props.testID === 'thread-dismissing-body',
    );
  }

  /** Pull the list down, then let the load settle. */
  async function pullToRefresh(renderer: ReactTestRenderer): Promise<void> {
    const list = renderer.root.findAll(
      (n) => typeof n.type === 'string' && n.props.refreshControl != null,
    );
    expect(list.length).toBeGreaterThan(0);
    await act(async () => {
      await list[0].props.refreshControl.props.onRefresh();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }

  beforeEach(() => {
    mockRemoveThread.mockClear();
    mockMarkThreadViewed.mockClear();
    // `clearAllMocks()` keeps implementations, and the cases below install one
    // on each of these; a leaked `canGoBack: false` would silently disarm the
    // pop for every later case. `goBack` carries no implementation of its own
    // (it is a bare `jest.fn()`), so resetting it restores the original state;
    // `canGoBack` is only re-pointed at its default.
    mockNavigation.goBack.mockReset();
    mockNavigation.canGoBack.mockReturnValue(true);
    seedStore();
  });

  afterEach(() => {
    const storesMock = jest.requireMock('../../stores') as { useThreads: jest.Mock };
    storesMock.useThreads.mockReturnValue({
      threads: {},
      threadIdsByConversation: {},
      replies: {},
      replyIdsByThread: {},
      activeThreadId: null,
      setThreads: jest.fn(),
      upsertThread: jest.fn(),
      removeThread: jest.fn(),
      setActiveThread: mockSetActiveThread,
      markThreadViewed: jest.fn(),
      setReplies: jest.fn(),
      appendReplies: jest.fn(),
      upsertReply: jest.fn(),
      addOptimisticThread: jest.fn(),
      addOptimisticReply: jest.fn(),
      updateThreadSyncStatus: jest.fn(),
      updateReplySyncStatus: jest.fn(),
    });
  });

  it("a 404 hides the thread and pops in 'on' mode, and stays store-only in dry-run", async () => {
    // Both modes, one screen path: `dismissMissingThreadLocally` answers
    // `true` in each (it HANDLED the error), and the hide-vs-store-only split
    // happens inside it — pinned in threadService's suite. What this case
    // pins is that the screen delegates the whole decision, pops on `true`,
    // and performs no store removal of its own in EITHER mode, which is what
    // keeps dry-run's write list exhaustive.
    const error = new ThreadRowMissingError();
    mockLoadThread.mockRejectedValueOnce(error);

    // A microtask sentinel: an `await` anywhere between the dismissal and the
    // pop would let this resolve first, and the pop would land in a later
    // turn — after a navigation the member started in between could have.
    let microtaskDrained = false;
    let popSawDrainedMicrotask: boolean | null = null;
    mockDismissMissingThreadLocally.mockImplementation((_id: string, e: unknown) => {
      if (!(e instanceof ThreadRowMissingError)) return false;
      queueMicrotask(() => {
        microtaskDrained = true;
      });
      return true;
    });
    mockNavigation.goBack.mockImplementation(() => {
      popSawDrainedMicrotask = microtaskDrained;
    });

    const renderer = await renderScreen();

    // The ERROR is handed over, not a pre-filtered boolean: exactly one place
    // in the app decides what a destructive 404 is.
    expect(mockDismissMissingThreadLocally).toHaveBeenCalledWith('thread-1', error);
    expect(mockNavigation.goBack).toHaveBeenCalledTimes(1);
    expect(popSawDrainedMicrotask).toBe(false);
    // The screen never writes the removal itself, in any mode.
    expect(mockRemoveThread).not.toHaveBeenCalled();
    // ...and NOT the retry-inviting error copy: there is nothing to retry.
    expect(texts(renderer)).not.toContain('Could not load thread');
  });

  it('a non-thread-row 404 does not dismiss', async () => {
    // `loadThread` wraps the thread call ALONE in `ThreadRowMissingError`; a
    // bare `NotFoundError` is the group-key leg or the replies leg, and
    // neither is evidence that the thread row is gone. The screen still asks
    // — it must not pre-filter — and takes the error path on `false`.
    const error = new NotFoundError();
    mockLoadThread.mockRejectedValueOnce(error);

    const renderer = await renderScreen();

    expect(mockDismissMissingThreadLocally).toHaveBeenCalledWith('thread-1', error);
    expect(mockNavigation.goBack).not.toHaveBeenCalled();
    expect(mockRemoveThread).not.toHaveBeenCalled();
    expect(texts(renderer)).toContain('Could not load thread');
  });

  it('a 404 with nothing to pop back to returns false', async () => {
    // A cold-start deep link or a notification open: this screen IS the
    // stack. The dismissal still stands, but a dismissal that cannot pop has
    // to fall through to the error path — reporting it handled left a blank
    // body with no copy and no way out (#923 review). The dismissing body
    // must not pre-empt that copy either, which is why it is ordered after
    // the `error` branch.
    mockLoadThread.mockRejectedValueOnce(new ThreadRowMissingError());
    mockNavigation.canGoBack.mockReturnValue(false);

    const renderer = await renderScreen();

    expect(mockDismissMissingThreadLocally).toHaveBeenCalled();
    expect(mockNavigation.goBack).not.toHaveBeenCalled();
    expect(texts(renderer)).toContain('Could not load thread');
    expect(dismissingBodies(renderer)).toHaveLength(0);
  });

  it('a 404 with nothing to pop back to shows the copy even if the row survives', async () => {
    // The entity does not always leave with the dismissal: a quarantine write
    // that never reached disk hides nothing, deliberately. Combined with a
    // cold-start deep link that is the one place where the neutral body would
    // be the WHOLE screen — blank, no copy, nowhere to go.
    seedStore({ threads: { 'thread-1': fakeThread } });
    mockLoadThread.mockRejectedValueOnce(new ThreadRowMissingError());
    mockNavigation.canGoBack.mockReturnValue(false);

    const renderer = await renderScreen();

    expect(mockNavigation.goBack).not.toHaveBeenCalled();
    expect(texts(renderer)).toContain('Could not load thread');
    expect(dismissingBodies(renderer)).toHaveLength(0);
  });

  it('leaves every other failure on its existing path', async () => {
    mockLoadThread.mockRejectedValueOnce(new NetworkError('offline'));

    const renderer = await renderScreen();

    expect(mockRemoveThread).not.toHaveBeenCalled();
    expect(mockNavigation.goBack).not.toHaveBeenCalled();
    expect(texts(renderer)).toContain('Could not load thread');
  });

  it('a group-key failure is still a key verdict, not a removal', async () => {
    const e = new Error('Group key not yet available (pending wrap)');
    e.name = 'PendingWrapError';
    mockLoadThread.mockRejectedValueOnce(e);

    await renderScreen();

    expect(mockDismissMissingThreadLocally).toHaveBeenCalledWith('thread-1', e);
    expect(mockRemoveThread).not.toHaveBeenCalled();
    expect(mockNavigation.goBack).not.toHaveBeenCalled();
  });

  it('takes the same exit when a pull-to-refresh 404s', async () => {
    seedStore({ threads: { 'thread-1': fakeThread } });
    mockLoadThread.mockResolvedValue(fakeThread);
    mockLoadReplies.mockResolvedValue({ replies: [], newIdCount: 0, hasMore: false });
    const renderer = await renderScreen();
    expect(mockDismissMissingThreadLocally).not.toHaveBeenCalled();

    const error = new ThreadRowMissingError();
    mockLoadThread.mockRejectedValueOnce(error);
    await pullToRefresh(renderer);

    expect(mockDismissMissingThreadLocally).toHaveBeenCalledWith('thread-1', error);
    expect(mockNavigation.goBack).toHaveBeenCalled();
  });

  it('a refresh 404 with nothing to pop back to shows the copy, not the blank body', async () => {
    // The refresh leg of the case two above, and the one the first cut got
    // wrong: its catch called a BARE `applyKeyLoadError`, which answers false
    // for a `ThreadRowMissingError` and sets nothing at all. With the pop
    // refused — a cold-start deep link, where this screen is the whole stack —
    // `error` stayed null and the body fell through to the neutral dismissing
    // one: blank, no copy, no RefreshControl, and a back button that does
    // nothing. Reachable in dry-run, where the entity survives the dismissal.
    seedStore({ threads: { 'thread-1': fakeThread } });
    mockLoadThread.mockResolvedValue(fakeThread);
    const renderer = await renderScreen();
    expect(dismissingBodies(renderer)).toHaveLength(0);

    mockNavigation.canGoBack.mockReturnValue(false);
    mockLoadThread.mockRejectedValueOnce(new ThreadRowMissingError());
    await pullToRefresh(renderer);

    expect(mockDismissMissingThreadLocally).toHaveBeenCalled();
    expect(mockNavigation.goBack).not.toHaveBeenCalled();
    expect(texts(renderer)).toContain('Could not load thread');
    expect(dismissingBodies(renderer)).toHaveLength(0);
  });

  it('a later successful load clears a dismissal that could not pop', async () => {
    // A refused pop leaves this screen mounted with the latch set, on purpose.
    // What must not survive is the latch itself: the thread coming BACK — a
    // key-heal reload here, a pull after a WebSocket re-upsert in the wild — is
    // proof it exists, and until this fold the body stayed blank for the life
    // of the instance and the unmount kept skipping `markThreadViewed`.
    seedStore({ threads: { 'thread-1': fakeThread } });
    mockNavigation.canGoBack.mockReturnValue(false);
    mockLoadThread.mockRejectedValueOnce(new ThreadRowMissingError());

    const renderer = await renderScreen();
    expect(mockNavigation.goBack).not.toHaveBeenCalled();
    expect(texts(renderer)).toContain('Could not load thread');

    // The heal lands and the thread loads. `updateScreen` with no extra params
    // is a re-render in place — what any store write does to this screen.
    mockLoadThread.mockResolvedValue(fakeThread);
    mockKeyGenerations = { 'group-1': 1 };
    await updateScreen(renderer, {});

    expect(mockLoadThread).toHaveBeenCalledTimes(2);
    expect(dismissingBodies(renderer)).toHaveLength(0);
    expect(texts(renderer)).not.toContain('Could not load thread');
    expect(texts(renderer)).toContain('Be the first to reply');

    // ...and the unmount writes `threadLastViewedAt` again: the thread it would
    // key on is real.
    const beforeUnmount = mockMarkThreadViewed.mock.calls.length;
    await act(async () => {
      renderer.unmount();
    });
    currentRenderer = null; // already unmounted — keep afterEach from double-unmounting
    expect(mockMarkThreadViewed.mock.calls.length).toBe(beforeUnmount + 1);
  });

  // -------------------------------------------------------------------------
  // The dismissing ref: no flash on the way out (#923 PR B2)
  // -------------------------------------------------------------------------

  describe('no EmptyReplies flash while dismissing', () => {
    /**
     * Why this is reachable at all: the STORE paints first. The member taps a
     * row this device still lists, the cached thread renders out of the store
     * immediately (`hydrateRepliesFromLocal` and the entity are both local),
     * and the 404 only lands a moment later — with the entity still in the
     * store, because a quarantine write that never reached disk hides
     * nothing. Without the ref, that moment is a headerless list under "Be
     * the first to reply", for a thread the server has already dropped.
     */
    it('for a thread that has replies', async () => {
      seedStore({
        threads: { 'thread-1': fakeThread },
        replies: { 'reply-1': fakeReplies[0] },
        replyIdsByThread: { 'thread-1': ['reply-1'] },
      });
      mockLoadThread.mockRejectedValueOnce(new ThreadRowMissingError());

      const renderer = await renderScreen();

      expect(mockNavigation.goBack).toHaveBeenCalled();
      expect(dismissingBodies(renderer)).toHaveLength(1);
      // The rows go with the body: the thread is on its way out, and its
      // replies are no more real than it is.
      expect(texts(renderer)).not.toContain('First reply content');
    });

    it('for a thread that has none', async () => {
      seedStore({ threads: { 'thread-1': fakeThread } });
      mockLoadThread.mockRejectedValueOnce(new ThreadRowMissingError());

      const renderer = await renderScreen();

      expect(mockNavigation.goBack).toHaveBeenCalled();
      expect(dismissingBodies(renderer)).toHaveLength(1);
      expect(texts(renderer)).not.toContain('Be the first to reply');
    });

    it('but the footer is still there for a thread that loads', async () => {
      // The control for the two cases above: the same store, no 404. Without
      // it, "does not contain the copy" could pass for any reason at all.
      seedStore({ threads: { 'thread-1': fakeThread } });
      mockLoadThread.mockResolvedValue(fakeThread);

      const renderer = await renderScreen();

      expect(dismissingBodies(renderer)).toHaveLength(0);
      expect(texts(renderer)).toContain('Be the first to reply');
    });
  });

  it('unmount does not re-create threadLastViewedAt', async () => {
    // The cleanup's `markThreadViewed` normally captures replies that
    // streamed in while the member was reading. For a thread this screen just
    // dismissed it would write a fresh `threadLastViewedAt` entry — persisted
    // state keyed on a row nothing will ever read again.
    seedStore({ threads: { 'thread-1': fakeThread } });
    mockLoadThread.mockRejectedValueOnce(new ThreadRowMissingError());
    const renderer = await renderScreen();
    expect(mockNavigation.goBack).toHaveBeenCalled();

    const onMount = mockMarkThreadViewed.mock.calls.length;
    expect(onMount).toBeGreaterThan(0);
    await act(async () => {
      renderer.unmount();
    });
    currentRenderer = null; // already unmounted — keep afterEach from double-unmounting

    expect(mockMarkThreadViewed.mock.calls.length).toBe(onMount);
  });

  it('stacked details keep the ref-count', async () => {
    // P7's primary guard. Two things it has to survive: a params-in-place
    // switch (A -> B on ONE instance, where the release of A and the retain of
    // B happen in the same commit) and a second instance of the same thread
    // going away. Either one getting this wrong would let the prune destroy a
    // row a mounted screen is still rendering.
    seedStore({ threads: { 'thread-1': fakeThread } });
    mockLoadThread.mockResolvedValue(fakeThread);

    const first = await renderScreen();
    expect(peekMountedThreadCount('thread-1')).toBe(1);

    await updateScreen(first, { threadId: 'thread-2' });
    expect(peekMountedThreadCount('thread-1')).toBe(0);
    expect(peekMountedThreadCount('thread-2')).toBe(1);

    let second!: ReactTestRenderer;
    await act(async () => {
      second = create(screenElement({ threadId: 'thread-2' }));
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(peekMountedThreadCount('thread-2')).toBe(2);

    await act(async () => {
      second.unmount();
    });

    // The first screen is still showing thread-2, so it stays held.
    expect(peekMountedThreadCount('thread-2')).toBe(1);
    expect(isThreadMounted('thread-2')).toBe(true);
  });

  it('a deep link back to the just-dismissed id renders normally once it is a different screen instance', async () => {
    // The dismissing ref is per-INSTANCE state, never module-level: a thread
    // that 404s today can be restored by a later 200 (a quarantine is
    // reversible), and the next open must be an ordinary open.
    seedStore({ threads: { 'thread-1': fakeThread } });
    mockLoadThread.mockRejectedValueOnce(new ThreadRowMissingError());
    const first = await renderScreen();
    expect(dismissingBodies(first)).toHaveLength(1);
    await act(async () => {
      first.unmount();
    });
    currentRenderer = null;

    mockLoadThread.mockResolvedValue(fakeThread);
    const second = await renderScreen();

    expect(dismissingBodies(second)).toHaveLength(0);
    expect(texts(second)).toContain('Be the first to reply');
  });

  it('a params switch after a failed dismissal renders the new thread', async () => {
    // Why the ref holds an ID and not a flag. With nothing to pop back to the
    // screen STAYS, and the member can navigate it params-in-place to another
    // thread; a boolean would keep that thread's body blank and its
    // `markThreadViewed` skipped for as long as the instance lived.
    const thread2 = makeThread({
      ...fakeThread,
      id: 'thread-2',
      title: 'Second thread',
    });
    seedStore({ threads: { 'thread-1': fakeThread, 'thread-2': thread2 } });
    mockLoadThread.mockRejectedValueOnce(new ThreadRowMissingError());
    mockNavigation.canGoBack.mockReturnValue(false);

    const renderer = await renderScreen();
    expect(mockNavigation.goBack).not.toHaveBeenCalled();
    // The dismissal stands and the screen stays, on the error copy.
    expect(texts(renderer)).toContain('Could not load thread');

    mockLoadThread.mockResolvedValue(thread2);
    await updateScreen(renderer, { threadId: 'thread-2' });

    expect(dismissingBodies(renderer)).toHaveLength(0);
    const afterSwitch = mockMarkThreadViewed.mock.calls.filter(
      (c) => c[0] === 'thread-2',
    ).length;
    expect(afterSwitch).toBeGreaterThan(0);

    await act(async () => {
      renderer.unmount();
    });
    currentRenderer = null;

    // The unmount skip is for the DISMISSED thread only.
    expect(
      mockMarkThreadViewed.mock.calls.filter((c) => c[0] === 'thread-2').length,
    ).toBe(afterSwitch + 1);
  });

  it('the unmount clear leaves another screen activeThreadId alone', async () => {
    // A stacked detail: B is on top and owns the scalar, so A's unmount must
    // not clear it — that would drop P7's backup guard for the thread B is
    // rendering.
    seedStore({ threads: { 'thread-1': fakeThread } });
    mockLoadThread.mockResolvedValue(fakeThread);
    mockStoreActiveThreadId = 'thread-2';
    const renderer = await renderScreen();

    mockSetActiveThread.mockClear();
    await act(async () => {
      renderer.unmount();
    });
    currentRenderer = null;

    expect(mockSetActiveThread).not.toHaveBeenCalledWith(null);
  });

  it('the unmount clear still fires for its own thread', async () => {
    seedStore({ threads: { 'thread-1': fakeThread } });
    mockLoadThread.mockResolvedValue(fakeThread);
    const renderer = await renderScreen();

    mockSetActiveThread.mockClear();
    await act(async () => {
      renderer.unmount();
    });
    currentRenderer = null;

    expect(mockSetActiveThread).toHaveBeenCalledWith(null);
  });
});
