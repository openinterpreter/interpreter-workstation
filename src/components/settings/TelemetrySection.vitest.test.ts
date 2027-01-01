import { act, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import { createElement } from 'react';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import * as store from '../../../server/configStore';
import router from '../../../server/routes/ipc';
import { clearTelemetryCache, sendTelemetry } from '../../../server/telemetry';
import { TelemetrySectionContent } from './TelemetrySection';

// Only the renderer transport is scheduled by the test. Dispatch delivered
// requests through the real IPC handler, JSON store and consent checks.
const transport = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), track: vi.fn() }));
vi.mock('@/ipc', () => ({ telemetry: transport }));
vi.mock('../../utils/telemetry', () => ({ trackSettingChanged: transport.track }));
vi.mock('../../../shared/hostedApi', () => ({ getInterpreterTelemetryUrl: () => 'synthetic://events' }));

function deliver(method: string, ...body: unknown[]) {
  return new Promise((resolve, reject) => {
    const req = { method: 'POST', url: '/telemetry/' + method, headers: {}, body };
    const res = { json: resolve, status: () => ({ json: () => reject(new Error('IPC failed')) }) };
    router(req as Request, res as unknown as Response, () => reject(new Error('Missing route')));
  });
}

function pause() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

let dir: string;
const attempted = vi.fn(async () => new Response(null, { status: 204 }));
beforeEach(async () => {
  dir = mkdtempSync(join(os.tmpdir(), 'privacy-control-'));
  vi.spyOn(os, 'homedir').mockReturnValue(dir);
  vi.stubEnv('INTERPRETER_USER_DATA_DIR', dir);
  vi.stubEnv('INTERPRETER_HOME', dir);
  vi.stubGlobal('fetch', attempted);
  store.clearConfigCache();
  clearTelemetryCache();
  await store.setTelemetryEnabled(false);
  transport.get.mockImplementation(() => deliver('get'));
  transport.set.mockImplementation((...args: unknown[]) => deliver('set', ...args));
});

afterEach(() => {
  store.clearConfigCache();
  clearTelemetryCache();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true });
});

async function checkRestart(enabled: boolean) {
  store.clearConfigCache();
  clearTelemetryCache();
  const saved = await store.getTelemetryEnabled();
  attempted.mockClear();
  await sendTelemetry('info', { event: 'settings_opened' });
  expect(attempted).toHaveBeenCalledTimes(enabled ? 1 : 0);
  expect(saved).toBe(enabled);
}

test('an older grant cannot arrive after a newer revocation', async () => {
  const first = pause();
  transport.set.mockImplementationOnce(async (...args: unknown[]) => {
    await first.wait;
    return deliver('set', ...args);
  });
  render(createElement(TelemetrySectionContent));
  const toggle = await screen.findByRole('switch');
  fireEvent.click(toggle);
  await waitFor(() => expect(transport.set).toHaveBeenCalledOnce());
  fireEvent.click(toggle);
  // Revocation must commit without waiting for the grant.
  await act(async () => { await transport.set.mock.results[1]?.value; });
  const outstanding = transport.set.mock.calls.length;
  await act(async () => first.release());
  await waitFor(() => expect(transport.set).toHaveBeenCalledTimes(2));
  await act(async () => { await transport.set.mock.results[1].value; });
  await checkRestart(false);
  expect(outstanding).toBe(2);
  expect(transport.track).not.toHaveBeenCalled();
});

test('a delayed acknowledgement across remount cannot hide or overtake a pending opt-out', async () => {
  const ack = pause();
  const committed = pause();
  transport.set.mockImplementationOnce(async (...args: unknown[]) => {
    const response = await deliver('set', ...args);
    committed.release();
    await ack.wait;
    return response;
  });
  const view = render(createElement(TelemetrySectionContent));
  fireEvent.click(await screen.findByRole('switch'));
  await act(async () => committed.wait);
  view.unmount();
  render(createElement(TelemetrySectionContent));
  const toggle = await screen.findByRole('switch');
  expect(toggle).toBeChecked();
  fireEvent.click(toggle);
  const saving = screen.queryByRole('status');
  // The old grant reply is still withheld. Off must already be durable.
  await waitFor(async () => expect(await store.getTelemetryEnabled()).toBe(false));
  await sendTelemetry('info', { event: 'settings_opened' });
  expect(attempted).not.toHaveBeenCalled();
  await act(async () => ack.release());
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(saving).toBeTruthy();
  expect(toggle).not.toBeChecked();
  await checkRestart(false);
  expect(transport.track).not.toHaveBeenCalled();
});

test('rapid changes survive a failed first request and deliberate re-enablement', async () => {
  const first = pause();
  transport.set.mockImplementationOnce(async () => {
    await first.wait;
    throw new Error('synthetic-private-detail');
  });
  render(createElement(TelemetrySectionContent));
  const toggle = await screen.findByRole('switch');
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  await act(async () => first.release());
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(toggle).toBeChecked();
  expect(screen.queryByRole('alert')).toBeNull();
  await checkRestart(true);
  expect(transport.track).toHaveBeenCalledOnce();
});

test.each(['retry', 'revoke'])('a failed read is unknown and allows %s', async action => {
  await store.setTelemetryEnabled(true, (await store.getTelemetryPreference()).revision);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  transport.get.mockRejectedValueOnce(new Error('synthetic-private-detail'));
  render(createElement(TelemetrySectionContent));
  expect(await screen.findByRole('alert')).not.toHaveTextContent('synthetic-private-detail');
  expect(screen.queryByRole('switch')).toBeNull();
  expect(transport.set).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: action === 'retry' ? 'Try again' : 'Turn off sharing' }));
  const toggle = await screen.findByRole('switch');
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(toggle.getAttribute('aria-checked')).toBe(String(action === 'retry'));
  await checkRestart(action === 'retry');
  expect(log.mock.calls.flat().some(x => String(x).includes('synthetic-private-detail'))).toBe(false);
});

test('failure to revoke never presents a confirmed off state and can be retried', async () => {
  await store.setTelemetryEnabled(true, (await store.getTelemetryPreference()).revision);
  transport.set.mockRejectedValueOnce(new Error('synthetic-private-detail'));
  render(createElement(TelemetrySectionContent));
  fireEvent.click(await screen.findByRole('switch'));
  expect(await screen.findByRole('alert')).not.toHaveTextContent('synthetic-private-detail');
  expect(screen.queryByRole('switch')).toBeNull();
  await checkRestart(true);
  fireEvent.click(screen.getByRole('button', { name: 'Turn off sharing' }));
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(await screen.findByRole('switch')).not.toBeChecked();
  await checkRestart(false);
});

test('unconfirmed responses are not consent decisions', async () => {
  transport.get.mockResolvedValueOnce({});
  transport.set.mockResolvedValueOnce({ success: false });
  render(createElement(TelemetrySectionContent));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: 'Turn off sharing' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/save/i);
  expect(screen.queryByRole('switch')).toBeNull();
});

test('a lost grant acknowledgement offers revocation and reopening reads disk', async () => {
  transport.set.mockImplementationOnce(async (...args: unknown[]) => {
    await deliver('set', ...args);
    throw new Error('synthetic-private-detail');
  });
  const view = render(createElement(TelemetrySectionContent));
  fireEvent.click(await screen.findByRole('switch'));
  expect(await screen.findByRole('alert')).not.toHaveTextContent('synthetic-private-detail');
  expect(transport.track).not.toHaveBeenCalled();
  expect(await store.getTelemetryEnabled()).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Turn off sharing' }));
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  view.unmount();
  render(createElement(TelemetrySectionContent));
  expect(await screen.findByRole('switch')).not.toBeChecked();
  await checkRestart(false);
});

test('a pending event cannot survive revocation followed by re-enablement', async () => {
  await store.setTelemetryEnabled(true, (await store.getTelemetryPreference()).revision);
  render(createElement(TelemetrySectionContent));
  const toggle = await screen.findByRole('switch');
  const entered = pause();
  const resume = pause();
  vi.spyOn(store, 'getAppLaunchCount').mockImplementationOnce(async () => {
    entered.release();
    await resume.wait;
    return 1;
  });
  const event = sendTelemetry('info', { event: 'settings_opened' });
  await entered.wait;
  for (const enabled of [false, true]) {
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    expect(await store.getTelemetryEnabled()).toBe(enabled);
  }
  resume.release();
  await event;
  expect(attempted).not.toHaveBeenCalled();
  await checkRestart(true);
});

async function openWindows() {
  await store.setTelemetryEnabled(true, (await store.getTelemetryPreference()).revision);
  // A separate module instance gives the second window its own pending choice.
  const { TelemetrySectionContent: Secondary } = await import('./TelemetrySection?secondary');
  expect(Secondary === TelemetrySectionContent).toBe(false);
  const a = within(render(createElement(TelemetrySectionContent)).container);
  const b = within(render(createElement(Secondary)).container);
  expect(await a.findByRole('switch')).toBeChecked();
  expect(await b.findByRole('switch')).toBeChecked();
  return { a, b };
}

test.each(['queued', 'in transit'])('a second window revokes an already-off preference with a grant %s', async phase => {
  const { a, b } = await openWindows();
  const held = pause();
  const reached = pause();
  if (phase === 'queued') {
    transport.set.mockImplementationOnce(async (...args: unknown[]) => {
      const response = await deliver('set', ...args);
      reached.release();
      await held.wait;
      return response;
    });
  }
  fireEvent.click(a.getByRole('switch'));
  if (phase === 'queued') await act(async () => reached.wait);
  else {
    await waitFor(() => expect(a.queryByRole('status')).toBeNull());
    transport.set.mockImplementationOnce(async (...args: unknown[]) => {
      reached.release();
      await held.wait;
      return deliver('set', ...args);
    });
  }
  expect(await store.getTelemetryEnabled()).toBe(false);
  fireEvent.click(a.getByRole('switch'));
  if (phase === 'in transit') await act(async () => reached.wait);
  expect(b.getByRole('switch')).toBeChecked();
  fireEvent.click(b.getByRole('switch'));
  await waitFor(() => expect(b.queryByRole('status')).toBeNull());
  expect(b.getByRole('switch')).not.toBeChecked();
  expect(await store.getTelemetryEnabled()).toBe(false);
  await act(async () => held.release());
  await waitFor(() => expect(a.queryByRole('status')).toBeNull());
  expect(a.getByRole('alert')).toHaveTextContent(/save/i);
  await checkRestart(false);
  expect(transport.track).not.toHaveBeenCalled();
});

test('a denial still in transit cannot give a queued grant fresh authority after another window revokes', async () => {
  const { a, b } = await openWindows();
  const held = pause();
  transport.set.mockImplementationOnce(async (...args: unknown[]) => {
    await held.wait;
    return deliver('set', ...args);
  });
  fireEvent.click(a.getByRole('switch'));
  fireEvent.click(a.getByRole('switch'));
  fireEvent.click(b.getByRole('switch'));
  await waitFor(() => expect(b.queryByRole('status')).toBeNull());
  await act(async () => held.release());
  await a.findByRole('alert');
  expect(await store.getTelemetryEnabled()).toBe(false);
  expect(transport.track).not.toHaveBeenCalled();
  fireEvent.click(a.getByRole('button', { name: 'Try again' }));
  expect(await a.findByRole('switch')).not.toBeChecked();
  fireEvent.click(a.getByRole('switch'));
  await waitFor(() => expect(a.queryByRole('status')).toBeNull());
  expect(transport.track).toHaveBeenCalledOnce();
  await checkRestart(true);
});

test('delayed grant success reconciles a second window denial and focus refreshes both views', async () => {
  const { a, b } = await openWindows();
  fireEvent.click(a.getByRole('switch'));
  await waitFor(() => expect(a.queryByRole('status')).toBeNull());
  const ack = pause();
  const committed = pause();
  transport.set.mockImplementationOnce(async (...args: unknown[]) => {
    const response = await deliver('set', ...args);
    committed.release();
    await ack.wait;
    return response;
  });
  fireEvent.click(a.getByRole('switch'));
  await act(async () => committed.wait);
  expect(await store.getTelemetryEnabled()).toBe(true);
  fireEvent.click(b.getByRole('switch'));
  await waitFor(() => expect(b.queryByRole('status')).toBeNull());
  await act(async () => ack.release());
  await waitFor(() => expect(a.queryByRole('status')).toBeNull());
  expect(a.getByRole('switch')).not.toBeChecked();
  expect(transport.track).not.toHaveBeenCalled();
  fireEvent.click(b.getByRole('switch'));
  await waitFor(() => expect(b.queryByRole('status')).toBeNull());
  act(() => { window.dispatchEvent(new Event('focus')); });
  expect(await a.findByRole('switch')).toBeChecked();
  expect(await b.findByRole('switch')).toBeChecked();
  await checkRestart(true);
});

test('an older read arriving after focus cannot replace the latest decision', async () => {
  const held = pause();
  const read = pause();
  transport.get.mockImplementationOnce(async () => {
    const response = await deliver('get');
    read.release();
    await held.wait;
    return response;
  });
  render(createElement(TelemetrySectionContent));
  await act(async () => read.wait);
  await store.setTelemetryEnabled(true, (await store.getTelemetryPreference()).revision);
  act(() => { window.dispatchEvent(new Event('focus')); });
  expect(await screen.findByRole('switch')).toBeChecked();
  await act(async () => held.release());
  expect(screen.getByRole('switch')).toBeChecked();
  fireEvent.click(screen.getByRole('switch'));
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  await checkRestart(false);
});

test('a newer denial cancels a queued grant even before that denial reaches the writer', async () => {
  await store.setTelemetryEnabled(true, (await store.getTelemetryPreference()).revision);
  const ack = pause();
  const committed = pause();
  const delivery = pause();
  transport.set.mockImplementationOnce(async (...args: unknown[]) => {
    const response = await deliver('set', ...args);
    committed.release();
    await ack.wait;
    return response;
  }).mockImplementationOnce(async (...args: unknown[]) => {
    await delivery.wait;
    return deliver('set', ...args);
  });
  render(createElement(TelemetrySectionContent));
  const toggle = await screen.findByRole('switch');
  fireEvent.click(toggle);
  await act(async () => committed.wait);
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  await act(async () => ack.release());
  expect(transport.set.mock.calls.map(args => args[0])).toEqual([false, false]);
  expect(await store.getTelemetryEnabled()).toBe(false);
  await act(async () => delivery.release());
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  await checkRestart(false);
});
