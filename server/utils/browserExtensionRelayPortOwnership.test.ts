import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  computeRelayHomeId,
  parseProcStatusRealUid,
  prepareRelayPortForStartup,
  readRelayOwnerIdentity,
  removeRelayOwnerIdentity,
  writeRelayOwnerIdentity,
  type RelayOwnerIdentity,
  type RelayPortOwnershipProbes,
} from './browserExtensionRelay';

// Synthetic fixtures only: no real processes are probed or signalled.
const PORT = 19988;
const SELF_PID = 4100;
const HOLDER_PID = 4200;
const SELF_UID = 1500;
const OTHER_UID = 1600;
const HOME_ID = computeRelayHomeId('/synthetic/home-a/.openinterpreter');
const OTHER_HOME_ID = computeRelayHomeId('/synthetic/home-b/.openinterpreter');

const HOLDER_START = 'linux:synthetic-boot-a:123456';
const REUSED_PID_START = 'linux:synthetic-boot-a:999999';
const HOME_SECRET = Buffer.alloc(32, 7);
const WRONG_SECRET = Buffer.alloc(32, 9);
const NONCE = 'a'.repeat(64);

type FakeProbes = RelayPortOwnershipProbes & { killed: number[] };

function makeIdentity(overrides: Partial<RelayOwnerIdentity> = {}): RelayOwnerIdentity {
  return {
    schema: 2,
    port: PORT,
    pid: HOLDER_PID,
    uid: SELF_UID,
    homeId: HOME_ID,
    version: '0.0.123',
    processStart: HOLDER_START,
    handshakePort: 40123,
    ...overrides,
  } as RelayOwnerIdentity;
}

// Independent statement of the handshake MAC: HMAC-SHA256 over newline-joined fields.
function handshakeMac(secret: Buffer, nonce: string, pid: number, processStart: string, homeId: string, version: string) {
  return createHmac('sha256', secret)
    .update(['relay-owner-v1', nonce, pid, processStart, homeId, version].join('\n'))
    .digest('hex');
}

function honestHandshake(secret: Buffer = HOME_SECRET) {
  return async (identity: RelayOwnerIdentity, nonce: string) => ({
    pid: identity.pid,
    version: identity.version,
    mac: handshakeMac(secret, nonce, identity.pid, identity.processStart, identity.homeId, identity.version),
  });
}

function makeProbes(overrides: Partial<RelayPortOwnershipProbes> = {}): FakeProbes {
  const killed: number[] = [];
  return {
    currentPid: SELF_PID,
    currentUid: SELF_UID,
    homeId: HOME_ID,
    identityTimeoutMs: 50,
    handshakeTimeoutMs: 50,
    isPortAvailable: async () => false,
    listListenerPids: async () => [HOLDER_PID],
    readProcessUid: async () => SELF_UID,
    readProcessStart: async () => HOLDER_START,
    readOwnerIdentity: async () => makeIdentity(),
    readHomeSecret: async () => HOME_SECRET,
    requestHandshake: honestHandshake(),
    createNonce: () => NONCE,
    kill: (pid) => {
      killed.push(pid);
    },
    ...overrides,
    killed,
  } as FakeProbes;
}

function prepare(probes: FakeProbes, runningVersion: string | null = '0.0.123', bundledVersion = '0.0.124') {
  return prepareRelayPortForStartup({ port: PORT, runningVersion, bundledVersion }, probes);
}

describe('prepareRelayPortForStartup: foreign holders are never killed', () => {
  test('a holder running as a different uid is refused', async () => {
    const probes = makeProbes({ readProcessUid: async () => OTHER_UID });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', code: 'relay_port_held_by_foreign_process', reason: 'uid_mismatch' });
    expect(probes.killed).toEqual([]);
  });

  test('a holder whose uid cannot be read is refused', async () => {
    const probes = makeProbes({ readProcessUid: async () => null });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', code: 'relay_port_held_by_foreign_process', reason: 'uid_unverifiable' });
    expect(probes.killed).toEqual([]);
  });

  test('a platform without provable uids refuses', async () => {
    const probes = makeProbes({ currentUid: null });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', reason: 'uid_unverifiable' });
    expect(probes.killed).toEqual([]);
  });

  test('a same-uid holder with no identity is refused', async () => {
    const probes = makeProbes({ readOwnerIdentity: async () => null });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', code: 'relay_port_held_by_foreign_process', reason: 'identity_missing' });
    expect(probes.killed).toEqual([]);
  });

  test('a same-uid holder serving another home is refused', async () => {
    const probes = makeProbes({ readOwnerIdentity: async () => makeIdentity({ homeId: OTHER_HOME_ID }) });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', code: 'relay_port_held_by_foreign_process', reason: 'identity_mismatch' });
    expect(probes.killed).toEqual([]);
  });

  test('an identity naming a different pid than the listener is refused', async () => {
    const probes = makeProbes({ readOwnerIdentity: async () => makeIdentity({ pid: HOLDER_PID + 1 }) });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', reason: 'identity_mismatch' });
    expect(probes.killed).toEqual([]);
  });

  test('a listener pid that cannot be read is refused', async () => {
    const probes = makeProbes({ listListenerPids: async () => [] });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', reason: 'holder_unidentified' });
    expect(probes.killed).toEqual([]);
  });

  test('an unresponsive same-uid holder without identity is refused', async () => {
    const probes = makeProbes({ readOwnerIdentity: async () => null });
    const result = await prepare(probes, null);
    expect(result).toMatchObject({ status: 'refused', reason: 'identity_missing' });
    expect(probes.killed).toEqual([]);
  });
});

describe('prepareRelayPortForStartup: own relay', () => {
  test('the same uid, same identity and an older version is replaced', async () => {
    const probes = makeProbes();
    const result = await prepare(probes, '0.0.123', '0.0.124');
    expect(result).toEqual({ status: 'replaced', pid: HOLDER_PID });
    expect(probes.killed).toEqual([HOLDER_PID]);
  });

  test('the same identity with an equal version is not replaced', async () => {
    const probes = makeProbes({ readOwnerIdentity: async () => makeIdentity({ version: '0.0.124' }) });
    const result = await prepare(probes, '0.0.124', '0.0.124');
    expect(result).toMatchObject({ status: 'refused', reason: 'version_not_older' });
    expect(probes.killed).toEqual([]);
  });

  test('the same identity with a newer version is not replaced', async () => {
    const probes = makeProbes({ readOwnerIdentity: async () => makeIdentity({ version: '0.0.125' }) });
    const result = await prepare(probes, '0.0.125', '0.0.124');
    expect(result).toMatchObject({ status: 'refused', reason: 'version_not_older' });
    expect(probes.killed).toEqual([]);
  });

  test('a free port needs no replacement and probes nothing else', async () => {
    const probes = makeProbes({
      isPortAvailable: async () => true,
      listListenerPids: async () => {
        throw new Error('must not probe');
      },
    });
    expect(await prepare(probes)).toEqual({ status: 'free' });
    expect(probes.killed).toEqual([]);
  });
});

describe('prepareRelayPortForStartup: identity is bound to the live process', () => {
  test('a stale record whose pid was reused by another process is never killed', async () => {
    const probes = makeProbes({ readProcessStart: async () => REUSED_PID_START });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', code: 'relay_port_held_by_foreign_process', reason: 'identity_stale' });
    expect(probes.killed).toEqual([]);
  });

  test('a stale record whose pid was reused by an unresponsive process is never killed', async () => {
    const probes = makeProbes({ readProcessStart: async () => REUSED_PID_START });
    const result = await prepare(probes, null);
    expect(result).toMatchObject({ status: 'refused', reason: 'identity_stale' });
    expect(probes.killed).toEqual([]);
  });

  test('a live pid whose start time cannot be read is never killed', async () => {
    const probes = makeProbes({ readProcessStart: async () => null });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', reason: 'identity_stale' });
    expect(probes.killed).toEqual([]);
  });

  test('an unresponsive relay with a matching record is never killed (no record-version fallback)', async () => {
    const probes = makeProbes();
    const result = await prepare(probes, null);
    expect(result).toMatchObject({ status: 'refused', code: 'relay_port_held_by_foreign_process', reason: 'version_unknown' });
    expect(probes.killed).toEqual([]);
  });

  test('a handshake signed with the wrong secret is never killed', async () => {
    const probes = makeProbes({ requestHandshake: honestHandshake(WRONG_SECRET) });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', code: 'relay_port_held_by_foreign_process', reason: 'handshake_mismatch' });
    expect(probes.killed).toEqual([]);
  });

  test('a handshake replayed for another nonce is never killed', async () => {
    const probes = makeProbes({
      requestHandshake: async (identity) => honestHandshake()(identity, 'b'.repeat(64)),
    });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', reason: 'handshake_mismatch' });
    expect(probes.killed).toEqual([]);
  });

  test('no handshake answer is never killed', async () => {
    const probes = makeProbes({ requestHandshake: async () => null });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', reason: 'handshake_mismatch' });
    expect(probes.killed).toEqual([]);
  });

  test('a handshake that never answers is never killed', async () => {
    const probes = makeProbes({ requestHandshake: () => new Promise(() => {}) });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', reason: 'handshake_timeout' });
    expect(probes.killed).toEqual([]);
  });

  test('a missing home secret is never killed', async () => {
    const probes = makeProbes({ readHomeSecret: async () => null });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', reason: 'handshake_unavailable' });
    expect(probes.killed).toEqual([]);
  });

  test('a genuine own older relay with a valid live handshake is replaced', async () => {
    const probes = makeProbes();
    expect(await prepare(probes, '0.0.123', '0.0.124')).toEqual({ status: 'replaced', pid: HOLDER_PID });
    expect(probes.killed).toEqual([HOLDER_PID]);
  });
});

describe('prepareRelayPortForStartup: identity timeout', () => {
  test('an identity probe that never answers is a refusal, not a kill', async () => {
    const probes = makeProbes({
      identityTimeoutMs: 20,
      readOwnerIdentity: () => new Promise<RelayOwnerIdentity | null>(() => {}),
    });
    const result = await prepare(probes);
    expect(result).toMatchObject({ status: 'refused', code: 'relay_port_held_by_foreign_process', reason: 'identity_timeout' });
    expect(probes.killed).toEqual([]);
  });
});

describe('relay owner identity record', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const posixTest = uid === null ? test.skip : test;

  posixTest('round-trips through a private directory and holds only a home hash', async () => {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), 'relay-identity-test-')), 'owner');
    dirs.push(path.dirname(dir));
    const identity = makeIdentity({ uid: uid!, pid: 4242 });
    await writeRelayOwnerIdentity(identity, dir);
    expect(await readRelayOwnerIdentity(uid!, PORT, dir)).toEqual(identity);
    expect(identity.homeId).toMatch(/^[0-9a-f]{64}$/);

    await removeRelayOwnerIdentity(uid!, PORT, 9999, dir);
    expect(await readRelayOwnerIdentity(uid!, PORT, dir)).toEqual(identity);
    await removeRelayOwnerIdentity(uid!, PORT, 4242, dir);
    expect(await readRelayOwnerIdentity(uid!, PORT, dir)).toBeNull();
  });

  posixTest('ignores a record in a directory other users can write', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-identity-test-'));
    dirs.push(dir);
    writeFileSync(path.join(dir, `owner-${PORT}.json`), JSON.stringify(makeIdentity({ uid: uid! })));
    chmodSync(dir, 0o777);
    expect(await readRelayOwnerIdentity(uid!, PORT, dir)).toBeNull();
  });

  test('parses the real uid from a proc status file only when real and effective agree', () => {
    expect(parseProcStatusRealUid('Name:\tx\nUid:\t1500\t1500\t1500\t1500\n')).toBe(1500);
    expect(parseProcStatusRealUid('Uid:\t1500\t0\t0\t0\n')).toBeNull();
    expect(parseProcStatusRealUid('Name:\tx\n')).toBeNull();
  });
});
