/**
 * Layout Helper Functions
 *
 * Utility functions for the tree-based split pane layout system.
 */

import { nanoid } from 'nanoid';
import { pathBasename, pathNormalize } from '@/ipc';
import { tr } from '../i18n';
import type { AgentModelConfig } from '../../shared/types/model';
import type { MessagingChannel } from '../../shared/types/messaging';
import type { ComputerUseArtifactData } from '../../shared/types/computerUseArtifact';
import { getDefaultModelConfig } from '../../shared/types/profile';
import type {
  LayoutState,
  Tab,
  TabType,
  Pane,
  TreeNode,
} from '../../shared/types/layout';
import { createPane, getAllPanes, getFirstPane } from './treeOperations';
import { appendSidebarPaneTab } from './sidebarPane';

// Re-export for convenience
export type { LayoutState, Tab, Pane, TreeNode, TabType };

// ============================================================================
// Tab Creators
// ============================================================================

export function getFileNameFromPath(path: string): string {
  return pathBasename(path) || path;
}

export function getLabelFromUrl(url: string): string {
  try {
    return new URL(url).hostname || 'Browser';
  } catch {
    return url.slice(0, 30) || 'Browser';
  }
}

export function createFileTab(path: string): Tab {
  return {
    id: nanoid(),
    type: 'file',
    label: getFileNameFromPath(path),
    path,
  };
}

export function createFolderTab(path: string): Tab {
  const normalizedPath = pathNormalize(path);
  return {
    id: nanoid(),
    type: 'folder',
    label: getFileNameFromPath(normalizedPath),
    path: normalizedPath,
  };
}

export function createAgentCallerToken(): string {
  return `agtok_${nanoid()}`;
}

export function createConfiguredAgentTab(options: {
  id?: string;
  label?: string;
  modelConfig: AgentModelConfig;
  workspacePath?: string;
  systemPrompt?: string;
  startupId?: string;
  requestId?: string;
  initialMessage?: string;
  conversationId?: string;
  codexThreadId?: string;
  callerToken?: string;
  agentChannel?: MessagingChannel;
  agentChannelThreadId?: string;
  createdAt?: number;
  morphTransition?: boolean;
}): Tab {
  return {
    id: options.id ?? `agent-${nanoid()}`,
    type: 'agent',
    label: options.label ?? tr('common.newAgent'),
    createdAt: options.createdAt ?? Date.now(),
    agent: {
      runtime: {
        modelConfig: options.modelConfig,
        workspacePath: options.workspacePath,
        systemPrompt: options.systemPrompt,
      },
      session: {
        startupId: options.startupId,
        requestId: options.requestId,
        initialMessage: options.initialMessage,
        conversationId: options.conversationId,
        codexThreadId: options.codexThreadId,
        callerToken: options.callerToken ?? createAgentCallerToken(),
        agentChannel: options.agentChannel,
        agentChannelThreadId: options.agentChannelThreadId,
      },
    },
    morphTransition: options.morphTransition,
  };
}

export function createEmptyAgentTab(
  modelConfig: AgentModelConfig,
  options?: { workspacePath?: string }
): Tab {
  return createConfiguredAgentTab({
    id: `agent-${nanoid()}`,
    label: tr('common.newAgent'),
    modelConfig,
    workspacePath: options?.workspacePath,
  });
}

export function createBrowserTab(url: string, existingBrowserId?: string): Tab {
  let label = 'Browser';
  let faviconUrl: string | undefined;
  try {
    const urlObj = new URL(url);
    label = urlObj.hostname || 'Browser';
    faviconUrl = `https://www.google.com/s2/favicons?domain=${urlObj.hostname}&sz=32`;
  } catch {
    label = url.slice(0, 30) || 'Browser';
  }
  return {
    id: nanoid(),
    type: 'browser',
    label,
    url,
    browserId: existingBrowserId || crypto.randomUUID(),
    faviconUrl,
  };
}

export function createEmailTab(emailId: string, subject: string): Tab {
  return {
    id: nanoid(),
    type: 'email',
    label: subject || '(no subject)',
    emailId,
  };
}

export function createChatTab(threadId: string, channel: MessagingChannel, label: string): Tab {
  return {
    id: nanoid(),
    type: 'chat',
    label,
    chatThreadId: threadId,
    chatChannel: channel,
  };
}

export function createSettingsTab(section?: string): Tab {
  return {
    id: nanoid(),
    type: 'settings',
    label: 'Settings',
    settingsSection: section,
  };
}

export function createScheduledTab(): Tab {
  return {
    id: nanoid(),
    type: 'scheduled',
    label: 'Scheduled',
  };
}

export function createPluginsTab(): Tab {
  return {
    id: nanoid(),
    type: 'plugins',
    label: 'Plugins',
  };
}

export function createTerminalEditorTab(
  agentTabId: string,
  label: string,
  extra?: { terminalAgent?: string; modelConfig?: AgentModelConfig; cwd?: string },
): Tab {
  return {
    id: nanoid(),
    type: 'terminal',
    label,
    agentTabId,
    terminalAgent: extra?.terminalAgent,
    modelConfig: extra?.modelConfig,
    cwd: extra?.cwd,
  };
}

export function createComputerUseTab(artifact: ComputerUseArtifactData): Tab {
  return {
    id: nanoid(),
    type: 'computer-use',
    label: artifact.appName,
    computerUse: artifact,
  };
}

export function createInterfaceTab(projectPath: string, label?: string): Tab {
  const normalizedPath = projectPath.trim();
  const base = normalizedPath.split(/[\\/]/).filter(Boolean).pop() || 'Interface';
  return {
    id: nanoid(),
    type: 'interface',
    label: label?.trim() || base,
    path: normalizedPath,
    interfaceProjectPath: normalizedPath,
  };
}

export function createAgentTab(
  initialMessage: string,
  modelConfig: AgentModelConfig,
  options?: { morphTransition?: boolean; workspacePath?: string },
): Tab {
  return createConfiguredAgentTab({
    id: `agent-${Date.now()}`,
    label: 'Agent',
    modelConfig,
    workspacePath: options?.workspacePath,
    initialMessage,
    requestId: nanoid(),
    morphTransition: options?.morphTransition,
  });
}

// ============================================================================
// Registry Lookup Helpers
// ============================================================================

export function findTabByPath(tabs: Record<string, Tab>, path: string): Tab | null {
  for (const tab of Object.values(tabs)) {
    if (tab.type === 'file' && tab.path === path) return tab;
  }
  return null;
}

export function findFolderTabByPath(tabs: Record<string, Tab>, path: string): Tab | null {
  const normalizedPath = pathNormalize(path);
  for (const tab of Object.values(tabs)) {
    if (tab.type === 'folder' && tab.path === normalizedPath) return tab;
  }
  return null;
}

export function findTabByBrowserId(tabs: Record<string, Tab>, browserId: string): Tab | null {
  for (const tab of Object.values(tabs)) {
    if (tab.type === 'browser' && (tab.browserId === browserId || tab.id === browserId)) return tab;
  }
  return null;
}

export function findTabByEmailId(tabs: Record<string, Tab>, emailId: string): Tab | null {
  for (const tab of Object.values(tabs)) {
    if (tab.type === 'email' && tab.emailId === emailId) return tab;
  }
  return null;
}

export function findTabByChatThreadId(tabs: Record<string, Tab>, threadId: string): Tab | null {
  for (const tab of Object.values(tabs)) {
    if (tab.type === 'chat' && tab.chatThreadId === threadId) return tab;
  }
  return null;
}

export function findSettingsTab(tabs: Record<string, Tab>): Tab | null {
  for (const tab of Object.values(tabs)) {
    if (tab.type === 'settings') return tab;
  }
  return null;
}

export function findScheduledTab(tabs: Record<string, Tab>): Tab | null {
  for (const tab of Object.values(tabs)) {
    if (tab.type === 'scheduled') return tab;
  }
  return null;
}

export function findPluginsTab(tabs: Record<string, Tab>): Tab | null {
  for (const tab of Object.values(tabs)) {
    if (tab.type === 'plugins') return tab;
  }
  return null;
}

export function findComputerUseTabByArtifactId(tabs: Record<string, Tab>, artifactId: string): Tab | null {
  for (const tab of Object.values(tabs)) {
    if (tab.type === 'computer-use' && tab.computerUse?.id === artifactId) return tab;
  }
  return null;
}

export function findInterfaceTabByPath(tabs: Record<string, Tab>, projectPath: string): Tab | null {
  const normalized = projectPath.trim().replace(/[\\/]+$/, '');
  for (const tab of Object.values(tabs)) {
    if (tab.type !== 'interface') continue;
    const candidate = (tab.interfaceProjectPath ?? tab.path ?? '').trim().replace(/[\\/]+$/, '');
    if (candidate === normalized) return tab;
  }
  return null;
}

// ============================================================================
// Default State
// ============================================================================

export function createDefaultLayoutState(): LayoutState {
  const agentTab = createEmptyAgentTab(getDefaultModelConfig());
  const defaultPane = createPane([agentTab.id], agentTab.id);

  return {
    version: 6,
    tree: defaultPane,
    tabs: { [agentTab.id]: agentTab },
    activePaneId: defaultPane.id,
    activeTabRegion: 'main',
    sidebarPane: null,
    sidebarWidth: 540,
    sidebarOpen: false,
    leftSidebar: {
      isOpen: true,
      width: 260,
      activeTab: 'explorer',
    },
    rightSidebar: {
      isOpen: false,
      width: 540,
    },
  };
}

// ============================================================================
// Validation & Migration
// ============================================================================

export function isValidLayoutState(state: any): state is LayoutState {
  if (!state || typeof state !== 'object') return false;
  if (state.version !== 6) return false;
  if (!state.tree || !state.tabs || !state.leftSidebar || !state.rightSidebar) return false;

  const validLeftSidebarTabs = new Set(['explorer', 'browser', 'inbox']);

  if (
    (state.activeTabRegion !== 'main' && state.activeTabRegion !== 'sidebar')
    || typeof state.leftSidebar.activeTab !== 'string'
    || !validLeftSidebarTabs.has(state.leftSidebar.activeTab)
  ) {
    return false;
  }

  const validTabTypes = new Set<TabType>([
    'file',
    'folder',
    'browser',
    'email',
    'chat',
    'settings',
    'scheduled',
    'plugins',
    'terminal',
    'agent',
    'computer-use',
    'interface',
  ]);

  return Object.values(state.tabs).every((tab) => {
    if (!tab || typeof tab !== 'object') return false;

    const candidate = tab as {
      type?: unknown;
      agent?: {
        runtime?: unknown;
        session?: unknown;
      };
    };

    if (typeof candidate.type !== 'string' || !validTabTypes.has(candidate.type as TabType)) {
      return false;
    }

    if (candidate.type !== 'agent') {
      return true;
    }

    return (
      candidate.agent != null
      && typeof candidate.agent === 'object'
      && typeof candidate.agent.runtime === 'object'
      && typeof candidate.agent.session === 'object'
      && typeof (candidate.agent.session as { callerToken?: unknown }).callerToken === 'string'
    );
  });
}

export function ensureMinimumLayout(state: LayoutState): LayoutState {
  const tabs = { ...state.tabs };
  const ephemeralIds = new Set<string>();
  for (const [id, tab] of Object.entries(tabs)) {
    if (tab.type === 'terminal' || tab.type === 'computer-use') {
      ephemeralIds.add(id);
      delete tabs[id];
    }
  }

  let sidebarPane = state.sidebarPane;
  if (sidebarPane) {
    const sTabIds = sidebarPane.tabIds.filter(id => !ephemeralIds.has(id) && Boolean(tabs[id]));
    sidebarPane = sTabIds.length === 0
      ? null
      : {
          ...sidebarPane,
          id: 'sidebar',
          tabIds: sTabIds,
          activeTabId: sTabIds.includes(sidebarPane.activeTabId!) ? sidebarPane.activeTabId : (sTabIds[0] ?? null),
        };
  }

  // Collapse any legacy center split panes and migrate non-chat/settings tabs
  // (files, folders, browser, email, chat) into the Right Sidebar tab pane.
  const centerTabIds: string[] = [];
  let preferredCenterActiveId: string | null = null;
  const activeCenterPane = state.activePaneId
    ? getAllPanes(state.tree).find((p) => p.id === state.activePaneId)
    : undefined;
  const preferredRawActiveId = activeCenterPane?.activeTabId ?? getFirstPane(state.tree).activeTabId;

  for (const pane of getAllPanes(state.tree)) {
    for (const id of pane.tabIds) {
      if (ephemeralIds.has(id)) continue;
      const tab = tabs[id];
      if (!tab) continue;
      if (tab.type === 'agent' || tab.type === 'settings' || tab.type === 'scheduled' || tab.type === 'plugins') {
        if (!centerTabIds.includes(id)) {
          centerTabIds.push(id);
        }
        if (id === preferredRawActiveId) {
          preferredCenterActiveId = id;
        }
      } else {
        const previousSidebarActive = sidebarPane?.activeTabId ?? null;
        sidebarPane = appendSidebarPaneTab(sidebarPane, id);
        if (id !== preferredRawActiveId && previousSidebarActive) {
          sidebarPane = { ...sidebarPane, activeTabId: previousSidebarActive };
        }
      }
    }
  }

  if (centerTabIds.length === 0) {
    const agentTab = createEmptyAgentTab(getDefaultModelConfig());
    tabs[agentTab.id] = agentTab;
    centerTabIds.push(agentTab.id);
    preferredCenterActiveId = agentTab.id;
  }

  const rootPaneId = getFirstPane(state.tree).id;
  const resolvedCenterActiveId = (preferredCenterActiveId && centerTabIds.includes(preferredCenterActiveId))
    ? preferredCenterActiveId
    : centerTabIds[0];
  const tree: Pane = {
    kind: 'pane',
    id: rootPaneId,
    tabIds: centerTabIds,
    activeTabId: resolvedCenterActiveId,
  };

  const rightSidebarWidth = state.rightSidebar.width < 320 ? 540 : state.rightSidebar.width;
  const fullscreenArtifactTabId =
    state.fullscreenArtifactTabId && tabs[state.fullscreenArtifactTabId]
      ? state.fullscreenArtifactTabId
      : null;

  return {
    ...state,
    tree,
    tabs,
    sidebarPane,
    activePaneId: rootPaneId,
    rightSidebar: {
      ...state.rightSidebar,
      width: rightSidebarWidth,
    },
    activeTabRegion: state.activeTabRegion === 'sidebar' && state.rightSidebar.isOpen && sidebarPane
      ? 'sidebar'
      : 'main',
    fullscreenArtifactTabId,
  };
}
