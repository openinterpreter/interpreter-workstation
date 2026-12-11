import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';

import { test, expect } from './fixtures';
import { setupPageLogging, waitForAppReady } from './helpers';

const MODIFIER = process.platform === 'darwin' ? 'Meta' : 'Control';
const SHORTCUT_PREFIX = process.platform === 'darwin' ? '⌘' : 'Ctrl+';

interface LayoutSnapshot {
  activePaneId: string | null;
  activeTabRegion: 'main' | 'sidebar';
  panes: Array<{ id: string; tabIds: string[]; activeTabId: string | null }>;
  sidebarTabIds: string[];
  sidebarActiveTabId: string | null;
  leftSidebarOpen: boolean;
  rightSidebarOpen: boolean;
}

async function getLayoutSnapshot(page: Page): Promise<LayoutSnapshot> {
  return page.evaluate(() => {
    const ctx = (window as typeof window & {
      __layoutContext?: {
        getState: () => {
          activePaneId: string | null;
          activeTabRegion: 'main' | 'sidebar';
          tree: any;
          sidebarPane?: { tabIds?: string[] | null; activeTabId?: string | null } | null;
          leftSidebar: { isOpen: boolean };
          rightSidebar: { isOpen: boolean };
        };
      };
    }).__layoutContext;

    if (!ctx) {
      throw new Error('__layoutContext is not available');
    }

    const state = ctx.getState();
    const panes: Array<{ id: string; tabIds: string[]; activeTabId: string | null }> = [];

    const visit = (node: any) => {
      if (!node) return;
      if (node.kind === 'pane') {
        panes.push({
          id: node.id,
          tabIds: [...(node.tabIds ?? [])],
          activeTabId: node.activeTabId ?? null,
        });
        return;
      }

      for (const child of node.children ?? []) {
        visit(child);
      }
    };

    visit(state.tree);

    return {
      activePaneId: state.activePaneId,
      activeTabRegion: state.activeTabRegion,
      panes,
      sidebarTabIds: [...(state.sidebarPane?.tabIds ?? [])],
      sidebarActiveTabId: state.sidebarPane?.activeTabId ?? null,
      leftSidebarOpen: state.leftSidebar.isOpen,
      rightSidebarOpen: state.rightSidebar.isOpen,
    };
  });
}

function getMainActiveTabId(snapshot: LayoutSnapshot): string | null {
  return snapshot.panes.find((pane) => pane.id === snapshot.activePaneId)?.activeTabId ?? null;
}

async function openRightPanelFileTabs(page: Page, count: number): Promise<() => void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-shortcuts-'));
  const filePaths = Array.from({ length: count }, (_, idx) => {
    const filePath = path.join(tempDir, `note-${idx + 1}.md`);
    fs.writeFileSync(filePath, `# Note ${idx + 1}\n`);
    return filePath;
  });

  await page.evaluate((paths) => {
    const ctx = (window as typeof window & {
      __layoutContext?: {
        openFile: (path: string) => void;
      };
    }).__layoutContext;
    if (!ctx) {
      throw new Error('__layoutContext is not available');
    }
    for (const filePath of paths) {
      ctx.openFile(filePath);
    }
  }, filePaths);

  await expect.poll(async () => {
    const snapshot = await getLayoutSnapshot(page);
    return snapshot.sidebarTabIds.length;
  }, { timeout: 10000 }).toBe(count);

  return () => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  };
}

async function clickRightPanelTab(page: Page, tabId: string): Promise<void> {
  await page.locator(`[data-testid="right-panel-tab-${tabId}"]`).click();
}

async function setCommandOverlayVisible(page: Page, visible: boolean): Promise<void> {
  await page.evaluate(({ nextVisible, modifierKey }) => {
    window.dispatchEvent(new KeyboardEvent(nextVisible ? 'keydown' : 'keyup', {
      key: modifierKey,
      metaKey: modifierKey === 'Meta' ? nextVisible : false,
      ctrlKey: modifierKey === 'Control' ? nextVisible : false,
      bubbles: true,
      cancelable: true,
    }));
  }, { nextVisible: visible, modifierKey: MODIFIER });

  await page.waitForTimeout(120);
}

async function blurActiveElement(page: Page): Promise<void> {
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur?.();
  });
  await page.waitForTimeout(100);
}

async function getWindowId(page: Page): Promise<number | null> {
  try {
    return await page.evaluate(() => {
      return (window as any).electron?.getWindowId?.() ?? null;
    });
  } catch {
    return null;
  }
}

async function triggerMenuShortcut(
  electronApp: ElectronApplication,
  page: Page,
  accelerator: string,
): Promise<void> {
  await blurActiveElement(page);

  const windowId = await getWindowId(page);
  if (windowId == null) {
    throw new Error('Failed to resolve the current renderer window id');
  }

  await electronApp.evaluate(({ BrowserWindow, Menu }, payload: { accelerator: string; windowId: number }) => {
    const targetWindow = BrowserWindow.fromId(payload.windowId);
    if (!targetWindow) {
      throw new Error(`Window ${payload.windowId} is no longer available`);
    }

    targetWindow.focus();

    const menu = Menu.getApplicationMenu();
    if (!menu) {
      throw new Error('Application menu is not available');
    }

    const stack = [...menu.items];
    while (stack.length > 0) {
      const item = stack.shift();
      if (!item) continue;

      if (item.accelerator === payload.accelerator) {
        if (!item.click) {
          throw new Error(`Menu item ${payload.accelerator} has no click handler`);
        }
        const originalGetFocusedWindow = BrowserWindow.getFocusedWindow;
        Object.assign(BrowserWindow, {
          getFocusedWindow: () => targetWindow,
        });
        try {
          item.click(item, targetWindow, {} as never);
        } finally {
          Object.assign(BrowserWindow, {
            getFocusedWindow: originalGetFocusedWindow,
          });
        }
        return;
      }

      if (item.submenu) {
        stack.push(...item.submenu.items);
      }
    }

    throw new Error(`Menu item ${payload.accelerator} not found`);
  }, { accelerator, windowId });
}

async function isRendererWindow(page: Page): Promise<boolean> {
  try {
    await page.waitForLoadState('domcontentloaded', { timeout: 1000 });
    return await page.evaluate(() => {
      return Boolean(
        document.getElementById('root')
        && (window as any).electron?.getWindowSessionKey,
      );
    });
  } catch {
    return false;
  }
}

async function getRendererWindows(electronApp: ElectronApplication): Promise<Page[]> {
  const pages = electronApp.windows();
  const rendererPages: Page[] = [];
  for (const candidate of pages) {
    if (await isRendererWindow(candidate)) {
      rendererPages.push(candidate);
    }
  }
  return rendererPages;
}

async function getWindowSessionKey(page: Page): Promise<string | null> {
  try {
    return await page.evaluate(() => {
      return (window as any).electron?.getWindowSessionKey?.() ?? null;
    });
  } catch {
    return null;
  }
}

async function waitForRendererWindowCount(
  electronApp: ElectronApplication,
  count: number,
): Promise<Page[]> {
  await expect.poll(async () => {
    return (await getRendererWindows(electronApp)).length;
  }, { timeout: 30000 }).toBe(count);

  return await getRendererWindows(electronApp);
}

test.describe('Keyboard Shortcuts', () => {
  test.beforeEach(async ({ page }) => {
    setupPageLogging(page, 'KeyboardShortcuts');
    await waitForAppReady(page);
  });

  test(`${MODIFIER}+N starts a new session in the main workspace`, async ({ page, electronApp }) => {
    const before = await getLayoutSnapshot(page);
    const beforeTabIds = new Set(before.panes.flatMap((pane) => pane.tabIds));

    await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+N');

    await expect.poll(async () => {
      const snapshot = await getLayoutSnapshot(page);
      return snapshot.panes.flatMap((pane) => pane.tabIds).filter((tabId) => !beforeTabIds.has(tabId)).length;
    }, { timeout: 10000 }).toBe(1);

    const afterSnapshot = await getLayoutSnapshot(page);
    const newTabId = afterSnapshot.panes
      .flatMap((pane) => pane.tabIds)
      .find((tabId) => !beforeTabIds.has(tabId));
    expect(newTabId).toBeTruthy();

    const activePane = afterSnapshot.panes.find((pane) => pane.id === afterSnapshot.activePaneId);
    expect(activePane?.activeTabId).toBe(newTabId);
  });

  test(`${MODIFIER}+T opens a new panel tab in the right workspace panel`, async ({ page, electronApp }) => {
    const before = await getLayoutSnapshot(page);
    expect(before.rightSidebarOpen).toBe(false);

    await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+T');

    await expect.poll(async () => {
      const snapshot = await getLayoutSnapshot(page);
      return snapshot.rightSidebarOpen;
    }, { timeout: 10000 }).toBe(true);

    await expect(page.locator('[data-testid="right-panel-new-tab-pill"]')).toBeVisible({ timeout: 10000 });
  });

  test(`${MODIFIER}+\\ toggles the left sidebar and ${MODIFIER}+E / ${MODIFIER}+L toggle Files and Panel`, async ({ page, electronApp }) => {
    const initial = await getLayoutSnapshot(page);
    const expectedAfterSidebarToggle = !initial.leftSidebarOpen;

    await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+\\');
    await expect.poll(async () => (await getLayoutSnapshot(page)).leftSidebarOpen, { timeout: 10000 }).toBe(expectedAfterSidebarToggle);

    await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+\\');
    await expect.poll(async () => (await getLayoutSnapshot(page)).leftSidebarOpen, { timeout: 10000 }).toBe(initial.leftSidebarOpen);

    await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+E');
    await expect.poll(async () => (await getLayoutSnapshot(page)).rightSidebarOpen, { timeout: 10000 }).toBe(true);
    await expect(page.locator('[data-testid="right-panel-files-tab"]')).toBeVisible({ timeout: 10000 });

    await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+L');
    await expect.poll(async () => (await getLayoutSnapshot(page)).rightSidebarOpen, { timeout: 10000 }).toBe(false);

    await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+L');
    await expect.poll(async () => (await getLayoutSnapshot(page)).rightSidebarOpen, { timeout: 10000 }).toBe(true);
  });

  test(`${MODIFIER}+Shift+N creates a new window`, async ({ page, electronApp }) => {
    const existingWindows = await getRendererWindows(electronApp);
    const existingSessionKeys = new Set(
      (
        await Promise.all(existingWindows.map(async (candidate) => getWindowSessionKey(candidate)))
      ).filter((sessionKey): sessionKey is string => Boolean(sessionKey)),
    );

    await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+Shift+N');

    const windows = await waitForRendererWindowCount(electronApp, existingWindows.length + 1);
    let newWindow: Page | null = null;

    for (const candidate of windows) {
      const sessionKey = await getWindowSessionKey(candidate);
      if (sessionKey && !existingSessionKeys.has(sessionKey)) {
        newWindow = candidate;
        break;
      }
    }

    if (!newWindow) {
      throw new Error('Failed to identify the newly created renderer window');
    }

    setupPageLogging(newWindow, 'KeyboardShortcuts');
    await waitForAppReady(newWindow);

    const newWindowSnapshot = await getLayoutSnapshot(newWindow);
    expect(newWindowSnapshot.sidebarTabIds).toEqual([]);
    expect(newWindowSnapshot.rightSidebarOpen).toBe(false);

    await newWindow.close();

    await expect.poll(async () => {
      return (await getRendererWindows(electronApp)).length;
    }, { timeout: 10000 }).toBe(existingWindows.length);
  });

  test(`${MODIFIER}+W closes the active right-panel tab when the panel is open`, async ({ page, electronApp }) => {
    const cleanup = await openRightPanelFileTabs(page, 2);
    try {
      const snapshot = await getLayoutSnapshot(page);
      expect(snapshot.sidebarTabIds).toHaveLength(2);

      const tabToClose = snapshot.sidebarTabIds[0];
      await clickRightPanelTab(page, tabToClose);

      await expect.poll(async () => {
        const next = await getLayoutSnapshot(page);
        return {
          activeTabRegion: next.activeTabRegion,
          activeSidebarTabId: next.sidebarActiveTabId,
        };
      }, { timeout: 10000 }).toEqual({
        activeTabRegion: 'sidebar',
        activeSidebarTabId: tabToClose,
      });

      await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+W');

      await expect.poll(async () => {
        const next = await getLayoutSnapshot(page);
        return {
          sidebarTabIds: next.sidebarTabIds,
          mainActiveTabId: getMainActiveTabId(next),
        };
      }, { timeout: 10000 }).toEqual({
        sidebarTabIds: [snapshot.sidebarTabIds[1]],
        mainActiveTabId: getMainActiveTabId(snapshot),
      });
    } finally {
      cleanup();
    }
  });

  test(`${MODIFIER}+Shift+[ and ${MODIFIER}+Shift+] cycle right-panel tabs`, async ({ page, electronApp }) => {
    const cleanup = await openRightPanelFileTabs(page, 2);
    try {
      const snapshot = await getLayoutSnapshot(page);
      expect(snapshot.sidebarTabIds).toHaveLength(2);
      const [firstTabId, secondTabId] = snapshot.sidebarTabIds;

      await clickRightPanelTab(page, firstTabId);

      await expect.poll(async () => (await getLayoutSnapshot(page)).sidebarActiveTabId, { timeout: 10000 }).toBe(firstTabId);

      await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+Shift+]');

      await expect.poll(async () => {
        const next = await getLayoutSnapshot(page);
        return {
          activeTabRegion: next.activeTabRegion,
          activeSidebarTabId: next.sidebarActiveTabId,
          rightSidebarOpen: next.rightSidebarOpen,
        };
      }, { timeout: 10000 }).toEqual({
        activeTabRegion: 'sidebar',
        activeSidebarTabId: secondTabId,
        rightSidebarOpen: true,
      });

      await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+Shift+[');

      await expect.poll(async () => {
        const next = await getLayoutSnapshot(page);
        return {
          activeTabRegion: next.activeTabRegion,
          activeSidebarTabId: next.sidebarActiveTabId,
        };
      }, { timeout: 10000 }).toEqual({
        activeTabRegion: 'sidebar',
        activeSidebarTabId: firstTabId,
      });
    } finally {
      cleanup();
    }
  });

  test(`${MODIFIER}+1-9 shows held-key badges on right-panel tabs and switches tabs directly`, async ({ page, electronApp }) => {
    const cleanup = await openRightPanelFileTabs(page, 2);
    try {
      const snapshot = await getLayoutSnapshot(page);
      expect(snapshot.sidebarTabIds).toHaveLength(2);
      const [firstTabId, secondTabId] = snapshot.sidebarTabIds;

      await expect.poll(async () => (await getLayoutSnapshot(page)).sidebarActiveTabId, { timeout: 10000 }).toBe(secondTabId);

      await setCommandOverlayVisible(page, true);

      await expect.poll(async () => {
        return page.evaluate(({ tabId, expectedBadge }) => {
          const overlay = document.querySelector<HTMLElement>(
            `[data-testid="right-panel-tab-${tabId}"] [data-command-overlay-shortcut]`,
          );
          if (!overlay) return null;
          return {
            text: overlay.textContent?.trim() ?? '',
            opacity: window.getComputedStyle(overlay).opacity,
            expectedBadge,
          };
        }, { tabId: firstTabId, expectedBadge: `${SHORTCUT_PREFIX}1` });
      }, { timeout: 10000 }).toEqual({
        text: `${SHORTCUT_PREFIX}1`,
        opacity: '1',
        expectedBadge: `${SHORTCUT_PREFIX}1`,
      });

      await setCommandOverlayVisible(page, false);

      await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+1');

      await expect.poll(async () => {
        const next = await getLayoutSnapshot(page);
        return {
          activeTabRegion: next.activeTabRegion,
          activeSidebarTabId: next.sidebarActiveTabId,
          rightSidebarOpen: next.rightSidebarOpen,
        };
      }, { timeout: 10000 }).toEqual({
        activeTabRegion: 'sidebar',
        activeSidebarTabId: firstTabId,
        rightSidebarOpen: true,
      });
    } finally {
      cleanup();
    }
  });

  test(`sidebar/panel tooltips use canonical labels and shortcuts, and Settings renders the Keyboard Shortcuts reference`, async ({ page, electronApp }) => {
    const screenshotDir = process.env.VERIFY_SCREENSHOT_DIR?.trim();
    const saveScreenshot = async (name: string) => {
      if (!screenshotDir) return;
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotDir, name) });
    };

    const tooltip = page.locator('[role="tooltip"]').first();

    const closeSidebarBtn = page.getByRole('button', { name: 'Close sidebar' });
    const openSidebarBtn = page.getByRole('button', { name: 'Open sidebar' });

    // Open left sidebar -> Close button shows "Close sidebar" + Cmd/Ctrl+\ (never "explorer")
    await page.mouse.move(640, 400);
    await closeSidebarBtn.hover();
    await expect(tooltip).toBeVisible({ timeout: 5000 });
    const closeSidebarTooltipText = (await tooltip.innerText()).trim();
    expect(closeSidebarTooltipText).toContain('Close sidebar');
    expect(closeSidebarTooltipText).toContain(`${SHORTCUT_PREFIX}\\`);
    expect(closeSidebarTooltipText.toLowerCase()).not.toContain('explorer');
    await saveScreenshot('1_sidebar_close_tooltip.png');

    // Close left sidebar via CmdOrCtrl+\ -> Titlebar button shows "Open sidebar" + Cmd/Ctrl+\
    await page.mouse.move(640, 400);
    await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+\\');
    await expect.poll(async () => (await getLayoutSnapshot(page)).leftSidebarOpen, { timeout: 10000 }).toBe(false);

    await expect(openSidebarBtn).toBeVisible({ timeout: 5000 });
    await openSidebarBtn.hover();
    await expect(tooltip).toContainText('Open sidebar', { timeout: 5000 });
    const openSidebarTooltipText = (await tooltip.innerText()).trim();
    expect(openSidebarTooltipText).toContain(`${SHORTCUT_PREFIX}\\`);
    expect(openSidebarTooltipText.toLowerCase()).not.toContain('explorer');
    await saveScreenshot('2_sidebar_open_tooltip.png');

    // Restore left sidebar, then check closed Right Panel toggle ("Open panel" + Cmd/Ctrl+L)
    await page.mouse.move(640, 400);
    await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+\\');
    await expect.poll(async () => (await getLayoutSnapshot(page)).leftSidebarOpen, { timeout: 10000 }).toBe(true);

    await page.locator('[data-testid="chat-button"]').hover();
    await expect(tooltip).toContainText('Open panel', { timeout: 5000 });
    expect((await tooltip.innerText()).trim()).toContain(`${SHORTCUT_PREFIX}L`);
    await saveScreenshot('3_panel_open_tooltip.png');

    // Open Right Panel via CmdOrCtrl+T -> Close button shows "Close panel" + Cmd/Ctrl+L
    await page.mouse.move(640, 400);
    await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+T');
    await expect.poll(async () => (await getLayoutSnapshot(page)).rightSidebarOpen, { timeout: 10000 }).toBe(true);

    await page.locator('[data-testid="chat-button"]').hover();
    await expect(tooltip).toContainText('Close panel', { timeout: 5000 });
    expect((await tooltip.innerText()).trim()).toContain(`${SHORTCUT_PREFIX}L`);
    await saveScreenshot('4_panel_new_tab.png');

    // Close Right Panel, then open Settings -> General -> Keyboard Shortcuts card
    await page.mouse.move(640, 400);
    await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+L');
    await expect.poll(async () => (await getLayoutSnapshot(page)).rightSidebarOpen, { timeout: 10000 }).toBe(false);

    await triggerMenuShortcut(electronApp, page, 'CmdOrCtrl+,');
    const shortcutsSection = page.locator('[data-settings-section="shortcuts"]');
    await expect(shortcutsSection).toBeVisible({ timeout: 10000 });
    await shortcutsSection.scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);

    const layoutMetrics = await shortcutsSection.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      rowCount: el.querySelectorAll('[data-shortcut-id]').length,
    }));
    expect(layoutMetrics.rowCount).toBeGreaterThanOrEqual(15);
    expect(layoutMetrics.scrollWidth).toBeLessThanOrEqual(layoutMetrics.clientWidth);
    await saveScreenshot('5_settings_shortcuts.png');
  });
});
