import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.doUnmock('../product.json');
  vi.resetModules();
});

test.each(['official', 'custom'])('%s distribution gates opted-in workstation events', async id => {
  // Model a community product that has a working transport. The official
  // overlay must explicitly clear its URL, even if a key remains available.
  const telemetry = { eventsUrl: 'https://events.invalid', eventsAnonKey: 'synthetic' };
  vi.stubEnv('INTERPRETER_HOSTED_API_BASE_URL', '');
  vi.stubEnv('USE_LOCAL_API', '');
  if (id === 'official') {
    const overlay = JSON.parse(readFileSync('distribution/product.official.json', 'utf8'));
    expect(overlay.distribution.hostedApiBaseUrl === '').toBe(true);
    expect(overlay.distribution.telemetry?.eventsUrl === '').toBe(true);
    telemetry.eventsUrl = overlay.distribution.telemetry.eventsUrl;
  }
  vi.doMock('../product.json', () => ({
    default: { distribution: { id, hostedApiBaseUrl: '', telemetry } },
  }));
  const destinations: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    destinations.push(new URL(url).pathname);
    return new Response(null, { status: 201 });
  });

  const dir = mkdtempSync(join(os.tmpdir(), 'distribution-consent-'));
  vi.spyOn(os, 'homedir').mockReturnValue(dir);
  vi.stubEnv('INTERPRETER_USER_DATA_DIR', join(dir, 'settings'));
  vi.stubEnv('INTERPRETER_HOME', join(dir, 'runtime'));
  const store = await import('./configStore');
  try {
    const { sendTelemetry } = await import('./telemetry');
    const send = () => sendTelemetry('info', { event: 'settings_opened' });
    await store.loadConfig();
    await send();
    expect(destinations).toHaveLength(0);
    await store.setTelemetryEnabled(true, (await store.getTelemetryPreference()).revision);
    store.clearConfigCache();
    expect(await store.getTelemetryEnabled()).toBe(true);
    await send();
    expect(destinations).toEqual(id === 'official' ? [] : ['/rest/v1/workstation_events']);
    destinations.length = 0;
    for (const event of ['feedback_opened', 'feedback_submitted']) {
      await sendTelemetry('info', { event });
    }
    expect(destinations).toHaveLength(0);
    await store.setTelemetryEnabled(false);
    store.clearConfigCache();
    await send();
    expect(destinations).toHaveLength(0);
  } finally {
    store.clearConfigCache();
    rmSync(dir, { recursive: true });
  }
});
