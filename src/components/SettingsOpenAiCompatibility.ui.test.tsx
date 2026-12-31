import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { marketingDemoProvidersIpc as demo } from '../demo/marketingDemo';
import { ProfileProviderConfig } from './ProfileProviderConfig';

const ipc = vi.hoisted(() => ({
  open: vi.fn(),
  discover: vi.fn(),
  start: vi.fn(),
  models: vi.fn(async () => ({ models: [] })),
  cancel: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock('@/ipc', () => ({
  openExternal: ipc.open,
  writeClipboardText: vi.fn(),
  providers: {
    initiateOAuth: ipc.start,
    getOAuthStatus: ipc.discover,
    listOpenAIOAuthModels: ipc.models,
    cancelOAuth: ipc.cancel,
    disconnectOAuth: ipc.disconnect,
    listInterpreterModels: async () => ({ models: [] }),
  },
}));
vi.mock('../utils/telemetry', () => ({
  trackOAuthSignInStarted: vi.fn(),
  trackOAuthSignInCompleted: vi.fn(),
  trackOAuthSignInFailed: vi.fn(),
  trackOAuthModelListFailed: vi.fn(),
}));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ isAuthenticated: false }) }));
vi.mock('./settings/PlanSection', () => ({ PlanSectionContent: () => null }));
vi.mock('../api', () => ({ downloadLmStudioModel: vi.fn(), pullOllamaModel: vi.fn() }));

afterEach(() => { vi.useRealTimers(); });

test('demo keeps account discovery and only confirms its own interactive flow', async () => {
  const { flowId } = await demo.initiateOAuth('openai');
  const account = await demo.getOAuthStatus('openai');
  expect(account.isConnected).toBe(true);
  expect(account).not.toHaveProperty('flowId');
  expect(await demo.getOAuthStatus('openai', flowId)).toMatchObject({ isConnected: true, flowId });
  expect(await demo.getOAuthStatus('openai', 'unrelated')).toMatchObject({ isConnected: false });
  expect(await demo.getOAuthStatus('claude')).toEqual({ isConnected: false });
});

test('Settings can discover a disconnected account and finish an external login', async () => {
  vi.useFakeTimers();
  ipc.start.mockImplementation(demo.initiateOAuth);
  ipc.discover.mockResolvedValueOnce({ isConnected: false }).mockImplementation(demo.getOAuthStatus);
  const view = render(<ProfileProviderConfig profile={{
    id: 'fixture', name: 'Test', modelId: 'model', provider: 'openai-oauth',
    providerId: 'builtin:openai-oauth', isBuiltin: false,
  }} onChange={vi.fn()} />);
  await act(async () => {});
  expect(ipc.discover).toHaveBeenCalledExactlyOnceWith('openai');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Connect OpenAI' })); });
  expect(ipc.start).toHaveBeenCalledExactlyOnceWith('openai');
  expect(ipc.open).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
  expect(ipc.models).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(ipc.disconnect).not.toHaveBeenCalled();
  expect(ipc.cancel).not.toHaveBeenCalled();
});
