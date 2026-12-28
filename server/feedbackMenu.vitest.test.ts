// @vitest-environment node
import { afterEach, expect, test, vi } from 'vitest';
import { buildApplicationMenu, setCreateWindowHandler } from '../electron/menu';

const desktop = vi.hoisted(() => {
  class Window {
    static getFocusedWindow = vi.fn<() => Window | null>();
    static getAllWindows = vi.fn<() => Window[]>();
    constructor(readonly id: number) {}
    isDestroyed = () => false;
    isMinimized = () => true;
    restore = vi.fn();
    focus = vi.fn();
    show = vi.fn();
    webContents = {
      isLoadingMainFrame: vi.fn(() => false),
      once: vi.fn(),
      isDestroyed: () => false,
      mainFrame: { isDestroyed: () => false, detached: false, send: vi.fn() },
    };
  }
  return { Window, template: vi.fn(), error: vi.fn(), advanced: false, broadcast: vi.fn() };
});

vi.mock('electron', () => ({
  app: { isPackaged: true }, BrowserWindow: desktop.Window,
  Menu: { buildFromTemplate: desktop.template, setApplicationMenu: vi.fn() },
  dialog: { showErrorBox: desktop.error }, shell: {},
}));
vi.mock('../electron/i18n', () => ({ t: (key: string) => key }));
vi.mock('../electron/autoUpdater', () => ({}));
vi.mock('../electron/ipc/workspaceConfirmation', () => ({}));
vi.mock('./utils/sse', () => ({ broadcast: desktop.broadcast }));
vi.mock('./utils/windowSessions', () => ({ getWindowSessionByWindowId: (id: number) => id > 0 }));
vi.mock('./configStore', () => ({
  getBooleanUISetting: async (key: string) => key === 'advancedMode' && desktop.advanced,
  getRecentFolders: async () => [],
}));
vi.mock('./simpleProjects', () => ({ listRecentSimpleProjects: async () => [] }));

async function help(advanced: boolean) {
  desktop.advanced = advanced;
  vi.stubGlobal('process', { ...process, platform: 'darwin' });
  try {
    await buildApplicationMenu();
  } finally {
    vi.unstubAllGlobals();
  }
  const items = desktop.template.mock.calls[0][0] as Electron.MenuItemConstructorOptions[];
  const submenu = items.find(item => item.role === 'help')!.submenu as Electron.MenuItemConstructorOptions[];
  expect(submenu.some(item => item.label === 'Show Feedback Button')).toBe(!advanced);
  return submenu.find(item => item.label === 'Leave Feedback…')!.click as unknown as
    (item: unknown, window?: InstanceType<typeof desktop.Window>) => Promise<void>;
}

afterEach(() => {
  setCreateWindowHandler(null);
  expect(desktop.broadcast).not.toHaveBeenCalled();
});

test.each([true, false])('Help restores a registered window without macOS focus, advanced=%s', async advanced => {
  const panel = new desktop.Window(0);
  const target = new desktop.Window(1);
  desktop.Window.getFocusedWindow.mockReturnValue(null);
  desktop.Window.getAllWindows.mockReturnValue([panel, target]);
  const click = await help(advanced);
  await click(null);
  expect(panel.focus).not.toHaveBeenCalled();
  expect(target.restore).toHaveBeenCalledOnce();
  expect(target.show).toHaveBeenCalledOnce();
  expect(target.focus).toHaveBeenCalledOnce();
  expect(target.webContents.mainFrame.send).toHaveBeenCalledExactlyOnceWith('open-feedback');
});

test('creates a window when none exists and waits for loading before the menu event', async () => {
  desktop.Window.getAllWindows.mockReturnValue([]);
  const target = new desktop.Window(1);
  target.webContents.isLoadingMainFrame.mockReturnValue(true);
  setCreateWindowHandler(async () => target as unknown as Electron.BrowserWindow);
  const click = await help(true);
  await click(null);
  expect(target.webContents.mainFrame.send).not.toHaveBeenCalled();
  expect(target.webContents.once).toHaveBeenCalledWith('did-stop-loading', expect.any(Function));
  target.webContents.once.mock.calls[0][1]();
  expect(target.webContents.mainFrame.send).toHaveBeenCalledExactlyOnceWith('open-feedback');
});

test('prefers the invoking window and surfaces failed creation or delivery', async () => {
  const target = new desktop.Window(2);
  const other = new desktop.Window(1);
  desktop.Window.getAllWindows.mockReturnValue([other]);
  target.webContents.mainFrame.detached = true;
  const click = await help(false);
  await click(null, target);
  expect(other.focus).not.toHaveBeenCalled();
  expect(desktop.error).toHaveBeenCalledWith('common.reportBug', 'feedback.unavailable');
  desktop.Window.getAllWindows.mockReturnValue([]);
  setCreateWindowHandler(async () => { throw new Error('synthetic detail'); });
  await click(null);
  expect(desktop.error).toHaveBeenCalledTimes(2);
});
