import { useCallback, useMemo, useRef, useState } from 'react';
import { ArrowLeft, FileText, FolderOpen, Globe, LayoutGrid, Mail, MessageSquare, Minimize2, Monitor, X } from 'lucide-react';
import { useFullscreenArtifactEffects } from '../hooks/useFullscreenArtifactEffects';
import { isAgentTab, type Tab } from '../../shared/types/layout';
import { useLayout, useLayoutActions } from '../hooks/useLayout';
import { useAgentActivityMap } from '../hooks/useAgentActivityMap';
import { findPaneById, getAllPanes } from '../utils/treeOperations';
import { FULLSCREEN_TAB_BAR_HEIGHT_PX, isFullBleedFullscreenInterface } from '../utils/fullscreenArtifactLayout';
import { FloatingChatPill } from './FloatingChatPill';
import { TooltipWrapper } from './ui/tooltip-wrapper';
import { WORKSTATION_SHORTCUTS } from '../../shared/shortcuts';
import { formatShortcut } from '../utils/platformShortcuts';
import { getRuntimeSystemInfo } from '@/ipc';

function renderFullscreenTabIcon(tab: Tab) {
  if (tab.thumbnail) {
    return <img src={tab.thumbnail} alt="" className="size-3.5 shrink-0 rounded-[2px] object-cover" />;
  }
  switch (tab.type) {
    case 'folder':
      return <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />;
    case 'browser':
      return <Globe className="size-3.5 shrink-0 text-muted-foreground" />;
    case 'interface':
      return <LayoutGrid className="size-3.5 shrink-0 text-muted-foreground" />;
    case 'computer-use':
      return <Monitor className="size-3.5 shrink-0 text-muted-foreground" />;
    case 'email':
      return <Mail className="size-3.5 shrink-0 text-muted-foreground" />;
    case 'chat':
      return <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" />;
    default:
      return <FileText className="size-3.5 shrink-0 text-muted-foreground" />;
  }
}

export function FullscreenArtifactOverlay() {
  const { state } = useLayout();
  const {
    setFullscreenArtifactTabId,
    setSidebarActiveTab,
    closeTab,
    openSeededAgentTab,
  } = useLayoutActions();
  const activityMap = useAgentActivityMap();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [recentPrompts, setRecentPrompts] = useState<Array<{ id: string; text: string }>>([]);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  const fullscreenTab = state.fullscreenArtifactTabId ? state.tabs[state.fullscreenArtifactTabId] : undefined;
  const sidebarTabIds = state.sidebarPane?.tabIds ?? [];
  const isFullBleed = isFullBleedFullscreenInterface(fullscreenTab, sidebarTabIds);

  const activeAgentTab = useMemo(() => {
    const activePane = state.activePaneId ? findPaneById(state.tree, state.activePaneId) : null;
    if (activePane?.activeTabId) {
      const candidate = state.tabs[activePane.activeTabId];
      if (candidate && isAgentTab(candidate)) return candidate;
    }
    for (const pane of getAllPanes(state.tree)) {
      for (const tabId of pane.tabIds) {
        const candidate = state.tabs[tabId];
        if (candidate && isAgentTab(candidate)) return candidate;
      }
    }
    return undefined;
  }, [state.activePaneId, state.tabs, state.tree]);

  const activeActivity = activeAgentTab ? activityMap.get(activeAgentTab.id) : undefined;
  const isRunning = Boolean(activeActivity?.isRunning);
  const messageCount = activeActivity?.messageCount ?? 0;

  useFullscreenArtifactEffects({
    fullscreenTabId: fullscreenTab?.id,
    setDrawerOpen,
    setFullscreenArtifactTabId,
  });

  const handleSend = useCallback(
    (text: string) => {
      setRecentPrompts((prev) => [...prev.slice(-4), { id: `${Date.now()}`, text }]);
      if (activeAgentTab) {
        window.dispatchEvent(
          new CustomEvent('agent-runtime:send', {
            detail: {
              tabId: activeAgentTab.id,
              text,
              workspacePath: activeAgentTab.agent.runtime.workspacePath,
            },
          }),
        );
        return;
      }
      openSeededAgentTab(text);
    },
    [activeAgentTab, openSeededAgentTab],
  );

  const handleStop = useCallback(() => {
    if (!activeAgentTab) return;
    window.dispatchEvent(
      new CustomEvent('agent-runtime:stop', {
        detail: { tabId: activeAgentTab.id },
      }),
    );
  }, [activeAgentTab]);

  if (!fullscreenTab) {
    return null;
  }

  const runtimePlatform = getRuntimeSystemInfo().platform;
  const isWindows = runtimePlatform === 'win32';
  const leftInset = state.leftSidebar.isOpen ? state.leftSidebar.width : 0;
  const tabBarLeftPadding = !state.leftSidebar.isOpen
    ? (isWindows ? 56 : 'calc(var(--titlebar-left-inset, 80px) + 44px)')
    : 12;
  const tabBarRightPadding = isWindows
    ? 'var(--windows-titlebar-right-reserve, 224px)'
    : '92px';

  const drawerContent = (
    <div className="px-4 py-3">
      <div className="mb-2 flex items-center justify-between gap-2 [border-bottom:var(--border-width)_solid_color-mix(in_srgb,var(--foreground)_7%,transparent)] pb-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[12px] font-medium text-foreground">
            {activeAgentTab?.label || 'New chat'}
          </span>
          <span className="rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
            {isRunning ? 'Running' : 'Idle'}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setFullscreenArtifactTabId(null)}
          className="inline-flex shrink-0 items-center gap-1 rounded-[8px] px-2 py-1 text-ui-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
        >
          <ArrowLeft className="size-3" />
          <span>Split view</span>
        </button>
      </div>
      {recentPrompts.length > 0 ? (
        <div className="flex max-h-28 flex-col gap-1 overflow-y-auto text-[12px] text-muted-foreground">
          {recentPrompts.map((item) => (
            <div key={item.id} className="truncate rounded-lg bg-foreground/[0.04] px-2.5 py-1 text-foreground">
              {item.text}
            </div>
          ))}
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">
          Messages here continue directly in {activeAgentTab?.label || 'the center conversation'}.
        </p>
      )}
    </div>
  );

  return (
    <div
      ref={overlayRef}
      data-testid="fullscreen-artifact-overlay"
      data-full-bleed={isFullBleed ? 'true' : 'false'}
      className="pointer-events-none fixed bottom-0 right-0 top-0 z-40"
      style={{ left: leftInset }}
    >
      {/* Top tab strip (omitted when single interface tab is displayed full bleed) */}
      {!isFullBleed ? (
        <div
          data-testid="fullscreen-artifact-tab-bar"
          className="pointer-events-auto absolute left-0 right-0 top-0 flex items-center gap-1.5 bg-[var(--oa-surface-center,var(--background))]/95 backdrop-blur-md"
          style={{
            height: `${FULLSCREEN_TAB_BAR_HEIGHT_PX}px`,
            paddingLeft: tabBarLeftPadding,
            paddingRight: tabBarRightPadding,
            borderBottom: 'var(--border-width) solid color-mix(in srgb, var(--border) 72%, transparent)',
          }}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto no-scrollbar" role="tablist">
            {sidebarTabIds.map((tabId) => {
              const tab = state.tabs[tabId];
              if (!tab) return null;
              const active = tabId === fullscreenTab.id;
              return (
                <div
                  key={tabId}
                  role="tab"
                  aria-selected={active}
                  data-testid={`fullscreen-tab-${tabId}`}
                  onClick={() => {
                    setSidebarActiveTab(tabId);
                    setFullscreenArtifactTabId(tabId);
                  }}
                  className={`group flex h-7 max-w-[190px] shrink-0 cursor-default select-none items-center gap-1.5 rounded-[8px] pl-2 pr-1.5 text-ui-sm transition-colors ${
                    active
                      ? 'bg-foreground/[0.08] font-medium text-foreground'
                      : 'text-muted-foreground hover:bg-foreground/[0.045] hover:text-foreground'
                  }`}
                >
                  {renderFullscreenTabIcon(tab)}
                  <span className="min-w-0 flex-1 truncate">{tab.label}</span>
                  <button
                    type="button"
                    aria-label={`Close ${tab.label}`}
                    data-testid={`fullscreen-tab-close-${tabId}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (active) {
                        const remaining = sidebarTabIds.filter((id) => id !== tabId);
                        if (remaining.length > 0) {
                          setFullscreenArtifactTabId(remaining[0] ?? null);
                        } else {
                          setFullscreenArtifactTabId(null);
                        }
                      }
                      closeTab(tabId);
                    }}
                    className={`size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground/75 transition-colors hover:bg-foreground/[0.08] hover:text-foreground ${
                      active ? 'flex' : 'hidden group-hover:flex'
                    }`}
                  >
                    <X className="size-3" />
                  </button>
                </div>
              );
            })}
          </div>

          <TooltipWrapper
            tooltip="Exit fullscreen"
            shortcut={formatShortcut(WORKSTATION_SHORTCUTS.exitFullscreen.tokens, runtimePlatform)}
            tooltipSide="bottom"
          >
            <button
              type="button"
              onClick={() => setFullscreenArtifactTabId(null)}
              data-testid="fullscreen-artifact-exit-btn"
              aria-label="Exit fullscreen"
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[8px] px-2 text-ui-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
            >
              <Minimize2 className="size-3" />
              <span>Split view</span>
            </button>
          </TooltipWrapper>
        </div>
      ) : null}

      {/* Bottom centered draggable floating chat pill */}
      <div className="pointer-events-none absolute bottom-[18px] left-0 right-0 flex justify-center">
        <FloatingChatPill
          testId="fullscreen-artifact-chat-pill"
          showSettingsButton={false}
          draggable
          dragConstraintsRef={overlayRef}
          resetDragKey={fullscreenTab.id}
          placeholder={`Message ${activeAgentTab?.label || 'Interpreter'}...`}
          isRunning={isRunning}
          messageCount={messageCount}
          statusLabel={activeAgentTab?.label || 'Chat'}
          drawerOpen={drawerOpen}
          onToggleDrawer={() => setDrawerOpen((prev) => !prev)}
          drawerContent={drawerContent}
          onSend={handleSend}
          onStop={handleStop}
        />
      </div>
    </div>
  );
}
