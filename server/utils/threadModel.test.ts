import { describe, expect, test } from 'bun:test';
import { CodexService, type CodexClient } from '../../src/lib/codex/service';
import { meetsThreadModelFloor, readThreadModel, setThreadModel, THREAD_MODEL_TARGET } from './threadModel';

const threadId = '01a10d83-0ca6-75e4-843e-2d03aa5f41cd';
const efforts = (...values: string[]) => values.map(reasoningEffort => ({ reasoningEffort, description: '' }));
const catalogue = [
  { model: 'gpt-6.1-sol', supportedReasoningEfforts: efforts('low', 'medium', 'high', 'xhigh', 'max', 'ultra') },
  { model: 'gpt-6-sol', supportedReasoningEfforts: efforts('low', 'medium', 'high') },
  { model: 'gpt-5.6-luna', supportedReasoningEfforts: efforts('low', 'medium', 'high', 'xhigh', 'max') },
];

/** A fake runtime client behind a real CodexService. It records every client
 * method called, and holds one ACTIVE turn and one queued input. */
function fakeRuntime(initial: { model: string; reasoningEffort: string },
  options: { status?: unknown; ephemeral?: boolean; archived?: boolean; applies?: boolean;
    goalStatus?: string; runtimeQueued?: number } = {}) {
  const calls: Array<{ method: string; params: unknown; args?: unknown[] }> = [];
  const state = { ...initial, activeTurnId: 'turn-active-1', queued: [{ id: 'queued-1' }],
    status: options.status ?? { type: 'active', activeFlags: [] } as unknown };
  const thread = () => ({
    id: threadId, cwd: '/work', modelProvider: 'openai', ephemeral: options.ephemeral ?? false,
    model: state.model, reasoningEffort: state.reasoningEffort,
    status: state.status,
  });
  const handlers: Record<string, (params: any) => unknown> = {
    subscribe: () => () => {},
    configRead: async () => ({ config: {}, origins: {}, layers: null }),
    threadRead: () => ({ thread: thread() }),
    threadList: () => ({ data: options.archived ? [{ id: threadId }] : [], nextCursor: null }),
    modelList: () => ({ data: catalogue, nextCursor: null }),
    threadGoalGet: () => ({ goal: options.goalStatus ? { status: options.goalStatus } : null }),
    threadQueueList: () => ({ data: Array.from({ length: options.runtimeQueued ?? 0 }, (_, i) => ({ id: `q${i}` })),
      nextCursor: null }),
    resumeThread: (threadId: string) => { state.status = { type: 'idle' }; return threadId; },
    threadSettingsUpdate: (params: { model: string; effort: string }) => {
      if (options.applies !== false) { state.model = params.model; state.reasoningEffort = params.effort; }
      return undefined;
    },
  };
  const client = new Proxy({}, {
    get: (_target, property: string) => {
      if (property === 'then') return undefined;
      return (params: unknown, ...rest: unknown[]) => {
        calls.push({ method: property, params, args: [params, ...rest] });
        const handler = handlers[property];
        if (!handler) throw new Error(`unexpected runtime call ${property}`);
        return property === 'subscribe' ? handler(params) : Promise.resolve(handler(params));
      };
    },
  }) as unknown as CodexClient;
  const service = new CodexService(client);
  const runtimeCalls = () => calls.filter(call => call.method !== 'subscribe').map(call => call.method);
  return { service, calls, state, runtimeCalls };
}

const fast = { readBackTimeoutMs: 50, readBackIntervalMs: 1 };
const luna = { model: 'gpt-5.6-luna', reasoningEffort: 'max' };

describe('thread model floor', () => {
  test('accepts GPT-6.1 Sol/Luna/Terra and GPT-6.2+ Sol/Luna/Terra/Astra', () => {
    for (const model of [
      'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.1-luna', 'gpt-6.2-sol', 'gpt-6.2-astra',
      'gpt-6.3-astra', 'gpt-6.9.1-terra', 'gpt-7.0-astra',
    ]) {
      expect(meetsThreadModelFloor(model)).toBe(true);
    }
    for (const model of ['gpt-6-sol', 'gpt-5.6-luna', 'gpt-6-astra', 'gpt-reserve', 'gpt-6.1-astra', 'gpt-6.1-sol-x']) {
      expect(meetsThreadModelFloor(model)).toBe(false);
    }
    expect(THREAD_MODEL_TARGET).toBe('gpt-6.3-astra');
  });
});

describe('thread model change', () => {
  test('missing effort is refused before any runtime call', async () => {
    const runtime = fakeRuntime(luna);
    const outcome = await setThreadModel(runtime.service, threadId,
      { model: 'gpt-6.1-sol', expected: luna }, fast);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure).toMatchObject({ status: 400, body: { code: 'reasoning_effort_required' } });
    expect(runtime.runtimeCalls()).toEqual([]);
  });

  test('below-floor models are 422 model_below_floor', async () => {
    for (const model of ['gpt-6-sol', 'gpt-5.6-luna', 'gpt-6-astra', 'gpt-reserve']) {
      const runtime = fakeRuntime(luna);
      const outcome = await setThreadModel(runtime.service, threadId,
        { model, reasoningEffort: 'medium', expected: luna }, fast);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.failure).toMatchObject({ status: 422, body: { code: 'model_below_floor' } });
      expect(runtime.runtimeCalls()).toEqual([]);
    }
  });

  test('a stale expected value is 409 with the current values and no update', async () => {
    const runtime = fakeRuntime(luna);
    const outcome = await setThreadModel(runtime.service, threadId,
      { model: 'gpt-6.1-sol', reasoningEffort: 'medium', expected: { model: 'gpt-6-sol', reasoningEffort: 'max' } }, fast);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.failure.status).toBe(409);
      expect(outcome.failure.body).toMatchObject({ code: 'expected_mismatch', current: luna });
    }
    expect(runtime.runtimeCalls()).not.toContain('threadSettingsUpdate');
  });

  test('active loaded thread: one settings update with model and effort, no turn or input', async () => {
    const runtime = fakeRuntime(luna);
    const outcome = await setThreadModel(runtime.service, threadId,
      { model: 'gpt-6.1-sol', reasoningEffort: 'medium', expected: luna }, fast);
    expect(outcome).toEqual({ ok: true, changed: true, body: {
      threadId, previous: luna, current: { model: 'gpt-6.1-sol', reasoningEffort: 'medium' }, appliesFrom: 'next_turn' } });
    const updates = runtime.calls.filter(call => call.method === 'threadSettingsUpdate');
    expect(updates.map(call => call.args)).toEqual([[{ threadId, model: 'gpt-6.1-sol', effort: 'medium' }]]);
    expect(new Set(runtime.runtimeCalls())).toEqual(new Set(['threadRead', 'threadList', 'configRead', 'modelList', 'threadSettingsUpdate']));
    expect(runtime.state.activeTurnId).toBe('turn-active-1');
    expect(runtime.state.queued).toEqual([{ id: 'queued-1' }]);
  });

  test('idempotent repeat makes no runtime update', async () => {
    const current = { model: 'gpt-6.1-sol', reasoningEffort: 'medium' };
    const runtime = fakeRuntime(current);
    const outcome = await setThreadModel(runtime.service, threadId,
      { ...current, expected: current }, fast);
    expect(outcome).toEqual({ ok: true, changed: false, body: {
      threadId, previous: current, current, appliesFrom: 'next_turn' } });
    expect(runtime.runtimeCalls()).not.toContain('threadSettingsUpdate');
    expect(runtime.runtimeCalls()).not.toContain('modelList');
  });

  test('unsupported effort for the listed model is 422', async () => {
    const runtime = fakeRuntime(luna);
    const outcome = await setThreadModel(runtime.service, threadId,
      { model: 'gpt-6.1-sol', reasoningEffort: 'minimal', expected: luna }, fast);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure).toMatchObject({ status: 422, body: { code: 'reasoning_effort_not_supported' } });
    expect(runtime.runtimeCalls()).not.toContain('threadSettingsUpdate');
  });

  test('an allowlisted model absent from the list is 422 model_not_offered by default', async () => {
    const runtime = fakeRuntime(luna);
    const outcome = await setThreadModel(runtime.service, threadId,
      { model: 'gpt-6.2-sol', reasoningEffort: 'medium', expected: luna }, fast);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure).toEqual({ status: 422, body: expect.objectContaining({
      code: 'model_not_offered', offered: ['gpt-6.1-sol'] }) });
    expect(runtime.runtimeCalls()).not.toContain('threadSettingsUpdate');
  });

  test('allowUnlisted passes the unlisted model through as requested', async () => {
    const runtime = fakeRuntime(luna);
    const outcome = await setThreadModel(runtime.service, threadId,
      { model: 'gpt-6.2-sol', reasoningEffort: 'medium', expected: luna, allowUnlisted: true }, fast);
    expect(outcome.ok).toBe(true);
    expect(runtime.calls.filter(call => call.method === 'threadSettingsUpdate').map(call => call.params))
      .toEqual([{ threadId, model: 'gpt-6.2-sol', effort: 'medium' }]);
  });

  test('ephemeral, unloaded and archived threads are refused without an update', async () => {
    for (const [options, code] of [
      [{ ephemeral: true }, 'thread_ephemeral'],
      [{ status: { type: 'notLoaded' } }, 'thread_not_loaded'],
      [{ archived: true }, 'thread_archived'],
    ] as const) {
      const runtime = fakeRuntime(luna, options);
      const outcome = await setThreadModel(runtime.service, threadId,
        { model: 'gpt-6.1-sol', reasoningEffort: 'medium', expected: luna }, fast);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.failure).toMatchObject({ status: 409, body: { code } });
      expect(runtime.runtimeCalls()).not.toContain('threadSettingsUpdate');
    }
  });

  test('an unloaded thread is loaded only on request, through the scoped resume, with no turn', async () => {
    const notLoaded = { status: { type: 'notLoaded' } };
    const refused = fakeRuntime(luna, notLoaded);
    const plain = await setThreadModel(refused.service, threadId,
      { model: 'gpt-6.1-sol', reasoningEffort: 'medium', expected: luna }, fast);
    expect(plain.ok).toBe(false);
    if (!plain.ok) expect(plain.failure).toMatchObject({ status: 409, body: { code: 'thread_not_loaded' } });
    expect(refused.runtimeCalls()).not.toContain('resumeThread');

    const runtime = fakeRuntime(luna, notLoaded);
    const outcome = await setThreadModel(runtime.service, threadId,
      { model: 'gpt-6.1-sol', reasoningEffort: 'medium', expected: luna, loadIfUnloaded: true }, fast);
    expect(outcome).toEqual({ ok: true, changed: true, body: { threadId, previous: luna,
      current: { model: 'gpt-6.1-sol', reasoningEffort: 'medium' }, appliesFrom: 'next_turn', loaded: true } });
    const resumes = runtime.calls.filter(call => call.method === 'resumeThread');
    expect(resumes).toHaveLength(1);
    const [resumedId, , model, cwd, config] = resumes[0]!.args as [string, unknown, unknown, string,
      { shell_environment_policy?: { set?: Record<string, string> } }];
    expect([resumedId, model, cwd]).toEqual([threadId, null, '/work']);
    // PR563's scoped policy: always present, never a caller key.
    expect(config.shell_environment_policy).toBeDefined();
    expect(JSON.stringify(config.shell_environment_policy)).not.toMatch(/INTERPRETER_CALLER_TOKEN|INTERPRETER_CLI_PATH|INTERPRETER_CLI_SERVER_CONNECTION/);
    const methods = runtime.runtimeCalls();
    expect(methods.indexOf('resumeThread')).toBeLessThan(methods.indexOf('threadSettingsUpdate'));
    for (const forbidden of ['startTurn', 'steerTurn', 'interruptTurn']) expect(methods).not.toContain(forbidden);
  });

  test('an unloaded thread with an active Goal or queued runtime input is not loaded', async () => {
    for (const [options, code] of [
      [{ goalStatus: 'active' }, 'goal_active_unloaded'],
      [{ runtimeQueued: 1 }, 'thread_not_idle'],
    ] as const) {
      const runtime = fakeRuntime(luna, { status: { type: 'notLoaded' }, ...options });
      const outcome = await setThreadModel(runtime.service, threadId,
        { model: 'gpt-6.1-sol', reasoningEffort: 'medium', expected: luna, loadIfUnloaded: true }, fast);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.failure).toMatchObject({ status: 409, body: { code } });
      expect(runtime.runtimeCalls()).not.toContain('resumeThread');
      expect(runtime.runtimeCalls()).not.toContain('threadSettingsUpdate');
    }
    const paused = fakeRuntime(luna, { status: { type: 'notLoaded' }, goalStatus: 'paused' });
    const outcome = await setThreadModel(paused.service, threadId,
      { model: 'gpt-6.1-sol', reasoningEffort: 'medium', expected: luna, loadIfUnloaded: true }, fast);
    expect(outcome.ok).toBe(true);
  });

  test('a runtime refusal is returned with its own code and message', async () => {
    const runtime = fakeRuntime(luna);
    runtime.service.updateThreadModelSettings = async () => {
      throw Object.assign(new Error('invalid thread settings override: x'), { code: -32600 });
    };
    const outcome = await setThreadModel(runtime.service, threadId,
      { model: 'gpt-6.1-sol', reasoningEffort: 'medium', expected: luna }, fast);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure).toEqual({ status: 502, body: expect.objectContaining({
      code: 'runtime_error', runtimeError: { code: -32600, message: 'invalid thread settings override: x' } }) });
  });

  test('an update the thread never reports is not claimed as applied', async () => {
    const runtime = fakeRuntime(luna, { applies: false });
    const outcome = await setThreadModel(runtime.service, threadId,
      { model: 'gpt-6.1-sol', reasoningEffort: 'medium', expected: luna }, fast);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure).toMatchObject({ status: 502, body: { code: 'settings_not_applied' } });
  });
});

describe('thread model read', () => {
  test('returns stored values, target and floor-satisfying offered models', async () => {
    const runtime = fakeRuntime(luna);
    const outcome = await readThreadModel(runtime.service, threadId);
    expect(outcome).toEqual({ ok: true, changed: false, body: {
      threadId, ...luna, modelProvider: 'openai', status: 'active',
      target: 'gpt-6.3-astra', offered: ['gpt-6.1-sol'] } });
    expect(runtime.runtimeCalls()).toEqual(['threadRead', 'configRead', 'modelList']);
    expect(runtime.calls.find(call => call.method === 'threadRead')?.params).toEqual({ threadId, includeTurns: false });
  });
});
