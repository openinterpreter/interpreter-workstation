import { readFileSync } from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('./configStore', () => ({
  getTelemetryEnabled: async () => true,
  loadConfig: async () => ({ deviceId: 'synthetic-device' }),
  getAppLaunchCount: async () => 1,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock('../product.json');
  vi.resetModules();
});

test.each(['official', 'custom'])('%s distribution gates opted-in workstation events', async id => {
  // Model a community product that has a working transport. The official
  // overlay must explicitly clear its URL, even if a key remains available.
  const telemetry = { eventsUrl: 'https://events.invalid', eventsAnonKey: 'synthetic' };
  if (id === 'official') {
    const overlay = JSON.parse(readFileSync('distribution/product.official.json', 'utf8'));
    if (overlay.distribution.telemetry?.eventsUrl === '') telemetry.eventsUrl = '';
  }
  vi.doMock('../product.json', () => ({
    default: { distribution: { id, hostedApiBaseUrl: '', telemetry } },
  }));
  const destinations: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    destinations.push(new URL(url).pathname);
    return new Response(null, { status: 201 });
  });

  const { sendTelemetry } = await import('./telemetry');
  await sendTelemetry('info', { event: 'synthetic' });
  expect(destinations).toEqual(id === 'official' ? [] : ['/rest/v1/workstation_events']);
});
