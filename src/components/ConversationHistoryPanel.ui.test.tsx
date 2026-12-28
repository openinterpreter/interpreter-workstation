import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Sidebar } from './Sidebar';
import { useLayoutIpcListeners } from '../hooks/useLayoutIpcListeners';
import { useTabOpeners } from '../hooks/useTabOpeners';
import { EXPLORER_BUTTON_ID } from '../../shared/element-ids';
import { nativeLocalProfile } from '../../shared/nativeLocal';
import { profileToModelConfig } from '../../shared/types/profile';
import { flushLayoutState, loadLayoutState } from '../utils/layoutPersistence';
import type { LayoutState } from '../../shared/types/layout';

import { ConversationHistoryPanel, type ConversationPreview } from './ConversationHistoryPanel';

const layoutState = vi.hoisted(() => ({
  current: {
    state: {
      tabs: {},
      tree: {
        kind: 'pane',
        id: 'pane-one',
        tabIds: [],
        activeTabId: null,
      },
      sidebarPane: null,
    } as Pick<LayoutState, 'tabs' | 'tree' | 'sidebarPane'>,
    updateTab: vi.fn(),
    closeTab: vi.fn(),
    setActiveTab: vi.fn(),
    setSidebarActiveTab: vi.fn(),
    setRightSidebarOpen: vi.fn(),
    setActiveTabRegion: vi.fn(),
    updateTabLabel: vi.fn(),
  },
}));

const translationMocks = vi.hoisted(() => ({
  t: (key: string) => ({
    'common.newAgent': 'New Agent',
    'panel.history.archived': 'Archived',
    'panel.history.hideArchived': 'Hide archived',
    'panel.history.showArchived': 'Show archived',
    'panel.history.loading': 'Loading...',
    'panel.history.noConversations': 'No conversations',
    'panel.history.recent': 'Recent',
    'panel.history.untitled': 'Untitled',
    'help.history.search.title': 'Search conversations',
    'help.history.search.description': 'Find earlier chats by title or preview text.',
  }[key] ?? key),
}));

vi.mock('../hooks/useLayout', () => ({
  useLayout: () => ({
    ...layoutState.current,
    state: { ...layoutState.current.state, leftSidebar: { activeTab: 'explorer' }, rightSidebar: { isOpen: false } },
  }),
}));

vi.mock('../hooks/useAgentActivityMap', () => ({
  useAgentActivityMap: () => new Map(),
}));

vi.mock('../hooks/usePendingApprovalsByAgent', () => ({
  usePendingApprovalsByAgent: () => new Map(),
}));

vi.mock('../api', () => ({ getWorkspace: async () => ({ workspace: null }) }));
vi.mock('../contexts/CommandOverlayContext', () => ({ useCommandOverlay: () => ({}) }));
vi.mock('./RightPanel', () => ({ dispatchRightPanelTab: vi.fn() }));
vi.mock('./InboxSidebar', () => ({ InboxSidebar: () => null }));
vi.mock('./ContextMenu', () => ({ ContextMenu: () => null }));
vi.mock('@/ipc', () => ({
  getRuntimeSystemInfo: () => ({ platform: 'darwin' }),
  workspace: { onChanged: () => () => {}, onFilesChanged: () => () => {} },
  files: { onRefreshed: () => () => {} },
  browser: { onTabCreated: () => () => {}, onTabClosed: () => () => {} },
  tabs: { onClose: () => () => {}, onNew: () => () => {}, onNext: () => () => {},
    onPrevious: () => () => {}, onGoTo: () => () => {} },
  quickActions: { onQuickOpen: () => () => {}, onToggleExplorer: () => () => {}, onFocusAgent: () => () => {},
    onOpenInbox: () => () => {}, onOpenSettings: () => () => {} },
  workstation: { onOpenFile: () => () => {}, onOpenUrl: () => () => {}, onCloseTab: () => () => {},
    onFocusTab: () => () => {}, onToggleSidebar: () => () => {} },
  agentTabs: { onCreateRequested: () => () => {}, getPending: async () => ({ requests: [] }) },
  signalRendererReady: vi.fn(),
  agentThreads: {
    archiveThread: vi.fn(async () => ({ success: true })),
    deleteAll: vi.fn(async () => ({ success: true })),
    deleteThread: vi.fn(async () => ({ success: true })),
    renameThread: vi.fn(async (_threadId: string, name: string) => ({ success: true, name })),
    unarchiveThread: vi.fn(async () => ({ success: true })),
  },
  getApiUrl: vi.fn(async (path: string) => path),
  showContextMenu: vi.fn(async () => null),
}));

const ipcMock = await import('@/ipc');

vi.mock('react-i18next', async original => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: translationMocks.t,
  }),
}));

function createThread(id: string, name: string) {
  return {
    id,
    name,
    cwd: '/workspace',
    preview: '',
    createdAt: 1,
    updatedAt: 1,
    turns: [],
  };
}

function createThreadListResponse(name: string): Response {
  return new Response(JSON.stringify({
    data: [createThread('thread-1', name)],
    nextCursor: null,
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('ConversationHistoryPanel refresh behavior', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test.each(['exact', 'missing', 'conflict', 'other project', 'other model', 'configured tab'])(
    'reopens Local history in a fresh Advanced window only with the original binding: %s', async kind => {
      const previous = layoutState.current.state;
      const profile = nativeLocalProfile({ id: 'test/model:Q4', displayName: 'Test', downloaded: true, sizeBytes: 10 });
      const config = profileToModelConfig({ ...profile, destinationRevision: 'A' });
      const old = loadLayoutState('ws_saved');
      const original = Object.values(old.tabs)[0].agent!;
      original.runtime = { modelConfig: config, workspacePath: kind === 'other project' ? '/other' : '/workspace' };
      original.session.codexThreadId = 'thread-1';
      original.session.initialMessage = 'must not replay';
      try {
        if (kind !== 'missing') flushLayoutState('ws_saved', old);
        if (kind === 'conflict') {
          original.runtime.modelConfig = { ...config, destinationRevision: 'B' };
          flushLayoutState('ws_conflict', old);
        }
        const cold = loadLayoutState('ws_reopened');
        layoutState.current.state = cold;
        const [blank] = Object.values(cold.tabs);
        if (kind === 'configured tab') blank.agent!.runtime.modelConfig = { provider: 'api', modelId: 'chosen' };
        const before = structuredClone(blank);
        const stateRef = { current: cold };
        const fallback = vi.fn();
        const { result } = renderHook(() => useTabOpeners({
          stateRef, workspacePathRef: { current: '/workspace' }, getActivePane: () => cold.activePaneId!,
          getDefaultAgentModelConfig: fallback, getFastAgentModelConfig: fallback, closeTab: vi.fn(),
          updateState: update => { stateRef.current = update(stateRef.current); },
        }));
        const openAgentSessionTab = vi.fn(result.current.openAgentSessionTab);
        renderHook(() => useLayoutIpcListeners({
          stateRef, openAgentSessionTab, workspacePath: '/workspace',
          openFile: vi.fn(), refreshTab: vi.fn(), closeTab: vi.fn(), setActiveTab: vi.fn(),
          openNewTab: vi.fn(), openSettings: vi.fn(), openInterface: vi.fn(), setFullscreenArtifactTabId: vi.fn(),
          splitPaneAction: vi.fn(), openBrowserRef: { current: null }, closeTabByBrowserIdRef: { current: null },
          toggleLeftSidebar: vi.fn(), toggleRightSidebar: vi.fn(), setLeftSidebarOpen: vi.fn(),
          setRightSidebarOpen: vi.fn(), setLeftSidebarTab: vi.fn(), setSidebarActiveTab: vi.fn(), setActiveTabRegion: vi.fn(),
        }));
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({
          data: [{ ...createThread('thread-1', 'Local'), modelProvider: 'local',
            model: kind === 'other model' ? 'different' : profile.modelId }], nextCursor: null,
        })));
        render(<Sidebar onFileOpen={vi.fn()} />);
        fireEvent.click(await screen.findByTestId('conversation-thread-1'));
        // The composer can hold an unsent draft even when its tab has no thread or model.
        expect(layoutState.current.updateTab).not.toHaveBeenCalled();
        expect(stateRef.current.tabs[blank.id]).toEqual(before);
        expect(fallback).not.toHaveBeenCalled();
        expect(openAgentSessionTab).toHaveBeenCalledOnce();
        const [restoredId] = Object.keys(stateRef.current.tabs).filter(id => id !== blank.id);
        expect(Object.keys(stateRef.current.tabs)).toHaveLength(2);
        const restored = stateRef.current.tabs[restoredId].agent!;
        expect(restored.runtime.workspacePath).toBe('/workspace');
        expect(restored.session.conversationId).toBe('thread-1');
        expect(restored.session.codexThreadId).toBe('thread-1');
        expect(restored.session.callerToken).not.toBe(original.session.callerToken);
        expect(restored.session.initialMessage).toBeUndefined();
        expect(restored.runtime.modelConfig).toEqual(kind === 'exact' || kind === 'configured tab' ? config
          : { provider: 'local', codexProfileId: 'local', modelId: '' });
      } finally {
        layoutState.current.state = previous;
        localStorage.clear();
      }
    },
  );

  test('sidebar search sits left of the toggle and opens a matching scoped thread', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(createThreadListResponse('Alpha')));
    const open = vi.fn();
    window.addEventListener('conversation-history:open', open);
    try {
      render(<Sidebar onFileOpen={vi.fn()} />);
      const button = screen.getByRole('button', { name: 'Search conversations' });
      const toggle = screen.getByTestId(EXPLORER_BUTTON_ID);
      expect(button.parentElement).toBe(toggle.parentElement);
      expect(button.nextElementSibling).toBe(toggle);
      fireEvent.click(button);
      const field = screen.getByRole('textbox', { name: 'Search conversations' });
      expect(field).toHaveFocus();
      fireEvent.change(field, { target: { value: 'unmatched' } });
      await screen.findByText('explorer.search.noMatchesFound');
      fireEvent.keyDown(field, { key: 'Escape' });
      expect(button).toHaveFocus();
      expect(field).not.toBeInTheDocument();
      fireEvent.click(button);
      const reopened = screen.getByRole('textbox', { name: 'Search conversations' });
      expect(reopened).toHaveValue('');
      fireEvent.change(reopened, { target: { value: 'ALPH' } });
      await screen.findByTestId('conversation-thread-1');
      fireEvent.keyDown(reopened, { key: 'ArrowDown' });
      fireEvent.keyDown(reopened, { key: 'Enter' });
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ threadId: 'thread-1' }) }));
      expect(reopened).not.toBeInTheDocument();
    } finally {
      window.removeEventListener('conversation-history:open', open);
    }
  });

  test('keeps_existing_conversations_visible_while_history_refreshes', async () => {
    let resolveRefresh: ((response: Response) => void) | null = null;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(createThreadListResponse('Alpha'))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        resolveRefresh = resolve;
      }));

    vi.stubGlobal('fetch', fetchMock);

    render(<ConversationHistoryPanel fillHeight={false} />);

    await waitFor(() => {
      expect(screen.getByText('Alpha')).toBeVisible();
    });

    act(() => {
      window.dispatchEvent(new Event('conversation-history:refresh'));
    });

    expect(screen.getByText('Alpha')).toBeVisible();
    expect(screen.queryByText('Loading...')).not.toBeInTheDocument();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    await act(async () => {
      resolveRefresh?.(createThreadListResponse('Beta'));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByText('Beta')).toBeVisible();
    });
  });

  test('includes archived conversations from the context menu', async () => {
    const showContextMenuMock = vi.mocked(ipcMock.showContextMenu);
    showContextMenuMock.mockResolvedValueOnce('include-archived');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(createThreadListResponse('Recent thread'))
      .mockResolvedValueOnce(createThreadListResponse('Recent thread'))
      .mockResolvedValueOnce(createThreadListResponse('Archived thread'));

    vi.stubGlobal('fetch', fetchMock);

    render(<ConversationHistoryPanel fillHeight={false} />);

    await waitFor(() => {
      expect(screen.getByText('Recent thread')).toBeVisible();
    });
    expect(screen.queryByText('Archived')).not.toBeInTheDocument();

    fireEvent.contextMenu(screen.getByTestId('conversation-history-list'));

    await waitFor(() => {
      expect(showContextMenuMock).toHaveBeenCalled();
    });
    expect(showContextMenuMock.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'Show archived', action: 'include-archived' }),
      ]),
    );

    await waitFor(() => {
      expect(screen.getByText('Archived thread')).toBeVisible();
    });
    expect(screen.getByRole('button', { name: 'Hide archived' })).toBeVisible();
    expect(fetchMock).toHaveBeenLastCalledWith('/api/agent/threads?archived=1', {
      credentials: 'include',
    });
  });

  test('renders a controlled read-only active-conversation list without local history APIs', async () => {
    const fetchMock = vi.fn();
    const onOpenConversation = vi.fn();
    vi.mocked(ipcMock.showContextMenu).mockClear();
    const conversation: ConversationPreview = {
      conversationId: 'remote-thread',
      threadId: 'remote-thread',
      agentId: 'remote-agent',
      profileId: '',
      workspacePath: '/workspace',
      title: 'Remote conversation',
      lastMessagePreview: '',
      messageCount: 1,
      createdAt: new Date(1).toISOString(),
      updatedAt: new Date(1).toISOString(),
      source: 'active',
      isArchived: false,
      isOpen: true,
      isSelected: false,
    };
    vi.stubGlobal('fetch', fetchMock);
    layoutState.current.state = {
      tabs: {
        'open-remote-tab': {
          id: 'open-remote-tab',
          type: 'agent',
          label: 'Remote conversation',
          agent: {
            runtime: {
              modelConfig: {
                provider: 'api',
                modelId: 'gpt-5.6-luna',
                profileId: 'remote',
                apiFormat: 'openai',
              },
            },
            session: {
              callerToken: 'agtok_remote',
              codexThreadId: 'remote-workstation-live-thread',
            },
          },
        },
      },
      tree: {
        kind: 'pane',
        id: 'pane-one',
        tabIds: ['open-remote-tab'],
        activeTabId: 'open-remote-tab',
      },
      sidebarPane: null,
    };

    render(
      <ConversationHistoryPanel
        fillHeight={false}
        externalConversations={[conversation]}
        readOnly
        indicatorToneOverride="running"
        onOpenConversation={onOpenConversation}
      />,
    );

    expect(await screen.findByText('Remote conversation')).toBeVisible();
    expect(screen.getAllByTestId(/^conversation-/)).toHaveLength(2);
    expect(screen.queryByLabelText('Search conversations')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.contextMenu(screen.getByTestId('conversation-history-list'));
    expect(vi.mocked(ipcMock.showContextMenu)).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Remote conversation'));
    expect(onOpenConversation).toHaveBeenCalledWith(conversation);
  });

  function createTimedThread(id: string, name: string, updatedAtSeconds: number, createdAtSeconds = updatedAtSeconds) {
    return {
      id,
      name,
      cwd: '/workspace',
      preview: '',
      createdAt: createdAtSeconds,
      updatedAt: updatedAtSeconds,
      turns: [],
    };
  }

  test('keeps sidebar conversations deterministically ordered chronologically even when an older thread is open', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({
        data: [
          createTimedThread('thread-oldest', 'Oldest open chat', 100),
          createTimedThread('thread-newest', 'Newest closed chat', 300),
          createTimedThread('thread-tie-b', 'Tie B', 200, 200),
          createTimedThread('thread-tie-a', 'Tie A', 200, 200),
        ],
        nextCursor: null,
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    vi.stubGlobal('fetch', fetchMock);
    layoutState.current.state = {
      tabs: {
        'tab-oldest': {
          id: 'tab-oldest',
          type: 'agent',
          label: 'Oldest open chat',
          agent: {
            runtime: { modelConfig: { provider: 'hosted', modelId: 'gpt-6.1-sol', profileId: 'p1' } },
            session: { callerToken: 'agtok_1', codexThreadId: 'thread-oldest' },
          },
        },
        'tab-tie-b': {
          id: 'tab-tie-b',
          type: 'agent',
          label: 'Tie B',
          agent: {
            runtime: { modelConfig: { provider: 'hosted', modelId: 'gpt-6.1-sol', profileId: 'p1' } },
            session: { callerToken: 'agtok_2', codexThreadId: 'thread-tie-b' },
          },
        },
      },
      tree: {
        kind: 'pane',
        id: 'pane-one',
        tabIds: ['tab-tie-b', 'tab-oldest'],
        activeTabId: 'tab-oldest',
      },
      sidebarPane: null,
    };

    const view = render(
      <ConversationHistoryPanel
        variant="sidebar"
        activeThreadId="thread-oldest"
        activeAgentId="tab-oldest"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Newest closed chat')).toBeVisible();
    });

    const items = screen.getAllByTestId(/^conversation-(?!history-list)/);
    expect(items.map((el) => el.getAttribute('data-testid'))).toEqual([
      'conversation-thread-newest',
      'conversation-thread-tie-a',
      'conversation-thread-tie-b',
      'conversation-thread-oldest',
    ]);

    const activeItem = screen.getByTestId('conversation-thread-oldest');
    const backgroundOpenItem = screen.getByTestId('conversation-thread-tie-b');
    expect(activeItem.className).toContain('bg-[var(--oa-bg-active)]');
    expect(backgroundOpenItem.className).not.toContain('bg-[var(--oa-bg-active)]');

    // Both matches are in the original scope. Choose the second, already
    // open thread; it should activate the existing tab, not dispatch an open.
    view.rerender(<ConversationHistoryPanel variant="sidebar" searchOpen />);
    const search = screen.getByRole('textbox', { name: 'Search conversations' });
    fireEvent.change(search, { target: { value: 'tie' } });
    await waitFor(() => expect(screen.queryByTestId('conversation-thread-newest')).toBeNull());
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(layoutState.current.setActiveTab).toHaveBeenCalledWith('tab-tie-b');
  });
});
