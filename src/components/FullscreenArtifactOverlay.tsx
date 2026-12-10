import { useCallback, useEffect, useMemo, useState } from 'react';
import { Minimize2, ArrowLeft } from 'lucide-react';
import { isAgentTab } from '../../shared/types/layout';
import { useLayout, useLayoutActions } from '../hooks/useLayout';
import { useAgentActivityMap } from '../hooks/useAgentActivityMap';
import { findPaneById, getAllPanes } from '../utils/treeOperations';
import { FloatingChatPill } from './FloatingChatPill';

export function FullscreenArtifactOverlay() {
  const { state } = useLayout();
  const { setFullscreenArtifactTabId, openSeededAgentTab } = useLayoutActions();
  const activityMap = useAgentActivityMap();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [recentPrompts, setRecentPrompts] = useState<Array<{ id: string; text: string }>>([]);

  const fullscreenTab = state.fullscreenArtifactTabId ? state.tabs[state.fullscreenArtifactTabId] : undefined;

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

  useEffect(() => {
    if (!fullscreenTab) {
      setDrawerOpen(false);
    }
  }, [fullscreenTab?.id]);

  useEffect(() => {
    if (!fullscreenTab) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || target?.isContentEditable) {
        return;
      }
      setFullscreenArtifactTabId(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [fullscreenTab, setFullscreenArtifactTabId]);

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

  const leftInset = state.leftSidebar.isOpen ? state.leftSidebar.width : 0;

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
      data-testid="fullscreen-artifact-overlay"
      className="pointer-events-none fixed bottom-0 right-0 top-0 z-40"
      style={{ left: leftInset }}
    >
      {/* Top-right floating exit pill (offset left of titlebar toggle icon) */}
      <div
        className="pointer-events-auto absolute right-14 top-2.5 flex items-center gap-2 rounded-full px-3 py-1 text-foreground"
        style={{
          background: 'var(--oa-pill-surface, color-mix(in srgb, var(--background) 84%, transparent))',
          backdropFilter: 'var(--oa-pill-backdrop, blur(28px) saturate(1.18))',
          WebkitBackdropFilter: 'var(--oa-pill-backdrop, blur(28px) saturate(1.18))',
          boxShadow: 'var(--oa-pill-shadow, 0 0 0 1px color-mix(in srgb, var(--foreground) 10%, transparent), 0 10px 28px rgba(0,0,0,0.16))',
        }}
      >
        <span className="max-w-[200px] truncate pl-1 text-[12px] font-medium text-foreground">
          {fullscreenTab.label}
        </span>
        <button
          type="button"
          onClick={() => setFullscreenArtifactTabId(null)}
          data-testid="fullscreen-artifact-exit-btn"
          title="Exit fullscreen"
          aria-label="Exit fullscreen"
          className="inline-flex items-center gap-1 rounded-full bg-foreground/[0.07] px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-foreground/[0.12]"
        >
          <Minimize2 className="size-3" />
          <span>Exit fullscreen</span>
        </button>
      </div>

      {/* Bottom centered floating chat pill (no settings cog in Advanced Mode) */}
      <div className="pointer-events-none absolute bottom-[18px] left-0 right-0 flex justify-center">
        <FloatingChatPill
          testId="fullscreen-artifact-chat-pill"
          showSettingsButton={false}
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
