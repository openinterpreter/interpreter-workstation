import { test, expect } from './fixtures';
import { prepareVoiceComposer, useComposerAudioFixture } from './voice-test-utils';

let restore: () => void;
test.beforeAll(() => { restore = useComposerAudioFixture('hello make it so'); });
test.afterAll(() => restore());
test.skip(process.platform === 'darwin' && Boolean(process.env.CI), 'Fake audio capture runs on Linux and Windows CI.');

test('@voice Dictate inserts editable text but never sends a command', async ({ page }) => {
  test.setTimeout(120000);
  const { composer, sent } = await prepareVoiceComposer(page, 'conversational');
  const group = page.getByTestId('composer-voice-controls').first();
  const controlsFit = () => group.evaluate(el => {
    const box = el.getBoundingClientRect();
    const slot = el.parentElement!.getBoundingClientRect();
    const surface = el.closest('.oa-composer-surface')!.getBoundingClientRect();
    return box.left >= slot.left && box.right <= slot.right &&
      box.left >= surface.left && box.right <= surface.right &&
      [...el.querySelectorAll('button')].every(button => {
        const rect = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      });
  });
  await expect.poll(controlsFit).toBe(true);
  // Exercise the same running-state notification as a live turn without
  // starting an agent or making a provider request.
  const streaming = (isRunning: boolean) => group.evaluate((el, running) => {
    const agentId = el.closest<HTMLElement>('.oa-composer-surface')?.dataset.agentId;
    if (!agentId) throw new Error('Missing desktop agent');
    window.dispatchEvent(new CustomEvent('persistent-layer:label-update', {
      detail: { agentId, isRunning: running },
    }));
  }, isRunning);
  await streaming(true);
  await expect(group.locator('button')).toHaveCount(3);
  await expect.poll(controlsFit).toBe(true);
  await streaming(false);
  await expect(group.locator('button')).toHaveCount(2);
  await composer.click();
  await page.keyboard.type('before after');
  for (let i = 0; i < 'after'.length; i++) await page.keyboard.press('ArrowLeft');
  await expect(group.locator('button')).toHaveCount(3);
  await expect.poll(controlsFit).toBe(true);
  await page.getByRole('button', { name: 'Dictate', exact: true }).first().click();
  await expect(composer).toContainText('before hello make it so after', { timeout: 15000 });
  await page.getByRole('button', { name: 'Stop dictation' }).first().click();
  await expect(page.getByRole('button', { name: 'Dictate', exact: true }).first()).toBeEnabled();
  await expect(composer).toContainText('before hello make it so after');
  expect(await sent()).toEqual([]);
});
