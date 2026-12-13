import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { getArchiveConfig } from '../download-oix.mjs';
import { verifyOixPackageBindings } from './verify-oix-package-binding.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const dir = (path) => ({ path, kind: 'directory' });
const file = (path, executable = false) => ({ path, kind: 'file', sha256: sha(path), executable });
const platforms = [
  ['darwin-arm64', ['dmg', 'zip']],
  ['darwin-x64', ['dmg', 'zip']],
  ['win32-x64', ['exe', 'zip']],
  ['linux-x64', ['AppImage', 'deb']],
];
const helpers = ['codex-command-runner.exe', 'codex-windows-sandbox-setup.exe'];

function fixture() {
  const manifestSha256 = sha('fixture checksum manifest');
  const pin = { version: 'fixture-tag', archiveSha256: {} };
  const producer = { tag: pin.version, commit: '1'.repeat(40), invocation: 'fixture-run/attempt/1', manifestSha256 };
  const archives = [], artifacts = [];
  for (const [platform, formats] of platforms) {
    const { asset: name, target, interpreterPath } = getArchiveConfig(platform);
    const windows = platform === 'win32-x64';
    const entries = [
      dir('bin'), file(interpreterPath, true), file('codex-package.json'),
      dir('codex-path'), file('codex-path/rg', true),
      dir('codex-resources'), file('codex-resources/shell.txt'), dir('codex-resources/empty'),
      { path: 'codex-resources/runtime', kind: 'symlink', target: `../${interpreterPath}` },
      ...(windows ? helpers.map((helper) => file(`codex-resources/${helper}`, true)) : []),
    ];
    const sha256 = sha(name);
    pin.archiveSha256[platform] = sha256;
    archives.push({ platform, target, name, entries, sha256, manifestSha256, manifestEntrySha256: sha256 });
    for (const format of formats) {
      const name = `Interpreter-${platform}.${format}`;
      artifacts.push({ platform, format, name, sha256: sha(name), entries: [
        dir('oix'), ...entries.map((entry) => ({ ...entry, path: `oix/${entry.path}` })),
        ...(windows ? helpers.map((helper) => ({ ...file(`codex-resources/${helper}`, true), path: helper })) : []),
      ] });
    }
  }
  return { manifestSha256, pin, producer, archives, artifacts };
}

test('all four targets and eight formats bind to independently keyed final digests', async () => {
  const input = fixture();
  const receipt = await verifyOixPackageBindings(input);
  assert.equal(Object.keys(receipt).length, 8);
  for (const item of input.artifacts) {
    const row = receipt[item.sha256];
    assert.equal(row.name, item.name);
    assert.equal(row.format, item.format);
    assert.equal(row.archiveSha256, input.pin.archiveSha256[item.platform]);
    assert.equal(row.manifestSha256, input.manifestSha256);
    assert.match(row.packagedInventorySha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(row.transformations, []);
  }
  input.archives.reverse();
  for (const item of [...input.archives, ...input.artifacts.reverse()]) item.entries.reverse();
  assert.deepEqual(await verifyOixPackageBindings(input), receipt);
});

test('missing format, substituted format, and duplicate final digest fail closed', async () => {
  const input = fixture();
  const last = input.artifacts.pop();
  await assert.rejects(verifyOixPackageBindings(input), /package formats/);
  input.artifacts.push(input.artifacts[0]);
  await assert.rejects(verifyOixPackageBindings(input), /duplicate package format/);
  input.artifacts[7] = { ...last, sha256: input.artifacts[0].sha256 };
  await assert.rejects(verifyOixPackageBindings(input), /duplicate final artifact/);
});

test('substitution of the archive, manifest, or target fails independently', async () => {
  const cases = [
    (input) => { input.producer.manifestSha256 = sha('other producer manifest'); },
    (input) => { input.archives[0].manifestSha256 = sha('other archive manifest'); },
    (input) => { input.archives[0].target = input.archives[1].target; },
    (input) => { input.archives[0].sha256 = input.archives[0].manifestEntrySha256 = sha('consistent but unpinned archive'); },
    (input) => { input.archives[0].manifestEntrySha256 = sha('wrong entry'); },
  ];
  for (const mutate of cases) {
    const input = fixture();
    mutate(input);
    await assert.rejects(verifyOixPackageBindings(input), /unbound/);
  }
});

test('final artifact digest cannot excuse changed resources, mode, links, or extras', async () => {
  const cases = [
    [(entries) => { entries.find((e) => e.path.endsWith('shell.txt')).sha256 = sha('wrong'); }, /changed bytes/],
    [(entries) => { entries.find((e) => e.path.endsWith('/rg')).executable = false; }, /executable flag/],
    [(entries) => { entries.find((e) => e.kind === 'symlink').target = '../codex-path/rg'; }, /changed symlink/],
    [(entries) => { entries.find((e) => e.kind === 'symlink').target = '../../../outside'; }, /escapes root/],
    [(entries) => { entries.push(file('oix/extra')); }, /unexpected resources/],
    [(entries) => { entries.push(file('oix/CODEX-RESOURCES/extra')); }, /case-colliding/],
    [(entries) => { entries.push(file('oix/../escape')); }, /noncanonical/],
    [(entries) => { entries.push({ ...entries[0] }); }, /duplicate inventory/],
  ];
  for (const [mutate, expected] of cases) {
    const input = fixture();
    mutate(input.artifacts[0].entries);
    input.verifySigning = () => assert.fail('unexpected signing request');
    await assert.rejects(verifyOixPackageBindings(input), expected);
  }
});

test('both Windows helpers must match at both locations in every Windows format', async () => {
  for (const assetIndex of [4, 5]) {
    for (const helper of helpers) {
      for (const path of [helper, `oix/codex-resources/${helper}`]) {
        const input = fixture();
        input.artifacts[assetIndex].entries.find((e) => e.path === path).sha256 = sha('wrong helper');
        await assert.rejects(verifyOixPackageBindings(input), /unverified changed bytes/);
      }
    }
  }
});

test('signing changes require the trusted verifier to approve exact platform, artifact and hashes', async () => {
  const input = fixture();
  const artifact = input.artifacts[0];
  const binary = artifact.entries.find((e) => e.path === 'oix/bin/interpreter');
  const beforeSha256 = binary.sha256;
  binary.sha256 = sha('signed binary');
  const expected = {
    artifactSha256: artifact.sha256, beforeSha256, afterSha256: binary.sha256,
    path: binary.path, platform: artifact.platform, format: artifact.format,
  };
  await assert.rejects(verifyOixPackageBindings(input), /unverified changed bytes/);
  input.verifySigning = async (evidence) => {
    assert.deepEqual(evidence, expected);
    return 'valid signature without a verified transform';
  };
  await assert.rejects(verifyOixPackageBindings(input), /unverified changed bytes/);
  const proof = { signer: 'fixture expected signer', proofSha256: sha('verified signing transformation proof') };
  input.verifySigning = async (evidence) => {
    assert.deepEqual(evidence, expected);
    return proof;
  };
  const receipt = await verifyOixPackageBindings(input);
  assert.deepEqual(receipt[artifact.sha256].transformations, [{ ...expected, ...proof }]);
  assert.notEqual(receipt[artifact.sha256].packagedInventorySha256,
    receipt[input.artifacts[1].sha256].packagedInventorySha256);
});

test('signing cannot change validated producer, archive or later package evidence', async () => {
  const input = fixture();
  const first = input.artifacts[0];
  const last = input.artifacts.at(-1);
  first.entries.find((entry) => entry.path === 'oix/bin/interpreter').sha256 = sha('signed fixture');
  const proof = { signer: 'fixture signer', proofSha256: sha('fixture signing proof') };
  const expected = await verifyOixPackageBindings({ ...input, verifySigning: () => proof });
  let calls = 0;
  const actual = await verifyOixPackageBindings({
    ...input,
    async verifySigning() {
      calls++;
      await Promise.resolve();
      input.pin.version = 'other tag';
      input.producer.commit = '2'.repeat(40);
      input.producer.invocation = 'another run';
      input.archives[0].sha256 = sha('other archive');
      input.archives[0].target = 'other target';
      last.sha256 = sha('other package');
      last.entries.length = 0;
      input.artifacts.length = 0;
      return proof;
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(actual, expected);
});
