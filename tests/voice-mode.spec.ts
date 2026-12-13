import { test, expect } from './fixtures';
import { prepareVoiceComposer, useComposerAudioFixture } from './voice-test-utils';

let restore: () => void;
test.beforeAll(() => { restore = useComposerAudioFixture('check the weather'); });
test.afterAll(() => restore());
test.skip(process.platform === 'darwin' && Boolean(process.env.CI), 'Fake audio capture runs on Linux and Windows CI.');

test('@voice Voice takes a conversational turn hands free', async ({ page }) => {
  test.setTimeout(120000);
  const { voice, exit, sent } = await prepareVoiceComposer(page, 'conversational');
  await voice.click();
  await expect(exit).toBeVisible({ timeout: 15000 });
  await expect.poll(sent, { timeout: 15000 }).toContain('check the weather');
  await exit.click();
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
