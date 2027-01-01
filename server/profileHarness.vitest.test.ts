// @vitest-environment node
import { describe, expect, test, vi } from 'vitest';
import { profileHarnessOverride } from '../shared/interpreterHarness';
import { CodexAppServerClient, type JsonRpcTransport } from '../src/lib/codex/app-server-client';
import { forkAgentTaskThread, resumeAgentTaskThread } from './agentTaskService';
import type { AgentModelConfig } from '../shared/types/model';
import type { v2 } from './handlers/codex-generated-types/index';

vi.mock('./configStore', () => ({ getCodexApprovalPolicy: async () => 'on-request' }));

const tasks = vi.hoisted(() => ({
  ensureProvider: vi.fn(), resumeThread: vi.fn(), forkThread: vi.fn(),
}));
vi.mock('../src/lib/codex/service', () => ({ getCodexService: () => tasks }));
vi.mock('./agentTabManager', () => ({
  agentTabManager: { getBindingForThread: () => ({ workspacePath: '/synthetic', parentOwner: {} }) },
}));
vi.mock('./utils/codexRuntime', () => ({
  ensureOpenAIOAuthAccountReady: vi.fn(),
  resolveCodexProfileFromModelConfig: ({ harness }: AgentModelConfig) => ({ modelProvider: 'fixture', harness }),
}));
vi.mock('./utils/serverPort', () => ({ getServerPort: () => 1234 }));
vi.mock('./utils/persistedCallerBinding', () => ({}));
vi.mock('./utils/messageQueueStore', () => ({}));
vi.mock('./handlers/broadcast', () => ({}));
vi.mock('./tools/builtin-tools/agents/codexSubagentRunnerBridge', () => ({}));

test.each([undefined, '', 'minimal'])('task resume and requested fork forward %s', async harness => {
  const modelConfig: AgentModelConfig = { provider: 'api', modelId: 'fixture-a', harness };
  const options = { threadId: 'fixture', workspace: '/synthetic', modelConfig };
  await resumeAgentTaskThread(options);
  await forkAgentTaskThread({ ...options, lastTurnId: 'last' });
  for (const call of [tasks.resumeThread, tasks.forkThread]) {
    const config = call.mock.lastCall?.[0].config;
    if (harness === undefined) expect(config).not.toHaveProperty('harness');
    else expect(config).toHaveProperty('harness', harness);
  }
});

function fixture(version: string | null = '0.0.70', wireApi: v2.WireApiDto = 'chat',
  discovery?: (params: v2.InterpreterHarnessListParams) => unknown) {
  const requests: Array<{ method: string; params: v2.ThreadStartParams }> = [];
  const lookups: v2.InterpreterHarnessListParams[] = [];
  const choices: v2.InterpreterHarness[] = [
    { label: 'Native', description: 'Native tools', isRecommended: false },
    { id: 'minimal', label: 'Minimal', description: 'Shell', isRecommended: true },
    { id: 'fixture-mode', label: 'Custom', description: 'Custom', isRecommended: false },
  ];
  let deliver: (message: string) => void;
  let disconnect: () => void;
  const transport: JsonRpcTransport = {
    start: async () => {},
    stop() {},
    onMessage(handler) { deliver = handler; },
    onClose(handler) { disconnect = handler; },
    getSelectedRuntimeVersion: async () => version,
    send(message) {
      const { method, params, id } = JSON.parse(message);
      if (method === 'initialized') return;
      let result: unknown;
      if (method === 'initialize') result = {};
      else if (method === 'interpreter/provider/list') result = { data: [{ id: 'fixture', wireApi }] };
      else if (method === 'interpreter/harness/list') {
        lookups.push(params);
        if (params.model === 'denied') {
          deliver(JSON.stringify({ id, error: { code: -32600, message: 'Policy denied' } }));
          return;
        }
        result = { data: discovery ? discovery(params) : params.model === 'malformed' ? [{}]
          : params.model === 'other' ? choices.slice(0, 1)
          : [{ ...choices[0], id: null }, ...choices.slice(1)] };
      } else if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork') {
        requests.push({ method, params });
        const route = { model: params.model, modelProvider: params.modelProvider };
        result = { ...route, thread: { id: 'thread', ...route } };
      } else throw Error('Unexpected request');
      deliver(JSON.stringify({ id, result }));
    },
  };
  const client = new CodexAppServerClient(transport, null, async () => ({
    sandboxMode: 'read-only', readAccessMode: 'workspace-only', networkAccess: false,
    macosTempAccess: false, macosScreenshotAccess: false,
  }));
  return { client, requests, lookups, transport, disconnect: () => disconnect() };
}

describe('profile harness transmission', () => {
  test.each([undefined, null, '', 'minimal', 'fixture-mode'])('start, cold resume and requested fork with %s', async harness => {
    const config: Record<string, string | null> = harness === undefined ? {} : { harness };
    for (const operation of ['start', 'resume', 'fork']) {
      const { client, requests, lookups } = fixture();
      if (operation === 'start') await client.startThreadWithConfig('a', 'fixture', null, null, config);
      else if (operation === 'fork') await client.forkThread('thread', 'last', 'fixture', 'a', null, config);
      else await client.resumeThread('thread', 'fixture', 'a', null, config);
      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe('thread/' + operation);
      expect(requests[0].params.modelProvider).toBe('fixture');
      if (harness === undefined) {
        expect(requests[0].params.config).not.toHaveProperty('harness');
        expect(lookups).toEqual([]);
      } else {
        expect(requests[0].params.config?.harness).toBe(harness ?? '');
        expect(lookups).toEqual([{ providerId: 'fixture', model: 'a' }]);
      }
      client.shutdown();
    }
  });

  test('revalidates after a model change and never retries against a different provider', async () => {
    const { client, requests, lookups } = fixture();
    const config = { harness: 'minimal' };
    await client.startThreadWithConfig('a', 'fixture', null, null, config);
    for (const model of ['other', 'denied']) {
      await expect(client.resumeThread('thread', 'fixture', model, null, config)).rejects.toThrow();
    }
    expect(lookups.map(p => p.model)).toEqual(['a', 'other', 'denied']);
    expect(requests).toHaveLength(1);
  });

  test('rejects a malformed Native row and a conflicting session wire override', async () => {
    const { client, requests } = fixture();
    await expect(client.startThreadWithConfig('malformed', 'fixture', null, null, { harness: '' })).rejects.toThrow();
    await expect(client.startThreadWithConfig('a', 'fixture', null, null, {
      harness: 'minimal', model_providers: { fixture: { wire_api: 'messages' } },
    })).rejects.toThrow();
    expect(requests).toHaveLength(0);
  });

  test('refuses unavailable modes, incompatible native transports and unknown native spellings', async () => {
    for (const [version, wire, harness] of [
      ['0.0.70', 'chat', 'unlisted'], ['0.0.70', 'responses', 'minimal'], ['0.0.70', 'messages', ''],
      ['0.0.72', 'responses', null], [null, 'chat', ''],
    ] as const) {
      const { client, requests } = fixture(version, wire);
      await expect(client.startThreadWithConfig('a', 'fixture', null, null, { harness })).rejects.toThrow();
      expect(requests).toHaveLength(0);
    }
  });
});

const rebuilt = [
  { id: null, configName: 'codex', label: 'Codex', description: 'Native', isRecommended: false },
  { id: 'minimal', configName: 'minimal', label: 'Minimal', description: 'Shell', isRecommended: true },
  { id: 'terminus', configName: 'terminus', label: 'Terminus', description: 'Terminal', isRecommended: false },
];

describe('verified harness configuration', () => {
  test('caller config cannot silently override a deliberate profile choice', () => {
    expect(profileHarnessOverride(undefined, 'minimal')).toEqual({});
    expect(profileHarnessOverride('terminus', undefined)).toEqual({ harness: 'terminus' });
    expect(profileHarnessOverride('', null)).toEqual({ harness: '' });
    expect(() => profileHarnessOverride('codex', 'minimal')).toThrow();
    expect(() => profileHarnessOverride('minimal', null)).toThrow();
  });

  test.each([null, '', 'codex', 'minimal', 'terminus'])('rebuilt start, resume and explicit fork with %s', async harness => {
    const { client, requests, lookups } = fixture(null, 'responses', () => rebuilt);
    const config = { harness, keep: 'fixture' };
    await client.startThreadWithConfig('a', 'local', null, null, config);
    await client.resumeThread('thread', 'local', 'a', null, config);
    await client.forkThread('thread', 'last', 'local', 'a', null, config);
    expect(requests.map(row => row.method)).toEqual(['thread/start', 'thread/resume', 'thread/fork']);
    for (const { params } of requests) {
      expect(params.modelProvider).toBe('local');
      expect(params.config).toMatchObject({ harness: harness || 'codex', keep: 'fixture' });
    }
    expect(config.harness).toBe(harness);
    expect(lookups).toEqual(Array(3).fill({ providerId: 'local', model: 'a' }));
    client.shutdown();
  });

  test('legacy terminus-2 remains distinct and old named rows require legacy proof', async () => {
    const choices = [{ id: 'terminus-2', label: 'Terminus 2', description: 'Legacy', isRecommended: false }];
    for (const version of ['0.0.70', '0.0.71', null, '0.0.72']) {
      const { client, requests } = fixture(version, 'chat', () => choices);
      const run = (harness: string) => client.startThreadWithConfig('a', 'fixture', null, null, { harness });
      await expect(run('terminus')).rejects.toThrow();
      if (version === '0.0.70' || version === '0.0.71') {
        await run('terminus-2');
        expect(requests[0].params.config?.harness).toBe('terminus-2');
      } else {
        await expect(run('terminus-2')).rejects.toThrow();
        expect(requests).toHaveLength(0);
      }
      client.shutdown();
    }
  });

  test('malformed, mixed, ambiguous and reserved spellings cannot start any thread', async () => {
    const [native, minimal, terminal] = rebuilt;
    for (const rows of [
      null, {}, [], [null], [{ ...native, id: 'codex' }], [{ ...native, id: undefined }],
      [native, native], [minimal, minimal], [native, { ...terminal, configName: 'minimal' }],
      [native, { ...minimal, configName: 'Minimal' }], [native, { ...minimal, configName: 'minimal ' }],
      [native, { ...native, id: 'auto', configName: 'auto' }],
      [native, { ...terminal, configName: 'terminus-2' }],
      [native, { ...terminal, isRecommended: true }],
      [{ ...native, isRecommended: true }, minimal],
      [native, { ...minimal, configName: undefined }], [native, { ...minimal, isRecommended: 'yes' }],
      [native, { ...minimal, config_name: 'codex' }],
    ]) {
      const { client, requests } = fixture('new', 'chat', () => rows);
      await expect(client.startThreadWithConfig('a', 'fixture', null, null, { harness: '' })).rejects.toThrow();
      expect(requests).toHaveLength(0);
      client.shutdown();
    }
    for (const id of ['codex', 'terminus', 'auto', 'native', '__native_harness__', 'a/b', 'Minimal']) {
      const { client, requests } = fixture('0.0.70', 'chat', () => [{ ...native, id, configName: undefined }]);
      await expect(client.startThreadWithConfig('a', 'fixture', null, null, { harness: id })).rejects.toThrow();
      expect(requests).toHaveLength(0);
      client.shutdown();
    }
  });

  test('rechecks policy and model for cold resume and fork without reverting to the recommendation', async () => {
    let allowed = true;
    const { client, requests } = fixture('new', 'chat', ({ model }) =>
      allowed && model === 'a' ? rebuilt : rebuilt.slice(0, 2));
    const config = { harness: 'terminus' };
    await client.startThreadWithConfig('a', 'fixture', null, null, config);
    await expect(client.forkThread('thread', 'last', 'fixture', 'b', null, config)).rejects.toThrow();
    allowed = false;
    const beforeDispatch = vi.fn();
    await expect(client.resumeThread('thread', 'fixture', 'a', null, config, null, null, [], {
      generation: client.connectedRuntimeGeneration()!, beforeDispatch,
    })).rejects.toThrow();
    expect(beforeDispatch).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    client.shutdown();
  });

  test('runtime switch during discovery rejects a pending selection and invalidates picker ownership', async () => {
    const { client, requests, transport, disconnect } = fixture('new', 'chat', () => rebuilt);
    const first = await client.interpreterHarnessList({ providerId: 'fixture', model: 'a' });
    transport.getSelectedRuntimeVersion = async () => { disconnect(); return 'new'; };
    await expect(client.resumeThread('thread', 'fixture', 'a', null, { harness: 'minimal' })).rejects.toThrow();
    expect(requests).toHaveLength(0);
    transport.getSelectedRuntimeVersion = async () => 'new';
    const next = await client.interpreterHarnessList({ providerId: 'fixture', model: 'a' });
    expect(first.source.owner).not.toEqual(next.source.owner);
    client.shutdown();
  });
});

test('a disconnect at the cold resume dispatch boundary cannot send to a replacement runtime', async () => {
  const { client, requests, disconnect } = fixture('new', 'chat', () => rebuilt);
  await client.interpreterHarnessList({ providerId: 'fixture', model: 'a' });
  await expect(client.resumeThread('thread', 'fixture', 'a', null, { harness: 'codex' }, null, null, [], {
    generation: client.connectedRuntimeGeneration()!, beforeDispatch: disconnect,
  })).rejects.toThrow(/runtime changed/);
  expect(requests).toHaveLength(0);
  client.shutdown();
});

test('an old runtime cannot grant new spellings through an unexpected configName', async () => {
  const { client, requests } = fixture('0.0.70', 'chat', () => rebuilt);
  await expect(client.interpreterHarnessList({ providerId: 'fixture' })).rejects.toThrow();
  for (const harness of ['', 'codex', 'terminus']) {
    await expect(client.startThreadWithConfig('a', 'fixture', null, null, { harness })).rejects.toThrow();
  }
  expect(requests).toHaveLength(0);
  client.shutdown();
});

test('passes exact OpenAI and built-in Local routes to discovery and leaves inherited session config unset', async () => {
  const { client, requests, lookups } = fixture(null, 'chat', ({ providerId }) => rebuilt.map(row => ({
    ...row, isRecommended: row.configName === (providerId === 'openai' ? 'codex' : 'minimal'),
  })));
  for (const [providerId, model, expected] of [
    ['openai', 'gpt-fixture', 'Codex'], ['local', 'fixture-model', 'Minimal'],
  ]) {
    const { data, source } = await client.interpreterHarnessList({ providerId, model });
    expect(source.legacy).toBe(false);
    expect(data.find(row => row.isRecommended)?.label).toBe(expected);
    await client.startThreadWithConfig(model, providerId);
    expect(requests[requests.length - 1].params.config).not.toHaveProperty('harness');
  }
  expect(lookups).toEqual([
    { providerId: 'openai', model: 'gpt-fixture' },
    { providerId: 'local', model: 'fixture-model' },
  ]);
  client.shutdown();
});

test('legacy discovery cannot authorize an explicit built-in Local harness', async () => {
  const { client, requests } = fixture();
  await expect(client.startThreadWithConfig('a', 'local', null, null, { harness: 'minimal' })).rejects.toThrow();
  expect(requests).toEqual([]);
  client.shutdown();
});
