// @vitest-environment node
import { afterEach, expect, test, vi } from 'vitest';
import type { AppServerNotification } from '../../src/lib/codex/protocol';

const fake = vi.hoisted(() => ({
  start: vi.fn(async () => ({ started: true })),
  listeners: new Set<(message: AppServerNotification) => void>(),
  disconnect: new Set<() => void>(),
  generation: 1,
  owner: 'first',
}));
vi.mock('../configStore', () => ({}));
vi.mock('../deviceConnections/gatewayTrust', () => ({ trustedClientDeviceId: () => null }));
vi.mock('../utils/windowSessions', () => ({ getCurrentWindowSessionKey: () => fake.owner }));
vi.mock('../../shared/productConfig', () => ({ distributionProductConfig: {} }));
vi.mock('../../src/lib/codex/service', () => ({
  getCodexClient: () => ({
    ensureConnected: async () => {},
    connectedRuntimeGeneration: () => fake.generation,
    windowsSandboxSetupStart: fake.start,
    subscribe: (fn: (message: AppServerNotification) => void) => {
      fake.listeners.add(fn);
      return () => fake.listeners.delete(fn);
    },
    onDisconnect: (fn: () => void) => {
      fake.disconnect.add(fn);
      return () => fake.disconnect.delete(fn);
    },
  }),
}));

async function fixture() {
  vi.resetModules();
  const router = (await import('./ipc')).default;
  const handle = router.stack.find(layer => layer.route?.path === '/:namespace/:method')!.route!.stack[0].handle;
  vi.useFakeTimers();
  async function call(method: string, ...body: unknown[]) {
    const json = vi.fn();
    await handle({ params: { namespace: 'nativeTools', method }, body } as never,
      { json, status() { return { json }; } } as never, vi.fn());
    return json.mock.calls[0][0];
  }
  const initial = call('setupWindowsSandbox', 'elevated');
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(300_001);
  expect(fake.start).toHaveBeenCalledExactlyOnceWith({ mode: 'elevated' });
  return { call, initial: await initial };
}

afterEach(() => {
  fake.listeners.clear();
  fake.disconnect.clear();
  fake.generation = 1;
  fake.owner = 'first';
  vi.useRealTimers();
});

test('the five-minute IPC deadline does not lose the authoritative completion', async () => {
  const { call, initial } = await fixture();
  expect(fake.listeners.size).toBe(1);
  expect(initial.pending).toBe(true);
  const result = call('getWindowsSandboxSetupStatus', initial.attempt, true);
  for (const notify of fake.listeners) notify({
    method: 'windowsSandbox/setupCompleted', params: { mode: 'elevated', success: true, error: null },
  });
  expect(await result).toMatchObject({ success: true });
  expect(fake.listeners.size + fake.disconnect.size).toBe(0);
});

const completed = (success: boolean, mode: 'elevated' | 'unelevated' = 'elevated'): AppServerNotification => ({
  method: 'windowsSandbox/setupCompleted', params: { mode, success, error: null },
});

test('only the original window can read a late result, including after a missed response', async () => {
  const { call, initial } = await fixture();
  const read = () => call('getWindowsSandboxSetupStatus', initial.attempt, false);
  expect(await call('setupWindowsSandbox', 'elevated')).toBeNull();
  expect(await call('getWindowsSandboxSetupStatus', 'obsolete', false)).toBeNull();
  for (const notify of fake.listeners) notify(completed(true, 'unelevated'));
  expect(await read()).toEqual(initial);
  for (const notify of fake.listeners) notify(completed(true));
  fake.owner = 'other';
  expect(await read()).toBeNull();
  fake.owner = 'first';
  expect(await read()).toMatchObject({ success: true });
  expect(fake.start).toHaveBeenCalledTimes(1);
});

test('a declined attempt cannot settle a deliberate second attempt', async () => {
  const { call, initial } = await fixture();
  const [old] = fake.listeners;
  old(completed(false));
  expect(await call('getWindowsSandboxSetupStatus', initial.attempt, false)).toMatchObject({ success: false });
  const second = call('setupWindowsSandbox', 'elevated');
  await vi.dynamicImportSettled();
  old(completed(true));
  expect(await call('getWindowsSandboxSetupStatus', initial.attempt, false)).toBeNull();
  await vi.advanceTimersByTimeAsync(300_001);
  const next = await second;
  expect(next.pending).toBe(true);
  expect(next.attempt).not.toBe(initial.attempt);
  for (const notify of fake.listeners) notify(completed(false));
  expect(await call('getWindowsSandboxSetupStatus', next.attempt, false)).toMatchObject({ success: false });
  expect(fake.start).toHaveBeenCalledTimes(2);
});

test.each(['disconnect', 'changed runtime', 'deadline'])('%s ends observation without confirming or repeating setup', async kind => {
  const { call, initial } = await fixture();
  const [old] = fake.listeners;
  const waiting = call('getWindowsSandboxSetupStatus', initial.attempt, true);
  if (kind === 'disconnect') for (const fn of fake.disconnect) fn();
  if (kind === 'changed runtime') fake.generation++;
  if (kind === 'deadline') await vi.advanceTimersByTimeAsync(25 * 60_000);
  old(completed(true));
  expect(await waiting).toBeNull();
  expect(await call('getWindowsSandboxSetupStatus', initial.attempt, false)).toBeNull();
  expect(await call('setupWindowsSandbox', 'elevated')).toBeNull();
  expect(fake.listeners.size + fake.disconnect.size).toBe(0);
  expect(fake.start).toHaveBeenCalledTimes(1);
});

test('without a start acknowledgement an early notification cannot certify a later refusal', async () => {
  let ack!: (value: { started: boolean }) => void;
  fake.start.mockImplementationOnce(() => new Promise(resolve => { ack = resolve; }));
  const { call, initial } = await fixture();
  for (const notify of fake.listeners) notify(completed(true));
  expect(await call('getWindowsSandboxSetupStatus', initial.attempt, false)).toEqual(initial);
  ack({ started: false });
  expect(await call('getWindowsSandboxSetupStatus', initial.attempt, true)).toMatchObject({ success: false });
  expect(fake.listeners.size + fake.disconnect.size).toBe(0);
});
