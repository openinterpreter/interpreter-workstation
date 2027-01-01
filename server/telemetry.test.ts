import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { isolateSettingsHome } from './__tests__/isolatedSettingsHome';
import { clearConfigCache, loadConfig, saveConfig, getSettingsSnapshot, getTelemetryPreference, saveSettingsSnapshot, setTelemetryEnabled, setTheme } from './configStore';
import { clearTelemetryCache, trackError } from './telemetry';

const originalFetch = globalThis.fetch;
const restoreHome = await isolateSettingsHome();
afterAll(restoreHome);

beforeEach(async () => {
  clearConfigCache();
  clearTelemetryCache();

  const config = await loadConfig();
  config.appLaunchCount = 1;
  config.deviceId = 'device-test-id';
  await saveConfig(config);
  await setTelemetryEnabled(true, (await getTelemetryPreference()).revision);

  clearConfigCache();
  clearTelemetryCache();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearConfigCache();
  clearTelemetryCache();
});

describe('server telemetry', () => {
  test('does not send events without distribution telemetry endpoints', async () => {
    expect((await loadConfig()).telemetryEnabled).toBe(true);
    const calls: Array<{ url: string; body: any }> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      calls.push({
        url,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });

      return new Response(null, { status: 201 });
    }) as typeof fetch;

    await trackError('response_error', 'Connection lost', { source: 'renderer' });

    expect(calls).toHaveLength(0);
  });
});

test('opt-out survives a delayed preference save and a cold read', async () => {
  const earlier = await loadConfig();
  const detached = { ...earlier };
  const settings = await getSettingsSnapshot();
  await setTelemetryEnabled(false);
  earlier.zoomFactor = 1.25;
  await saveConfig(earlier);
  await expect(saveSettingsSnapshot(settings)).rejects.toThrow('privacy');
  await expect(saveConfig(detached)).rejects.toThrow('privacy');
  await setTheme('dark');
  clearConfigCache();
  expect(await loadConfig()).toMatchObject({ telemetryEnabled: false, theme: 'dark', zoomFactor: 1.25 });
  await setTelemetryEnabled(true, (await getTelemetryPreference()).revision);
  clearConfigCache();
  expect((await loadConfig()).telemetryEnabled).toBe(true);
});
