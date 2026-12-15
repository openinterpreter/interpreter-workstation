import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

for (const mode of ['normal', 'isolated']) {
  test.skipIf(process.platform === 'win32')(`fleet bootstrap ${mode}: preserve ordinary alerts, never downgrade an enrollment`, async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'wake-bootstrap-'));
    try {
      for (const phase of ['ordinary', 'enrolled', 'lost']) {
        const child = Bun.spawn([process.execPath, path.join(import.meta.dir, '../../tests/fixtures/projectWakeBootstrap.ts'), mode, phase], {
          env: { HOME: home, INTERPRETER_USER_DATA_DIR: home, INTERPRETER_HOME: home },
          stdout: 'ignore', stderr: 'pipe',
        });
        const [exit, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        if (exit) throw new Error(phase + ': ' + errors);
        await rm(path.join(home, 'ordinary'), { force: true });
      }
    } finally { await rm(home, { recursive: true, force: true }); }
  }, 120000);
}

// The default host is process-scoped and cannot be rebound for a test.
test('production wake host: fail closed, fence replacement at dispatch and admit reports once', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'wake-host-'));
  try {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, '../../tests/fixtures/projectWakeHost.ts')], {
      env: { HOME: home, INTERPRETER_USER_DATA_DIR: home, INTERPRETER_HOME: home },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [exit, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(),
      new Response(child.stderr).text()]);
    if (exit) throw new Error(errors);
    expect(output).toContain('host controls passed');
  } finally { await rm(home, { recursive: true, force: true }); }
}, 90000);
