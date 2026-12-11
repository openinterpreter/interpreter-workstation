import type { Tab } from '../../shared/types/layout';
import { pathBasename } from '@/ipc';
import {
  hasNativeFileDrag,
  isResolvedFileDrag,
  resolveFileDragData,
} from './fileDragData';
import { resolvePaneTabDragData } from './paneTabDrag';

export interface ComposerTabMentionData {
  id: string;
  label: string;
  itemType: 'file' | 'browser-tab';
  url?: string;
  faviconUrl?: string;
}

export interface ComposerFileDropData {
  filePath: string;
  fileName: string;
  isDirectory: boolean;
}

export type ComposerMentionDropData =
  | ({ kind: 'file' } & ComposerFileDropData)
  | { kind: 'tab-mention'; mention: ComposerTabMentionData };

export function getComposerTabMentionData(tab: Tab | null | undefined): ComposerTabMentionData | null {
  if (!tab) return null;

  if (tab.type === 'file' && tab.path) {
    return {
      id: tab.path,
      label: tab.label || pathBasename(tab.path) || tab.path,
      itemType: 'file',
    };
  }

  if (tab.type === 'browser' && tab.url) {
    return {
      id: tab.browserId || tab.id,
      label: tab.label || tab.url,
      itemType: 'browser-tab',
      url: tab.url,
      faviconUrl: tab.faviconUrl,
    };
  }

  if (tab.type === 'computer-use' && tab.computerUse?.latestScreenshotPath) {
    return {
      id: tab.computerUse.latestScreenshotPath,
      label: tab.label || tab.computerUse.appName || pathBasename(tab.computerUse.latestScreenshotPath) || 'Screenshot',
      itemType: 'file',
    };
  }

  return null;
}

export function getComposerFileDropData(tab: Tab | null | undefined): ComposerFileDropData | null {
  if (!tab || tab.type !== 'file' || !tab.path) {
    return null;
  }

  return {
    filePath: tab.path,
    fileName: tab.label || pathBasename(tab.path) || tab.path,
    isDirectory: false,
  };
}

function getMentionDataForPaneTabDrag(
  dataTransfer: Pick<DataTransfer, 'getData' | 'types'>,
  tabs: Record<string, Tab>,
): ComposerTabMentionData | null {
  const paneTabDrag = resolvePaneTabDragData(dataTransfer);
  if (!paneTabDrag) return null;
  return getComposerTabMentionData(tabs[paneTabDrag.tabId] ?? paneTabDrag.tab);
}

export function isComposerFileDrag(
  dataTransfer: Pick<DataTransfer, 'getData' | 'types'>,
  tabs: Record<string, Tab>,
): boolean {
  if (isResolvedFileDrag(dataTransfer)) {
    return true;
  }

  const paneTabDrag = resolvePaneTabDragData(dataTransfer);
  if (paneTabDrag && getComposerFileDropData(tabs[paneTabDrag.tabId] ?? paneTabDrag.tab)) {
    return true;
  }

  return hasNativeFileDrag(dataTransfer);
}

export function isComposerMentionDrag(
  dataTransfer: Pick<DataTransfer, 'getData' | 'types'>,
  tabs: Record<string, Tab>,
): boolean {
  return isComposerFileDrag(dataTransfer, tabs) || getMentionDataForPaneTabDrag(dataTransfer, tabs) !== null;
}

export function resolveComposerFileDropData(
  dataTransfer: Pick<DataTransfer, 'getData' | 'files' | 'types'>,
  tabs: Record<string, Tab>,
): ComposerFileDropData | null {
  const resolvedFileDrag = resolveFileDragData(dataTransfer);
  if (resolvedFileDrag) {
    return resolvedFileDrag;
  }

  const paneTabDrag = resolvePaneTabDragData(dataTransfer);
  if (paneTabDrag) {
    const fileDropData = getComposerFileDropData(tabs[paneTabDrag.tabId] ?? paneTabDrag.tab);
    if (fileDropData) {
      return fileDropData;
    }
  }

  return null;
}

export function resolveComposerMentionDropData(
  dataTransfer: Pick<DataTransfer, 'getData' | 'files' | 'types'>,
  tabs: Record<string, Tab>,
): ComposerMentionDropData | null {
  const resolvedFileDrag = resolveFileDragData(dataTransfer);
  if (resolvedFileDrag) {
    return { kind: 'file', ...resolvedFileDrag };
  }

  const tabMention = getMentionDataForPaneTabDrag(dataTransfer, tabs);
  if (tabMention) {
    if (tabMention.itemType === 'file') {
      return {
        kind: 'file',
        filePath: tabMention.id,
        fileName: tabMention.label,
        isDirectory: false,
      };
    }
    return { kind: 'tab-mention', mention: tabMention };
  }

  const fileDropData = resolveComposerFileDropData(dataTransfer, tabs);
  return fileDropData ? { kind: 'file', ...fileDropData } : null;
}

export function getComposerMentionDragLabel(
  dataTransfer: Pick<DataTransfer, 'getData' | 'files' | 'types'>,
  tabs: Record<string, Tab>,
): string | null {
  const resolvedFileDrag = resolveFileDragData(dataTransfer);
  if (resolvedFileDrag) {
    return resolvedFileDrag.fileName || pathBasename(resolvedFileDrag.filePath) || null;
  }
  return getMentionDataForPaneTabDrag(dataTransfer, tabs)?.label ?? null;
}
