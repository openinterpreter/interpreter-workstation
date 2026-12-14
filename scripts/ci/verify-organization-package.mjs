// Read-only, unprivileged preflight. The caller must exclusively retain the
// root-owned, read-only snapshot from staging through teardown. The writable
// build tree is a comparison input only, never a launch or policy target.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// electron-v42.11.16-linux-x64.zip (npm electron/checksums.json), entry "electron".
// Review against the pinned release archive when updating Electron.
const electronSha256 = '8590f40d1c8f135934df031fff50fcb77598e0a9659a0a6869893b3248900e79';
const lstat = file => fs.lstatSync(file, { bigint: true });

function unchanged(before, after) {
  for (const key of ['dev', 'ino', 'mode', 'uid', 'nlink', 'size', 'mtimeNs', 'ctimeNs']) {
    assert.equal(after[key], before[key], 'Package identity changed');
  }
}

function digest(file, stat) {
  assert(stat.isFile() && stat.nlink === 1n && stat.size > 0n, 'Expected regular package file');
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    unchanged(stat, fs.fstatSync(fd, { bigint: true }));
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let count;
    while ((count = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, count));
    unchanged(stat, fs.fstatSync(fd, { bigint: true }));
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function names(dir) {
  return fs.readdirSync(dir, { encoding: 'buffer' }).map(raw => {
    const name = raw.toString('utf8');
    assert(raw.equals(Buffer.from(name)), 'Invalid package filename');
    return name;
  });
}

export function verifyOrganizationPackage(root) {
  assert.match(root, /^\/var\/lib\/workstation-smoke\.[a-zA-Z0-9]{12}$/);
  const observed = new Map();
  function record(file) {
    const stat = lstat(file);
    observed.set(file, stat);
    return stat;
  }
  for (const dir of ['/', '/var', '/var/lib', root]) {
    const stat = record(dir);
    assert(stat.isDirectory() && stat.uid === 0n && !(stat.mode & 0o022n), 'Unsafe staging ancestor');
  }
  assert(!(observed.get(root).mode & 0o222n), 'Unsealed package directory');
  const entries = names(root);
  const candidates = ['Interpreter', 'interpreter'].filter(name => entries.includes(name));
  assert.equal(candidates.length, 1, 'Expected one packaged executable');
  const binary = path.join(root, candidates[0]);
  const asar = path.join(root, 'resources/app.asar');

  // Only the single-component sibling alias created by afterPack.cjs is valid.
  // No arbitrary link resolution, normalization, or external path traversal.
  function walk(dir, files) {
    for (const entry of files) {
      const file = path.join(dir, entry);
      const stat = record(file);
      assert.equal(stat.uid, 0n, 'Package entry not owned by root');
      if (stat.isSymbolicLink()) {
        assert(file === path.join(root, 'resources/oix/bin/i') &&
          fs.readlinkSync(file, { encoding: 'buffer' }).equals(Buffer.from('interpreter')) &&
          lstat(path.join(dir, 'interpreter')).isFile(), 'Unexpected package link');
        continue;
      }
      assert(!(stat.mode & 0o6222n), 'Writable or set-id package entry');
      if (stat.isDirectory()) walk(file, names(file));
      else assert(stat.isFile() && stat.nlink === 1n, 'Unexpected package entry');
    }
  }
  walk(root, entries);
  assert(observed.get(binary).mode & 0o001n, 'Invalid executable');
  assert(observed.get(asar)?.isFile(), 'Missing packaged renderer');

  const dist = 'dist/linux-unpacked';
  for (const dir of ['dist', dist, dist + '/resources']) {
    assert(record(dir).isDirectory(), 'Unexpected build parent');
  }
  const builtBinary = path.join(dist, candidates[0]);
  const builtAsar = dist + '/resources/app.asar';
  record(builtBinary);
  record(builtAsar);
  const hash = file => digest(file, observed.get(file));
  assert.equal(hash(binary), electronSha256, 'Unexpected Electron executable');
  assert.equal(hash(builtBinary), electronSha256, 'Build mismatch');
  assert.equal(hash(asar), hash(builtAsar), 'ASAR mismatch');
  for (const [file, stat] of observed) unchanged(stat, lstat(file));
  return binary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(verifyOrganizationPackage(process.argv[2]));
}
