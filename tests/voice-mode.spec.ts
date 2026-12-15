import { test, expect, withSetupPhase } from './fixtures';
import { prepareVoiceComposer, useComposerAudioFixture } from './voice-test-utils';

let restore: () => void;
test.beforeAll(() => { restore = useComposerAudioFixture('check the weather'); });
test.afterAll(() => restore());
test.skip(process.platform === 'darwin' && Boolean(process.env.CI), 'Fake audio capture runs on Linux and Windows CI.');

test('@voice Voice takes a conversational turn hands free', async ({ page }) => {
  test.setTimeout(120000);
  const { voice, exit, sent, composer } = await prepareVoiceComposer(page, 'conversational');
  await page.keyboard.type('unsent draft');
  await voice.click();
  await expect(exit).toBeVisible({ timeout: 15000 });
  await expect.poll(sent, { timeout: 15000 }).toContain('check the weather');
  await exit.click();
  await expect(composer).toContainText('unsent draft');
  expect(await sent()).not.toContain('unsent draft');
});

test('@voice Push to talk sends on release, not while held', async ({ page }) => {
  test.setTimeout(120000);
  const { voice, exit, sent } = await prepareVoiceComposer(page, 'push-to-talk');
  await voice.click();
  await expect(exit).toBeVisible({ timeout: 15000 });
  await page.keyboard.down('Space');
  await expect(page.getByText('check the weather', { exact: true }).first()).toBeVisible({ timeout: 15000 });
  expect(await sent()).toEqual([]);
  await page.keyboard.up('Space');
  await expect.poll(sent, { timeout: 15000 }).toEqual(['check the weather']);
  await exit.click();
});

test('@voice Space interrupted by window blur cancels instead of sending', async ({ page }) => {
  test.setTimeout(120000);
  const { voice, exit, sent } = await prepareVoiceComposer(page, 'push-to-talk');
  await voice.click();
  await expect(exit).toBeVisible({ timeout: 15000 });
  await page.keyboard.down('Space');
  await expect(page.getByText('check the weather', { exact: true }).first()).toBeVisible({ timeout: 15000 });
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await expect(exit).toBeHidden();
  await page.keyboard.up('Space');
  await expect(voice).toBeEnabled();
  expect(await sent()).toEqual([]);
});

test('@voice reports denied microphone permission and restores controls', async ({ page }) => {
  test.setTimeout(120000);
  const { voice, sent } = await prepareVoiceComposer(page, 'conversational');
  await page.evaluate(() => {
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      configurable: true,
      value: async () => { throw new DOMException('Microphone permission denied', 'NotAllowedError'); },
    });
  });
  try {
    // The expected rejection is also logged to the console.
    await withSetupPhase(page, async () => {
      await voice.click();
      await expect(page.getByText(/Check microphone permissions/i).first()).toBeVisible();
    });
    await expect(voice).toBeEnabled();
    expect(await sent()).toEqual([]);
  } finally {
    await page.evaluate(() => { Reflect.deleteProperty(navigator.mediaDevices, 'getUserMedia'); });
  }
});

test('@voice Settings remembers the selected mode when the panel reopens', async ({ page }) => {
  test.setTimeout(120000);
  await prepareVoiceComposer(page, 'conversational');
  const settings = (open: boolean) => page.evaluate(show => {
    const layout = (window as typeof window & {
      __layoutContext?: import('../src/contexts/LayoutContext').LayoutActions;
    }).__layoutContext;
    if (!layout) throw new Error('Missing desktop layout');
    if (show) layout.openSettings(undefined, 'textToSpeech');
    else layout.toggleSettings();
  }, open);
  await settings(true);
  const modes = page.getByRole('group', { name: 'Voice', exact: true });
  await expect(modes.getByRole('radio')).toHaveCount(3);
  for (const mode of ['ambient', 'push-to-talk', 'conversational']) {
    const choice = modes.locator(`input[value="${mode}"]`);
    await choice.check();
    await expect.poll(() => page.evaluate(async () =>
      (await window.electron.stt.getSettings()).settings.voiceMode)).toBe(mode);
    await settings(false);
    await expect(modes).toBeHidden();
    await settings(true);
    await expect(choice).toBeChecked();
  }
  await settings(false);
});
