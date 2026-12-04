import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const writer = fileURLToPath(new URL('./write-macos-outcome.mjs', import.meta.url));
const base = {
  GITHUB_REPOSITORY: 'openinterpreter/interpreter-workstation',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_SHA: 'a'.repeat(40),
  GITHUB_RUN_ID: '123',
  GITHUB_RUN_ATTEMPT: '1',
  MATRIX_ID: 'macos-arm64',
  CERTIFICATE_OUTCOME: 'success',
  PACKAGE_OUTCOME: 'failure',
};

test('runner writes one bounded same-run outcome without leaking unrelated environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mac-outcome-'));
  try {
    const run = (changes = {}) => spawnSync(process.execPath, [writer], {
      cwd: dir, env: { ...base, UNRELATED_SECRET: 'never-print-this', ...changes }, encoding: 'utf8',
    });
    assert.equal(run().status, 0);
    const receipt = readFileSync(join(dir, 'release-outcomes/release-outcome-macos-arm64.json'), 'utf8');
    assert.deepEqual(JSON.parse(receipt), {
      name: 'Build macos-arm64', runId: 123, attempt: 1, sha: base.GITHUB_SHA,
      certificate: 'success', package: 'failure',
    });
    assert.ok(!receipt.includes('never-print-this'));
    assert.notEqual(run().status, 0, 'runner outcome must not be overwritten');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runner refuses a foreign run identity or unexpected platform before writing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mac-outcome-reject-'));
  try {
    for (const changes of [{ GITHUB_REF: 'refs/heads/other' }, { MATRIX_ID: 'windows-x64' },
      { PACKAGE_OUTCOME: 'unknown' }]) {
      const result = spawnSync(process.execPath, [writer], {
        cwd: dir, env: { ...base, ...changes }, encoding: 'utf8',
      });
      assert.notEqual(result.status, 0);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
