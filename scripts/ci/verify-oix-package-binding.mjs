import { createHash } from 'node:crypto';
import { getArchiveConfig } from '../download-oix.mjs';

const matrix = new Map([
  ['darwin-arm64', ['dmg', 'zip']],
  ['darwin-x64', ['dmg', 'zip']],
  ['win32-x64', ['exe', 'zip']],
  ['linux-x64', ['AppImage', 'deb']],
]);
const windowsHelpers = [
  'codex-command-runner.exe',
  'codex-windows-sandbox-setup.exe',
];
const macSigningPaths = new Set([
  'oix/bin/interpreter',
  'oix/bin/i',
  'oix/bin/codex-code-mode-host',
  'oix/codex-path/rg',
  'oix/codex-resources/zsh/bin/zsh',
]);
const hex = (value, length) => typeof value === 'string'
  && value.length === length && /^[a-f0-9]+$/.test(value);
const byKey = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;
const inventoryHash = (entries) => createHash('sha256')
  .update(JSON.stringify([...entries].sort(byKey))).digest('hex');
function requireEvidence(condition, message) {
  if (!condition) throw new Error(`OIX package binding: ${message}`);
}
function pathParts(file) {
  requireEvidence(typeof file === 'string' && file.length > 0
    && !/[\\:\x00-\x1f\x7f]/.test(file) && file === file.normalize('NFC'), 'invalid inventory path');
  const parts = file.split('/');
  requireEvidence(parts.every((part) => part && part !== '.' && part !== '..' && !/[. ]$/.test(part)),
    'noncanonical inventory path');
  return parts;
}
function inventory(entries) {
  requireEvidence(Array.isArray(entries), 'missing inventory');
  const result = new Map();
  const seen = new Map();
  for (const entry of entries) {
    const parts = pathParts(entry?.path);
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      const previous = seen.get(prefix.toLowerCase());
      requireEvidence(previous === undefined || previous === prefix, 'case-colliding inventory paths');
      seen.set(prefix.toLowerCase(), prefix);
    }
    requireEvidence(!result.has(entry.path), 'duplicate inventory path');
    if (entry.kind === 'file') {
      requireEvidence(hex(entry.sha256, 64) && typeof entry.executable === 'boolean', 'invalid file measurement');
      result.set(entry.path, { kind: 'file', sha256: entry.sha256, executable: entry.executable });
    } else if (entry.kind === 'directory') {
      result.set(entry.path, { kind: 'directory' });
    } else if (entry.kind === 'symlink') {
      requireEvidence(typeof entry.target === 'string' && !entry.target.startsWith('/')
        && !/[\\:\x00-\x1f\x7f]/.test(entry.target), 'invalid symlink target');
      const target = parts.slice(0, -1);
      for (const part of entry.target.split('/')) {
        requireEvidence(part.length > 0, 'empty symlink target segment');
        if (part === '..') {
          requireEvidence(target.length > 0, 'inventory symlink escapes root');
          target.pop();
        } else if (part !== '.') {
          pathParts(part);
          target.push(part);
        }
      }
      result.set(entry.path, { kind: 'symlink', target: entry.target });
    } else {
      throw new Error('OIX package binding: unsupported inventory entry');
    }
  }
  for (const file of result.keys()) {
    const parts = file.split('/');
    while (parts.length > 1) {
      parts.pop();
      requireEvidence(result.get(parts.join('/'))?.kind === 'directory', 'missing or non-directory ancestor');
    }
  }
  return result;
}

function isAllowedSigningPath(platform, path) {
  if (platform.startsWith('darwin-')) return macSigningPaths.has(path);
  return platform === 'win32-x64'
    && windowsHelpers.some((name) => path === name || path === `oix/codex-resources/${name}`);
}

/**
 * Compare normalized facts supplied by trusted, same-run verification adapters.
 * This function neither parses producer attestations nor opens packages. Its
 * caller must authenticate the producer, hash the manifest and archive, obtain
 * the complete archive inventory, and independently inspect each final package
 * from the very bytes it hashed (using a safe, non-executing extractor). For each
 * format, the inspection covers the entire OIX subtree and the Windows helper
 * destinations, relative to the app resources root. Never pass a staging tree
 * or substitute an inventory asserted by the package under test.
 *
 * The optional signing verifier must establish signing-only transformation
 * from the exact before bytes to the exact after bytes and enforce the expected
 * platform signer. On success it returns the verified signer identity and a
 * digest of the detailed transformation proof, not a bare signature verdict.
 * A valid signature on unrelated bytes is not sufficient.
 */
export async function verifyOixPackageBindings({
  pin, manifestSha256, producer, archives, artifacts, verifySigning,
}) {
  requireEvidence(typeof pin?.version === 'string' && pin.version.length > 0
    && producer?.tag === pin.version && hex(producer?.commit, 40)
    && typeof producer?.invocation === 'string' && producer.invocation.length > 0
    && hex(manifestSha256, 64) && producer.manifestSha256 === manifestSha256, 'unbound producer or manifest');
  requireEvidence(Array.isArray(archives) && archives.length === matrix.size, 'missing or unexpected consumer archives');
  const producerBinding = {
    manifestSha256, runtimeTag: pin.version, producerCommit: producer.commit, producerInvocation: producer.invocation,
  };

  const expected = new Map();
  for (const archive of archives) {
    const key = archive?.platform;
    requireEvidence(matrix.has(key) && !expected.has(key), 'unknown or duplicate archive platform');
    const config = getArchiveConfig(key);
    requireEvidence(archive.target === config.target && archive.name === config.asset
      && archive.manifestSha256 === manifestSha256
      && hex(archive.sha256, 64) && archive.sha256 === archive.manifestEntrySha256
      && archive.sha256 === pin.archiveSha256?.[key], `unbound archive for ${key}`);
    const source = inventory(archive.entries);
    requireEvidence(source.get(config.interpreterPath)?.kind === 'file'
      && source.get('codex-package.json')?.kind === 'file'
      && source.get('codex-path')?.kind === 'directory'
      && source.get('codex-resources')?.kind === 'directory', `incomplete runtime for ${key}`);
    const packaged = new Map([['oix', { kind: 'directory' }]]);
    for (const [path, entry] of source) packaged.set(`oix/${path}`, entry);
    if (key === 'win32-x64') {
      for (const name of windowsHelpers) {
        const entry = source.get(`codex-resources/${name}`);
        requireEvidence(entry?.kind === 'file', `missing producer helper ${name}`);
        packaged.set(name, entry);
      }
    }
    expected.set(key, {
      target: archive.target, archiveSha256: archive.sha256, packaged, archiveInventorySha256: inventoryHash(source),
    });
  }

  const pending = new Set([...matrix].flatMap(([key, formats]) => formats.map((format) => `${key}/${format}`)));
  requireEvidence(Array.isArray(artifacts) && artifacts.length === pending.size, 'missing or unexpected package formats');
  const bindings = new Map();
  const names = new Set();
  for (const artifact of artifacts) {
    const { platform, format, sha256, name } = artifact ?? {};
    requireEvidence(typeof platform === 'string' && typeof format === 'string'
      && pending.delete(`${platform}/${format}`), 'unknown or duplicate package format');
    requireEvidence(pathParts(name).length === 1 && name.endsWith(`.${format}`)
      && !names.has(name.toLowerCase()) && hex(sha256, 64) && !bindings.has(sha256),
    'invalid or duplicate final artifact identity');
    names.add(name.toLowerCase());
    const actual = inventory(artifact.entries);
    const { target, archiveSha256, packaged, archiveInventorySha256 } = expected.get(platform);
    requireEvidence(actual.size === packaged.size, `incomplete or unexpected resources in ${name}`);
    const transformations = [];
    for (const [path, before] of packaged) {
      const after = actual.get(path);
      requireEvidence(after?.kind === before.kind, `missing or changed entry type: ${name}:${path}`);
      if (before.kind === 'symlink') {
        requireEvidence(after.target === before.target, `changed symlink: ${name}:${path}`);
      }
      if (before.kind !== 'file') continue;
      requireEvidence(after.executable === before.executable, `changed executable flag: ${name}:${path}`);
      if (before.sha256 === after.sha256) continue;
      requireEvidence(isAllowedSigningPath(platform, path) && typeof verifySigning === 'function',
        `unverified changed bytes: ${name}:${path}`);
      transformations.push(Object.freeze({
        platform, format, artifactSha256: sha256, path, beforeSha256: before.sha256, afterSha256: after.sha256,
      }));
    }
    bindings.set(sha256, {
      name, platform, format, target, archiveSha256, ...producerBinding,
      archiveInventorySha256, packagedInventorySha256: inventoryHash(actual),
      transformations: transformations.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    });
  }
  // No caller-owned measurements are read after invoking the asynchronous verifier.
  for (const binding of bindings.values()) {
    const verified = [];
    for (const evidence of binding.transformations) {
      const { signer, proofSha256 } = (await verifySigning(evidence)) ?? {};
      requireEvidence(typeof signer === 'string' && signer.trim().length > 0
        && hex(proofSha256, 64), `unverified changed bytes: ${binding.name}:${evidence.path}`);
      verified.push({ ...evidence, signer, proofSha256 });
    }
    binding.transformations = verified;
  }
  return Object.fromEntries([...bindings].sort(byKey));
}
