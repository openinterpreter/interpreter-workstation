import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const platformState = vi.hoisted(() => ({ platform: 'win32' as 'win32' | 'darwin' }));

vi.mock('../hooks/useLayout', () => ({
  useLayout: () => ({
    state: {
      rightSidebar: { isOpen: true, width: 420 },
      sidebarPane: { tabIds: ['tab-1'], activeTabId: 'tab-1' },
      tabs: {
        'tab-1': {
          id: 'tab-1',
          type: 'interface',
          label: 'Live Social Clip',
        },
      },
    },
    closeTab: vi.fn(),
    openBrowser: vi.fn(),
    openInterface: vi.fn(),
    openAgentTab: vi.fn(),
    setSidebarActiveTab: vi.fn(),
    moveSidebarTab: vi.fn(),
    setActiveTabRegion: vi.fn(),
    setFullscreenArtifactTabId: vi.fn(),
    updatePaneRect: vi.fn(),
  }),
}));

vi.mock('../hooks/useRightPanelState', () => ({
  RIGHT_PANEL_SET_TAB_EVENT: 'right-panel-set-tab',
  useRightPanelState: vi.fn(),
}));

vi.mock('@/ipc', () => ({
  getRuntimeSystemInfo: () => ({ platform: platformState.platform, arch: 'x64' }),
  openExternal: vi.fn(),
  showContextMenu: vi.fn(),
  showItemInFolder: vi.fn(),
}));

vi.mock('../contexts/CommandOverlayContext', () => ({
  useCommandOverlay: () => ({ isCommandHeld: false }),
}));

vi.mock('../remote/workstationConnection', () => ({
  canUseHostNativeFileManager: () => true,
  isRemoteWorkstationHost: () => false,
  isWorkstationReadOnly: () => false,
}));

vi.mock('./Explorer', () => ({
  Explorer: () => <div data-testid="mock-explorer" />,
}));

vi.mock('./simple/simpleInterfaceClient', () => ({
  simpleInterfaceClient: {
    createWorkspaceInterface: vi.fn(),
  },
}));

import { RightPanel } from './RightPanel';

describe('RightPanel Windows titlebar clearance', () => {
  it('reserves space for Windows titlebar toggle and window controls on win32', () => {
    platformState.platform = 'win32';
    render(<RightPanel onFileOpen={vi.fn()} />);

    const tabBar = screen.getByTestId('right-panel-tab-bar');
    expect(tabBar.style.paddingRight).toBe('var(--windows-titlebar-right-reserve, 188px)');
  });

  it('uses compact right padding on macOS', () => {
    platformState.platform = 'darwin';
    render(<RightPanel onFileOpen={vi.fn()} />);

    const tabBar = screen.getByTestId('right-panel-tab-bar');
    expect(tabBar.style.paddingRight).toBe('46px');
  });
});
