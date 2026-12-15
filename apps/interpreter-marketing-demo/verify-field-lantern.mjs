// Run after marketing-demo:build. Only dist files may satisfy requests.
import { chromium } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('./dist/', import.meta.url));
const browser = await chromium.launch();
try {
  const p = await browser.newPage({ viewport: { width: 1170, height: 690 }, serviceWorkers: 'block' });
  const unexpected = [];
  p.on('pageerror', e => unexpected.push(e.message));
  p.on('console', c => { if (c.type() === 'error') unexpected.push(c.text()); });
  await p.context().route('**/*', async route => {
    const u = new URL(route.request().url());
    const file = path.resolve(root, '.' + decodeURIComponent(u.pathname));
    if (u.origin === 'https://demo.invalid' && file.startsWith(root) && !u.pathname.startsWith('/api/')) {
      return route.fulfill({ path: file });
    }
    unexpected.push(u.pathname);
    return route.abort();
  });
  p.setDefaultTimeout(60000);
  const open = id => p.goto('https://demo.invalid/index.html?demo=marketing&embed=1&theme=light&useCase=' + id);
  const frame = name => p.frameLocator('iframe[title="' + name + '.html"]');
  const study = frame('study'), model = frame('model'), play = frame('play');
  const choose = async name => {
    await p.getByTestId('right-panel-tab-field-' + name.toLowerCase()).click();
    await p.locator('iframe[title="' + name.toLowerCase() + '.html"]').waitFor();
  };
  const files = async () => {
    await p.getByRole('button', { name: 'Files', exact: true }).click();
    await p.getByTestId('right-panel-files-tab').waitFor();
  };
  const agent = async () => {
    await p.getByRole('tab', { name: 'Agent', exact: true }).click();
    await p.getByTestId('right-panel-files-tab').waitFor({ state: 'hidden' });
  };
  await open('field-lantern');
  const sales = study.locator('#sales');
  await sales.waitFor();
  await p.locator('button[role="tab"][title="study.html"][aria-selected="true"]').waitFor();
  await p.locator('iframe[title="study.html"][srcdoc][data-loaded="true"]').waitFor();
  assert.equal(await p.evaluate(() => performance.getEntriesByType('resource')
    .some(entry => entry.name.includes('/moonshine.min-'))), false, 'speech runtime stays off the startup path');
  assert.equal(await p.locator('iframe[srcdoc]').count(), 1);
  const current = p.locator('[data-persistent-region="pane"][data-persistent-visible="true"]');
  const composer = p.locator('[data-testid="main-composer-input"]:visible');
  const checkEditable = async () => {
    await composer.waitFor();
    assert.equal(await composer.count(), 1);
    assert.equal(await composer.getAttribute('contenteditable'), 'true');
    assert.doesNotMatch(await p.locator('body').innerText(), /Compare the parks|Inspect the lantern|Guide the fireflies|Open folder|Pick a demo prompt|Switch workspace|What would you like/);
  };
  await checkEditable();
  const send = async (text, byClick = false) => {
    await checkEditable();
    const replies = current.getByText(/No message was sent to a model/);
    const previous = await replies.count();
    await composer.click();
    await p.keyboard.type(text);
    if (byClick) await current.locator('button.composer-send-button').click();
    else await p.keyboard.press('Enter');
    await current.getByText(text, { exact: true }).first().waitFor();
    await replies.nth(previous).waitFor();
  };
  // The host leaves 24px on either side. At 820px tall the embed begins
  // 418px down the page, so only the first 402px are initially visible.
  const proceeds = study.getByRole('spinbutton', { name: 'Payout/sale ($)' });
  const table = study.getByRole('table');
  for (const [width, height] of [[976, 588], [1392, 588], [1392, 668]]) {
    await p.setViewportSize({ width, height });
    await p.evaluate(() => document.fonts.ready);
    const frameBox = await p.locator('iframe[title="study.html"]').boundingBox();
    assert.ok(frameBox.x > width / 2 && frameBox.width >= 390);
    const chatBox = await composer.boundingBox();
    assert.ok(chatBox.x + chatBox.width <= frameBox.x);
    assert.equal(await study.locator('body').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)');
    assert.ok(await study.locator('body').evaluate(el => el.scrollWidth <= innerWidth && scrollY === 0));
    for (const item of [study.getByRole('heading', { level: 1 }), table, sales, proceeds, study.locator('#net')]) {
      const box = await item.boundingBox();
      assert.ok(box && box.y >= frameBox.y && box.y + box.height <= height - 186, 'study above host fold');
    }
  }
  assert.match(await table.innerText(), /4,121,807[\s\S]+2,991,874/);
  await p.setViewportSize({ width: 1170, height: 690 });
  assert.equal(await study.locator('#net').innerText(), '$54');
  await proceeds.fill('20');
  assert.equal(await study.locator('#net').innerText(), '−$170');
  assert.match(await study.locator('#math').innerText(), /41 sales/);
  await proceeds.fill('');
  assert.equal(await study.locator('#net').innerText(), '—');
  await proceeds.fill('27');
  await sales.press('ArrowLeft');
  await sales.press('ArrowLeft');
  assert.equal(await study.locator('#net').innerText(), '$0');
  await proceeds.fill('26');
  await study.locator('summary').click();
  assert.equal(await study.locator('a[href^="https://irma.nps.gov/"]').count(), 2);
  const session = name => p.getByText(name, { exact: true }).first();
  await send('Review my forecast');
  await session('Handle design').click();
  await current.getByText(/How does the handle/).waitFor();
  await session('Firefly valley').click();
  await current.getByText(/goal of the lantern game/).waitFor();
  await session('Retail pilot').click();
  await current.getByText('Review my forecast', { exact: true }).waitFor();
  await session('New Session').click();
  await send('Plan orders', true);
  await p.getByRole('button', { name: /New session in field-lantern/i }).click();
  await send('Check margin');
  await p.keyboard.press('Control+n');
  await send('Next steps');
  for (const title of ['Plan orders', 'Check margin', 'Next steps']) {
    await session(title).click();
    await current.getByText(title, { exact: true }).waitFor();
  }
  await session('Plan orders').click({ button: 'right' });
  const rename = p.getByRole('textbox', { name: /Rename conversation/i });
  await rename.fill('Revised order');
  await rename.press('Enter');
  // Renaming from the context menu doesn't switch the active session.
  await session('Revised order').click();
  await current.getByText('Plan orders', { exact: true }).waitFor();
  await send('Confirm March quantity');
  await session('Retail pilot').click();
  await session('Revised order').click();
  await current.getByText('Plan orders', { exact: true }).waitFor();
  await current.getByText('Confirm March quantity', { exact: true }).waitFor();
  assert.equal(await current.getByText(/No message was sent to a model/).count(), 2);
  assert.doesNotMatch(await p.locator('body').innerText(), /<workstation-context>/);
  await files();
  await p.getByTestId('explorer-sidebar').getByText('model.html', { exact: true }).click();
  const canvas = model.locator('canvas');
  await p.locator('iframe[title="model.html"]').waitFor();
  assert.equal(await p.locator('iframe[srcdoc]').count(), 2);
  const angle = () => model.locator('#angle').innerText();
  const initial = await angle();
  await canvas.click();
  await canvas.press('ArrowRight');
  const turned = await angle();
  assert.notEqual(turned, initial);
  const box = await canvas.boundingBox();
  await p.mouse.move(box.x + 60, box.y + 120);
  await p.mouse.down();
  await p.mouse.move(box.x + 310, box.y + 120, { steps: 4 });
  await p.mouse.up();
  assert.notEqual(await angle(), turned);
  await model.locator('#fold').click();
  await model.locator('#lamp').click();
  const download = p.waitForEvent('download');
  await model.locator('#save').click();
  const obj = await download;
  assert.equal(obj.suggestedFilename(), 'field-lantern.obj');
  const mesh = await readFile(await obj.path(), 'utf8');
  assert.ok(!/NaN|Infinity/.test(mesh) && mesh.match(/^f /gm).length > 1000);
  await choose('Study');
  assert.equal(await sales.inputValue(), '30');
  assert.equal(await proceeds.inputValue(), '26');
  assert.equal(await study.locator('#net').innerText(), '−$30');
  await choose('Model');
  assert.equal(await model.locator('#fold').innerText(), 'Unfold handle');
  assert.equal(await model.locator('#lamp').innerText(), 'Light off');
  await model.locator('#reset').click();
  assert.equal(await angle(), initial);
  await choose('Play');
  const field = play.locator('svg'), action = play.locator('#action');
  await field.click();
  await field.press('Space');
  await p.keyboard.down('ArrowLeft');
  await play.locator('#player:not([transform="translate(400 320)"])').waitFor({ state: 'attached' });
  await p.keyboard.up('ArrowLeft');
  await field.press('Space');
  assert.equal(await action.innerText(), 'Resume');
  await action.click();
  const bounds = await field.boundingBox();
  for (const [x, y] of [[100,132],[224,274],[336,82],[480,192],[686,116],[660,300],[400,363]]) {
    await field.click({ position: { x: x * bounds.width / 800, y: y * bounds.height / 450 } });
  }
  assert.equal(await play.locator('output').innerText(), '6 / 6');
  assert.equal(await play.locator('#message').innerText(), 'All six lights are home!');
  await action.click();
  assert.equal(await play.locator('output').innerText(), '0 / 6');
  await choose('Study');
  await choose('Play');
  assert.equal(await action.innerText(), 'Resume');
  await p.clock.install();
  await action.click();
  await p.clock.fastForward(46000);
  await play.getByText('Night fell. Try again!').waitFor();
  assert.deepEqual(unexpected, []);
  await p.goto('about:blank');
  await p.setViewportSize({ width: 1440, height: 760 });
  await p.clock.resume();
  for (const id of ['research-synthesis', 'nda-redlining']) {
    await open(id);
    await files();
    await agent();
    assert.equal(await p.locator('iframe[title="study.html"]').count(), 0);
  }
  // Chromium can defer a resize notification in the legacy file viewer.
  // Report that diagnostic, but never allow request failures or page errors.
  for (const diagnostic of unexpected) {
    assert.match(diagnostic, /^\[RendererError\] uncaught \{message: ResizeObserver loop completed with undelivered notifications\., filename: https:\/\/demo\.invalid\/index\.html\?.*useCase=(research-synthesis|nda-redlining),/);
    console.warn(diagnostic);
  }
  console.log('Field Lantern: offline study, file navigation, mesh, game, and default demo passed');
} finally {
  await browser.close();
}
