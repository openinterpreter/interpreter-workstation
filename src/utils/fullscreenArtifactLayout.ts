import type { Tab } from '../../shared/types/layout';

export const FULLSCREEN_TAB_BAR_HEIGHT_PX = 38;

/**
 * Fullscreen mode renders a single Interface tab completely full-bleed (without
 * top tab-bar chrome) whenever it is the sole tab in the right panel.
 */
export function isFullBleedFullscreenInterface(
  fullscreenTab: Tab | undefined,
  sidebarTabIds: readonly string[],
): boolean {
  return (
    fullscreenTab?.type === 'interface'
    && sidebarTabIds.length === 1
    && sidebarTabIds[0] === fullscreenTab.id
  );
}
