import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CURRENT_CONFIG_VERSION } from '../../server/configMigrations';
const endpoint = 'https://initial.invalid/errors';
const approved = 'https://approved.invalid/errors';
const original = { ...await import('../../shared/constants/errorReporting') };
mock.module('../../shared/constants/errorReporting', () => ({
  ...original, APPROVED_DIRECT_ERROR_INGEST_URL: approved, WORKSTATION_ERROR_REPORTING_URL: endpoint,
}));
const store = await import('../../server/configStore');
const reporter = await import('./errorReporter');
const { reportUnhandledExpressError } = await import('../../server/expressErrorReporter');
const keys = ['INTERPRETER_USER_DATA_DIR', 'INTERPRETER_HOME', 'CODEX_HOME'];
const env = keys.map(key => process.env[key]);
const originalFetch = globalThis.fetch;
const success = () => Response.json({ event_id: 'a'.repeat(32) });
const synthetic = 'private-fixture-text';
const profile = { agents: {}, configVersion: CURRENT_CONFIG_VERSION, telemetryEnabled: true };
let root: string;
let file: string;
let attempts: number;
let unexpected: boolean;
let leaked: boolean;
let respond: (signal?: AbortSignal | null) => Promise<Response>;

function configure(getTelemetryEnabled = store.getTelemetryEnabled, endpointUrl = endpoint) {
  reporter.initErrorReporter({
    enabled: true, release: 'test', environment: 'production', endpointUrl, getTelemetryEnabled,
    fetchImpl: globalThis.fetch,
  });
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'writer-test-'));
  mkdirSync(join(root, 'active'));
  file = join(root, 'active', 'config.json');
  writeFileSync(file, JSON.stringify(profile));
  attempts = 0;
  unexpected = leaked = false;
  respond = async () => success();
  globalThis.fetch = (async (input, init) => {
    if (![endpoint, approved].includes(String(input)) || init?.credentials !== 'omit') unexpected = true;
    if (Buffer.from(init?.body as Uint8Array).toString().includes(synthetic)) leaked = true;
    attempts++;
    return respond(init?.signal);
  }) as typeof fetch;
  store.setInterpreterHomeDir(join(root, 'active'));
  await store.loadConfig();
  configure();
});

afterEach(async () => {
  await reporter.closeErrorReporter(100);
  globalThis.fetch = originalFetch;
  store.clearConfigCache();
  keys.forEach((key, i) => {
    if (env[i] === undefined) delete process.env[key];
    else process.env[key] = env[i];
  });
  rmSync(root, { recursive: true });
  expect(unexpected).toBe(false);
  expect(leaked).toBe(false);
});
afterAll(() => { mock.module('../../shared/constants/errorReporting', () => original); });

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}
const capture = () => reporter.captureErrorException(new Error('test error'));
const reply = (status: number) => status === 200 ? success()
  : new Response(null, { status, headers: { location: approved } });

test('a stale positive check cannot initiate the first request', async () => {
  configure(async () => {
    const enabled = await store.getTelemetryEnabled();
    await store.setTelemetryEnabled(false);
    return enabled;
  });
  await capture();
  expect(attempts).toBe(0);
});
test('retry and approved redirect can both proceed while the original consent holds', async () => {
  const before = readFileSync(file);
  respond = async () => reply(attempts === 1 ? 503 : attempts === 2 ? 307 : 200);
  expect(Boolean(await capture())).toBe(true);
  expect(attempts).toBe(3);
  expect(before.equals(readFileSync(file))).toBe(true);
});

test('a queued retry revalidates after its delayed read, without blocking denial', async () => {
  let retry = false;
  const held = gate();
  const release = gate();
  configure(async () => {
    const enabled = await store.getTelemetryEnabled();
    if (retry) {
      held.release();
      await release.wait;
    }
    return enabled;
  });
  respond = async () => { retry = true; return reply(503); };
  const pending = capture();
  await held.wait;
  try { await store.setTelemetryEnabled(false); }
  finally { release.release(); }
  await pending;
  expect(attempts).toBe(1);
});

test('disabled endpoint, development server and absent opt-in make no attempts', async () => {
  configure(store.getTelemetryEnabled, '');
  await capture();
  await reportUnhandledExpressError(Error('test'), 'development');
  configure();
  await store.setTelemetryEnabled(false);
  await capture();
  await reportUnhandledExpressError(Error('test'), 'production');
  expect(attempts).toBe(0);
});

test('a failed retry consent read terminates the event even when the previous grant remains on disk', async () => {
  configure(async () => {
    if (attempts) throw Error(synthetic);
    return store.getTelemetryEnabled();
  });
  respond = async () => reply(503);
  expect(await capture()).toBeNull();
  expect(attempts).toBe(1);
});

test('a denied retry after the first redirect cannot reopen the original destination', async () => {
  const held = gate();
  const release = gate();
  respond = async () => {
    if (attempts === 1) return reply(307);
    held.release();
    await release.wait;
    return reply(503);
  };
  const pending = capture();
  await held.wait;
  try { await store.setTelemetryEnabled(false); }
  finally { release.release(); }
  expect(await pending).toBeNull();
  expect(attempts).toBe(2);
});

test('denial aborts the old request while a fresh grant survives the old flush', async () => {
  const held = gate();
  const release = gate();
  const signals: AbortSignal[] = [];
  respond = async signal => {
    if (signal) signals.push(signal);
    held.release();
    await release.wait;
    return signal?.aborted ? reply(307) : success();
  };
  const old = capture();
  await held.wait;
  const flushing = reporter.flushErrorReporter(200);
  try {
    await store.setTelemetryEnabled(false);
    expect(signals[0]?.aborted).toBe(true);
    expect(await old).toBeNull();
    await store.setTelemetryEnabled(true, (await store.getTelemetryPreference()).revision);
    const fresh = capture();
    expect(await flushing).toBe(true);
    release.release();
    expect(Boolean(await fresh)).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(attempts).toBe(2);
  } finally { release.release(); }
}, 2000);
