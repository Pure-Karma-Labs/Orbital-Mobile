/**
 * Tests for ChatDetailScreen — thread list in a DM, empty state, data loading, and navigation.
 */

import React from 'react';
import { Alert } from 'react-native';
import { act, create, type ReactTestRenderer, type ReactTestInstance } from 'react-test-renderer';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { ThemeProvider } from '../../theme';
import { ChatDetailScreen } from '../ChatDetailScreen';
import { formatDayLabel } from '../../utils/formatPostTimestamp';
import { makeThread } from '../../testUtils/makeThread';
import type { Thread } from '../../types/store';

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

jest.mock('react-native-gesture-handler', () => {
  const { View } = require('react-native');
  return {
    Gesture: { Tap: () => ({ onEnd: () => ({ runOnJS: () => ({}) }) }) },
    GestureDetector: ({ children }: { children: React.ReactNode }) => children,
    GestureHandlerRootView: View,
  };
});

jest.mock('../../services/threadService', () => ({
  loadThreadsForGroup: jest.fn().mockResolvedValue([]),
  hydrateThreadsFromLocal: jest.fn(),
  // #923 paging seams. The hook under the screen is REAL here: these three are
  // the only things it touches outside the store.
  loadMoreThreadsForGroup: jest
    .fn()
    .mockResolvedValue({ status: 'loaded', newIdCount: 0, hasMore: true }),
  leaveThreadList: jest.fn(),
  ensureThreadEntitiesCached: jest.fn().mockReturnValue(0),
}));

jest.mock('../../services/conversationService', () => ({
  markConversationReadEverywhere: jest.fn(),
}));

let mockBlockedSet = new Set<string>();
jest.mock('../../hooks/useBlockedSet', () => ({
  useBlockedSet: () => mockBlockedSet,
}));

jest.mock('../../hooks/useWebSocketSubscription', () => ({
  useWebSocketSubscription: jest.fn(),
}));

// #908: `useBlockedPeerTransition` calls `useIsFocused()`. The real one needs a
// navigation container, so it is driven from this flag — the announcement half
// of the latch is gated on it.
let mockIsFocused = true;
jest.mock('@react-navigation/native', () => ({
  useFocusEffect: (cb: () => (() => void) | void) => {
    const React = require('react');
    // eslint-disable-next-line react-hooks/exhaustive-deps
    React.useEffect(() => cb(), []);
  },
  useIsFocused: () => mockIsFocused,
}));

const mockSetViewingConversation = jest.fn();
const mockMarkConversationRead = jest.fn();

// Mutable so a test can render the muted bell (#449).
let mockMutedTargets: Record<string, string> = {};

jest.mock('../../services/notificationSettingsSync', () => ({
  toggleMute: jest.fn().mockResolvedValue(true),
}));

// #908: the slices the real useBlockedDmPeer derives from. Mutable and rebuilt
// per read, so a test can block a peer and re-render.
let mockStoreConversations: Record<string, unknown> = {};
let mockStoreContacts: Record<string, unknown> = {};
let mockBlockedUserIds: string[] = [];

jest.mock('../../stores/useAppStore', () => {
  const getState = () => ({
    setViewingConversation: mockSetViewingConversation,
    markConversationRead: mockMarkConversationRead,
    conversations: mockStoreConversations,
    userId: null,
    displayName: null,
    contacts: mockStoreContacts,
    blockedUserIds: mockBlockedUserIds,
    blockedUserProfiles: {},
  });
  return {
    useAppStore: Object.assign(
      (selector: (s: ReturnType<typeof getState>) => unknown) => selector(getState()),
      { getState: jest.fn(getState) },
    ),
  };
});

// #908: BlockedPeerNotice -> confirmUnblock -> blockedContentRefresh reaches
// the store singleton (MMKV), which does not load under jest.
jest.mock('../../services/blockedContentRefresh', () => ({
  unblockUserAndRefresh: jest.fn(),
}));

jest.mock('../../hooks/usePullToRefresh', () => ({
  usePullToRefresh: () => ({
    scrollY: { interpolate: () => 0 },
    scrollProps: {},
  }),
}));

jest.mock('../../components/PullToRefreshOverlay', () => ({
  PullToRefreshOverlay: () => null,
}));

jest.mock('../../components/OrbitalSpinner', () => ({
  OrbitalSpinner: () => null,
}));

let mockSearchState = {
  searchText: '',
  setSearchText: jest.fn(),
  resultThreadIds: [] as string[],
  isSearching: false,
  clearSearch: jest.fn(),
};
jest.mock('../../hooks/useSQLiteSearch', () => ({
  useSQLiteSearch: () => mockSearchState,
}));

jest.mock('../../components/Emoji', () => ({
  Emoji: () => null,
}));

const mockUseThreads = jest.fn();

/**
 * #912: the per-group heal counter. The real `useGroupKeyGeneration` reads the
 * store singleton (MMKV), which does not load under jest; a test bumps this and
 * re-renders to stand in for `wrapped_key_delivered` landing.
 */
let mockKeyGeneration = 0;

/**
 * The paging slot `threadListWalk` writes (#923). The screen's hook reads it
 * through `useThreadListPagingState`; a test sets it to stand in for a walk
 * that has (or has not) more pages.
 */
let mockThreadListPaging = {
  hasMore: false,
  loadingMore: false,
  loadMoreFailed: false,
  totalCount: 0,
  reopenCount: 0,
};

jest.mock('../../stores', () => {
  const getState = () => ({
    setViewingConversation: mockSetViewingConversation,
    markConversationRead: mockMarkConversationRead,
    conversations: {},
    userId: null,
    displayName: null,
    contacts: {},
    mutedTargets: mockMutedTargets,
  });
  return {
    useThreads: (...args: unknown[]) => mockUseThreads(...args),
    useAuth: () => ({ userId: 'test-user-id', username: 'testuser' }),
    useContactForConversation: () => null,
    useGroupKeyGeneration: () => mockKeyGeneration,
    useThreadListPagingState: () => mockThreadListPaging,
    useAppStore: Object.assign(
      (selector: (s: ReturnType<typeof getState>) => unknown) => selector(getState()),
      { getState: jest.fn(getState) },
    ),
  };
});

import {
  loadThreadsForGroup,
  loadMoreThreadsForGroup,
  leaveThreadList,
  ensureThreadEntitiesCached,
} from '../../services/threadService';
const mockLoadThreadsForGroup = loadThreadsForGroup as jest.Mock;
// #923: the walk seams.
const mockLoadMoreThreadsForGroup = loadMoreThreadsForGroup as jest.Mock;
const mockLeaveThreadList = leaveThreadList as jest.Mock;
const mockEnsureThreadEntitiesCached = ensureThreadEntitiesCached as jest.Mock;

import { toggleMute } from '../../services/notificationSettingsSync';
const mockToggleMute = toggleMute as jest.Mock;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const now = Date.now();

const emptyThreadsState = {
  threads: {},
  threadIdsByConversation: {},
  threadLastViewedAt: {},
  replies: {},
  replyIdsByThread: {},
  activeThreadId: null,
  setThreads: jest.fn(),
  upsertThread: jest.fn(),
  removeThread: jest.fn(),
  setActiveThread: jest.fn(),
  setReplies: jest.fn(),
  appendReplies: jest.fn(),
  upsertReply: jest.fn(),
  addOptimisticThread: jest.fn(),
  addOptimisticReply: jest.fn(),
  updateThreadSyncStatus: jest.fn(),
  updateReplySyncStatus: jest.fn(),
};

const threadFixture = {
  id: 'thread-1',
  conversationId: 'dm-conv-1',
  authorId: 'user-2',
  authorUsername: 'bob',
  title: 'Hello there',
  body: 'First message in this DM',
  contentType: 'text' as const,
  pinned: false,
  replyCount: 0,
  lastReplyAt: null,
  createdAt: now,
  updatedAt: now,
  syncStatus: 'synced' as const,
};

const populatedThreadsState = {
  ...emptyThreadsState,
  threads: { 'thread-1': threadFixture },
  threadIdsByConversation: { 'dm-conv-1': ['thread-1'] },
};

/**
 * The two group-key rejections `useGroupKeyLoadState` classifies by NAME
 * (#912). Module scope because the load-more cases (#923) reuse them to pin
 * which notice wins over the new empty-but-`hasMore` branch.
 */
function pendingWrap(): Error {
  const e = new Error('Group key not yet available (pending wrap)');
  e.name = 'PendingWrapError';
  return e;
}

function unwrapFailure(selfHeal: string): Error {
  const e = new Error(`Group key unwrap failed: recipient_mismatch / ${selfHeal}`);
  e.name = 'GroupKeyUnwrapError';
  (e as unknown as { selfHeal: string }).selfHeal = selfHeal;
  return e;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const safeAreaMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, right: 0, bottom: 34, left: 0 },
};

const mockNavigation = {
  navigate: jest.fn(),
  push: jest.fn(),
  goBack: jest.fn(),
  replace: jest.fn(),
  setOptions: jest.fn(),
  addListener: jest.fn(() => jest.fn()),
  removeListener: jest.fn(),
  canGoBack: jest.fn(() => true),
  dispatch: jest.fn(),
  isFocused: jest.fn(() => true),
  reset: jest.fn(),
  popToTop: jest.fn(),
  pop: jest.fn(),
  getParent: jest.fn(),
  getState: jest.fn(() => ({ routes: [], index: 0, key: 'stack', type: 'stack' })),
  getId: jest.fn(),
  setParams: jest.fn(),
};

/**
 * `conversationId` is a parameter so a test can re-render this screen pointed
 * at ANOTHER DM — a params-in-place navigate, which keeps the same mount.
 */
function makeRoute(
  recipientName?: string,
  recipientId?: string,
  conversationId = 'dm-conv-1',
) {
  return {
    key: 'ChatDetail',
    name: 'ChatDetail' as const,
    params: { conversationId, recipientName, recipientId },
  };
}

function screenElement(
  recipientName?: string,
  recipientId?: string,
  conversationId?: string,
): React.ReactElement {
  return React.createElement(
    SafeAreaProvider,
    { initialMetrics: safeAreaMetrics },
    React.createElement(
      ThemeProvider,
      { colorSchemeOverride: 'light' },
      React.createElement(ChatDetailScreen, {
        navigation: mockNavigation as unknown as React.ComponentProps<typeof ChatDetailScreen>['navigation'],
        route: makeRoute(recipientName, recipientId, conversationId) as unknown as React.ComponentProps<typeof ChatDetailScreen>['route'],
      }),
    ),
  );
}

function renderScreen(
  recipientName?: string,
  recipientId?: string,
  conversationId?: string,
): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(screenElement(recipientName, recipientId, conversationId));
  });
  return renderer;
}

function findByTestId(root: ReactTestInstance, testID: string): ReactTestInstance {
  const found = root.findAll((node) => node.props.testID === testID);
  if (found.length === 0) throw new Error(`No element with testID "${testID}"`);
  return found[0];
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  jest.clearAllMocks();
  mockIsFocused = true;
  mockKeyGeneration = 0;
  mockUseThreads.mockReturnValue(emptyThreadsState);
  mockBlockedSet = new Set<string>();
  mockStoreConversations = {};
  mockStoreContacts = {};
  mockBlockedUserIds = [];
  mockMutedTargets = {};
  mockThreadListPaging = {
    hasMore: false,
    loadingMore: false,
    loadMoreFailed: false,
    totalCount: 0,
    reopenCount: 0,
  };
  mockLoadMoreThreadsForGroup.mockResolvedValue({
    status: 'loaded',
    newIdCount: 0,
    hasMore: true,
  });
  mockSearchState = {
    searchText: '',
    setSearchText: jest.fn(),
    resultThreadIds: [],
    isSearching: false,
    clearSearch: jest.fn(),
  };
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ChatDetailScreen — rendering', () => {
  it('has testID "chat-detail-screen"', () => {
    const renderer = renderScreen('Bob');
    expect(() => findByTestId(renderer.root, 'chat-detail-screen')).not.toThrow();
  });

  it('renders the recipient name in the header', () => {
    const renderer = renderScreen('Alice');
    const allText = renderer.root.findAllByType('Text' as unknown as React.ComponentType);
    const nameNode = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children === 'Alice',
    );
    expect(nameNode).toBeDefined();
  });

  it('falls back to "Chat" when no recipientName is provided', () => {
    const renderer = renderScreen(undefined);
    const allText = renderer.root.findAllByType('Text' as unknown as React.ComponentType);
    const fallbackNode = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children === 'Chat',
    );
    expect(fallbackNode).toBeDefined();
  });

  it('renders the empty state when there are no threads', () => {
    const renderer = renderScreen('Bob');
    const allText = renderer.root.findAllByType('Text' as unknown as React.ComponentType);
    const emptyNode = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children.includes('No messages yet'),
    );
    expect(emptyNode).toBeDefined();
  });
});

describe('ChatDetailScreen — data loading', () => {
  it('calls loadThreadsForGroup with the conversationId on mount', async () => {
    await act(async () => {
      renderScreen('Bob');
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    // #923: the open of a DM drops whatever tail the previous one walked.
    expect(mockLoadThreadsForGroup).toHaveBeenCalledWith('dm-conv-1', { tail: 'drop' });
  });
});

describe('ChatDetailScreen — with thread data', () => {
  beforeEach(() => {
    mockUseThreads.mockReturnValue(populatedThreadsState);
  });

  it('renders message body when threads are present', () => {
    const renderer = renderScreen('Bob');
    const allText = renderer.root.findAllByType('Text' as unknown as React.ComponentType);
    const bodyNode = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children === 'First message in this DM',
    );
    expect(bodyNode).toBeDefined();
  });

  // An unrenderable createdAt gets no day row of its own and must not close the
  // group it lands in: otherwise the real day re-opens, duplicating its
  // `day-<key>` FlatList key and adding a stray section row (#845).
  it('skips the day row for an unrenderable timestamp without splitting the day group', () => {
    mockUseThreads.mockReturnValue({
      ...emptyThreadsState,
      threads: {
        'thread-1': threadFixture,
        'thread-nan': { ...threadFixture, id: 'thread-nan', body: 'Corrupt date', createdAt: NaN },
      },
      threadIdsByConversation: { 'dm-conv-1': ['thread-1', 'thread-nan'] },
    });

    const renderer = renderScreen('Bob');
    const allText = renderer.root.findAllByType('Text' as unknown as React.ComponentType);
    const sectionGlyph = '·  ·  ·  ✦  ·  ·  ·';
    const dayRows = allText.filter((node) => node.props.children === '─── Today ───');
    const sectionRows = allText.filter((node) => node.props.children === sectionGlyph);

    expect(dayRows).toHaveLength(1);
    expect(sectionRows).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Activity ordering and day grouping (#883)
// ---------------------------------------------------------------------------

describe('ChatDetailScreen — activity ordering', () => {
  const DAY = 24 * 60 * 60 * 1000;

  function textIndex(renderer: ReactTestRenderer, value: string): number {
    const allText = renderer.root.findAllByType('Text' as unknown as React.ComponentType);
    return allText.findIndex((node) => node.props.children === value);
  }

  // A reply has to bring its message back to the top of the DM, which is the
  // whole point of #883 — creation order would put the quiet message first.
  it('sorts an old message with a recent reply above a newer message with none', () => {
    mockUseThreads.mockReturnValue({
      ...emptyThreadsState,
      threads: {
        'thread-old': {
          ...threadFixture,
          id: 'thread-old',
          body: 'Old message with a new reply',
          createdAt: now - 5 * DAY,
          lastReplyAt: now,
          replyCount: 1,
        },
        'thread-new': {
          ...threadFixture,
          id: 'thread-new',
          body: 'Newer quiet message',
          createdAt: now - 60_000,
          lastReplyAt: null,
        },
      },
      // Store order deliberately favours the wrong answer.
      threadIdsByConversation: { 'dm-conv-1': ['thread-new', 'thread-old'] },
    });

    const renderer = renderScreen('Bob');
    const oldIndex = textIndex(renderer, 'Old message with a new reply');
    const newIndex = textIndex(renderer, 'Newer quiet message');

    expect(oldIndex).toBeGreaterThanOrEqual(0);
    expect(newIndex).toBeGreaterThanOrEqual(0);
    expect(oldIndex).toBeLessThan(newIndex);
  });

  // The day header is grouped on ACTIVITY, so a message created days ago whose
  // last reply landed today sits under "Today" — one header, and no section
  // separator, because there is only one group.
  it('renders one activity-day header and no section row when activity and creation differ', () => {
    const createdAt = now - 3 * DAY;
    mockUseThreads.mockReturnValue({
      ...emptyThreadsState,
      threads: {
        'thread-bumped': {
          ...threadFixture,
          id: 'thread-bumped',
          body: 'Bumped message',
          createdAt,
          lastReplyAt: now,
          replyCount: 1,
        },
      },
      threadIdsByConversation: { 'dm-conv-1': ['thread-bumped'] },
    });

    const renderer = renderScreen('Bob');
    const allText = renderer.root.findAllByType('Text' as unknown as React.ComponentType);
    const dayRows = allText.filter(
      (node) =>
        typeof node.props.children === 'string' && node.props.children.startsWith('─── '),
    );
    const sectionRows = allText.filter(
      (node) => node.props.children === '·  ·  ·  ✦  ·  ·  ·',
    );

    expect(dayRows).toHaveLength(1);
    expect(dayRows[0].props.children).toBe('─── Today ───');
    // Not grouped on creation day.
    expect(dayRows[0].props.children).not.toBe(`─── ${formatDayLabel(createdAt)} ───`);
    expect(sectionRows).toHaveLength(0);
  });

  // #919, on the second of formatDayLabel's two callers: a DM scrolled back
  // past a year boundary. The string is pinned here, not derived from the
  // formatter, so a regression in either one shows up as a failure rather than
  // as two matching wrongs.
  it('dates an other-year day separator with its year', () => {
    const createdAt = new Date(2014, 5, 1, 9, 0).getTime();
    mockUseThreads.mockReturnValue({
      ...emptyThreadsState,
      threads: {
        'thread-2014': makeThread({
          id: 'thread-2014',
          conversationId: 'dm-conv-1',
          authorId: 'user-2',
          authorUsername: 'bob',
          body: 'A message from 2014',
          createdAt,
          updatedAt: createdAt,
        }),
      },
      threadIdsByConversation: { 'dm-conv-1': ['thread-2014'] },
    });

    const renderer = renderScreen('Bob');
    const allText = renderer.root.findAllByType('Text' as unknown as React.ComponentType);
    const dayRows = allText.filter(
      (node) =>
        typeof node.props.children === 'string' && node.props.children.startsWith('─── '),
    );

    expect(dayRows).toHaveLength(1);
    expect(dayRows[0].props.children).toBe('─── Jun 1, 2014 ───');
  });
});

describe('ChatDetailScreen — navigation', () => {
  beforeEach(() => {
    mockUseThreads.mockReturnValue(populatedThreadsState);
  });

  it('navigates to ThreadDetail when a message item is pressed', () => {
    const renderer = renderScreen('Bob');

    // Find ChatMessageItem by its onPress prop (GestureDetector is mocked,
    // so we invoke the component's onPress callback directly)
    const messageItems = renderer.root.findAll(
      (node) =>
        typeof node.props.onPress === 'function' &&
        typeof node.props.threadId === 'string',
    );
    expect(messageItems.length).toBeGreaterThan(0);

    act(() => {
      messageItems[0].props.onPress(messageItems[0].props.threadId);
    });

    expect(mockNavigation.push).toHaveBeenCalledWith('ThreadDetail', {
      threadId: 'thread-1',
      threadTitle: 'Hello there',
    });
  });
});

describe('ChatDetailScreen — focus lifecycle', () => {
  it('calls setViewingConversation and markConversationReadEverywhere on mount', () => {
    mockUseThreads.mockReturnValue(emptyThreadsState);
    const { markConversationReadEverywhere } = jest.requireMock(
      '../../services/conversationService',
    ) as { markConversationReadEverywhere: jest.Mock };
    renderScreen('Alice');

    expect(mockSetViewingConversation).toHaveBeenCalledWith('dm-conv-1');
    expect(markConversationReadEverywhere).toHaveBeenCalledWith('dm-conv-1');
  });

  it('calls setViewingConversation(null) on unmount', () => {
    mockUseThreads.mockReturnValue(emptyThreadsState);
    const renderer = renderScreen('Alice');

    mockSetViewingConversation.mockClear();
    act(() => {
      renderer.unmount();
    });

    expect(mockSetViewingConversation).toHaveBeenCalledWith(null);
  });
});

// ---------------------------------------------------------------------------
// Block filtering — list mode + search mode
// ---------------------------------------------------------------------------

describe('ChatDetailScreen — block filtering', () => {
  const now = Date.now();

  const threadByBlocked: Thread = makeThread({
    id: 'thread-blocked',
    conversationId: 'dm-conv-1',
    authorId: 'u-blocked',
    authorUsername: 'blockedUser',
    title: null,
    body: 'Blocked user message',
    contentType: 'text',
    pinned: false,
    replyCount: 0,
    lastReplyAt: null,
    createdAt: now,
    updatedAt: now,
    syncStatus: 'synced',
  });

  const threadByOk: Thread = makeThread({
    id: 'thread-ok',
    conversationId: 'dm-conv-1',
    authorId: 'u-ok',
    authorUsername: 'okUser',
    title: null,
    body: 'Allowed user message',
    contentType: 'text',
    pinned: false,
    replyCount: 0,
    lastReplyAt: null,
    createdAt: now,
    updatedAt: now,
    syncStatus: 'synced',
  });

  const blockedThreadsState = {
    ...emptyThreadsState,
    threads: {
      'thread-blocked': threadByBlocked,
      'thread-ok': threadByOk,
    },
    threadIdsByConversation: {
      'dm-conv-1': ['thread-blocked', 'thread-ok'],
    },
  };

  it('hides DM thread rows authored by blocked users', () => {
    mockUseThreads.mockReturnValue(blockedThreadsState);
    mockBlockedSet = new Set(['u-blocked']);

    const renderer = renderScreen('Bob');

    const allText = renderer.root.findAllByType('Text' as unknown as React.ComponentType);
    const blockedBody = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children === 'Blocked user message',
    );
    const okBody = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children === 'Allowed user message',
    );
    expect(blockedBody).toBeUndefined();
    expect(okBody).toBeDefined();
  });

  it('excludes blocked authors\' threads from search results in a DM', () => {
    mockUseThreads.mockReturnValue(blockedThreadsState);
    mockBlockedSet = new Set(['u-blocked']);
    mockSearchState = {
      searchText: 'message',
      setSearchText: jest.fn(),
      resultThreadIds: ['thread-blocked', 'thread-ok'],
      isSearching: true,
      clearSearch: jest.fn(),
    };

    const renderer = renderScreen('Bob');

    const allText = renderer.root.findAllByType('Text' as unknown as React.ComponentType);
    const blockedBody = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children === 'Blocked user message',
    );
    const okBody = allText.find(
      (node) =>
        typeof node.props.children === 'string' &&
        node.props.children === 'Allowed user message',
    );
    expect(blockedBody).toBeUndefined();
    expect(okBody).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Header actions: mute bell beside the compose "+" (#449)
// ---------------------------------------------------------------------------

describe('ChatDetailScreen — header mute bell', () => {
  it('renders BOTH the mute bell and the compose "+" in the header', () => {
    const renderer = renderScreen('Bob');

    expect(() => findByTestId(renderer.root, 'chat-mute-bell')).not.toThrow();
    const compose = findByTestId(renderer.root, 'chat-compose-button');
    expect(compose.props.accessibilityLabel).toBe('New thread');
  });

  it('the compose "+" still navigates to the composer', () => {
    const renderer = renderScreen('Bob');

    act(() => {
      findByTestId(renderer.root, 'chat-compose-button').props.onPress();
    });

    expect(mockNavigation.navigate).toHaveBeenCalledWith('ComposeChatThread', {
      groupId: 'dm-conv-1',
      isDm: true,
    });
  });

  it('the bell reflects the unmuted state', () => {
    const renderer = renderScreen('Bob');
    const bell = findByTestId(renderer.root, 'chat-mute-bell');

    expect(bell.props.accessibilityLabel).toBe('Mute this chat');
    expect(bell.props.accessibilityState).toEqual({ selected: false });
  });

  it('the bell reflects the muted state and swaps the glyph', () => {
    mockMutedTargets = { 'dm-conv-1': 'group' };
    const renderer = renderScreen('Bob');
    const bell = findByTestId(renderer.root, 'chat-mute-bell');

    expect(bell.props.accessibilityLabel).toBe('Unmute this chat');
    expect(bell.props.accessibilityState).toEqual({ selected: true });
    expect(
      renderer.root.findAll((n) => n.props.unified === '1F515').length,
    ).toBeGreaterThan(0);
  });

  it('tapping the bell mutes the conversation as a group target', () => {
    const renderer = renderScreen('Bob');

    act(() => {
      findByTestId(renderer.root, 'chat-mute-bell').props.onPress();
    });

    expect(mockToggleMute).toHaveBeenCalledWith('dm-conv-1', 'group');
  });
});

// ---------------------------------------------------------------------------
// Blocked DM peer (#908)
// ---------------------------------------------------------------------------

describe('ChatDetailScreen — blocked DM peer', () => {
  const PEER_ID = 'u-bob';

  /** The DM row as written since #908: the peer id is on the row. */
  function seedDmRow(): void {
    mockStoreConversations = {
      'dm-conv-1': {
        id: 'dm-conv-1',
        type: 'direct',
        name: 'bob',
        peerUserId: PEER_ID,
        memberCount: 2,
        active: true,
        lastMessageAt: null,
        unreadCount: 0,
        lastReadAt: null,
        createdAt: now,
        updatedAt: now,
      },
    };
  }

  function texts(renderer: ReactTestRenderer): unknown[] {
    return renderer.root
      .findAllByType('Text' as unknown as React.ComponentType)
      .map((node) => node.props.children);
  }

  function has(renderer: ReactTestRenderer, testID: string): boolean {
    return renderer.root.findAll((node) => node.props.testID === testID).length > 0;
  }

  it('replaces the empty state with the notice and drops the CTA and the "+"', () => {
    seedDmRow();
    mockBlockedUserIds = [PEER_ID];

    const renderer = renderScreen('Bob');

    expect(has(renderer, 'blocked-peer-notice')).toBe(true);
    expect(texts(renderer)).not.toContain('No messages yet\nStart the conversation!');
    expect(texts(renderer)).not.toContain('Send a Message');
    expect(has(renderer, 'chat-compose-button')).toBe(false);
    // The mute bell stays.
    expect(has(renderer, 'chat-mute-bell')).toBe(true);
  });

  it('renders the notice above the list when the user has older threads of their own', () => {
    seedDmRow();
    mockUseThreads.mockReturnValue(populatedThreadsState);
    mockBlockedUserIds = [PEER_ID];

    const renderer = renderScreen('Bob');

    expect(has(renderer, 'blocked-peer-notice')).toBe(true);
    // The existing thread is still readable (it is the viewer's own history).
    expect(texts(renderer)).toContain('First message in this DM');
    expect(has(renderer, 'chat-compose-button')).toBe(false);
  });

  it('keeps the normal empty state and the "+" when the peer is not blocked', () => {
    seedDmRow();

    const renderer = renderScreen('Bob');

    expect(has(renderer, 'blocked-peer-notice')).toBe(false);
    expect(texts(renderer)).toContain('No messages yet\nStart the conversation!');
    expect(has(renderer, 'chat-compose-button')).toBe(true);
  });

  it('uses the route recipientId hint when the conversation row is missing', () => {
    // A push tap or deep link can land here before the DM list has loaded.
    mockBlockedUserIds = [PEER_ID];

    const renderer = renderScreen('Bob', PEER_ID);

    expect(has(renderer, 'blocked-peer-notice')).toBe(true);
    expect(has(renderer, 'chat-compose-button')).toBe(false);
  });

  it('restores the composer entry points on an unblock', () => {
    seedDmRow();
    mockBlockedUserIds = [PEER_ID];
    const renderer = renderScreen('Bob');
    expect(has(renderer, 'chat-compose-button')).toBe(false);

    mockBlockedUserIds = [];
    act(() => {
      renderer.update(screenElement('Bob'));
    });

    expect(has(renderer, 'blocked-peer-notice')).toBe(false);
    expect(has(renderer, 'chat-compose-button')).toBe(true);
  });

  // `handleCompose`'s own `if (isBlocked) return` cannot be reached from the
  // committed tree: `isBlocked` gates BOTH the render of every control that
  // carries the callback AND the callback body, so any render that hands out
  // `handleCompose` has `isBlocked === false` in its closure. What IS testable
  // — and what the guard exists to protect — is the observable contract: while
  // blocked, pressing EVERYTHING the screen still renders opens no composer.
  it('opens no composer from any control still on screen while blocked', () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    seedDmRow();
    mockUseThreads.mockReturnValue(populatedThreadsState);
    mockBlockedUserIds = [PEER_ID];

    const renderer = renderScreen('Bob');

    // Composite nodes: `onPress` never reaches a host element (Touchable
    // translates it into responder props), so the host filter used elsewhere
    // in this suite would match nothing here.
    const pressables = renderer.root.findAll((node) => typeof node.props.onPress === 'function');
    // Positive control: the sweep has to actually find the controls that are
    // still rendered (the mute bell, the notice's Unblock, the rows).
    expect(pressables.length).toBeGreaterThan(0);

    act(() => {
      for (const node of pressables) node.props.onPress();
    });

    const composerCalls = [
      ...mockNavigation.navigate.mock.calls,
      ...mockNavigation.push.mock.calls,
    ].filter(([routeName]) => routeName === 'ComposeChatThread');
    expect(composerCalls).toEqual([]);
    alertSpy.mockRestore();
  });

  it('resolves the peer from contacts when the row predates #908', () => {
    mockStoreConversations = {
      'dm-conv-1': {
        id: 'dm-conv-1',
        type: 'direct',
        name: 'bob',
        memberCount: 2,
        active: true,
        lastMessageAt: null,
        unreadCount: 0,
        lastReadAt: null,
        createdAt: now,
        updatedAt: now,
      },
    };
    mockStoreContacts = {
      [PEER_ID]: { id: PEER_ID, username: 'bob', conversationIds: ['dm-conv-1'] },
    };
    mockBlockedUserIds = [PEER_ID];

    const renderer = renderScreen('Bob');

    expect(has(renderer, 'blocked-peer-notice')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Group-key failures on the read surface (#912)
//
// This is the reported #912 screen: a DM whose key had been wrapped to the
// member's pre-reset identity key rendered "No messages yet / Start the
// conversation!" over a conversation full of history.
// ---------------------------------------------------------------------------

describe('ChatDetailScreen — group key (#912)', () => {
  // Pinned as literals, never imported from utils/errorMessages.
  const UNREADABLE =
    "This device can't open this conversation's encryption key. Another member needs to open Orbital to re-send it.";
  const PENDING_NOTICE = 'Re-sending encryption key…';

  /** Render and flush the load effect's promise. */
  async function render(): Promise<ReactTestRenderer> {
    const renderer = renderScreen('Bob');
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    return renderer;
  }

  async function rerender(renderer: ReactTestRenderer): Promise<void> {
    await act(async () => {
      renderer.update(screenElement('Bob'));
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }

  function count(renderer: ReactTestRenderer, testID: string): number {
    return renderer.root.findAll((node) => node.props.testID === testID).length;
  }

  function texts(renderer: ReactTestRenderer): string[] {
    return renderer.root
      .findAllByType('Text' as unknown as React.ComponentType)
      .map((node) => node.props.children)
      .filter((c): c is string => typeof c === 'string');
  }

  afterEach(() => {
    mockLoadThreadsForGroup.mockResolvedValue([]);
  });

  it('replaces the create-first empty state with the pending notice', async () => {
    mockLoadThreadsForGroup.mockRejectedValueOnce(pendingWrap());

    const renderer = await render();

    expect(count(renderer, 'group-key-pending-banner')).toBeGreaterThan(0);
    const rendered = texts(renderer);
    expect(rendered).toContain(PENDING_NOTICE);
    expect(rendered.join('\n')).not.toContain('No messages yet');
    expect(rendered).not.toContain('Send a Message');
    expect(count(renderer, 'group-key-pending-body')).toBeGreaterThan(0);
  });

  it('shows the outcome copy in place of the empty state', async () => {
    mockLoadThreadsForGroup.mockRejectedValueOnce(unwrapFailure('exhausted'));

    const renderer = await render();

    expect(count(renderer, 'group-key-failure-notice')).toBeGreaterThan(0);
    const rendered = texts(renderer);
    expect(rendered).toContain(UNREADABLE);
    expect(rendered.join('\n')).not.toContain('No messages yet');
    expect(count(renderer, 'group-key-pending-banner')).toBe(0);
  });

  it('keeps the normal empty state for a failure that is not a key failure', async () => {
    mockLoadThreadsForGroup.mockRejectedValueOnce(new Error('network down'));

    const renderer = await render();

    expect(texts(renderer).join('\n')).toContain('No messages yet');
    expect(count(renderer, 'group-key-pending-banner')).toBe(0);
    expect(count(renderer, 'group-key-failure-notice')).toBe(0);
  });

  it('lets the blocked-peer notice win over a key notice', async () => {
    // A block is the user's own decision; a key problem is not actionable.
    mockStoreConversations = {
      'dm-conv-1': { id: 'dm-conv-1', type: 'direct', peerUserId: 'u-bob', name: 'bob' },
    };
    mockBlockedUserIds = ['u-bob'];
    mockLoadThreadsForGroup.mockRejectedValueOnce(pendingWrap());

    const renderer = await render();

    expect(count(renderer, 'blocked-peer-notice')).toBeGreaterThan(0);
    expect(count(renderer, 'group-key-pending-body')).toBe(0);
  });

  it('reloads and clears the notice when the generation is bumped (D11)', async () => {
    mockLoadThreadsForGroup.mockRejectedValueOnce(pendingWrap());

    const renderer = await render();
    expect(count(renderer, 'group-key-pending-banner')).toBeGreaterThan(0);
    expect(mockLoadThreadsForGroup).toHaveBeenCalledTimes(1);

    // The heal lands: handleWrappedKeyDelivered fetched the delivered key and
    // bumped the counter. The OPEN screen reloads itself (B2).
    mockKeyGeneration = 1;
    await rerender(renderer);

    expect(mockLoadThreadsForGroup).toHaveBeenCalledTimes(2);
    expect(count(renderer, 'group-key-pending-banner')).toBe(0);
    expect(texts(renderer).join('\n')).toContain('No messages yet');
  });

  it('does not reload while the generation is unchanged', async () => {
    const renderer = await render();
    expect(mockLoadThreadsForGroup).toHaveBeenCalledTimes(1);

    await rerender(renderer);

    expect(mockLoadThreadsForGroup).toHaveBeenCalledTimes(1);
  });

  // The milder form of the ThreadsScreen leak: a params-in-place navigate to
  // another DM keeps this mount, so the previous conversation's key state has
  // to go with it. The second load fails for a NON-key reason, which leaves
  // the flags alone — so only the conversation change itself can clear them.
  it('drops the notice when the route points at another conversation', async () => {
    mockLoadThreadsForGroup.mockRejectedValueOnce(unwrapFailure('refused'));

    const renderer = await render();
    expect(count(renderer, 'group-key-failure-notice')).toBeGreaterThan(0);

    mockLoadThreadsForGroup.mockRejectedValueOnce(new Error('network down'));
    await act(async () => {
      renderer.update(screenElement('Bob', undefined, 'dm-conv-2'));
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(count(renderer, 'group-key-failure-notice')).toBe(0);
    expect(texts(renderer).join('\n')).toContain('No messages yet');
    expect(mockLoadThreadsForGroup).toHaveBeenLastCalledWith('dm-conv-2', { tail: 'drop' });
  });

  // `loadThreadsForGroup` is not cancellable, so the first DM's rejection can
  // land after the screen has re-pointed. Its verdict must be dropped.
  it('ignores a rejection that lands after the route re-pointed', async () => {
    mockLoadThreadsForGroup.mockRejectedValueOnce(pendingWrap());
    mockLoadThreadsForGroup.mockRejectedValueOnce(new Error('network down'));

    // Rendered but NOT flushed: the first DM's load is still in flight.
    const renderer = renderScreen('Bob');
    await act(async () => {
      renderer.update(screenElement('Bob', undefined, 'dm-conv-2'));
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(count(renderer, 'group-key-pending-banner')).toBe(0);
    expect(count(renderer, 'group-key-pending-body')).toBe(0);
    expect(texts(renderer).join('\n')).toContain('No messages yet');
  });

  // -------------------------------------------------------------------------
  // Pull-to-refresh re-classification (#940)
  //
  // The pull used to swallow every rejection, so a key verdict could only ever
  // be revised by a remount or a heal bump: the "key is being re-sent" banner
  // sat through the very refresh meant to re-classify it. Most visible after
  // #938's 24h bound, which turns a long-pending wrap into `stale_pending` —
  // the screen kept promising a re-send that was never coming.
  //
  // Every case here needs ROWS. The RefreshControl hangs off the FlatList, and
  // with no rows this screen renders the empty state instead, so there is
  // nothing to pull.
  // -------------------------------------------------------------------------

  describe('pull-to-refresh', () => {
    const MESSAGE_BODY = 'First message in this DM';

    beforeEach(() => {
      mockUseThreads.mockReturnValue(populatedThreadsState);
    });

    afterEach(() => {
      // Hand the surrounding empty-state cases their world back.
      mockUseThreads.mockReturnValue(emptyThreadsState);
    });

    /**
     * The one list that owns the RefreshControl. HOST nodes only: `data` and
     * `refreshControl` are both spread all the way down from Animated.FlatList
     * through VirtualizedList to the ScrollView, so six instances carry them
     * and exactly one of them is the host. Asserted UNIQUE either way — a
     * second match would mean this finder had quietly started driving a
     * different list than the one under test.
     */
    function refreshList(renderer: ReactTestRenderer): ReactTestInstance {
      const nodes = renderer.root.findAll(
        (n) =>
          typeof n.type === 'string' &&
          Array.isArray(n.props.data) &&
          n.props.refreshControl != null,
      );
      expect(nodes).toHaveLength(1);
      return nodes[0];
    }

    function hasRows(renderer: ReactTestRenderer): boolean {
      return texts(renderer).includes(MESSAGE_BODY);
    }

    /** Pull, and let the refresh settle. `handleRefresh` never rejects. */
    async function pull(renderer: ReactTestRenderer): Promise<void> {
      const { onRefresh } = refreshList(renderer).props.refreshControl.props;
      await act(async () => {
        await onRefresh();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
    }

    /**
     * Pull, run `during` while the refresh is STILL in flight, then let it
     * settle. The pull is only STARTED here: `during` runs with no await in
     * between, so no microtask — and therefore no `.catch` continuation — can
     * run before it.
     */
    async function pullThen(renderer: ReactTestRenderer, during: () => void): Promise<void> {
      const { onRefresh } = refreshList(renderer).props.refreshControl.props;
      await act(async () => {
        const pending = onRefresh();
        during();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        await pending;
      });
    }

    // #937/#938: past the 24h bound the crypto layer stops raising
    // PendingWrapError and raises `stale_pending` instead. The pull is the only
    // thing that re-asks, so it is the only thing that can take the banner
    // down — which is exactly what it used to refuse to do.
    it('replaces the pending banner with the failure verdict on a refresh', async () => {
      mockLoadThreadsForGroup.mockRejectedValueOnce(pendingWrap());

      const renderer = await render();
      expect(count(renderer, 'group-key-pending-banner')).toBeGreaterThan(0);

      mockLoadThreadsForGroup.mockRejectedValueOnce(unwrapFailure('stale_pending'));
      await pull(renderer);

      // THE #940 assertion: the old handleRefresh swallowed the rejection, so
      // this banner survived the pull.
      expect(count(renderer, 'group-key-pending-banner')).toBe(0);
      expect(hasRows(renderer)).toBe(true);

      // This screen has no rows-present surface for a terminal verdict — the
      // notice replaces the EMPTY state — so the verdict the refresh recorded
      // is read where it renders: the same mount with the rows gone. Had the
      // refresh written nothing, this would be the create-first empty state.
      mockUseThreads.mockReturnValue(emptyThreadsState);
      await rerender(renderer);

      expect(count(renderer, 'group-key-failure-notice')).toBeGreaterThan(0);
      expect(texts(renderer)).toContain(UNREADABLE);
    });

    it('clears the pending banner when the refresh succeeds', async () => {
      mockLoadThreadsForGroup.mockRejectedValueOnce(pendingWrap());

      const renderer = await render();
      expect(count(renderer, 'group-key-pending-banner')).toBeGreaterThan(0);

      mockLoadThreadsForGroup.mockResolvedValueOnce([]);
      await pull(renderer);

      expect(count(renderer, 'group-key-pending-banner')).toBe(0);
      expect(count(renderer, 'group-key-failure-notice')).toBe(0);
      expect(hasRows(renderer)).toBe(true);
    });

    // The other half of the contract: the pull may re-classify a key verdict,
    // but a network blip is not a re-classification. Clearing here would drop
    // a real verdict on every failed pull.
    it('keeps the pending banner when the refresh fails for a non-key reason', async () => {
      mockLoadThreadsForGroup.mockRejectedValueOnce(pendingWrap());

      const renderer = await render();
      expect(count(renderer, 'group-key-pending-banner')).toBeGreaterThan(0);

      mockLoadThreadsForGroup.mockRejectedValueOnce(new Error('network down'));
      await pull(renderer);

      expect(count(renderer, 'group-key-pending-banner')).toBeGreaterThan(0);
      expect(count(renderer, 'group-key-failure-notice')).toBe(0);
      expect(hasRows(renderer)).toBe(true);
    });

    // `loadThreadsForGroup` is not cancellable and a params-in-place navigate
    // keeps this mount, so a pull on one DM can settle while another DM is on
    // screen. The second load fails for a NON-key reason, which writes nothing
    // — so anything on screen at the end came from the stale refresh.
    it('drops a refresh verdict that settles after a conversation switch', async () => {
      const renderer = await render();
      expect(count(renderer, 'group-key-pending-banner')).toBe(0);

      mockLoadThreadsForGroup.mockRejectedValueOnce(unwrapFailure('stale_pending'));
      mockLoadThreadsForGroup.mockRejectedValueOnce(new Error('network down'));
      await pullThen(renderer, () => {
        renderer.update(screenElement('Bob', undefined, 'dm-conv-2'));
      });

      expect(mockLoadThreadsForGroup).toHaveBeenLastCalledWith('dm-conv-2', { tail: 'drop' });
      expect(count(renderer, 'group-key-failure-notice')).toBe(0);
      expect(count(renderer, 'group-key-pending-banner')).toBe(0);
      expect(texts(renderer).join('\n')).toContain('No messages yet');
    });

    // The user can pop this screen mid-pull, which `conversationIdRef` cannot
    // see: it is a render-synced mirror, and an unmount is not a render.
    it('writes nothing and does not throw when the refresh settles after unmount', async () => {
      const renderer = await render();

      mockLoadThreadsForGroup.mockRejectedValueOnce(unwrapFailure('stale_pending'));

      await expect(
        pullThen(renderer, () => {
          renderer.unmount();
        }),
      ).resolves.toBeUndefined();

      // The pull itself was the last load, and a pull KEEPS the walked tail.
      expect(mockLoadThreadsForGroup).toHaveBeenLastCalledWith('dm-conv-1', { tail: 'keep' });
    });
  });
});

// ---------------------------------------------------------------------------
// Load more — the thread-list cursor walk (#923)
// ---------------------------------------------------------------------------

/**
 * The hook under the screen is REAL in these cases: the mocked seams are the
 * three `threadService` functions and the paging slot `threadListWalk` would
 * have written. What is being pinned is the SCREEN's wiring — which gesture
 * reaches the walk, which option each load passes, and what the member sees
 * when a page fails or renders nothing.
 *
 * The one difference from ThreadsScreen is the reason this block exists
 * separately: a DM passes `requireFirstScroll`, because `onEndReached` also
 * fires on a content-size change and a five-message DM must not send walk
 * requests nobody asked for every time it is opened (#886).
 */
describe('ChatDetailScreen — load more (#923)', () => {
  /** Seed `count` DM rows into the threads slice (0 = a DM that renders none). */
  function setRows(count: number): void {
    const threads: Record<string, Thread> = {};
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = `thread-${i}`;
      ids.push(id);
      threads[id] = makeThread({
        id,
        conversationId: 'dm-conv-1',
        authorId: 'user-2',
        authorUsername: 'bob',
        title: null,
        body: `Message ${i}`,
        createdAt: now - i * 1000,
        updatedAt: now - i * 1000,
        lastReplyAt: null,
      });
    }
    mockUseThreads.mockReturnValue({
      ...emptyThreadsState,
      threads,
      threadIdsByConversation: count > 0 ? { 'dm-conv-1': ids } : {},
    });
  }

  function flush(): Promise<void> {
    return new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  async function render(conversationId?: string): Promise<ReactTestRenderer> {
    const renderer = renderScreen('Bob', undefined, conversationId);
    await act(async () => {
      await flush();
    });
    return renderer;
  }

  async function rerender(
    renderer: ReactTestRenderer,
    conversationId?: string,
  ): Promise<void> {
    await act(async () => {
      renderer.update(screenElement('Bob', undefined, conversationId));
    });
    await act(async () => {
      await flush();
    });
  }

  function find(renderer: ReactTestRenderer, testID: string): number {
    return renderer.root.findAll((node) => node.props.testID === testID).length;
  }

  function texts(renderer: ReactTestRenderer): string[] {
    return renderer.root
      .findAllByType('Text' as unknown as React.ComponentType)
      .map((node) => node.props.children)
      .filter((c): c is string => typeof c === 'string');
  }

  /**
   * The ONE list host node — keyed on `data` + `refreshControl`, the pair the
   * pull-to-refresh block already uses: both are spread all the way down to
   * the ScrollView, and exactly one of the carriers is a host.
   */
  function listProps(renderer: ReactTestRenderer): Record<string, unknown> {
    const nodes = renderer.root.findAll(
      (n) =>
        typeof n.type === 'string' &&
        Array.isArray(n.props.data) &&
        n.props.refreshControl != null,
    );
    expect(nodes).toHaveLength(1);
    return nodes[0].props as Record<string, unknown>;
  }

  /**
   * The props the SCREEN passed, from the outermost composite list node.
   * `onScrollBeginDrag` has to be read here rather than off the host:
   * VirtualizedList substitutes a handler of its own, which wants a real
   * scroll event, before the prop reaches the ScrollView.
   */
  function screenListProps(renderer: ReactTestRenderer): Record<string, unknown> {
    const nodes = renderer.root.findAll(
      (n) =>
        typeof n.type !== 'string' &&
        Array.isArray(n.props.data) &&
        n.props.refreshControl != null,
    );
    expect(nodes.length).toBeGreaterThan(0);
    return nodes[0].props as Record<string, unknown>;
  }

  /** The gesture the DM gate is waiting for. */
  function beginDrag(renderer: ReactTestRenderer): void {
    const onScrollBeginDrag = screenListProps(renderer).onScrollBeginDrag as () => void;
    expect(typeof onScrollBeginDrag).toBe('function');
    act(() => {
      onScrollBeginDrag();
    });
  }

  async function endReach(renderer: ReactTestRenderer, times = 1): Promise<void> {
    const onEndReached = listProps(renderer).onEndReached as () => void;
    await act(async () => {
      for (let i = 0; i < times; i++) onEndReached();
      await flush();
    });
  }

  /** The footer's "Load more" row, by the component node that owns onPress. */
  function retryRow(renderer: ReactTestRenderer): { onPress: () => void } | null {
    const nodes = renderer.root.findAll(
      (n) => n.props.testID === 'thread-list-footer-retry' && typeof n.props.onPress === 'function',
    );
    return nodes.length === 0 ? null : (nodes[0].props as { onPress: () => void });
  }

  beforeEach(() => {
    setRows(3);
    mockThreadListPaging = {
      hasMore: true,
      loadingMore: false,
      loadMoreFailed: false,
      totalCount: 100,
      reopenCount: 0,
    };
  });

  describe('the first-scroll gate (#886)', () => {
    it('ignores an end-reach before the member has dragged, then walks once per reach', async () => {
      // A page that adds ids with no filter active IS growth, so the loop stops
      // after one: what is pinned after the gate opens is the ref guard.
      mockLoadMoreThreadsForGroup.mockResolvedValue({
        status: 'loaded',
        newIdCount: 30,
        hasMore: true,
      });
      const renderer = await render();

      // `onEndReached` fires on the content-size change of a short DM. Nothing
      // may go out: the member has not asked for anything yet.
      await endReach(renderer, 2);
      expect(mockLoadMoreThreadsForGroup).not.toHaveBeenCalled();

      beginDrag(renderer);
      await endReach(renderer, 3);

      expect(mockLoadMoreThreadsForGroup).toHaveBeenCalledTimes(1);
      expect(mockLoadMoreThreadsForGroup).toHaveBeenCalledWith('dm-conv-1');
    });
  });

  describe('the follow-up loop', () => {
    it('keeps paging while pages add no ids, and stops when one does', async () => {
      mockLoadMoreThreadsForGroup
        .mockResolvedValueOnce({ status: 'loaded', newIdCount: 0, hasMore: true })
        .mockResolvedValueOnce({ status: 'loaded', newIdCount: 0, hasMore: true })
        .mockResolvedValueOnce({ status: 'loaded', newIdCount: 12, hasMore: true });

      const renderer = await render();
      beginDrag(renderer);
      await endReach(renderer);

      expect(mockLoadMoreThreadsForGroup).toHaveBeenCalledTimes(3);
    });
  });

  describe('a walk that stops short', () => {
    it('turns a failed page into a tappable Load more row that retries', async () => {
      mockLoadMoreThreadsForGroup.mockRejectedValueOnce(new Error('network down'));

      const renderer = await render();
      beginDrag(renderer);
      await endReach(renderer);

      const row = retryRow(renderer);
      expect(row).not.toBeNull();
      // A real frame, not hitSlop: the footer's parent is short (#888).
      const frame = renderer.root.findAll(
        (n) => n.props.testID === 'thread-list-footer-retry' && n.props.accessibilityRole === 'button',
      );
      expect(frame.length).toBeGreaterThan(0);

      mockLoadMoreThreadsForGroup.mockResolvedValue({
        status: 'loaded',
        newIdCount: 20,
        hasMore: true,
      });
      await act(async () => {
        row?.onPress();
        await flush();
      });

      expect(mockLoadMoreThreadsForGroup).toHaveBeenCalledTimes(2);
      expect(retryRow(renderer)).toBeNull();
    });

    it('a 429 stops chaining and offers the retry', async () => {
      mockLoadMoreThreadsForGroup.mockResolvedValue({
        status: 'rate-limited',
        newIdCount: 0,
        hasMore: true,
      });

      const renderer = await render();
      beginDrag(renderer);
      await endReach(renderer);

      expect(mockLoadMoreThreadsForGroup).toHaveBeenCalledTimes(1);
      expect(retryRow(renderer)).not.toBeNull();
    });

  });

  describe('a DM that renders nothing but has more', () => {
    it('shows the paging branch instead of "Start the conversation!"', async () => {
      // THE case this branch exists for: the whole head page is a blocked
      // author, so the DM renders nothing while the server says there are 100
      // threads. "Start the conversation!" would be a lie about a DM full of
      // history.
      setRows(0);
      const renderer = await render();

      expect(find(renderer, 'chat-paging-empty')).toBeGreaterThan(0);
      expect(texts(renderer).join('\n')).not.toContain('No messages yet');
      expect(texts(renderer)).not.toContain('Send a Message');
      // An empty list cannot be scrolled, and the DM gate is still closed, so
      // nothing walks on its own — the member decides (#886).
      expect(mockLoadMoreThreadsForGroup).not.toHaveBeenCalled();
      // ...and the branch is not a blank box: an unscrollable list can never
      // open the first-scroll gate, so the hook marks the walk stalled on the
      // AUTO trigger and the member gets the one gesture that still reaches
      // it. (This assertion is the fix for a gap the suite found first: the
      // auto-fill used to return at the gate silently, leaving an empty
      // centred View with no way out.)
      expect(retryRow(renderer)).not.toBeNull();
    });

    it('offers a tappable row that walks, with no scroll the list could not take', async () => {
      // The store's own failure flag is enough to render the row, and a TAP is
      // the gesture the first-scroll gate was waiting for — so the one thing
      // the member can do on an unscrollable list does reach the walk.
      setRows(0);
      mockThreadListPaging = { ...mockThreadListPaging, loadMoreFailed: true };
      mockLoadMoreThreadsForGroup.mockResolvedValue({
        status: 'loaded',
        newIdCount: 20,
        hasMore: true,
      });

      const renderer = await render();
      expect(find(renderer, 'chat-paging-empty')).toBeGreaterThan(0);
      const row = retryRow(renderer);
      expect(row).not.toBeNull();
      // A real ≥44pt frame, not hitSlop: slop escaping a short parent is
      // clipped in this repo (#888).
      expect(
        renderer.root.findAll(
          (n) =>
            n.props.testID === 'thread-list-footer-retry' &&
            n.props.accessibilityRole === 'button',
        ).length,
      ).toBeGreaterThan(0);
      expect(mockLoadMoreThreadsForGroup).not.toHaveBeenCalled();

      await act(async () => {
        row?.onPress();
        await flush();
      });

      expect(mockLoadMoreThreadsForGroup).toHaveBeenCalledWith('dm-conv-1');
    });

    it('still shows the create-first empty state when there is nothing more', async () => {
      setRows(0);
      mockThreadListPaging = { ...mockThreadListPaging, hasMore: false };
      const renderer = await render();

      expect(find(renderer, 'chat-paging-empty')).toBe(0);
      expect(texts(renderer).join('\n')).toContain('No messages yet');
      expect(texts(renderer)).toContain('Send a Message');
      expect(mockLoadMoreThreadsForGroup).not.toHaveBeenCalled();
    });

    describe('which notice wins', () => {
      it('the blocked-peer notice outranks the paging branch', async () => {
        setRows(0);
        mockStoreConversations = {
          'dm-conv-1': { id: 'dm-conv-1', type: 'direct', peerUserId: 'u-bob', name: 'bob' },
        };
        mockBlockedUserIds = ['u-bob'];

        const renderer = await render();

        expect(find(renderer, 'blocked-peer-notice')).toBeGreaterThan(0);
        expect(find(renderer, 'chat-paging-empty')).toBe(0);
      });

      it('the key-pending banner outranks the paging branch', async () => {
        setRows(0);
        mockLoadThreadsForGroup.mockRejectedValueOnce(pendingWrap());

        const renderer = await render();

        expect(find(renderer, 'group-key-pending-body')).toBeGreaterThan(0);
        expect(find(renderer, 'chat-paging-empty')).toBe(0);
      });

      it('the key-failure notice outranks the paging branch', async () => {
        setRows(0);
        mockLoadThreadsForGroup.mockRejectedValueOnce(unwrapFailure('exhausted'));

        const renderer = await render();

        expect(find(renderer, 'group-key-failure-notice')).toBeGreaterThan(0);
        expect(find(renderer, 'chat-paging-empty')).toBe(0);
      });
    });
  });

  describe('which load keeps the walked tail', () => {
    it('drops it on the first load and on a conversation change, keeps it on a key heal', async () => {
      const renderer = await render();
      expect(mockLoadThreadsForGroup).toHaveBeenLastCalledWith('dm-conv-1', { tail: 'drop' });

      // A heal bump re-reads the SAME DM's head page: dropping the tail here
      // would yank the member back to the top of a list they walked.
      mockKeyGeneration = 1;
      await rerender(renderer);
      expect(mockLoadThreadsForGroup).toHaveBeenLastCalledWith('dm-conv-1', { tail: 'keep' });

      // A params-in-place navigate to another DM keeps this mount, and the
      // walked tail belongs to the DM being left.
      await rerender(renderer, 'dm-conv-2');
      expect(mockLoadThreadsForGroup).toHaveBeenLastCalledWith('dm-conv-2', { tail: 'drop' });
    });

    it('pull-to-refresh keeps it', async () => {
      const renderer = await render();
      const refreshControl = listProps(renderer).refreshControl as {
        props: { onRefresh: () => Promise<void> };
      };

      await act(async () => {
        await refreshControl.props.onRefresh();
        await flush();
      });

      expect(mockLoadThreadsForGroup).toHaveBeenLastCalledWith('dm-conv-1', { tail: 'keep' });
    });
  });

  describe('leaving the conversation', () => {
    it('leaves the OLD DM when the route re-points in place', async () => {
      const renderer = await render();
      expect(mockLeaveThreadList).not.toHaveBeenCalled();

      await rerender(renderer, 'dm-conv-2');

      expect(mockLeaveThreadList).toHaveBeenCalledWith('dm-conv-1');
      expect(mockLeaveThreadList).not.toHaveBeenCalledWith('dm-conv-2');
    });

    it('leaves on unmount', async () => {
      const renderer = await render();
      act(() => {
        renderer.unmount();
      });

      expect(mockLeaveThreadList).toHaveBeenCalledWith('dm-conv-1');
    });
  });

  describe('search', () => {
    it('does not walk while the screen is searching', async () => {
      mockSearchState = { ...mockSearchState, isSearching: true, resultThreadIds: ['thread-0'] };
      const renderer = await render();
      beginDrag(renderer);
      await endReach(renderer);

      expect(mockLoadMoreThreadsForGroup).not.toHaveBeenCalled();
      expect(listProps(renderer).ListFooterComponent).toBeNull();
    });

    it('hydrates result entities the walk trim dropped', async () => {
      mockSearchState = {
        ...mockSearchState,
        isSearching: true,
        resultThreadIds: ['thread-0', 'trimmed-1'],
      };
      await render();

      // The options argument is inert for DMs (nothing here is ever
      // quarantined) and passed anyway, so this call site reads the same as
      // ThreadsScreen's, where it is load-bearing.
      expect(mockEnsureThreadEntitiesCached).toHaveBeenCalledWith(['thread-0', 'trimmed-1'], {
        excludeQuarantined: true,
      });
    });

    it('renders a result whose entity is in the map and skips one that is not', async () => {
      mockSearchState = {
        ...mockSearchState,
        isSearching: true,
        resultThreadIds: ['thread-1', 'trimmed-1'],
      };
      const renderer = await render();

      expect(texts(renderer)).toContain('Message 1');
    });

    it('scrolls to the top on ENTERING search, and not on leaving it', async () => {
      const scrollSpy = jest.fn();
      const renderer = await render();
      // The instance `flatListRef` points at. NOT the outermost list node:
      // `Animated.FlatList` is a forwardRef wrapper with no instance of its
      // own, and stubbing nothing would make this case pass by default.
      const instance = renderer.root
        .findAll((n) => typeof n.type !== 'string' && typeof n.props.data !== 'undefined')
        .map((n) => (n as unknown as { instance: { scrollToOffset?: unknown } | null }).instance)
        .find((i) => i != null && typeof i.scrollToOffset === 'function');
      expect(instance).toBeDefined();
      (instance as { scrollToOffset: unknown }).scrollToOffset = scrollSpy;

      mockSearchState = { ...mockSearchState, isSearching: true, resultThreadIds: ['thread-1'] };
      await rerender(renderer);
      const scrollsOnEnter = scrollSpy.mock.calls.length;
      expect(scrollsOnEnter).toBeGreaterThan(0);

      mockSearchState = { ...mockSearchState, isSearching: false, resultThreadIds: [] };
      await rerender(renderer);

      // Entering scrolls; LEAVING must not add one — a walked list's position
      // survives the search overlay (#923).
      expect(scrollSpy.mock.calls.length).toBe(scrollsOnEnter);
    });
  });

  describe('a reopen that drops the walked tail', () => {
    /** The instance `flatListRef` points at, with its scroll stubbed. */
    function stubScroll(renderer: ReactTestRenderer): jest.Mock {
      const scrollSpy = jest.fn();
      const instance = renderer.root
        .findAll((n) => typeof n.type !== 'string' && typeof n.props.data !== 'undefined')
        .map((n) => (n as unknown as { instance: { scrollToOffset?: unknown } | null }).instance)
        .find((i) => i != null && typeof i.scrollToOffset === 'function');
      expect(instance).toBeDefined();
      (instance as { scrollToOffset: unknown }).scrollToOffset = scrollSpy;
      return scrollSpy;
    }

    it('scrolls the DM list back to its top, and re-closes the gate', async () => {
      // A page that adds ids with no filter active IS growth, so one reach is
      // one request: what this case counts is reaches that got through.
      mockLoadMoreThreadsForGroup.mockResolvedValue({
        status: 'loaded',
        newIdCount: 30,
        hasMore: true,
      });
      const renderer = await render();
      const scrollSpy = stubScroll(renderer);
      beginDrag(renderer);
      await endReach(renderer);
      expect(mockLoadMoreThreadsForGroup).toHaveBeenCalledTimes(1);

      // A re-render that is not a reopen moves nothing.
      await rerender(renderer);
      expect(scrollSpy).not.toHaveBeenCalled();

      mockThreadListPaging = { ...mockThreadListPaging, reopenCount: 1 };
      await rerender(renderer);

      expect(scrollSpy).toHaveBeenCalledTimes(1);
      expect(scrollSpy).toHaveBeenCalledWith({ offset: 0, animated: false });

      // ...and the content-size `onEndReached` that follows the trim must not
      // walk the DM straight back down (#886): a fresh drag is the way back.
      await endReach(renderer);
      expect(mockLoadMoreThreadsForGroup).toHaveBeenCalledTimes(1);
      beginDrag(renderer);
      await endReach(renderer);
      expect(mockLoadMoreThreadsForGroup).toHaveBeenCalledTimes(2);
    });

    it('does not scroll when the route re-points at another DM', async () => {
      const renderer = await render();
      const scrollSpy = stubScroll(renderer);

      // dm-conv-2's counter is its own walk's, not this list's.
      mockThreadListPaging = { ...mockThreadListPaging, reopenCount: 7 };
      await rerender(renderer, 'dm-conv-2');

      expect(scrollSpy).not.toHaveBeenCalled();
    });
  });

  it('anchors the viewport and clips subviews on iOS', async () => {
    const renderer = await render();
    const props = listProps(renderer);

    // The threshold keeps a member at the top AT the top when rows land above
    // the anchor (first activity of a new day); without it they are hidden.
    expect(props.maintainVisibleContentPosition).toEqual({
      minIndexForVisible: 0,
      autoscrollToTopThreshold: 16,
    });
    expect(props.onEndReachedThreshold).toBe(0.3);
    // Platform in jest is ios: the pair ships together there.
    expect(props.removeClippedSubviews).toBe(true);
  });
});
