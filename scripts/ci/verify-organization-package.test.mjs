import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { verifyOrganizationPackage } from './verify-organization-package.mjs';

// Model the sealed tree and races without privilege or policy changes. Hash
// the actual pinned Linux x64 Electron binary through a read-only descriptor.
const root = '/var/lib/workstation-smoke.Abc123Def456';
const binary = root + '/interpreter';
const asar = root + '/resources/app.asar';
const bin = root + '/resources/oix/bin';
const simple = root + '/resources/simple-interface-runtime/node_modules';
const nextAlias = simple + '/.bin/next';
const nextTarget = simple + '/next/dist/bin/next';
const aliases = {
  [simple + '/.bin/baseline-browser-mapping']: '../baseline-browser-mapping/dist/cli.cjs',
  [simple + '/.bin/nanoid']: '../nanoid/bin/nanoid.cjs',
  [nextAlias]: '../next/dist/bin/next',
  [simple + '/.bin/semver']: '../semver/bin/semver.js',
};
const dist = 'dist/linux-unpacked';
const electron = createRequire(import.meta.url)('electron');
const open = fs.openSync;
const fstat = fs.fstatSync;

function fixture(t, change = {}) {
  const nodes = {
    '/': 'dir', '/var': 'dir', '/var/lib': 'dir', [root]: 'dir', [binary]: 'file',
    [root + '/resources']: 'dir', [asar]: 'file', [root + '/resources/oix']: 'dir',
    [bin]: 'dir', [bin + '/i']: 'link', [bin + '/interpreter']: 'file',
    dist: 'dir', [dist]: 'dir', [dist + '/resources']: 'dir',
    [dist + '/interpreter']: 'file', [dist + '/resources/app.asar']: 'file', ...change.nodes,
  };
  if (change.simple) {
    nodes[root + '/resources/simple-interface-runtime'] = 'dir';
    nodes[simple] = 'dir';
    nodes[simple + '/.bin'] = 'dir';
    for (const [alias, target] of Object.entries(aliases)) {
      nodes[alias] = 'link';
      const parts = target.slice(3).split('/');
      let parent = simple;
      for (const dir of parts.slice(0, -1)) {
        parent += '/' + dir;
        nodes[parent] = 'dir';
      }
      nodes[parent + '/' + parts.at(-1)] = 'file';
    }
    Object.assign(nodes, change.nodes);
    if (change.missing) delete nodes[change.missing];
  }
  const stat = file => ({
    uid: 0n, mode: 0o555n, nlink: 1n, size: 42n, dev: 1n, ino: 3n, ctimeNs: 1n, mtimeNs: 1n,
    isFile: () => nodes[file] === 'file', isDirectory: () => nodes[file] === 'dir',
    isSymbolicLink: () => nodes[file] === 'link', ...change.stats?.[file],
  });
  const seen = new Set();
  t.mock.method(fs, 'lstatSync', file => {
    if (seen.has(file) && change.rename === file) return { ...stat(file), ino: 9n };
    seen.add(file);
    return stat(file);
  });
  t.mock.method(fs, 'readdirSync', dir => {
    const entries = Object.keys(nodes).filter(key => key.slice(0, key.lastIndexOf('/')) === dir)
      .map(key => Buffer.from(key.slice(dir.length + 1)));
    if (change.badName && dir === root) entries.push(Buffer.from([0xff]));
    return entries;
  });
  t.mock.method(fs, 'readlinkSync', file =>
    Buffer.from(change.links?.[file] ?? aliases[file] ?? change.link ?? 'interpreter'));
  let current;
  let checks = 0;
  t.mock.method(fs, 'openSync', (file, flags) => {
    assert(flags & fs.constants.O_NOFOLLOW);
    assert(flags & fs.constants.O_NONBLOCK);
    assert.equal(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR), 0);
    current = file;
    checks = 0;
    const source = file === change.replaced ? 'README.md' :
      file.endsWith('/interpreter') ? electron : 'package.json';
    return open(source, flags);
  });
  t.mock.method(fs, 'fstatSync', (fd, options) => {
    assert(fstat(fd, options).isFile());
    checks++;
    if (checks === change.swap) return { ...stat(current), ino: 9n };
    return stat(current);
  });
}

test('accepts pinned Linux executable, matching archive and direct OIX alias', t => {
  fixture(t);
  assert.equal(verifyOrganizationPackage(root), binary);
});

test('accepts exact frozen Simple runtime links with directly walked CLI files', t => {
  fixture(t, { simple: true });
  assert.equal(verifyOrganizationPackage(root), binary);
});

for (const [reason, change, error = /Unexpected package link/] of [
  ['unknown tool', { nodes: { [simple + '/.bin/tool']: 'link' } }],
  ['alias in another directory', { nodes: { [simple + '/next/next']: 'link' } }],
  ['different approved CLI', { links: { [nextAlias]: '../semver/bin/semver.js' } }],
  ['normalized detour', { links: { [nextAlias]: '../next/dist/../dist/bin/next' } }],
  ['absolute target', { links: { [nextAlias]: nextTarget } }],
  ['external target', { links: { [nextAlias]: '../../../../../../tmp/next' } }],
  ['linked intermediate', { nodes: { [simple + '/next/dist']: 'link' } }],
  ['alias chain', { nodes: { [nextTarget]: 'link' } }],
  ['missing file', { missing: nextTarget }, /Invalid package alias target/],
  ['directory target', { nodes: { [nextTarget]: 'dir' } }, /Invalid package alias target/],
  ['non-executable file', { stats: { [nextTarget]: { mode: 0o444n } } }, /Invalid package alias target/],
  ['empty file', { stats: { [nextTarget]: { size: 0n } } }, /Invalid package alias target/],
  ['writable file', { stats: { [nextTarget]: { mode: 0o755n } } }, /Writable/],
  ['replaced target', { rename: nextTarget }, /identity changed/],
]) {
  test('refuses Simple ' + reason, t => {
    fixture(t, { simple: true, ...change });
    assert.throws(() => verifyOrganizationPackage(root), error);
  });
}

for (const [description, change, reason] of [
  ['writable ancestor', { stats: { '/var/lib': { mode: 0o777n } } }, /ancestor/],
  ['linked parent', { nodes: { '/var': 'link' } }, /ancestor/],
  ['unsealed root', { stats: { [root]: { mode: 0o755n } } }, /Unsealed/],
  ['untrusted owner', { stats: { [binary]: { uid: 1000n } } }, /owned by root/],
  ['writable executable', { stats: { [binary]: { mode: 0o755n } } }, /Writable/],
  ['setuid executable', { stats: { [binary]: { mode: 0o4555n } } }, /set-id/],
  ['hardlink', { stats: { [binary]: { nlink: 2n } } }, /Unexpected package entry/],
  ['symlinked executable', { nodes: { [binary]: 'link' } }, /Unexpected package link/],
  ['ambiguous executable', { nodes: { [root + '/Interpreter']: 'file' } }, /Expected one/],
  ['external link', { link: '../elsewhere' }, /Unexpected package link/],
  ['intermediate traversal', { link: '../bin/interpreter' }, /Unexpected package link/],
  ['alias chain', { nodes: { [bin + '/interpreter']: 'link' } }, /Unexpected package link/],
  ['unknown alias', { nodes: { [root + '/i']: 'link' } }, /Unexpected package link/],
  ['lossy filename', { badName: true }, /Invalid package filename/],
  ['non-UTF8 link', { link: Buffer.from([0xff]) }, /Unexpected package link/],
  ['writable adjacent resource', { stats: { [asar]: { mode: 0o664n } } }, /Writable/],
  ['linked build parent', { nodes: { [dist + '/resources']: 'link' } }, /Unexpected build parent/],
  ['linked build binary', { nodes: { [dist + '/interpreter']: 'link' } }, /regular package file/],
  ['file swap on open', { swap: 1 }, /identity changed/],
  ['file swap during hash', { swap: 2 }, /identity changed/],
  ['named binary replaced', { rename: binary }, /identity changed/],
  ['named build archive replaced', { rename: dist + '/resources/app.asar' }, /identity changed/],
  ['replaced executable bytes', { replaced: binary }, /Unexpected Electron/],
  ['different build', { replaced: dist + '/interpreter' }, /Build mismatch/],
  ['different archive', { replaced: asar }, /ASAR mismatch/],
]) {
  test('rejects ' + description, t => {
    fixture(t, change);
    assert.throws(() => verifyOrganizationPackage(root), reason);
  });
}

test('rejects path syntax outside the single staging directory', () => {
  for (const path of [root + '/..', root + '*', root + '"', '/tmp/app', '/var/lib/workstation-smoke.123']) {
    assert.throws(() => verifyOrganizationPackage(path), assert.AssertionError);
  }
});
