import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { ThreadErrorWithLayout } from '../../agent/components/prompt-kit/thread-error-display';
import { CODEX_SANDBOX_MODE_CHANGED_EVENT } from '../lib/codex/sandbox-ui';
import { LowerLeftNoticeProvider } from '../contexts/LowerLeftNoticesContext';
import { LowerLeftNoticeViewport } from './LowerLeftNoticeViewport';
import { WindowsNativeToolsSetupNotice, WindowsSandboxAdvisory } from './WindowsNativeToolsSetupNotice';

const ipc = vi.hoisted(() => ({
  getSandboxMode: vi.fn(async () => ({ mode: 'workspace-write' })),
  setupWindowsSandbox: vi.fn(async () => ({ mode: 'elevated', success: true, error: null as string | null })),
}));
const toast = vi.hoisted(() => ({ showToast: vi.fn(), dismissToast: vi.fn() }));
vi.mock('@/ipc', () => ({ nativeTools: ipc, getRuntimeSystemInfo: () => ({ platform: window.navigator.platform }) }));
vi.mock('@/contexts/ToastContext', () => ({ useToast: () => toast }));
vi.mock('@/hooks/useLayout', () => { const actions = { openSettings: vi.fn() }; return { useLayoutActions: () => actions }; });

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function mount(blocked = true, platform = 'win32') {
  vi.stubGlobal('electron', {});
  vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
  const run = vi.fn();
  render(<LowerLeftNoticeProvider>
    <LowerLeftNoticeViewport leftSidebarOpen={false} leftSidebarWidth={300} />
    <WindowsNativeToolsSetupNotice>
      <textarea aria-label="Draft" defaultValue="separate draft" />
      <ThreadErrorWithLayout rawError="Sandbox policy blocked this action."
        recovery={{ kind: 'continue', run, sandboxBlocked: blocked }} />
    </WindowsNativeToolsSetupNotice>
  </LowerLeftNoticeProvider>);
  return run;
}

test('skipping offers review, then separate explicit setup and continuation', async () => {
  const run = mount();
  fireEvent.click(await screen.findByText('Not now'));
  fireEvent.click(await screen.findByText('Review Windows setup'));
  expect(ipc.setupWindowsSandbox).not.toHaveBeenCalled();
  let finish!: () => void;
  ipc.setupWindowsSandbox.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ mode: 'elevated', success: true, error: null });
  }));
  const setup = await screen.findByText('Set up now');
  fireEvent.click(setup);
  fireEvent.click(setup);
  await act(async () => {
    window.dispatchEvent(new Event(CODEX_SANDBOX_MODE_CHANGED_EVENT));
  });
  expect(ipc.getSandboxMode).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('Continue')).toBeNull();
  expect(screen.getByText('Setting up...')).toBeDisabled();
  expect(screen.getByRole('status')).toHaveTextContent('Waiting for Windows');
  expect(localStorage.getItem('codex-windows-sandbox-setup-notice-v1')).toBeNull();
  expect(run).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(screen.getByLabelText('Draft')).toHaveValue('separate draft');
  expect(screen.queryByText('Set up now')).toBeNull();
  expect(ipc.setupWindowsSandbox).toHaveBeenCalledExactlyOnceWith('elevated');
  expect(localStorage.getItem('codex-windows-sandbox-setup-notice-v1')).toBe('completed');
  expect(screen.queryByText('Review Windows setup')).toBeNull();
  expect(run).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByText('Continue'));
  expect(run).toHaveBeenCalledTimes(1);
});

test.each(['cancel', 'failure'] as const)('setup %s keeps the task and allows another attempt', async kind => {
  ipc.setupWindowsSandbox.mockResolvedValueOnce({
    mode: 'elevated', success: false, error: kind === 'cancel' ? null : 'private fixture',
  });
  const run = mount();
  fireEvent.click(await screen.findByText('Set up now'));
  await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith(expect.any(String), 'error', 8000, expect.any(Array)));
  expect(JSON.stringify(toast.showToast.mock.calls)).not.toContain('private fixture');
  expect(localStorage.getItem('codex-windows-sandbox-setup-notice-v1')).toBeNull();
  expect(screen.getByText('Set up now')).toBeEnabled();
  expect(run).not.toHaveBeenCalled();
});

test.each(['timeout', 'wrong mode', 'contradictory success'])('no completion, duplicate setup or continuation after %s', async kind => {
  if (kind === 'timeout') ipc.setupWindowsSandbox.mockRejectedValueOnce(new Error('private fixture'));
  else ipc.setupWindowsSandbox.mockResolvedValueOnce(kind === 'wrong mode'
    ? { mode: 'unelevated', success: true, error: null }
    : { mode: 'elevated', success: true, error: 'private fixture' });
  const run = mount();
  fireEvent.click(await screen.findByText('Set up now'));
  await screen.findByText(/could not confirm setup/);
  expect(screen.queryByText('Set up now')).toBeNull();
  fireEvent.click(screen.getByText('Close'));
  expect(screen.queryByText('Continue')).toBeNull();
  fireEvent.click(await screen.findByText('Review Windows setup'));
  expect(await screen.findByText(/could not confirm setup/)).toBeVisible();
  expect(screen.queryByText('Set up now')).toBeNull();
  expect(screen.getByLabelText('Draft')).toHaveValue('separate draft');
  expect(screen.queryByText('Continue')).toBeNull();
  expect(ipc.setupWindowsSandbox).toHaveBeenCalledTimes(1);
  expect(toast.showToast.mock.calls.map(call => call[1])).toEqual(['info']);
  expect(localStorage.getItem('codex-windows-sandbox-setup-notice-v1')).toBeNull();
  expect(run).not.toHaveBeenCalled();
});

test('ordinary errors do not suggest setup after dismissal', async () => {
  mount(false);
  fireEvent.click(await screen.findByText('Not now'));
  expect(screen.queryByText('Review Windows setup')).toBeNull();
  expect(ipc.setupWindowsSandbox).not.toHaveBeenCalled();
});

test.each(['linux', 'completed', 'unknown', 'unrestricted'])('no task prompt for %s', async kind => {
  if (kind === 'completed') localStorage.setItem('codex-windows-sandbox-setup-notice-v1', 'completed');
  if (kind === 'unknown') ipc.getSandboxMode.mockRejectedValueOnce(new Error());
  if (kind === 'unrestricted') ipc.getSandboxMode.mockResolvedValueOnce({ mode: 'danger-full-access' });
  mount(true, kind === 'linux' ? 'linux' : 'win32');
  expect(await screen.findByText('Continue')).toBeVisible();
  expect(screen.queryByText('Review Windows setup')).toBeNull();
  expect(screen.queryByText('Set up now')).toBeNull();
  expect(ipc.setupWindowsSandbox).not.toHaveBeenCalled();
});

test.each(['cancel', 'success', 'previously completed', 'linux'])('inactive advisory review: %s', async kind => {
  vi.stubGlobal('electron', {});
  vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(kind === 'linux' ? 'linux' : 'win32');
  const key = 'codex-windows-sandbox-setup-notice-v1';
  if (kind === 'previously completed') localStorage.setItem(key, 'completed');
  render(<LowerLeftNoticeProvider>
    <LowerLeftNoticeViewport leftSidebarOpen={false} leftSidebarWidth={300} />
    <WindowsNativeToolsSetupNotice>
      <WindowsSandboxAdvisory />
      <textarea aria-label="Draft" defaultValue="pending draft" />
    </WindowsNativeToolsSetupNotice>
  </LowerLeftNoticeProvider>);
  if (kind === 'linux') {
    expect(screen.queryByText(/wasn’t active/)).toBeNull();
    return;
  }
  expect(screen.getByText(/wasn’t active/)).toHaveAttribute('role', 'status');
  if (kind === 'previously completed') {
    fireEvent.click(screen.getByText('Review Windows setup'));
    expect(screen.getByText(/notice alone/)).toBeVisible();
    expect(screen.queryByText('Set up now')).toBeNull();
    return;
  }
  fireEvent.click(await screen.findByText('Not now'));
  fireEvent.click(await screen.findByText('Review Windows setup'));
  expect(ipc.setupWindowsSandbox).not.toHaveBeenCalled();
  let finish!: () => void;
  ipc.setupWindowsSandbox.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ mode: 'elevated', success: kind === 'success', error: null });
  }));
  const setup = await screen.findByText('Set up now');
  fireEvent.click(setup);
  fireEvent.click(setup);
  expect(screen.getByText('Setting up...')).toBeDisabled();
  expect(screen.queryByText('Continue')).toBeNull();
  await act(async () => finish());
  expect(ipc.setupWindowsSandbox).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText('Draft')).toHaveValue('pending draft');
  expect(localStorage.getItem(key)).toBe(kind === 'success' ? 'completed' : null);
  expect(!!screen.queryByText('Set up now')).toBe(kind === 'cancel');
  expect(screen.queryByText('Continue')).toBeNull();
});
