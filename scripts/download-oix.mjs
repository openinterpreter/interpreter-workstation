#!/usr/bin/env node
/**
 * Downloads the public OIX runtime package from GitHub releases.
 *
 * Usage:
 *   node scripts/download-oix.mjs [--current-platform]
 *   node scripts/download-oix.mjs --platform darwin-x64
 *   node scripts/download-oix.mjs --current-platform --break-lock   (remove an existing lock first)
 *   node scripts/download-oix.mjs --verify [--current-platform | --platform <key>] [--oix-dir <dir>]
 *   node scripts/download-oix.mjs <version> --allow-unpinned [--platform <key>]   (local only; refused in CI)
 *
 * Each resources/oix/<platform>/ directory carries its own provenance record
 * (oix-provenance.json), written only after the archive matched the committed
 * digest in RUNTIME_PIN and was extracted into fresh staging. A platform
 * directory is current only when its own record matches the pin and every file
 * on disk hashes to the recorded digest (executables also keep their mode).
 * resources/oix/VERSION is a derived summary and is never trusted. The script
 * writes only to this checkout's resources/oix and refuses host-managed
 * release trees (see hostManagedReason).
 */

import { execFileSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
export const OIX_DIR_NAME = 'oix';
const OIX_DIR = path.join(ROOT, 'resources', OIX_DIR_NAME);
const SCHEMAS_DIR = path.join(ROOT, 'server', 'handlers', 'codex-generated-types');
export const OIX_REPO = 'openinterpreter/openinterpreter';

/**
 * The single source of truth for the bundled runtime: the release tag and the
 * sha256 of each target's open-interpreter-package-<target>.tar.gz. A pin bump
 * changes this block only. The digests for rust-v0.0.70 were copied from that
 * release's published codex-package_SHA256SUMS asset (manifest sha256
 * bd36803fdd1c42b02b0dae3b5b91522ccca14d9aee056386b45aecbf2fe2a13e).
 */
export const RUNTIME_PIN = Object.freeze({
  version: 'rust-v0.0.70',
  archiveSha256: Object.freeze({
    'darwin-arm64': 'e1ceb6f579753a4c1371140fe4d0e1d37895c153042a6230f196a58cc44b8d34',
    'darwin-x64': 'fb1ae982b8bb1d821a7be2c4569388bd15bfdf785394b072e049a08036ea53d0',
    'linux-arm64': '42fc27ee3a8b43dc857627199a692e97a330957c9442834276d534ea8fbeb2ee',
    'linux-x64': '4bd5a6d01c8ac819e1d71ed74d14da95c673afa194ccbdaa5ac659fd63f45ee3',
    'win32-arm64': '665e5ee08eb618d7c443403d2b4f3448c8739d2668159609b030acdf9fc0232a',
    'win32-x64': '7b9c5d75f74f743b824822c695545ba6bad99ccf0daf128bf057209dbafb36ac',
  }),
});
export const PINNED_VERSION = RUNTIME_PIN.version;
export const PROVENANCE_FILE = 'oix-provenance.json';
export const PROVENANCE_SCHEMA = 1;
const PACKAGE_ENTRIES = ['bin', 'codex-package.json', 'codex-path', 'codex-resources'];
const IGNORED_FILE_NAMES = new Set([PROVENANCE_FILE, '.DS_Store']);

const PLATFORMS = {
  'darwin-arm64': {
    target: 'aarch64-apple-darwin',
    interpreterPath: 'bin/interpreter',
  },
  'darwin-x64': {
    target: 'x86_64-apple-darwin',
    interpreterPath: 'bin/interpreter',
  },
  'linux-arm64': {
    target: 'aarch64-unknown-linux-musl',
    interpreterPath: 'bin/interpreter',
  },
  'linux-x64': {
    target: 'x86_64-unknown-linux-musl',
    interpreterPath: 'bin/interpreter',
  },
  'win32-arm64': {
    target: 'aarch64-pc-windows-msvc',
    interpreterPath: 'bin/interpreter.exe',
  },
  'win32-x64': {
    target: 'x86_64-pc-windows-msvc',
    interpreterPath: 'bin/interpreter.exe',
  },
};

export const OIX_PLATFORMS = PLATFORMS;
export const PLATFORM_KEYS = Object.keys(OIX_PLATFORMS);

export function getArchiveConfig(platform) {
  const config = OIX_PLATFORMS[platform];
  if (!config) {
    return undefined;
  }

  const asset = `open-interpreter-package-${config.target}.tar.gz`;
  return {
    ...config,
    asset,
    checksumAsset: 'codex-package_SHA256SUMS',
  };
}

export function getPlatformKey(platform = process.platform, arch = process.arch) {
  const osPlatform = platform === 'win32' ? 'win32' : platform;
  return `${osPlatform}-${arch}`;
}

export function getDownloadUrl(version, asset) {
  return `https://github.com/${OIX_REPO}/releases/download/${version}/${asset}`;
}

export function isSameResolvedPath(entryPath, argvPath, pathApi = path) {
  return Boolean(argvPath)
    && pathApi.resolve(entryPath) === pathApi.resolve(argvPath);
}

export function isCliEntryPoint(importMetaUrl, argvPath = process.argv[1]) {
  return isSameResolvedPath(fileURLToPath(importMetaUrl), argvPath);
}

export function parseArgs(args) {
  const currentPlatformOnly = args.includes('--current-platform');
  const verify = args.includes('--verify');
  const allowUnpinned = args.includes('--allow-unpinned');
  const breakLock = args.includes('--break-lock');
  const platformIndex = args.indexOf('--platform');
  const requestedPlatform = platformIndex !== -1 ? args[platformIndex + 1] : undefined;
  const oixDirIndex = args.indexOf('--oix-dir');
  const oixDir = oixDirIndex !== -1 ? args[oixDirIndex + 1] : undefined;
  const version = args.find((arg, index) => !arg.startsWith('--')
    && args[index - 1] !== '--platform' && args[index - 1] !== '--oix-dir') || PINNED_VERSION;

  return { version, currentPlatformOnly, requestedPlatform, verify, allowUnpinned, oixDir, breakLock };
}

export function getPlatformsToDownload({
  currentPlatformOnly = false,
  requestedPlatform,
  currentPlatformKey = getPlatformKey(),
} = {}) {
  if (requestedPlatform) {
    if (!PLATFORM_KEYS.includes(requestedPlatform)) {
      throw new Error(`No OIX runtime available for platform: ${requestedPlatform}`);
    }
    return [requestedPlatform];
  }

  if (currentPlatformOnly) {
    if (!PLATFORM_KEYS.includes(currentPlatformKey)) {
      throw new Error(`No OIX runtime available for platform: ${currentPlatformKey}`);
    }
    return [currentPlatformKey];
  }

  return [...PLATFORM_KEYS];
}

function hasGhWithAuth() {
  try {
    execFileSync('gh', ['auth', 'status'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/** Default network fetch: one release asset into destinationDir/<asset>. */
export function downloadReleaseAsset(version, asset, destinationDir) {
  if (hasGhWithAuth()) {
    execFileSync('gh', ['release', 'download', version, '--repo', OIX_REPO, '--pattern', asset, '--dir', destinationDir], {
      stdio: 'pipe',
    });
    return;
  }

  const downloadUrl = getDownloadUrl(version, asset);
  const destinationPath = path.join(destinationDir, asset);
  execFileSync('curl', ['-L', '--fail', '-o', destinationPath, downloadUrl], { stdio: 'pipe' });
}

const hashMemo = new Map();

/** sha256 of a file, read straight from disk. */
export function fileSha256Uncached(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * sha256 of a file, memoised within this process on (device, inode, size,
 * mtime, ctime) so a run hashes each unchanged file once, also across the
 * rename that swaps a staged directory into place.
 */
export function fileSha256(filePath, { stat: statFile = fs.statSync } = {}) {
  const resolved = path.resolve(filePath);
  const stat = statFile(resolved, { bigint: true });
  // Weak file IDs (inode 0 on FAT/exFAT, some SMB/FUSE mounts) are never cached.
  if (typeof stat.ino !== 'bigint' || stat.ino <= 0n) {
    return fileSha256Uncached(resolved);
  }
  const key = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('\0');
  const cached = hashMemo.get(key);
  if (cached) return cached;
  const digest = fileSha256Uncached(resolved);
  hashMemo.set(key, digest);
  return digest;
}

function manifestDigest(checksumPath, assetName) {
  const checksumLine = fs.readFileSync(checksumPath, 'utf8')
    .split(/\r?\n/)
    .find((line) => line.trim().endsWith(` ${assetName}`));
  if (!checksumLine) {
    throw new Error(`No checksum found for ${assetName} in ${path.basename(checksumPath)}`);
  }
  return checksumLine.trim().split(/\s+/)[0];
}

/**
 * The committed archive digest for (version, platform), or null when the
 * version is not the pinned one. A pinned version without a digest for the
 * platform is an error: the pin is incomplete.
 */
export function pinnedArchiveSha256(version, platform, pin = RUNTIME_PIN) {
  if (version !== pin.version) {
    return null;
  }
  const digest = pin.archiveSha256?.[platform];
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`No committed archive sha256 for ${platform} at ${version}`);
  }
  return digest;
}

/**
 * Digest every file below dir as a { 'relative/posix/path': sha256 } map.
 * Symlinks are recorded by target, never followed. The provenance record
 * itself is excluded.
 */
export function hashTree(dir) {
  const files = {};
  const walk = (current, prefix) => {
    const entries = fs.readdirSync(current, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = path.join(current, entry.name);
      if (!prefix && IGNORED_FILE_NAMES.has(entry.name)) continue;
      if (entry.name === '.DS_Store') continue;
      if (entry.isSymbolicLink()) {
        files[relativePath] = `symlink:${fs.readlinkSync(fullPath)}`;
      } else if (entry.isDirectory()) {
        walk(fullPath, relativePath);
      } else if (entry.isFile()) {
        files[relativePath] = fileSha256(fullPath);
      } else {
        files[relativePath] = 'unsupported-file-type';
      }
    }
  };
  walk(dir, '');
  return files;
}

/** Which installed files are executables: mode bits on POSIX targets, .exe on Windows. */
function listExecutables(installDir, platform, files) {
  return Object.keys(files)
    .filter((file) => !files[file].startsWith('symlink:'))
    .filter((file) => (platform.startsWith('win32')
      ? file.toLowerCase().endsWith('.exe')
      : (fs.statSync(path.join(installDir, file)).mode & 0o111) !== 0))
    .sort();
}

/**
 * POSIX only: Windows reports no meaningful execute bits (files read as
 * 0o666), so neither a win32 target nor a Windows host checks modes.
 */
export function checkExecutableModes(platformDir, platform, executables, hostPlatform = process.platform) {
  if (platform.startsWith('win32') || hostPlatform === 'win32') {
    return null;
  }
  for (const file of executables) {
    if ((fs.statSync(path.join(platformDir, file)).mode & 0o111) === 0) {
      return `${file} is not executable`;
    }
  }
  return null;
}

function readProvenance(platformDir) {
  const recordPath = path.join(platformDir, PROVENANCE_FILE);
  if (!fs.existsSync(recordPath)) {
    return { error: 'no provenance record' };
  }
  try {
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      return { error: 'unreadable provenance record' };
    }
    return { record };
  } catch {
    return { error: 'unreadable provenance record' };
  }
}

function differingKeys(left, right) {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter((key) => left[key] !== right[key])
    .sort();
}

/**
 * Decide from one platform directory alone whether it holds the runtime for
 * `version`. `depth: 'full'` compares the whole file tree with the record;
 * `depth: 'executables'` (the typecheck path) hashes only the recorded
 * executables and package metadata. Both check the executable bits.
 * Returns { status: 'current' | 'missing' | 'stale', reason, record }.
 */
export function inspectPlatformDir({
  platformDir,
  platform,
  version = PINNED_VERSION,
  pin = RUNTIME_PIN,
  depth = 'full',
}) {
  const config = getArchiveConfig(platform);
  if (!config) {
    throw new Error(`No OIX runtime available for platform: ${platform}`);
  }
  if (!fs.existsSync(platformDir)) {
    return { status: 'missing', reason: 'platform directory missing' };
  }
  const { record, error } = readProvenance(platformDir);
  if (error) {
    return { status: 'stale', reason: error };
  }
  const stale = (reason) => ({ status: 'stale', reason, record });
  if (record.schema !== PROVENANCE_SCHEMA) return stale(`provenance schema ${record.schema}`);
  if (record.version !== version) return stale(`recorded version ${record.version}, want ${version}`);
  if (record.platform !== platform) return stale(`recorded platform ${record.platform}`);
  if (record.target !== config.target) return stale(`recorded target ${record.target}`);
  if (record.archive !== config.asset) return stale(`recorded archive ${record.archive}`);
  const expectedArchive = pinnedArchiveSha256(version, platform, pin);
  if (expectedArchive !== null && record.archiveSha256 !== expectedArchive) {
    return stale(`recorded archive sha256 ${record.archiveSha256} is not the committed ${expectedArchive}`);
  }
  if (expectedArchive === null && record.pinned !== false) {
    return stale('record claims a pin that is not committed');
  }
  if (!record.files || typeof record.files !== 'object' || !Array.isArray(record.executables)) {
    return stale('record has no file digests');
  }
  if (!record.executables.includes(config.interpreterPath) || !record.files['codex-package.json']) {
    return stale('record lacks the interpreter or package metadata');
  }
  try {
    if (depth === 'full') {
      const changed = differingKeys(hashTree(platformDir), record.files);
      if (changed.length > 0) {
        return stale(`files differ from record: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', ...' : ''}`);
      }
    } else {
      for (const file of [...record.executables, 'codex-package.json']) {
        const fullPath = path.join(platformDir, file);
        if (!fs.existsSync(fullPath) || fileSha256(fullPath) !== record.files[file]) {
          return stale(`files differ from record: ${file}`);
        }
      }
    }
    const modeProblem = checkExecutableModes(platformDir, platform, record.executables);
    if (modeProblem) return stale(modeProblem);
  } catch {
    return stale('platform directory unreadable');
  }
  return { status: 'current', reason: 'record and files match', record };
}

export function inspectPlatform({ oixDir, platform, version = PINNED_VERSION, pin = RUNTIME_PIN, depth = 'full' }) {
  return inspectPlatformDir({ platformDir: path.join(oixDir, platform), platform, version, pin, depth });
}

/**
 * Ancestors of oixDir (itself included) whose folder name is
 * `workstation-release-*`. Works with either separator through pathApi.
 */
export function releaseAncestors(oixDir, pathApi = path) {
  const found = [];
  let dir = pathApi.resolve(oixDir);
  for (;;) {
    if (pathApi.basename(dir).startsWith('workstation-release-')) found.push(dir);
    const parent = pathApi.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}

function findFileNamed(dir, name, depth = 4) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.name === name && !entry.isDirectory()) return fullPath;
    if (entry.isDirectory() && !entry.isSymbolicLink() && depth > 0) {
      const nested = findFileNamed(fullPath, name, depth - 1);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Non-null when oixDir is part of an installed fleet release (selected or
 * rollback) or holds a runtime replaced by hand. Such trees are never
 * modified by this script and are not compared with the pin.
 *
 * Refused: a parent folder named `workstation-release-*` that contains
 * `.blue-workstation-revision` (where Blue's host-switch selects releases),
 * or a `SOURCE-BUILT-RUNTIME.txt` note in resources/oix or under any of its
 * platform directories. Not refused: Blue host-prepare's staging copy
 * (`.workstation-stage-<rev>.XXXX/extracted/workstation`, revision marker only) and
 * the starter-kit install (`<root>/workstation` with the revision and
 * archive markers), both of which run download:oix before the tree is used.
 */
export function hostManagedReason(oixDir) {
  for (const dir of releaseAncestors(oixDir)) {
    const marker = path.join(dir, '.blue-workstation-revision');
    if (fs.existsSync(marker)) {
      return `installed host release (${marker})`;
    }
  }
  const note = findFileNamed(oixDir, 'SOURCE-BUILT-RUNTIME.txt');
  if (note) {
    return `runtime replaced by hand (${note})`;
  }
  return null;
}

function refuseHostManaged(oixDir, action) {
  const reason = hostManagedReason(oixDir);
  if (reason) {
    throw new Error(`Refusing to ${action}: host-managed runtime, ${reason}. This tree is not modified; use --verify to read it.`);
  }
}

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * renameSync that retries briefly on Windows, where antivirus or the indexer
 * can hold a just-written file and make a rename fail with EPERM/EBUSY.
 */
export function renameWithRetry(from, to, { hostPlatform = process.platform, rename = fs.renameSync, attempts = 10 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      if (hostPlatform !== 'win32' || attempt >= attempts || !TRANSIENT_RENAME_CODES.has(error?.code)) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * attempt);
    }
  }
}

function writeFileAtomic(filePath, contents) {
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, contents);
  renameWithRetry(tmpPath, filePath);
}

export const LOCK_FILE = '.download-oix.lock';

function describeLock(lockPath) {
  try {
    const holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return `pid ${holder.pid} on ${holder.host}, started ${holder.started}`;
  } catch {
    return 'unreadable lock';
  }
}

/** Lock presence for --verify (read only). */
export function readOixLock(oixDir) {
  const lockPath = path.join(oixDir, LOCK_FILE);
  return fs.existsSync(lockPath) ? { path: lockPath, holder: describeLock(lockPath) } : null;
}

/**
 * Exclusive per-output-root lock, fail closed. An existing lock is never
 * taken over automatically, whatever its pid: the run stops and names it.
 * `breakLock` (the --break-lock flag) removes it, deliberately and loudly.
 * The returned release() removes the lock only while this run holds it;
 * holds()/assertHeld() check that before every mutation of shared state.
 */
export function acquireOixLock(oixDir, { breakLock = false, log = console.log } = {}) {
  const lockPath = path.join(oixDir, LOCK_FILE);
  const body = JSON.stringify({
    pid: process.pid, host: os.hostname(), started: new Date().toISOString(), run: randomBytes(8).toString('hex'),
  });
  if (breakLock && fs.existsSync(lockPath)) {
    log(`WARNING: --break-lock: removing ${lockPath} (${describeLock(lockPath)})`);
    fs.rmSync(lockPath, { force: true });
  }
  try {
    fs.writeFileSync(lockPath, body, { flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    throw new Error(
      `download-oix lock ${lockPath} exists (${describeLock(lockPath)}). Another run may be active, or a run was killed. `
      + 'Confirm no download-oix run is active for this checkout, then delete the lock file or rerun with --break-lock.',
    );
  }
  const holds = () => {
    try {
      return fs.readFileSync(lockPath, 'utf8') === body;
    } catch {
      return false;
    }
  };
  const release = () => {
    if (holds()) fs.rmSync(lockPath, { force: true });
  };
  release.holds = holds;
  release.assertHeld = () => {
    if (!holds()) {
      throw new Error(`Lost ${lockPath} (it was broken or replaced); stopping without changing shared state.`);
    }
  };
  return release;
}

const PREVIOUS_MARK = '.previous-';

/** Previous copies of a platform directory left by an interrupted swap, newest first. */
export function previousCopies(oixDir, platform) {
  let names;
  try {
    names = fs.readdirSync(oixDir);
  } catch {
    return [];
  }
  const stamp = (name) => Number(name.slice(`${platform}${PREVIOUS_MARK}`.length).split('-')[0]) || 0;
  return names
    .filter((name) => name.startsWith(`${platform}${PREVIOUS_MARK}`))
    .sort((a, b) => stamp(b) - stamp(a) || (a < b ? 1 : -1))
    .map((name) => path.join(oixDir, name));
}

/**
 * Run under the lock before any cleanup. Targets are only ever placed by an
 * atomic rename, so a present target is whole. If the target is absent and a
 * previous copy exists, the newest copy is restored first. Previous copies
 * are removed only once the target verifies as current.
 */
export function reconcilePrevious({
  oixDir, platform, version = PINNED_VERSION, pin = RUNTIME_PIN, log = console.log, assertHeld = () => {},
}) {
  const copies = previousCopies(oixDir, platform);
  if (copies.length === 0) return;
  assertHeld();
  const platformDir = path.join(oixDir, platform);
  if (!fs.existsSync(platformDir)) {
    log(`restore ${platform}: previous directory from an interrupted swap (${copies[0]})`);
    renameWithRetry(copies[0], platformDir);
  }
  removePreviousIfCurrent({ oixDir, platform, version, pin, assertHeld });
}

function removePreviousIfCurrent({ oixDir, platform, version, pin, assertHeld = () => {} }) {
  const copies = previousCopies(oixDir, platform);
  if (copies.length === 0) return;
  if (inspectPlatform({ oixDir, platform, version, pin, depth: 'full' }).status !== 'current') return;
  assertHeld();
  for (const copy of copies) {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

/**
 * Fetch, verify and extract one platform into fresh per-run staging, write
 * and check its provenance record there, then swap it in: the previous
 * directory is renamed to `<platform>.previous-<time>-<pid>` beside the target
 * (outside staging, never touched by staging cleanup), the staged one renamed
 * into place and verified, and only then the previous copy removed. Any
 * failure before the swap leaves the previous directory exactly as it was; a
 * failed promotion restores it; if the restore fails too, the previous copy
 * is left in place and the error names it.
 */
export function installPlatform({
  oixDir,
  platform,
  version = PINNED_VERSION,
  pin = RUNTIME_PIN,
  fetchAsset = downloadReleaseAsset,
  rename = fs.renameSync,
  assertHeld = () => {},
  stagingBase = path.join(oixDir, '.tmp', randomBytes(8).toString('hex')),
}) {
  const config = getArchiveConfig(platform);
  if (!config) {
    throw new Error(`No OIX runtime available for platform: ${platform}`);
  }
  const move = (from, to) => renameWithRetry(from, to, { rename });
  const expectedArchive = pinnedArchiveSha256(version, platform, pin);
  const platformDir = path.join(oixDir, platform);
  const stagingRoot = path.join(stagingBase, platform);
  const downloadDir = path.join(stagingRoot, 'download');
  const extractDir = path.join(stagingRoot, 'extract');
  const installDir = path.join(stagingRoot, 'install');
  const previousDir = path.join(oixDir, `${platform}${PREVIOUS_MARK}${Date.now()}-${process.pid}`);

  fs.mkdirSync(downloadDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });

  try {
    fetchAsset(version, config.asset, downloadDir);
    fetchAsset(version, config.checksumAsset, downloadDir);
    const assetPath = path.join(downloadDir, config.asset);
    const actual = fileSha256Uncached(assetPath);
    if (expectedArchive !== null && actual !== expectedArchive) {
      throw new Error(
        `Archive ${config.asset} sha256 ${actual} does not match the committed pin ${expectedArchive} for ${version}`,
      );
    }
    const listed = manifestDigest(path.join(downloadDir, config.checksumAsset), config.asset);
    if (actual !== listed) {
      throw new Error(`Checksum mismatch for ${config.asset}: expected ${listed}, got ${actual}`);
    }

    execFileSync('tar', ['-xzf', assetPath, '-C', extractDir], { stdio: 'pipe' });
    for (const entry of PACKAGE_ENTRIES) {
      const extractedPath = path.join(extractDir, entry);
      if (!fs.existsSync(extractedPath)) {
        throw new Error(`OIX package entry not found after extraction: ${entry}`);
      }
      renameWithRetry(extractedPath, path.join(installDir, entry));
    }
    if (!fs.existsSync(path.join(installDir, config.interpreterPath))) {
      throw new Error(`OIX interpreter not found after extraction: ${config.interpreterPath}`);
    }
    if (!platform.startsWith('win32')) {
      for (const relativePath of [
        config.interpreterPath,
        'bin/i',
        'bin/codex-code-mode-host',
        'codex-path/rg',
        'codex-resources/zsh/bin/zsh',
        'codex-resources/bwrap',
      ]) {
        const executablePath = path.join(installDir, relativePath);
        if (fs.existsSync(executablePath)) {
          fs.chmodSync(executablePath, 0o755);
        }
      }
    }

    const files = hashTree(installDir);
    const record = {
      schema: PROVENANCE_SCHEMA,
      version,
      platform,
      target: config.target,
      archive: config.asset,
      archiveSha256: actual,
      pinned: expectedArchive !== null,
      executables: listExecutables(installDir, platform, files),
      files,
    };
    writeFileAtomic(path.join(installDir, PROVENANCE_FILE), `${JSON.stringify(record, null, 2)}\n`);
    const staged = inspectPlatformDir({ platformDir: installDir, platform, version, pin, depth: 'full' });
    if (staged.status !== 'current') {
      throw new Error(`OIX ${platform} did not verify in staging: ${staged.reason}`);
    }

    assertHeld();
    const hadPrevious = fs.existsSync(platformDir);
    if (hadPrevious) {
      move(platformDir, previousDir);
    }
    const restorePrevious = (cause) => {
      if (!hadPrevious) return cause;
      try {
        move(previousDir, platformDir);
        return cause;
      } catch {
        return new Error(
          `OIX ${platform} swap failed (${cause.message}) and the previous directory could not be restored; it is kept at ${previousDir}`,
        );
      }
    };
    try {
      move(installDir, platformDir);
    } catch (error) {
      throw restorePrevious(error);
    }
    const placed = inspectPlatformDir({ platformDir, platform, version, pin, depth: 'full' });
    if (placed.status !== 'current') {
      move(platformDir, path.join(stagingRoot, 'rejected'));
      throw restorePrevious(new Error(`OIX ${platform} did not verify after the swap: ${placed.reason}`));
    }
    if (hadPrevious) {
      fs.rmSync(previousDir, { recursive: true, force: true });
    }
    return record;
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

/**
 * Bring each requested platform directory to `version`. Current directories
 * are left alone (no fetch); any other is replaced through installPlatform.
 * The global VERSION file is rewritten from the result, and removed on
 * failure while this run still holds the lock. Refuses host-managed trees,
 * and fails closed on an existing lock unless breakLock is given.
 */
export function syncRuntime({
  oixDir,
  version = PINNED_VERSION,
  platforms,
  pin = RUNTIME_PIN,
  fetchAsset = downloadReleaseAsset,
  allowUnpinned = false,
  env = process.env,
  log = console.log,
  rename = fs.renameSync,
  breakLock = false,
}) {
  if (version !== pin.version) {
    if (!allowUnpinned) {
      throw new Error(
        `No committed archive digests for ${version} (pinned: ${pin.version}). Pass --allow-unpinned for a local experiment.`,
      );
    }
    if (env.CI === 'true' || env.CI === '1') {
      throw new Error('--allow-unpinned is local-only and refused in CI');
    }
  }
  refuseHostManaged(oixDir, 'download the OIX runtime');
  fs.mkdirSync(oixDir, { recursive: true });
  const release = acquireOixLock(oixDir, { breakLock, log });
  const { assertHeld } = release;
  const tmpRoot = path.join(oixDir, '.tmp');
  const stagingBase = path.join(tmpRoot, randomBytes(8).toString('hex'));
  const onSignal = (signal) => {
    release();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const versionFilePath = path.join(oixDir, 'VERSION');
  const fetched = [];
  const current = [];
  try {
    // Restore any previous copy left by an interrupted swap before cleanup.
    for (const platform of platforms) {
      reconcilePrevious({ oixDir, platform, version, pin, log, assertHeld });
    }
    // Only the lock holder clears staging left by dead runs.
    assertHeld();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    for (const platform of platforms) {
      const before = inspectPlatform({ oixDir, platform, version, pin, depth: 'full' });
      if (before.status === 'current') {
        log(`ok ${platform}: current (${version})`);
        current.push(platform);
        continue;
      }
      if (before.status === 'stale') {
        log(`refresh ${platform}: ${before.reason}`);
      }
      const config = getArchiveConfig(platform);
      log(`download ${platform}: ${config.asset}...`);
      assertHeld();
      installPlatform({ oixDir, platform, version, pin, fetchAsset, rename, assertHeld, stagingBase });
      removePreviousIfCurrent({ oixDir, platform, version, pin, assertHeld });
      log(`ok ${platform}: done`);
      fetched.push(platform);
    }
    assertHeld();
    writeFileAtomic(versionFilePath, version);
  } catch (error) {
    // Shared markers are touched only while this run still holds the lock.
    if (release.holds()) fs.rmSync(versionFilePath, { force: true });
    throw error;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    // Run-local cleanup only.
    fs.rmSync(stagingBase, { recursive: true, force: true });
    try {
      fs.rmdirSync(tmpRoot);
    } catch {
      // not empty (another run's staging) or already gone
    }
    release();
  }
  return { fetched, current };
}

/**
 * Read-only check for hosts and CI: inspect each platform directory against
 * the committed pin. No network, no writes. Host-managed trees and packaged
 * (possibly signed) output are reported as not comparable.
 * Returns { ok, comparable, note, reports }.
 */
export function verifyRuntime({ oixDir, platforms, pin = RUNTIME_PIN }) {
  if (fs.existsSync(path.join(oixDir, PROVENANCE_FILE))) {
    const { record } = readProvenance(oixDir);
    const signed = !record?.platform || !String(record.platform).startsWith('linux');
    return {
      ok: false,
      comparable: false,
      note: `${signed ? 'signed' : 'packaged'} output: not comparable to archive digests (the record describes the bytes before packaging${signed ? ' and signing; check the code signature instead' : ''})`,
      reports: [],
    };
  }
  const hostManaged = hostManagedReason(oixDir);
  if (hostManaged) {
    return { ok: false, comparable: false, note: `host-managed runtime: not compared with the pin (${hostManaged})`, reports: [] };
  }
  const selected = platforms
    ?? PLATFORM_KEYS.filter((platform) => fs.existsSync(path.join(oixDir, platform)));
  const reports = selected.map((platform) => ({
    platform,
    ...inspectPlatform({ oixDir, platform, version: pin.version, pin, depth: 'full' }),
  }));
  const leftovers = (platforms ?? PLATFORM_KEYS).flatMap((platform) => previousCopies(oixDir, platform));
  return {
    ok: reports.length > 0 && leftovers.length === 0 && reports.every((report) => report.status === 'current'),
    comparable: true,
    note: null,
    reports,
    leftovers,
    lock: readOixLock(oixDir),
  };
}

export function formatVerifyReport({ ok, note, reports, leftovers = [], lock = null }) {
  const lines = [];
  if (lock) {
    lines.push(`download-oix lock present: ${lock.path} (${lock.holder})`);
  }
  for (const leftover of leftovers) {
    lines.push(`leftover previous copy from an interrupted swap: ${leftover}`);
  }
  if (note) {
    lines.push(note);
  } else if (reports.length === 0) {
    lines.push('no OIX platform directory present');
  }
  for (const report of reports) {
    const record = report.record;
    lines.push(`${report.platform} ${report.status}: ${report.reason}`);
    if (record) {
      lines.push(`  version ${record.version} target ${record.target}`);
      lines.push(`  archive ${record.archive} sha256 ${record.archiveSha256}`);
      for (const file of Array.isArray(record.executables) ? record.executables : []) {
        lines.push(`  ${file} sha256 ${record.files?.[file]}`);
      }
    }
  }
  if (!note) lines.push(ok ? 'verify ok' : 'verify FAILED');
  return lines.join('\n');
}

export const GENERATED_TYPES_FINGERPRINT = '.runtime-binary.sha256';
export const GENERATED_TYPES_REQUIRED_OUTPUTS = [
  'index.ts',
  'serde_json/JsonValue.ts',
  'json/v2/TurnStartParams.json',
];

/** One sha256 over the generated output tree (fingerprint file excluded). */
export function generatedTypesOutputDigest(schemasDir) {
  const files = hashTree(schemasDir);
  delete files[GENERATED_TYPES_FINGERPRINT];
  const lines = Object.keys(files).sort().map((file) => `${file}\t${files[file]}\n`);
  return createHash('sha256').update(lines.join('')).digest('hex');
}

/**
 * The generated protocol types are current only when they were generated by
 * the platform executable that passes provenance for the pinned version: the
 * fingerprint must name the pinned version and that executable's verified
 * digest, and the output tree must still hash to the recorded digest.
 */
export function readGeneratedTypesState({
  schemasDir,
  oixDir,
  platform = getPlatformKey(),
  pin = RUNTIME_PIN,
  runtime,
}) {
  const config = getArchiveConfig(platform);
  if (!config) {
    return { status: 'stale', reason: `no OIX runtime for platform ${platform}` };
  }
  const runtimeState = runtime
    ?? inspectPlatform({ oixDir, platform, version: pin.version, pin, depth: 'executables' });
  const executableSha256 = runtimeState.status === 'current' ? runtimeState.record.files[config.interpreterPath] : null;
  const fingerprintPath = path.join(schemasDir, GENERATED_TYPES_FINGERPRINT);
  const outputsPresent = GENERATED_TYPES_REQUIRED_OUTPUTS.every((file) => fs.existsSync(path.join(schemasDir, file)));
  let recorded = null;
  try {
    recorded = JSON.parse(fs.readFileSync(fingerprintPath, 'utf8'));
  } catch {
    recorded = null;
  }
  const base = { version: pin.version, platform, executableSha256, recorded };
  if (!outputsPresent) {
    return { ...base, status: 'missing', reason: 'generated outputs missing' };
  }
  const outputsSha256 = generatedTypesOutputDigest(schemasDir);
  const result = (status, reason) => ({ ...base, outputsSha256, status, reason });
  if (runtimeState.status !== 'current') return result('stale', `generator runtime not current: ${runtimeState.reason}`);
  if (!recorded || typeof recorded !== 'object') return result('stale', 'no readable generated-types fingerprint');
  if (recorded.version !== pin.version) return result('stale', `generated for ${recorded.version}`);
  if (recorded.platform !== platform) return result('stale', `generated on ${recorded.platform}`);
  if (recorded.executableSha256 !== executableSha256) return result('stale', 'generated by a different executable');
  if (recorded.outputsSha256 !== outputsSha256) return result('stale', 'generated outputs changed since generation');
  return result('current', 'fingerprint matches the verified executable and outputs');
}

/**
 * Make the generated protocol types correspond to the verified pinned runtime.
 * A runtime that fails provenance is re-fetched through `download` (fresh
 * staging) or refused; cached outputs are reused only when current. The
 * executable is hashed again immediately before it runs.
 */
export function ensureGeneratedTypes({
  oixDir,
  schemasDir,
  platform = getPlatformKey(),
  pin = RUNTIME_PIN,
  generate,
  download,
  log = console.log,
}) {
  const config = getArchiveConfig(platform);
  if (!config) {
    throw new Error(`No OIX runtime available for platform: ${platform}`);
  }
  refuseHostManaged(oixDir, 'generate protocol types');
  let runtime = inspectPlatform({ oixDir, platform, version: pin.version, pin, depth: 'executables' });
  if (runtime.status !== 'current') {
    if (!download) {
      throw new Error(`Refusing to generate protocol types: OIX ${platform} is not current (${runtime.reason})`);
    }
    log(`OIX ${platform} is not current (${runtime.reason}); downloading the pinned runtime...`);
    download();
    runtime = inspectPlatform({ oixDir, platform, version: pin.version, pin, depth: 'executables' });
    if (runtime.status !== 'current') {
      throw new Error(`Refusing to generate protocol types: OIX ${platform} is not current (${runtime.reason})`);
    }
  }
  const state = readGeneratedTypesState({ schemasDir, oixDir, platform, pin, runtime });
  if (state.status === 'current') {
    return { generated: false, state };
  }
  const executable = path.join(oixDir, platform, config.interpreterPath);
  const executableSha256 = runtime.record.files[config.interpreterPath];
  if (fileSha256Uncached(executable) !== executableSha256) {
    throw new Error(`Refusing to run ${executable}: it no longer matches its provenance record`);
  }
  log(`Generating codex app-server protocol types from the verified ${platform} interpreter (${state.reason})...`);
  generate(executable);
  const missing = GENERATED_TYPES_REQUIRED_OUTPUTS.filter((file) => !fs.existsSync(path.join(schemasDir, file)));
  if (missing.length > 0) {
    throw new Error(`Failed to generate codex protocol types: missing ${missing.join(', ')}`);
  }
  if (fileSha256Uncached(executable) !== executableSha256) {
    throw new Error(`OIX ${platform} interpreter changed during generation`);
  }
  writeFileAtomic(path.join(schemasDir, GENERATED_TYPES_FINGERPRINT), `${JSON.stringify({
    version: pin.version,
    platform,
    executableSha256,
    outputsSha256: generatedTypesOutputDigest(schemasDir),
  }, null, 2)}\n`);
  return { generated: true, state: readGeneratedTypesState({ schemasDir, oixDir, platform, pin, runtime }) };
}

export function formatGeneratedTypesState(state) {
  return [
    `generated-types ${state.status}: ${state.reason}`,
    `  version ${state.version} platform ${state.platform}`,
    `  generator sha256 ${state.executableSha256 ?? 'none'}`,
    `  outputs sha256 ${state.outputsSha256 ?? 'none'}`,
  ].join('\n');
}

export function runGenerateCodexSchemas(root, executable) {
  execFileSync('bun', [path.join(root, 'scripts', 'generate-codex-schemas.ts'), executable], {
    cwd: root,
    stdio: 'inherit',
  });
}

async function main() {
  const {
    version,
    currentPlatformOnly,
    requestedPlatform,
    verify,
    allowUnpinned,
    oixDir: explicitOixDir,
    breakLock,
  } = parseArgs(process.argv.slice(2));

  if (explicitOixDir && !verify) {
    console.error('--oix-dir is read-only: it is accepted only with --verify. download-oix writes only to this checkout\'s resources/oix.');
    process.exit(1);
  }

  if (verify) {
    let platforms;
    try {
      platforms = currentPlatformOnly || requestedPlatform
        ? getPlatformsToDownload({ currentPlatformOnly, requestedPlatform })
        : undefined;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
    const oixDir = explicitOixDir ? path.resolve(explicitOixDir) : OIX_DIR;
    const result = verifyRuntime({ oixDir, platforms });
    console.log(formatVerifyReport(result));
    if (!result.comparable) {
      // Not a pass and not a mismatch: the tree is outside what the pin describes.
      process.exit(3);
    }
    let typesOk = true;
    if (!explicitOixDir) {
      const typesState = readGeneratedTypesState({ schemasDir: SCHEMAS_DIR, oixDir });
      console.log(formatGeneratedTypesState(typesState));
      // Missing generated types are not a pin mismatch; types generated from
      // anything but the verified pinned executable are.
      typesOk = typesState.status !== 'stale';
    }
    process.exit(result.ok && typesOk ? 0 : 1);
  }

  let platformKeysToDownload;

  try {
    platformKeysToDownload = getPlatformsToDownload({ currentPlatformOnly, requestedPlatform });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(`Available platforms: ${PLATFORM_KEYS.join(', ')}`);
    process.exit(1);
  }

  if (requestedPlatform) {
    console.log(`Downloading OIX ${version} for ${requestedPlatform}...\n`);
  } else if (currentPlatformOnly) {
    console.log(`Downloading OIX ${version} for ${platformKeysToDownload[0]}...\n`);
  } else {
    console.log(`Downloading OIX ${version} for all platforms...\n`);
  }

  try {
    syncRuntime({ oixDir: OIX_DIR, version, platforms: platformKeysToDownload, allowUnpinned, breakLock });
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  // NOTE(victor): the codex app-server protocol types are platform-independent,
  // so we generate them from the current host's interpreter, once it is verified.
  const localPlatform = getPlatformKey();
  if (OIX_PLATFORMS[localPlatform]
    && inspectPlatform({ oixDir: OIX_DIR, platform: localPlatform, depth: 'executables' }).status === 'current') {
    const { generated } = ensureGeneratedTypes({
      oixDir: OIX_DIR,
      schemasDir: SCHEMAS_DIR,
      platform: localPlatform,
      generate: (executable) => runGenerateCodexSchemas(ROOT, executable),
    });
    console.log(generated
      ? `\nGenerated codex app-server protocol types from the verified ${localPlatform} interpreter.`
      : `\nCodex app-server protocol types already match the verified ${localPlatform} interpreter.`);
  }

  const platformCount = platformKeysToDownload.length;
  const platformLabel = platformCount === 1 ? 'platform' : 'platforms';
  console.log(`\nok ${platformCount} ${platformLabel} current in resources/oix/`);
}

if (isCliEntryPoint(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
