import { expect, test, vi } from 'vitest';
import { listProfiles, setDefaultProfile } from './profiles';

const load = vi.hoisted(() => vi.fn());
vi.mock('../configStore', () => ({
  loadConfigWithModelState: load,
  setDefaultProfileId: vi.fn(),
  getDefaultProfileId: async () => 'local',
  getFastProfileId: async () => null,
}));
vi.mock('./broadcast', () => ({ broadcastEvent: vi.fn() }));
vi.mock('./providers', () => ({ getClaudeCodeStatus: async () => ({ installed: false }) }));

test('a post-save profile list never joins a pre-save read', async () => {
  let finish!: (value: unknown) => void;
  load.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ defaultProfileId: 'local', retiredSelections: { fast: true } });
  const old = listProfiles();
  await setDefaultProfile('local');
  const current = listProfiles();
  finish({ defaultProfileId: 'remote', fastProfileId: 'remote' });
  expect((await old).defaultProfileId).toBe('remote');
  expect(await current).toMatchObject({ defaultProfileId: 'local', retiredSelections: { fast: true } });
  expect(load).toHaveBeenCalledTimes(2);
});

test('a fresh delivery check observes indirect provider changes without exposing the record', async () => {
  const { getProfile } = await import('./profiles');
  const profile = { id: 'saved', provider: 'api', providerId: 'indirect', modelId: 'model' };
  const provider = { id: 'indirect', type: 'api', baseURL: 'https://one.invalid', updatedAt: 10 };
  const snapshot = (record: typeof provider) => ({ profiles: [profile], providers: { indirect: record } });
  load.mockResolvedValue(snapshot(provider));
  const [original] = (await listProfiles()).profiles;
  expect(original.destinationRevision).toMatch(/^[a-f0-9]{64}$/);
  expect(original).toEqual({ ...profile, destinationRevision: original.destinationRevision });
  expect(await getProfile('saved')).toEqual(original);
  for (const changed of [{ ...provider, updatedAt: 11 }, { ...provider, baseURL: 'https://two.invalid' }]) {
    load.mockResolvedValue(snapshot(changed));
    const current = await getProfile('saved');
    expect(current.destinationRevision).toBeTruthy();
    expect(current.destinationRevision).not.toBe(original.destinationRevision);
  }
  for (const config of [{ profiles: [profile] },
    snapshot({ ...provider, baseURL: 'https://oi-new-api.fly.dev/v1' }),
    { ...snapshot(provider), profiles: [{ ...profile, baseURL: 'https://different.invalid' }] }]) {
    load.mockResolvedValue(config);
    expect((await getProfile('saved')).destinationRevision).toBeNull();
  }
});
