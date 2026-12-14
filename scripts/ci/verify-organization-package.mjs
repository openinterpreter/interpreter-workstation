// Read-only preflight for a disposable, sealed Linux package snapshot.
// Run unprivileged. Never load policy for an executable in the build checkout.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// electron-v42.11.16-linux-x64.zip (npm electron/checksums.json), entry "electron".
// Review against the pinned release archive when updating Electron.
const electronSha256 = '8590f40d1c8f135934df031fff50fcb77598e0a9659a0a6869893b3248900e79';

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function checkDirectory(dir) {
  const stat = fs.lstatSync(dir);
  assert(stat.isDirectory() && stat.uid === 0 && !(stat.mode & 0o022), 'Unsafe staging ancestor');
}

export async function verifyOrganizationPackage(root) {
  assert.match(root, /^\/var\/lib\/workstation-smoke\.[a-zA-Z0-9]{12}$/);
  for (const dir of ['/', '/var', '/var/lib', root]) checkDirectory(dir);
  assert(!(fs.lstatSync(root).mode & 0o222), 'Unsealed package directory');
  const entries = fs.readdirSync(root);
  const names = ['Interpreter', 'interpreter'].filter(name => entries.includes(name));
  assert.equal(names.length, 1, 'Expected one packaged executable');
  const binary = path.join(root, names[0]);
  const asar = path.join(root, 'resources/app.asar');

  // A writable adjacent library or resource would defeat a binary-only check.
  // The packaged OIX alias is a relative symlink to its sibling, not an escape.
  function walk(dir) {
    for (const entry of fs.readdirSync(dir)) {
      const file = path.join(dir, entry);
      const stat = fs.lstatSync(file);
      assert.equal(stat.uid, 0, 'Package entry not owned by root');
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(file);
        assert(!path.isAbsolute(target) && path.resolve(dir, target).startsWith(root + '/') &&
          fs.realpathSync(file).startsWith(root + '/'), 'External package link');
        continue;
      }
      assert(!(stat.mode & 0o6222), 'Writable or set-id package entry');
      if (stat.isDirectory()) walk(file);
      else assert(stat.isFile() && stat.nlink === 1, 'Unexpected package entry');
    }
  }
  walk(root);
  checkDirectory(path.join(root, 'resources'));
  const executable = fs.lstatSync(binary);
  const archive = fs.lstatSync(asar);
  assert(executable.isFile() && (executable.mode & 0o001), 'Invalid executable');
  assert(archive.isFile() && archive.size > 0, 'Missing packaged renderer');
  assert.equal(await digest(binary), electronSha256, 'Unexpected Electron executable');
  assert.equal(await digest(path.join('dist/linux-unpacked', names[0])), electronSha256, 'Build mismatch');
  assert.equal(await digest(asar), await digest('dist/linux-unpacked/resources/app.asar'), 'ASAR mismatch');
  return binary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(await verifyOrganizationPackage(process.argv[2]));
}
