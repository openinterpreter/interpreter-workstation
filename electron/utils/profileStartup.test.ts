import { expect, test } from 'bun:test';
import { openStartupProfile } from './profileStartup';

test('startup retries the profile read only after a user request', async () => {
  let reads = 0;
  const ready = await openStartupProfile(async () => {
    if (++reads === 1) throw new Error('synthetic private input');
  }, async options => {
    expect(reads).toBe(1);
    expect(options.buttons).toEqual(['Try again', 'Quit']);
    expect(JSON.stringify(options)).not.toContain('synthetic private input');
    return { response: 0 };
  });
  expect(ready).toBe(true);
  expect(reads).toBe(2);
});

test('cancelling recovery after repeated errors stops startup', async () => {
  let prompts = 0;
  const ready = await openStartupProfile(async () => { throw new SyntaxError(); }, async options => {
    expect(options.cancelId).toBe(1);
    return { response: prompts++ === 0 ? 0 : 1 };
  });
  expect(ready).toBe(false);
  expect(prompts).toBe(2);
});
