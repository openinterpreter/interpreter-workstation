/**
 * CustomTitleBar Component
 *
 * macOS custom title bar - just buttons, no tabs
 * Tabs are now rendered in EditorLayout per-pane
 */

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LogOut, PanelLeft, PanelRight, Plus } from 'lucide-react';
import { useLayout } from '../../hooks/useLayout';
import { getWorkspace, getRecentWorkspaces, type RecentWorkspaceFolder } from '../../api';
import { TooltipButton } from '../ui/tooltip-button';
import { KeyboardShortcutHint } from '../ui/keyboard-shortcut-hint';
import { ContextMenu } from '../ContextMenu';
import { CUSTOM_TITLEBAR_ID, EXPLORER_BUTTON_ID, CHAT_BUTTON_ID, APPROVAL_BADGE_ID } from '../../../shared/element-ids';
import { workspace, windowIpc, macTitlebarClicked, showContextMenu, openFolderDialog, showItemInFolder, getRuntimeSystemInfo, openExternal, zoomFactor as zoomFactorIpc, type ContextMenuItem } from '@/ipc';
import { cn } from '@/lib/utils';
import { trackWorkspaceChanged } from '@/utils/telemetry';
import type { WindowFullscreenChangedEvent } from '../../../electron/ipc/registry';
import { useCommandOverlay } from '../../contexts/CommandOverlayContext';
import { AgentAttentionIndicator } from '../AgentAttentionIndicator';
import {
  WINDOWS_TITLE_MENUS,
  getWindowsTitleMenuItems,
  type WindowsTitleMenu,
  type WindowsTitleMenuAction,
} from '../../utils/windowsTitleMenu';
import { buildWorkspacePickerMenuItems, getRevealInFileManagerLabel } from '../../utils/workspacePickerMenu';
import { formatPrimaryShortcut, formatShortcut } from '../../utils/platformShortcuts';
import { WORKSTATION_SHORTCUTS } from '../../../shared/shortcuts';
import { dispatchRightPanelTab } from '../RightPanel';
import { isFullBleedFullscreenInterface } from '../../utils/fullscreenArtifactLayout';
import { getDragRegionStyle } from '../../utils/titlebarLayout';
import { usePendingApprovalsByAgent } from '../../hooks/usePendingApprovalsByAgent';
import { isMarketingDemoMode } from '../../demo/marketingDemo';
import {
  canUseHostNativeFileManager,
  getBrowserWorkstationConnection,
  isPublicWorkstationPublication,
  isWorkstationReadOnly,
  workstationFetch,
} from '../../remote/workstationConnection';
import { clampZoomFactor, DEFAULT_ZOOM_FACTOR } from '../../../shared/zoom';
import { openFeedbackPopover, openWhatsNewModal } from '../../utils/feedback';

const WINDOWS_TITLE_MENU_ZOOM_STEP = 0.1;

export function CustomTitleBar() {
  const { t } = useTranslation();
  const { state, setLeftSidebarTab, setRightSidebarOpen, toggleLeftSidebar, toggleRightSidebar, setActiveTabRegion, openNewTab, openSettings, setFullscreenArtifactTabId } = useLayout();
  const [workspacePath, setWorkspacePath] = useState<string | null>(null);
  const [workspaceMenuPos, setWorkspaceMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [recentFolders, setRecentFolders] = useState<RecentWorkspaceFolder[]>([]);
  const [_isFullScreen, setIsFullScreen] = useState(false);
  const { isCommandHeld, activatedKey } = useCommandOverlay();
  const pendingApprovalsByAgent = usePendingApprovalsByAgent();
  const runtimePlatform = getRuntimeSystemInfo().platform;
  const marketingDemoMode = isMarketingDemoMode();
  const readOnlyWorkstation = isWorkstationReadOnly();
  const canUseNativeFileManager = canUseHostNativeFileManager();
  const browserConnection = getBrowserWorkstationConnection();
  const canSignOut = browserConnection.host === 'remote'
    && !isPublicWorkstationPublication()
    && browserConnection.authentication === 'password';
  const isMac = runtimePlatform === 'darwin';
  const isWindows = runtimePlatform === 'win32';

  const leftActiveTab = state.leftSidebar.activeTab;
  const leftSidebarOpen = state.leftSidebar.isOpen;
  const rightSidebarOpen = state.rightSidebar.isOpen;
  const fullscreenTab = state.fullscreenArtifactTabId ? state.tabs[state.fullscreenArtifactTabId] : undefined;
  const isFullscreenArtifact = Boolean(fullscreenTab);
  const isFullBleedInterface = isFullBleedFullscreenInterface(fullscreenTab, state.sidebarPane?.tabIds ?? []);
  const showTitlebarNewTab = !readOnlyWorkstation && (isFullscreenArtifact || !rightSidebarOpen);
  const newPanelTabShortcutLabel = formatShortcut(WORKSTATION_SHORTCUTS.newPanelTab.tokens, runtimePlatform);
  const sidebarApprovalCount = useMemo(
    () => (state.sidebarPane?.tabIds ?? []).reduce(
      (total, tabId) => total + (pendingApprovalsByAgent.get(tabId) ?? 0),
      0,
    ),
    [pendingApprovalsByAgent, state.sidebarPane?.tabIds],
  );
  const showClosedSidebarAttentionBadge = !rightSidebarOpen && sidebarApprovalCount > 0;
  const leftControlsRef = useRef<HTMLDivElement | null>(null);
  const rightControlsRef = useRef<HTMLDivElement | null>(null);

  const TITLEBAR_LAYOUT_CHANGED_EVENT = 'titlebar:layout-changed';
  const WINDOWS_LEFT_RESERVE_GAP = 8;
  const WINDOWS_RIGHT_RESERVE_GAP = 8;

  // Handle left sidebar tab click with toggle behavior
  const handleLeftTabClick = (tab: 'explorer') => {
    if (leftActiveTab === tab && leftSidebarOpen) {
      toggleLeftSidebar();
    } else {
      setLeftSidebarTab(tab);
      if (!leftSidebarOpen) {
        toggleLeftSidebar();
      }
    }
  };

  // Handle right sidebar button click with toggle behavior (exits fullscreen into split view if active)
  const handleRightSidebarClick = () => {
    if (isFullscreenArtifact) {
      setFullscreenArtifactTabId(null);
      setRightSidebarOpen(true);
      setActiveTabRegion('sidebar');
      return;
    }
    if (rightSidebarOpen) {
      toggleRightSidebar();
    } else {
      toggleRightSidebar();
      if ((state.sidebarPane?.tabIds.length ?? 0) > 0) {
        setActiveTabRegion('sidebar');
      }
    }
  };

  const handleTitlebarNewTabClick = () => {
    if (isFullscreenArtifact) {
      setFullscreenArtifactTabId(null);
    }
    setRightSidebarOpen(true);
    dispatchRightPanelTab('new-tab');
    setActiveTabRegion('sidebar');
  };

  // Load initial workspace and listen for changes
  useEffect(() => {
    async function loadWorkspace() {
      try {
        const { workspace } = await getWorkspace();
        setWorkspacePath(workspace);
      } catch (err) {
        console.error('[CustomTitleBar] Failed to load workspace:', err);
      }
    }

    loadWorkspace();

    const unsubscribe = workspace.onChanged((event: { workspacePath: string | null }) => {
      setWorkspacePath(event.workspacePath);
    });

    return unsubscribe;
  }, []);

  // Listen for fullscreen changes
  useEffect(() => {
    const unsubscribe = windowIpc.onFullscreenChanged((event: WindowFullscreenChangedEvent) => {
      setIsFullScreen(event.isFullScreen);
    });

    return unsubscribe;
  }, []);

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (!isWindows) {
      root.style.removeProperty('--windows-titlebar-left-reserve');
      root.style.removeProperty('--windows-titlebar-right-reserve');
      return;
    }

    let frame: number | null = null;
    const observer = new ResizeObserver(() => {
      scheduleMeasure();
    });

    const measure = () => {
      frame = null;
      const leftRect = leftControlsRef.current?.getBoundingClientRect();
      const rightRect = rightControlsRef.current?.getBoundingClientRect();

      if (leftRect) {
        const leftReserve = Math.ceil(leftRect.right + WINDOWS_LEFT_RESERVE_GAP);
        root.style.setProperty('--windows-titlebar-left-reserve', `${leftReserve}px`);
      }

      if (rightRect) {
        const rightReserve = Math.ceil(Math.max(0, window.innerWidth - rightRect.left + WINDOWS_RIGHT_RESERVE_GAP));
        root.style.setProperty('--windows-titlebar-right-reserve', `${rightReserve}px`);
      }

      window.dispatchEvent(new Event(TITLEBAR_LAYOUT_CHANGED_EVENT));
    };

    function scheduleMeasure() {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(measure);
    }

    if (leftControlsRef.current) observer.observe(leftControlsRef.current);
    if (rightControlsRef.current) observer.observe(rightControlsRef.current);

    window.addEventListener('resize', scheduleMeasure);
    scheduleMeasure();

    return () => {
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
      }
      window.removeEventListener('resize', scheduleMeasure);
      observer.disconnect();
    };
  }, [isWindows]);

  // Handle double-click on title bar (macOS window behavior)
  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isMac) return;
    if (e.currentTarget === e.target) {
      macTitlebarClicked();
    }
  };

  // Workspace context menu (custom HTML menu so it matches app popovers in all modes)
  const handleWorkspaceContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    if (readOnlyWorkstation) return;
    // Load persisted picker data only. Does not probe the filesystem.
    getRecentWorkspaces().then((data) => setRecentFolders(data.folders)).catch(() => {});
    setWorkspaceMenuPos({ x: e.clientX, y: e.clientY });
  };

  const switchWorkspaceTo = async (path: string) => {
    try {
      console.log('[WorkspaceSwitch] ui-requested', {
        source: 'titlebar',
        workspacePath: path,
      });
      const result = await workspace.set({ workspacePath: path });
      console.log('[WorkspaceSwitch] ui-result', {
        source: 'titlebar',
        workspacePath: path,
        success: result.success,
      });
      if (result.success) {
        trackWorkspaceChanged();
      }
    } catch (err: any) {
      console.error('[CustomTitleBar] Failed to change workspace:', err);
    }
  };

  const handleChangeFolder = async () => {
    const result = await openFolderDialog();
    if (!result.canceled && result.filePaths.length > 0) {
      await switchWorkspaceTo(result.filePaths[0]);
    }
  };

  // Agent context menu
  const handleAgentContextMenu = async (e: React.MouseEvent) => {
    e.preventDefault();

    const items: ContextMenuItem[] = [
      { label: 'Cut', action: 'cut', accelerator: 'CmdOrCtrl+X' },
      { label: 'Copy', action: 'copy', accelerator: 'CmdOrCtrl+C' },
      { label: 'Paste', action: 'paste', accelerator: 'CmdOrCtrl+V' },
    ];

    const action = await showContextMenu(items, 'titlebar_edit');

    if (action === 'cut') {
      document.execCommand('cut');
    } else if (action === 'copy') {
      document.execCommand('copy');
    } else if (action === 'paste') {
      document.execCommand('paste');
    }
  };

  const executeEditCommand = (action: 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'select-all') => {
    const command = action === 'select-all' ? 'selectAll' : action;
    document.execCommand(command);
  };

  const setWindowsTitleMenuZoom = async (zoomFactor: number) => {
    const nextZoomFactor = clampZoomFactor(Number(zoomFactor.toFixed(2)));
    await zoomFactorIpc.set(nextZoomFactor);
  };

  const changeWindowsTitleMenuZoom = async (delta: number) => {
    const { zoomFactor } = await zoomFactorIpc.get();
    await setWindowsTitleMenuZoom(zoomFactor + delta);
  };

  const handleWindowsTitleMenu = async (menu: WindowsTitleMenu) => {
    if (!isWindows) return;

    const action = await showContextMenu(getWindowsTitleMenuItems(menu), `titlebar_${menu}`);
    if (!action) return;

    const selectedAction = action as WindowsTitleMenuAction;
    switch (selectedAction) {
      case 'new-session':
        openNewTab();
        break;
      case 'new-panel-tab':
        setRightSidebarOpen(true);
        dispatchRightPanelTab('new-tab');
        break;
      case 'open-folder':
        await handleChangeFolder();
        break;
      case 'open-settings':
        openSettings();
        break;
      case 'toggle-sidebar':
        handleLeftTabClick('explorer');
        break;
      case 'toggle-panel':
        handleRightSidebarClick();
        break;
      case 'toggle-files':
        setRightSidebarOpen(true);
        dispatchRightPanelTab('files');
        break;
      case 'actual-size':
        await setWindowsTitleMenuZoom(DEFAULT_ZOOM_FACTOR);
        break;
      case 'zoom-in':
        await changeWindowsTitleMenuZoom(WINDOWS_TITLE_MENU_ZOOM_STEP);
        break;
      case 'zoom-out':
        await changeWindowsTitleMenuZoom(-WINDOWS_TITLE_MENU_ZOOM_STEP);
        break;
      case 'undo':
      case 'redo':
      case 'cut':
      case 'copy':
      case 'paste':
      case 'select-all':
        executeEditCommand(selectedAction);
        break;
      case 'leave-feedback':
        openFeedbackPopover();
        break;
      case 'whats-new':
        openWhatsNewModal();
        break;
      case 'learn-more':
        await openExternal('https://www.openinterpreter.com');
        break;
      default:
        break;
    }
  };

  const revealWorkspaceLabel = getRevealInFileManagerLabel(runtimePlatform);
  const sidebarShortcutLabel = formatShortcut(WORKSTATION_SHORTCUTS.toggleSidebar.tokens, runtimePlatform);
  const openFolderShortcutLabel = formatPrimaryShortcut('O', runtimePlatform);
  const panelShortcutLabel = formatShortcut(WORKSTATION_SHORTCUTS.togglePanel.tokens, runtimePlatform);
  const workspaceMenuItems = buildWorkspacePickerMenuItems({
    workspacePath,
    recentFolders,
    revealWorkspaceLabel,
    openFolderShortcut: openFolderShortcutLabel,
    onRevealWorkspace: (path) => {
      void showItemInFolder(path);
    },
    onOpenFolder: () => {
      void handleChangeFolder();
    },
    onSelectWorkspace: (path) => {
      void switchWorkspaceTo(path);
    },
    includeNativeFileManagerActions: canUseNativeFileManager,
  });

  const handleSignOut = async () => {
    const response = await workstationFetch('/api/workstation-connection/session', {
      method: 'DELETE',
    });
    if (!response.ok) {
      console.error(`[Workstation] Sign out failed (${response.status})`);
      return;
    }
    window.location.reload();
  };

  const paddingStyle: React.CSSProperties = isMac
    ? { paddingLeft: 'var(--titlebar-left-inset)', paddingRight: 'var(--unit-padding)' }
    : isWindows
      ? marketingDemoMode
        ? { paddingLeft: 'var(--unit-padding)', paddingRight: 'var(--unit-padding)' }
        : { paddingLeft: 'var(--unit-padding)', paddingRight: 'calc(var(--unit-padding) + 138px)' }
      : { paddingLeft: 'var(--unit-padding)', paddingRight: 'var(--unit-padding)' };
  const shellButtonClassName = cn(
    'oa-hover-chip titlebar-button min-w-[34px] border border-transparent bg-transparent text-muted-foreground shadow-none transition-colors duration-150',
    'hover:text-foreground',
    'data-[active=true]:text-foreground',
  );
  const overlaidButtonClassName = isFullBleedInterface
    ? cn(
        shellButtonClassName,
        'border-foreground/[0.1] bg-[color-mix(in_srgb,var(--background)_72%,transparent)] text-foreground/80 backdrop-blur-md hover:bg-[color-mix(in_srgb,var(--background)_88%,transparent)] hover:text-foreground',
      )
    : shellButtonClassName;

  return (
    <div
      className="absolute top-0 left-0 right-0 z-50 flex items-center justify-between pointer-events-none"
      style={{ height: 'var(--unit-height)', ...paddingStyle }}
      data-testid={CUSTOM_TITLEBAR_ID}
      onDoubleClick={handleDoubleClick}
    >
      {/* Left sidebar button — when sidebar closed, tabs are flush against this button,
           so crossfade the icon into ⌘K instead of showing a side label */}
      <div
        ref={leftControlsRef}
        className="pointer-events-auto flex items-center"
        style={{ gap: 'var(--unit-padding-small)', WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        {!leftSidebarOpen ? (
          <TooltipButton
            variant="ghost"
            size="icon-element"
            onClick={() => handleLeftTabClick('explorer')}
            onContextMenu={handleWorkspaceContextMenu}
            className={cn('pointer-events-auto relative', shellButtonClassName)}
            data-testid={EXPLORER_BUTTON_ID}
            tooltip={t('help.sidebar.explorer.openTitle')}
            helpDescription={t('help.sidebar.explorer.description')}
            shortcut={sidebarShortcutLabel}
            tooltipSide="right"
          >
            <span className="transition-opacity duration-150 ease-out" style={{ opacity: isCommandHeld ? 0 : 1 }}>
              <PanelLeft />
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
        ) : null}
        {isWindows && (
          <div className="flex items-center text-ui-sm" style={{ gap: 'var(--unit-padding-medium)', WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
            {WINDOWS_TITLE_MENUS.map(menu => (
              <button
                key={menu.id}
                type="button"
                className="titlebar-button rounded-sm px-1 text-foreground hover:bg-hover"
                onClick={() => void handleWindowsTitleMenu(menu.id)}
              >
                {menu.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div
        className="flex-1 h-full"
        style={{ WebkitAppRegion: getDragRegionStyle(runtimePlatform) } as React.CSSProperties}
        onDoubleClick={handleDoubleClick}
      />

      {/* Right sidebar controls (subtle + new tab left of right sidebar toggle) */}
      {!readOnlyWorkstation || canSignOut ? <div ref={rightControlsRef} className="flex items-center pointer-events-auto" style={{ gap: 'var(--unit-padding-small)', WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        {showTitlebarNewTab ? (
          <TooltipButton
            variant="ghost"
            size="icon-element"
            onClick={handleTitlebarNewTabClick}
            data-testid="titlebar-new-tab-btn"
            aria-label="New tab"
            tooltip={WORKSTATION_SHORTCUTS.newPanelTab.label}
            helpDescription="Open a new right-panel tab"
            shortcut={newPanelTabShortcutLabel}
            tooltipSide="bottom"
            className={cn('relative', overlaidButtonClassName)}
          >
            <Plus className="size-4" />
          </TooltipButton>
        ) : null}
        {!readOnlyWorkstation ? <div className="relative">
          <TooltipButton
            variant="ghost"
            size="icon-element"
            onClick={handleRightSidebarClick}
            onContextMenu={handleAgentContextMenu}
            data-testid={CHAT_BUTTON_ID}
            tooltip={
              isFullscreenArtifact
                ? 'Exit fullscreen'
                : rightSidebarOpen
                  ? t('help.sidebar.panel.closeTitle')
                  : t('help.sidebar.panel.openTitle')
            }
            helpDescription={t('help.sidebar.panel.description')}
            shortcut={panelShortcutLabel}
            tooltipSide="bottom"
            className={cn('relative', overlaidButtonClassName)}
            data-active={(rightSidebarOpen && !isFullscreenArtifact) || undefined}
          >
            <span className="transition-opacity duration-150 ease-out" style={{ opacity: isCommandHeld ? 0 : 1 }}>
              <PanelRight />
            </span>
            <KeyboardShortcutHint
              shortcut={WORKSTATION_SHORTCUTS.togglePanel.hintKey ?? 'L'}
              isCommandHeld={isCommandHeld}
              activatedKey={activatedKey}
              className="absolute inset-0 justify-center text-[10px]"
              activeClassName="text-foreground/60"
              inactiveClassName="text-muted-foreground/50"
              heldClassName="text-muted-foreground/50"
            />
          </TooltipButton>
          {showClosedSidebarAttentionBadge && (
            <span data-testid={APPROVAL_BADGE_ID} className="absolute right-1 top-1 pointer-events-none">
              <AgentAttentionIndicator tone="attention" className="size-2.5" />
            </span>
          )}
        </div> : null}
        {canSignOut ? (
          <TooltipButton
            variant="ghost"
            size="icon-element"
            onClick={() => void handleSignOut()}
            tooltip="Sign out of this Workstation"
            tooltipSide="bottom"
            className={shellButtonClassName}
          >
            <LogOut aria-hidden="true" />
          </TooltipButton>
        ) : null}
      </div> : null}

      {!readOnlyWorkstation && workspaceMenuPos && (
        <ContextMenu
          x={workspaceMenuPos.x}
          y={workspaceMenuPos.y}
          items={workspaceMenuItems}
          onClose={() => setWorkspaceMenuPos(null)}
        />
      )}
    </div>
  );
}
