import { useContext } from 'react';
import { act, renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { LayoutContext, LayoutProvider } from './LayoutContext';

const { getProfiles, changed } = vi.hoisted(() => ({ getProfiles: vi.fn(), changed: vi.fn() }));
vi.mock('../api', () => ({ getProfiles, getWorkspace: async () => ({ workspace: null }) }));
vi.mock('../components/RightPanel', () => ({}));
vi.mock('../hooks/useLayoutIpcListeners', () => ({ useLayoutIpcListeners: () => {} }));
vi.mock('../utils/telemetry', () => ({
  trackScreenViewed: vi.fn(), trackSplitViewObserved: vi.fn(), trackNewChat: vi.fn(),
}));
vi.mock('@/ipc', () => ({
  getWindowSessionKey: () => null, getWindowBootstrapLayout: () => undefined,
  browserControl: {}, workspace: { onChanged: () => () => {} },
  profiles: { onChanged: (fn: () => void) => { changed.mockImplementation(fn); return () => {}; } },
}));

test('a delayed profile snapshot cannot reverse fast search consent', async () => {
  let finish!: (value: unknown) => void;
  const profiles = ['remote', 'local'].map(id => ({ id, provider: 'api', modelId: id, name: id }));
  getProfiles.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ profiles, defaultProfileId: 'local', retiredSelections: { fast: true } });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { result } = renderHook(() => useContext(LayoutContext)!, { wrapper: LayoutProvider });
  await act(async () => { changed(); });
  const search = () => result.current.openSeededAgentTab('synthetic', { preferFastProfile: true });
  expect(search()).toBe('');
  await act(async () => { finish({ profiles, defaultProfileId: 'remote', fastProfileId: 'remote' }); });
  expect(search()).toBe('');
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('local (api)'));
});
