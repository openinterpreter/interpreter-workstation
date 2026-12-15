/**
 * useTabOpeners Hook
 *
 * Tab-type-specific opening logic extracted from LayoutContext:
 * fetchThumbnailForTab, openFile (with .webloc handling + dedup), refreshTab,
 * openNewTab, openBrowser, closeTabByBrowserId, updateBrowserTabLabel,
 * openEmail (with dedup), openSettings (with dedup), toggleSettings,
 * openAgentTab, openAgentSessionTab.
 *
 * Owns openBrowserRef and closeTabByBrowserIdRef.
 *
 * NOTE: openNewTab creates an empty agent tab in the editor.
 */

import { useCallback, useEffect, useRef } from 'react';
import { tr } from '../i18n';
import { isLanternPath } from '../demo/fieldLantern';
import { trackNewChat, trackSettingsOpened } from '@/utils/telemetry';
import { recordFileOpenActivity } from '../api';
import { focusComposer } from '../../agent/utils/focusComposer';
import type { LayoutState } from '../../shared/types/layout';
import type { ComputerUseArtifactData } from '../../shared/types/computerUseArtifact';
import {
  createFileTab,
  createFolderTab,
  createBrowserTab,
  createEmailTab,
  createChatTab,
  createSettingsTab,
  createScheduledTab,
  createPluginsTab,
  createTerminalEditorTab,
  createComputerUseTab,
  createInterfaceTab,
  createEmptyAgentTab,
  createAgentTab,
  createConfiguredAgentTab,
  findTabByPath,
  findFolderTabByPath,
  findTabByBrowserId,
  findTabByEmailId,
  findTabByChatThreadId,
  findSettingsTab,
  findScheduledTab,
  findPluginsTab,
  findComputerUseTabByArtifactId,
  findInterfaceTabByPath,
} from '../utils/layoutHelpers';
import {
  addTabToPane,
  findPaneById,
  findPaneByTabId,
  removeTabFromPane,
  setActiveTabInPane,
  updatePane,
} from '../utils/treeOperations';
import { appendSidebarPaneTab, removeSidebarPaneTab } from '../utils/sidebarPane';
import { dispatchRightPanelTab } from '../components/RightPanel';
import { getFileThumbnails } from '@/ipc';
import type { AgentModelConfig } from '../../shared/types/model';
import type { MessagingChannel } from '../../shared/types/messaging';
import { getPreviewThumbnailData } from '../utils/fileThumbnail';

interface UseTabOpenersArgs {
  updateState: (updater: (prev: LayoutState) => LayoutState) => void;
  stateRef: React.MutableRefObject<LayoutState>;
  getActivePane: (paneId?: string) => string;
  closeTab: (tabId: string) => void;
  workspacePathRef: React.MutableRefObject<string | null>;
  getDefaultAgentModelConfig: () => AgentModelConfig;
  getFastAgentModelConfig: () => AgentModelConfig | null;
}

const DEFAULT_RIGHT_SIDEBAR_WIDTH = 540;

function openTabInRightSidebar(
  prev: LayoutState,
  tabId: string,
  nextTabs: Record<string, LayoutState['tabs'][string]>,
): LayoutState {
  let tree = prev.tree;
  const legacyPane = findPaneByTabId(tree, tabId);
  if (legacyPane) {
    tree = removeTabFromPane(tree, legacyPane.id, tabId);
  }

  const sidebarPane = appendSidebarPaneTab(prev.sidebarPane, tabId);
  return {
    ...prev,
    tabs: nextTabs,
    tree,
    sidebarPane,
    rightSidebar: {
      ...prev.rightSidebar,
      isOpen: true,
      width: prev.rightSidebar.width < 360 ? DEFAULT_RIGHT_SIDEBAR_WIDTH : prev.rightSidebar.width,
    },
    activeTabRegion: 'sidebar',
  };
}

function openTabInMainPane(
  prev: LayoutState,
  tabId: string,
  paneId: string,
  nextTabs: Record<string, LayoutState['tabs'][string]>,
): LayoutState {
  const sidebarPane = prev.sidebarPane?.tabIds.includes(tabId)
    ? removeSidebarPaneTab(prev.sidebarPane, tabId)
    : prev.sidebarPane;

  let tree = prev.tree;
  const existingPane = findPaneByTabId(tree, tabId);
  if (existingPane?.id === paneId) {
    tree = setActiveTabInPane(tree, paneId, tabId);
  } else {
    if (existingPane) {
      tree = removeTabFromPane(tree, existingPane.id, tabId);
    }
    tree = addTabToPane(tree, paneId, tabId);
  }

  return {
    ...prev,
    tabs: nextTabs,
    tree,
    sidebarPane,
    activePaneId: paneId,
    activeTabRegion: 'main',
  };
}

export function useTabOpeners({
  updateState,
  stateRef,
  getActivePane,
  closeTab,
  workspacePathRef,
  getDefaultAgentModelConfig,
  getFastAgentModelConfig,
}: UseTabOpenersArgs) {
  const openBrowserRef = useRef<((url: string, paneId?: string, browserId?: string) => void) | null>(null);
  const closeTabByBrowserIdRef = useRef<((browserId: string) => void) | null>(null);

  const fetchThumbnailForTab = useCallback(async (tabId: string, filePath: string) => {
    try {
      const { thumbnails } = await getFileThumbnails([filePath]);
      const previewThumbnail = getPreviewThumbnailData(thumbnails[filePath]);
      if (previewThumbnail) {
        updateState(prev => ({
          ...prev,
          tabs: { ...prev.tabs, [tabId]: { ...prev.tabs[tabId], thumbnail: previewThumbnail.dataUrl } },
        }));
      }
    } catch (error) {
      console.error('[LayoutContext] Failed to fetch thumbnail:', error);
    }
  }, [updateState]);

  const openFolder = useCallback((path: string, _paneId?: string) => {
    if (typeof window !== 'undefined' && !window.electron?.files?.listDirectory) {
      return '';
    }

    let nextTabId = '';
    updateState(prev => {
      const existingTab = findFolderTabByPath(prev.tabs, path);
      if (existingTab) {
        nextTabId = existingTab.id;
        return openTabInRightSidebar(prev, existingTab.id, prev.tabs);
      }

      const newTab = createFolderTab(path);
      nextTabId = newTab.id;
      return openTabInRightSidebar(prev, newTab.id, { ...prev.tabs, [newTab.id]: newTab });
    });
    if (nextTabId) {
      dispatchRightPanelTab('viewer');
    }
    return nextTabId;
  }, [updateState]);

  const openFile = useCallback((path: string, paneId?: string, page?: number) => {
    // The standalone sample preloads all three outputs in the main pane.
    // A Files or mention click must not move them into the Agent sidebar.
    if (isLanternPath(path)) {
      updateState(prev => {
        const tab = findTabByPath(prev.tabs, path);
        const pane = tab && findPaneByTabId(prev.tree, tab.id);
        return tab && pane ? openTabInMainPane(prev, tab.id, pane.id, prev.tabs) : prev;
      });
      return;
    }
    // Record the file open for the new-tab suggestion signals (best-effort, non-blocking).
    void recordFileOpenActivity(path);

    // Handle .webloc bookmark files
    if (path.endsWith('.webloc')) {
      fetch(`file://${path}`)
        .then(res => res.text())
        .then(content => {
          let bookmarkData: { URL?: string } = {};
          try {
            bookmarkData = JSON.parse(content);
          } catch {}
          if (bookmarkData.URL) {
            openBrowserRef.current?.(bookmarkData.URL, paneId);
          }
        })
        .catch(() => {});
      return;
    }

    let newTabId: string | null = null;
    let openedInMainPane = false;

    updateState(prev => {
      const targetMainPane = paneId ? findPaneById(prev.tree, paneId) : null;
      const openTargetTab = (tabId: string, nextTabs: Record<string, LayoutState['tabs'][string]>) => {
        if (targetMainPane) {
          openedInMainPane = true;
          return openTabInMainPane(prev, tabId, targetMainPane.id, nextTabs);
        }
        return openTabInRightSidebar(prev, tabId, nextTabs);
      };

      const existingTab = findTabByPath(prev.tabs, path);
      if (existingTab) {
        const updatedTab = page != null ? { ...existingTab, pdfPage: page } : existingTab;
        const nextTabs = page != null ? { ...prev.tabs, [updatedTab.id]: updatedTab } : prev.tabs;
        return openTargetTab(existingTab.id, nextTabs);
      }

      const newTab = createFileTab(path);
      if (page != null) newTab.pdfPage = page;
      newTabId = newTab.id;

      return openTargetTab(newTab.id, { ...prev.tabs, [newTab.id]: newTab });
    });

    if (!openedInMainPane) {
      dispatchRightPanelTab('viewer');
    }
    if (newTabId) fetchThumbnailForTab(newTabId, path);
  }, [fetchThumbnailForTab, updateState]);

  // NOTE(victor): Debounce per path so bursty refresh events do not remount a viewer twice.
  const refreshTimestampsRef = useRef<Map<string, number>>(new Map());
  const refreshTab = useCallback((path: string) => {
    const now = Date.now();
    const timestamps = refreshTimestampsRef.current;
    const last = timestamps.get(path) || 0;
    if (now - last < 300) return;
    if (timestamps.size > 50) timestamps.clear();
    timestamps.set(path, now);

    updateState(prev => {
      const tab = findTabByPath(prev.tabs, path);
      if (!tab) return prev;
      return {
        ...prev,
        tabs: { ...prev.tabs, [tab.id]: { ...tab, refreshKey: (tab.refreshKey || 0) + 1 } },
      };
    });
  }, [updateState]);

  const openNewTab = useCallback((paneId?: string) => {
    let newTabId = '';
    trackNewChat();
    updateState(prev => {
      const newTab = createEmptyAgentTab(getDefaultAgentModelConfig(), {
        workspacePath: workspacePathRef.current ?? undefined,
      });
      newTabId = newTab.id;
      const targetPaneId = getActivePane(paneId);
      return {
        ...prev,
        tabs: { ...prev.tabs, [newTab.id]: newTab },
        tree: addTabToPane(prev.tree, targetPaneId, newTab.id),
        activePaneId: targetPaneId,
        activeTabRegion: 'main',
      };
    });
    if (newTabId) {
      focusComposer({ agentId: newTabId, delay: 0 });
    }
    return newTabId;
  }, [getActivePane, getDefaultAgentModelConfig, updateState, workspacePathRef]);

  const openSeededAgentTab = useCallback((
    initialMessage: string,
    options?: { paneId?: string; preferFastProfile?: boolean },
  ) => {
    let newTabId = '';
    trackNewChat();
    updateState(prev => {
      const modelConfig = options?.preferFastProfile
        ? getFastAgentModelConfig() ?? getDefaultAgentModelConfig()
        : getDefaultAgentModelConfig();
      const newTab = createConfiguredAgentTab({
        label: tr('common.newAgent'),
        modelConfig,
        workspacePath: workspacePathRef.current ?? undefined,
        initialMessage,
        requestId: crypto.randomUUID(),
      });
      newTabId = newTab.id;
      const targetPaneId = getActivePane(options?.paneId);
      return {
        ...prev,
        tabs: { ...prev.tabs, [newTab.id]: newTab },
        tree: addTabToPane(prev.tree, targetPaneId, newTab.id),
        activePaneId: targetPaneId,
        activeTabRegion: 'main',
      };
    });
    return newTabId;
  }, [getActivePane, getDefaultAgentModelConfig, getFastAgentModelConfig, updateState, workspacePathRef]);

  const openBrowser = useCallback((url: string, _paneId?: string, browserId?: string) => {
    const resolvedUrl = url.trim() || 'https://www.google.com';
    updateState(prev => {
      if (browserId) {
        const existing = findTabByBrowserId(prev.tabs, browserId);
        if (existing) {
          return openTabInRightSidebar(prev, existing.id, prev.tabs);
        }
      }
      const newTab = createBrowserTab(resolvedUrl, browserId);
      return openTabInRightSidebar(prev, newTab.id, { ...prev.tabs, [newTab.id]: newTab });
    });
    dispatchRightPanelTab('viewer');
  }, [updateState]);

  useEffect(() => {
    openBrowserRef.current = openBrowser;
  }, [openBrowser]);

  const closeTabByBrowserId = useCallback((browserId: string) => {
    const tab = findTabByBrowserId(stateRef.current.tabs, browserId);
    if (tab) closeTab(tab.id);
  }, [stateRef, closeTab]);

  useEffect(() => {
    closeTabByBrowserIdRef.current = closeTabByBrowserId;
  }, [closeTabByBrowserId]);

  const updateBrowserTabLabel = useCallback((tabId: string, label: string) => {
    updateState(prev => {
      const tab = prev.tabs[tabId];
      if (!tab) return prev;
      return { ...prev, tabs: { ...prev.tabs, [tabId]: { ...tab, label } } };
    });
  }, [updateState]);

  const openEmail = useCallback((emailId: string, subject: string, _paneId?: string) => {
    updateState(prev => {
      const existing = findTabByEmailId(prev.tabs, emailId);
      if (existing) {
        return openTabInRightSidebar(prev, existing.id, prev.tabs);
      }
      const newTab = createEmailTab(emailId, subject);
      return openTabInRightSidebar(prev, newTab.id, { ...prev.tabs, [newTab.id]: newTab });
    });
    dispatchRightPanelTab('viewer');
  }, [updateState]);

  const openChat = useCallback((threadId: string, channel: MessagingChannel, label: string, _paneId?: string) => {
    updateState(prev => {
      const existing = findTabByChatThreadId(prev.tabs, threadId);
      if (existing) {
        return openTabInRightSidebar(prev, existing.id, prev.tabs);
      }
      const newTab = createChatTab(threadId, channel, label);
      return openTabInRightSidebar(prev, newTab.id, { ...prev.tabs, [newTab.id]: newTab });
    });
    dispatchRightPanelTab('viewer');
  }, [updateState]);

  const openComputerUse = useCallback((artifact: ComputerUseArtifactData) => {
    let tabId = '';
    updateState(prev => {
      const existing = findComputerUseTabByArtifactId(prev.tabs, artifact.id);
      if (existing) {
        tabId = existing.id;
        const updatedTab = {
          ...existing,
          label: artifact.appName,
          computerUse: artifact,
        };
        return openTabInRightSidebar(prev, existing.id, { ...prev.tabs, [existing.id]: updatedTab });
      }

      const newTab = createComputerUseTab(artifact);
      tabId = newTab.id;
      return openTabInRightSidebar(prev, newTab.id, { ...prev.tabs, [newTab.id]: newTab });
    });
    dispatchRightPanelTab('viewer');
    return tabId;
  }, [updateState]);

  const openInterface = useCallback((projectPath: string, label?: string): string => {
    let tabId = '';
    updateState(prev => {
      const existing = findInterfaceTabByPath(prev.tabs, projectPath);
      if (existing) {
        tabId = existing.id;
        const nextTabs = label && label.trim() !== existing.label
          ? { ...prev.tabs, [existing.id]: { ...existing, label: label.trim() } }
          : prev.tabs;
        return openTabInRightSidebar(prev, existing.id, nextTabs);
      }
      const newTab = createInterfaceTab(projectPath, label);
      tabId = newTab.id;
      return openTabInRightSidebar(prev, newTab.id, { ...prev.tabs, [newTab.id]: newTab });
    });
    dispatchRightPanelTab('viewer');
    return tabId;
  }, [updateState]);

  const openSettings = useCallback((paneId?: string, section?: string) => {
    trackSettingsOpened(section);
    updateState(prev => {
      const existing = findSettingsTab(prev.tabs);
      if (existing) {
        const pane = findPaneByTabId(prev.tree, existing.id);
        if (pane) {
          const tabs = section
            ? { ...prev.tabs, [existing.id]: { ...existing, settingsSection: section } }
            : prev.tabs;
          return {
            ...prev,
            tabs,
            leftSidebar: { ...prev.leftSidebar, isOpen: true },
            tree: setActiveTabInPane(prev.tree, pane.id, existing.id),
            activePaneId: pane.id,
            activeTabRegion: 'main',
          };
        }
      }
      const newTab = createSettingsTab(section);
      const targetPaneId = getActivePane(paneId);
      return {
        ...prev,
        tabs: { ...prev.tabs, [newTab.id]: newTab },
        leftSidebar: { ...prev.leftSidebar, isOpen: true },
        tree: addTabToPane(prev.tree, targetPaneId, newTab.id),
        activePaneId: targetPaneId,
        activeTabRegion: 'main',
      };
    });
  }, [updateState, getActivePane]);

  const toggleSettings = useCallback((paneId?: string) => {
    const existing = findSettingsTab(stateRef.current.tabs);
    if (existing) closeTab(existing.id);
    else openSettings(paneId);
  }, [stateRef, closeTab, openSettings]);

  const openScheduled = useCallback((paneId?: string) => {
    updateState(prev => {
      const existing = findScheduledTab(prev.tabs);
      if (existing) {
        const pane = findPaneByTabId(prev.tree, existing.id);
        if (pane) {
          return {
            ...prev,
            tree: setActiveTabInPane(prev.tree, pane.id, existing.id),
            activePaneId: pane.id,
            activeTabRegion: 'main',
          };
        }
      }
      const newTab = createScheduledTab();
      const targetPaneId = getActivePane(paneId);
      return {
        ...prev,
        tabs: { ...prev.tabs, [newTab.id]: newTab },
        tree: addTabToPane(prev.tree, targetPaneId, newTab.id),
        activePaneId: targetPaneId,
        activeTabRegion: 'main',
      };
    });
  }, [updateState, getActivePane]);

  const toggleScheduled = useCallback((paneId?: string) => {
    const existing = findScheduledTab(stateRef.current.tabs);
    if (existing) closeTab(existing.id);
    else openScheduled(paneId);
  }, [stateRef, closeTab, openScheduled]);

  const openPlugins = useCallback((paneId?: string) => {
    updateState(prev => {
      const existing = findPluginsTab(prev.tabs);
      if (existing) {
        const pane = findPaneByTabId(prev.tree, existing.id);
        if (pane) {
          return {
            ...prev,
            tree: setActiveTabInPane(prev.tree, pane.id, existing.id),
            activePaneId: pane.id,
            activeTabRegion: 'main',
          };
        }
      }
      const newTab = createPluginsTab();
      const targetPaneId = getActivePane(paneId);
      return {
        ...prev,
        tabs: { ...prev.tabs, [newTab.id]: newTab },
        tree: addTabToPane(prev.tree, targetPaneId, newTab.id),
        activePaneId: targetPaneId,
        activeTabRegion: 'main',
      };
    });
  }, [updateState, getActivePane]);

  const togglePlugins = useCallback((paneId?: string) => {
    const existing = findPluginsTab(stateRef.current.tabs);
    if (existing) closeTab(existing.id);
    else openPlugins(paneId);
  }, [stateRef, closeTab, openPlugins]);

  const openAgentTab = useCallback((
    agentTabId: string,
    label: string,
    extra?: { terminalAgent?: string; modelConfig?: AgentModelConfig; cwd?: string; workspacePath?: string },
    paneId?: string,
  ) => {
    let newTabId = '';
    updateState(prev => {
      const newTab = extra?.terminalAgent
        ? createTerminalEditorTab(agentTabId, label, {
            terminalAgent: extra.terminalAgent,
            modelConfig: extra?.modelConfig,
            cwd: extra?.cwd,
          })
        : createEmptyAgentTab(
            extra?.modelConfig ?? getDefaultAgentModelConfig(),
            { workspacePath: extra?.workspacePath ?? workspacePathRef.current ?? undefined },
          );
      newTabId = newTab.id;

      if (paneId === 'sidebar') {
        return {
          ...prev,
          tabs: { ...prev.tabs, [newTab.id]: newTab },
          sidebarPane: appendSidebarPaneTab(prev.sidebarPane, newTab.id),
          rightSidebar: {
            ...prev.rightSidebar,
            isOpen: true,
            width: prev.rightSidebar.width < 360 ? DEFAULT_RIGHT_SIDEBAR_WIDTH : prev.rightSidebar.width,
          },
          activeTabRegion: 'sidebar',
        };
      }

      const targetPaneId = getActivePane(paneId);
      return {
        ...prev,
        tabs: { ...prev.tabs, [newTab.id]: newTab },
        tree: addTabToPane(prev.tree, targetPaneId, newTab.id),
        activePaneId: targetPaneId,
        activeTabRegion: 'main',
      };
    });
    if (paneId === 'sidebar') {
      dispatchRightPanelTab('viewer');
    }
    if (newTabId && !extra?.terminalAgent) {
      focusComposer({ agentId: newTabId, delay: 0 });
    }
  }, [getActivePane, getDefaultAgentModelConfig, updateState, workspacePathRef]);

  const openAgentSessionTab = useCallback((options: {
    agentId?: string;
    label?: string;
    requestId?: string;
    startupId?: string;
    initialMessage?: string;
    conversationId?: string;
    threadId?: string;
    callerToken?: string;
    workspacePath?: string;
    modelConfig?: AgentModelConfig;
    systemPrompt?: string;
    agentChannel?: MessagingChannel;
    agentChannelThreadId?: string;
    activate?: boolean;
    paneId?: string;
  }): string => {
    let nextAgentId = options.agentId ?? '';
    const shouldFocusComposer = options.activate !== false
      && !options.initialMessage
      && !options.startupId
      && !options.conversationId
      && !options.threadId;

    updateState(prev => {
      const targetPaneId = getActivePane(options.paneId);
      const nextTab = createConfiguredAgentTab({
        id: options.agentId,
        label: options.label ?? 'Agent',
        modelConfig: options.modelConfig ?? getDefaultAgentModelConfig(),
        workspacePath: options.workspacePath ?? workspacePathRef.current ?? undefined,
        systemPrompt: options.systemPrompt,
        startupId: options.startupId,
        requestId: options.startupId ? undefined : options.requestId,
        initialMessage: options.startupId ? undefined : options.initialMessage,
        conversationId: options.conversationId,
        codexThreadId: options.threadId,
        callerToken: options.callerToken,
        agentChannel: options.agentChannel,
        agentChannelThreadId: options.agentChannelThreadId,
      });
      nextAgentId = nextTab.id;

      if (options.activate === false) {
        return {
          ...prev,
          tabs: { ...prev.tabs, [nextTab.id]: nextTab },
          tree: updatePane(prev.tree, targetPaneId, pane => ({
            ...pane,
            tabIds: [...pane.tabIds, nextTab.id],
            activeTabId: pane.activeTabId ?? nextTab.id,
          })),
        };
      }

      return {
        ...prev,
        tabs: { ...prev.tabs, [nextTab.id]: nextTab },
        tree: addTabToPane(prev.tree, targetPaneId, nextTab.id),
        activePaneId: targetPaneId,
        activeTabRegion: 'main',
      };
    });

    if (nextAgentId && shouldFocusComposer) {
      focusComposer({ agentId: nextAgentId, delay: 0 });
    }

    return nextAgentId;
  }, [getActivePane, getDefaultAgentModelConfig, updateState, workspacePathRef]);

  const morphNewTabToAgent = useCallback((
    oldTabId: string,
    initialMessage: string,
    modelConfig: AgentModelConfig,
  ) => {
    console.log('[useTabOpeners] morphNewTabToAgent called', {
      oldTabId,
      messageLen: initialMessage.length,
      provider: modelConfig.provider,
      modelId: modelConfig.modelId,
      apiFormat: modelConfig.apiFormat,
      baseURL: modelConfig.baseURL,
      hasApiKey: !!modelConfig.apiKey,
    });
    updateState(prev => {
      const oldTab = prev.tabs[oldTabId];
      if (!oldTab || oldTab.type !== 'agent') {
        console.error('[useTabOpeners] morphNewTabToAgent FAILED: tab not found or not agent type', { oldTabId, oldTab: oldTab ? { type: oldTab.type, id: oldTab.id } : null, availableTabIds: Object.keys(prev.tabs) });
        return prev;
      }

      const pane = findPaneByTabId(prev.tree, oldTabId);
      if (!pane) {
        console.error('[useTabOpeners] morphNewTabToAgent FAILED: pane not found for tab', { oldTabId });
        return prev;
      }

      console.log('[useTabOpeners] morphNewTabToAgent creating agent tab', { oldTabId, paneId: pane.id });
      const newTab = createAgentTab(initialMessage, modelConfig, {
        morphTransition: true,
        workspacePath: workspacePathRef.current ?? undefined,
      });

      // Swap the tab in the pane's tabIds at the same index
      const idx = pane.tabIds.indexOf(oldTabId);
      const newTabIds = [...pane.tabIds];
      newTabIds[idx] = newTab.id;

      const tree = updatePane(prev.tree, pane.id, p => ({
        ...p,
        tabIds: newTabIds,
        activeTabId: p.activeTabId === oldTabId ? newTab.id : p.activeTabId,
      }));

      // Remove old tab, add new tab to registry
      const tabs = { ...prev.tabs };
      delete tabs[oldTabId];
      tabs[newTab.id] = newTab;

      console.log('[useTabOpeners] morphNewTabToAgent SUCCESS: swapped tab', { oldTabId, newTabId: newTab.id });
      return { ...prev, tree, tabs };
    });
  }, [updateState, workspacePathRef]);

  return {
    fetchThumbnailForTab,
    openFile,
    refreshTab,
    openNewTab,
    openSeededAgentTab,
    openFolder,
    openBrowser,
    closeTabByBrowserId,
    updateBrowserTabLabel,
    openEmail,
    openChat,
    openComputerUse,
    openInterface,
    openSettings,
    toggleSettings,
    openScheduled,
    toggleScheduled,
    openPlugins,
    togglePlugins,
    openAgentTab,
    openAgentSessionTab,
    morphNewTabToAgent,
    openBrowserRef,
    closeTabByBrowserIdRef,
  };
}
