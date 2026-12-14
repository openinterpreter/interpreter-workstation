import { test, expect } from './fixtures';
import { prepareVoiceComposer, useComposerAudioFixture } from './voice-test-utils';

let restore: () => void;
test.beforeAll(() => { restore = useComposerAudioFixture('hello everyone'); });
test.afterAll(() => restore());
test.skip(process.platform === 'darwin' && Boolean(process.env.CI), 'Fake audio capture runs on Linux and Windows CI.');

test('@voice Ambient ignores speech without the trigger', async ({ page }) => {
  test.setTimeout(120000);
  const { voice, exit, sent } = await prepareVoiceComposer(page, 'ambient');
  await voice.click();
  await expect(exit).toBeVisible({ timeout: 15000 });
  // Observe more than one complete ambient detector cycle.
  await page.waitForTimeout(4500);
  await exit.click();
  expect(await sent()).toEqual([]);
});
