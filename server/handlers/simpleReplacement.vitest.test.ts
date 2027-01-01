import { nativeLocalProfile } from '../../shared/nativeLocal';
import { beforeEach, expect, test, vi } from 'vitest';
import { buildAppManagedModelProviderId } from '../../src/lib/codex/profiles';
import { clearSimplePrimaryThread } from './simplePrimaryThread';
import { destinationRevision } from './profileDestination';

const { load, save, models, configRead, interpreterLocalList } = vi.hoisted(() => ({
  interpreterLocalList: vi.fn(), load: vi.fn(), save: vi.fn(), models: vi.fn(), configRead: vi.fn(),
}));
// These routing tests must never load the native desktop input driver.
vi.mock("@nut-tree-fork/nut-js", () => ({ Key: {} }));
vi.mock('../configStore', async importOriginal => ({
  ...await importOriginal<typeof import('../configStore')>(),
  loadConfig: load, saveConfig: save, loadConfigWithModelState: models,
  getProfile: async () => (await models()).profiles[0],
}));
vi.mock('../simpleProjects', () => ({ previewFreshPrimaryProject: () => '/project' }));
vi.mock('../simpleWorkspace', () => ({ getSimpleWorkspacePath: async () => '/workspace' }));
vi.mock('../utils/codexServiceBridge', () => {
  const client = { configRead, interpreterLocalList, connectedRuntimeGeneration: () => 1 };
  return { getCodexClient: () => client };
});

const profile = { id: 'new', name: 'Replacement', provider: 'api' as const, isBuiltin: false,
  modelId: 'example-model', baseURL: 'https://new.invalid/v1', codexProfileId: 'test-preset', apiKey: 'synthetic' };
const selected = { agents: {}, profiles: [profile], defaultProfileId: 'new' };
const request = { expectedThreadId: 'old-thread', expectedWorkspace: '/workspace', profileId: 'new',
  destinationRevision: destinationRevision(profile, selected)! };

beforeEach(() => {
  load.mockResolvedValue({ simpleWorkspacePath: '/workspace', simplePrimaryThreads: { '/workspace': 'old-thread' } });
  models.mockResolvedValue(selected);
  configRead.mockResolvedValue({ config: {} });
});

test.each(['retired', 'project collision', 'different', 'unknown', 'stale revision', 'other primary', 'other workspace', 'ok'])(
  'checks the resolved managed provider before detaching: %s', async kind => {
    const id = buildAppManagedModelProviderId(profile.codexProfileId);
    if (kind === 'retired' || kind === 'different') configRead.mockResolvedValue({ config: { model_providers: {
      [id]: { base_url: kind === 'retired' ? 'https://oi-new-api.fly.dev/v1' : 'https://elsewhere.invalid' },
    } } });
    if (kind === 'project collision') configRead.mockImplementation(async ({ cwd }) => ({
      config: cwd === '/project' ? { model_providers: { [id]: { base_url: 'https://oi-new-api.fly.dev/v1' } } } : {},
    }));
    if (kind === 'unknown') configRead.mockRejectedValue(new Error('private synthetic diagnostic'));
    if (kind === 'other primary') load.mockResolvedValue({ simplePrimaryThreads: { '/workspace': 'other-thread' } });
    const result = clearSimplePrimaryThread({ ...request,
      ...(kind === 'stale revision' && { destinationRevision: 'obsolete' }),
      ...(kind === 'other workspace' && { expectedWorkspace: '/old' }) });
    if (kind === 'ok') {
      await expect(result).resolves.toEqual({ threadId: null });
      expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ simplePrimaryThreads: {} }));
    } else {
      await expect(result).rejects.toThrow(/Cannot verify|changed/);
      expect(save).not.toHaveBeenCalled();
    }
    if (kind === 'project collision' || kind === 'ok') expect(configRead).toHaveBeenCalledWith({ cwd: '/project' });
    if (kind !== 'other workspace') expect(configRead).toHaveBeenCalledWith({ cwd: '/workspace' });
  },
);

test.each(['verified', 'gateway', 'missing', 'wrong model'])('checks built-in Local before detaching: %s', async kind => {
  const model = { id: 'fixture', displayName: 'Example', downloaded: true, sizeBytes: 10 };
  const local = nativeLocalProfile(model);
  const state = { agents: {}, profiles: [local], defaultProfileId: local.id };
  models.mockResolvedValue(state);
  interpreterLocalList.mockResolvedValue({ engineAvailable: kind !== 'missing',
    models: [kind === 'wrong model' ? { ...model, id: 'other' } : model] });
  if (kind === 'gateway') configRead.mockResolvedValue({ config: { model_providers: { local: {} } } });
  const result = clearSimplePrimaryThread({ ...request, profileId: local.id, destinationRevision: destinationRevision(local, state)! });
  if (kind === 'verified') {
    await expect(result).resolves.toEqual({ threadId: null });
    expect(interpreterLocalList).toHaveBeenCalledExactlyOnceWith({ model: model.id });
    expect(configRead).toHaveBeenCalledWith({ cwd: '/project' });
    expect(save).toHaveBeenCalledOnce();
  } else {
    await expect(result).rejects.toThrow(/Cannot verify/);
    expect(save).not.toHaveBeenCalled();
  }
});
