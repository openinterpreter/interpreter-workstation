import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installSimpleRuntime } from './simple-runtime-install.mjs';

test('a stalled runtime install is bounded and retried once', () => {
  const calls = [];
  installSimpleRuntime({
    command: 'pnpm',
    cwd: '/fixture/runtime',
    platform: 'darwin',
    exec(command, args, options) {
      calls.push({ command, args, options });
      if (calls.length === 1) {
        const error = new Error('installation timed out');
        error.code = 'ETIMEDOUT';
        throw error;
      }
    },
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, ['install', '--frozen-lockfile', '--prod']);
  assert.ok(calls.every(({ options }) => options.timeout > 0 && options.timeout < 45 * 60_000));
});

test('a second stalled install fails truthfully rather than declaring the runtime ready', () => {
  let attempts = 0;
  assert.throws(() => installSimpleRuntime({
    command: 'pnpm', cwd: '/fixture/runtime', platform: 'darwin',
    exec() {
      attempts++;
      const error = new Error('installation timed out');
      error.code = 'ETIMEDOUT';
      throw error;
    },
  }), /runtime install failed after 2 attempts/);
  assert.equal(attempts, 2);
});

test('a non-timeout install failure is never retried', () => {
  let attempts = 0;
  assert.throws(() => installSimpleRuntime({
    command: 'pnpm', cwd: '/fixture/runtime', platform: 'darwin',
    exec() {
      attempts++;
      const error = new Error('frozen lockfile mismatch');
      error.code = 'ERR_PNPM_OUTDATED_LOCKFILE';
      throw error;
    },
  }), /frozen lockfile mismatch/);
  assert.equal(attempts, 1);
});
