import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import test from 'node:test';
import { verifyOrganizationPackage } from './verify-organization-package.mjs';

// Linux x64 package controls: no elevation, policy loading or disk writes.
// Model a sealed snapshot; the successful digest uses the real pinned executable.
const root = '/var/lib/workstation-smoke.Abc123Def456';
const binary = root + '/interpreter';
const electron = createRequire(import.meta.url)('electron');
const read = fs.createReadStream;
function fixture(t, change = {}) {
  const nodes = {
    '/': 'dir', '/var': 'dir', '/var/lib': 'dir', [root]: 'dir', [binary]: 'file',
    [root + '/resources']: 'dir', [root + '/resources/app.asar']: 'file',
    [root + '/i']: 'link', ...change.nodes,
  };
  t.mock.method(fs, 'lstatSync', file => ({
    uid: 0, mode: 0o555, nlink: 1, size: 42,
    isFile: () => nodes[file] === 'file', isDirectory: () => nodes[file] === 'dir',
    isSymbolicLink: () => nodes[file] === 'link', ...change.stats?.[file],
  }));
  t.mock.method(fs, 'readdirSync', dir => Object.keys(nodes)
    .filter(key => key.slice(0, key.lastIndexOf('/')) === dir).map(key => key.slice(dir.length + 1)));
  t.mock.method(fs, 'readlinkSync', () => change.link ?? 'interpreter');
  t.mock.method(fs, 'realpathSync', () => change.target ?? binary);
  t.mock.method(fs, 'createReadStream', file => {
    if (file === change.replaced) return Readable.from(['replacement']);
    if (file.endsWith('/interpreter')) return read(electron);
    return Readable.from(['fixture ASAR']);
  });
}

test('accepts the pinned Linux executable and matching archive', async t => {
  fixture(t);
  assert.equal(await verifyOrganizationPackage(root), binary);
});

for (const [description, change, reason] of [
  ['writable ancestor', { stats: { '/var/lib': { mode: 0o777 } } }, /ancestor/],
  ['linked parent', { nodes: { '/var': 'link' } }, /ancestor/],
  ['unsealed root', { stats: { [root]: { mode: 0o755 } } }, /Unsealed/],
  ['untrusted owner', { stats: { [binary]: { uid: 1000 } } }, /owned by root/],
  ['writable executable', { stats: { [binary]: { mode: 0o755 } } }, /Writable/],
  ['setuid executable', { stats: { [binary]: { mode: 0o4555 } } }, /set-id/],
  ['hardlink', { stats: { [binary]: { nlink: 2 } } }, /Unexpected package entry/],
  ['symlinked executable', { nodes: { [binary]: 'link' } }, /Invalid executable/],
  ['ambiguous executable', { nodes: { [root + '/Interpreter']: 'file' } }, /Expected one/],
  ['external link', { link: '../elsewhere' }, /External/],
  ['indirect escape', { target: root + '-other/executable' }, /External/],
  ['writable adjacent resource', { stats: { [root + '/resources/app.asar']: { mode: 0o664 } } }, /Writable/],
  ['replaced executable', { replaced: binary }, /Unexpected Electron/],
  ['different build', { replaced: 'dist/linux-unpacked/interpreter' }, /Build mismatch/],
  ['different archive', { replaced: root + '/resources/app.asar' }, /ASAR mismatch/],
]) {
  test('rejects ' + description, async t => {
    fixture(t, change);
    await assert.rejects(verifyOrganizationPackage(root), reason);
  });
}

test('rejects path syntax outside the single staging directory', async () => {
  for (const path of [root + '/..', root + '*', root + '"', '/tmp/app', '/var/lib/workstation-smoke.123']) {
    await assert.rejects(verifyOrganizationPackage(path), assert.AssertionError);
  }
});
