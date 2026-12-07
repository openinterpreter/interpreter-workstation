#!/usr/bin/env node
/**
 * Downloads the public OIX runtime package from GitHub releases.
 *
 * Usage:
 *   node scripts/download-oix.mjs [--current-platform]
 *   node scripts/download-oix.mjs --platform darwin-x64
 *   node scripts/download-oix.mjs --verify [--current-platform | --platform <key>]
 *   node scripts/download-oix.mjs <version> --allow-unpinned [--platform <key>]
 *
 * Each resources/oix/<platform>/ directory carries its own provenance record
 * (oix-provenance.json), written only after the archive matched the committed
 * digest in RUNTIME_PIN and was extracted into fresh staging. A platform
 * directory is current only when its own record matches the pin and every file
 * on disk hashes to the recorded digest. resources/oix/VERSION is a derived
 * summary and is never trusted.
 */

import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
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
  const platformIndex = args.indexOf('--platform');
  const requestedPlatform = platformIndex !== -1 ? args[platformIndex + 1] : undefined;
  const version = args.find((arg, index) => !arg.startsWith('--') && args[index - 1] !== '--platform') || PINNED_VERSION;

  return { version, currentPlatformOnly, requestedPlatform, verify, allowUnpinned };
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

export function fileSha256(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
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
 * Digest every file below dir as a sorted { 'relative/posix/path': sha256 }
 * map. Symlinks are recorded by target, never followed. The provenance record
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

function sameFileMap(left, right) {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
}

/**
 * Decide from the platform directory alone whether it holds the runtime for
 * `version`. Returns { status: 'current' | 'missing' | 'stale', reason, record }.
 */
export function inspectPlatform({ oixDir, platform, version = PINNED_VERSION, pin = RUNTIME_PIN }) {
  const config = getArchiveConfig(platform);
  if (!config) {
    throw new Error(`No OIX runtime available for platform: ${platform}`);
  }
  const platformDir = path.join(oixDir, platform);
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
  if (!record.files || typeof record.files !== 'object') return stale('record has no file digests');
  if (!record.files[config.interpreterPath] || !record.files['codex-package.json']) {
    return stale('record lacks the interpreter or package metadata');
  }
  let onDisk;
  try {
    onDisk = hashTree(platformDir);
  } catch {
    return stale('platform directory unreadable');
  }
  if (!sameFileMap(onDisk, record.files)) {
    const changed = [...new Set([...Object.keys(onDisk), ...Object.keys(record.files)])]
      .filter((key) => onDisk[key] !== record.files[key])
      .sort();
    return stale(`files differ from record: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', ...' : ''}`);
  }
  return { status: 'current', reason: 'record and files match', record };
}

function writeFileAtomic(filePath, contents) {
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, contents);
  fs.renameSync(tmpPath, filePath);
}

/**
 * Fetch, verify and extract one platform into fresh staging, write its
 * provenance record, then swap the staged directory in. Never patches an
 * existing directory.
 */
export function installPlatform({
  oixDir,
  platform,
  version = PINNED_VERSION,
  pin = RUNTIME_PIN,
  fetchAsset = downloadReleaseAsset,
}) {
  const config = getArchiveConfig(platform);
  if (!config) {
    throw new Error(`No OIX runtime available for platform: ${platform}`);
  }
  const expectedArchive = pinnedArchiveSha256(version, platform, pin);
  const platformDir = path.join(oixDir, platform);
  const stagingRoot = path.join(oixDir, '.tmp', platform);
  const downloadDir = path.join(stagingRoot, 'download');
  const extractDir = path.join(stagingRoot, 'extract');
  const installDir = path.join(stagingRoot, 'install');
  const previousDir = path.join(stagingRoot, 'previous');

  fs.rmSync(stagingRoot, { recursive: true, force: true });
  fs.mkdirSync(downloadDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });

  try {
    fetchAsset(version, config.asset, downloadDir);
    fetchAsset(version, config.checksumAsset, downloadDir);
    const assetPath = path.join(downloadDir, config.asset);
    const actual = fileSha256(assetPath);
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
      fs.renameSync(extractedPath, path.join(installDir, entry));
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

    const record = {
      schema: PROVENANCE_SCHEMA,
      version,
      platform,
      target: config.target,
      archive: config.asset,
      archiveSha256: actual,
      pinned: expectedArchive !== null,
      files: hashTree(installDir),
    };
    writeFileAtomic(path.join(installDir, PROVENANCE_FILE), `${JSON.stringify(record, null, 2)}\n`);

    if (fs.existsSync(platformDir)) {
      fs.renameSync(platformDir, previousDir);
    }
    fs.renameSync(installDir, platformDir);
    return record;
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

/**
 * Bring each requested platform directory to `version`. Current directories
 * are left alone (no fetch); anything else is discarded and re-fetched. The
 * global VERSION file is rewritten from the result, and removed on failure.
 */
export function syncRuntime({
  oixDir,
  version = PINNED_VERSION,
  platforms,
  pin = RUNTIME_PIN,
  fetchAsset = downloadReleaseAsset,
  allowUnpinned = false,
  log = console.log,
}) {
  if (version !== pin.version && !allowUnpinned) {
    throw new Error(
      `No committed archive digests for ${version} (pinned: ${pin.version}). Pass --allow-unpinned for a local experiment.`,
    );
  }
  const versionFilePath = path.join(oixDir, 'VERSION');
  fs.mkdirSync(oixDir, { recursive: true });
  const fetched = [];
  const current = [];
  try {
    for (const platform of platforms) {
      const before = inspectPlatform({ oixDir, platform, version, pin });
      if (before.status === 'current') {
        log(`ok ${platform}: current (${version})`);
        current.push(platform);
        continue;
      }
      if (before.status === 'stale') {
        log(`refresh ${platform}: ${before.reason}`);
        fs.rmSync(path.join(oixDir, platform), { recursive: true, force: true });
      }
      const config = getArchiveConfig(platform);
      log(`download ${platform}: ${config.asset}...`);
      installPlatform({ oixDir, platform, version, pin, fetchAsset });
      const after = inspectPlatform({ oixDir, platform, version, pin });
      if (after.status !== 'current') {
        fs.rmSync(path.join(oixDir, platform), { recursive: true, force: true });
        throw new Error(`OIX ${platform} did not verify after install: ${after.reason}`);
      }
      log(`ok ${platform}: done`);
      fetched.push(platform);
    }
  } catch (error) {
    fs.rmSync(versionFilePath, { force: true });
    throw error;
  }
  writeFileAtomic(versionFilePath, version);
  return { fetched, current };
}

/**
 * Read-only check for hosts and CI: inspect each platform directory against
 * the committed pin. No network. Returns { ok, reports }.
 */
export function verifyRuntime({ oixDir, platforms, pin = RUNTIME_PIN }) {
  const selected = platforms
    ?? PLATFORM_KEYS.filter((platform) => fs.existsSync(path.join(oixDir, platform)));
  const reports = selected.map((platform) => ({
    platform,
    ...inspectPlatform({ oixDir, platform, version: pin.version, pin }),
  }));
  return { ok: reports.length > 0 && reports.every((report) => report.status === 'current'), reports };
}

export function formatVerifyReport({ ok, reports }) {
  const lines = [];
  if (reports.length === 0) {
    lines.push('no OIX platform directory present');
  }
  for (const report of reports) {
    const record = report.record;
    lines.push(`${report.platform} ${report.status}: ${report.reason}`);
    if (record) {
      lines.push(`  version ${record.version} target ${record.target}`);
      lines.push(`  archive ${record.archive} sha256 ${record.archiveSha256}`);
      for (const [file, digest] of Object.entries(record.files ?? {})) {
        if (file.startsWith('bin/')) {
          lines.push(`  ${file} sha256 ${digest}`);
        }
      }
    }
  }
  lines.push(ok ? 'verify ok' : 'verify FAILED');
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
export function readGeneratedTypesState({ schemasDir, oixDir, platform = getPlatformKey(), pin = RUNTIME_PIN }) {
  const config = getArchiveConfig(platform);
  if (!config) {
    return { status: 'stale', reason: `no OIX runtime for platform ${platform}` };
  }
  const runtime = inspectPlatform({ oixDir, platform, version: pin.version, pin });
  const executableSha256 = runtime.status === 'current' ? runtime.record.files[config.interpreterPath] : null;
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
  if (runtime.status !== 'current') return result('stale', `generator runtime not current: ${runtime.reason}`);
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
 * staging) or refused; cached outputs are reused only when current.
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
  let runtime = inspectPlatform({ oixDir, platform, version: pin.version, pin });
  if (runtime.status !== 'current') {
    if (!download) {
      throw new Error(`Refusing to generate protocol types: OIX ${platform} is not current (${runtime.reason})`);
    }
    log(`OIX ${platform} is not current (${runtime.reason}); downloading the pinned runtime...`);
    download();
    runtime = inspectPlatform({ oixDir, platform, version: pin.version, pin });
    if (runtime.status !== 'current') {
      throw new Error(`Refusing to generate protocol types: OIX ${platform} is not current (${runtime.reason})`);
    }
  }
  const state = readGeneratedTypesState({ schemasDir, oixDir, platform, pin });
  if (state.status === 'current') {
    return { generated: false, state };
  }
  const executable = path.join(oixDir, platform, config.interpreterPath);
  log(`Generating codex app-server protocol types from the verified ${platform} interpreter (${state.reason})...`);
  generate(executable);
  const missing = GENERATED_TYPES_REQUIRED_OUTPUTS.filter((file) => !fs.existsSync(path.join(schemasDir, file)));
  if (missing.length > 0) {
    throw new Error(`Failed to generate codex protocol types: missing ${missing.join(', ')}`);
  }
  const executableSha256 = runtime.record.files[config.interpreterPath];
  if (fileSha256(executable) !== executableSha256) {
    throw new Error(`OIX ${platform} interpreter changed during generation`);
  }
  writeFileAtomic(path.join(schemasDir, GENERATED_TYPES_FINGERPRINT), `${JSON.stringify({
    version: pin.version,
    platform,
    executableSha256,
    outputsSha256: generatedTypesOutputDigest(schemasDir),
  }, null, 2)}\n`);
  return { generated: true, state: readGeneratedTypesState({ schemasDir, oixDir, platform, pin }) };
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
  } = parseArgs(process.argv.slice(2));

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
    const result = verifyRuntime({ oixDir: OIX_DIR, platforms });
    console.log(formatVerifyReport(result));
    const typesState = readGeneratedTypesState({ schemasDir: SCHEMAS_DIR, oixDir: OIX_DIR });
    console.log(formatGeneratedTypesState(typesState));
    // Missing generated types are not a pin mismatch; types generated from
    // anything but the verified pinned executable are.
    process.exit(result.ok && typesState.status !== 'stale' ? 0 : 1);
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
    syncRuntime({ oixDir: OIX_DIR, version, platforms: platformKeysToDownload, allowUnpinned });
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  // NOTE(victor): the codex app-server protocol types are platform-independent,
  // so we generate them from the current host's interpreter, once it is verified.
  const localPlatform = getPlatformKey();
  if (OIX_PLATFORMS[localPlatform]
    && inspectPlatform({ oixDir: OIX_DIR, platform: localPlatform }).status === 'current') {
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
