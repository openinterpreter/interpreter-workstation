import { afterEach, expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import type { Wllama, WllamaLogger } from '@wllama/wllama';
import { WLLAMA_EMSCRIPTEN_CODE } from '@wllama/wllama/src/workers-code/generated.ts';
import { BrowserLocalModelCatalog, DEFAULT_BROWSER_GGUF_MODEL, type BrowserInferenceEvent,
  type BrowserInferenceOptions, type BrowserModelRuntime } from './modelCatalog';
import { createWllamaRuntime } from './wllamaEngine';
import { gpuWorkerGuard, localResources } from './wllamaGpu';

const original = Object.getOwnPropertyDescriptor(navigator, 'gpu');
const expose = (value: unknown) => Object.defineProperty(navigator, 'gpu', { configurable: true, value });
afterEach(() => {
  if (original) Object.defineProperty(navigator, 'gpu', original);
  else Reflect.deleteProperty(navigator, 'gpu');
});

const hardware = { vendor: 'nvidia', isFallbackAdapter: false };
const loaded = 'load_tensors: offloaded 28/29 layers to GPU';
const nativeError = 'ggml_webgpu: Device error! Reason: private diagnostic';

// Execute the actual dedicated-worker prelude, not an independent page probe.
async function device(logger: WllamaLogger, info: object, limits = false) {
  let lose!: () => void;
  const raw = { lost: new Promise<void>(resolve => { lose = resolve; }), addEventListener() {} };
  const adapter = { info, async requestDevice() {
    if (limits) throw new Error('unsupported device limits');
    return raw;
  } };
  const gpu = { requestAdapter: async () => adapter };
  runInNewContext(gpuWorkerGuard, { navigator: { gpu }, self: {
    postMessage: ({ verb, args }: { verb: string; args: unknown[] }) => {
      expect(verb).toBe('console.debug');
      logger.debug(...args);
    },
  } });
  const guarded = await gpu.requestAdapter();
  if (!guarded) return;
  expect(await guarded.requestDevice()).toBe(raw);
  return lose;
}

async function reply(runtime: BrowserModelRuntime) {
  const stream = await runtime.streamFn(runtime.model, {
    messages: [{ role: 'user', content: 'OK?', timestamp: 0 }],
  });
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

function fixture(config: { info?: object; native?: string; limits?: boolean;
  unproven?: boolean; loss?: 'device' | 'native'; nativeLoadError?: boolean;
  abort?: AbortController; failLoad?: boolean } = {}) {
  expose({});
  const events: BrowserInferenceEvent[] = [];
  const calls: string[] = [];
  let lose: (() => void) | undefined;
  const weights = new Blob(['synthetic']);
  function factory(logger?: WllamaLogger) {
    const backend = logger ? 'gpu' : 'cpu';
    return {
      async loadModel(files: Blob[], params: { n_gpu_layers: number; n_threads: number }) {
        calls.push('load:' + backend);
        expect(files[0]).toBe(weights);
        expect(params).toMatchObject({ n_gpu_layers: logger ? 99999 : 0, n_threads: logger ? 1 : 2 });
        if (!logger) return;
        if (!config.unproven) lose = await device(logger, config.info ?? hardware, config.limits);
        config.abort?.abort();
        if (config.failLoad) throw new Error('out of memory');
        logger.debug(config.native ?? loaded);
        if (config.nativeLoadError) logger.error(nativeError);
      },
      async createChatCompletion({ onData }: { onData: (chunk: unknown) => void }) {
        calls.push('turn:' + backend);
        onData({ choices: [{ delta: { role: 'assistant' } }] });
        onData({ choices: [{ delta: { content: 'OK' } }] });
        if (config.loss) {
          if (config.loss === 'native') logger!.error(nativeError);
          else lose?.();
          await Promise.resolve();
          onData({ choices: [{ delta: { content: 'stale' }, finish_reason: 'stop' }] });
          return new Promise<void>(() => {});
        }
        onData({ choices: [{ delta: {}, finish_reason: 'stop' }],
          timings: { predicted_per_second: 15, predicted_n: 2 } });
      },
      async exit() { calls.push('exit:' + backend); },
    } as unknown as Wllama;
  }
  return { calls, events, lose: () => lose?.(), open: (acceleration?: BrowserInferenceOptions['acceleration']) =>
    createWllamaRuntime(DEFAULT_BROWSER_GGUF_MODEL, weights, 'browser-local', config.abort?.signal,
      factory, { acceleration, onInference: event => events.push(event) }) };
}

test('pinned worker code includes both guarded calls and the guard precedes module initialization', () => {
  expect(WLLAMA_EMSCRIPTEN_CODE).toContain('navigator.gpu.requestAdapter(');
  expect(WLLAMA_EMSCRIPTEN_CODE).toContain('adapter.requestDevice(');
  expect(gpuWorkerGuard).not.toContain('var Module');
  const resources = { wasmPath: '/local.wasm', compat: false };
  expect(localResources(resources, true).jsPath).toEqual({ code: gpuWorkerGuard + WLLAMA_EMSCRIPTEN_CODE });
  expect(localResources(resources, false)).toBe(resources);
  for (const gpu of [true, false])
    expect(() => localResources({ ...resources, compat: true }, gpu)).toThrow('compatibility');
});

for (const mode of [undefined, 'gpu-required', 'cpu'] as const) {
  test('local response and measured timings in ' + (mode ?? 'auto'), async () => {
    const f = fixture();
    const backend = mode === 'cpu' ? 'cpu' : 'webgpu';
    const runtime = await f.open(mode);
    const output = await reply(runtime);
    expect(output.at(-1)).toMatchObject({ type: 'done', message: { content: [{ type: 'text', text: 'OK' }] } });
    expect(f.events).toEqual([
      { type: 'ready', backend, loadMs: expect.any(Number), fallback: false,
        offloadedLayers: mode === 'cpu' ? 0 : 28, totalLayers: mode === 'cpu' ? 0 : 29 },
      { type: 'generation', backend, firstTokenMs: expect.any(Number), tokensPerSecond: 15 },
    ]);
    runtime.dispose?.();
    f.lose();
    await Promise.resolve();
    expect(f.events).toHaveLength(2);
    expect(f.calls).toHaveLength(3);
  });
}

for (const [reason, config] of Object.entries({
  fallback: { info: { ...hardware, isFallbackAdapter: true } },
  software: { info: { ...hardware, description: 'SwiftShader' } },
  unknown: { info: { vendor: 'intel' } },
  anonymous: { info: { isFallbackAdapter: false } },
  limits: { limits: true },
  allocation: { failLoad: true },
  nativeErrorAfterProof: { nativeLoadError: true },
  noDevice: { unproven: true },
  missing: { native: '' },
  unused: { native: 'load_tensors: offloaded 0/29 layers to GPU' },
  invalid: { native: 'load_tensors: offloaded 30/29 layers to GPU' },
  substring: { native: 'prefix ' + loaded },
})) {
  test(reason + ': strict refuses, auto retires GPU before explicit local CPU fallback', async () => {
    const strict = fixture(config);
    await expect(strict.open('gpu-required')).rejects.toThrow('Hardware WebGPU offload required');
    expect(strict.calls).toEqual(['load:gpu', 'exit:gpu']);
    expect(strict.events).toEqual([]);
    const auto = fixture(config);
    const runtime = await auto.open();
    expect(auto.calls).toEqual(['load:gpu', 'exit:gpu', 'load:cpu']);
    auto.lose();
    expect((await reply(runtime)).at(-1)?.type).toBe('done');
    expect(auto.events[0]).toMatchObject({ type: 'ready', backend: 'cpu', fallback: true, offloadedLayers: 0 });
    expect(auto.events.map(event => event.type)).toEqual(['ready', 'generation']);
    runtime.dispose?.();
  });
}

test('missing API skips GPU entirely, strict mode never opens CPU or an unverified loader', async () => {
  const f = fixture();
  expose(undefined);
  await expect(f.open('gpu-required')).rejects.toThrow('Hardware WebGPU');
  const runtime = await f.open();
  expect(f.calls).toEqual(['load:cpu']);
  expect(f.events[0]).toMatchObject({ backend: 'cpu', fallback: true });
  runtime.dispose?.();
  const catalog = new BrowserLocalModelCatalog(undefined, 'https://example.invalid');
  await expect(catalog.openSession({ projectId: 'one', threadId: 'two', tools: [],
    modelId: DEFAULT_BROWSER_GGUF_MODEL.id, systemPrompt: '', acceleration: 'gpu-required',
    load: async () => { throw new Error('unexpected'); } })).rejects.toThrow('Custom loaders');
});

test('abort while loading never retries on CPU', async () => {
  const f = fixture({ abort: new AbortController() });
  await expect(f.open()).rejects.toThrow();
  expect(f.calls).toEqual(['load:gpu', 'exit:gpu']);
  expect(f.events).toEqual([]);
});

for (const mode of ['auto', 'gpu-required'] as const) for (const loss of ['device', 'native'] as const) {
  test(mode + ': ' + loss + ' loss cuts off late chunks, fails stalled generation and never replays', async () => {
    const f = fixture({ loss });
    const runtime = await f.open(mode);
    const output = await reply(runtime);
    expect(output.filter(event => event.type === 'text_delta').map(event => event.delta)).toEqual(['OK']);
    expect(output.at(-1)?.type).toBe('error');
    expect(output.filter(event => event.type === 'error')).toHaveLength(1);
    expect(JSON.stringify([f.events, output])).not.toContain('private diagnostic');
    expect((await reply(runtime)).at(-1)?.type).toBe('error');
    runtime.dispose?.();
    expect(f.calls).toEqual(['load:gpu', 'turn:gpu', 'exit:gpu']);
    expect(f.events.map(event => event.type)).toEqual(['ready', 'lost']);
  });
}
