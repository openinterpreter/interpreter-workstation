import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { ExternalLink, FileText, FolderOpen, Globe, LayoutGrid, Mail, Maximize2, Monitor, Plus, Terminal, X } from 'lucide-react';
import { Explorer } from './Explorer';
import type { FileTreeNode } from './explorer/types';
import { getWorkspace, getWorkspaceFiles } from '../api';
import { simpleInterfaceClient } from './simple/simpleInterfaceClient';
import { useLayout } from '../hooks/useLayout';
import {
  getRuntimeSystemInfo,
  openExternal,
  pathJoin,
  showContextMenu,
  showItemInFolder,
  workspace as workspaceIpc,
  type ContextMenuItem,
} from '@/ipc';
import { getRevealInFileManagerLabel } from '../utils/workspacePickerMenu';
import { canUseHostNativeFileManager, isWorkstationReadOnly } from '../remote/workstationConnection';
import {
  clearActivePaneTabDragData,
  createPaneTabDragData,
  setActivePaneTabDragData,
} from '../utils/paneTabDrag';
import { AGENT_SIDEBAR_ID, EXPLORER_SIDEBAR_ID } from '../../shared/element-ids';
import type { Tab } from '../../shared/types/layout';

export type RightPanelTab = 'new-tab' | 'files' | 'viewer';

export const RIGHT_PANEL_SET_TAB_EVENT = 'right-panel:set-tab';

export function dispatchRightPanelTab(tab: RightPanelTab | 'pinned'): void {
  if (typeof window === 'undefined') return;
  const normalized: RightPanelTab = tab === 'pinned' ? 'viewer' : tab;
  window.dispatchEvent(new CustomEvent<{ tab: RightPanelTab }>(RIGHT_PANEL_SET_TAB_EVENT, { detail: { tab: normalized } }));
}

interface RightPanelProps {
  onFileOpen: (path: string) => void;
}

function normalizeWebInputUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'https://www.google.com';
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  if (trimmed.includes('.') && !trimmed.includes(' ')) {
    return `https://${trimmed}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
}

function renderSidebarTabIcon(tab: Tab) {
  if (tab.thumbnail) {
    return <img src={tab.thumbnail} alt="" className="size-3.5 shrink-0 rounded-[2px] object-cover" />;
  }
  if (tab.type === 'folder') {
    return <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (tab.type === 'browser') {
    if (tab.faviconUrl) {
      return (
        <img
          src={tab.faviconUrl}
          alt=""
          className="size-3.5 shrink-0 rounded-[2px] object-contain"
          onError={(e) => {
            (e.currentTarget as HTMLImageElement).style.display = 'none';
          }}
        />
      );
    }
    return <Globe className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (tab.type === 'email') {
    return <Mail className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (tab.type === 'terminal') {
    return <Terminal className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (tab.type === 'computer-use') {
    return <Monitor className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (tab.type === 'interface') {
    return <LayoutGrid className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return <FileText className="size-3.5 shrink-0 text-muted-foreground" />;
}

export function RightPanel({ onFileOpen }: RightPanelProps) {
  const {
    state,
    closeTab,
    openBrowser,
    openInterface,
    openAgentTab,
    setSidebarActiveTab,
    moveSidebarTab,
    setActiveTabRegion,
    setFullscreenArtifactTabId,
    updatePaneRect,
  } = useLayout();

  const sidebarTabIds = state.sidebarPane?.tabIds ?? [];
  const sidebarTabCount = sidebarTabIds.length;
  const activeSidebarTabId = state.sidebarPane?.activeTabId ?? sidebarTabIds[0] ?? null;

  const previousCountRef = useRef(sidebarTabCount);
  const viewerSlotRef = useRef<HTMLDivElement>(null);
  const [activeMode, setActiveMode] = useState<RightPanelTab>(sidebarTabCount > 0 ? 'viewer' : 'new-tab');
  const [urlDraft, setUrlDraft] = useState('');
  const [workspacePath, setWorkspacePath] = useState<string | null>(null);
  const [quickFiles, setQuickFiles] = useState<Array<{ name: string; fullPath: string }>>([]);
  const [dragDropIndicator, setDragDropIndicator] = useState<{ tabId: string; side: 'left' | 'right' } | null>(null);

  const readOnlyWorkstation = isWorkstationReadOnly();
  const canUseNativeFileManager = canUseHostNativeFileManager();
  const runtimePlatform = getRuntimeSystemInfo().platform;

  const effectiveMode: RightPanelTab =
    activeMode === 'viewer' && (sidebarTabCount === 0 || !activeSidebarTabId)
      ? 'new-tab'
      : activeMode;

  const showFiles = effectiveMode === 'files';
  const showNewTabPage = effectiveMode === 'new-tab';
  const showViewerSlot = state.rightSidebar.isOpen && effectiveMode === 'viewer' && Boolean(activeSidebarTabId);

  useEffect(() => {
    let alive = true;
    const loadWorkspaceData = async () => {
      try {
        const { workspace } = await getWorkspace();
        if (!alive) return;
        setWorkspacePath(workspace);
        if (!workspace) {
          setQuickFiles([]);
          return;
        }
        const tree = await getWorkspaceFiles() as { files?: FileTreeNode[] } | undefined;
        if (!alive) return;
        const topFiles = (tree?.files ?? [])
          .filter((node) => node.type === 'file' && !node.name.startsWith('.'))
          .slice(0, 5)
          .map((node) => ({
            name: node.name,
            fullPath: pathJoin(workspace, node.path),
          }));
        setQuickFiles(topFiles);
      } catch {
        if (alive) setQuickFiles([]);
      }
    };

    void loadWorkspaceData();
    const unsub = workspaceIpc.onChanged(() => {
      void loadWorkspaceData();
    });
    return () => {
      alive = false;
      unsub();
    };
  }, []);

  useEffect(() => {
    const handler = (event: Event) => {
      const next = (event as CustomEvent<{ tab?: RightPanelTab | 'pinned' }>).detail?.tab;
      if (next === 'files' || next === 'new-tab') {
        setActiveMode(next);
      } else if (next === 'viewer' || next === 'pinned') {
        setActiveMode('viewer');
      }
    };
    window.addEventListener(RIGHT_PANEL_SET_TAB_EVENT, handler);
    return () => window.removeEventListener(RIGHT_PANEL_SET_TAB_EVENT, handler);
  }, []);

  useEffect(() => {
    if (sidebarTabCount > previousCountRef.current) {
      setActiveMode('viewer');
    } else if (sidebarTabCount === 0 && previousCountRef.current > 0 && activeMode === 'viewer') {
      setActiveMode('new-tab');
    }
    previousCountRef.current = sidebarTabCount;
  }, [activeMode, sidebarTabCount]);

  useLayoutEffect(() => {
    if (!showViewerSlot) {
      updatePaneRect('sidebar', null);
      return;
    }
    const el = viewerSlotRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      updatePaneRect('sidebar', new DOMRect(rect.x, rect.y, rect.width, rect.height));
    }
  }, [showViewerSlot, activeSidebarTabId, state.rightSidebar.width, updatePaneRect]);

  useEffect(() => {
    if (!showViewerSlot) {
      updatePaneRect('sidebar', null);
      return;
    }
    const el = viewerSlotRef.current;
    if (!el) return;

    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      updatePaneRect('sidebar', new DOMRect(rect.x, rect.y, rect.width, rect.height));
    };

    let frameId: number | null = null;
    const scheduleMeasure = () => {
      if (frameId != null) return;
      frameId = requestAnimationFrame(() => {
        frameId = null;
        measure();
      });
    };

    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(el);
    measure();
    window.addEventListener('layout:resize-end', measure);
    window.addEventListener('layout:sidebar-settled', measure);
    window.addEventListener('resize', scheduleMeasure);

    return () => {
      observer.disconnect();
      window.removeEventListener('layout:resize-end', measure);
      window.removeEventListener('layout:sidebar-settled', measure);
      window.removeEventListener('resize', scheduleMeasure);
      if (frameId != null) {
        cancelAnimationFrame(frameId);
      }
      updatePaneRect('sidebar', null);
    };
  }, [showViewerSlot, activeSidebarTabId, updatePaneRect]);

  const handleSelectViewerTab = useCallback((tabId: string) => {
    setActiveMode('viewer');
    setSidebarActiveTab(tabId);
    setActiveTabRegion('sidebar');
  }, [setActiveTabRegion, setSidebarActiveTab]);

  const handleOpenNewTabSurface = useCallback(() => {
    setUrlDraft('');
    setActiveMode('new-tab');
  }, []);

  const handleLaunchBrowserFromNewTab = useCallback((rawUrl?: string) => {
    const resolvedUrl = normalizeWebInputUrl(rawUrl ?? urlDraft);
    setUrlDraft('');
    openBrowser(resolvedUrl);
  }, [openBrowser, urlDraft]);

  const handleLaunchTerminalFromNewTab = useCallback(() => {
    openAgentTab(
      `terminal-${Date.now()}`,
      'Terminal',
      {
        terminalAgent: 'shell',
        cwd: workspacePath ?? undefined,
      },
      'sidebar',
    );
  }, [openAgentTab, workspacePath]);

  const handleLaunchInterfaceFromNewTab = useCallback(() => {
    void simpleInterfaceClient
      .createWorkspaceInterface(workspacePath ?? undefined, 'Workspace Interface')
      .then((res) => {
        openInterface(res.project.path, res.project.metadata.name);
      })
      .catch((err) => {
        console.error('[RightPanel] Failed to create interface:', err);
      });
  }, [openInterface, workspacePath]);

  const handleUrlInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleLaunchBrowserFromNewTab();
    }
  };

  const handleTabContextMenu = useCallback(async (event: MouseEvent, tab: Tab) => {
    event.preventDefault();
    event.stopPropagation();
    if (readOnlyWorkstation) return;

    const items: ContextMenuItem[] = [
      { label: 'Close Tab', action: 'close' },
    ];
    if (sidebarTabIds.length > 1) {
      items.push({ label: 'Close Other Tabs', action: 'close-others' });
    }
    if (tab.type === 'browser' && tab.url) {
      items.push({ label: '', action: '', separator: true });
      items.push({ label: 'Open in External Browser', action: 'open-external' });
    }
    if (tab.path) {
      items.push({ label: '', action: '', separator: true });
      items.push({ label: 'Copy Path', action: 'copy-path' });
      if (canUseNativeFileManager) {
        items.push({ label: getRevealInFileManagerLabel(runtimePlatform), action: 'reveal' });
      }
    }

    const action = await showContextMenu(items, 'right_panel_tab');
    if (action === 'close') {
      closeTab(tab.id);
    } else if (action === 'close-others') {
      for (const otherId of sidebarTabIds) {
        if (otherId !== tab.id) {
          closeTab(otherId);
        }
      }
    } else if (action === 'open-external' && tab.url) {
      void openExternal(tab.url);
    } else if (action === 'copy-path' && tab.path) {
      await navigator.clipboard.writeText(tab.path);
    } else if (action === 'reveal' && tab.path) {
      await showItemInFolder(tab.path);
    }
  }, [canUseNativeFileManager, closeTab, readOnlyWorkstation, runtimePlatform, sidebarTabIds]);

  const handleTabDragStart = useCallback((event: DragEvent<HTMLDivElement>, tab: Tab) => {
    event.dataTransfer.setData('text/right-sidebar-tab', tab.id);
    const dragData = createPaneTabDragData({
      tabId: tab.id,
      tab,
      sidebarMeta: {
        fromRightSidebar: true,
        tabType: tab.type,
        path: tab.path,
        url: tab.url,
        label: tab.label,
      },
    });
    event.dataTransfer.setData('application/json', JSON.stringify(dragData));
    event.dataTransfer.setData('text/plain', tab.id);
    setActivePaneTabDragData(dragData);
    event.dataTransfer.effectAllowed = 'copyMove';
  }, []);

  const handleTabDrop = useCallback((event: DragEvent<HTMLDivElement>, targetTabId: string) => {
    event.preventDefault();
    event.stopPropagation();
    setDragDropIndicator(null);
    const draggedTabId = event.dataTransfer.getData('text/right-sidebar-tab');
    if (!draggedTabId || draggedTabId === targetTabId) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const insertAfter = event.clientX >= rect.left + rect.width / 2;
    const targetIdx = sidebarTabIds.indexOf(targetTabId);
    if (targetIdx === -1) return;
    moveSidebarTab(draggedTabId, insertAfter ? targetIdx + 1 : targetIdx);
  }, [moveSidebarTab, sidebarTabIds]);

  const activePillStyle: React.CSSProperties = {
    border: 'var(--border-width) solid color-mix(in srgb, var(--border) 78%, transparent)',
  };

  return (
    <div
      data-testid={AGENT_SIDEBAR_ID}
      className="app-agent-sidebar-surface relative flex h-full w-full flex-col bg-transparent text-foreground"
      style={{
        borderLeft: 'var(--border-width) solid color-mix(in srgb, var(--border) 68%, transparent)',
      }}
      onMouseDownCapture={() => {
        if (state.rightSidebar.isOpen && effectiveMode === 'viewer' && sidebarTabCount > 0) {
          setActiveTabRegion('sidebar');
        }
      }}
    >
      {/* Top workspace tab strip aligned cleanly next to CustomTitleBar's PanelRight toggle */}
      <div
        className="flex shrink-0 items-center gap-1 pl-2"
        data-testid="right-panel-tab-bar"
        style={{
          height: 'var(--unit-height)',
          paddingRight: '46px',
          borderBottom: 'var(--border-width) solid color-mix(in srgb, var(--border) 72%, transparent)',
          WebkitAppRegion: 'no-drag',
        } as React.CSSProperties}
      >
        <div
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto scrollbar-none py-1"
          role="tablist"
          aria-label="Workspace panel tabs"
        >
          {sidebarTabIds.map((tabId) => {
            const tab = state.tabs[tabId];
            if (!tab) return null;
            const isTabActive = effectiveMode === 'viewer' && activeSidebarTabId === tabId;
            const showDropLeft = dragDropIndicator?.tabId === tabId && dragDropIndicator.side === 'left';
            const showDropRight = dragDropIndicator?.tabId === tabId && dragDropIndicator.side === 'right';

            return (
              <div
                key={tabId}
                role="tab"
                aria-selected={isTabActive}
                data-testid={`right-panel-tab-${tabId}`}
                data-tab-type={tab.type}
                data-tab-path={tab.path || undefined}
                data-active={isTabActive}
                draggable={!readOnlyWorkstation}
                onClick={() => handleSelectViewerTab(tabId)}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    e.stopPropagation();
                    closeTab(tabId);
                  }
                }}
                onContextMenu={(e) => {
                  void handleTabContextMenu(e, tab);
                }}
                onDragStart={(e) => handleTabDragStart(e, tab)}
                onDragEnd={() => {
                  setDragDropIndicator(null);
                  clearActivePaneTabDragData();
                }}
                onDragOver={(e) => {
                  if (!e.dataTransfer.types.includes('text/right-sidebar-tab')) return;
                  e.preventDefault();
                  const rect = e.currentTarget.getBoundingClientRect();
                  setDragDropIndicator({
                    tabId,
                    side: e.clientX < rect.left + rect.width / 2 ? 'left' : 'right',
                  });
                }}
                onDragLeave={() => setDragDropIndicator((prev) => (prev?.tabId === tabId ? null : prev))}
                onDrop={(e) => handleTabDrop(e, tabId)}
                title={tab.path || tab.url || tab.label}
                className={`group relative flex h-7 max-w-[175px] shrink-0 cursor-default select-none items-center gap-1.5 rounded-[8px] pl-2 pr-1.5 text-ui-sm transition-colors ${
                  isTabActive
                    ? 'bg-[var(--oa-surface-center)] font-medium text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:bg-foreground/[0.045] hover:text-foreground'
                }`}
                style={isTabActive ? activePillStyle : undefined}
              >
                {showDropLeft ? (
                  <div className="pointer-events-none absolute bottom-1 left-0 top-1 w-0.5 rounded-full bg-primary" />
                ) : null}
                {showDropRight ? (
                  <div className="pointer-events-none absolute bottom-1 right-0 top-1 w-0.5 rounded-full bg-primary" />
                ) : null}

                {renderSidebarTabIcon(tab)}
                <span className="min-w-0 flex-1 truncate">{tab.label}</span>

                {tab.type === 'browser' && tab.url ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void openExternal(tab.url!);
                    }}
                    title="Open in external browser"
                    aria-label="Open in external browser"
                    className="hidden size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground/75 transition-colors hover:bg-foreground/[0.08] hover:text-foreground group-hover:flex"
                  >
                    <ExternalLink className="size-2.5" />
                  </button>
                ) : null}

                {!readOnlyWorkstation ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(tabId);
                    }}
                    aria-label={`Close ${tab.label}`}
                    data-testid={`right-panel-tab-close-${tabId}`}
                    className={`size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground/75 transition-colors hover:bg-foreground/[0.08] hover:text-foreground ${
                      isTabActive ? 'flex' : 'hidden group-hover:flex'
                    }`}
                  >
                    <X className="size-3" />
                  </button>
                ) : null}
              </div>
            );
          })}

          {showFiles ? (
            <div
              role="tab"
              aria-selected
              data-testid="right-panel-files-tab"
              className="flex h-7 shrink-0 items-center gap-1.5 rounded-[8px] bg-[var(--oa-surface-center)] pl-2.5 pr-1.5 text-ui-sm font-medium text-foreground shadow-2xs"
              style={activePillStyle}
            >
              <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
              <span>Files</span>
              <button
                type="button"
                onClick={() => setActiveMode(sidebarTabCount > 0 ? 'viewer' : 'new-tab')}
                aria-label="Close Files view"
                className="flex size-4 items-center justify-center rounded-sm text-muted-foreground/75 transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </div>
          ) : null}

          {showNewTabPage ? (
            <div
              role="tab"
              aria-selected
              data-testid="right-panel-new-tab-pill"
              className="flex h-7 shrink-0 items-center gap-1.5 rounded-[8px] bg-[var(--oa-surface-center)] pl-2.5 pr-1.5 text-ui-sm font-medium text-foreground shadow-2xs"
              style={activePillStyle}
            >
              <Plus className="size-3.5 shrink-0 text-muted-foreground" />
              <span>New Tab</span>
              {sidebarTabCount > 0 ? (
                <button
                  type="button"
                  onClick={() => setActiveMode('viewer')}
                  aria-label="Close New Tab"
                  className="flex size-4 items-center justify-center rounded-sm text-muted-foreground/75 transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              ) : null}
            </div>
          ) : null}

          {!readOnlyWorkstation && !showNewTabPage ? (
            <button
              type="button"
              onClick={handleOpenNewTabSurface}
              data-testid="right-panel-new-tab-btn"
              title="New tab"
              aria-label="New tab"
              className="flex size-7 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
            >
              <Plus className="size-3.5" />
            </button>
          ) : null}
        </div>

        {effectiveMode === 'viewer' && activeSidebarTabId ? (
          <button
            type="button"
            onClick={() => setFullscreenArtifactTabId(activeSidebarTabId)}
            data-testid="right-panel-fullscreen-btn"
            title="Expand artifact fullscreen"
            aria-label="Expand artifact fullscreen"
            className="flex size-7 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
          >
            <Maximize2 className="size-3.5" />
          </button>
        ) : null}
      </div>

      {/* Content area */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* New Tab start page (Browser / Files / Terminal) */}
        {showNewTabPage ? (
          <div
            data-testid="right-panel-new-tab-page"
            className="flex h-full flex-col overflow-y-auto px-6 py-8"
          >
            <div className="mx-auto my-auto flex w-full max-w-[380px] flex-col gap-5">
              {/* Direct URL / web search bar */}
              <div
                className="flex items-center gap-2.5 rounded-[12px] px-3 py-2"
                style={{
                  border: 'var(--border-width) solid color-mix(in srgb, var(--border) 82%, transparent)',
                  background: 'color-mix(in srgb, var(--foreground) 3.5%, transparent)',
                }}
              >
                <Globe className="size-4 shrink-0 text-muted-foreground" />
                <input
                  type="text"
                  value={urlDraft}
                  onChange={(e) => setUrlDraft(e.target.value)}
                  onKeyDown={handleUrlInputKeyDown}
                  placeholder="Enter a URL or search the web..."
                  aria-label="Open URL in browser tab"
                  data-testid="right-panel-browser-url-input"
                  className="min-w-0 flex-1 bg-transparent text-ui-sm text-foreground outline-none placeholder:text-muted-foreground/65"
                />
              </div>

              {/* Tab launchers */}
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => handleLaunchBrowserFromNewTab('https://www.google.com')}
                  data-testid="right-panel-launch-browser"
                  className="flex flex-col items-start gap-2 rounded-[12px] p-3 text-left transition-colors hover:bg-foreground/[0.06]"
                  style={{
                    border: 'var(--border-width) solid color-mix(in srgb, var(--border) 75%, transparent)',
                    background: 'color-mix(in srgb, var(--foreground) 2.5%, transparent)',
                  }}
                >
                  <Globe className="size-4 text-muted-foreground" />
                  <div>
                    <div className="text-ui-sm font-medium text-foreground">Browser</div>
                    <div className="mt-0.5 text-ui-xs text-muted-foreground/75">Browse web</div>
                  </div>
                </button>

                {!readOnlyWorkstation ? (
                  <button
                    type="button"
                    onClick={handleLaunchInterfaceFromNewTab}
                    data-testid="right-panel-launch-interface"
                    className="flex flex-col items-start gap-2 rounded-[12px] p-3 text-left transition-colors hover:bg-foreground/[0.06]"
                    style={{
                      border: 'var(--border-width) solid color-mix(in srgb, var(--border) 75%, transparent)',
                      background: 'color-mix(in srgb, var(--foreground) 2.5%, transparent)',
                    }}
                  >
                    <LayoutGrid className="size-4 text-muted-foreground" />
                    <div>
                      <div className="text-ui-sm font-medium text-foreground">Interface</div>
                      <div className="mt-0.5 text-ui-xs text-muted-foreground/75">Interactive app</div>
                    </div>
                  </button>
                ) : null}

                <button
                  type="button"
                  onClick={() => setActiveMode('files')}
                  data-testid="right-panel-launch-files"
                  className="flex flex-col items-start gap-2 rounded-[12px] p-3 text-left transition-colors hover:bg-foreground/[0.06]"
                  style={{
                    border: 'var(--border-width) solid color-mix(in srgb, var(--border) 75%, transparent)',
                    background: 'color-mix(in srgb, var(--foreground) 2.5%, transparent)',
                  }}
                >
                  <FolderOpen className="size-4 text-muted-foreground" />
                  <div>
                    <div className="text-ui-sm font-medium text-foreground">Files</div>
                    <div className="mt-0.5 text-ui-xs text-muted-foreground/75">Browse tree</div>
                  </div>
                </button>

                {!readOnlyWorkstation ? (
                  <button
                    type="button"
                    onClick={handleLaunchTerminalFromNewTab}
                    data-testid="right-panel-launch-terminal"
                    className="flex flex-col items-start gap-2 rounded-[12px] p-3 text-left transition-colors hover:bg-foreground/[0.06]"
                    style={{
                      border: 'var(--border-width) solid color-mix(in srgb, var(--border) 75%, transparent)',
                      background: 'color-mix(in srgb, var(--foreground) 2.5%, transparent)',
                    }}
                  >
                    <Terminal className="size-4 text-muted-foreground" />
                    <div>
                      <div className="text-ui-sm font-medium text-foreground">Terminal</div>
                      <div className="mt-0.5 text-ui-xs text-muted-foreground/75">Open shell</div>
                    </div>
                  </button>
                ) : null}
              </div>

              {/* Recent workspace files for quick opening */}
              {quickFiles.length > 0 ? (
                <div className="flex flex-col gap-1 pt-1">
                  <div className="flex items-center justify-between px-1 text-ui-xs font-medium text-muted-foreground/75">
                    <span>Workspace files</span>
                    <button
                      type="button"
                      onClick={() => setActiveMode('files')}
                      className="text-ui-xs text-muted-foreground transition-colors hover:text-foreground"
                    >
                      Browse all
                    </button>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {quickFiles.map((file) => (
                      <button
                        key={file.fullPath}
                        type="button"
                        onClick={() => onFileOpen(file.fullPath)}
                        className="flex h-8 items-center gap-2 rounded-[8px] px-2.5 text-left text-ui-sm text-foreground/82 transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
                      >
                        <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate">{file.name}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Workspace file tree */}
        <div
          id="explorer-sidebar"
          data-testid={EXPLORER_SIDEBAR_ID}
          className="h-full min-h-0 px-2 pt-2"
          style={{ display: showFiles ? 'block' : 'none' }}
        >
          <Explorer onFileOpen={onFileOpen} />
        </div>

        {/* Stateful / document / browser / terminal viewer slot */}
        {showViewerSlot ? (
          <div
            ref={viewerSlotRef}
            data-pane-id="sidebar"
            data-testid="right-panel-viewer-slot"
            className="relative h-full min-h-0 w-full flex-1"
          />
        ) : null}
      </div>
    </div>
  );
}
