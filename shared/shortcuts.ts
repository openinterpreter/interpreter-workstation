export type WorkstationShortcutCategory = 'sessions' | 'panels' | 'tabs' | 'view';

export type ShortcutKeyToken = 'primary' | 'shift' | 'alt' | 'control' | string;

export type WorkstationShortcutPlatform = 'darwin' | 'win32' | 'linux' | string;

export type WorkstationShortcutId =
  | 'newSession'
  | 'newPanelTab'
  | 'newWindow'
  | 'openFolder'
  | 'closeFolder'
  | 'quickOpen'
  | 'openSettings'
  | 'toggleSidebar'
  | 'togglePanel'
  | 'toggleFiles'
  | 'closeTab'
  | 'nextTab'
  | 'previousTab'
  | 'selectTab'
  | 'zoomReset'
  | 'zoomIn'
  | 'zoomOut'
  | 'switchModel'
  | 'exitFullscreen';

export interface WorkstationShortcutDefinition {
  id: WorkstationShortcutId;
  category: WorkstationShortcutCategory;
  label: string;
  description: string;
  /** Electron menu accelerator when `menuBound !== false`. */
  accelerator: string;
  /** Structured tokens for UI display (`['primary', 'N']`, etc.). */
  tokens: readonly ShortcutKeyToken[];
  /** Single key label for command-held badge hints (e.g. `'N'`, `'\\'`, `'L'`). */
  hintKey?: string;
  /** Whether this shortcut is bound via Electron application menu accelerator (default: true). */
  menuBound?: boolean;
}

export const WORKSTATION_SHORTCUT_CATEGORIES: ReadonlyArray<{
  id: WorkstationShortcutCategory;
  label: string;
}> = [
  { id: 'sessions', label: 'Sessions & Workspace' },
  { id: 'panels', label: 'Sidebars & Panels' },
  { id: 'tabs', label: 'Panel Tabs' },
  { id: 'view', label: 'View & Controls' },
] as const;

export const WORKSTATION_SHORTCUTS: Readonly<
  Record<WorkstationShortcutId, WorkstationShortcutDefinition>
> = {
  newSession: {
    id: 'newSession',
    category: 'sessions',
    label: 'New Session',
    description: 'Start a new chat session in the active workspace.',
    accelerator: 'CmdOrCtrl+N',
    tokens: ['primary', 'N'],
    hintKey: 'N',
  },
  newPanelTab: {
    id: 'newPanelTab',
    category: 'tabs',
    label: 'New Panel Tab',
    description: 'Open a new tab in the workspace panel.',
    accelerator: 'CmdOrCtrl+T',
    tokens: ['primary', 'T'],
    hintKey: 'T',
  },
  newWindow: {
    id: 'newWindow',
    category: 'sessions',
    label: 'New Window',
    description: 'Open a separate Workstation window.',
    accelerator: 'CmdOrCtrl+Shift+N',
    tokens: ['primary', 'shift', 'N'],
  },
  openFolder: {
    id: 'openFolder',
    category: 'sessions',
    label: 'Open Folder...',
    description: 'Choose or switch the active workspace folder.',
    accelerator: 'CmdOrCtrl+O',
    tokens: ['primary', 'O'],
  },
  closeFolder: {
    id: 'closeFolder',
    category: 'sessions',
    label: 'Close Folder',
    description: 'Close the current workspace folder.',
    accelerator: 'CmdOrCtrl+Shift+W',
    tokens: ['primary', 'shift', 'W'],
  },
  quickOpen: {
    id: 'quickOpen',
    category: 'panels',
    label: 'Search Files',
    description: 'Open workspace files and focus file search.',
    accelerator: 'CmdOrCtrl+K',
    tokens: ['primary', 'K'],
    hintKey: 'K',
  },
  openSettings: {
    id: 'openSettings',
    category: 'sessions',
    label: 'Settings',
    description: 'Open application and workspace settings.',
    accelerator: 'CmdOrCtrl+,',
    tokens: ['primary', ','],
  },
  toggleSidebar: {
    id: 'toggleSidebar',
    category: 'panels',
    label: 'Toggle Sidebar',
    description: 'Show or hide the left sidebar with sessions and navigation.',
    accelerator: 'CmdOrCtrl+\\',
    tokens: ['primary', '\\'],
    hintKey: '\\',
  },
  togglePanel: {
    id: 'togglePanel',
    category: 'panels',
    label: 'Toggle Panel',
    description: 'Show or hide the right workspace panel.',
    accelerator: 'CmdOrCtrl+L',
    tokens: ['primary', 'L'],
    hintKey: 'L',
  },
  toggleFiles: {
    id: 'toggleFiles',
    category: 'panels',
    label: 'Toggle Files',
    description: 'Show or hide the workspace file tree in the right panel.',
    accelerator: 'CmdOrCtrl+E',
    tokens: ['primary', 'E'],
    hintKey: 'E',
  },
  closeTab: {
    id: 'closeTab',
    category: 'tabs',
    label: 'Close Tab',
    description: 'Close the active panel or view tab.',
    accelerator: 'CmdOrCtrl+W',
    tokens: ['primary', 'W'],
  },
  nextTab: {
    id: 'nextTab',
    category: 'tabs',
    label: 'Next Tab',
    description: 'Switch to the next open tab.',
    accelerator: 'CmdOrCtrl+Shift+]',
    tokens: ['primary', 'shift', ']'],
  },
  previousTab: {
    id: 'previousTab',
    category: 'tabs',
    label: 'Previous Tab',
    description: 'Switch to the previous open tab.',
    accelerator: 'CmdOrCtrl+Shift+[',
    tokens: ['primary', 'shift', '['],
  },
  selectTab: {
    id: 'selectTab',
    category: 'tabs',
    label: 'Switch to Tab 1–9',
    description: 'Jump directly to a panel tab by position.',
    accelerator: 'CmdOrCtrl+1',
    tokens: ['primary', '1–9'],
    menuBound: false,
  },
  zoomReset: {
    id: 'zoomReset',
    category: 'view',
    label: 'Actual Size',
    description: 'Reset window zoom back to 100%.',
    accelerator: 'CmdOrCtrl+0',
    tokens: ['primary', '0'],
  },
  zoomIn: {
    id: 'zoomIn',
    category: 'view',
    label: 'Zoom In',
    description: 'Increase interface zoom.',
    accelerator: 'CmdOrCtrl+=',
    tokens: ['primary', '='],
  },
  zoomOut: {
    id: 'zoomOut',
    category: 'view',
    label: 'Zoom Out',
    description: 'Decrease interface zoom.',
    accelerator: 'CmdOrCtrl+-',
    tokens: ['primary', '-'],
  },
  switchModel: {
    id: 'switchModel',
    category: 'view',
    label: 'Switch Model',
    description: 'Cycle or pick a model slot in the active composer.',
    accelerator: 'Alt+CmdOrCtrl+1',
    tokens: ['alt', 'primary', '1–9'],
    menuBound: false,
  },
  exitFullscreen: {
    id: 'exitFullscreen',
    category: 'view',
    label: 'Exit Fullscreen / Close View',
    description: 'Exit fullscreen artifact preview or return to chat.',
    accelerator: 'Escape',
    tokens: ['Esc'],
    menuBound: false,
  },
} as const;

export const WORKSTATION_SHORTCUT_LIST: readonly WorkstationShortcutDefinition[] = Object.values(
  WORKSTATION_SHORTCUTS,
);

export function getShortcutDefinition(id: WorkstationShortcutId): WorkstationShortcutDefinition {
  return WORKSTATION_SHORTCUTS[id];
}

function formatLiteralKeyToken(token: string): string {
  return token.length === 1 && /[a-z0-9]/i.test(token) ? token.toUpperCase() : token;
}

export function formatShortcutToken(
  token: ShortcutKeyToken,
  platform: WorkstationShortcutPlatform = 'darwin',
): string {
  const isMac = platform === 'darwin';
  switch (token) {
    case 'primary':
      return isMac ? '⌘' : 'Ctrl';
    case 'shift':
      return isMac ? '⇧' : 'Shift';
    case 'alt':
      return isMac ? '⌥' : 'Alt';
    case 'control':
      return isMac ? '⌃' : 'Ctrl';
    default:
      return formatLiteralKeyToken(token);
  }
}

export function formatShortcutTokens(
  tokens: readonly ShortcutKeyToken[],
  platform: WorkstationShortcutPlatform = 'darwin',
): string {
  const resolved = tokens.map((token) => formatShortcutToken(token, platform));
  return platform === 'darwin' ? resolved.join('') : resolved.join('+');
}
