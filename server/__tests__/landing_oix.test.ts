import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';

// Each case has its own process, home, wake owner and resolver cache.
for (const scenario of ['valid', 'unset', 'relative', 'missing', 'wrong-version', 'no-listen']) {
  test.skipIf(process.platform !== 'linux')(`close-only explicit OIX: ${scenario}`, () => {
    const result = spawnSync('python3', [
      '-I', '-B', 'server/__tests__/landing_oix.py', process.execPath, scenario,
    ], { timeout: 20_000, encoding: 'utf8' });
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(scenario);
  }, 25_000);
}
