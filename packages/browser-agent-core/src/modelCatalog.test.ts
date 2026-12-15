import { expect, spyOn, test } from 'bun:test';
import { BrowserLocalModelCatalog, DEFAULT_BROWSER_GGUF_MODEL, createBrowserModelDownload,
  type BrowserModelDescriptor } from './modelCatalog';
import { MemoryPiTranscriptStore } from './piTranscript';
import type { Model } from '@earendil-works/pi-ai';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { BrowserLocalProjectBackend } from './browserBackend';
import { BrowserPiAppServerSession } from './piSession';
import { CLIENT_METHOD } from '../../../src/lib/codex/protocol';
import { CacheManager } from '@wllama/wllama';

const origin = 'https://example.test';
test('catalog resolves only registered model and asset keys for authenticated acquisition', async () => {
  const raw = new TextEncoder().encode('verified local model');
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const descriptor = { id: 'org/local-model', name: 'Local', revision: 'a'.repeat(40),
    assets: [{ path: 'weights.gguf', url: 'https://downloads.example/weights.gguf',
      bytes: raw.length, sha256 }] };
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis.navigator, 'storage');
  const previousLocks = Object.getOwnPropertyDescriptor(globalThis.navigator, 'locks');
  const originalFetch = globalThis.fetch;
  let stored: Blob | null = null;
  const open = spyOn(CacheManager.prototype, 'open').mockImplementation(async () => stored);
  const name = spyOn(CacheManager.prototype, 'getNameFromURL').mockImplementation(async () => 'key');
  const write = spyOn(CacheManager.prototype, 'write').mockImplementation(async (_key, stream) => {
    stored = new Blob([await new Response(stream).arrayBuffer()]);
  });
  const remove = spyOn(CacheManager.prototype, 'delete').mockImplementation(async () => {});
  Object.defineProperty(globalThis.navigator, 'storage', { configurable: true,
    value: { getDirectory: async () => ({}) } });
  Object.defineProperty(globalThis.navigator, 'locks', { configurable: true,
    value: { request: async (_key: string, _options: unknown, callback: () => Promise<Blob>) => callback() } });
  const resolved: string[][] = [];
  let requests = 0;
  globalThis.fetch = async (input, options) => {
    requests++;
    expect(String(input)).toBe(`${origin}/api/model`);
    expect(options).toMatchObject({ credentials: 'same-origin', redirect: 'error' });
    return new Response(raw);
  };
  try {
    const catalog = new BrowserLocalModelCatalog([descriptor], origin, {
      endpoint(modelId, assetKey) { resolved.push([modelId, assetKey]); return '/api/model'; },
    });
    await expect(catalog.acquire('unknown')).rejects.toThrow('not registered');
    expect(resolved).toHaveLength(0);
    await catalog.acquire(descriptor.id);
    expect(resolved).toEqual([[descriptor.id, descriptor.assets[0].path]]);
    expect(requests).toBe(1);
    await catalog.acquire(descriptor.id);
    expect(resolved).toHaveLength(1);
    expect(requests).toBe(1);
  } finally {
    open.mockRestore(); name.mockRestore(); write.mockRestore(); remove.mockRestore();
    if (previousStorage) Object.defineProperty(globalThis.navigator, 'storage', previousStorage);
    else delete (globalThis.navigator as Navigator & { storage?: unknown }).storage;
    if (previousLocks) Object.defineProperty(globalThis.navigator, 'locks', previousLocks);
    else delete (globalThis.navigator as Navigator & { locks?: unknown }).locks;
    globalThis.fetch = originalFetch;
  }
});
test('the shared core registers a pinned default browser-local model without an app picker', () => {
  expect(Object.isFrozen(DEFAULT_BROWSER_GGUF_MODEL)).toBe(true);
  expect(Object.isFrozen(DEFAULT_BROWSER_GGUF_MODEL.assets)).toBe(true);
  expect(Object.isFrozen(DEFAULT_BROWSER_GGUF_MODEL.assets[0])).toBe(true);
  const [entry] = new BrowserLocalModelCatalog(undefined, origin).list();
  expect(entry?.revision).toBe('daeb8e2d528a760970442092f6bf1e55c3b659eb');
  expect(entry?.assets[0]?.bytes).toBe(1_282_439_264);
  expect(entry?.assets[0]?.sha256).toBe('d2387ca2dbfee2ffabce7120d3770dadca0b293052bc2f0e138fdc940d9bc7b5');
  expect(entry?.disableThinking).toBe(true);
});

test('a catalog configured for another origin cannot read this origin model selection', () => {
  const originalStorage = globalThis.localStorage;
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    setItem(key: string, value: string) { values.set(key, value); },
    getItem(key: string) { return values.get(key) ?? null; },
  } });
  try {
    const here = new BrowserLocalModelCatalog(undefined, origin);
    const elsewhere = new BrowserLocalModelCatalog(undefined, 'https://elsewhere.test');
    here.select('project_origin', here.list()[0].id);
    expect(here.selected('project_origin').id).toBe(here.list()[0].id);
    expect(() => elsewhere.selected('project_origin')).toThrow('not registered');
  } finally { Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: originalStorage }); }
});
test('the public byte loader cannot allocate a giant model asset', async () => {
  const catalog = new BrowserLocalModelCatalog([{ id: 'large_gguf', name: 'Local',
    revision: 'a'.repeat(40), assets: [{ path: 'weights.gguf', url: '/weights.gguf',
      bytes: 1_282_439_264, sha256: 'a'.repeat(64) }] }], origin);
  await expect(catalog.asset('large_gguf', 'weights.gguf')).rejects.toThrow('streaming only');
  expect(() => new BrowserLocalModelCatalog([{ id: 'large_legacy', name: 'Legacy',
    assets: [{ path: 'weights.bin', url: '/weights.bin',
      bytes: 512 * 1024 * 1024, sha256: 'a'.repeat(64) }] }], origin))
    .toThrow('Invalid browser model asset');
});
test('implicit reopen of a selected experimental model fails before accessing cache or loader', async () => {
  const descriptor = { id: 'experimental', name: 'Experimental', revision: 'a'.repeat(40),
    assets: [{ path: 'weights.gguf', url: '/weights.gguf', bytes: 5, sha256: 'a'.repeat(64) }] };
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  const originalFetch = globalThis.fetch;
  const effects: string[] = [];
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  } });
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request() { effects.push('cache lock'); throw new Error('Unexpected cache access'); },
  } });
  globalThis.fetch = async () => { effects.push('fetch'); throw new Error('Unexpected fetch'); };
  const projectId = 'implicit_experimental';
  const catalog = new BrowserLocalModelCatalog([descriptor], origin, {
    endpoint() { effects.push('resolve'); return '/api/model'; },
  });
  const options = { projectId, threadId: 'implicit_thread', systemPrompt: '', tools: [],
    runtimeSelection: { kind: 'chained-functiongemma' as const, modelId: descriptor.id,
      graph: { entry: ['terminal'], nodes: [{ tool: 'terminal', next: [] }] } } };
  try {
    catalog.select(projectId, descriptor.id);
    await expect(catalog.openSession(options)).rejects.toThrow('requires an explicit model ID');
    await expect(catalog.openSession({ ...options, load: async () => {
      effects.push('load'); throw new Error('Unexpected loader');
    } })).rejects.toThrow('requires an explicit model ID');
    expect(effects).toEqual([]);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
    else Reflect.deleteProperty(navigator, 'locks');
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
const digest = '9372c470eeadd5ecd9c3c74c2b3cb633f8e2f2fad799250a0f70d652b6b825e4';
const descriptor = { id: 'model_one', name: 'Local model', assets: [{
  path: 'weights.bin', url: '/weights.bin', bytes: 5, sha256: digest,
}] };
test('backend activates the experimental chain only for the explicitly named model', async () => {
  const originalCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: {
    open: async () => ({ match: async () => new Response('model') }),
  } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  } });
  const runtimeSelection = { kind: 'chained-functiongemma' as const, modelId: descriptor.id,
    graph: { entry: ['not_registered'], nodes: [{ tool: 'not_registered', next: [] }] } };
  const catalog = new BrowserLocalModelCatalog([descriptor, { ...descriptor, id: 'model_two' }], origin);
  const options = { threadId: 'experimental_thread', tools: [], systemPrompt: '',
    storage: new MemoryPiTranscriptStore(), load: async (entry: BrowserModelDescriptor) => ({
      model: { id: entry.id, name: 'Local', provider: 'browser', api: 'browser-local',
        input: ['text'], contextWindow: 4096, maxTokens: 384 } as Model<any>,
      streamFn: () => createAssistantMessageEventStream(),
    }) };
  try {
    const opted = new BrowserLocalProjectBackend('experimental_project', 'browser', catalog,
      { ...options, runtimeSelection });
    await expect(opted.openSession(descriptor.id)).rejects.toThrow('Invalid FunctionGemma tool graph');
    const unchanged = await opted.openSession('model_two');
    unchanged.dispose();
    const resumed = await catalog.openSession({ ...options, projectId: 'experimental_project',
      runtimeSelection });
    expect(resumed.model.id).toBe('model_two');
    resumed.dispose();
    const defaultBackend = new BrowserLocalProjectBackend('default_project', 'browser', catalog, options);
    const stock = await defaultBackend.openSession(descriptor.id);
    stock.dispose();
    await expect(opted.downloadModel('browser', descriptor.id, () => {}))
      .rejects.toThrow('Verified cached GGUF required');
    await expect(catalog.openSession({ ...options, projectId: 'experimental_project',
      modelId: descriptor.id, runtimeSelection, presentationCorrection: { enabled: true } }))
      .rejects.toThrow('does not support final-only model correction');
  } finally {
    if (originalCaches) Object.defineProperty(globalThis, 'caches', originalCaches);
    else Reflect.deleteProperty(globalThis, 'caches');
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});


test('manifest rejects unpinned assets, off-origin HTTP and duplicate model identity', () => {
  expect(() => new BrowserLocalModelCatalog([{ ...descriptor,
    assets: [{ ...descriptor.assets[0], sha256: 'wrong' }] }], origin)).toThrow();
  expect(() => new BrowserLocalModelCatalog([{ ...descriptor,
    assets: [{ ...descriptor.assets[0], url: 'http://remote.test/weights' }] }], origin)).toThrow();
  expect(() => new BrowserLocalModelCatalog([descriptor, descriptor], origin)).toThrow();
});

test('catalog refuses unsupported browser model context bounds', () => {
  for (const contextTokens of [0, 2047, 8193, 4096.5, Number.NaN,
    null as unknown as number]) {
    expect(() => new BrowserLocalModelCatalog([{ ...descriptor, contextTokens }], origin))
      .toThrow('Invalid browser model context');
  }
  expect(new BrowserLocalModelCatalog([{ ...descriptor, contextTokens: 4096 }], origin)
    .list()[0]?.contextTokens).toBe(4096);
});

test('catalog session forwards opt-in finite timeout and turn budget to Pi', async () => {
  const originalCaches = globalThis.caches;
  const originalStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: {
    open: async () => ({ match: async () => new Response('model') }),
  } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: () => 'model_one',
    setItem: () => {},
  } });
  try {
    const catalog = new BrowserLocalModelCatalog([descriptor], origin);
    const options = { projectId: 'project_budget', threadId: 'thread_budget', tools: [],
      systemPrompt: '', timeoutMs: 1_800_000, maxTurns: 1,
      storage: new MemoryPiTranscriptStore(), load: async () => ({
        model: { id: 'model_one', name: 'Local', provider: 'browser', api: 'browser-local',
          input: ['text'] } as Model<any>, streamFn: () => createAssistantMessageEventStream(),
      }) };
    const session = await catalog.openSession(options);
    expect((session as unknown as { timeoutMs: number }).timeoutMs).toBe(1_800_000);
    expect((session as unknown as { maxTurns: number }).maxTurns).toBe(1);
    await expect(catalog.openSession({ ...options, timeoutMs: 5_400_001 }))
      .rejects.toThrow('Invalid browser session bounds');
  } finally {
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: originalCaches });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalStorage });
  }
});

test('a failed model-selection write disposes the newly opened agent session', async () => {
  const originalCaches = globalThis.caches;
  const originalStorage = globalThis.localStorage;
  const disposed = spyOn(BrowserPiAppServerSession.prototype, 'dispose');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: {
    open: async () => ({ match: async () => new Response('model') }),
  } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    setItem: () => { throw new Error('Storage blocked'); },
  } });
  try {
    const catalog = new BrowserLocalModelCatalog([descriptor], origin);
    await expect(catalog.openSession({ projectId: 'project_storage', threadId: 'thread_storage',
      tools: [], systemPrompt: '', storage: new MemoryPiTranscriptStore(),
      load: async () => ({ model: { id: 'model_one', name: 'Local', provider: 'browser',
        api: 'browser-local', input: ['text'] } as Model<any>,
      streamFn: () => createAssistantMessageEventStream() }),
      modelId: 'model_one',
    })).rejects.toThrow('Storage blocked');
    expect(disposed).toHaveBeenCalledTimes(1);
  } finally {
    disposed.mockRestore();
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: originalCaches });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalStorage });
  }
});

test('explicit acquisition verifies bytes, persists cache and binds selection per project', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  const originalStorage = globalThis.localStorage;
  const responses = new Map<string, Response>();
  const choices = new Map<string, string>();
  let requests = 0;
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: {
    open: async () => ({
      match: async (key: string) => responses.get(key)?.clone(),
      put: async (key: string, value: Response) => { responses.set(key, value.clone()); },
      delete: async (key: string) => responses.delete(key),
    }),
  } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => choices.get(key) ?? null,
    setItem: (key: string, value: string) => { choices.set(key, value); },
  } });
  globalThis.fetch = (async () => { requests++; return new Response('model'); }) as typeof fetch;
  try {
    const catalog = new BrowserLocalModelCatalog([descriptor], origin);
    expect(requests).toBe(0);
    await catalog.acquire('model_one');
    expect(requests).toBe(1);
    const download = createBrowserModelDownload(catalog, 'browser');
    const progress: Array<{ completed?: number; total?: number; done?: boolean }> = [];
    await download('browser', 'model_one', value => progress.push(value));
    expect(progress).toEqual([
      { completed: 5, total: 5 },
      { done: true },
    ]);
    expect(requests).toBe(1);
    const controller = new AbortController();
    controller.abort();
    await expect(download('browser', 'model_one', () => {}, controller.signal))
      .rejects.toThrow('aborted');
    expect(new TextDecoder().decode(await catalog.asset('model_one', 'weights.bin'))).toBe('model');
    await catalog.acquire('model_one');
    expect(requests).toBe(1);
    catalog.select('project_one', 'model_one');
    expect(catalog.selected('project_one').id).toBe('model_one');
    const backend = new BrowserLocalProjectBackend('project_one', 'browser', catalog, {
      threadId: 'thread_one', tools: [], systemPrompt: '', storage: new MemoryPiTranscriptStore(),
      load: async () => ({
        model: { id: 'model_one', name: 'Local model', provider: 'browser', api: 'browser-local',
          input: ['text'] } as Model<any>, streamFn: () => createAssistantMessageEventStream(),
      }),
    });
    expect((await backend.request(CLIENT_METHOD.interpreterModelList,
      { modelProvider: 'browser' })).data[0]?.id).toBe('model_one');
    const sessionOpen = spyOn(BrowserPiAppServerSession, 'open');
    try {
      expect((await backend.openSession('model_one')).model.id).toBe('model_one');
      expect(sessionOpen.mock.calls.at(-1)?.[0].presentationCorrection).toBeUndefined();
      sessionOpen.mockImplementation(async options => ({ model: options.model,
        threadId: options.threadId, appServer: {}, stream: () => {}, dispose: () => {},
      }) as unknown as BrowserPiAppServerSession);
      const optedBackend = new BrowserLocalProjectBackend('project_one', 'browser', catalog, {
        threadId: 'thread_opted', tools: [], systemPrompt: '', storage: new MemoryPiTranscriptStore(),
        presentationValidator: () => ({ accept: true }),
        presentationCorrection: { enabled: true },
        load: async () => ({
          model: { id: 'model_one', name: 'Local model', provider: 'browser', api: 'browser-local',
            input: ['text'] } as Model<any>, streamFn: () => createAssistantMessageEventStream(),
        }),
      });
      expect((await optedBackend.openSession('model_one')).model.id).toBe('model_one');
      expect(sessionOpen.mock.calls.at(-1)?.[0].presentationCorrection)
        .toEqual({ enabled: true });
    } finally { sessionOpen.mockRestore(); }
    const mismatchedBackend = new BrowserLocalProjectBackend('project_mismatch', 'other', catalog, {
      threadId: 'thread_mismatch', tools: [], systemPrompt: '',
      storage: new MemoryPiTranscriptStore(), load: async () => ({
        model: { id: 'model_one', name: 'Local model', provider: 'browser',
          api: 'browser-local', input: ['text'] } as Model<any>,
        streamFn: () => createAssistantMessageEventStream(),
      }),
    });
    await expect(mismatchedBackend.openSession('model_one'))
      .rejects.toThrow('provider identity mismatch');
    expect(() => catalog.selected('project_mismatch')).toThrow('not registered');
    await expect(backend.openSession('missing')).rejects.toThrow('not registered');
    expect(() => catalog.selected('project_two')).toThrow('not registered');
    await expect(catalog.openSession({ projectId: 'project_one', threadId: 'thread_one',
      tools: [], systemPrompt: 'Local only', load: async () => ({
        model: { id: 'unregistered' } as never, streamFn: (() => undefined) as never,
      }),
    })).rejects.toThrow('Browser model identity mismatch');
    responses.set(`${origin}/.workstation-browser-model/model_one/weights.bin`, new Response('other'));
    await expect(catalog.asset('model_one', 'weights.bin')).rejects.toThrow('acquire it first');
    await expect(catalog.openSession({ projectId: 'project_one', threadId: 'thread_one',
      tools: [], systemPrompt: 'Local only', load: async () => {
        throw new Error('unverified loader must not run');
      },
    })).rejects.toThrow('acquire it first');
  } finally {
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: originalCaches });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalStorage });
  }
});
