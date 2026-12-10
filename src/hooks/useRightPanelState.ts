import { useEffect } from 'react';
import { getWorkspace, getWorkspaceFiles } from '../api';
import { pathJoin, workspace as workspaceIpc } from '../ipc';

export type QuickWorkspaceFile = { name: string; fullPath: string };
type FileTreeNode = { name: string; path: string; type: 'file' | 'directory' };

export const RIGHT_PANEL_SET_TAB_EVENT = 'right-panel:set-tab';

export function useRightPanelState({
  activeMode,
  setActiveMode,
  sidebarTabCount,
  previousCountRef,
  showViewerSlot,
  activeSidebarTabId,
  viewerSlotRef,
  updatePaneRect,
  setWorkspacePath,
  setQuickFiles,
}: {
  activeMode: 'viewer' | 'new-tab' | 'files';
  setActiveMode: (mode: 'viewer' | 'new-tab' | 'files') => void;
  sidebarTabCount: number;
  previousCountRef: React.MutableRefObject<number>;
  showViewerSlot: boolean;
  activeSidebarTabId: string | null;
  viewerSlotRef: React.RefObject<HTMLDivElement | null>;
  updatePaneRect: (paneId: string, rect: DOMRect | null) => void;
  setWorkspacePath: (path: string | null) => void;
  setQuickFiles: (files: QuickWorkspaceFile[]) => void;
}) {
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
  }, [setQuickFiles, setWorkspacePath]);

  useEffect(() => {
    const handler = (event: Event) => {
      const next = (event as CustomEvent<{ tab?: 'viewer' | 'new-tab' | 'files' | 'pinned' }>).detail?.tab;
      if (next === 'files' || next === 'new-tab') {
        setActiveMode(next);
      } else if (next === 'viewer' || next === 'pinned') {
        setActiveMode('viewer');
      }
    };
    window.addEventListener(RIGHT_PANEL_SET_TAB_EVENT, handler);
    return () => window.removeEventListener(RIGHT_PANEL_SET_TAB_EVENT, handler);
  }, [setActiveMode]);

  useEffect(() => {
    if (sidebarTabCount > previousCountRef.current) {
      setActiveMode('viewer');
    } else if (sidebarTabCount === 0 && previousCountRef.current > 0 && activeMode === 'viewer') {
      setActiveMode('new-tab');
    }
    previousCountRef.current = sidebarTabCount;
  }, [activeMode, previousCountRef, setActiveMode, sidebarTabCount]);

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
  }, [showViewerSlot, activeSidebarTabId, viewerSlotRef, updatePaneRect]);
}
