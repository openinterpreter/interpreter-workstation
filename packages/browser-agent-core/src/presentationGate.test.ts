import { afterAll, expect, test } from 'bun:test';
import * as publicTranscript from '@openinterpreter/browser-agent-core/transcript';
import { IDBDatabase, indexedDB as fakeIndexedDB } from 'fake-indexeddb';
import { createAssistantMessageEventStream, type Model } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { AppServerNotification } from '../../../src/lib/codex/protocol';
import { BrowserPiAppServerSession } from './piSession';
import { createBrowserGgufStream } from './wllamaStream';
import { brandPersistentStoreForTests, IndexedDbPiTranscriptStore, MemoryPiTranscriptStore, type BrowserPiTranscript,
  type BrowserPiTranscriptStore } from './piTranscript';
import { BrowserPresentationError, presentationCandidate, validatePresentation,
  type PresentationCandidate } from './presentationGate';

const model = { id: 'local', name: 'Local', api: 'browser-local', provider: 'browser',
  baseUrl: '', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false, contextWindow: 4096, maxTokens: 512 } as Model<any>;
const streamFn: StreamFn = () => {
  const stream = createAssistantMessageEventStream();
  const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Verified answer' }],
    api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
    stopReason: 'stop' as const, usage: { input: 0, output: 0, cacheRead: 0,
      cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0,
        cacheWrite: 0, total: 0 } } };
  queueMicrotask(() => { stream.push({ type: 'start', partial: message });
    stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Verified answer', partial: message });
    stream.push({ type: 'done', reason: 'stop', message }); });
  return stream;
};
const previousIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const locks = new Set<string>();
Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: fakeIndexedDB });
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
  locks: { request: async <T>(name: string, _options: unknown,
    callback: (lock: object | null) => Promise<T>): Promise<T> => {
    if (locks.has(name)) return callback(null);
    locks.add(name);
    try { return await callback({ name }); }
    finally { locks.delete(name); }
  } },
} });
afterAll(() => {
  if (previousIndexedDB) Object.defineProperty(globalThis, 'indexedDB', previousIndexedDB);
  else Reflect.deleteProperty(globalThis, 'indexedDB');
  if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
  else Reflect.deleteProperty(globalThis, 'navigator');
});
class DurableTestStore extends IndexedDbPiTranscriptStore {
  readonly testName: string;
  constructor() {
    const name = `browser-presentation-test-${crypto.randomUUID()}`;
    super(name);
    this.testName = name;
    brandPersistentStoreForTests(this);
  }
}
test('a volatile subclass of the IndexedDB store cannot acquire presentation capability', async () => {
  const memory = new MemoryPiTranscriptStore();
  class VolatileSubclass extends IndexedDbPiTranscriptStore {
    constructor() { super(`browser-presentation-volatile-${crypto.randomUUID()}`); }
    override read(...args: Parameters<IndexedDbPiTranscriptStore['read']>) { return memory.read(...args); }
    override compareAndSwapTerminal(...args: Parameters<IndexedDbPiTranscriptStore['compareAndSwapTerminal']>) {
      return memory.compareAndSwapTerminal(...args);
    }
    override runExclusive<T>(projectId: string, threadId: string, action: () => Promise<T>) {
      return memory.runExclusive(projectId, threadId, action);
    }
  }
  let published = 0;
  const store = new VolatileSubclass();
  await expect(BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: true }), onEvent: () => { published++; } }, store))
    .rejects.toMatchObject({ code: 'capability' });
  expect(published).toBe(0);
});
test('public transcript subpath never exports test-only review helpers', () => {
  expect(Object.keys(publicTranscript)).not.toContain('brandPersistentStoreForTests');
  expect(Object.keys(publicTranscript)).not.toContain('isReviewedTestStore');
});
test('missing Web Locks rejects gated default open before opening IndexedDB', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalOpen = fakeIndexedDB.open;
  let opened = 0;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
  fakeIndexedDB.open = function (...args: Parameters<typeof originalOpen>) {
    opened++;
    return originalOpen.apply(this, args);
  } as typeof originalOpen;
  try {
    await expect(BrowserPiAppServerSession.open({ ...options,
      presentationValidator: () => ({ accept: true }) }))
      .rejects.toMatchObject({ code: 'capability' });
    expect(opened).toBe(0);
  } finally {
    fakeIndexedDB.open = originalOpen;
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
});
test('an exact IndexedDB instance ignores volatile own-method shadows', async () => {
  const memory = new MemoryPiTranscriptStore();
  const store = new IndexedDbPiTranscriptStore(`browser-presentation-shadow-${crypto.randomUUID()}`);
  store.read = (...args) => memory.read(...args);
  store.compareAndSwapTerminal = (...args) => memory.compareAndSwapTerminal(...args);
  store.runExclusive = (...args) => memory.runExclusive(...args);
  // An ordinary private TypeScript property is still writable at runtime.
  Object.defineProperty(store, 'db', { value: Promise.resolve(null), configurable: true });
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: true }) }, store);
  await session.send(request);
  expect(await IndexedDbPiTranscriptStore.prototype.read.call(store,
    options.projectId, options.threadId)).not.toBeNull();
  session.dispose();
});
const options = { projectId: 'gate_project', threadId: 'gate_thread',
  model, systemPrompt: '', tools: [], streamFn };
const request = { workspacePath: 'browser-project:gate_project', message: 'Explain' };

test.each([false, true])('restored tool changes bind the actual user index (prior failure: %s)', async failed => {
  const store = new DurableTestStore();
  const read = () => store.read(options.projectId, options.threadId);
  const executed: string[] = [];
  const started: string[] = [];
  const validated: PresentationCandidate[] = [];
  const tool = (name: string) => ({ name, label: name, description: name,
    parameters: { type: 'object', properties: {} }, execute: async () => {
      executed.push(name);
      return { content: [{ type: 'text' as const, text: '7' }], details: null };
    } });
  const contexts: { prompt: string; tools: string[]; users: number }[] = [];
  const open = (names: string[], systemPrompt = 'Use measurements.') => BrowserPiAppServerSession.open({ ...options,
    tools: names.map(tool), systemPrompt,
    presentationValidator: candidate => { validated.push(candidate); return { accept: true }; },
    onEvent: event => {
      if (event.event === 'turn') started.push(event.payload.turnId);
    },
    streamFn: createBrowserGgufStream({ async complete(messages, tools, _signal, emit) {
      contexts.push({ prompt: messages[0].content, tools: tools.map(t => t.function.name),
        users: messages.filter(m => m.role === 'user').length });
      if (messages.at(-1)?.role === 'user') {
        emit({ choices: [{ delta: { tool_calls: [{ index: 0,
          function: { name: tools.at(-1)!.function.name, arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
      } else {
        if (failed && executed.length === 2) throw new Error('synthetic failure after tool');
        emit({ choices: [{ delta: { content: 'Measured 7' }, finish_reason: 'stop' }] });
      }
    } }),
  }, store);
  const first = await open(['measure']);
  try {
    expect(await first.send(request)).toBe('pi-turn-1');
    if (failed) expect(await first.send({ ...request, message: 'Measure again' })).toBe('pi-turn-5');
  } finally { first.dispose(); }
  const before = (await read())!;
  expect(before.failedTurns).toEqual(failed ? { 'pi-turn-5': 'failed' } : {});
  const names = ['measure', 'inspect'];
  const second = await open(names, 'Inspect now.');
  const calls = failed ? ['measure', 'measure', 'inspect'] : ['measure', 'inspect'];
  const id = `pi-turn-${before.messages.length + 1}`;
  try {
    const actual = await second.send({ ...request, message: 'Inspect ' + 'x'.repeat(1500) });
    expect(executed).toEqual(calls);
    expect(contexts.at(-1)).toEqual({ prompt: 'Inspect now.', tools: names, users: 1 });
    expect(actual).toBe(id);
    expect(started).toEqual(failed ? ['pi-turn-1', 'pi-turn-5', id] : ['pi-turn-1', id]);
    expect(validated.at(-1)).toMatchObject({ turnId: id, tools: [{ name: 'inspect' }],
      priorTranscript: { messages: before.messages, revision: before.revision } });
  } finally { second.dispose(); }
  const after = (await read())!;
  expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
  expect(after.messages.slice(before.messages.length).map(message => message.role))
    .toEqual(['system', 'user', 'assistant', 'toolResult', 'assistant']);
  expect(after.failedTurns).toEqual(before.failedTurns);
  expect(after.presentationRuns?.[id]).toBe(validated.at(-1)!.runId);
  const accepted = validated.at(-1)!;
  const reopened = await open(names, 'New prompt only.');
  try {
    expect(validated.at(-1)).toEqual(accepted);
    expect(reopened.historyThread().turns.map(turn => [turn.id, turn.status, turn.items.length]))
      .toEqual([['pi-turn-1', 'completed', 3], ...(failed ? [['pi-turn-5', 'failed', 1]] : []), [id, 'completed', 3]]);
    expect(executed).toEqual(calls);
    expect(await reopened.send({ ...request, message: 'Again' })).toBe(`pi-turn-${after.messages.length}`);
    expect(executed).toEqual([...calls, 'inspect']);
    expect(contexts.at(-1)).toEqual({ prompt: 'New prompt only.', tools: names, users: 1 });
  } finally { reopened.dispose(); }
  const removed = await open(['measure']);
  try {
    const prior = (await read())!;
    expect(await removed.send(request)).toBe(`pi-turn-${prior.messages.length + 1}`);
    expect(contexts.at(-1)?.tools).toEqual(['measure']);
  } finally { removed.dispose(); }
  (await open(['measure'])).dispose();
});

test('ungated prefill keeps prior messages without presentation validation', async () => {
  const inputs: string[] = [];
  const session = await BrowserPiAppServerSession.open({ ...options,
    streamFn: (model, context, settings) => {
      inputs.push(JSON.stringify(context.messages));
      return streamFn(model, context, settings);
    },
  }, new MemoryPiTranscriptStore());
  try {
    await session.send(request);
    await session.send({ ...request, message: 'Continue' });
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toMatch(/Explain.*Verified answer.*Continue/);
  } finally { session.dispose(); }
});

test.each([0, 8000])('gated prefill filters failed and interrupted groups before budgeting (%i padding)', async (padding: number) => {
  const store = new DurableTestStore();
  const read = () => store.read(options.projectId, options.threadId);
  const contexts: string[] = [];
  let runs = 0;
  let session: BrowserPiAppServerSession;
  const open = (names: string[]) => BrowserPiAppServerSession.open({
    ...options, model: { ...model, contextWindow: 16384 }, systemPrompt: 'Check the result.',
    tools: names.map(name => ({ name, label: name, description: name,
      parameters: { type: 'object', properties: {} }, execute: async () => {
        // Together, these two discarded groups would evict the first accepted answer.
        const text = 'sample-' + (++runs) + (runs === 2 || runs === 3 ? 'x'.repeat(padding) : '');
        return { content: [{ type: 'text' as const, text }], details: null };
      } })),
    presentationValidator: candidate => candidate.answer === 'Wrong unit'
      ? { accept: false, reason: 'unit-claim' } : { accept: true },
    presentationCorrection: { enabled: true },
    streamFn: createBrowserGgufStream({ async complete(messages, tools, _signal, emit) {
      contexts.push(JSON.stringify(messages));
      if (messages[messages.length - 1]?.role === 'user') {
        emit({ choices: [{ delta: { tool_calls: [{ index: 0,
          function: { name: tools[tools.length - 1]!.function.name, arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
        return;
      }
      if (runs === 2) throw new Error('failed after tool');
      if (runs === 3) { session.stop({ threadId: options.threadId }); return; }
      const content = runs === 4 && tools.length ? 'Wrong unit' : 'Accepted result ' + runs;
      emit({ choices: [{ delta: { content }, finish_reason: 'stop' }] });
    } }),
  }, store);
  session = await open(['measure']);
  const send = (message: string) => session.send({ ...request, message });
  try {
    expect(await send('First accepted')).toBe('pi-turn-1');
    expect(await send('Failure marker')).toBe('pi-turn-5');
  } finally { session.dispose(); }
  session = await open(['measure', 'inspect']);
  try {
    expect(await send('Interrupt marker')).toBe('pi-turn-9');
  } finally { session.dispose(); }
  const before = (await read())!;
  expect(before.failedTurns).toEqual({ 'pi-turn-5': 'failed' });
  expect(before.interruptedTurnIds).toEqual(['pi-turn-9']);
  expect(before.messages).toHaveLength(12);
  session = await open(['measure', 'inspect']);
  const start = contexts.length;
  try {
    expect(await send('Inspect now')).toBe('pi-turn-12');
    expect(contexts.slice(start)).toHaveLength(3);
    for (const input of contexts.slice(start)) {
      expect(input).toContain('First accepted');
      expect(input).toContain('sample-1');
      expect(input).toContain('Inspect now');
      expect(input).not.toMatch(/Failure marker|Interrupt marker|sample-[23]|Wrong unit/);
    }
    expect(contexts[contexts.length - 1]).toContain('sample-4');
  } finally { session.dispose(); }
  const after = (await read())!;
  expect(after.messages.slice(0, 12)).toEqual(before.messages);
  expect(after.interruptedTurnIds).toEqual(before.interruptedTurnIds);
  expect(after.failedTurns).toEqual(before.failedTurns);
  session = await open(['measure', 'inspect']);
  try {
    expect(session.historyThread().turns.map(t => t.id)).toEqual(['pi-turn-1', 'pi-turn-5', 'pi-turn-9', 'pi-turn-12']);
    expect(await send('After reopen')).toBe('pi-turn-16');
    expect(contexts[contexts.length - 1]).toContain('Accepted result 4');
    expect(contexts[contexts.length - 1]).not.toMatch(/Failure marker|Interrupt marker|sample-[23]/);
    expect(runs).toBe(5);
  } finally { session.dispose(); }
});

test.each(['initial', 'empty'])('restored pre-tool rollback with %s prefix supports one declaration', async kind => {
  let journal: BrowserPiTranscript | undefined;
  class CaptureStore extends DurableTestStore {
    override async compareAndSwapTerminal(value: BrowserPiTranscript, revision: number, signal?: AbortSignal) {
      await super.compareAndSwapTerminal(value, revision, signal);
      if (value.interruptedTurnIds?.length) journal = structuredClone(value);
    }
  }
  const store = new CaptureStore();
  const candidates: PresentationCandidate[] = [];
  const settings = { ...options, systemPrompt: kind === 'initial' ? 'Original prompt' : '',
    presentationValidator: (candidate: PresentationCandidate) => {
      candidates.push(candidate); return { accept: true as const };
    } };
  const first = await BrowserPiAppServerSession.open(settings, store);
  try { await first.send({ ...request, message: 'x'.repeat(4000) }); } finally { first.dispose(); }
  const before = (await store.read(options.projectId, options.threadId))!;
  expect(before.messages.map(m => m.role)).toEqual(kind === 'initial' ? ['system'] : []);
  const updated = { ...settings, tools: [{ name: 'inspect', description: 'Inspect', label: 'Inspect',
    parameters: { type: 'object', properties: {} }, execute: async () => { throw new Error('not called'); } }] };
  const next = await BrowserPiAppServerSession.open(updated, store);
  const id = kind === 'initial' ? 'pi-turn-2' : 'pi-turn-1';
  try { expect(await next.send(request)).toBe(id); } finally { next.dispose(); }
  expect(journal?.interruptedTurnIds).toEqual([id]);
  class JournalStore extends DurableTestStore {
    override async read() { return structuredClone(journal!); }
  }
  const recovered = await BrowserPiAppServerSession.open(updated, new JournalStore());
  try { expect(recovered.historyThread().turns[0].id).toBe(id); } finally { recovered.dispose(); }
  const reopened = await BrowserPiAppServerSession.open(updated, store);
  try {
    expect(reopened.historyThread().turns[0]).toMatchObject({ id, status: 'completed' });
    expect(candidates).toHaveLength(2);
    expect(candidates[1]).toEqual(candidates[0]);
    expect(candidates[1].priorTranscript.messages).toEqual(before.messages);
  } finally { reopened.dispose(); }
});

test.each(['instruction', 'empty', 'unknown-removal', 'stacked'] as const)(
  'a restored instruction or invalid delta is not a tool declaration: %s', async kind => {
  class ChangedStore extends DurableTestStore {
    override async read(projectId: string, threadId: string) {
      const stored = await super.read(projectId, threadId);
      if (stored) {
        if (kind === 'stacked') stored.messages.push({ role: 'system', content: '', timestamp: 1,
          toolsAdded: [{ name: 'test', description: 'test', parameters: { type: 'object', properties: {} } }] });
        stored.messages.push({ role: 'system', content: kind === 'instruction' ? 'Unrelated instruction' : '',
          timestamp: 2, ...(kind === 'unknown-removal' || kind === 'stacked' ? { toolsRemoved: [{ name: 'test' }] } : {}) },
        { role: 'user', content: 'Unverified', timestamp: Date.now() });
      }
      return stored;
    }
  }
  const store = new ChangedStore();
  const settings = { ...options, presentationValidator: () => ({ accept: true as const }) };
  const first = await BrowserPiAppServerSession.open(settings, store);
  try { await first.send(request); } finally { first.dispose(); }
  await expect(BrowserPiAppServerSession.open(settings, store)).rejects.toMatchObject({ code: 'incomplete' });
});

test.each(['success', 'cancel', 'ambiguous-cas', 'mismatched-journal',
  'context-overflow'] as const)(
  'opt-in correction %s keeps rejected output hidden and tools single-execution', async scenario => {
  class AmbiguousStore extends DurableTestStore {
    override async compareAndSwapTerminal(value: BrowserPiTranscript, revision: number,
      signal?: AbortSignal): Promise<void> {
      if (Object.keys(value.presentationRuns ?? {}).length) return new Promise(() => {});
      return super.compareAndSwapTerminal(value, revision, signal);
    }
  }
  class MismatchedJournalStore extends DurableTestStore {
    private reads = 0;
    override async read(projectId: string, threadId: string) {
      const value = await super.read(projectId, threadId);
      return ++this.reads === 3 && value ? { ...value, revision: value.revision + 1 } : value;
    }
  }
  const store = scenario === 'ambiguous-cas' ? new AmbiguousStore() :
    scenario === 'mismatched-journal' ? new MismatchedJournalStore() :
    new IndexedDbPiTranscriptStore(`browser-correction-${crypto.randomUUID()}`);
  const notices: AppServerNotification[] = [];
  const contexts: Array<{ roles: string[]; toolCount: number; toolChoice: unknown }> = [];
  const correctionInputs: string[] = [];
  const modelInputs: string[] = [];
  let privateAuditInValidator = false;
  let modelCalls = 0;
  let executions = 0;
  let validations = 0;
  let session!: BrowserPiAppServerSession;
  const emit = (text: string, tool = false) => {
    const output = createAssistantMessageEventStream();
    const message = { role: 'assistant' as const,
      content: tool ? [{ type: 'toolCall' as const, id: 'one', name: 'measure', arguments: {} }] :
        [{ type: 'text' as const, text }], api: model.api, provider: model.provider,
      model: model.id, timestamp: Date.now(), stopReason: tool ? 'toolUse' as const : 'stop' as const,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    queueMicrotask(() => { output.push({ type: 'start', partial: message });
      output.push({ type: 'done', reason: message.stopReason, message }); });
    return output;
  };
  const settings = { ...options, projectId: 'correction_project', threadId: 'correction_thread',
    timeoutMs: scenario === 'ambiguous-cas' ? 3_000 : 10_000,
    model: { ...model, contextWindow: scenario === 'context-overflow' ? 2120 : 4096 },
    tools: [{ name: 'measure', label: 'Measure', description: 'measure',
      parameters: { type: 'object', properties: {} },
      execute: async () => { executions++; return {
        content: [{ type: 'text' as const, text: 'Verified measurement' }], details: null }; } }],
    presentationValidator: (candidate: PresentationCandidate) => {
      validations++;
      privateAuditInValidator ||= Object.prototype.hasOwnProperty.call(
        candidate.priorTranscript, 'presentationCorrections');
      return candidate.answer === 'Corrected result' ? { accept: true as const } :
        { accept: false as const, reason: 'unit-claim' };
    },
    presentationCorrection: { enabled: true as const },
    streamFn: ((_model: unknown, context: { messages: Array<{ role: string }> },
      config?: { toolChoice?: unknown }) => {
      modelCalls++;
      modelInputs.push(JSON.stringify(context.messages));
      if (modelCalls === 3) correctionInputs.push(JSON.stringify(context.messages));
      contexts.push({ roles: context.messages.map(message => message.role),
        toolCount: context.messages[0]?.role === 'system' ?
          (context.messages[0] as { toolsAdded?: unknown[] }).toolsAdded?.length ?? 0 : 0,
        toolChoice: config?.toolChoice });
      if (modelCalls === 3 && scenario === 'cancel') {
        const pending = createAssistantMessageEventStream();
        queueMicrotask(() => session.stop({ threadId: settings.threadId }));
        return pending;
      }
      return modelCalls === 1 ? emit('', true) : modelCalls === 2 ?
        emit('Unverified number 25 mmol') : emit('Corrected result');
    }) as StreamFn,
  };
  session = await BrowserPiAppServerSession.open(settings, store);
  session.subscribeNotifications(n => notices.push(n));
  try {
    await session.send({ workspacePath: 'browser-project:correction_project', message: 'Measure once' });
    expect(modelCalls).toBe(scenario === 'mismatched-journal' ||
      scenario === 'context-overflow' ? 2 : 3);
    expect(executions).toBe(1);
    if (scenario === 'context-overflow') {
      expect(validations).toBe(1);
      expect(JSON.stringify(notices)).toContain('browserContextOverflow');
    }
    if (scenario !== 'mismatched-journal' && scenario !== 'context-overflow') {
      expect(contexts[2]?.roles[contexts[2].roles.length - 1]).toBe('toolResult');
      expect(contexts[2]?.toolCount).toBe(0);
      expect(contexts[2]?.toolChoice).toBe('none');
    }
    expect(JSON.stringify(notices)).not.toContain('Unverified number');
    expect(correctionInputs.join('')).not.toContain('Unverified number');
    if (scenario !== 'success') expect(JSON.stringify(notices)).not.toContain('Corrected result');
    if (scenario === 'ambiguous-cas') {
      expect(JSON.stringify(notices)).toContain('browserPresentation:storage-unavailable');
      expect(() => session.historyThread()).toThrow();
    } else {
      expect(JSON.stringify(session.historyThread())).not.toContain('Unverified number');
      if (scenario === 'cancel') expect(session.historyThread().turns[0].status)
        .not.toBe('completed');
    }
    expect(JSON.stringify((await IndexedDbPiTranscriptStore.prototype.read.call(store,
      settings.projectId, settings.threadId))?.messages))
      .not.toContain('Unverified number');
    if (scenario === 'success') {
      const durable = await store.read(settings.projectId, settings.threadId) as
        (BrowserPiTranscript & { presentationCorrections?: Record<string, {
          category: string; rejected: { content: unknown[] }; corrected: { content: unknown[] }
        }> }) | null;
      const audit = durable?.presentationCorrections?.['pi-turn-1'];
      expect(audit?.category).toBe('unit-claim');
      expect(JSON.stringify(audit?.rejected.content)).toContain('Unverified number');
      expect(JSON.stringify(audit?.corrected.content)).toContain('Corrected result');
      expect(audit?.correctedFinalId).toMatch(/^[a-zA-Z0-9_-]+$/);
      expect(audit?.correctedAtUtc).toMatch(/^\d{4}-\d\d-\d\dT/);
      expect(() => publicTranscript.validatePiTranscript({ ...durable,
        presentationCorrections: { ...durable?.presentationCorrections,
          'pi-turn-1': { ...audit, corrected: { ...audit?.corrected,
            content: [{ type: 'text', text: 'Tampered final' }] } } } },
      settings.projectId, settings.threadId)).toThrow('Invalid browser Pi correction journal');
      const restored = await BrowserPiAppServerSession.open(settings, store);
      try {
        expect(Object.keys(restored)).not.toContain('presentationCorrections');
        expect(restored.historyThread().turns[0].status).toBe('completed');
        expect(JSON.stringify(restored.historyThread())).not.toContain('Unverified number');
        await restored.send({ workspacePath: 'browser-project:correction_project',
          message: 'Ask a later question' });
        expect(modelInputs[3]).not.toContain('Unverified number');
        expect(privateAuditInValidator).toBe(false);
      }
      finally { restored.dispose(); }
    }
  } finally { session.dispose(); }
}, 15_000);

test.each(['tool', 'rejected', 'overflow', 'no-result', 'unrecognized-category',
  'default-off', 'transient-tool', 'thinking-overflow', 'thinking-end-overflow',
  'deadline'] as const)(
  'correction fails closed for %s without leaking rejected content', async scenario => {
  const store = new IndexedDbPiTranscriptStore(`browser-correction-negative-${crypto.randomUUID()}`);
  const projectId = `correction_${scenario.replace('-', '_')}`;
  const notices: AppServerNotification[] = [];
  let calls = 0;
  let executed = 0;
  const complete = (content: Array<{ type: 'text'; text: string } | {
    type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown> }>,
    stopReason: 'stop' | 'toolUse') => {
    const output = createAssistantMessageEventStream();
    const message = { role: 'assistant' as const, content, api: model.api,
      provider: model.provider, model: model.id, timestamp: Date.now(), stopReason,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    queueMicrotask(() => { output.push({ type: 'start', partial: message });
      output.push({ type: 'done', reason: stopReason, message }); });
    return output;
  };
  const settings = { ...options, projectId, threadId: 'correction_thread',
    timeoutMs: scenario === 'deadline' ? 3_000 : 10_000,
    model: { ...model, contextWindow: 8192 },
    tools: [{ name: 'measure', label: 'Measure', description: 'measure',
      parameters: { type: 'object', properties: {} },
      execute: async () => { executed++; return { content: [{ type: 'text' as const,
        text: 'Verified result' }], details: null }; } }],
    ...(scenario === 'default-off' ? {} : { presentationCorrection: { enabled: true as const } }),
    presentationValidator: (candidate: PresentationCandidate) =>
      candidate.answer === 'Corrected result' ? { accept: true as const } :
        { accept: false as const,
          reason: scenario === 'unrecognized-category' ? 'Private rejected answer text' :
            scenario === 'rejected' && candidate.answer === 'Still unverified' ?
              'numeric-claim' : 'unit-claim' },
    streamFn: (() => {
      calls++;
      if (scenario === 'no-result' && calls === 1) return complete([
        { type: 'text', text: 'Unverified number 25' }], 'stop');
      if (calls === 1) return complete([{ type: 'toolCall', id: 'call_one',
        name: 'measure', arguments: {} }], 'toolUse');
      if (calls === 2) return complete([{ type: 'text',
        text: 'Unverified number 25' }], 'stop');
      if (scenario === 'deadline') return createAssistantMessageEventStream();
      if (scenario === 'transient-tool') {
        const output = createAssistantMessageEventStream();
        const partial = { role: 'assistant' as const,
          content: [{ type: 'toolCall' as const, id: 'call_two', name: 'measure', arguments: {} }],
          api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
          stopReason: 'pending' as const, usage: { input: 0, output: 0, cacheRead: 0,
            cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        queueMicrotask(() => { output.push({ type: 'start', partial });
          output.push({ type: 'toolcall_start', contentIndex: 0, partial });
          output.push({ type: 'done', reason: 'stop', message: {
            ...partial, content: [{ type: 'text', text: 'Corrected result' }], stopReason: 'stop' } }); });
        return output;
      }
      if (scenario === 'thinking-overflow') {
        const output = createAssistantMessageEventStream();
        const partial = { role: 'assistant' as const,
          content: [{ type: 'thinking' as const, thinking: 'x'.repeat(33_000) }],
          api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
          stopReason: 'pending' as const, usage: { input: 0, output: 0, cacheRead: 0,
            cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        queueMicrotask(() => { output.push({ type: 'start', partial });
          output.push({ type: 'thinking_delta', contentIndex: 0, delta: 'x'.repeat(33_000), partial });
          output.push({ type: 'done', reason: 'stop', message: {
            ...partial, content: [{ type: 'text', text: 'Corrected result' }], stopReason: 'stop' } }); });
        return output;
      }
      if (scenario === 'thinking-end-overflow') {
        const output = createAssistantMessageEventStream();
        const partial = { role: 'assistant' as const, content: [],
          api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
          stopReason: 'pending' as const, usage: { input: 0, output: 0, cacheRead: 0,
            cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        queueMicrotask(() => { output.push({ type: 'start', partial });
          output.push({ type: 'thinking_end', contentIndex: 0, content: 'x'.repeat(33_000), partial });
          output.push({ type: 'done', reason: 'stop', message: {
            ...partial, content: [{ type: 'text', text: 'Corrected result' }], stopReason: 'stop' } }); });
        return output;
      }
      if (scenario === 'rejected' && calls === 4)
        return complete([{ type: 'text', text: 'Corrected result' }], 'stop');
      return scenario === 'tool' ? complete([{ type: 'toolCall', id: 'call_two',
        name: 'measure', arguments: {} }], 'toolUse') :
        complete([{ type: 'text', text: scenario === 'overflow' ? 'x'.repeat(33_000) :
          'Still unverified' }], 'stop');
    }) as StreamFn,
  };
  const session = await BrowserPiAppServerSession.open(settings, store);
  session.subscribeNotifications(n => notices.push(n));
  try {
    await session.send({ workspacePath: `browser-project:${projectId}`, message: 'Measure' });
    expect(executed).toBe(scenario === 'no-result' ? 0 : 1);
    expect(calls).toBe(scenario === 'no-result' ? 1 :
      scenario === 'unrecognized-category' || scenario === 'default-off' ? 2 : 3);
    expect(JSON.stringify(notices)).not.toContain('Unverified number');
    if (scenario === 'deadline')
      expect(notices.find(notice => notice.method === 'turn/completed')?.params.turn.status)
        .toBe('interrupted');
    expect(JSON.stringify(session.historyThread())).not.toContain('Unverified number');
    expect(session.historyThread().turns[0].status).not.toBe('completed');
    const stored = await store.read(projectId, settings.threadId);
    expect(JSON.stringify(stored?.messages)).not.toContain('Unverified number');
    if (scenario === 'rejected' || scenario === 'default-off') {
      expect(stored?.failedTurns?.['pi-turn-1']).toBe('rejected');
      expect(session.historyThread().turns[0]).toMatchObject({ status: 'failed',
        error: { additionalDetails: 'browserPresentation:rejected' } });
      const immediateReload = await BrowserPiAppServerSession.open(settings, store);
      try {
        expect(immediateReload.historyThread().turns[0]).toMatchObject({ status: 'failed',
          error: { additionalDetails: 'browserPresentation:rejected' } });
        expect(JSON.stringify(immediateReload.historyThread())).not.toContain('Unverified number');
        expect(JSON.stringify(immediateReload.historyThread())).not.toContain('Verified result');
      } finally { immediateReload.dispose(); }
    }
    if (scenario === 'rejected') {
      const audit = stored?.presentationCorrections?.['pi-turn-1'];
      expect(audit?.category).toBe('unit-claim');
      expect(JSON.stringify(audit?.rejected.content)).toContain('Unverified number');
      expect(JSON.stringify(audit?.corrected?.content)).toContain('Still unverified');
      expect(audit?.secondFailure).toMatchObject({ category: 'numeric-claim',
        reason: 'numeric-claim' });
      expect(audit?.secondFailure?.atUtc).toMatch(/^\d{4}-\d\d-\d\dT/);
      expect(JSON.stringify(notices)).toContain('browserPresentation:rejected');
      await session.send({ workspacePath: `browser-project:${projectId}`,
        message: 'A separate follow-up' });
      expect(session.historyThread().turns.at(-1)?.status).toBe('completed');
      expect((await store.read(projectId, settings.threadId))?.presentationCorrections
        ?.['pi-turn-1']?.secondFailure?.reason).toBe('numeric-claim');
    }
    const restored = await BrowserPiAppServerSession.open(settings, store);
    try {
      expect(JSON.stringify(restored.historyThread())).not.toContain('Unverified number');
      if (scenario === 'rejected') {
        expect(restored.historyThread().turns[0]).toMatchObject({ status: 'failed',
          error: { additionalDetails: 'browserPresentation:rejected' } });
        expect((await store.read(projectId, settings.threadId))?.presentationCorrections
          ?.['pi-turn-1']?.secondFailure?.reason).toBe('numeric-claim');
      }
    }
    finally { restored.dispose(); }
  } finally { session.dispose(); }
}, 15_000);

test('repeated gated turns bound only model input while validator and reloaded history keep every turn', async () => {
  const store = new IndexedDbPiTranscriptStore(`browser-context-gate-${crypto.randomUUID()}`);
  const modelInputs: string[][] = [];
  const priorCounts: number[] = [];
  const boundedModel = { ...model, contextWindow: 8192, maxTokens: 384 } as Model<any>;
  const session = await BrowserPiAppServerSession.open({ ...options, model: boundedModel,
    projectId: 'context_gate', threadId: 'context_thread',
    presentationValidator: candidate => {
      priorCounts.push(candidate.priorTranscript.messages.filter(message => message.role === 'user').length);
      return { accept: true };
    },
    streamFn: (_model, context) => {
      modelInputs.push(context.messages.filter(message => message.role === 'user')
        .map(message => String(message.content)));
      return streamFn(_model, context);
    },
  }, store);
  try {
    await session.send({ workspacePath: 'browser-project:context_gate', message: 'first'.repeat(1000) });
    await session.send({ workspacePath: 'browser-project:context_gate', message: 'second'.repeat(850) });
    expect(modelInputs.map(input => input.length)).toEqual([1, 1]);
    expect(priorCounts).toEqual([0, 1]);
    expect(session.historyThread().turns.map(turn => turn.status)).toEqual(['completed', 'completed']);
    const restored = await BrowserPiAppServerSession.open({ ...options, model: boundedModel,
      projectId: 'context_gate', threadId: 'context_thread',
      presentationValidator: () => ({ accept: true }) }, store);
    try { expect(restored.historyThread().turns.map(turn => turn.status))
      .toEqual(['completed', 'completed']); }
    finally { restored.dispose(); }
  } finally { session.dispose(); }
});

test('newest group overflow retains durable tool journal but publishes no unvalidated items', async () => {
  const store = new IndexedDbPiTranscriptStore(`browser-context-overflow-${crypto.randomUUID()}`);
  const notifications: AppServerNotification[] = [];
  let validated = 0;
  let calls = 0;
  const constrained = { ...options, projectId: 'gate_context_overflow',
    threadId: 'thread_context_overflow', model,
    tools: [{ name: 'measure', label: 'Measure', description: 'Measure',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text' as const, text: 'r'.repeat(1250) }],
        details: null }) }],
    presentationValidator: () => { validated++; return { accept: true as const }; },
    streamFn: (() => {
      const output = createAssistantMessageEventStream();
      const message = { role: 'assistant' as const,
        content: [{ type: 'toolCall' as const, id: `call_${++calls}`,
          name: 'measure', arguments: {} }], api: model.api, provider: model.provider,
        model: model.id, timestamp: Date.now(), stopReason: 'toolUse' as const,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      queueMicrotask(() => { output.push({ type: 'start', partial: message });
        output.push({ type: 'done', reason: 'toolUse', message }); });
      return output;
    }) as StreamFn,
  };
  const session = await BrowserPiAppServerSession.open(constrained, store);
  session.subscribeNotifications(notification => notifications.push(notification));
  try {
    await session.send({ workspacePath: 'browser-project:gate_context_overflow', message: 'Measure' });
    expect(calls).toBeGreaterThan(0);
    expect(validated).toBe(0);
    expect(notifications.filter(event => (event.method === 'item/started' ||
      event.method === 'item/completed') && event.params.item.type !== 'userMessage')).toHaveLength(0);
    expect(session.historyThread().turns[0].error?.additionalDetails).toBe('browserContextOverflow');
    const restored = await BrowserPiAppServerSession.open(constrained, store);
    try {
      expect(restored.historyThread().turns[0].error?.additionalDetails).toBe('browserContextOverflow');
      expect(restored.historyThread().turns[0].items.every(item => item.type === 'userMessage'))
        .toBe(true);
    } finally { restored.dispose(); }
    expect((await store.read(constrained.projectId, constrained.threadId))?.messages
      .some(message => message.role === 'toolResult')).toBe(true);
  } finally { session.dispose(); }
});

test('candidate includes ordered assistant text before and after tool use', () => {
  const timestamp = Date.now();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const transcript: BrowserPiTranscript = { version: 1, projectId: options.projectId,
    threadId: options.threadId, revision: 2, presentationRuns: { 'pi-turn-0': 'run-1' },
    presentationPriorRevisions: { 'pi-turn-0': 0 }, messages: [
      { role: 'user', content: 'Measure', timestamp },
      { role: 'assistant', content: [{ type: 'text', text: 'Earlier claim: 17. ' },
        { type: 'toolCall', id: 'c1', name: 'measure', arguments: { value: 17 } }],
      api: model.api, provider: model.provider, model: model.id, stopReason: 'toolUse', timestamp, usage },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'measure',
        content: [{ type: 'text', text: '17' }], isError: false, timestamp },
      { role: 'assistant', content: [{ type: 'text', text: 'Final claim: 17.' }],
        api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp, usage },
    ] };
  const candidate = presentationCandidate(transcript, 0, transcript.messages.length, 'run-1', 0);
  expect(candidate.answer).toBe('Final claim: 17.');
  expect(candidate.answerParts).toEqual(['Earlier claim: 17. ', 'Final claim: 17.']);
  expect(candidate.tools).toHaveLength(1);
});

test('validation retains exact text boundaries rather than manufacturing a number', () => {
  const timestamp = Date.now();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const messages: BrowserPiTranscript['messages'] = [
    { role: 'user', content: 'Measure', timestamp },
    { role: 'assistant', content: [{ type: 'text', text: 'Measured 1' },
      { type: 'text', text: '7' }], api: model.api, provider: model.provider,
      model: model.id, stopReason: 'stop', timestamp, usage },
  ];
  const candidate = presentationCandidate({ version: 1, projectId: options.projectId,
    threadId: options.threadId, revision: 1, messages }, 0, messages.length, 'run-1');
  expect(candidate.answerParts).toEqual(['Measured 1', '7']);
  expect(candidate.answer).toBe('');
});

test('candidate omits empty assistant text parts that the history projection cannot present', () => {
  const timestamp = Date.now();
  const messages: BrowserPiTranscript['messages'] = [
    { role: 'user', content: 'Measure', timestamp },
    { role: 'assistant', content: [{ type: 'text', text: '' },
      { type: 'text', text: 'Answer' }], api: model.api, provider: model.provider,
      model: model.id, stopReason: 'stop', timestamp,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
  ];
  const candidate = presentationCandidate({ version: 1, projectId: options.projectId,
    threadId: options.threadId, revision: 1, messages }, 0, messages.length, 'run-1');
  expect(candidate.answerParts).toEqual(['Answer']);
});

test('reload validation sees earlier assistant text before exposing any turn item', async () => {
  const timestamp = Date.now();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const store = new DurableTestStore();
  await store.compareAndSwap({ version: 1, projectId: options.projectId, threadId: options.threadId,
    revision: 1, presentationRuns: { 'pi-turn-0': 'run-1' },
    presentationPriorRevisions: { 'pi-turn-0': 0 }, messages: [
      { role: 'user', content: 'Measure', timestamp },
      { role: 'assistant', content: [{ type: 'text', text: 'Unverified claim: 99. ' },
        { type: 'toolCall', id: 'c1', name: 'measure', arguments: { value: 17 } }],
        api: model.api, provider: model.provider, model: model.id, stopReason: 'toolUse', timestamp, usage },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'measure',
        content: [{ type: 'text', text: '17' }], isError: false, timestamp },
      { role: 'assistant', content: [{ type: 'text', text: 'Final claim: 17.' }],
        api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp, usage },
    ] }, 0);
  const seen: string[] = [];
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: candidate => {
      seen.push(candidate.answerParts.join(' | '));
      return candidate.answerParts.some(part => part.includes('Unverified claim: 99.'))
        ? { accept: false, reason: 'Earlier false claim' } : { accept: true };
    } }, store);
  expect(seen).toEqual(['Unverified claim: 99.  | Final claim: 17.']);
  expect(session.historyThread().turns[0].items.every(item => item.type === 'userMessage')).toBe(true);
  session.dispose();
});

test('default gated storage reports a typed capability failure when IndexedDB is absent', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: undefined });
  try {
    await expect(BrowserPiAppServerSession.open({ ...options,
      presentationValidator: () => ({ accept: true }) }))
      .rejects.toMatchObject({ name: 'BrowserPresentationError', code: 'capability' });
    // The default-off path retains its existing storage failure behavior.
    await expect(BrowserPiAppServerSession.open(options))
      .rejects.toThrow('Browser Pi persistent storage unavailable');
  } finally {
    if (previous) Object.defineProperty(globalThis, 'indexedDB', previous);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
  }
});

test('volatile memory store cannot provide gated replies on first run or reload', async () => {
  expect(() => new BrowserPiAppServerSession({ ...options,
    presentationValidator: () => ({ accept: true }) })).toThrow(BrowserPresentationError);
  const store = new MemoryPiTranscriptStore();
  const open = () => BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: true }) }, store);
  await expect(open()).rejects.toMatchObject({ code: 'capability' });
  class SpoofedMemoryStore extends MemoryPiTranscriptStore {
    readonly durability = 'persistent' as const;
    readonly crossTabLockCapability = true;
    async compareAndSwapTerminal(value: BrowserPiTranscript, revision: number): Promise<void> {
      await this.compareAndSwap(value, revision);
    }
  }
  await expect(BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: true }) }, new SpoofedMemoryStore()))
    .rejects.toMatchObject({ code: 'capability' });
  await store.compareAndSwap({ version: 1, projectId: options.projectId,
    threadId: options.threadId, revision: 1, messages: [] }, 0);
  await expect(open()).rejects.toMatchObject({ code: 'capability' });
  const noLock = new DurableTestStore();
  Object.defineProperty(noLock, 'crossTabLockCapability', { value: false });
  await expect(BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: true }) }, noLock))
    .rejects.toMatchObject({ code: 'capability' });
});

test('provisional content cannot be read through agent, listeners or stream on rejection', async () => {
  const store = new DurableTestStore();
  let resolve!: (value: { accept: false; reason: string }) => void;
  const gate = new Promise<{ accept: false; reason: string }>(done => { resolve = done; });
  const notifications: string[] = [];
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => gate,
    onEvent: event => notifications.push(JSON.stringify(event)) }, store);
  session.subscribeNotifications(notification => notifications.push(JSON.stringify(notification)));
  const pending = session.send(request);
  for (let i = 0; i < 100 && !(await store.read(options.projectId, options.threadId))?.messages
    .some(message => message.role === 'assistant'); i++) await new Promise(r => setTimeout(r, 1));
  expect(() => session.agent).toThrow(BrowserPresentationError);
  expect(() => session.historyThread()).toThrow();
  expect(notifications.join('')).not.toContain('Verified answer');
  resolve({ accept: false, reason: 'Not grounded' });
  await pending;
  expect(notifications.join('')).not.toContain('Verified answer');
  session.dispose();
  const restored = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: true }) }, store);
  expect(restored.historyThread().turns.every(turn =>
    turn.items.every(item => item.type === 'userMessage'))).toBe(true);
  restored.dispose();
});

test('model-pass exhaustion remains a content-free typed failure live and after gated reload', async () => {
  const store = new DurableTestStore();
  const projectId = `project_pass_${crypto.randomUUID()}`;
  const threadId = `thread_pass_${crypto.randomUUID()}`;
  let modelCalls = 0;
  let toolCalls = 0;
  let validations = 0;
  const notifications: AppServerNotification[] = [];
  const stream: StreamFn = () => {
    const pass = ++modelCalls;
    const output = createAssistantMessageEventStream();
    const tool = pass <= 8;
    const message = { role: 'assistant' as const,
      content: tool ? [{ type: 'toolCall' as const, id: `call_${pass}`,
        name: 'measure', arguments: {} }] : [{ type: 'text' as const, text: 'Unverified final' }],
      api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      stopReason: tool ? 'toolUse' as const : 'stop' as const,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    queueMicrotask(() => { output.push({ type: 'start', partial: message });
      output.push({ type: 'done', reason: message.stopReason, message }); });
    return output;
  };
  const sessionOptions = { projectId, threadId, model: { ...model, contextWindow: 8192 },
    systemPrompt: '', streamFn: stream,
    presentationValidator: () => { validations++; return { accept: true as const }; },
    tools: [{ name: 'measure', label: 'Measure', description: 'Measure',
      parameters: { type: 'object', properties: {} },
      execute: async () => { toolCalls++; return {
        content: [{ type: 'text' as const, text: 'Private result' }], details: null }; } }],
  };
  const session = await BrowserPiAppServerSession.open(sessionOptions, store);
  session.subscribeNotifications(notification => notifications.push(notification));
  try {
    await session.send({ workspacePath: `browser-project:${projectId}`, message: 'Measure once' });
    expect(toolCalls).toBe(8);
    // The context hook never calls the model after the eighth-pass guard.
    expect(modelCalls).toBe(8);
    expect(validations).toBe(0);
    expect(notifications.filter(item => (item.method === 'item/started' ||
      item.method === 'item/completed') && item.params.item.type !== 'userMessage')).toHaveLength(0);
    const completed = notifications.findLast(item => item.method === 'turn/completed');
    expect(completed?.params.turn.error?.additionalDetails).toBe('browserModelPassLimit');
    const history = session.historyThread().turns[0];
    expect(history.items.every(item => item.type === 'userMessage')).toBe(true);
    expect(history.error?.additionalDetails).toBe('browserModelPassLimit');
    const restored = await BrowserPiAppServerSession.open(sessionOptions, store);
    try {
      const afterReload = restored.historyThread().turns[0];
      expect(afterReload.items.every(item => item.type === 'userMessage')).toBe(true);
      expect(afterReload.error?.additionalDetails).toBe('browserModelPassLimit');
    } finally { restored.dispose(); }
  } finally { session.dispose(); }
});

test('accepted answer is visible only after terminal write and digest-matched readback; reload revalidates', async () => {
  const store = new DurableTestStore();
  let validated: PresentationCandidate | undefined;
  const notifications: string[] = [];
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: candidate => { validated = candidate; return { accept: true }; },
    onEvent: event => notifications.push(JSON.stringify(event)) }, store);
  await session.send(request);
  expect(validated?.answer).toBe('Verified answer');
  expect(Object.isFrozen(validated?.priorTranscript)).toBe(true);
  expect(notifications.join('')).toContain('Verified answer');
  expect(session.historyThread().turns[0].items.some(item => item.type === 'agentMessage')).toBe(true);
  session.dispose();
  const rejected = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: false, reason: 'Changed policy' }) }, store);
  expect(rejected.historyThread().turns[0].items.every(item => item.type === 'userMessage')).toBe(true);
  await expect(rejected.send(request)).rejects.toMatchObject({ code: 'incomplete' });
  rejected.dispose();
  let restoredCandidate: PresentationCandidate | undefined;
  const reopened = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: candidate => { restoredCandidate = candidate; return { accept: true }; } }, store);
  expect(reopened.historyThread().turns[0].items.some(item => item.type === 'agentMessage')).toBe(true);
  expect(restoredCandidate?.priorTranscript).toEqual(validated?.priorTranscript);
  expect(restoredCandidate?.runId).toBe(validated?.runId);
  reopened.dispose();
});

test('busy cross-tab lock fails typed before model inference', async () => {
  const store = new DurableTestStore();
  let calls = 0;
  store.runExclusive = async () => { throw new Error('Browser Pi thread is active in another tab'); };
  const session = await BrowserPiAppServerSession.open({ ...options,
    streamFn: (...args) => { calls++; return streamFn(...args); },
    presentationValidator: () => ({ accept: true }) }, store);
  await expect(session.send(request)).rejects.toMatchObject({ code: 'busy' });
  expect(calls).toBe(0);
  session.dispose();
});

test('a stalled durable re-read under the lease fails typed before model inference', async () => {
  class StalledReadStore extends DurableTestStore {
    reads = 0;
    override async read(projectId: string, threadId: string) {
      if (++this.reads > 1) return new Promise<BrowserPiTranscript | null>(() => {});
      return super.read(projectId, threadId);
    }
  }
  const store = new StalledReadStore();
  let calls = 0;
  const session = await BrowserPiAppServerSession.open({ ...options, timeoutMs: 100,
    streamFn: (...args) => { calls++; return streamFn(...args); },
    presentationValidator: () => ({ accept: true }) }, store);
  await expect(Promise.race([session.send(request), new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('durable re-read did not settle')), 450))]))
    .rejects.toMatchObject({ code: 'storage-unavailable' });
  expect(calls).toBe(0);
  session.dispose();
});

test('normal Stop before any tool result leaves the gated session usable', async () => {
  const store = new DurableTestStore();
  let calls = 0;
  let started!: () => void;
  const modelStarted = new Promise<void>(resolve => { started = resolve; });
  const session = await BrowserPiAppServerSession.open({ ...options,
    streamFn: (...args) => {
      if (++calls === 1) { started(); return createAssistantMessageEventStream(); }
      return streamFn(...args);
    }, presentationValidator: () => ({ accept: true }) }, store);
  const first = session.send(request);
  await modelStarted;
  session.stop({ threadId: options.threadId });
  await first;
  await session.send(request);
  expect(calls).toBe(2);
  expect(session.historyThread().turns.at(-1)?.status).toBe('completed');
  session.dispose();
});

test('Stop during the initial journal transaction leaves the gated session usable', async () => {
  class StoppedInitialJournal extends DurableTestStore {
    first = true;
    entered!: () => void;
    writing = new Promise<void>(resolve => { this.entered = resolve; });
    override async compareAndSwapTerminal(value: BrowserPiTranscript, revision: number,
      signal?: AbortSignal) {
      if (this.first) {
        this.first = false;
        this.entered();
        return new Promise<void>((_, reject) => {
          if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true });
        });
      }
      return super.compareAndSwapTerminal(value, revision, signal);
    }
  }
  const store = new StoppedInitialJournal();
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: true }) }, store);
  const first = session.send(request);
  await store.writing;
  session.stop({ threadId: options.threadId });
  await first;
  await session.send(request);
  expect(session.historyThread().turns.at(-1)?.status).toBe('completed');
  session.dispose();
});

test('Stop during a tool-result journal transaction retains committed context and permits another send', async () => {
  class StoppedToolJournal extends DurableTestStore {
    entered!: () => void;
    writing = new Promise<void>(resolve => { this.entered = resolve; });
    override async compareAndSwapTerminal(value: BrowserPiTranscript, revision: number,
      signal?: AbortSignal) {
      if (value.messages.some(message => message.role === 'toolResult')) {
        this.entered();
        return new Promise<void>((_, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true });
        });
      }
      return super.compareAndSwapTerminal(value, revision, signal);
    }
  }
  const store = new StoppedToolJournal();
  let calls = 0;
  const toolStream: StreamFn = () => {
    const stream = createAssistantMessageEventStream();
    const first = ++calls === 1;
    const message = { role: 'assistant' as const,
      content: first ? [{ type: 'toolCall' as const, id: 'call_0', name: 'measure', arguments: {} }]
        : [{ type: 'text' as const, text: 'Verified answer' }], api: model.api,
      provider: model.provider, model: model.id, timestamp: Date.now(),
      stopReason: first ? 'toolUse' as const : 'stop' as const,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    queueMicrotask(() => { stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: message.stopReason, message }); });
    return stream;
  };
  const session = await BrowserPiAppServerSession.open({ ...options, streamFn: toolStream,
    tools: [{ name: 'measure', label: 'Measure', description: 'Measure',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text' as const, text: '7' }], details: null }) }],
    presentationValidator: () => ({ accept: true }) }, store);
  const first = session.send(request);
  await store.writing;
  session.stop({ threadId: options.threadId });
  await first;
  await session.send(request);
  expect(session.historyThread().turns.at(-1)?.status).toBe('completed');
  session.dispose();
});

test('validator rejection with a terminal rollback leaves a usable gated session', async () => {
  const store = new DurableTestStore();
  let decisions = 0;
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ++decisions === 1
      ? { accept: false, reason: 'not grounded' } : { accept: true } }, store);
  await session.send(request);
  const first = session.historyThread();
  expect(first.turns).toHaveLength(1);
  expect(first.turns[0]).toMatchObject({ status: 'failed',
    error: { additionalDetails: 'browserPresentation:rejected' } });
  expect(first.turns[0].items.every(item => item.type === 'userMessage')).toBe(true);
  await session.send(request);
  expect(session.historyThread().turns.at(-1)?.status).toBe('completed');
  session.dispose();
  const reloaded = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: true }) }, store);
  expect(reloaded.historyThread().turns[0]).toMatchObject({ status: 'failed',
    error: { additionalDetails: 'browserPresentation:rejected' } });
  await reloaded.send(request);
  expect(reloaded.historyThread().turns.at(-1)?.status).toBe('completed');
  reloaded.dispose();
});

test('a second send on the same gated session fails typed busy without starting a turn', async () => {
  const store = new DurableTestStore();
  let release!: (value: { accept: true }) => void;
  let entered!: () => void;
  const validating = new Promise<void>(resolve => { entered = resolve; });
  const decision = new Promise<{ accept: true }>(resolve => { release = resolve; });
  let modelCalls = 0;
  const session = await BrowserPiAppServerSession.open({ ...options,
    streamFn: (...args) => { modelCalls++; return streamFn(...args); },
    presentationValidator: () => { entered(); return decision; } }, store);
  const first = session.send(request);
  await validating;
  await expect(session.send(request)).rejects.toMatchObject({ code: 'busy' });
  expect(modelCalls).toBe(1);
  release({ accept: true });
  await first;
  session.dispose();
});

test('a same-revision cross-tab byte change requires reload and revalidation before another turn', async () => {
  const store = new DurableTestStore();
  let modelCalls = 0;
  const validator = (candidate: PresentationCandidate) => candidate.answer === 'Verified answer'
    ? { accept: true as const } : { accept: false as const, reason: 'Changed answer' };
  const session = await BrowserPiAppServerSession.open({ ...options,
    streamFn: (...args) => { modelCalls++; return streamFn(...args); },
    presentationValidator: validator }, store);
  await session.send(request);
  const recorded = await store.read(options.projectId, options.threadId);
  expect(recorded).not.toBeNull();
  const changed = structuredClone(recorded!);
  const final = changed.messages.findLast(message => message.role === 'assistant');
  if (final?.role !== 'assistant' || final.content[0]?.type !== 'text')
    throw new Error('Expected a completed assistant turn');
  final.content[0].text = 'Unverified answer';
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const opening = fakeIndexedDB.open(store.testName);
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('threads', 'readwrite');
    transaction.objectStore('threads').put(changed, `${options.projectId}:${options.threadId}`);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  await expect(session.send(request)).rejects.toMatchObject({ code: 'incomplete' });
  expect(modelCalls).toBe(1);
  session.dispose();
  const reopened = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: validator }, store);
  expect(reopened.historyThread().turns[0].items.every(item => item.type === 'userMessage')).toBe(true);
  reopened.dispose();
});

test('failed final readback does not publish buffered assistant items or cache success', async () => {
  class MismatchedReadStore extends DurableTestStore {
    override async read(projectId: string, threadId: string) {
      const value = await super.read(projectId, threadId);
      return value?.presentationRuns ? { ...value, revision: value.revision + 1 } : value;
    }
  }
  const store = new MismatchedReadStore();
  const events: string[] = [];
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: true }),
    onEvent: event => events.push(JSON.stringify(event)) }, store);
  await session.send(request);
  expect(events.join('')).not.toContain('Verified answer');
  expect(events.join('')).toContain('browserPresentation:storage-unavailable');
  expect(() => session.historyThread()).toThrow(BrowserPresentationError);
  try { session.historyThread(); } catch (error) {
    expect(error).toMatchObject({ code: 'storage-unavailable' });
  }
  await expect(session.send(request)).rejects.toMatchObject({ code: 'storage-unavailable' });
  session.dispose();
});

test('late final commit after deadline stays hidden live and is revalidated on reload', async () => {
  class LateCommitStore extends DurableTestStore {
    override async compareAndSwapTerminal(value: BrowserPiTranscript, revision: number,
      signal?: AbortSignal) {
      if (value.presentationRuns && Object.keys(value.presentationRuns).length)
        await new Promise(resolve => setTimeout(resolve, 150));
      // Deliberately ignores the signal, simulating an acknowledged late commit.
      await this.compareAndSwap(value, revision);
      void signal;
    }
  }
  const store = new LateCommitStore();
  const events: string[] = [];
  const session = await BrowserPiAppServerSession.open({ ...options, timeoutMs: 100,
    presentationValidator: () => ({ accept: true }),
    onEvent: event => events.push(JSON.stringify(event)) }, store);
  await session.send(request);
  expect(events.join('')).not.toContain('Verified answer');
  expect(events.join('')).toContain('browserPresentation:storage-unavailable');
  session.dispose();
  const reopened = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: true }) }, store);
  expect(reopened.historyThread().turns[0].items.some(item =>
    item.type === 'agentMessage' && item.text === 'Verified answer')).toBe(true);
  reopened.dispose();
});

test('the exclusive lock covers model tools, validator, durable write and publication', async () => {
  class ObservedStore extends DurableTestStore {
    held = false;
    finalWriteHeld = false;
    override async runExclusive<T>(project: string, thread: string, action: () => Promise<T>) {
      return super.runExclusive(project, thread, async () => {
        this.held = true;
        try { return await action(); } finally { this.held = false; }
      });
    }
    override async compareAndSwapTerminal(value: BrowserPiTranscript, revision: number,
      signal?: AbortSignal) {
      if (Object.keys(value.presentationRuns ?? {}).length) this.finalWriteHeld = this.held;
      return super.compareAndSwapTerminal(value, revision, signal);
    }
  }
  const store = new ObservedStore();
  const seen: string[] = [];
  const published: Array<Extract<AppServerNotification, { method: 'item/completed' }>['params']['item']> = [];
  let release!: () => void;
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const toolStream: StreamFn = (_model, context) => {
    const stream = createAssistantMessageEventStream();
    const second = context.messages.at(-1)?.role === 'toolResult';
    const message = { role: 'assistant' as const, content: second ?
      [{ type: 'text' as const, text: 'Measured value 7' }] :
      [{ type: 'toolCall' as const, id: 'call_0', name: 'measure', arguments: { value: 7 } }],
      api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      stopReason: second ? 'stop' as const : 'toolUse' as const,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    queueMicrotask(() => { stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: message.stopReason, message }); });
    return stream;
  };
  const gated = { ...options, streamFn: toolStream,
    tools: [{ name: 'measure', label: 'Measure', description: 'Measure',
      parameters: { type: 'object', properties: { value: { type: 'number' } } },
      execute: async () => ({ content: [{ type: 'text' as const, text: '7' }], details: null }) }],
    presentationValidator: async (candidate: PresentationCandidate) => {
      expect(store.held).toBe(true);
      expect(candidate.tools).toMatchObject([{ id: 'call_0', name: 'measure',
        arguments: { value: 7 }, success: true }]);
      enter(); await hold; return { accept: true as const };
    },
  };
  const session = await BrowserPiAppServerSession.open({ ...gated,
    onEvent: event => { if (JSON.stringify(event).includes('Measured value')) {
      expect(store.held).toBe(true); seen.push('answer');
    } } }, store);
  session.subscribeNotifications(notification => {
    if (notification.method === 'item/completed' && notification.params.item.type !== 'userMessage')
      published.push(notification.params.item);
  });
  const second = await BrowserPiAppServerSession.open(gated, store);
  const pending = session.send(request);
  await entered;
  expect(seen).toEqual([]);
  await expect(second.send(request)).rejects.toMatchObject({ code: 'busy' });
  release(); await pending;
  expect(store.finalWriteHeld).toBe(true);
  expect(seen).toEqual(['answer']);
  const reopened = await BrowserPiAppServerSession.open({ ...gated,
    presentationValidator: () => ({ accept: true }) }, store);
  expect(published).toEqual(reopened.historyThread().turns[0].items
    .filter(item => item.type !== 'userMessage'));
  reopened.dispose();
  session.dispose(); second.dispose();
});

test('strict IndexedDB transaction reaches its terminal event before answer publication and lock release', async () => {
  const store = new DurableTestStore();
  const original = IDBDatabase.prototype.transaction;
  let strict = false;
  let terminal = false;
  let released = false;
  const observations: Array<{ strict: boolean; terminal: boolean; released: boolean }> = [];
  IDBDatabase.prototype.transaction = (function (this: IDBDatabase, names: string | string[], mode?: IDBTransactionMode,
    options?: IDBTransactionOptions) {
    const transaction = original.call(this, names, mode, options);
    if (mode === 'readwrite' && options?.durability === 'strict') {
      strict = true;
      transaction.addEventListener('complete', () => { terminal = true; });
    }
    return transaction;
  }) as typeof IDBDatabase.prototype.transaction;
  const exclusive = store.runExclusive.bind(store);
  store.runExclusive = async (project, thread, action) => exclusive(project, thread, async () => {
    try { return await action(); }
    finally { released = true; }
  });
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: true }),
    onEvent: event => {
      if (event.event === 'final') {
        observations.push({ strict, terminal, released });
      }
    } }, store);
  try { await session.send(request); }
  finally { IDBDatabase.prototype.transaction = original; }
  expect(observations).toEqual([{ strict: true, terminal: true, released: false }]);
  expect(terminal).toBe(true);
  expect(released).toBe(true);
  session.dispose();
});

test('terminal CAS compares revision and puts inside one atomic IndexedDB transaction', async () => {
  const name = `browser-presentation-atomic-${crypto.randomUUID()}`;
  const first = new IndexedDbPiTranscriptStore(name);
  const second = new IndexedDbPiTranscriptStore(name);
  const messages: BrowserPiTranscript['messages'] = [
    { role: 'user', content: 'One', timestamp: Date.now() }];
  const base = { version: 1 as const, projectId: options.projectId,
    threadId: options.threadId, revision: 1 };
  const outcomes = await Promise.allSettled([
    first.compareAndSwapTerminal({ ...base, messages }, 0),
    second.compareAndSwapTerminal({ ...base, messages: [
      { role: 'user', content: 'Two', timestamp: Date.now() }] }, 0),
  ]);
  expect(outcomes.map(outcome => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect((await first.read(options.projectId, options.threadId))?.revision).toBe(1);
});

test('a throwing presentation observer cannot turn an already durable answer into a failure', async () => {
  const store = new DurableTestStore();
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: true }) }, store);
  session.subscribeNotifications(() => { throw new Error('observer failed'); });
  const received: string[] = [];
  session.subscribeNotifications(notification => received.push(notification.method));
  await session.send(request);
  expect(received).toContain('turn/completed');
  expect(session.historyThread().turns[0].status).toBe('completed');
  session.dispose();
});

test('an incomplete completed-tool journal is hidden on reload, not approved by a stored marker', async () => {
  const store = new DurableTestStore();
  const timestamp = Date.now();
  await store.compareAndSwap({ version: 1, projectId: options.projectId,
    threadId: options.threadId, revision: 1, interruptedTurnIds: ['pi-turn-0'],
    presentationRuns: { 'pi-turn-0': 'untrusted-stored-success' },
    presentationPriorRevisions: { 'pi-turn-0': 0 }, messages: [
      // A persisted marker has no authority without a complete paired turn.
      { role: 'user', content: 'Measure', timestamp },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'measure',
        arguments: { value: 12 } }], api: model.api, provider: model.provider, model: model.id,
        stopReason: 'toolUse', timestamp, usage: { input: 0, output: 0, cacheRead: 0,
          cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0,
            cacheRead: 0, cacheWrite: 0, total: 0 } } },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'measure',
        content: [{ type: 'text', text: 'SECRET RESULT' }], isError: false, timestamp },
    ] }, 0);
  let calls = 0;
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => { calls++; return { accept: true }; } }, store);
  const turn = session.historyThread().turns[0];
  expect(calls).toBe(0);
  expect(turn.items).toHaveLength(1);
  expect(turn.status).toBe('failed');
  expect(JSON.stringify(turn)).not.toContain('SECRET RESULT');
  session.dispose();
});

test('the ordinary event stream does not bypass a rejecting validator', async () => {
  const store = new DurableTestStore();
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: false, reason: 'Rejected' }) }, store);
  const response = session.stream(request);
  const body = await response.text();
  expect(body).not.toContain('Verified answer');
  expect(body).toContain('browserPresentation:rejected');
  session.dispose();
});

test('caller options mutation cannot disable the gate after the session opens', async () => {
  const store = new DurableTestStore();
  const supplied = { ...options,
    presentationValidator: () => ({ accept: false as const, reason: 'Rejected' }) };
  const events: string[] = [];
  const session = await BrowserPiAppServerSession.open({ ...supplied,
    onEvent: event => events.push(JSON.stringify(event)) }, store);
  supplied.presentationValidator = undefined as unknown as typeof supplied.presentationValidator;
  await session.send(request);
  expect(events.join('')).not.toContain('Verified answer');
  expect(events.join('')).toContain('browserPresentation:rejected');
  expect(() => session.agent).toThrow(BrowserPresentationError);
  session.dispose();
});

test('caller mutation during asynchronous open cannot turn a gated session into an ungated one', async () => {
  let release!: () => void;
  let entered!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const pendingRead = new Promise<void>(resolve => { release = resolve; });
  class SlowReadStore extends DurableTestStore {
    override async read(projectId: string, threadId: string) {
      entered(); await pendingRead;
      return super.read(projectId, threadId);
    }
  }
  const store = new SlowReadStore();
  const supplied = { ...options,
    presentationValidator: () => ({ accept: false as const, reason: 'Rejected' }) };
  const opening = BrowserPiAppServerSession.open(supplied, store);
  await reading;
  supplied.presentationValidator = undefined as unknown as typeof supplied.presentationValidator;
  release();
  const session = await opening;
  expect(() => session.agent).toThrow(BrowserPresentationError);
  session.dispose();
});

test('gated model exposes only read-only metadata even if the model is not cloneable', async () => {
  const store = new DurableTestStore();
  const custom = { ...model, internalSecret: 'hidden-provider-detail',
    localFactory: () => 'non-cloneable' };
  const session = await BrowserPiAppServerSession.open({ ...options, model: custom,
    presentationValidator: () => ({ accept: true }) }, store);
  expect(session.model.id).toBe(model.id);
  expect(JSON.stringify(session.model)).not.toContain('hidden-provider-detail');
  expect(Object.isFrozen(session.model)).toBe(true);
  expect(Object.isFrozen(session.model.input)).toBe(true);
  session.dispose();
});

test('assistant and tool start/completion items stay withheld before a rejection', async () => {
  const store = new DurableTestStore();
  let release!: (value: { accept: false; reason: string }) => void;
  let entered!: () => void;
  const validating = new Promise<void>(resolve => { entered = resolve; });
  const decision = new Promise<{ accept: false; reason: string }>(resolve => { release = resolve; });
  const notifications: string[] = [];
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => { entered(); return decision; } }, store);
  session.subscribeNotifications(notification => notifications.push(JSON.stringify(notification)));
  const pending = session.send(request);
  await validating;
  const notify = (session as unknown as { notification: (event: AppServerNotification) => void }).notification
    .bind(session);
  const item: Extract<AppServerNotification, { method: 'item/completed' }>['params']['item'] = {
    type: 'agentMessage', id: 'secret', text: 'Hidden provisional item', phase: 'final_answer',
    memoryCitation: null, delivery: null, questions: null };
  notify({ method: 'item/started', params: { threadId: options.threadId,
    turnId: 'pi-turn-0', startedAtMs: Date.now(), item } });
  notify({ method: 'item/completed', params: { threadId: options.threadId,
    turnId: 'pi-turn-0', completedAtMs: Date.now(), item } });
  expect(notifications.join('')).not.toContain('Hidden provisional item');
  expect(notifications.join('')).not.toContain('"id":"secret"');
  release({ accept: false, reason: 'Rejected' });
  await pending;
  expect(notifications.join('')).not.toContain('Hidden provisional item');
  session.dispose();
});

test('actual Pi tool start and completion remain withheld across validator rejection', async () => {
  const store = new DurableTestStore();
  let release!: () => void;
  let entered!: () => void;
  const validating = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const items: string[] = [];
  const toolStream: StreamFn = (_model, context) => {
    const stream = createAssistantMessageEventStream();
    const second = context.messages.at(-1)?.role === 'toolResult';
    const message = { role: 'assistant' as const,
      content: second ? [{ type: 'text' as const, text: 'Claim 7' }] :
        [{ type: 'toolCall' as const, id: 'call_0', name: 'measure', arguments: { value: 7 } }],
      api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      stopReason: second ? 'stop' as const : 'toolUse' as const,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    queueMicrotask(() => { stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: message.stopReason, message }); });
    return stream;
  };
  const session = await BrowserPiAppServerSession.open({ ...options, streamFn: toolStream,
    tools: [{ name: 'measure', label: 'Measure', description: 'Measure',
      parameters: { type: 'object', properties: { value: { type: 'number' } } },
      execute: async () => ({ content: [{ type: 'text' as const, text: '7' }], details: null }) }],
    presentationValidator: async () => {
      entered(); await held; return { accept: false, reason: 'Rejected' };
    } }, store);
  session.subscribeNotifications(notification => {
    if ((notification.method === 'item/started' || notification.method === 'item/completed') &&
        notification.params.item.type !== 'userMessage') items.push(notification.method);
  });
  const pending = session.send(request);
  await validating;
  expect(items).toEqual([]);
  release(); await pending;
  expect(items).toEqual([]);
  session.dispose();
});

test('assistant output beyond the finite pending budget is never published', async () => {
  const store = new DurableTestStore();
  const events: string[] = [];
  const large: StreamFn = () => {
    const stream = createAssistantMessageEventStream();
    const message = { role: 'assistant' as const,
      content: [{ type: 'text' as const, text: 'X'.repeat(40_000) }],
      api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      stopReason: 'stop' as const, usage: { input: 0, output: 0, cacheRead: 0,
        cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0,
          cacheRead: 0, cacheWrite: 0, total: 0 } } };
    queueMicrotask(() => { stream.push({ type: 'start', partial: message });
      stream.push({ type: 'text_delta', contentIndex: 0, delta: 'X'.repeat(40_000), partial: message });
      stream.push({ type: 'done', reason: 'stop', message }); });
    return stream;
  };
  const session = await BrowserPiAppServerSession.open({ ...options, streamFn: large,
    presentationValidator: () => ({ accept: true }),
    onEvent: event => events.push(JSON.stringify(event)) }, store);
  await session.send(request);
  expect(events.join('')).not.toContain('XXXXXXXXXX');
  expect(events.join('')).not.toContain('"status":"completed"');
  session.dispose();
});

test('pending item buffer overflow fails typed even when model delta budget is untouched', async () => {
  const store = new DurableTestStore();
  let release!: (value: { accept: true }) => void;
  let entered!: () => void;
  const validating = new Promise<void>(resolve => { entered = resolve; });
  const decision = new Promise<{ accept: true }>(resolve => { release = resolve; });
  const events: string[] = [];
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => { entered(); return decision; },
    onEvent: event => events.push(JSON.stringify(event)) }, store);
  const pending = session.send(request);
  await validating;
  const notify = (session as unknown as { notification: (event: AppServerNotification) => void }).notification
    .bind(session);
  let overflow: unknown;
  for (let i = 0; i < 22; i++) {
    try {
      notify({ method: 'item/completed', params: { threadId: options.threadId,
        turnId: 'pi-turn-0', completedAtMs: Date.now(), item: { type: 'agentMessage',
          id: `large-${i}`, text: 'X'.repeat(8_000), phase: 'final_answer',
          memoryCitation: null, delivery: null, questions: null } } });
    } catch (error) { overflow = error; break; }
  }
  expect(overflow).toMatchObject({ code: 'buffer' });
  release({ accept: true });
  await pending;
  expect(events.join('')).not.toContain('XXXXXXXXXX');
  expect(events.join('')).toContain('browserPresentation:buffer');
  expect(events.join('')).not.toContain('"status":"completed"');
  await expect(session.send(request)).rejects.toMatchObject({ code: 'buffer' });
  session.dispose();
});

test('real Pi tool events overflowing the pending budget fail typed before final-answer checks', async () => {
  const store = new DurableTestStore();
  const events: string[] = [];
  let validations = 0;
  const toolStream: StreamFn = (_model, context) => {
    const stream = createAssistantMessageEventStream();
    const second = context.messages.at(-1)?.role === 'toolResult';
    const message = { role: 'assistant' as const, content: second ?
      [{ type: 'text' as const, text: 'Should not be published' }] :
      Array.from({ length: 16 }, (_, index) => ({ type: 'toolCall' as const,
        id: `call_${index}`, name: 'measure', arguments: { payload: 'A'.repeat(7_000) } })),
      api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      stopReason: second ? 'stop' as const : 'toolUse' as const,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    queueMicrotask(() => { stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: message.stopReason, message }); });
    return stream;
  };
  const session = await BrowserPiAppServerSession.open({ ...options, streamFn: toolStream,
    tools: [{ name: 'measure', label: 'Measure', description: 'Measure',
      parameters: { type: 'object', properties: { payload: { type: 'string' } } },
      execute: async () => ({ content: [{ type: 'text' as const, text: 'R'.repeat(7_000) }],
        details: null }) }],
    presentationValidator: () => { validations++; return { accept: true }; },
    onEvent: event => events.push(JSON.stringify(event)) }, store);
  await session.send(request);
  expect(validations).toBe(0);
  expect(events.join('')).toContain('browserPresentation:buffer');
  expect(events.join('')).not.toContain('Should not be published');
  session.dispose();
});

test('an aborted terminal transaction leaves only an incomplete journal, never a completed answer', async () => {
  class AbortingStore extends DurableTestStore {
    held = false;
    released = false;
    terminal = false;
    override async runExclusive<T>(project: string, thread: string, action: () => Promise<T>) {
      return super.runExclusive(project, thread, async () => {
        this.held = true;
        try { return await action(); }
        finally { this.held = false; this.released = true; }
      });
    }
    override async compareAndSwapTerminal(value: BrowserPiTranscript, revision: number,
      signal?: AbortSignal) {
      if (Object.keys(value.presentationRuns ?? {}).length) {
        await new Promise<void>(resolve => setTimeout(resolve, 150));
        if (signal?.aborted) {
          expect(this.held).toBe(true);
          expect(this.released).toBe(false);
          this.terminal = true;
          throw new DOMException('Transaction aborted', 'AbortError');
        }
      }
      return super.compareAndSwapTerminal(value, revision, signal);
    }
  }
  const store = new AbortingStore();
  const events: string[] = [];
  const session = await BrowserPiAppServerSession.open({ ...options, timeoutMs: 100,
    presentationValidator: () => ({ accept: true }),
    onEvent: event => events.push(JSON.stringify(event)) }, store);
  await session.send(request);
  expect(store.terminal).toBe(true);
  expect(store.released).toBe(true);
  const durable = await store.read(options.projectId, options.threadId);
  expect(durable?.messages.some(message => message.role === 'assistant')).toBe(false);
  expect(events.join('')).not.toContain('Verified answer');
  session.dispose();
  const reopened = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => ({ accept: true }) }, store);
  expect(reopened.historyThread().turns[0]).toMatchObject({ status: 'failed',
    error: { additionalDetails: 'browserPresentation:incomplete' } });
  reopened.dispose();
});

test('missing terminal event has a bounded abort grace and never publishes or caches an answer', async () => {
  class NoTerminalStore extends DurableTestStore {
    override async compareAndSwapTerminal(value: BrowserPiTranscript, revision: number,
      signal?: AbortSignal): Promise<void> {
      if (Object.keys(value.presentationRuns ?? {}).length) return new Promise(() => {});
      return super.compareAndSwapTerminal(value, revision, signal);
    }
  }
  const store = new NoTerminalStore();
  const events: string[] = [];
  const session = await BrowserPiAppServerSession.open({ ...options, timeoutMs: 100,
    presentationValidator: () => ({ accept: true }),
    onEvent: event => events.push(JSON.stringify(event)) }, store);
  const result = await Promise.race([session.send(request), new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('terminal grace did not settle')), 3_500))]);
  expect(result).toMatch(/^pi-turn-/);
  expect(events.join('')).toContain('browserPresentation:storage-unavailable');
  expect(events.join('')).not.toContain('Verified answer');
  expect(locks.size).toBe(0);
  try { session.historyThread(); } catch (error) {
    expect(error).toMatchObject({ code: 'storage-unavailable' });
  }
  await expect(session.send(request)).rejects.toMatchObject({ code: 'storage-unavailable' });
  session.dispose();
});

test('a late ambiguous commit is detected by a stale tab before it can infer another turn', async () => {
  class LateTerminalStore extends DurableTestStore {
    override async compareAndSwapTerminal(value: BrowserPiTranscript, revision: number,
      signal?: AbortSignal): Promise<void> {
      if (!Object.keys(value.presentationRuns ?? {}).length)
        return super.compareAndSwapTerminal(value, revision, signal);
      await new Promise(resolve => setTimeout(resolve, 2_500));
      // A broken adapter commits after our bounded terminal grace. Atomic CAS
      // and the next tab's digest preflight must still fail closed.
      await this.compareAndSwap(value, revision);
    }
  }
  const store = new LateTerminalStore();
  let calls = 0;
  const gated = { ...options, streamFn: ((...args: Parameters<StreamFn>) => {
    calls++; return streamFn(...args);
  }) as StreamFn, presentationValidator: () => ({ accept: true as const }) };
  const stale = await BrowserPiAppServerSession.open(gated, store);
  const events: string[] = [];
  const first = await BrowserPiAppServerSession.open({ ...gated, timeoutMs: 100,
    onEvent: event => events.push(JSON.stringify(event)) }, store);
  await first.send(request);
  expect(events.join('')).not.toContain('Verified answer');
  await new Promise(resolve => setTimeout(resolve, 500));
  const durable = await store.read(options.projectId, options.threadId);
  expect(durable?.presentationRuns?.['pi-turn-0']).toBeTruthy();
  await expect(stale.send(request)).rejects.toMatchObject({ code: 'incomplete' });
  expect(calls).toBe(1);
  first.dispose(); stale.dispose();
});

test('validator exceptions and finite validation timeout reject without leaking output', async () => {
  const thrown = new DurableTestStore();
  const events: string[] = [];
  const session = await BrowserPiAppServerSession.open({ ...options,
    presentationValidator: () => { throw new Error('SECRET validator internals'); },
    onEvent: event => events.push(JSON.stringify(event)) }, thrown);
  await session.send(request);
  expect(events.join('')).not.toContain('Verified answer');
  expect(events.join('')).not.toContain('SECRET validator internals');
  session.dispose();
  const timed = new DurableTestStore();
  const pending = await BrowserPiAppServerSession.open({ ...options, timeoutMs: 100,
    presentationValidator: () => new Promise(() => {}) }, timed);
  const result = await Promise.race([pending.send(request), new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('validation did not time out')), 500))]);
  expect(result).toMatch(/^pi-turn-/);
  expect((await timed.read(options.projectId, options.threadId))?.presentationRuns ?? {}).toEqual({});
  pending.dispose();
});

test('validator has its own ten-second bound independent of the model turn deadline', async () => {
  const candidate: PresentationCandidate = { projectId: options.projectId,
    threadId: options.threadId, turnId: 'pi-turn-0', runId: 'run-1', tools: [],
    answerParts: ['Answer'], answer: 'Answer', priorTranscript: { version: 1, projectId: options.projectId,
      threadId: options.threadId, revision: 0, messages: [] } };
  const started = Date.now();
  await expect(validatePresentation(() => new Promise(() => {}), candidate))
    .rejects.toMatchObject({ code: 'timeout' });
  expect(Date.now() - started).toBeGreaterThanOrEqual(9_900);
}, 15_000);
