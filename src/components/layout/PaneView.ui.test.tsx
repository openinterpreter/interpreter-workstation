import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Pane, Tab } from '../../../shared/types/layout';
import { PANE_CONTENT_ID } from '../../../shared/element-ids';
import { clearActivePaneTabDragData, createPaneTabDragData, setActivePaneTabDragData } from '../../utils/paneTabDrag';

vi.mock('@/ipc', () => ({
  pathBasename: (filePath: string) => filePath.split('/').pop() ?? filePath,
}));

vi.mock('./TabContent', () => ({
  TabContent: () => <div data-testid="mock-tab-content" />,
}));

import { PaneView } from './PaneView';

function createAgentPaneAndTabs(extraTabs: Record<string, Tab> = {}): { pane: Pane; tabs: Record<string, Tab> } {
  const pane: Pane = {
    kind: 'pane',
    id: 'pane-1',
    tabIds: ['agent-1'],
    activeTabId: 'agent-1',
  };
  const tabs: Record<string, Tab> = {
    'agent-1': {
      id: 'agent-1',
      type: 'agent',
      label: 'Agent',
    },
    ...extraTabs,
  };
  return { pane, tabs };
}

function makeDragDataTransfer(tab: Tab) {
  const dragData = createPaneTabDragData({ tabId: tab.id, tab });
  setActivePaneTabDragData(dragData);
  return {
    types: ['application/json', 'text/right-sidebar-tab', 'text/plain'],
    files: [] as unknown as FileList,
    dropEffect: 'none',
    getData: (type: string) => {
      if (type === 'application/json') return JSON.stringify(dragData);
      if (type === 'text/right-sidebar-tab' || type === 'text/plain') return tab.id;
      return '';
    },
  };
}

describe('PaneView chat mention drag-and-drop', () => {
  beforeEach(() => {
    clearActivePaneTabDragData();
  });

  afterEach(() => {
    clearActivePaneTabDragData();
    vi.restoreAllMocks();
  });

  test('dragging a right-sidebar file tab over an agent pane shows chat mention overlay and dispatches composer:file-drop', () => {
    const fileTab: Tab = {
      id: 'right-file-1',
      type: 'file',
      label: 'live-check.md',
      path: '/workspace/live-check.md',
    };
    const { pane, tabs } = createAgentPaneAndTabs({ [fileTab.id]: fileTab });
    const onTabDrop = vi.fn();
    const fileDropEvents: CustomEvent[] = [];
    const listener = (event: Event) => fileDropEvents.push(event as CustomEvent);
    window.addEventListener('composer:file-drop', listener);

    try {
      render(
        <PaneView
          pane={pane}
          tabs={tabs}
          isActive
          onActivatePane={vi.fn()}
          onActivateTab={vi.fn()}
          onCloseTab={vi.fn()}
          onTabDrop={onTabDrop}
        />,
      );

      const paneEl = screen.getByTestId(PANE_CONTENT_ID('pane-1'));
      vi.spyOn(paneEl, 'getBoundingClientRect').mockReturnValue({
        x: 100,
        y: 50,
        top: 50,
        left: 100,
        right: 900,
        bottom: 650,
        width: 800,
        height: 600,
        toJSON: () => ({}),
      });

      const dataTransfer = makeDragDataTransfer(fileTab);
      fireEvent.dragOver(paneEl, { clientX: 110, clientY: 120, dataTransfer });

      const overlay = screen.getByTestId('chat-mention-drop-overlay');
      expect(overlay).toHaveTextContent('Drop "live-check.md" to mention in chat');
      expect(dataTransfer.dropEffect).toBe('copy');

      fireEvent.drop(paneEl, { clientX: 110, clientY: 120, dataTransfer });
      expect(screen.queryByTestId('chat-mention-drop-overlay')).not.toBeInTheDocument();
      expect(onTabDrop).not.toHaveBeenCalled();
      expect(fileDropEvents).toHaveLength(1);
      expect(fileDropEvents[0]!.detail).toEqual({
        filePath: '/workspace/live-check.md',
        fileName: 'live-check.md',
        isDirectory: false,
        agentId: 'agent-1',
      });
    } finally {
      window.removeEventListener('composer:file-drop', listener);
    }
  });

  test('dragging a right-sidebar browser tab over an agent pane shows chat mention overlay and dispatches composer:tab-mention-drop', () => {
    const browserTab: Tab = {
      id: 'right-browser-1',
      type: 'browser',
      label: 'Example Docs',
      url: 'https://example.com/docs',
    };
    const { pane, tabs } = createAgentPaneAndTabs({ [browserTab.id]: browserTab });
    const onTabDrop = vi.fn();
    const mentionEvents: CustomEvent[] = [];
    const listener = (event: Event) => mentionEvents.push(event as CustomEvent);
    window.addEventListener('composer:tab-mention-drop', listener);

    try {
      render(
        <PaneView
          pane={pane}
          tabs={tabs}
          isActive
          onActivatePane={vi.fn()}
          onActivateTab={vi.fn()}
          onCloseTab={vi.fn()}
          onTabDrop={onTabDrop}
        />,
      );

      const paneEl = screen.getByTestId(PANE_CONTENT_ID('pane-1'));
      vi.spyOn(paneEl, 'getBoundingClientRect').mockReturnValue({
        x: 100,
        y: 50,
        top: 50,
        left: 100,
        right: 900,
        bottom: 650,
        width: 800,
        height: 600,
        toJSON: () => ({}),
      });

      const dataTransfer = makeDragDataTransfer(browserTab);
      fireEvent.dragOver(paneEl, { clientX: 500, clientY: 300, dataTransfer });

      const overlay = screen.getByTestId('chat-mention-drop-overlay');
      expect(overlay).toHaveTextContent('Drop "Example Docs" to mention in chat');

      fireEvent.drop(paneEl, { clientX: 500, clientY: 300, dataTransfer });
      expect(onTabDrop).not.toHaveBeenCalled();
      expect(mentionEvents).toHaveLength(1);
      expect(mentionEvents[0]!.detail).toEqual({
        agentId: 'agent-1',
        mention: {
          id: 'right-browser-1',
          label: 'Example Docs',
          itemType: 'browser-tab',
          url: 'https://example.com/docs',
          faviconUrl: undefined,
        },
      });
    } finally {
      window.removeEventListener('composer:tab-mention-drop', listener);
    }
  });

  test('dragging a non-mentionable tab over an agent pane shows no overlay and ignores drops', () => {
    const settingsTab: Tab = {
      id: 'settings-tab-1',
      type: 'settings',
      label: 'Settings',
    };
    const { pane, tabs } = createAgentPaneAndTabs({ [settingsTab.id]: settingsTab });
    const onTabDrop = vi.fn();
    const fileDropEvents: Event[] = [];
    const mentionEvents: Event[] = [];
    const fileListener = (event: Event) => fileDropEvents.push(event);
    const mentionListener = (event: Event) => mentionEvents.push(event);
    window.addEventListener('composer:file-drop', fileListener);
    window.addEventListener('composer:tab-mention-drop', mentionListener);

    try {
      render(
        <PaneView
          pane={pane}
          tabs={tabs}
          isActive
          onActivatePane={vi.fn()}
          onActivateTab={vi.fn()}
          onCloseTab={vi.fn()}
          onTabDrop={onTabDrop}
        />,
      );

      const paneEl = screen.getByTestId(PANE_CONTENT_ID('pane-1'));
      vi.spyOn(paneEl, 'getBoundingClientRect').mockReturnValue({
        x: 100,
        y: 50,
        top: 50,
        left: 100,
        right: 900,
        bottom: 650,
        width: 800,
        height: 600,
        toJSON: () => ({}),
      });

      const dataTransfer = makeDragDataTransfer(settingsTab);
      fireEvent.dragOver(paneEl, { clientX: 500, clientY: 300, dataTransfer });

      expect(screen.queryByTestId('chat-mention-drop-overlay')).not.toBeInTheDocument();
      expect(dataTransfer.dropEffect).toBe('none');

      fireEvent.drop(paneEl, { clientX: 500, clientY: 300, dataTransfer });
      expect(onTabDrop).not.toHaveBeenCalled();
      expect(fileDropEvents).toHaveLength(0);
      expect(mentionEvents).toHaveLength(0);
    } finally {
      window.removeEventListener('composer:file-drop', fileListener);
      window.removeEventListener('composer:tab-mention-drop', mentionListener);
    }
  });
});
