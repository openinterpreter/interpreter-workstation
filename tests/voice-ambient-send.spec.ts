import { test, expect } from './fixtures';
import { prepareVoiceComposer, useComposerAudioFixture } from './voice-test-utils';

let restore: () => void;
test.beforeAll(() => { restore = useComposerAudioFixture('Interpreter check the weather make it so'); });
test.afterAll(() => restore());
test.skip(process.platform === 'darwin' && Boolean(process.env.CI), 'Fake audio capture runs on Linux and Windows CI.');

test('@voice Ambient submits only the triggered command', async ({ page }) => {
  test.setTimeout(120000);
  const { voice, exit, sent } = await prepareVoiceComposer(page, 'ambient');
  await voice.click();
  await expect(exit).toBeVisible({ timeout: 15000 });
  await expect.poll(sent, { timeout: 15000 }).toContain('check the weather');
  await exit.click();
});
