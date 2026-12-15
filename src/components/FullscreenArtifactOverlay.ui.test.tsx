import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_BUTTON_ID } from '../../shared/element-ids';
import type { LayoutState } from '../../shared/types/layout';

const mockActions = vi.hoisted(() => ({
  setFullscreenArtifactTabId: vi.fn(),
  setSidebarActiveTab: vi.fn(),
  closeTab: vi.fn(),
  openSeededAgentTab: vi.fn(),
  setLeftSidebarTab: vi.fn(),
  setRightSidebarOpen: vi.fn(),
  toggleLeftSidebar: vi.fn(),
  toggleRightSidebar: vi.fn(),
  setActiveTabRegion: vi.fn(),
  openNewTab: vi.fn(),
  openSettings: vi.fn(),
}));

const mockLayoutState = vi.hoisted(() => ({
  state: {} as LayoutState,
}));

vi.mock('../hooks/useLayout', () => ({
  useLayout: () => ({
    state: mockLayoutState.state,
    ...mockActions,
  }),
  useLayoutActions: () => mockActions,
}));

vi.mock('../hooks/useAgentActivityMap', () => ({
  useAgentActivityMap: () => new Map(),
}));

vi.mock('../hooks/usePendingApprovalsByAgent', () => ({
  usePendingApprovalsByAgent: () => new Map(),
}));

vi.mock('../hooks/useFullscreenArtifactEffects', () => ({
  useFullscreenArtifactEffects: vi.fn(),
}));

vi.mock('../contexts/CommandOverlayContext', () => ({
  useCommandOverlay: () => ({ isCommandHeld: false, activatedKey: null }),
}));

vi.mock('../api', () => ({
  getWorkspace: vi.fn(async () => ({ workspace: '/tmp/workspace' })),
  getRecentWorkspaces: vi.fn(async () => ({ folders: [] })),
}));

vi.mock('@/ipc', () => ({
  workspace: { onChanged: () => () => {} },
  windowIpc: { onFullscreenChanged: () => () => {} },
  macTitlebarClicked: vi.fn(),
  showContextMenu: vi.fn(),
  openFolderDialog: vi.fn(),
  showItemInFolder: vi.fn(),
  getRuntimeSystemInfo: () => ({ platform: 'darwin', arch: 'arm64' }),
  openExternal: vi.fn(),
  zoomFactor: { get: vi.fn(), set: vi.fn() },
}));

vi.mock('../remote/workstationConnection', () => ({
  canUseHostNativeFileManager: () => true,
  getBrowserWorkstationConnection: () => ({ host: 'local', authentication: 'none' }),
  isPublicWorkstationPublication: () => false,
  isWorkstationReadOnly: () => false,
  workstationFetch: vi.fn(),
}));

vi.mock('../demo/marketingDemo', () => ({
  isMarketingDemoMode: () => false,
}));

import { FullscreenArtifactOverlay } from './FullscreenArtifactOverlay';
import { CustomTitleBar } from './layout/CustomTitleBar';

function makeBaseState(overrides?: Partial<LayoutState>): LayoutState {
  return {
    version: 1,
    activePaneId: 'center-pane',
    activeTabRegion: 'main',
    sidebarWidth: 480,
    sidebarOpen: true,
    leftSidebar: { isOpen: false, width: 260, activeTab: 'explorer' },
    rightSidebar: { isOpen: true, width: 480 },
    fullscreenArtifactTabId: 'if-1',
    tabs: {
      'chat-1': {
        id: 'chat-1',
        type: 'agent',
        label: 'Main chat',
        agent: {
          runtime: {
            modelConfig: {
              provider: 'openai-oauth',
              modelId: 'gpt-6.1-terra',
            },
            workspacePath: '/tmp/workspace',
          },
          session: {
            callerToken: 'caller-1',
          },
        },
      },
      'if-1': {
        id: 'if-1',
        type: 'interface',
        label: 'Desktop & YouTube',
        interfaceProjectPath: '/tmp/workspace/.interpreter/interfaces/desktop-yt',
      },
    },
    tree: {
      kind: 'pane',
      id: 'center-pane',
      tabIds: ['chat-1'],
      activeTabId: 'chat-1',
    },
    sidebarPane: {
      kind: 'pane',
      id: 'sidebar-pane',
      tabIds: ['if-1'],
      activeTabId: 'if-1',
    },
    ...overrides,
  };
}

describe('FullscreenArtifactOverlay + CustomTitleBar full-bleed behavior', () => {
  beforeEach(() => {
    Object.values(mockActions).forEach((fn) => fn.mockClear());
  });

  it('renders sole fullscreen interface tab full-bleed with draggable bottom chat pill and overlaid + button', () => {
    mockLayoutState.state = makeBaseState();

    render(
      <>
        <CustomTitleBar />
        <FullscreenArtifactOverlay />
      </>,
    );

    const overlay = screen.getByTestId('fullscreen-artifact-overlay');
    expect(overlay).toHaveAttribute('data-full-bleed', 'true');
    expect(screen.queryByTestId('fullscreen-artifact-tab-bar')).not.toBeInTheDocument();

    // Draggable handle for bottom chat pill
    expect(screen.getByTestId('fullscreen-artifact-chat-pill-drag-handle')).toBeInTheDocument();

    // + new tab button appears to the left of right sidebar toggle button in CustomTitleBar
    const newTabBtn = screen.getByTestId('titlebar-new-tab-btn');
    const sidebarToggleBtn = screen.getByTestId(CHAT_BUTTON_ID);
    expect(newTabBtn).toBeInTheDocument();
    expect(newTabBtn.compareDocumentPosition(sidebarToggleBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(newTabBtn);
    expect(mockActions.setFullscreenArtifactTabId).toHaveBeenCalledWith(null);
    expect(mockActions.setRightSidebarOpen).toHaveBeenCalledWith(true);
    expect(mockActions.setActiveTabRegion).toHaveBeenCalledWith('sidebar');
  });

  it('shows fullscreen top tab bar when multiple tabs exist, and auto-transitions to full bleed when closing down to 1 interface tab', () => {
    mockLayoutState.state = makeBaseState({
      tabs: {
        ...makeBaseState().tabs,
        'browser-1': {
          id: 'browser-1',
          type: 'browser',
          label: 'YouTube',
        },
      },
      sidebarPane: {
        kind: 'pane',
        id: 'sidebar-pane',
        tabIds: ['if-1', 'browser-1'],
        activeTabId: 'if-1',
      },
    });

    const { rerender } = render(<FullscreenArtifactOverlay />);

    const overlay = screen.getByTestId('fullscreen-artifact-overlay');
    expect(overlay).toHaveAttribute('data-full-bleed', 'false');
    expect(screen.getByTestId('fullscreen-artifact-tab-bar')).toBeInTheDocument();
    expect(screen.getByTestId('fullscreen-tab-if-1')).toBeInTheDocument();
    expect(screen.getByTestId('fullscreen-tab-browser-1')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('fullscreen-tab-close-browser-1'));
    expect(mockActions.closeTab).toHaveBeenCalledWith('browser-1');

    // Simulate store state after closing browser-1
    mockLayoutState.state = makeBaseState();
    rerender(<FullscreenArtifactOverlay />);
    expect(screen.getByTestId('fullscreen-artifact-overlay')).toHaveAttribute('data-full-bleed', 'true');
    expect(screen.queryByTestId('fullscreen-artifact-tab-bar')).not.toBeInTheDocument();
  });
});
