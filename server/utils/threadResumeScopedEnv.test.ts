import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { CarrierCustodyRejection, CodexService } from '../../src/lib/codex/service';
import { agentTabManager } from '../agentTabManager';
import { installUnloadedThreadCarrier } from '../agentTaskService';
import {
  buildInterpreterCliShellEnvironmentPolicy,
  buildScopedShellEnvironmentPolicy,
  INTERPRETER_CALLER_TOKEN_ENV,
  INTERPRETER_CLI_PATH_ENV,
  INTERPRETER_CLI_SERVER_CONNECTION_ENV,
} from './interpreterCliRuntime';
import { HOST_ONLY_SHELL_EXCLUDES } from './hostOnlyEnvironment';
import { startWakeThreadTurn } from './wakeSourcesRuntime';
import { inspectThread } from './wakeSourcesRuntime';
import { THREAD_INPUT_SOURCE, WakeSources, wakeClientId, type WakeEvent } from './wakeSources';
import { createFakeNative, interruptedLongTurn, shellNamesFor, type FakeNativeState } from
  '../__tests__/scopedResumeNative.fixture';

// Fake sentinels only. Names match the host-only and provider variables that
// must never reach a scoped shell; values are obviously fake.
const SENTINELS = {
  TEST_HOST_ONLY_SECRET: 'sentinel',
  WORKSTATION_WAKE_TOKEN: 'sentinel',
  INTERPRETER_LIVE_OPENAI_API_KEY: 'sentinel',
  INTERPRETER_SUPERVISOR_SIGNER_COMMAND: 'sentinel',
  OPENAI_API_KEY: 'sentinel',
  AWS_SECRET_ACCESS_KEY: 'sentinel',
};
const CALLER_NAMES = [INTERPRETER_CALLER_TOKEN_ENV, INTERPRETER_CLI_PATH_ENV, INTERPRETER_CLI_SERVER_CONNECTION_ENV];
const ALLOWLIST = ['PATH', 'HOME', 'LANG'];

const restores: Array<() => void> = [];
const boundTokens: string[] = [];
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  for (const token of boundTokens.splice(0)) agentTabManager.disposeBinding(token);
});

function withSentinels() {
  const prior = Object.fromEntries(Object.keys(SENTINELS).map(key => [key, process.env[key]]));
  Object.assign(process.env, SENTINELS, { LANG: process.env.LANG ?? 'C.UTF-8' });
  restores.push(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

function captureWarnings() {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  restores.push(() => { console.warn = original; });
  return warnings;
}

function unloadedThread(threadId: string, turns = [interruptedLongTurn('turn-long', 1_000)]): FakeNativeState {
  return { threads: [{ id: threadId, cwd: '/workspace/worker', status: 'notLoaded', turns }] };
}

function expectScoped(names: string[]) {
  for (const sentinel of Object.keys(SENTINELS)) expect(names.includes(sentinel)).toBe(false);
  for (const name of ALLOWLIST) expect(names.includes(name)).toBe(true);
}

describe('a thread resumed without its caller', () => {
  test('gets the scoped policy: allowlist present, no sentinel service variable', async () => {
    withSentinels();
    restores.push(installUnloadedThreadCarrier());
    const warnings = captureWarnings();
    const threadId = crypto.randomUUID();
    // A window-scoped prior caller refuses a fresh caller: no carrier is given.
    const callerToken = `agtok_${crypto.randomUUID()}`;
    agentTabManager.bindThread({ agentId: `window-${crypto.randomUUID()}`, callerToken, threadId,
      workspacePath: '/workspace/worker', windowSessionKey: 'window-a' });
    boundTokens.push(callerToken);
    const native = createFakeNative(unloadedThread(threadId));
    expect(await startWakeThreadTurn(threadId, 'wake', new CodexService(native.client))).toBe('turn-2');
    expect(native.resumes).toHaveLength(1);
    const resumed = native.resumes[0]!;
    expect(resumed.hadPolicy).toBe(true);
    expect(resumed.inherit).toBe('core');
    expectScoped(resumed.shellNames);
    for (const name of CALLER_NAMES) expect(resumed.setNames.includes(name)).toBe(false);
    expect(warnings).toContain(`[Unloaded thread carrier] ${JSON.stringify({ threadId,
      carrier: 'not_given', cause: 'carrier_refused' })}`);
  });

  test('with no registered base, the runtime allowlist alone; a loaded thread keeps its shell', async () => {
    withSentinels();
    const threadId = crypto.randomUUID();
    const native = createFakeNative(unloadedThread(threadId));
    const service = new CodexService(native.client);
    await service.resumeThread({ threadId, model: null, cwd: '/workspace/worker', config: { mcp_servers: {} } });
    expect(native.resumes[0]).toMatchObject({ hadPolicy: true, inherit: 'core', setNames: [] });
    expectScoped(native.resumes[0]!.shellNames);
    // Loaded now: a second plain resume carries no policy and is accepted.
    await service.resumeThread({ threadId, model: null, cwd: '/workspace/worker', config: { mcp_servers: {} } });
    expect(native.resumes).toHaveLength(1);
  });

  test('fails closed when the thread state cannot be read or no scoped base can be built', async () => {
    const threadId = crypto.randomUUID();
    const native = createFakeNative(unloadedThread(threadId));
    const unreadable = { ...native.client, threadRead: async () => { throw new Error('unavailable'); } };
    await expect(new CodexService(unreadable as never).resumeThread({ threadId, model: null,
      cwd: '/workspace/worker', config: {} })).rejects.toBeInstanceOf(CarrierCustodyRejection);
    const { setScopedShellPolicyProvider } = await import('../../src/lib/codex/service');
    restores.push(setScopedShellPolicyProvider(() => ({ inherit: 'all', set: {} })));
    await expect(new CodexService(native.client).resumeThread({ threadId, model: null,
      cwd: '/workspace/worker', config: {} })).rejects.toThrow('Scoped shell environment policy unavailable');
    expect(native.resumes).toHaveLength(0);
  });

  test('the scoped base is exactly the carrier policy without the three caller variables', () => {
    for (const machine of [false, true]) {
      const env = { ...process.env, ...SENTINELS, FAL_KEY: 'sentinel', INTERPRETER_OVERLAY_DEBUG_TOKEN: 'sentinel',
        CLOUDSDK_AUTH_ACCESS_TOKEN: 'sentinel', HOST_TICKET_KEY: 'sentinel', HOST_GUEST_PASSWORD: 'sentinel',
        ...(machine ? { INTERPRETER_MACHINE_RUN_ID: 'run-1' } : {}) };
      // Both sides resolve the bundled tools and linked runtime from the same
      // host, exactly as the server builds them.
      const carrier = buildInterpreterCliShellEnvironmentPolicy('agtok_fixture', env, 'linux', undefined,
        'http:http://127.0.0.1:1');
      const scoped = buildScopedShellEnvironmentPolicy(env, 'linux');
      expect(scoped.inherit).toBe(carrier.inherit);
      expect(scoped.exclude).toEqual(carrier.exclude);
      expect(Object.keys(scoped.set).sort()).toEqual(Object.keys(carrier.set)
        .filter(name => !CALLER_NAMES.includes(name)).sort());
      expect(Object.keys(scoped.set).includes('FAL_KEY')).toBe(true);
      for (const policy of [carrier, scoped]) {
        const names = shellNamesFor(policy, env);
        // Host-only names never reach a shell, even one that inherits everything.
        for (const name of ['WORKSTATION_WAKE_TOKEN', 'INTERPRETER_LIVE_OPENAI_API_KEY',
          'INTERPRETER_SUPERVISOR_SIGNER_COMMAND', 'INTERPRETER_OVERLAY_DEBUG_TOKEN',
          'CLOUDSDK_AUTH_ACCESS_TOKEN', 'HOST_TICKET_KEY', 'HOST_GUEST_PASSWORD']) {
          expect(names.includes(name)).toBe(false);
        }
        expect(names.includes('TEST_HOST_ONLY_SECRET')).toBe(machine);
      }
      if (machine) expect(carrier.exclude).toEqual([...HOST_ONLY_SHELL_EXCLUDES]);
      else expect(carrier.exclude).toBeUndefined();
    }
  });
});

describe('carrier custody at service start', () => {
  test('a thread not loaded whose long last turn was interrupted gets its carrier', async () => {
    withSentinels();
    restores.push(installUnloadedThreadCarrier());
    const warnings = captureWarnings();
    const threadId = crypto.randomUUID();
    const native = createFakeNative(unloadedThread(threadId));
    const service = new CodexService(native.client);
    expect(await service.ensureGoalContinuation(threadId)).toBe('loaded');
    const binding = agentTabManager.getBindingForThread(threadId);
    if (binding) boundTokens.push(binding.callerToken);
    expect(binding?.workspacePath).toBe('/workspace/worker');
    const resumed = native.resumes[0]!;
    for (const name of CALLER_NAMES) expect(resumed.setNames.includes(name)).toBe(true);
    expectScoped(resumed.shellNames);
    expect(warnings.some(line => line.startsWith('[Unloaded thread carrier]'))).toBe(false);
  });

  test('a rejection is logged with its typed reason, rolled back, and resumes nothing', async () => {
    restores.push(installUnloadedThreadCarrier());
    const warnings = captureWarnings();
    const threadId = crypto.randomUUID();
    const native = createFakeNative(unloadedThread(threadId), { loadedListFailures: 3 });
    const service = new CodexService(native.client);
    expect(await service.ensureGoalContinuation(threadId)).toBe('not_started');
    expect(native.resumes).toHaveLength(0);
    expect(agentTabManager.getBindingForThread(threadId)).toBeUndefined();
    for (const attempt of [1, 2, 3]) {
      expect(warnings).toContain(`[Unloaded thread carrier] ${JSON.stringify({ threadId,
        carrier: 'custody_rejected', check: 'read_failed', custodyStatus: 'notLoaded', attempt,
        next: attempt < 3 ? 'retry' : 'not_resumed' })}`);
    }
    expect(warnings).toContain(`[Goal continuation] ${JSON.stringify({ threadId, continuation: 'not_started',
      cause: 'carrier_custody_read_failed', nativeCode: null })}`);
    expect(warnings.join('\n')).not.toContain('agtok_');
  });

  test('a transient rejection is retried within the resume and the carrier is attached', async () => {
    restores.push(installUnloadedThreadCarrier());
    const warnings = captureWarnings();
    const threadId = crypto.randomUUID();
    const native = createFakeNative(unloadedThread(threadId), { loadedListFailures: 1 });
    expect(await new CodexService(native.client).ensureGoalContinuation(threadId)).toBe('loaded');
    const binding = agentTabManager.getBindingForThread(threadId);
    if (binding) boundTokens.push(binding.callerToken);
    expect(native.resumes[0]!.setNames.includes(INTERPRETER_CALLER_TOKEN_ENV)).toBe(true);
    expect(warnings.filter(line => line.includes('"check":"read_failed"'))).toHaveLength(1);
  });

  test('a loaded or active thread is reported with its own check', async () => {
    restores.push(installUnloadedThreadCarrier());
    const warnings = captureWarnings();
    const threadId = crypto.randomUUID();
    const state = unloadedThread(threadId);
    const native = createFakeNative(state);
    // Loaded between the first observation and the custody check.
    let reads = 0;
    const racing = { ...native.client, threadRead: async (params: { threadId: string }) => {
      if (reads++ === 1) state.threads[0]!.status = 'active';
      return native.client.threadRead(params as never);
    } };
    await expect(new CodexService(racing as never).startExistingThreadTurn(threadId, 'x', '/workspace/worker',
      { mcp_servers: {} })).rejects.toMatchObject({ code: 'CARRIER_CUSTODY_ACTIVE_TURN' });
    expect(warnings.some(line => line.includes('"check":"active_turn"') &&
      line.includes('"custodyStatus":"active"'))).toBe(true);
    expect(native.resumes).toHaveLength(0);
  });
});

describe('a thread read as loaded', () => {
  test('that unloads before the resume is loaded with the scoped policy, admitted once', async () => {
    withSentinels();
    restores.push(installUnloadedThreadCarrier());
    captureWarnings();
    const threadId = crypto.randomUUID();
    const state = unloadedThread(threadId);
    state.threads[0]!.status = 'idle';
    const native = createFakeNative(state, { unloadBeforeResume: true });
    expect(await startWakeThreadTurn(threadId, 'wake', new CodexService(native.client), 'wake_race'))
      .toBe('turn-2');
    expect(native.resumes).toHaveLength(1);
    const resumed = native.resumes[0]!;
    expect(resumed.hadPolicy).toBe(true);
    expect(resumed.inherit).toBe('core');
    expectScoped(resumed.shellNames);
    for (const name of CALLER_NAMES) expect(resumed.setNames.includes(name)).toBe(false);
    expect(native.starts).toEqual([{ threadId, clientUserMessageId: 'wake_race' }]);
  });

  test('that stays loaded keeps its live environment after a typed refusal, admitted once', async () => {
    restores.push(installUnloadedThreadCarrier());
    const infos: string[] = [];
    const original = console.info;
    console.info = (...args: unknown[]) => { infos.push(args.map(String).join(' ')); };
    restores.push(() => { console.info = original; });
    const threadId = crypto.randomUUID();
    const state = unloadedThread(threadId);
    state.threads[0]!.status = 'idle';
    const native = createFakeNative(state);
    const configs: Array<Record<string, unknown> | null | undefined> = [];
    const client = { ...native.client, resumeThread: async (...args: unknown[]) => {
      configs.push(args[4] as Record<string, unknown> | null | undefined);
      return (native.client.resumeThread as (...a: unknown[]) => Promise<string>)(...args);
    } };
    expect(await startWakeThreadTurn(threadId, 'wake', new CodexService(client as never), 'wake_loaded'))
      .toBe('turn-2');
    // Refused once, never repeated without a policy: the loaded thread takes the input directly.
    expect(configs.map(config => !!config?.shell_environment_policy)).toEqual([true]);
    expect(native.resumes).toHaveLength(0);
    expect(native.starts).toEqual([{ threadId, clientUserMessageId: 'wake_loaded' }]);
    expect(infos).toContain(`[Unloaded thread carrier] ${JSON.stringify({ threadId, carrier: 'not_given',
      check: 'loaded', custodyStatus: 'loaded', next: 'live_environment_kept' })}`);
  });
});

describe('a loaded thread that changes after refusing the policy', () => {
  test('active with no subscriber, idle before the next call: never loaded without the policy', async () => {
    withSentinels();
    restores.push(installUnloadedThreadCarrier());
    captureWarnings();
    const threadId = crypto.randomUUID();
    const state = unloadedThread(threadId);
    state.threads[0]!.status = 'active';
    state.threads[0]!.subscribed = false;
    // The refused resume found the turn running; it ends before the next call.
    const native = createFakeNative(state, { afterResume: (thread, attempt) => {
      if (attempt === 1) thread.status = 'idle';
    } });
    const service = new CodexService(native.client);
    expect(await service.startExistingThreadTurn(threadId, 'input', '/workspace/worker', { mcp_servers: {} },
      'input_a')).toBe('turn-2');
    // No load at all, and certainly none without the scoped policy.
    expect(native.resumes.filter(resume => !resume.hadPolicy)).toEqual([]);
    for (const resume of native.resumes) expectScoped(resume.shellNames);
    expect(native.starts).toEqual([{ threadId, clientUserMessageId: 'input_a' }]);
  });

  test('runtime restarted before the next call: refused with a typed reason, never loaded unscoped', async () => {
    withSentinels();
    restores.push(installUnloadedThreadCarrier());
    captureWarnings();
    const threadId = crypto.randomUUID();
    const state = unloadedThread(threadId);
    state.threads[0]!.status = 'idle';
    // The runtime child is respawned after refusing the policy: nothing is loaded.
    const native = createFakeNative(state, { afterResume: (thread, attempt) => {
      if (attempt === 1) thread.status = 'notLoaded';
    } });
    const service = new CodexService(native.client);
    await expect(service.startExistingThreadTurn(threadId, 'input', '/workspace/worker', { mcp_servers: {} },
      'input_b')).rejects.toMatchObject({ code: 'CARRIER_CUSTODY_STATUS_UNSTABLE' });
    expect(native.resumes.filter(resume => !resume.hadPolicy)).toEqual([]);
    expect(native.starts).toEqual([]);
    // The next attempt of the same input loads the thread with its carrier, once.
    expect(await service.startExistingThreadTurn(threadId, 'input', '/workspace/worker', { mcp_servers: {} },
      'input_b')).toBe('turn-2');
    expect(native.resumes).toHaveLength(1);
    for (const name of CALLER_NAMES) expect(native.resumes[0]!.setNames.includes(name)).toBe(true);
    expectScoped(native.resumes[0]!.shellNames);
    expect(native.starts).toEqual([{ threadId, clientUserMessageId: 'input_b' }]);
    const binding = agentTabManager.getBindingForThread(threadId);
    if (binding) boundTokens.push(binding.callerToken);
  });

  test('idle with no subscriber is loaded again with the scoped policy, admitted once', async () => {
    withSentinels();
    restores.push(installUnloadedThreadCarrier());
    captureWarnings();
    const threadId = crypto.randomUUID();
    const state = unloadedThread(threadId);
    state.threads[0]!.status = 'idle';
    state.threads[0]!.subscribed = false;
    const native = createFakeNative(state);
    expect(await new CodexService(native.client).startExistingThreadTurn(threadId, 'input', '/workspace/worker',
      { mcp_servers: {} }, 'input_c')).toBe('turn-2');
    expect(native.resumes).toHaveLength(1);
    expect(native.resumes[0]!.hadPolicy).toBe(true);
    expectScoped(native.resumes[0]!.shellNames);
    expect(native.starts).toEqual([{ threadId, clientUserMessageId: 'input_c' }]);
  });
});

describe('a refused resume keeps queued input', () => {
  test('the pending input stays pending, then is admitted exactly once', async () => {
    restores.push(installUnloadedThreadCarrier());
    captureWarnings();
    const root = await mkdtemp(path.join(os.tmpdir(), 'scoped-resume-wake-'));
    const threadId = crypto.randomUUID();
    const now = Date.now();
    const pending: WakeEvent = { threadId, sourceId: THREAD_INPUT_SOURCE, eventId: 'input_pending',
      message: 'queued work', status: 'pending', createdAt: new Date(now - 5_000).toISOString() };
    const held: WakeEvent = { threadId, sourceId: THREAD_INPUT_SOURCE, eventId: 'input_held',
      message: '', status: 'held', createdAt: new Date(now - 6_000).toISOString() };
    await writeFile(path.join(root, 'wake-sources.json'), JSON.stringify({ sources: [], events: [held, pending] }));
    const native = createFakeNative(unloadedThread(threadId), { loadedListFailures: 3 });
    const service = new CodexService(native.client);
    const wake = new WakeSources({
      inspect: (id, since) => inspectThread(id, since, service),
      custody: async () => { throw new Error('not needed'); },
      steer: async () => { throw new Error('unexpected steer'); },
      start: (id, message, clientId) => startWakeThreadTurn(id, message, service, clientId),
    }, root, 30_000, { intervalMs: 0, followUpMs: 0, retryMs: 0 });
    try {
      await wake.initialize();
      await wake.tick(now);
      const refused = wake.find(threadId, THREAD_INPUT_SOURCE, 'input_pending');
      expect(refused).toMatchObject({ status: 'pending' });
      expect(refused?.failure).toMatchObject({ phase: 'resume', code: 'CARRIER_CUSTODY_READ_FAILED' });
      expect(native.resumes).toHaveLength(0);
      expect(native.starts).toHaveLength(0);
      // Not offered again before its backoff.
      await wake.tick(now + 1_000);
      expect(native.starts).toHaveLength(0);
      await wake.tick(now + 61_000);
      await wake.tick(now + 62_000);
      await wake.tick(now + 63_000);
      expect(wake.find(threadId, THREAD_INPUT_SOURCE, 'input_pending')).toMatchObject({ status: 'admitted',
        turnId: 'turn-2' });
      expect(native.starts).toEqual([{ threadId,
        clientUserMessageId: wakeClientId({ threadId, sourceId: THREAD_INPUT_SOURCE, eventId: 'input_pending' }) }]);
      expect(native.resumes).toHaveLength(1);
      expect(native.resumes[0]!.setNames.includes(INTERPRETER_CALLER_TOKEN_ENV)).toBe(true);
      expect(wake.find(threadId, THREAD_INPUT_SOURCE, 'input_held')).toMatchObject({ status: 'held' });
      const binding = agentTabManager.getBindingForThread(threadId);
      if (binding) boundTokens.push(binding.callerToken);
    } finally { await wake.stop(); await rm(root, { recursive: true, force: true }); }
  });
});

describe('a thread refused at startup', () => {
  test('is loaded with its carrier by the next ordinary input, admitted exactly once', async () => {
    restores.push(installUnloadedThreadCarrier());
    const warnings = captureWarnings();
    const root = await mkdtemp(path.join(os.tmpdir(), 'scoped-resume-later-input-'));
    const threadId = crypto.randomUUID();
    const now = Date.now();
    // Every custody read fails at startup: the Goal continuation loads nothing.
    const native = createFakeNative(unloadedThread(threadId), { loadedListFailures: 3 });
    const service = new CodexService(native.client);
    expect(await service.ensureGoalContinuation(threadId)).toBe('not_started');
    expect(native.resumes).toHaveLength(0);
    expect(warnings).toContain(`[Goal continuation] ${JSON.stringify({ threadId, continuation: 'not_started',
      cause: 'carrier_custody_read_failed', nativeCode: null })}`);
    // A later thread input takes the ordinary admission path.
    const input: WakeEvent = { threadId, sourceId: THREAD_INPUT_SOURCE, eventId: 'later_input',
      message: 'later work', status: 'pending', createdAt: new Date(now).toISOString() };
    await writeFile(path.join(root, 'wake-sources.json'), JSON.stringify({ sources: [], events: [input] }));
    const wake = new WakeSources({
      inspect: (id, since) => inspectThread(id, since, service),
      custody: async () => { throw new Error('not needed'); },
      steer: async () => { throw new Error('unexpected steer'); },
      start: (id, message, clientId) => startWakeThreadTurn(id, message, service, clientId),
    }, root, 30_000, { intervalMs: 0, followUpMs: 0, retryMs: 0 });
    try {
      await wake.initialize();
      await wake.tick(now + 1_000);
      await wake.tick(now + 2_000);
      await wake.tick(now + 3_000);
      expect(wake.find(threadId, THREAD_INPUT_SOURCE, 'later_input')).toMatchObject({ status: 'admitted',
        turnId: 'turn-2' });
      expect(native.resumes).toHaveLength(1);
      for (const name of CALLER_NAMES) expect(native.resumes[0]!.setNames.includes(name)).toBe(true);
      expect(native.starts).toEqual([{ threadId,
        clientUserMessageId: wakeClientId({ threadId, sourceId: THREAD_INPUT_SOURCE, eventId: 'later_input' }) }]);
      const binding = agentTabManager.getBindingForThread(threadId);
      expect(binding?.workspacePath).toBe('/workspace/worker');
      if (binding) boundTokens.push(binding.callerToken);
    } finally { await wake.stop(); await rm(root, { recursive: true, force: true }); }
  }, 60_000);
});

describe('operator bind of a loaded thread without a caller', () => {
  const app = express();
  app.use(express.json());
  test('is operator-only, loopback-only, exact, and refuses without native access when not eligible', async () => {
    const { default: router } = await import('../routes/agent');
    app.use('/api/agent', router);
    const prior = process.env.WORKSTATION_WAKE_TOKEN;
    process.env.WORKSTATION_WAKE_TOKEN = 'test-operator-token';
    restores.push(() => {
      if (prior === undefined) delete process.env.WORKSTATION_WAKE_TOKEN;
      else process.env.WORKSTATION_WAKE_TOKEN = prior;
    });
    const threadId = '00000000-0000-4000-8000-0000000000f1';
    const url = `/api/agent/threads/${threadId}/caller/bind-loaded`;
    const body = { workspace: '/workspace/worker', expectedGeneration: `sha256:${'a'.repeat(64)}` };
    const auth = 'Bearer test-operator-token';
    expect((await request(app).post(url).send(body)).status).toBe(401);
    expect((await request(app).post(url).set('Authorization', 'Bearer wrong').send(body)).status).toBe(401);
    expect((await request(app).post(url).set('Authorization', auth)
      .set('Origin', 'https://elsewhere.example').send(body)).status).toBe(401);
    expect((await request(app).post(url).set('Authorization', auth)
      .set('X-Forwarded-Host', 'relay.example').send(body)).status).toBe(401);
    expect((await request(app).post(url).set('Authorization', auth)
      .send({ workspace: '/workspace/worker' })).status).toBe(400);
    expect((await request(app).post(url).set('Authorization', auth)
      .send({ ...body, input: 'never' })).status).toBe(400);
    // Not loaded scoped-without-caller by this runtime: reload is the repair.
    const refused = await request(app).post(url).set('Authorization', auth).send(body);
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ category: 'reload_required', bound: false });
  }, 60_000);

  test('refuses while an input is pending or an offered outcome is unknown', async () => {
    const { wakeSources } = await import('./wakeSourcesRuntime');
    const { default: router } = await import('../routes/agent');
    const local = express();
    local.use(express.json());
    local.use('/api/agent', router);
    const prior = process.env.WORKSTATION_WAKE_TOKEN;
    process.env.WORKSTATION_WAKE_TOKEN = 'test-operator-token';
    restores.push(() => {
      if (prior === undefined) delete process.env.WORKSTATION_WAKE_TOKEN;
      else process.env.WORKSTATION_WAKE_TOKEN = prior;
    });
    const threadId = '00000000-0000-4000-8000-0000000000f2';
    const original = wakeSources.list.bind(wakeSources);
    for (const status of ['pending', 'offered'] as const) {
      (wakeSources as { list: typeof wakeSources.list }).list = ((id: string) => ({ sources: [],
        events: [{ threadId: id, sourceId: THREAD_INPUT_SOURCE, eventId: 'e1', message: '', status,
          createdAt: new Date().toISOString() }] })) as never;
      try {
        const response = await request(local).post(`/api/agent/threads/${threadId}/caller/bind-loaded`)
          .set('Authorization', 'Bearer test-operator-token')
          .send({ workspace: '/workspace/worker', expectedGeneration: `sha256:${'a'.repeat(64)}` });
        expect(response.status).toBe(409);
        expect(response.body).toEqual({ category: 'active_or_pending', bound: false });
      } finally { (wakeSources as { list: typeof wakeSources.list }).list = original; }
    }
  }, 60_000);
});

describe('bind of a loaded scoped thread', () => {
  test('adds the carrier keys in place with a fresh caller of the prior scope, no input', async () => {
    const { bindLoadedThreadCaller } = await import('../agentTaskService');
    const { getCodexService } = await import('../../src/lib/codex/service');
    const service = getCodexService();
    const threadId = '00000000-0000-4000-8000-0000000000f3';
    const generation = `sha256:${'a'.repeat(64)}`;
    const next = `sha256:${'b'.repeat(64)}`;
    const original = { scoped: service.isLoadedScopedWithoutCarrier, shell: service.readThreadShell,
      read: service.readThreadCallerPolicy, custody: service.readNativeCustody,
      repair: service.repairThreadCallerPolicy, start: service.startExistingThreadTurn };
    restores.push(() => Object.assign(service, { isLoadedScopedWithoutCarrier: original.scoped,
      readThreadShell: original.shell, readThreadCallerPolicy: original.read,
      readNativeCustody: original.custody, repairThreadCallerPolicy: original.repair,
      startExistingThreadTurn: original.start }));
    const scoped = { interpreterCliPath: false, interpreterCliServerConnection: false,
      interpreterCallerToken: false, path: true };
    const full = { interpreterCliPath: true, interpreterCliServerConnection: true,
      interpreterCallerToken: true, path: true };
    let reads = 0;
    let repairedKeys: string[] = [];
    let started = 0;
    Object.assign(service, {
      isLoadedScopedWithoutCarrier: () => true,
      readThreadShell: async () => ({ id: threadId, cwd: '/workspace/worker', status: 'idle',
        parentThreadId: null, ephemeral: false, archived: false }),
      readThreadCallerPolicy: async () => ({ contractVersion: 1, threadId, availability: 'available',
        ownerIdentity: threadId, unavailableReason: null, policyGeneration: reads++ ? next : generation,
        keyPresence: reads === 1 ? scoped : full }),
      readNativeCustody: async () => ({ threadId, status: 'idle', queuedSubmissionCount: 0 }),
      repairThreadCallerPolicy: async (_id: string, expected: string, values: Record<string, string>) => {
        expect(expected).toBe(generation);
        repairedKeys = Object.keys(values).sort();
        return { contractVersion: 1, threadId, availability: 'available', ownerIdentity: threadId,
          unavailableReason: null, policyGeneration: next, keyPresence: full, repaired: true };
      },
      startExistingThreadTurn: async () => { started++; return 'never'; },
    });
    const result = await bindLoadedThreadCaller(threadId, '/workspace/worker', generation);
    const binding = agentTabManager.getBindingForThread(threadId);
    if (binding) boundTokens.push(binding.callerToken);
    expect(result).toEqual({ threadId, bound: true, keyPresence: full, policyGeneration: next });
    expect(JSON.stringify(result)).not.toContain('agtok_');
    expect(repairedKeys).toEqual(['interpreterCallerToken', 'interpreterCliPath',
      'interpreterCliServerConnection', 'path']);
    expect(binding?.workspacePath).toBe('/workspace/worker');
    expect(started).toBe(0);
    // A thread loaded with the inherited environment (no scoped PATH) is refused.
    reads = 0;
    Object.assign(service, { readThreadCallerPolicy: async () => ({ contractVersion: 1, threadId,
      availability: 'available', ownerIdentity: threadId, unavailableReason: null,
      policyGeneration: generation, keyPresence: { ...scoped, path: false } }) });
    if (binding) agentTabManager.disposeBinding(binding.callerToken);
    await expect(bindLoadedThreadCaller(threadId, '/workspace/worker', generation))
      .rejects.toMatchObject({ category: 'owner_changed' });
  });
});
