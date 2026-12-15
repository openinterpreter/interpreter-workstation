import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  Clock,
  Folder,
  FolderOpen,
  FolderPlus,
  PanelLeft,
  Plus,
  Puzzle,
  Search,
  Settings,
  SquarePen,
} from 'lucide-react';
import {
  getRecentWorkspaces,
  getWorkspace,
  type RecentWorkspaceFolder,
} from '../api';
import { ACTIVE_APP_BRAND } from '../branding';
import { useLanternNewSession } from '../hooks/useLanternWorkspace';
import { isLanternWorkspace, isMarketingDemoMode } from '../demo/marketingDemo';
import { useLayout } from '../hooks/useLayout';
import { useLeftSidebarFooterHeight } from '../hooks/useLeftSidebarFooterHeight';
import {
  canUseHostNativeFileManager,
  isWorkstationReadOnly,
} from '../remote/workstationConnection';
import { ConversationHistoryPanel, type ConversationPreview } from './ConversationHistoryPanel';
import { ContextMenu } from './ContextMenu';
import { InboxSidebar } from './InboxSidebar';
import { dispatchRightPanelTab } from './RightPanel';
import { SettingsNavList } from './settings/SettingsNavList';
import { isInterpreterOverlaySupportedPlatform } from '../../shared/constants/interpreter-overlay-platform';
import { resolveSettingsTabId } from '../../shared/settingsCatalog';
import { KeyboardShortcutHint } from './ui/keyboard-shortcut-hint';
import { TooltipButton } from './ui/tooltip-button';
import { TooltipWrapper } from './ui/tooltip-wrapper';
import { useCommandOverlay } from '../contexts/CommandOverlayContext';
import { formatPrimaryShortcut, formatShortcut } from '../utils/platformShortcuts';
import { WORKSTATION_SHORTCUTS } from '../../shared/shortcuts';
import { getRevealInFileManagerLabel, buildWorkspacePickerMenuItems } from '../utils/workspacePickerMenu';
import { findPaneById, getAllPanes } from '../utils/treeOperations';
import { focusComposer } from '../../agent/utils/focusComposer';
import { trackWorkspaceChanged } from '../utils/telemetry';
import { EXPLORER_BUTTON_ID } from '../../shared/element-ids';
import { isAgentTab } from '../../shared/types/layout';
import {
  getRuntimeSystemInfo,
  openFolderDialog,
  pathBasename,
  showItemInFolder,
  workspace as workspaceIpc,
} from '@/ipc';

export function shouldShowSidebarBrandLabel(platform: string): boolean {
  return platform !== 'win32';
}

interface SidebarProps {
  onFileOpen: (path: string) => void;
}

export function Sidebar({ onFileOpen: _onFileOpen }: SidebarProps) {
  const { t } = useTranslation();
  const {
    state,
    toggleLeftSidebar,
    setLeftSidebarTab,
    toggleRightSidebar,
    setRightSidebarOpen,
    openNewTab,
    toggleSettings,
    toggleScheduled,
    openPlugins,
    togglePlugins,
    closeTab,
    setActiveTab,
    updateTab,
  } = useLayout();

  const runtimePlatform = getRuntimeSystemInfo().platform;
  const isMac = runtimePlatform === 'darwin';
  const marketingDemoMode = isMarketingDemoMode();
  const singleWorkspace = isLanternWorkspace();
  const readOnlyWorkstation = isWorkstationReadOnly();
  const canUseNativeFileManager = canUseHostNativeFileManager();
  const activeTab = state.leftSidebar.activeTab;
  const rightSidebarOpen = state.rightSidebar.isOpen;

  const [workspacePath, setWorkspacePath] = useState<string | null>(null);
  const [recentFolders, setRecentFolders] = useState<RecentWorkspaceFolder[]>([]);
  const [workspaceMenuPos, setWorkspaceMenuPos] = useState<{ x: number; y: number } | null>(null);

  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const settingsFooterRef = useRef<HTMLDivElement | null>(null);
  const [sessionSearchOpen, setSessionSearchOpen] = useState(false);
  const { isCommandHeld, activatedKey } = useCommandOverlay();

  const sidebarShortcutLabel = formatShortcut(WORKSTATION_SHORTCUTS.toggleSidebar.tokens, runtimePlatform);
  const newSessionShortcutLabel = formatShortcut(WORKSTATION_SHORTCUTS.newSession.tokens, runtimePlatform);
  const filesShortcutLabel = formatShortcut(WORKSTATION_SHORTCUTS.toggleFiles.tokens, runtimePlatform);
  const openFolderShortcutLabel = formatShortcut(WORKSTATION_SHORTCUTS.openFolder.tokens, runtimePlatform);
  const settingsShortcutLabel = formatShortcut(WORKSTATION_SHORTCUTS.openSettings.tokens, runtimePlatform);

  useEffect(() => {
    let alive = true;
    void getWorkspace()
      .then(({ workspace }) => {
        if (alive) setWorkspacePath(workspace);
      })
      .catch(() => {});

    const unsubscribe = workspaceIpc.onChanged((event: { workspacePath: string | null }) => {
      setWorkspacePath(event.workspacePath);
    });
    const handleOpenPlugins = () => {
      openPlugins();
    };
    window.addEventListener('workstation:open-plugins', handleOpenPlugins);
    return () => {
      alive = false;
      unsubscribe();
      window.removeEventListener('workstation:open-plugins', handleOpenPlugins);
    };
  }, [openPlugins]);

  const activePane = state.activePaneId ? findPaneById(state.tree, state.activePaneId) : null;
  const activeCenterTab = activePane?.activeTabId ? state.tabs[activePane.activeTabId] : null;
  const isSettingsActive = activeCenterTab?.type === 'settings';
  const showSettingsFooter = !singleWorkspace && !readOnlyWorkstation && !isSettingsActive;
  useLeftSidebarFooterHeight(settingsFooterRef, showSettingsFooter);
  const overlaySupported = isInterpreterOverlaySupportedPlatform(runtimePlatform);
  const activeSettingsTab = resolveSettingsTabId(
    activeCenterTab?.type === 'settings' ? activeCenterTab.settingsSection : undefined,
    overlaySupported,
  );
  const activeThreadId = activeCenterTab && isAgentTab(activeCenterTab)
    ? (activeCenterTab.agent.session.codexThreadId ?? null)
    : null;
  const activeAgentId = activeCenterTab && isAgentTab(activeCenterTab)
    ? activeCenterTab.id
    : null;

  const findOpenBlankAgentTab = useCallback(() => {
    for (const pane of getAllPanes(state.tree)) {
      for (const tabId of pane.tabIds) {
        const tab = state.tabs[tabId];
        if (
          tab
          && isAgentTab(tab)
          && !tab.agent.session.codexThreadId
          && !tab.agent.session.initialMessage
          && !tab.agent.session.conversationId
        ) {
          return tab;
        }
      }
    }
    return null;
  }, [state.tabs, state.tree]);

  const closeOpenUtilityViewsIfAny = useCallback(() => {
    for (const pane of getAllPanes(state.tree)) {
      for (const tabId of pane.tabIds) {
        const type = state.tabs[tabId]?.type;
        if (type === 'settings' || type === 'scheduled' || type === 'plugins') {
          closeTab(tabId);
        }
      }
    }
  }, [closeTab, state.tabs, state.tree]);

  const handleOpenSessionFromSidebar = useCallback((conversation: ConversationPreview) => {
    const threadId = conversation.threadId;
    if (!threadId) return;

    closeOpenUtilityViewsIfAny();

    // 1. Focus an already-open tab for this thread if one exists.
    for (const pane of getAllPanes(state.tree)) {
      for (const tabId of pane.tabIds) {
        const tab = state.tabs[tabId];
        if (tab && isAgentTab(tab) && tab.agent.session.codexThreadId === threadId) {
          setActiveTab(tab.id);
          return;
        }
      }
    }

    // 2. Reuse an active blank agent tab in place so New Session tabs don't pile up.
    const blankTab = findOpenBlankAgentTab();
    if (blankTab) {
      updateTab(blankTab.id, (prev) => {
        if (!isAgentTab(prev)) return prev;
        return {
          ...prev,
          label: conversation.title,
          agent: {
            ...prev.agent,
            session: {
              ...prev.agent.session,
              conversationId: conversation.conversationId,
              codexThreadId: threadId,
            },
            runtime: {
              ...prev.agent.runtime,
              workspacePath: conversation.workspacePath || prev.agent.runtime.workspacePath,
            },
          },
        };
      });
      setActiveTab(blankTab.id);
      return;
    }

    // 3. Otherwise let LayoutIpcListeners open a session tab.
    window.dispatchEvent(new CustomEvent('conversation-history:open', {
      detail: {
        conversationId: conversation.conversationId,
        threadId,
        agentId: conversation.agentId,
        profileId: conversation.profileId,
        title: conversation.title,
        workspacePath: conversation.workspacePath,
      },
    }));
  }, [closeOpenUtilityViewsIfAny, findOpenBlankAgentTab, setActiveTab, state.tabs, state.tree, updateTab]);

  const handleNewSession = useCallback(() => {
    if (activeTab !== 'explorer') {
      setLeftSidebarTab('explorer');
    }
    closeOpenUtilityViewsIfAny();
    const blankTab = findOpenBlankAgentTab();
    if (blankTab) {
      setActiveTab(blankTab.id);
      focusComposer({ agentId: blankTab.id, delay: 0 });
      return;
    }
    openNewTab();
  }, [activeTab, closeOpenUtilityViewsIfAny, findOpenBlankAgentTab, openNewTab, setActiveTab, setLeftSidebarTab]);

  useLanternNewSession(singleWorkspace, handleNewSession);

  const handleToggleFilesPanel = useCallback(() => {
    // The sample opens with the Agent visible. Files must switch the panel,
    // not hide both the file tree and the only way back to the Agent.
    if (marketingDemoMode || !rightSidebarOpen) {
      dispatchRightPanelTab('files');
      setRightSidebarOpen(true);
    } else {
      toggleRightSidebar();
    }
  }, [marketingDemoMode, rightSidebarOpen, setRightSidebarOpen, toggleRightSidebar]);

  const switchWorkspaceTo = useCallback(async (path: string) => {
    const result = await workspaceIpc.set({ workspacePath: path });
    if (result.success) {
      trackWorkspaceChanged();
    }
  }, []);

  const handleChangeFolder = useCallback(async () => {
    const result = await openFolderDialog();
    if (!result.canceled && result.filePaths.length > 0) {
      await switchWorkspaceTo(result.filePaths[0]);
    }
  }, [switchWorkspaceTo]);

  const handleOpenWorkspaceMenu = useCallback(async (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    setWorkspaceMenuPos({ x: Math.round(rect.left), y: Math.round(rect.bottom + 4) });
    try {
      const recentRes = await getRecentWorkspaces();
      setRecentFolders(recentRes.folders);
    } catch {
      /* Menu still renders Open Folder */
    }
  }, []);

  const workspaceMenuItems = useMemo(() => buildWorkspacePickerMenuItems({
    workspacePath,
    recentFolders,
    revealWorkspaceLabel: getRevealInFileManagerLabel(runtimePlatform),
    openFolderShortcut: formatPrimaryShortcut('O', runtimePlatform),
    onRevealWorkspace: (path) => { void showItemInFolder(path); },
    onOpenFolder: () => { void handleChangeFolder(); },
    onSelectWorkspace: (path) => { void switchWorkspaceTo(path); },
    includeNativeFileManagerActions: canUseNativeFileManager,
  }), [
    canUseNativeFileManager,
    handleChangeFolder,
    recentFolders,
    runtimePlatform,
    switchWorkspaceTo,
    workspacePath,
  ]);

  const workspaceLabel = workspacePath
    ? (pathBasename(workspacePath) || workspacePath)
    : 'Default workspace';

  const navRowClass = (active: boolean) =>
    `flex h-[var(--oa-control-h-sm)] w-full items-center gap-2.5 rounded-[8px] px-2.5 text-left text-ui-sm transition-colors duration-100 ${
      active
        ? 'bg-foreground/[0.08] font-medium text-foreground'
        : 'text-foreground/78 hover:bg-foreground/[0.05] hover:text-foreground'
    }`;

  return (
    <div
      className="app-sidebar-surface relative flex h-full w-full flex-col overflow-hidden bg-transparent text-foreground"
      style={{
        zIndex: 1,
        borderRight: 'var(--border-width) solid color-mix(in srgb, var(--border) 68%, transparent)',
      }}
    >
      {/* Top title strip: brand aligned horizontally beside macOS traffic lights */}
      <div
        className="flex shrink-0 items-center justify-between gap-2 pr-2.5"
        style={{
          height: 'var(--unit-height)',
          paddingLeft: isMac
            ? 'max(14px, calc(var(--traffic-lights-width, 80px) + 14px))'
            : '14px',
          WebkitAppRegion: 'drag',
        } as CSSProperties}
      >
        {shouldShowSidebarBrandLabel(runtimePlatform) ? (
          <span className="min-w-0 truncate select-none text-[13px] font-medium leading-none tracking-[-0.015em] text-foreground/85">
            {ACTIVE_APP_BRAND.appName}
          </span>
        ) : (
          <span className="min-w-0 flex-1" aria-hidden="true" />
        )}

        {!isSettingsActive ? (
          <div className="flex shrink-0 items-center gap-0.5" style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}>
            <TooltipWrapper tooltip={t('help.history.search.title')} tooltipSide="bottom">
              <button
                type="button"
                ref={searchButtonRef}
                aria-label={t('help.history.search.title')}
                aria-expanded={sessionSearchOpen && activeTab !== 'inbox'}
                onClick={() => {
                  if (activeTab === 'inbox') setLeftSidebarTab('explorer');
                  setSessionSearchOpen(activeTab === 'inbox' || !sessionSearchOpen);
                }}
                className="oa-hover-chip titlebar-button flex size-7 items-center justify-center rounded-md text-muted-foreground/80 hover:text-foreground aria-expanded:bg-foreground/[0.08]"
              >
                <Search className="size-[15px]" />
              </button>
            </TooltipWrapper>
            <TooltipButton
              variant="ghost"
              size="icon-element"
              onClick={toggleLeftSidebar}
              data-testid={EXPLORER_BUTTON_ID}
              tooltip={t('help.sidebar.explorer.closeTitle')}
              helpDescription={t('help.sidebar.explorer.description')}
              shortcut={sidebarShortcutLabel}
              tooltipSide="bottom"
              className="oa-hover-chip titlebar-button relative size-7 min-w-0 border border-transparent bg-transparent text-muted-foreground/80 shadow-none hover:text-foreground"
            >
              <span className="transition-opacity duration-150 ease-out" style={{ opacity: isCommandHeld ? 0 : 1 }}>
                <PanelLeft className="size-[15px]" />
              </span>
              <KeyboardShortcutHint
                shortcut={WORKSTATION_SHORTCUTS.toggleSidebar.hintKey ?? '\\'}
                isCommandHeld={isCommandHeld}
                activatedKey={activatedKey}
                className="absolute inset-0 justify-center text-[10px]"
                activeClassName="text-foreground/60"
                inactiveClassName="text-muted-foreground/50"
                heldClassName="text-muted-foreground/50"
              />
            </TooltipButton>
          </div>
        ) : null}
      </div>

      {isSettingsActive && activeCenterTab ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2.5 pt-1 pb-3">
          <button
            type="button"
            onClick={() => closeTab(activeCenterTab.id)}
            data-testid="settings-back-to-chat"
            className="mb-3 flex h-8 shrink-0 items-center gap-2 rounded-[8px] px-2.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" />
            <span>Back to chat</span>
          </button>
          <SettingsNavList
            activeTab={activeSettingsTab}
            onSelectTab={(tabId) => updateTab(activeCenterTab.id, { settingsSection: tabId })}
            overlayVisible={overlaySupported}
          />
        </div>
      ) : activeTab === 'inbox' && !marketingDemoMode ? (
        <div className="flex min-h-0 flex-1 flex-col px-2.5 pb-2">
          <button
            type="button"
            onClick={() => setLeftSidebarTab('explorer')}
            className="mb-2 flex h-8 items-center gap-2 rounded-[8px] px-2.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" />
            <span>Back to sessions</span>
          </button>
          <div className="min-h-0 flex-1">
            <InboxSidebar />
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col px-2.5 pt-1">
          {/* Primary action: New Session */}
          {!readOnlyWorkstation ? (
            <TooltipWrapper
              tooltip={WORKSTATION_SHORTCUTS.newSession.label}
              helpDescription={WORKSTATION_SHORTCUTS.newSession.description}
              shortcut={newSessionShortcutLabel}
              tooltipSide="right"
            >
              <button
                type="button"
                onClick={handleNewSession}
                className="mb-2.5 flex h-[var(--oa-control-h-md)] w-full shrink-0 items-center justify-between rounded-[10px] px-3 text-ui-sm font-medium text-foreground transition-colors hover:bg-foreground/[0.06]"
                style={{
                  border: 'var(--border-width) solid color-mix(in srgb, var(--border) 88%, transparent)',
                  background: 'color-mix(in srgb, var(--foreground) 3.5%, transparent)',
                }}
              >
                <span className="flex items-center gap-2">
                  <SquarePen className="size-3.5 text-muted-foreground" />
                  <span>New Session</span>
                </span>
                {!singleWorkspace && (
                  <span className="font-mono text-ui-xs font-normal text-muted-foreground/65">
                    {newSessionShortcutLabel}
                  </span>
                )}
              </button>
            </TooltipWrapper>
          ) : null}

          {/* Concise primary navigation */}
          {!readOnlyWorkstation ? (
            <nav className="flex shrink-0 flex-col gap-0.5 pb-2" aria-label="Primary navigation">
              {!singleWorkspace && <>
              <button
                type="button"
                onClick={() => toggleScheduled()}
                data-testid="sidebar-nav-scheduled"
                className={navRowClass(activeCenterTab?.type === 'scheduled')}
              >
                <Clock className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="flex-1 truncate">Scheduled</span>
              </button>

              <button
                type="button"
                onClick={() => togglePlugins()}
                data-testid="sidebar-nav-plugins"
                className={navRowClass(activeCenterTab?.type === 'plugins')}
              >
                <Puzzle className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="flex-1 truncate">Plugins</span>
              </button>

              </>}
              <TooltipWrapper
                tooltip="Files"
                helpDescription={t('help.sidebar.panel.description')}
                shortcut={filesShortcutLabel}
                tooltipSide="right"
              >
                <button
                  type="button"
                  onClick={handleToggleFilesPanel}
                  className={navRowClass(rightSidebarOpen)}
                >
                  <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="flex-1 truncate">Files</span>
                </button>
              </TooltipWrapper>
            </nav>
          ) : null}

          {/* Workspaces & Sessions section */}
          <div className="mt-1 flex min-h-0 flex-1 flex-col pt-1">
            {!singleWorkspace && <div className="mb-1 flex shrink-0 items-center justify-between px-2">
              <span className="text-ui-xs font-medium text-muted-foreground/75">
                Workspaces
              </span>
              <div className="flex items-center gap-0.5">
                {!readOnlyWorkstation ? (
                  <TooltipWrapper
                    tooltip="Switch or open workspace"
                    shortcut={openFolderShortcutLabel}
                    tooltipSide="bottom"
                  >
                    <button
                      type="button"
                      onClick={handleOpenWorkspaceMenu}
                      aria-label="Switch workspace"
                      className="flex size-6 items-center justify-center rounded-[6px] text-muted-foreground/75 transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
                    >
                      <FolderPlus className="size-3.5" />
                    </button>
                  </TooltipWrapper>
                ) : null}
              </div>
            </div>}

            {/* Active workspace row */}
            <div className="group mb-1 flex h-[var(--oa-control-h-sm)] shrink-0 items-center gap-1.5 rounded-[8px] px-2.5 text-ui-sm font-medium text-foreground/90 transition-colors hover:bg-foreground/[0.05]">
              {singleWorkspace ? (
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">Field Lantern</span>
                </span>
              ) : <TooltipWrapper
                tooltip={workspacePath ?? 'Default workspace'}
                helpDescription="Click to switch workspace folder"
                shortcut={openFolderShortcutLabel}
                tooltipSide="right"
              >
                <button
                  type="button"
                  onClick={readOnlyWorkstation ? undefined : handleOpenWorkspaceMenu}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{workspaceLabel}</span>
                </button>
              </TooltipWrapper>}
              {!readOnlyWorkstation ? (
                <TooltipWrapper
                  tooltip={`New session in ${workspaceLabel}`}
                  shortcut={newSessionShortcutLabel}
                  tooltipSide="right"
                >
                  <button
                    type="button"
                    onClick={handleNewSession}
                    aria-label={`New session in ${workspaceLabel}`}
                    className="flex size-5 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground opacity-0 transition-opacity hover:bg-foreground/[0.08] hover:text-foreground group-hover:opacity-100"
                  >
                    <Plus className="size-3.5" />
                  </button>
                </TooltipWrapper>
              ) : null}
            </div>

            {/* Flat session history list nested under active workspace */}
            <div className="min-h-0 flex-1 overflow-hidden pl-3">
              <ConversationHistoryPanel
                variant="sidebar"
                fillHeight
                searchOpen={sessionSearchOpen}
                onDismissSearch={() => {
                  setSessionSearchOpen(false);
                  searchButtonRef.current?.focus();
                }}
                onSelect={() => setSessionSearchOpen(false)}
                activeThreadId={activeThreadId}
                activeAgentId={activeAgentId}
                onOpenConversation={handleOpenSessionFromSidebar}
                readOnly={readOnlyWorkstation}
              />
            </div>
          </div>
        </div>
      )}

      {/* Minimal Settings footer */}
      {showSettingsFooter ? (
        <div
          ref={settingsFooterRef}
          className="shrink-0 px-2.5 py-2"
          style={{
            borderTop: 'var(--border-width) solid color-mix(in srgb, var(--border) 60%, transparent)',
          }}
        >
          <TooltipWrapper
            tooltip={WORKSTATION_SHORTCUTS.openSettings.label}
            helpDescription={WORKSTATION_SHORTCUTS.openSettings.description}
            shortcut={settingsShortcutLabel}
            tooltipSide="right"
          >
            <button
              type="button"
              onClick={() => toggleSettings()}
              className={`flex h-8 w-full items-center justify-between rounded-[8px] px-2.5 text-[13px] transition-colors ${
                activeCenterTab?.type === 'settings'
                  ? 'bg-foreground/[0.08] font-medium text-foreground'
                  : 'text-foreground/80 hover:bg-foreground/[0.05] hover:text-foreground'
              }`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <Settings className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">Settings</span>
              </span>
              <span className="font-mono text-[11px] text-muted-foreground/55">
                {settingsShortcutLabel}
              </span>
            </button>
          </TooltipWrapper>
        </div>
      ) : null}

      {workspaceMenuPos ? (
        <ContextMenu
          x={workspaceMenuPos.x}
          y={workspaceMenuPos.y}
          items={workspaceMenuItems}
          onClose={() => setWorkspaceMenuPos(null)}
        />
      ) : null}
    </div>
  );
}
