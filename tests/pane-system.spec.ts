import { test, expect } from './fixtures';
import { waitForAppReady } from './helpers';
import { sel } from './selectors';

test('layout smoke: can split a pane and move a tab into the new pane', async ({ page }) => {
  await waitForAppReady(page);

  const layout = await page.evaluate(async () => {
    const ctx = (window as any).__layoutContext;
    const before = ctx.getState();
    const sourcePaneId = before.activePaneId;
    await ctx.openFile('/tmp/smoke-a.txt', sourcePaneId);
    await ctx.openFile('/tmp/smoke-b.txt', sourcePaneId);

    const splitTab = (Object.values(ctx.getState().tabs) as any[]).find((tab) => tab.type === 'file' && tab.label === 'smoke-b.txt');
    if (!sourcePaneId || !splitTab) {
      throw new Error('Missing source pane or split tab');
    }

    const targetPaneId = ctx.splitPaneAction(sourcePaneId, 'horizontal', 'after', splitTab.id);
    if (!targetPaneId) {
      throw new Error('Split did not create a target pane');
    }

    await ctx.openFile('/tmp/smoke-c.txt', sourcePaneId);

    const afterOpen = ctx.getState();
    const movedTab = (Object.values(afterOpen.tabs) as any[]).find((tab) => tab.type === 'file' && tab.label === 'smoke-c.txt');
    if (!movedTab) {
      throw new Error('Missing tab to move after opening it');
    }

    ctx.moveTab(movedTab.id, targetPaneId, 1);

    const afterMove = ctx.getState();
    const panes = (function getAllPanes(node: any): any[] {
      return node.kind === 'pane'
        ? [node]
        : [...getAllPanes(node.children[0]), ...getAllPanes(node.children[1])];
    })(afterMove.tree);

    return {
      paneCount: panes.length,
      treeKind: afterMove.tree.kind,
      panes: panes.map((pane: any) => ({
        id: pane.id,
        tabIds: pane.tabIds,
        activeTabId: pane.activeTabId,
      })),
      tabs: Object.fromEntries(Object.entries(afterMove.tabs).map(([id, tab]: [string, any]) => [id, tab.label])),
    };
  });

  expect(layout.treeKind).toBe('split');
  expect(layout.paneCount).toBe(2);
  await expect(page.locator(sel.paneContentAny())).toHaveCount(2);

  const paneWithMovedTab = layout.panes.find((pane: { tabIds: string[] }) =>
    pane.tabIds.some((tabId) => layout.tabs[tabId] === 'smoke-c.txt'),
  );

  expect(paneWithMovedTab).toBeTruthy();
  expect(paneWithMovedTab?.tabIds.map((tabId: string) => layout.tabs[tabId])).toContain('smoke-b.txt');
});

test('desktop sidebar search opens the second matching conversation with its own draft', async ({ page }) => {
  await waitForAppReady(page);
  const labels = ['Orchard apples', 'Orchard pears', 'Unrelated notes'];
  for (const label of labels) {
    const id = await page.evaluate(title => {
      const layout = (window as typeof window & {
        __layoutContext?: import('../src/contexts/LayoutContext').LayoutActions;
      }).__layoutContext;
      if (!layout) throw new Error('Missing desktop layout');
      layout.setLeftSidebarOpen(true);
      layout.setLeftSidebarTab('explorer');
      const id = layout.openNewTab();
      const state = layout.getState();
      layout.setLayoutState({
        ...state, tabs: { ...state.tabs, [id]: { ...state.tabs[id], label: title } },
      });
      return id;
    }, label);
    const editor = page.locator(`[data-persistent-tab="${id}"] ${sel('mainComposerInput')}`);
    await editor.click();
    await page.keyboard.type('Draft for ' + label);
    await expect(editor).toContainText('Draft for ' + label);
  }

  const search = page.getByRole('button', { name: 'Search conversations', exact: true });
  const toggle = page.locator(sel('explorerButton'));
  await expect(search).toBeVisible();
  await expect(toggle).toBeVisible();
  const iconBox = (await search.boundingBox())!;
  const toggleBox = (await toggle.boundingBox())!;
  expect(toggleBox.x - iconBox.x - iconBox.width).toBeGreaterThanOrEqual(0);
  expect(toggleBox.x - iconBox.x - iconBox.width).toBeLessThan(8);
  expect(Math.abs(toggleBox.y - iconBox.y)).toBeLessThan(3);
  await search.click();
  const field = page.getByRole('textbox', { name: 'Search conversations' });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('');
  await field.fill('NoOrchardsHere');
  await expect(page.getByText('No matches found', { exact: true })).toBeVisible();
  await field.press('Escape');
  await expect(search).toBeFocused();
  await expect(field).toBeHidden();
  await search.click();
  await field.fill('Orchard');
  const rows = page.locator(sel('conversationHistoryList')).locator(':scope > div');
  await expect(rows).toHaveCount(2);
  const title = (await rows.nth(1).locator(':scope > div.min-w-0 > div').innerText()).trim();
  expect(labels.slice(0, 2)).toContain(title);
  await field.press('ArrowDown');
  await field.press('ArrowDown');
  await field.press('Enter');
  await expect(field).toBeHidden();
  const active = page.locator(`[data-persistent-visible="true"] ${sel('mainComposerInput')}`);
  await expect(active).toContainText('Draft for ' + title);
});
