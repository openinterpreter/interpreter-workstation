import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  ensureBrowserExtensionRelayRunning,
  getBrowserExtensionRelayStatus,
  setRelayPortOwnershipProbesFactoryForTests,
  type RelayOwnerIdentity,
  type RelayPortOwnershipProbes,
} from './browserExtensionRelay';

// Drives the real startup entry point with a synthetic bundled relay tree, a
// mocked /version responder and mocked port/process probes. Nothing is signalled.
const PORT = 19988;
const BUNDLED_VERSION = '0.0.124';
const FOREIGN_VERSION = '999.0.0';
const HOLDER_PID = 4200;
const SELF_UID = 1500;
const HOLDER_START = 'linux:synthetic-boot-a:123456';
const HOME_SECRET = Buffer.alloc(32, 7);
const NONCE = 'a'.repeat(64);

const originalFetch = globalThis.fetch;
const processWithResources = process as NodeJS.Process & { resourcesPath?: string };
const originalResourcesPath = processWithResources.resourcesPath;
const originalUserDataDir = process.env.INTERPRETER_USER_DATA_DIR;
const tempDirs: string[] = [];

function writeTreeFile(filePath: string, contents: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, contents);
}

function writeSyntheticRelayTree(runtimeDir: string, version: string): void {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ version }),
    'dist/start-relay-server.js': 'export {};\n',
    'dist/extension/manifest.json': '{}',
    'node_modules/hono/package.json': JSON.stringify({ version: '0.0.0' }),
  };
  const hash = createHash('sha256');
  let totalBytes = 0;
  const relativePaths = Object.keys(files).sort((left, right) => left.localeCompare(right));
  for (const relativePath of relativePaths) {
    const contents = Buffer.from(files[relativePath], 'utf8');
    hash.update('F\0');
    hash.update(relativePath);
    hash.update('\0');
    hash.update(String(contents.byteLength));
    hash.update('\0');
    hash.update(contents);
    totalBytes += contents.byteLength;
  }
  for (const [relativePath, contents] of Object.entries(files)) {
    writeTreeFile(path.join(runtimeDir, relativePath), contents);
  }
  writeTreeFile(path.join(runtimeDir, 'runtime-manifest.json'), JSON.stringify({
    schemaVersion: 1,
    packageVersion: version,
    fileCount: relativePaths.length,
    totalBytes,
    treeSha256: hash.digest('hex'),
  }));
}

function homeId(): string {
  return createHash('sha256').update('/synthetic/home-a/.openinterpreter').digest('hex');
}

function identity(): RelayOwnerIdentity {
  return {
    schema: 2,
    port: PORT,
    pid: HOLDER_PID,
    uid: SELF_UID,
    homeId: homeId(),
    version: FOREIGN_VERSION,
    processStart: HOLDER_START,
    handshakePort: 40123,
  } as RelayOwnerIdentity;
}

function mac(secret: Buffer, nonce: string, id: RelayOwnerIdentity): string {
  return createHmac('sha256', secret)
    .update(['relay-owner-v1', nonce, id.pid, id.processStart, id.homeId, id.version].join('\n'))
    .digest('hex');
}

function installProbes(overrides: Partial<RelayPortOwnershipProbes>): number[] {
  const killed: number[] = [];
  setRelayPortOwnershipProbesFactoryForTests(() => ({
    currentPid: 4100,
    currentUid: SELF_UID,
    homeId: homeId(),
    identityTimeoutMs: 50,
    handshakeTimeoutMs: 50,
    isPortAvailable: async () => false,
    listListenerPids: async () => [HOLDER_PID],
    readProcessUid: async () => SELF_UID,
    readProcessStart: async () => HOLDER_START,
    readOwnerIdentity: async () => identity(),
    readHomeSecret: async () => HOME_SECRET,
    requestHandshake: async (id: RelayOwnerIdentity, nonce: string) => ({
      pid: id.pid,
      version: id.version,
      mac: mac(HOME_SECRET, nonce, id),
    }),
    createNonce: () => NONCE,
    kill: (pid: number) => {
      killed.push(pid);
    },
    ...overrides,
  }) as RelayPortOwnershipProbes);
  return killed;
}

beforeEach(() => {
  const root = mkdtempSync(path.join(tmpdir(), 'relay-reuse-guard-test-'));
  tempDirs.push(root);
  writeSyntheticRelayTree(path.join(root, 'resources', 'browser-extension-relay'), BUNDLED_VERSION);
  processWithResources.resourcesPath = path.join(root, 'resources');
  process.env.INTERPRETER_USER_DATA_DIR = path.join(root, 'user-data');
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/version')) {
      return new Response(JSON.stringify({ version: FOREIGN_VERSION }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  processWithResources.resourcesPath = originalResourcesPath;
  if (originalUserDataDir === undefined) {
    delete process.env.INTERPRETER_USER_DATA_DIR;
  } else {
    process.env.INTERPRETER_USER_DATA_DIR = originalUserDataDir;
  }
  setRelayPortOwnershipProbesFactoryForTests(null);
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('existing relay reuse requires live ownership', () => {
  test('a foreign responder reporting a high version with no identity is refused, not ready, not killed', async () => {
    const killed = installProbes({ readOwnerIdentity: async () => null });
    await expect(ensureBrowserExtensionRelayRunning()).rejects.toMatchObject({
      code: 'relay_port_held_by_foreign_process',
      reason: 'identity_missing',
    });
    expect(getBrowserExtensionRelayStatus().phase).not.toBe('ready');
    expect(killed).toEqual([]);
  });

  test('a foreign responder reporting a high version with an invalid HMAC is refused, not ready, not killed', async () => {
    const killed = installProbes({
      requestHandshake: async (id: RelayOwnerIdentity, nonce: string) => ({
        pid: id.pid,
        version: id.version,
        mac: mac(Buffer.alloc(32, 9), nonce, id),
      }),
    });
    await expect(ensureBrowserExtensionRelayRunning()).rejects.toMatchObject({
      code: 'relay_port_held_by_foreign_process',
      reason: 'handshake_mismatch',
    });
    expect(getBrowserExtensionRelayStatus().phase).not.toBe('ready');
    expect(killed).toEqual([]);
  });

  test('a foreign responder from another user is refused, not ready, not killed', async () => {
    const killed = installProbes({ readProcessUid: async () => SELF_UID + 1 });
    await expect(ensureBrowserExtensionRelayRunning()).rejects.toMatchObject({
      code: 'relay_port_held_by_foreign_process',
      reason: 'uid_mismatch',
    });
    expect(getBrowserExtensionRelayStatus().phase).not.toBe('ready');
    expect(killed).toEqual([]);
  });

  test('this service\'s own newer relay with a valid live handshake is reused without a kill', async () => {
    const killed = installProbes({});
    await ensureBrowserExtensionRelayRunning();
    const status = getBrowserExtensionRelayStatus();
    expect(status.phase).toBe('ready');
    expect(status.version).toBe(FOREIGN_VERSION);
    expect(status.ownsRelayProcess).toBe(false);
    expect(killed).toEqual([]);
  });
});
