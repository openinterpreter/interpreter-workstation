import { useEffect } from 'react';

export function useFullscreenArtifactEffects({
  fullscreenTabId,
  setDrawerOpen,
  setFullscreenArtifactTabId,
}: {
  fullscreenTabId: string | null | undefined;
  setDrawerOpen: (open: boolean) => void;
  setFullscreenArtifactTabId: (tabId: string | null) => void;
}) {
  useEffect(() => {
    if (!fullscreenTabId) {
      setDrawerOpen(false);
    }
  }, [fullscreenTabId, setDrawerOpen]);

  useEffect(() => {
    if (!fullscreenTabId) return;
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
  }, [fullscreenTabId, setFullscreenArtifactTabId]);
}
