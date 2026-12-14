import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCliOptions } from '../standaloneOptions';
import { decodeWorkerProfile, installWorkerProfile, workerInstructions, workerProfileMetadata } from './workerProfile';

const manifest = { schemaVersion: 1, profileId: 'worker-1', profileVersion: '1.0.0', instructions: 'Use "fixtures": only ✓' };
const json = JSON.stringify(manifest);

test('worker profile is optional, distinct from the model profile and never inferred', () => {
  expect(parseCliOptions(['--profile-id', 'chat', '--worker-profile', '/worker.json'])).toMatchObject({
    profileId: 'chat', workerProfile: '/worker.json',
  });
  expect(() => parseCliOptions(['--worker-profile'])).toThrow();
  expect(() => parseCliOptions(['--worker-profile', '/a', '--worker-profile', '/b'])).toThrow();
  expect(workerInstructions('existing')).toEqual({ developerInstructions: 'existing' });
  expect(workerInstructions()).toEqual({});
  expect(workerProfileMetadata()).toEqual({});
  expect(() => installWorkerProfile(undefined, '0'.repeat(64))).toThrow('Invalid worker profile');
  expect(() => installWorkerProfile('relative')).toThrow('Invalid worker profile');
});

test('hashes exact UTF-8 bytes up to 64 KiB and rejects ambiguous manifests', () => {
  const bytes = Buffer.alloc(65536, ' ');
  bytes.write(json);
  const decoded = decodeWorkerProfile(bytes);
  expect(decoded.instructions).toEqual(manifest.instructions);
  expect(decoded.profileSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(decoded.profileSha256).not.toBe(decodeWorkerProfile(Buffer.from(json)).profileSha256);
  for (const value of [
    Buffer.concat([bytes, Buffer.from(' ')]), Buffer.from([0xff]), Buffer.from('{"profileId":"bad",' + json.slice(1)),
    Buffer.from('{"\\u0070rofileId":{},' + json.slice(1)), Buffer.from('null'), Buffer.from('[' + json + ']'),
    ...[{ profileVersion: '01.2.3' }, { profileVersion: '1.2.3-rc' }, { profileId: 'A' }, { profileId: 'x--a' },
      { profileId: 'a'.repeat(65) }, { schemaVersion: 2 }, { instructions: '\t' }, { instructions: 'x\0y' },
      { instructions: '\ud800' }, { extra: true }].map(entry => Buffer.from(JSON.stringify({ ...manifest, ...entry }))),
  ]) expect(() => decodeWorkerProfile(value)).toThrow('Invalid worker profile');
});

test('isolated startup, native requests, passive runtime observation and custody', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'profile-test-'));
  try {
    const file = path.join(root, 'profile.json');
    writeFileSync(file, json);
    const probe = Bun.spawnSync([process.execPath, path.join(import.meta.dir, '__tests__/workerProfileProbe.ts'), file],
      { env: { HOME: root, USERPROFILE: root, INTERPRETER_HOME: root, CODEX_HOME: path.join(root, 'codex'),
        NODE_ENV: 'test', PATH: process.env.PATH, WORKSTATION_WAKE_TOKEN: 'test-only',
        AGENT_HOST_WORKER_PROFILE_SHA256: createHash('sha256').update(json).digest('hex') } });
    expect(probe.stderr.toString().includes('AssertionError')).toBe(false);
    expect(probe.exitCode).toBe(0);
    expect(probe.stdout.toString()).toContain('profile checks passed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
