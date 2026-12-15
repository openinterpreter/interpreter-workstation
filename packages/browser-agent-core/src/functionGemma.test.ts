import { expect, test } from 'bun:test';
import { createAssistantMessageEventStream, getCurrentTools, type Model, type ToolCall } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { createFunctionGemmaStream, type FunctionGemmaGraph } from './functionGemma';
import { BrowserPiAppServerSession } from './piSession';
import { MemoryPiTranscriptStore } from './piTranscript';

const model = { id: 'fixture/functiongemma', name: 'Fixture', provider: 'browser',
  api: 'browser-local', baseUrl: '', input: ['text'], contextWindow: 8192, maxTokens: 384,
  reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as Model<any>;
const graph: FunctionGemmaGraph = { entry: ['classify'], nodes: [
  { tool: 'classify', next: ['double', 'triple'] },
  { tool: 'double', next: [] }, { tool: 'triple', next: [] },
] };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function fixture(second = 'double', args: ToolCall['arguments'] = { value: 4 }) {
  const offered: string[][] = [];
  const executed: string[] = [];
  const selector: StreamFn = (model, context) => {
    offered.push(getCurrentTools(context.messages).map(tool => tool.name));
    const stream = createAssistantMessageEventStream();
    const message = { role: 'assistant' as const,
      content: [{ type: 'toolCall' as const, id: 'raw-id', name: offered.length === 1 ? 'classify' : second,
        arguments: offered.length === 1 ? { value: 4 } : args }],
      api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      stopReason: 'toolUse' as const, usage };
    stream.push({ type: 'done', reason: 'toolUse', message });
    return stream;
  };
  const tools = ['classify', 'double', 'triple', 'unlisted'].map(name => ({
    name, label: name, description: name,
    parameters: { type: 'object', properties: { value: { type: 'integer' } },
      required: ['value'], additionalProperties: false },
    execute: async (_id: string, input: { value: number }) => {
      executed.push(name);
      return { content: [{ type: 'text' as const, text: name === 'classify' ? 'classified' :
        String(input.value * (name === 'double' ? 2 : 3)) }], details: null };
    },
  }));
  return { offered, executed, tools, selector };
}

const projectId = 'functiongemma-fixture', threadId = 'functiongemma-thread';
const start = { threadId, input: [{ type: 'text' as const, text: 'Compute',
  text_elements: [] }] };
function terminal(session: BrowserPiAppServerSession) {
  return new Promise<void>(resolve => {
    const unsubscribe = session.appServer.subscribe(event => {
      if (event.method === 'turn/completed') { unsubscribe(); resolve(); }
    });
  });
}

test('graph declaration rejects backward edges and bounds the number of alternatives', () => {
  const f = fixture();
  expect(() => createFunctionGemmaStream(f.selector, { ...graph, nodes: [
    { tool: 'classify', next: ['double'] }, { tool: 'double', next: ['classify'] },
  ] }, f.tools)).toThrow('Invalid FunctionGemma graph edge');
  expect(() => createFunctionGemmaStream(f.selector, {
    entry: f.tools.map(tool => tool.name), nodes: f.tools.map(tool => ({ tool: tool.name, next: [] })),
  }, f.tools)).toThrow('Invalid FunctionGemma graph edge');
});

test('real Pi app-server executes a legal branch and restores the exact turn without replay', async () => {
  const f = fixture();
  const storage = new MemoryPiTranscriptStore();
  const options = { projectId, threadId, model, tools: f.tools, systemPrompt: '',
    streamFn: createFunctionGemmaStream(f.selector, graph, f.tools) };
  const session = await BrowserPiAppServerSession.open(options, storage);
  let before;
  try {
    const done = terminal(session);
    const started = await session.appServer.request('turn/start', start);
    await done;
    before = (await session.appServer.request('thread/read', { threadId, includeTurns: true })).thread.turns[0];
    expect(before).toMatchObject({ id: started.turn.id, status: 'completed' });
    expect(before.items.filter(item => item.type === 'mcpToolCall').map(item => item.tool))
      .toEqual(['classify', 'double']);
    expect(before.items.at(-1)).toMatchObject({ type: 'agentMessage', text: '8' });
    expect(f.offered).toEqual([['classify'], ['double', 'triple']]);
    expect(f.executed).toEqual(['classify', 'double']);
  } finally { session.dispose(); }
  const reopened = await BrowserPiAppServerSession.open(options, storage);
  try {
    expect((await reopened.appServer.request('thread/read', { threadId, includeTurns: true }))
      .thread.turns[0]).toEqual(before);
    expect(f.offered).toHaveLength(2);
    expect(f.executed).toHaveLength(2);
  } finally { reopened.dispose(); }
});

test.each([['unlisted', { value: 4 }], ['classify', { value: 4 }], ['double', { value: 'bad' }]] as const)(
  'refuses an unauthorized or malformed selection (%s) before Pi can execute it', async (name, args) => {
  const f = fixture(name, args);
  const session = await BrowserPiAppServerSession.open({ projectId, threadId, model, tools: f.tools,
    systemPrompt: '', streamFn: createFunctionGemmaStream(f.selector, graph, f.tools) },
  new MemoryPiTranscriptStore());
  try {
    const done = terminal(session);
    await session.appServer.request('turn/start', start);
    await done;
    expect(session.historyThread().turns[0].status).toBe('failed');
    expect(f.executed).toEqual(['classify']);
  } finally { session.dispose(); }
});

test('interrupt aborts an in-flight selector and discards its late tool call', async () => {
  const f = fixture();
  let entered!: () => void;
  const pending = new Promise<void>(resolve => { entered = resolve; });
  const late = createAssistantMessageEventStream();
  let signal: AbortSignal | undefined;
  let passes = 0;
  const options = { projectId, threadId, model, tools: f.tools, systemPrompt: '',
    streamFn: createFunctionGemmaStream((selectedModel, context, options) => {
      if (++passes === 1) return f.selector(selectedModel, context, options);
      signal = options?.signal;
      entered();
      return late;
    }, graph, f.tools) };
  const storage = new MemoryPiTranscriptStore();
  const session = await BrowserPiAppServerSession.open(options, storage);
  let interruptedId: string;
  try {
    const done = terminal(session);
    const { turn } = await session.appServer.request('turn/start', start);
    interruptedId = turn.id;
    await pending;
    await expect(session.appServer.request('turn/interrupt', { threadId, turnId: 'pi-turn-stale' }))
      .rejects.toThrow('Wrong browser turn');
    await expect(session.appServer.request('turn/interrupt', { threadId, turnId: '' }))
      .rejects.toThrow('requires thread and turn IDs');
    await expect(session.appServer.request('turn/interrupt', { threadId: '', turnId: turn.id }))
      .rejects.toThrow('requires thread and turn IDs');
    expect(await session.appServer.handle({ jsonrpc: '2.0', id: 1, method: 'turn/interrupt',
      params: { threadId } })).toMatchObject({ error: { message: 'Browser turn interrupt requires thread and turn IDs' } });
    expect(signal?.aborted).toBe(false);
    await session.appServer.request('turn/interrupt', { threadId, turnId: turn.id });
    await done;
    late.push({ type: 'done', reason: 'toolUse', message: { role: 'assistant', model: model.id,
      api: model.api, provider: model.provider, timestamp: Date.now(), usage, stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: 'too-late', name: 'double', arguments: { value: 4 } }] } });
    expect(signal?.aborted).toBe(true);
    expect(f.executed).toEqual(['classify']);
    expect(session.historyThread().turns[0]).toMatchObject({ id: turn.id, status: 'interrupted' });
  } finally { session.dispose(); }
  const reopened = await BrowserPiAppServerSession.open(options, storage);
  try {
    expect(reopened.historyThread().turns[0]).toMatchObject({ id: interruptedId, status: 'interrupted' });
    expect(f.executed).toEqual(['classify']);
    expect(passes).toBe(2);
  } finally { reopened.dispose(); }
});
