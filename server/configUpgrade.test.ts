import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CURRENT_CONFIG_VERSION, migrateConfig } from './configMigrations';
import { configStoreFs, upgradeSettings } from './configUpgrade';
import type { AppConfig } from './configStore';

const originalFs = { ...configStoreFs };
const prepare = async (config: AppConfig) => migrateConfig(config);
const prior = JSON.stringify({
  configVersion: 11, agents: { demo: { apiKeys: { demo: 'synthetic' } } },
  theme: 'dark', language: 'en', telemetryEnabled: false, zoomFactor: 1.2,
  userName: 'Example', lastWorkspace: '/example', codexSandboxMode: 'read-only',
  authToken: 'synthetic', refreshToken: 'synthetic', unknown: { extra: 'synthetic' },
  skillFolders: ['synthetic'], primaryColor: 'synthetic',
  profiles: [{ id: 'example', apiKey: 'synthetic' }],
  mcpServers: { demo: { env: { EXAMPLE: 'synthetic' } } },
});

describe('settings upgrade on disk', () => {
  let dir: string;
  let path: string;
  let legacy: string;
  let backup: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'settings-upgrade-'));
    path = join(dir, 'config.json');
    legacy = join(dir, 'legacy.json');
    backup = path + '.pre-migration-v' + CURRENT_CONFIG_VERSION;
  });
  afterEach(async () => {
    Object.assign(configStoreFs, originalFs);
    await rm(dir, { recursive: true, force: true });
  });

  test('backs up only validated preferences before mutation and protects both files', async () => {
    await writeFile(path, prior, { mode: 0o644 });
    await upgradeSettings(path, legacy, async config => {
      expect(JSON.parse(await readFile(backup, 'utf8'))).toEqual({
        configVersion: 11, theme: 'dark', language: 'en', telemetryEnabled: false,
        zoomFactor: 1.2, codexSandboxMode: 'read-only',
      });
      expect(await readFile(path, 'utf8')).toBe(prior);
      return migrateConfig(config);
    });
    const upgraded = JSON.parse(await readFile(path, 'utf8'));
    expect(upgraded.lastMigrationBackupPath).toBe(backup);
    expect(upgraded.onboardingState.completed).toBe(true);
    expect(upgraded.codexSandboxMode).toBe('read-only');
    if (process.platform !== 'win32') {
      for (const file of [backup, path]) expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    await upgradeSettings(path, legacy, prepare);
    expect(await readdir(dir)).toHaveLength(2);
  });

  test('backup failure leaves the legacy source untouched and allows retry', async () => {
    await writeFile(legacy, prior);
    configStoreFs.open = async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
    await expect(upgradeSettings(path, legacy, prepare)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(await readFile(legacy, 'utf8')).toBe(prior);
    expect(await readdir(dir)).toEqual(['legacy.json']);
    configStoreFs.open = originalFs.open;
    expect(await upgradeSettings(path, legacy, prepare)).toBe(true);
    expect(JSON.parse(await readFile(path, 'utf8')).configVersion).toBe(CURRENT_CONFIG_VERSION);
  });

  test('a failed replacement and retry preserve every earlier backup', async () => {
    await writeFile(path, prior);
    await writeFile(backup, 'earlier');
    configStoreFs.rename = async () => { throw Object.assign(new Error('locked'), { code: 'EBUSY' }); };
    await expect(upgradeSettings(path, legacy, prepare)).rejects.toMatchObject({ code: 'EBUSY' });
    expect(await readFile(path, 'utf8')).toBe(prior);
    const files = await readdir(dir);
    expect(files).toHaveLength(3);
    expect(files.some(name => name.endsWith('.tmp'))).toBe(false);
    configStoreFs.rename = originalFs.rename;
    await upgradeSettings(path, legacy, prepare);
    expect(await readFile(backup, 'utf8')).toBe('earlier');
    const result = JSON.parse(await readFile(path, 'utf8'));
    expect(files.map(name => join(dir, name))).not.toContain(result.lastMigrationBackupPath);
    expect(JSON.parse(await readFile(result.lastMigrationBackupPath, 'utf8')).theme).toBe('dark');
  });

  test('a concurrently created destination wins without losing the legacy source', async () => {
    await writeFile(legacy, prior);
    await expect(upgradeSettings(path, legacy, async config => {
      await writeFile(path, '{"agents":{}}');
      return migrateConfig(config);
    })).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(path, 'utf8')).toBe('{"agents":{}}');
    expect(await readFile(legacy, 'utf8')).toBe(prior);
  });

  test('a changed active file is never replaced by stale migration output', async () => {
    await writeFile(path, prior);
    const newer = JSON.stringify({ agents: {}, configVersion: 11, telemetryEnabled: true });
    await expect(upgradeSettings(path, legacy, async config => {
      await writeFile(path, newer);
      return migrateConfig(config);
    })).rejects.toThrow('Settings changed');
    expect(await readFile(path, 'utf8')).toBe(newer);
  });

  test('invalid active settings never invoke migration, write files or fall back to legacy', async () => {
    await writeFile(legacy, prior);
    const inputs = [
      '{"partial":', '{"configVersion":999}', '{"telemetryEnabled":"false"}',
      '{"onboardingState":null}', '{"onboardingState":{"version":2,"completed":true}}',
      '{"onboardingState":{"version":1,"completed":"false"}}',
    ];
    let prepared = false;
    for (const input of inputs) {
      await writeFile(path, input);
      await expect(upgradeSettings(path, legacy, async () => {
        prepared = true;
        return true;
      })).rejects.toThrow();
      expect(prepared).toBe(false);
      expect(await readFile(path, 'utf8')).toBe(input);
      expect(await readFile(legacy, 'utf8')).toBe(prior);
      expect((await readdir(dir)).sort()).toEqual(['config.json', 'legacy.json']);
    }
  });

  test('a legacy read error leaves the destination absent until a successful retry', async () => {
    const destination = join(dir, 'active', 'config.json');
    await writeFile(legacy, prior);
    const source = {};
    configStoreFs.readFile = async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
    await expect(upgradeSettings(destination, legacy, prepare, source)).rejects.toMatchObject({ code: 'EBUSY' });
    expect(await readdir(dir)).toEqual(['legacy.json']);
    expect(await readFile(legacy, 'utf8')).toBe(prior);
    configStoreFs.readFile = originalFs.readFile;
    await upgradeSettings(destination, legacy, prepare, source);
    const config = JSON.parse(await readFile(destination, 'utf8'));
    expect(config.telemetryEnabled).toBe(false);
    expect(config.onboardingState.completed).toBe(true);
  });

  test('malformed legacy data and unsupported versions are left untouched', async () => {
    for (const input of ['{"partial":', '{"configVersion":"11"}', '{"configVersion":-1}', '{"configVersion":999}']) {
      await writeFile(legacy, input);
      await expect(upgradeSettings(path, legacy, prepare)).rejects.toThrow();
      expect(await readFile(legacy, 'utf8')).toBe(input);
      expect(await readdir(dir)).toEqual(['legacy.json']);
    }
  });
});
