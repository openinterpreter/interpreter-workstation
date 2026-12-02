import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ensureExtensionSubmodules } from './ensure-extension-submodules.mjs';

const complete = ' a472e7131e085aec33bfa12d1a44f3188a76c5b8 apps/interpreter-extension\n bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb apps/interpreter-extension/playwright\n';

test('an already checked-out recursive extension never repeats a network-capable update', () => {
  const calls = [];
  ensureExtensionSubmodules({ cwd: '/fixture', exec(command, args, options) {
    calls.push({ command, args, options });
    return complete;
  } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['submodule', 'status', '--recursive', 'apps/interpreter-extension']);
  assert.ok(calls[0].options.timeout > 0);
});

test('a missing nested checkout receives one bounded update and exact-status verification', () => {
  const calls = [];
  const statuses = ['-a472e7131e085aec33bfa12d1a44f3188a76c5b8 apps/interpreter-extension\n', complete];
  ensureExtensionSubmodules({ cwd: '/fixture', exec(command, args, options) {
    calls.push({ command, args, options });
    return args[1] === 'status' ? statuses.shift() : '';
  } });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1].args, ['submodule', 'update', '--init', '--recursive', 'apps/interpreter-extension']);
  assert.ok(calls[1].options.timeout > 0 && calls[1].options.timeout < 90 * 60_000);
});

test('a mismatched checkout is never treated as ready', () => {
  assert.throws(() => ensureExtensionSubmodules({ cwd: '/fixture', exec(_command, args) {
    return args[1] === 'status' ? '+a472e7131e085aec33bfa12d1a44f3188a76c5b8 apps/interpreter-extension\n' : '';
  } }), /does not match the pinned revision/);
});
