import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  computeRelayHandshakeMac,
  computeRelayHomeId,
  parseProcStatStartTime,
  readOrCreateRelayHomeSecret,
  requestRelayOwnerHandshake,
  startRelayOwnerHandshakeServer,
} from './browserExtensionRelay';

// Synthetic fixtures only. The handshake test uses a loopback listener on an
// ephemeral port and signals no process.
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'relay-home-secret-test-'));
  dirs.push(dir);
  return dir;
}

const uid = typeof process.getuid === 'function' ? process.getuid() : null;
const posixTest = uid === null ? test.skip : test;

describe('relay owner handshake', () => {
  test('a live handshake answers the nonce with a MAC the verifier can recompute', async () => {
    const secret = Buffer.alloc(32, 3);
    const owner = {
      secret,
      pid: 4200,
      processStart: 'linux:synthetic-boot-a:123456',
      homeId: computeRelayHomeId('/synthetic/home-a/.openinterpreter'),
      version: '0.0.123',
    };
    const server = await startRelayOwnerHandshakeServer(owner);
    try {
      const nonce = 'c'.repeat(64);
      const response = await requestRelayOwnerHandshake(server.port, nonce, 1_000);
      expect(response).toEqual({
        pid: owner.pid,
        version: owner.version,
        mac: computeRelayHandshakeMac(secret, { ...owner, nonce }),
      });
      expect(response!.mac).not.toBe(computeRelayHandshakeMac(Buffer.alloc(32, 4), { ...owner, nonce }));
    } finally {
      server.close();
    }
  });

  test('a malformed nonce gets no answer', async () => {
    const server = await startRelayOwnerHandshakeServer({
      secret: Buffer.alloc(32, 3),
      pid: 4200,
      processStart: 'synthetic',
      homeId: computeRelayHomeId('/synthetic/home-a/.openinterpreter'),
      version: '0.0.123',
    });
    try {
      expect(await requestRelayOwnerHandshake(server.port, 'not-hex', 1_000)).toBeNull();
    } finally {
      server.close();
    }
  });

  test('nothing listening resolves to no answer', async () => {
    const server = await startRelayOwnerHandshakeServer({
      secret: Buffer.alloc(32, 3),
      pid: 4200,
      processStart: 'synthetic',
      homeId: computeRelayHomeId('/synthetic/home-a/.openinterpreter'),
      version: '0.0.123',
    });
    const { port } = server;
    server.close();
    expect(await requestRelayOwnerHandshake(port, 'c'.repeat(64), 500)).toBeNull();
  });
});

describe('relay home secret', () => {
  posixTest('is created once with mode 0600 and read back unchanged', async () => {
    const home = makeTempHome();
    const created = await readOrCreateRelayHomeSecret(uid!, home, { create: true });
    expect(created?.length).toBe(32);
    expect(statSync(path.join(home, 'browser-relay-owner.key')).mode & 0o777).toBe(0o600);
    expect(await readOrCreateRelayHomeSecret(uid!, home)).toEqual(created);
    expect(await readOrCreateRelayHomeSecret(uid!, home, { create: true })).toEqual(created);
  });

  posixTest('is not trusted when other users can read it', async () => {
    const home = makeTempHome();
    const secretPath = path.join(home, 'browser-relay-owner.key');
    writeFileSync(secretPath, 'd'.repeat(64));
    chmodSync(secretPath, 0o644);
    expect(await readOrCreateRelayHomeSecret(uid!, home)).toBeNull();
  });

  posixTest('is not created by a reader', async () => {
    expect(await readOrCreateRelayHomeSecret(uid!, makeTempHome())).toBeNull();
  });
});

describe('parseProcStatStartTime', () => {
  test('reads field 22 even when the command name contains spaces and parentheses', () => {
    const tail = ['S', ...Array.from({ length: 18 }, (_, i) => String(i + 4)), '777000', '0', '0'].join(' ');
    expect(parseProcStatStartTime(`4200 (bun) ${tail}`)).toBe('777000');
    expect(parseProcStatStartTime(`4200 (a b) c)) ${tail}`)).toBe('777000');
    expect(parseProcStatStartTime('4200 no-comm')).toBeNull();
  });

  test('matches the live start time format of this process on Linux', async () => {
    if (process.platform !== 'linux') {
      return;
    }
    const { readFileSync } = await import('node:fs');
    expect(parseProcStatStartTime(readFileSync(`/proc/${process.pid}/stat`, 'utf8'))).toMatch(/^\d+$/);
  });
});
