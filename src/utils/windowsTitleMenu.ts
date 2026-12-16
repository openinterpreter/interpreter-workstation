import type { ContextMenuItem } from '@/ipc';
import { WORKSTATION_SHORTCUTS } from '../../shared/shortcuts';

export type WindowsTitleMenu = 'file' | 'edit' | 'view' | 'help';

export type WindowsTitleMenuAction =
  | 'new-session'
  | 'new-panel-tab'
  | 'open-folder'
  | 'open-settings'
  | 'undo'
  | 'redo'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'select-all'
  | 'toggle-sidebar'
  | 'toggle-panel'
  | 'toggle-files'
  | 'actual-size'
  | 'zoom-in'
  | 'zoom-out'
  | 'leave-feedback'
  | 'whats-new'
  | 'learn-more';

export const WINDOWS_TITLE_MENUS: ReadonlyArray<{ id: WindowsTitleMenu; label: string }> = [
  { id: 'file', label: 'File' },
  { id: 'edit', label: 'Edit' },
  { id: 'view', label: 'View' },
  { id: 'help', label: 'Help' },
] as const;

const MENU_ITEMS: Record<WindowsTitleMenu, ContextMenuItem[]> = {
  file: [
    { label: WORKSTATION_SHORTCUTS.newSession.label, action: 'new-session', accelerator: 'Ctrl+N' },
    { label: WORKSTATION_SHORTCUTS.newPanelTab.label, action: 'new-panel-tab', accelerator: 'Ctrl+T' },
    { label: WORKSTATION_SHORTCUTS.openFolder.label, action: 'open-folder', accelerator: 'Ctrl+O' },
    { separator: true, label: '', action: '' },
    { label: WORKSTATION_SHORTCUTS.openSettings.label, action: 'open-settings', accelerator: 'Ctrl+,' },
  ],
  edit: [
    { label: 'Undo', action: 'undo', accelerator: 'Ctrl+Z' },
    { label: 'Redo', action: 'redo', accelerator: 'Ctrl+Shift+Z' },
    { separator: true, label: '', action: '' },
    { label: 'Cut', action: 'cut', accelerator: 'Ctrl+X' },
    { label: 'Copy', action: 'copy', accelerator: 'Ctrl+C' },
    { label: 'Paste', action: 'paste', accelerator: 'Ctrl+V' },
    { separator: true, label: '', action: '' },
    { label: 'Select All', action: 'select-all', accelerator: 'Ctrl+A' },
  ],
  view: [
    { label: WORKSTATION_SHORTCUTS.toggleSidebar.label, action: 'toggle-sidebar', accelerator: 'Ctrl+\\' },
    { label: WORKSTATION_SHORTCUTS.togglePanel.label, action: 'toggle-panel', accelerator: 'Ctrl+L' },
    { label: WORKSTATION_SHORTCUTS.toggleFiles.label, action: 'toggle-files', accelerator: 'Ctrl+E' },
    { separator: true, label: '', action: '' },
    { label: WORKSTATION_SHORTCUTS.zoomReset.label, action: 'actual-size', accelerator: 'Ctrl+0' },
    { label: WORKSTATION_SHORTCUTS.zoomIn.label, action: 'zoom-in', accelerator: 'Ctrl+=' },
    { label: WORKSTATION_SHORTCUTS.zoomOut.label, action: 'zoom-out', accelerator: 'Ctrl+-' },
  ],
  help: [
    { label: 'Leave Feedback…', action: 'leave-feedback' },
    { label: "What's New…", action: 'whats-new' },
    { separator: true, label: '', action: '' },
    { label: 'Learn More', action: 'learn-more' },
  ],
};

export function getWindowsTitleMenuItems(menu: WindowsTitleMenu): ContextMenuItem[] {
  return MENU_ITEMS[menu];
}
