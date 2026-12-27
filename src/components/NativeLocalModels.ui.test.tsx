import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { type LocalCatalog, type LocalProgress, type NativeLocalIpc, nativeLocalProfile, validDownloadId } from '../../shared/nativeLocal';
import { findMatchingProfile, profileToModelConfig } from '../../shared/types/profile';
import { createAgentTab, createDefaultLayoutState } from '../utils/layoutHelpers';
import { flushLayoutState, loadLayoutState, clearLayoutState } from '../utils/layoutPersistence';
import { syncAgentProfileTabs } from '../utils/syncAgentProfileTabs';
import { buildProviderMenuEntries, profileToOixProviderId } from '../lib/providers/interpreterProviderMenu';
import { buildStreamRequestBody } from '../hooks/use-chat';
import { NativeLocalModels } from './NativeLocalModels';

const rpc = vi.hoisted(() => ({
  list: vi.fn<NativeLocalIpc['list']>(),
  acquire: vi.fn<NativeLocalIpc['acquire']>(),
  cancel: vi.fn<NativeLocalIpc['cancel']>(),
  onProgress: vi.fn<NativeLocalIpc['onProgress']>(),
}));
const mocks = vi.hoisted(() => ({
  save: vi.fn(), selected: vi.fn(), client: vi.fn(), profiles: vi.fn(),
}));
vi.mock('../api', () => ({ getProfiles: mocks.profiles }));
vi.mock('../ipc', async original => ({
  ...await original<typeof import('../ipc')>(), getNativeLocal: mocks.client,
  providers: { saveSetupSelection: mocks.save },
}));

const item = { id: 'sample/Exact:Q4', displayName: 'Sample', sizeBytes: 1234567890, downloaded: false };
const offer = { engineAvailable: true, models: [item] };
const ready = { ...offer, models: [{ ...item, downloaded: true }] };
const receipt = { model: item.id, sizeBytes: item.sizeBytes };
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: () => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  mocks.client.mockReturnValue(rpc);
  mocks.profiles.mockResolvedValue({ profiles: [{ id: 'other' }], defaultProfileId: 'other' });
  mocks.save.mockResolvedValue('saved');
  rpc.onProgress.mockReturnValue(vi.fn());
  rpc.list.mockResolvedValue(offer);
  rpc.acquire.mockResolvedValue(receipt);
  rpc.cancel.mockResolvedValue({ cancelled: true });
});

function open() {
  const view = render(<NativeLocalModels onSelected={mocks.selected} />);
  expect(rpc.list).not.toHaveBeenCalled();
  click('Check availability');
  return view;
}

test.each([
  [null, /doesn’t support/],
  [{ engineAvailable: false, models: ready.models }, /engine missing/],
  [{ engineAvailable: true, models: [] }, /No Local models/],
] as const)('unsupported, missing engine or restricted catalog has no actions (%#)', async (catalog, text) => {
  rpc.list.mockResolvedValueOnce(catalog as LocalCatalog | null);
  open();
  expect(await screen.findByText(text)).toBeVisible();
  expect(screen.queryByRole('button', { name: /Download|Use for/ })).toBeNull();
  expect(mocks.save).not.toHaveBeenCalled();
});

test('no desktop bridge means no card, discovery or fallback', () => {
  mocks.client.mockReturnValue(null);
  render(<NativeLocalModels onSelected={mocks.selected} />);
  expect(screen.queryByText('Local')).toBeNull();
  expect(rpc.list).not.toHaveBeenCalled();
});

test('consent shows exact size, filters progress and requires explicit selection after verification', async () => {
  const pending = deferred<typeof receipt>();
  rpc.acquire.mockReturnValueOnce(pending.promise);
  rpc.list.mockResolvedValueOnce(offer).mockResolvedValue(ready);
  open();
  expect(await screen.findByText('Sample · 1.2 GB')).toBeVisible();
  expect(screen.getByText(/1,234,567,890 bytes/)).not.toBeVisible();
  fireEvent.click(screen.getByText('Model details'));
  expect(screen.getByText(/1,234,567,890 bytes/)).toBeVisible();
  expect(rpc.acquire).not.toHaveBeenCalled();
  const download = screen.getByRole('button', { name: 'Download' });
  fireEvent.click(download);
  fireEvent.click(download);
  expect(rpc.acquire).toHaveBeenCalledOnce();
  const attempt = rpc.acquire.mock.calls[0][0];
  expect(validDownloadId(attempt.downloadId)).toBe(true);
  expect(attempt.model).toBe(item.id);
  const update = rpc.onProgress.mock.calls[0][0];
  const event: LocalProgress = { ...attempt, downloadedBytes: 500, totalBytes: item.sizeBytes };
  act(() => {
    update(event);
    update({ ...event, downloadedBytes: 800, model: 'different' });
    update({ ...event, downloadedBytes: 800, downloadId: crypto.randomUUID() });
    update({ ...event, downloadedBytes: 800, totalBytes: 801 });
    update({ ...event, downloadedBytes: 499 });
  });
  expect(screen.getByRole('progressbar')).toHaveAttribute('value', '500');
  await act(async () => pending.resolve(receipt));
  expect(rpc.list).toHaveBeenCalledTimes(2);
  expect(await screen.findByText('Downloaded and verified')).toBeVisible();
  expect(mocks.save).not.toHaveBeenCalled();
  click('Use for new chats');
  await waitFor(() => expect(mocks.selected).toHaveBeenCalledOnce());
  const saved = nativeLocalProfile(ready.models[0]);
  expect(mocks.save).toHaveBeenCalledExactlyOnceWith({
    profiles: [saved], defaultProfileId: saved.id, existingIds: ['other'], previousDefaultId: 'other',
  });
  const config = profileToModelConfig(mocks.save.mock.calls[0][0].profiles[0]);
  const body = buildStreamRequestBody({ profileId: config.profileId!, threadId: null, message: '',
    attachments: [], skills: [], options: { model: config.modelId, codexProfileId: config.codexProfileId,
      customEndpoint: config.baseURL, customApiKey: config.apiKey } });
  expect(body.profileId).toBe(saved.id);
  expect(body.model).toBe(item.id);
  expect(body.codexProfileId).toBe('local');
  expect(body.threadId).toBeNull();
  expect(body.customEndpoint).toBeUndefined();
  expect(body.customApiKey).toBeUndefined();
});

test('accepting cancellation is not completion, retry gets a fresh id and ignores late progress', async () => {
  const first = deferred<typeof receipt>();
  const second = deferred<typeof receipt>();
  rpc.acquire.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const view = open();
  fireEvent.click(await screen.findByText('Download'));
  const old = rpc.acquire.mock.calls[0][0];
  click('Cancel');
  expect(await screen.findByText(/Cancellation accepted/)).toBeVisible();
  expect(rpc.cancel).toHaveBeenCalledExactlyOnceWith({ downloadId: old.downloadId });
  expect(screen.getByText('Refresh Local')).toBeDisabled();
  await act(async () => first.reject());
  expect(screen.getByRole('alert')).toHaveTextContent('cancelled');
  click('Refresh Local');
  fireEvent.click(await screen.findByText('Download'));
  expect(rpc.acquire.mock.calls[1][0].downloadId).not.toBe(old.downloadId);
  act(() => rpc.onProgress.mock.calls[0][0]({ ...old, totalBytes: item.sizeBytes, downloadedBytes: 70 }));
  expect(screen.getByRole('progressbar')).toHaveAttribute('value', '0');
  view.unmount();
  expect(rpc.cancel).toHaveBeenCalledTimes(2);
  await act(async () => second.resolve(receipt));
  expect(rpc.list).toHaveBeenCalledTimes(2);
  expect(mocks.save).not.toHaveBeenCalled();
});

test('a false cancel and a late verified receipt never select a model', async () => {
  const pending = deferred<typeof receipt>();
  rpc.acquire.mockReturnValueOnce(pending.promise);
  rpc.cancel.mockResolvedValueOnce({ cancelled: false });
  rpc.list.mockResolvedValueOnce(offer).mockResolvedValue(ready);
  open();
  fireEvent.click(await screen.findByText('Download'));
  click('Cancel');
  expect(await screen.findByText(/Cancellation not confirmed/)).toBeVisible();
  await act(async () => pending.resolve(receipt));
  expect(screen.getByText('Downloaded and verified')).toBeVisible();
  expect(mocks.save).not.toHaveBeenCalled();
});

test.each(['wrong model', 'size mismatch', 'unverified', 'disconnected'])('failure remains retryable: %s', async failure => {
  if (failure === 'wrong model') rpc.acquire.mockResolvedValueOnce({ ...receipt, model: 'other' });
  if (failure === 'size mismatch') rpc.acquire.mockResolvedValueOnce({ ...receipt, sizeBytes: 1 });
  if (failure === 'disconnected') rpc.acquire.mockRejectedValueOnce(new Error('private detail'));
  open();
  fireEvent.click(await screen.findByText('Download'));
  expect(await screen.findByRole('alert')).not.toHaveTextContent('private detail');
  expect(screen.queryByText('Use for new chats')).toBeNull();
  expect(mocks.save).not.toHaveBeenCalled();
  expect(screen.getByText('Refresh Local')).toBeEnabled();
});

test('offline verified model can be selected without download, failed save never advances', async () => {
  rpc.list.mockResolvedValue(ready);
  mocks.save.mockResolvedValueOnce('changed');
  open();
  fireEvent.click(await screen.findByText('Use for new chats'));
  expect(await screen.findByRole('alert')).toHaveTextContent(/review your settings/);
  expect(rpc.acquire).not.toHaveBeenCalled();
  expect(mocks.selected).not.toHaveBeenCalled();
});

test('a stale list after timeout cannot replace newer verified state', async () => {
  const initial = deferred<LocalCatalog>();
  rpc.list.mockReturnValueOnce(initial.promise).mockResolvedValueOnce(ready);
  vi.useFakeTimers();
  try {
    open();
    await act(async () => vi.advanceTimersByTimeAsync(15000).then(() => {}));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not check Local');
    await act(async () => { click('Refresh Local'); });
    await act(async () => initial.resolve(offer));
    expect(screen.getByText('Use for new chats')).toBeEnabled();
    expect(screen.queryByText('Download')).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test('selection rechecks current policy and exact size, no stale or substituted choice is saved', async () => {
  rpc.list.mockResolvedValueOnce(ready).mockResolvedValueOnce({ ...ready, engineAvailable: false });
  open();
  fireEvent.click(await screen.findByText('Use for new chats'));
  expect(await screen.findByText(/engine missing/)).toBeVisible();
  expect(mocks.save).not.toHaveBeenCalled();
  rpc.list.mockResolvedValueOnce(ready).mockResolvedValueOnce({
    ...ready, models: [{ ...ready.models[0], sizeBytes: 123 }],
  });
  click('Refresh Local');
  fireEvent.click(await screen.findByText('Use for new chats'));
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(mocks.save).not.toHaveBeenCalled();
});

test('a runtime provider named local cannot become an API preset or match a service alias', () => {
  const profile = nativeLocalProfile(ready.models[0]);
  const alias = { ...profile, id: 'service', codexProfileId: 'service' };
  expect(profileToOixProviderId(profile)).toBe('local');
  expect(findMatchingProfile([profile], profileToModelConfig(profile))).toBe(profile);
  for (const damaged of [{ ...profile, codexProfileId: undefined }, { ...profile, modelId: 'changed' },
    { ...profile, baseURL: 'https://example.invalid' }]) {
    expect(profileToOixProviderId(damaged)).toBeUndefined();
    expect(findMatchingProfile([damaged], profileToModelConfig(profile))).toBeUndefined();
  }
  expect(buildProviderMenuEntries([{ id: 'local', name: 'Gateway', description: '', baseUrl: 'https://example.invalid',
    isCurrent: true, configured: true, isDefault: true }]).some(entry => entry.oixProviderId === 'local')).toBe(false);
  expect(findMatchingProfile([alias], profileToModelConfig(profile))).toBeUndefined();
  expect(findMatchingProfile([profile], profileToModelConfig(alias))).toBeUndefined();
  for (const [original, fallback] of [[alias, profile], [profile, alias]]) {
    const result = syncAgentProfileTabs({
      tabs: { old: { id: 'old', label: 'Old', type: 'agent',
        agent: { runtime: { modelConfig: profileToModelConfig(original) }, session: { callerToken: '' } } } },
      profiles: [fallback], defaultProfileId: fallback.id, pendingTabIds: new Set(), isAgentRunning: () => false,
    });
    expect(result.changed).toBe(false);
  }
});

test('a verified default can be reused without another download or duplicate save', async () => {
  const saved = nativeLocalProfile(ready.models[0]);
  mocks.profiles.mockResolvedValue({ profiles: [saved], defaultProfileId: saved.id });
  rpc.list.mockResolvedValue(ready);
  open();
  fireEvent.click(await screen.findByText('Use for new chats'));
  await waitFor(() => expect(mocks.selected).toHaveBeenCalledOnce());
  expect(mocks.save).not.toHaveBeenCalled();
  expect(rpc.acquire).not.toHaveBeenCalled();
});

test('Local layout retains the conversation reference without persisting derived text or startup input', () => {
  const state = createDefaultLayoutState();
  const config = profileToModelConfig(nativeLocalProfile(ready.models[0]));
  const tab = createAgentTab('private-fixture', config);
  tab.label = 'private-fixture.png';
  tab.agent!.session.codexThreadId = 'saved-id';
  state.tabs[tab.id] = tab;
  flushLayoutState('local-test', state);
  try {
    expect(JSON.stringify(localStorage).includes('private-fixture')).toBe(false);
    const restored = loadLayoutState('local-test').tabs[tab.id];
    expect(restored.label).toBe('Local');
    expect(restored.agent?.session.codexThreadId).toBe('saved-id');
    expect(restored.agent?.runtime.modelConfig.profileId).toBe(config.profileId);
  } finally {
    clearLayoutState('local-test');
  }
});

test('attributes matching display names to the catalog owners and preserves their order', async () => {
  const models = ['Second', 'First'].map(owner => ({ ...item, id: owner + '/Example' }));
  rpc.list.mockResolvedValue({ engineAvailable: true, models });
  open();
  expect((await screen.findAllByText(/^Published by /)).map(row => row.textContent))
    .toEqual(['Published by Second', 'Published by First']);
  expect(rpc.acquire).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
});

test.each(['default', 'profile', 'retired', 'cancel', 'leave', 'context', 'workspace', 'conflict', 'late change', 'success'])(
  'first setup uses only its own verified download (%s)', async kind => {
    const saved = nativeLocalProfile(ready.models[0]);
    const pending = deferred<typeof receipt>();
    const announce = vi.fn();
    const empty = { profiles: [], defaultProfileId: null, fastProfileId: null };
    mocks.profiles.mockResolvedValueOnce({
      ...empty, ...({
        default: { defaultProfileId: 'new' }, profile: { profiles: [{ id: 'other' }] }, retired: { retiredSelections: { default: true } },
      } as Record<string, object>)[kind],
    }).mockResolvedValue(kind === 'late change' ? empty : { profiles: [saved], defaultProfileId: saved.id });
    if (kind === 'conflict') mocks.save.mockResolvedValueOnce('changed');
    rpc.acquire.mockReturnValueOnce(pending.promise);
    rpc.list.mockResolvedValueOnce(offer).mockResolvedValue(ready);
    const view = render(<NativeLocalModels onboarding onFirstLocalSelection={announce} onSelected={mocks.selected} />);
    click('Check availability');
    fireEvent.click(await screen.findByText('Download and use'));
    if (kind === 'cancel') {
      rpc.cancel.mockResolvedValueOnce({ cancelled: false });
      click('Cancel');
      await screen.findByText(/Cancellation not confirmed/);
    }
    if (kind === 'leave') view.unmount();
    if (kind === 'context') view.rerender(<NativeLocalModels onboarding onSelected={mocks.selected} />);
    if (kind === 'workspace') view.rerender(<NativeLocalModels onboarding onFirstLocalSelection={vi.fn()} onSelected={mocks.selected} />);
    expect(mocks.save).not.toHaveBeenCalled();
    await act(async () => pending.resolve(receipt));
    expect(mocks.save).toHaveBeenCalledTimes(['conflict', 'late change', 'success'].includes(kind) ? 1 : 0);
    expect(mocks.selected).toHaveBeenCalledTimes(kind === 'success' ? 1 : 0);
    expect(announce).toHaveBeenCalledTimes(kind === 'success' ? 1 : 0);
    if (kind === 'success') {
      expect(mocks.save).toHaveBeenCalledWith({ profiles: [saved], defaultProfileId: saved.id,
        existingIds: [], previousDefaultId: null, firstLocalDownload: true });
      expect(announce).toHaveBeenCalledWith(expect.stringContaining('Sample'));
      expect(announce.mock.invocationCallOrder[0]).toBeLessThan(mocks.selected.mock.invocationCallOrder[0]);
    }
  },
);

const community = {
  id: 'unsloth/Qwen3-1.7B-GGUF:Q4_K_M', displayName: 'Qwen3 1.7B', sizeBytes: 1107409472, downloaded: false,
};
const large = {
  id: 'yuxinlu1/gemma-4-12B-agentic-fable5-composer2.5-v2-3.5x-tau2-GGUF:Q4_K_M',
  displayName: 'Gemma 4 12B Agentic Fable5 Composer', sizeBytes: 7381381664, downloaded: false,
};
const coder = (size: string, sizeBytes: number) => ({
  id: 'Qwen/Qwen2.5-Coder-' + size + 'B-Instruct-GGUF:Q4_K_M',
  displayName: 'Qwen2.5 Coder ' + size + 'B', sizeBytes, downloaded: false,
});
const small = coder('0.5', 491400064);
const medium = coder('1.5', 1117320768);
const big = coder('3', 2104932800);

test('five Local entries show one recommendation and download its exact id only on explicit first use', async () => {
  const models = [large, small, medium, big, community];
  const verified = { ...community, downloaded: true };
  const saved = nativeLocalProfile(verified);
  const recheck = deferred<LocalCatalog>();
  rpc.list.mockResolvedValueOnce({ engineAvailable: true, models }).mockReturnValueOnce(recheck.promise);
  rpc.acquire.mockResolvedValueOnce({ model: community.id, sizeBytes: community.sizeBytes });
  mocks.profiles.mockResolvedValueOnce({ profiles: [] }).mockResolvedValue({ profiles: [saved], defaultProfileId: saved.id });
  render(<NativeLocalModels onboarding onFirstLocalSelection={vi.fn()} onSelected={mocks.selected} />);
  click('Check availability');
  const buttons = await screen.findAllByRole('button', { name: 'Download and use' });
  expect(buttons).toHaveLength(5);
  expect(screen.getAllByText(/ · [\d.]+ [GM]B$/).map(el => el.textContent)).toEqual([
    'Qwen3 1.7B · 1.1 GB', 'Qwen2.5 Coder 0.5B · 491 MB', 'Qwen2.5 Coder 1.5B · 1.1 GB',
    'Qwen2.5 Coder 3B · 2.1 GB', 'Gemma 4 12B Agentic Fable5 Composer · 7.4 GB',
  ]);
  expect(models[0]).toBe(large);
  expect(screen.getByText(/^Recommended/)).toHaveTextContent(/^Recommended$/);
  expect(screen.getByText('Community GGUF by Unsloth')).toBeVisible();
  expect(screen.getAllByText('Published by Qwen')).toHaveLength(3);
  expect(screen.queryByText(/official|tool/i)).toBeNull();
  fireEvent.click(screen.getAllByText('Model details')[0]);
  expect(screen.getByText(/1,107,409,472 bytes/)).toBeVisible();
  expect(rpc.acquire).not.toHaveBeenCalled();
  fireEvent.click(buttons[0]);
  await waitFor(() => expect(rpc.list).toHaveBeenCalledTimes(2));
  expect(rpc.acquire).toHaveBeenCalledExactlyOnceWith({ model: community.id, downloadId: expect.any(String) });
  expect(mocks.save).not.toHaveBeenCalled();
  await act(async () => recheck.resolve({ engineAvailable: true, models: [small, verified] }));
  expect(mocks.save).toHaveBeenCalledExactlyOnceWith({
    profiles: [saved], defaultProfileId: saved.id, existingIds: [], previousDefaultId: null, firstLocalDownload: true,
  });
  expect(mocks.selected).toHaveBeenCalledOnce();
});

test.each([null, { ...community, id: 'other/Qwen3-1.7B-GGUF:Q4_K_M' },
  { ...community, sizeBytes: community.sizeBytes + 1 }, { ...community, displayName: 'Changed' },
])('missing or changed community identity recommends the smallest matching Coder for chat (%#)', async changed => {
  const models = changed ? [large, big, changed, { ...small, sizeBytes: 1 }, medium] : [large, big, medium, small];
  rpc.list.mockResolvedValue({ engineAvailable: true, models });
  open();
  expect(await screen.findByText('Recommended for basic chat')).toBeVisible();
  expect(screen.getAllByText(/^Recommended/)).toHaveLength(1);
  expect(screen.getAllByText(/ · [\d.]+ [GM]B$/)[0]).toHaveTextContent(changed ? medium.displayName : small.displayName);
  expect(screen.queryByText(/community GGUF|tool/i)).toBeNull();
  expect(rpc.acquire).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
});

test('unknown models remain unendorsed and an existing choice survives a reordered refresh', async () => {
  const existing = { ...large, downloaded: true };
  const saved = nativeLocalProfile(existing);
  mocks.profiles.mockResolvedValue({ profiles: [saved], defaultProfileId: saved.id });
  rpc.list.mockResolvedValueOnce({ engineAvailable: true, models: [existing, { ...small, id: 'Qwen/other' }] })
    .mockResolvedValue({ engineAvailable: true, models: [existing, community] });
  open();
  await screen.findByText('Use for new chats');
  expect(screen.queryByText(/^Recommended/)).toBeNull();
  click('Refresh Local');
  await screen.findByText('Recommended');
  expect(mocks.selected).not.toHaveBeenCalled();
  click('Use for new chats');
  await waitFor(() => expect(mocks.selected).toHaveBeenCalledOnce());
  expect(mocks.save).not.toHaveBeenCalled();
  expect(rpc.acquire).not.toHaveBeenCalled();
});
