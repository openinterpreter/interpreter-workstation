import { Menu, shell, dialog, BrowserWindow, app, type BaseWindow, type MenuItem } from 'electron';
import {
  emitTabClose,
  emitTabNew,
  emitTabNewPanel,
  emitTabNext,
  emitTabPrevious,
  emitTabGoTo,
  emitQuickOpen,
  emitToggleLeftSidebar,
  emitToggleExplorer,
  emitFocusAgent,
  emitOpenInbox,
  emitOpenSettings,
  emitOpenFeedback,
  emitSimpleProjectAction,
} from './ipc/events';
import { getBooleanUISetting, getRecentFolders, setBooleanUISetting, setZoomFactor } from '../server/configStore';
import { listRecentSimpleProjects } from '../server/simpleProjects';
import {
  clearWorkspaceForWindow,
  setWorkspaceWithConfirmation,
} from './ipc/workspaceConfirmation';
import { getWindowSessionWorkspace, getWindowSessionByWindowId } from '../server/utils/windowSessions';
import { t } from './i18n';
import { checkForUpdatesManually } from './autoUpdater';
import { clampZoomFactor } from './utils/zoom';
import { ACTIVE_BRAND } from '../shared/branding';
import { WORKSTATION_SHORTCUTS } from '../shared/shortcuts';

const MIN_ZOOM_LEVEL = -6;
const MAX_ZOOM_LEVEL = 9;
let createWindowHandler: (() => Promise<BrowserWindow | null>) | null = null;

export function setCreateWindowHandler(handler: (() => Promise<BrowserWindow | null>) | null): void {
  createWindowHandler = handler;
}

function toBrowserWindow(window: BaseWindow | undefined): BrowserWindow | null {
  return window instanceof BrowserWindow ? window : null;
}

// The macOS application menu survives the last window. Never target a panel
// or overlay, even when it happens to have focus.
async function openFeedbackWindow(preferred: BrowserWindow | null): Promise<void> {
  const unavailable = () => dialog.showErrorBox(t('common.reportBug'), t('feedback.unavailable'));
  try {
    const target = [preferred, BrowserWindow.getFocusedWindow(), ...BrowserWindow.getAllWindows()]
      .find(window => window && !window.isDestroyed() && getWindowSessionByWindowId(window.id))
      ?? await createWindowHandler?.();
    if (!target || target.isDestroyed()) return unavailable();
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
    const open = () => { if (!emitOpenFeedback(target)) unavailable(); };
    if (target.webContents.isLoadingMainFrame()) {
      target.webContents.once('did-stop-loading', open);
    } else {
      open();
    }
  } catch {
    unavailable();
  }
}

async function persistWindowZoom(window: BrowserWindow | null): Promise<void> {
  if (!window || window.isDestroyed()) return;
  await setZoomFactor(clampZoomFactor(window.webContents.getZoomFactor()));
}

async function changeWindowZoom(levelDelta: number): Promise<void> {
  const window = BrowserWindow.getFocusedWindow();
  if (!window || window.isDestroyed()) return;

  const current = window.webContents.getZoomLevel();
  const next = Math.max(MIN_ZOOM_LEVEL, Math.min(MAX_ZOOM_LEVEL, current + levelDelta));
  if (next === current) return;

  window.webContents.setZoomLevel(next);
  await persistWindowZoom(window);
}

async function resetWindowZoom(): Promise<void> {
  const window = BrowserWindow.getFocusedWindow();
  if (!window || window.isDestroyed()) return;
  window.webContents.setZoomFactor(1);
  await persistWindowZoom(window);
}

/**
 * Handle opening a folder (from File > Open or File > Open Recent)
 */
async function handleOpenFolder(folderPath?: string): Promise<void> {
  try {
    let selectedPath = folderPath;
    const targetWindow = BrowserWindow.getFocusedWindow();

    // If no path provided, show the folder picker dialog
    if (!selectedPath) {
      const properties: Electron.OpenDialogOptions['properties'] = ['openDirectory'];
      if (process.platform === 'darwin') {
        properties.push('createDirectory');
      }

      const result = await dialog.showOpenDialog({
        properties,
        title: t('menu.dialog.selectWorkspaceFolder'),
      });

      if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return;
      }

      selectedPath = result.filePaths[0];
    }

    // Use the shared function that handles confirmation + workspace change
    await setWorkspaceWithConfirmation(selectedPath, { windowId: targetWindow?.id ?? null });
  } catch (error) {
    console.error('[Menu] Error opening folder:', error);
    dialog.showErrorBox(t('common.error'), t('menu.dialog.errorOpeningFolder', { error: (error as Error).message }));
  }
}

/**
 * Handle closing the current folder
 */
async function handleCloseFolder(): Promise<void> {
  try {
    const targetWindow = BrowserWindow.getFocusedWindow();
    if (!targetWindow || targetWindow.isDestroyed()) {
      return;
    }

    const workspacePath = getWindowSessionWorkspace({ windowId: targetWindow.id });
    if (!workspacePath) {
      return;
    }

    await clearWorkspaceForWindow(targetWindow.id);

    console.log('[Menu] Folder closed');
  } catch (error) {
    console.error('[Menu] Error closing folder:', error);
  }
}

/**
 * Build and set the application menu
 */
export async function buildApplicationMenu(): Promise<void> {
  const isMac = process.platform === 'darwin';
  const isDev = !app.isPackaged;
  const advancedMode = await getBooleanUISetting('advancedMode');
  const showSimpleFeedback = await getBooleanUISetting('showSimpleFeedback');

  // Load recent folders from config
  const recentFolders = await getRecentFolders();

  // Build Recent submenu
  const recentSubmenu = recentFolders.length > 0
    ? recentFolders.map(folder => ({
        label: folder.name,
        sublabel: folder.path,
        click: () => handleOpenFolder(folder.path),
      }))
    : [{ label: t('menu.file.noRecentFolders'), enabled: false }];

  const recentInterfaces = advancedMode ? [] : await listRecentSimpleProjects();
  const simpleRecentSubmenu: Electron.MenuItemConstructorOptions[] = recentInterfaces.length
    ? recentInterfaces.map(project => ({
        label: project.metadata.name,
        sublabel: project.path,
        click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) =>
          emitSimpleProjectAction(toBrowserWindow(browserWindow), { action: 'recent', path: project.path }),
      }))
    : [{ label: 'No Recent Interfaces', enabled: false }];

  const simpleFileSubmenu: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'New Interface…',
      accelerator: 'CmdOrCtrl+N',
      click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) =>
        emitSimpleProjectAction(toBrowserWindow(browserWindow), { action: 'new' }),
    },
    {
      label: 'Open Interface…',
      accelerator: 'CmdOrCtrl+O',
      click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) =>
        emitSimpleProjectAction(toBrowserWindow(browserWindow), { action: 'open' }),
    },
    { label: 'Open Recent Interface', submenu: simpleRecentSubmenu },
    { type: 'separator' },
    ...(!isMac ? [
      {
        label: t('menu.file.settings'),
        accelerator: 'CmdOrCtrl+,',
        click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) =>
          emitOpenSettings(toBrowserWindow(browserWindow)),
      } satisfies Electron.MenuItemConstructorOptions,
      { type: 'separator' as const },
    ] : []),
    { role: isMac ? 'close' : 'quit' },
  ];

  const template: Electron.MenuItemConstructorOptions[] = [
    // App menu (macOS only)
    ...(isMac
      ? [
          {
            label: ACTIVE_BRAND.appName,
            submenu: [
              { role: 'about' as const },
              {
                label: t('menu.app.checkForUpdates'),
                click: () => {
                  void checkForUpdatesManually();
                },
              },
              { type: 'separator' as const },
              {
                label: t('menu.app.settings'),
                accelerator: 'CmdOrCtrl+,',
                click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitOpenSettings(toBrowserWindow(browserWindow)),
              },
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ],
          },
        ]
      : []),

    // File menu
    {
      label: t('menu.file.label'),
      submenu: advancedMode ? [
        {
          label: t('menu.file.newSession', { defaultValue: 'New Session' }),
          accelerator: WORKSTATION_SHORTCUTS.newSession.accelerator,
          click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitTabNew(toBrowserWindow(browserWindow)),
        },
        {
          label: t('menu.file.newPanelTab', { defaultValue: 'New Panel Tab' }),
          accelerator: WORKSTATION_SHORTCUTS.newPanelTab.accelerator,
          click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitTabNewPanel(toBrowserWindow(browserWindow)),
        },
        {
          label: t('menu.file.newWindow'),
          accelerator: WORKSTATION_SHORTCUTS.newWindow.accelerator,
          click: () => {
            if (!createWindowHandler) {
              console.warn('[Menu] New window requested before handler registration');
              return;
            }
            void createWindowHandler().catch((error) => {
              console.error('[Menu] Error creating new window:', error);
              dialog.showErrorBox(t('common.error'), (error as Error).message);
            });
          },
        },
        { type: 'separator' },
        {
          label: t('menu.file.openFolder'),
          accelerator: WORKSTATION_SHORTCUTS.openFolder.accelerator,
          click: () => handleOpenFolder(),
        },
        {
          label: t('menu.file.openRecent'),
          submenu: recentSubmenu,
        },
        {
          label: t('menu.file.closeFolder'),
          accelerator: WORKSTATION_SHORTCUTS.closeFolder.accelerator,
          click: () => handleCloseFolder(),
          enabled: true,
        },
        { type: 'separator' },
        {
          label: t('menu.file.quickOpen'),
          accelerator: WORKSTATION_SHORTCUTS.quickOpen.accelerator,
          click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitQuickOpen(toBrowserWindow(browserWindow)),
        },
        { type: 'separator' },
        {
          label: t('menu.file.closeTab'),
          accelerator: WORKSTATION_SHORTCUTS.closeTab.accelerator,
          click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitTabClose(toBrowserWindow(browserWindow)),
        },
        ...(isDev
          ? [
              { type: 'separator' as const },
              {
                label: t('menu.file.openExperimentalInbox'),
                click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitOpenInbox(toBrowserWindow(browserWindow)),
              },
            ]
          : []),
        ...(!isMac
          ? [
              { type: 'separator' as const },
              {
                label: t('menu.file.settings'),
                accelerator: 'CmdOrCtrl+,' as const,
                click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitOpenSettings(toBrowserWindow(browserWindow)),
              },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ]
          : []),
      ] satisfies Electron.MenuItemConstructorOptions[] : simpleFileSubmenu,
    },

    // Tab menu (Chrome-style tab navigation)
    ...(advancedMode ? [{
      label: t('menu.tab.label'),
      submenu: [
        {
          label: t('menu.tab.selectNext'),
          accelerator: 'CmdOrCtrl+Shift+]',
          click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitTabNext(toBrowserWindow(browserWindow)),
        },
        {
          label: t('menu.tab.selectPrevious'),
          accelerator: 'CmdOrCtrl+Shift+[',
          click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitTabPrevious(toBrowserWindow(browserWindow)),
        },
        { type: 'separator' },
        // Tab 1-8 shortcuts
        ...([1, 2, 3, 4, 5, 6, 7, 8].map(n => ({
          label: t('menu.tab.selectTab', { n }),
          accelerator: `CmdOrCtrl+${n}`,
          click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitTabGoTo(toBrowserWindow(browserWindow), n - 1),
        }))),
        {
          label: t('menu.tab.selectLast'),
          accelerator: 'CmdOrCtrl+9',
          click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitTabGoTo(toBrowserWindow(browserWindow), -1), // -1 means last tab
        },
      ] satisfies Electron.MenuItemConstructorOptions[],
    }] satisfies Electron.MenuItemConstructorOptions[] : []),

    // Edit menu
    {
      label: t('menu.edit.label'),
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        ...(isMac
          ? [
              { role: 'pasteAndMatchStyle' as const },
              { role: 'delete' as const },
              { role: 'selectAll' as const },
              ...(advancedMode
                ? [
                    { type: 'separator' as const },
                    {
                      label: t('menu.edit.speech'),
                      submenu: [{ role: 'startSpeaking' as const }, { role: 'stopSpeaking' as const }],
                    },
                  ]
                : []),
            ]
          : [{ role: 'delete' as const }, { type: 'separator' as const }, { role: 'selectAll' as const }]),
      ],
    },

    // View menu
    {
      label: t('menu.view.label'),
      submenu: [
        ...(advancedMode ? [
        {
          label: t('menu.view.toggleSidebar', { defaultValue: 'Toggle Sidebar' }),
          accelerator: WORKSTATION_SHORTCUTS.toggleSidebar.accelerator,
          click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitToggleLeftSidebar(toBrowserWindow(browserWindow)),
        },
        {
          label: t('menu.view.togglePanel', { defaultValue: 'Toggle Panel' }),
          accelerator: WORKSTATION_SHORTCUTS.togglePanel.accelerator,
          click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitFocusAgent(toBrowserWindow(browserWindow)),
        },
        {
          label: t('menu.view.toggleFiles', { defaultValue: 'Toggle Files' }),
          accelerator: WORKSTATION_SHORTCUTS.toggleFiles.accelerator,
          click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) => emitToggleExplorer(toBrowserWindow(browserWindow)),
        },
        { type: 'separator' },
        ] satisfies Electron.MenuItemConstructorOptions[] : []),
        { role: 'reload' },
        { role: 'forceReload' },
        ...(isDev ? [{ role: 'toggleDevTools' as const }] : []),
        { type: 'separator' },
        {
          label: 'Actual Size',
          accelerator: WORKSTATION_SHORTCUTS.zoomReset.accelerator,
          click: () => {
            void resetWindowZoom();
          },
        },
        {
          label: 'Zoom In',
          accelerator: WORKSTATION_SHORTCUTS.zoomIn.accelerator,
          click: () => {
            void changeWindowZoom(1);
          },
        },
        {
          label: 'Zoom Out',
          accelerator: WORKSTATION_SHORTCUTS.zoomOut.accelerator,
          click: () => {
            void changeWindowZoom(-1);
          },
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },

    // Window menu
    {
      label: t('menu.window.label'),
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac
          ? [{ type: 'separator' as const }, { role: 'front' as const }, { type: 'separator' as const }, { role: 'window' as const }]
          : [{ role: 'close' as const }]),
      ],
    },

    // Help menu
    {
      role: 'help',
      submenu: [
        {
          label: 'Leave Feedback…',
          click: (_menuItem: MenuItem, browserWindow: BaseWindow | undefined) =>
            openFeedbackWindow(toBrowserWindow(browserWindow)),
        },
        ...(!advancedMode ? [
          {
            label: 'Show Feedback Button',
            type: 'checkbox' as const,
            checked: showSimpleFeedback,
            click: async (item: MenuItem) => {
              await setBooleanUISetting('showSimpleFeedback', item.checked);
              await buildApplicationMenu();
            },
          },
          { type: 'separator' as const },
        ] : []),
        {
          label: t('menu.help.learnMore'),
          click: async () => {
            await shell.openExternal('https://www.openinterpreter.com');
          },
        },
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}
