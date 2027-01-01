// @vitest-environment node
import { parse, stringify } from 'smol-toml';
import { expect, test, vi } from 'vitest';
import type { v2 } from './handlers/codex-generated-types/index';
import { nativeLocalProfile } from '../shared/nativeLocal';
import { addProfile, saveSetupSelection, clearConfigCache, getProfile, updateProfile } from './configStore';
import { profileToModelConfig, type Profile } from '../shared/types/profile';

const store = vi.hoisted(() => ({ toml: '', fail: false, version: 0, available: true, allowed: true }));
vi.mock('./utils/codexServiceBridge', () => {
  const client = {
    connectedRuntimeGeneration: () => 1,
    interpreterLocalList: async () => ({
      engineAvailable: store.available,
      models: [{ id: 'fixture', displayName: 'Fixture', sizeBytes: 10, downloaded: true }],
    }),
    interpreterHarnessList: async () => ({
      source: { owner: 'test', legacy: false },
      data: store.allowed ? [
        { id: 'minimal', configName: 'minimal', label: 'Minimal', description: '', isRecommended: true },
        { id: 'terminus', configName: 'terminus', label: 'Terminus', description: '', isRecommended: false },
      ] : [],
    }),
    configRead: async () => ({ layers: [{ name: { type: 'user', file: '/synthetic/config.toml' }, version: String(store.version), config: parse(store.toml) }] }),
    configBatchWrite: async ({ edits, expectedVersion }: v2.ConfigBatchWriteParams) => {
      expect(expectedVersion).toBe(String(store.version));
      if (store.fail) throw Error('Synthetic rejection');
      const section = edits.find(edit => edit.keyPath === 'interpreter_app');
      expect(section?.mergeStrategy).toBe('replace');
      const values = JSON.parse(JSON.stringify(Object.fromEntries(edits.map(e => [e.keyPath, e.value]))));
      store.toml = stringify(values);
      return { version: String(++store.version) };
    },
  };
  return { getCodexClient: () => client };
});
vi.mock('./utils/legacyMcpOAuthMigration', () => ({
  migrateLegacyMcpOAuthToCodex: async () => ({ changed: false }),
}));
vi.mock('./handlers/broadcast', () => ({ broadcastEvent: vi.fn() }));
vi.mock('./configMigrations', () => ({ CURRENT_CONFIG_VERSION: 0, migrateConfig: () => false }));
vi.mock('conf', () => ({ default: class {
  private state = { agents: {} };
  get store() { return structuredClone(this.state); }
  set store(value) { this.state = structuredClone(value); }
} }));

test('profile choice survives IPC and TOML, resets explicitly and stays committed on failed writes', async () => {
  const profile: Profile = {
    id: 'custom:synthetic', name: 'Synthetic', provider: 'local', isBuiltin: false,
    modelId: 'fixture-a', providerId: 'builtin:local', codexProfileId: 'ollama',
    baseURL: 'http://127.0.0.1:11434/v1', harness: null,
  };
  await addProfile(profile);
  clearConfigCache();
  expect((await getProfile(profile.id))?.harness).toBe('');
  await updateProfile(profile.id, { harness: 'minimal' });
  await updateProfile(profile.id, { modelId: 'fixture-b' });
  const reopened = await getProfile(profile.id);
  expect(reopened).toMatchObject({ modelId: 'fixture-b', harness: 'minimal' });
  expect(profileToModelConfig(reopened!).harness).toBe('minimal');

  const before = store.toml;
  store.fail = true;
  await expect(updateProfile(profile.id, { harness: 'auto' })).rejects.toThrow('Synthetic rejection');
  await expect(addProfile({ ...profile, id: 'custom:failed' })).rejects.toThrow('Synthetic rejection');
  expect(store.toml).toBe(before);
  expect((await getProfile(profile.id))?.harness).toBe('minimal');
  expect(await getProfile('custom:failed')).toBeUndefined();

  store.fail = false;
  await updateProfile(profile.id, { harness: 'auto' });
  clearConfigCache();
  expect(await getProfile(profile.id)).not.toHaveProperty('harness');
  await updateProfile(profile.id, { harness: 'fixture-mode' });
  await updateProfile(profile.id, { name: 'Renamed' });
  expect((await getProfile(profile.id))?.harness).toBe('fixture-mode');
});

test('rebuilt selections persist, reject failed replacement, and clear without restoring a stale key', async () => {
  const profile: Profile = {
    id: 'custom:rebuilt', name: 'Fixture', provider: 'api', isBuiltin: false,
    modelId: 'fixture-a', codexProfileId: 'custom', harness: 'codex',
    baseURL: 'https://fixture.example.test/v1', environmentKey: 'FIXTURE_MODEL_KEY', wireApi: 'chat',
  };
  await addProfile(profile);
  for (const harness of ['codex', 'minimal', 'terminus']) {
    await updateProfile(profile.id, { harness });
    clearConfigCache();
    const saved = await getProfile(profile.id);
    expect(profileToModelConfig(saved!).harness).toBe(harness);
    store.fail = true;
    await expect(updateProfile(profile.id, { harness: 'auto' })).rejects.toThrow();
    store.fail = false;
    clearConfigCache();
    expect((await getProfile(profile.id))?.harness).toBe(harness);
  }
  await updateProfile(profile.id, { harness: 'auto' });
  clearConfigCache();
  expect(await getProfile(profile.id)).not.toHaveProperty('harness');
});

test('only the harness of an existing verified Local profile can change', async () => {
  const profile = nativeLocalProfile({ id: 'fixture', displayName: 'Fixture', sizeBytes: 10, downloaded: true });
  const selection = { profiles: [profile], defaultProfileId: profile.id, previousDefaultId: null,
    existingIds: [] };
  await expect(saveSetupSelection({ ...selection, profiles: [{ ...profile, harness: 'minimal' }] })).resolves.toBeNull();
  await expect(saveSetupSelection(selection)).resolves.toMatchObject({ defaultProfileId: profile.id });
  await updateProfile(profile.id, { harness: 'terminus' });
  clearConfigCache();
  expect(await getProfile(profile.id)).toEqual({ ...profile, harness: 'terminus' });
  for (const changes of [{ harness: 'minimal', modelId: 'other' }, { harness: 'minimal', baseURL: 'https://example.invalid' },
    { harness: null }, { harness: 'native' }, { harness: 'codex' }]) {
    await expect(updateProfile(profile.id, changes)).rejects.toThrow();
  }
  store.available = false;
  await expect(updateProfile(profile.id, { harness: 'minimal' })).rejects.toThrow();
  store.available = true;
  store.allowed = false;
  await expect(updateProfile(profile.id, { harness: 'minimal' })).rejects.toThrow();
  clearConfigCache();
  expect(await getProfile(profile.id)).toEqual({ ...profile, harness: 'terminus' });
  await updateProfile(profile.id, { harness: 'auto' });
  clearConfigCache();
  expect(await getProfile(profile.id)).toEqual(profile);
});
