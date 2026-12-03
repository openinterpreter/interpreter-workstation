/** Bounded real-Chromium smoke for the test-only mounted browser project fixture. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const origin = process.env.BROWSER_COMPOSITION_ORIGIN;
if (!origin || !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin))
  throw new Error('Set BROWSER_COMPOSITION_ORIGIN to a loopback HTTP origin');

const browser = await chromium.launch({ headless: true,
  ...(process.env.BROWSER_COMPOSITION_CHROME
    ? { executablePath: process.env.BROWSER_COMPOSITION_CHROME } : {}) });
const context = await browser.newContext();
const page = await context.newPage();
const failures = [];
page.on('pageerror', error => failures.push(error.message));
try {
  await page.goto(`${origin}/tests/browser-project-composition.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.__browserCompositionFixture), { timeout: 30_000 });
  const composer = page.locator('[contenteditable="true"]').last();
  await composer.waitFor({ timeout: 30_000 });
  await composer.fill('Measure once and report the verified fixture result');
  await page.getByTestId('main-composer-send-button').click();
  await page.getByRole('button', { name: 'Open drawer' }).click();
  const messageLog = page.getByRole('log');
  await messageLog.getByText('Synthetic result verified after 1 tool calls', { exact: false })
    .waitFor({ timeout: 30_000 });
  await messageLog.getByText('Measure once and report the verified fixture result').waitFor();
  await messageLog.getByRole('button', { name: 'Measure Fixture' }).waitFor();
  const before = await page.evaluate(() => ({
    modelCalls: window.__browserCompositionFixture.modelCalls(),
    toolCalls: window.__browserCompositionFixture.toolCalls(),
    nativeRequests: window.__browserCompositionFixture.nativeRequests(),
    history: window.__browserCompositionFixture.history(),
  }));
  assert.equal(before.modelCalls, 2, 'one tool pass and one final pass');
  assert.equal(before.toolCalls, 1, 'exactly one registered tool execution');
  assert.equal(before.nativeRequests, 0, 'no native API fallback');
  const durableTurn = before.history.turns.find(turn => turn.status === 'completed');
  assert.ok(durableTurn, 'validated turn reaches visible history');
  assert.match(JSON.stringify(durableTurn), /measure_fixture/);
  assert.match(JSON.stringify(durableTurn), /Measurement 1/);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.__browserCompositionFixture), { timeout: 30_000 });
  await page.getByRole('button', { name: 'Open drawer' }).click();
  await page.getByRole('log').getByText('Synthetic result verified after 1 tool calls', { exact: false })
    .waitFor({ timeout: 30_000 });
  const after = await page.evaluate(() => ({
    modelCalls: window.__browserCompositionFixture.modelCalls(),
    toolCalls: window.__browserCompositionFixture.toolCalls(),
    nativeRequests: window.__browserCompositionFixture.nativeRequests(),
    history: window.__browserCompositionFixture.history(),
  }));
  assert.equal(after.modelCalls, 0, 'reload must not replay the model');
  assert.equal(after.toolCalls, 0, 'reload must not re-execute a completed tool');
  assert.equal(after.nativeRequests, 0);
  const restoredTurn = after.history.turns.find(turn => turn.id === durableTurn.id);
  assert.ok(restoredTurn, 'the newly submitted turn retains its identity after durable reload');
  assert.equal(restoredTurn.status, 'completed');
  assert.match(JSON.stringify(restoredTurn), /measure_fixture/,
    'the registered tool call remains in the durable turn');
  assert.match(JSON.stringify(restoredTurn), /Measurement 1/,
    'its tool result remains in the durable turn');
  assert.match(JSON.stringify(restoredTurn), /Synthetic result verified after 1 tool calls/,
    'the validated answer remains in the durable turn');
  assert.deepEqual(failures, [], 'no uncaught browser error');
  process.stdout.write('Mounted browser composition send/tool/result/reload passed\n');
} finally {
  await context.close();
  await browser.close();
}
