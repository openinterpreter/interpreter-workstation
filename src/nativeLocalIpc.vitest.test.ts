import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
  vi.resetModules();
});

test('real Electron fallback routes only the three typed Local operations through apiRequest', async () => {
  const apiRequest = vi.fn(async () => ({ ok: true, status: 200, data: null }));
  const onNativeLocalProgress = vi.fn(() => vi.fn());
  vi.stubGlobal('electron', { apiRequest, onNativeLocalProgress });
  const { getNativeLocal } = await import('./ipc');
  const local = getNativeLocal()!;
  const attempt = { model: 'exact', downloadId: crypto.randomUUID() };
  const listener = vi.fn();
  local.onProgress(listener);
  await local.list();
  await local.acquire(attempt);
  await local.cancel({ downloadId: attempt.downloadId });
  expect(apiRequest.mock.calls).toEqual([
    [{ method: 'POST', path: '/api/ipc/nativeLocal/list', body: [] }],
    [{ method: 'POST', path: '/api/ipc/nativeLocal/acquire', body: [attempt] }],
    [{ method: 'POST', path: '/api/ipc/nativeLocal/cancel', body: [{ downloadId: attempt.downloadId }] }],
  ]);
  expect(onNativeLocalProgress).toHaveBeenCalledExactlyOnceWith(listener);
});

test.each(['?surface=workstation', '?access=read-only', '?surface=remote-workstation'])(
  'no bridge on a restricted surface %s', async search => {
    window.history.replaceState({}, '', '/' + search);
    const apiRequest = vi.fn();
    vi.stubGlobal('electron', { apiRequest, onNativeLocalProgress: vi.fn() });
    const { getNativeLocal } = await import('./ipc');
    expect(getNativeLocal()).toBeNull();
    expect(apiRequest).not.toHaveBeenCalled();
  },
);

test('a browser without the preload has no Local operations', async () => {
  const { getNativeLocal } = await import('./ipc');
  expect(getNativeLocal()).toBeNull();
});
