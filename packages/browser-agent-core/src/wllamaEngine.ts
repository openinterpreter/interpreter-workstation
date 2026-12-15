import { type Wllama, LoggerWithoutDebug } from '@wllama/wllama';
import { LocalWllama, observeGpu } from './wllamaGpu';
import type { ChatCompletionMessage, ChatCompletionTool, WllamaLogger } from '@wllama/wllama';
import wasmUrl from '@wllama/wllama/esm/wasm/wllama.wasm?url';
import type { Model } from '@earendil-works/pi-ai';
import { browserModelContextTokens, type BrowserModelDescriptor,
  type BrowserInferenceOptions, type BrowserInferenceEvent, type BrowserModelRuntime } from './modelCatalog';
import { createBrowserGgufStream, type BrowserChatEngine } from './wllamaStream';

export function browserChatTemplateOptions(descriptor: BrowserModelDescriptor):
  { chat_template_kwargs?: { enable_thinking: false } } {
  return descriptor.disableThinking ? { chat_template_kwargs: { enable_thinking: false } } : {};
}

type Attempt = {
  instance: Wllama;
  backend: 'webgpu' | 'cpu';
  stopped: AbortController;
  close: () => Promise<void>;
};

// A lost device may never produce another inference callback.
async function untilStopped<T>(attempt: Attempt, operation: Promise<T>): Promise<T> {
  const { signal } = attempt.stopped;
  let rejectStopped: () => void;
  const failure = new Promise<never>((_, reject) => {
    rejectStopped = () => reject(signal.reason);
    if (signal.aborted) rejectStopped();
    else signal.addEventListener('abort', rejectStopped, { once: true });
  });
  try {
    const result = await Promise.race([operation, failure]);
    signal.throwIfAborted();
    return result;
  } finally { signal.removeEventListener('abort', rejectStopped!); }
}

const defaultEngine = (logger?: WllamaLogger) =>
  new LocalWllama(wasmUrl, logger ?? LoggerWithoutDebug, !!logger);

/** Hardware preference applies only at model load. Never retry a started turn. */
export async function createWllamaRuntime(descriptor: BrowserModelDescriptor, weights: Blob,
  providerId: string, openingSignal?: AbortSignal,
  createEngine: (logger?: WllamaLogger) => Wllama = defaultEngine,
  options: BrowserInferenceOptions = {}): Promise<BrowserModelRuntime> {
  if (descriptor.assets.length !== 1 || !descriptor.assets[0].path.toLowerCase().endsWith('.gguf'))
    throw new Error('Browser GGUF engine requires one verified model asset');
  const { acceleration = 'auto', onInference } = options;
  if (!['auto', 'cpu', 'gpu-required'].includes(acceleration))
    throw new Error('Unsupported browser acceleration');
  const contextTokens = browserModelContextTokens(descriptor);
  let active: Attempt | undefined;
  let pending: Attempt | undefined;
  let loading: Promise<Attempt> | undefined;
  let disposed = false;
  let lost = false;
  const report = (event: BrowserInferenceEvent) => {
    try { onInference?.(event); } catch { /* Telemetry cannot control inference. */ }
  };
  const check = (signal?: AbortSignal) => {
    if (disposed) throw new Error('Browser model session disposed');
    if (lost) throw new Error('Browser WebGPU device lost; reopen the session');
    signal?.throwIfAborted();
  };
  const load = async (backend: Attempt['backend'], began: number, signal?: AbortSignal) => {
    check(signal);
    const stopped = new AbortController();
    const gpu = backend === 'webgpu';
    const observer = gpu ? observeGpu(() => {
      if (stopped.signal.aborted) return;
      if (active?.stopped === stopped) {
        lost = true;
        void active.close();
        report({ type: 'lost', backend: 'webgpu' });
      } else stopped.abort(new Error('Browser WebGPU unavailable'));
    }) : undefined;
    const instance = createEngine(observer?.logger);
    let closing: Promise<void> | undefined;
    const attempt: Attempt = { instance, backend, stopped, close() {
      if (active === attempt) active = undefined;
      stopped.abort(new Error('Browser model worker stopped'));
      return closing ??= instance.exit().catch(() => {});
    } };
    pending = attempt;
    const cancel = () => { void attempt.close(); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      check(signal);
      stopped.signal.throwIfAborted();
      await untilStopped(attempt, instance.loadModel([weights], {
        n_gpu_layers: gpu ? 99999 : 0, n_threads: gpu ? 1 : 2, n_ctx: contextTokens,
      }));
      check(signal);
      stopped.signal.throwIfAborted();
      const proof = observer?.proof();
      if (gpu && !proof) throw new Error('Browser WebGPU layer offload not verified');
      active = attempt;
      report({ type: 'ready', backend, loadMs: performance.now() - began,
        fallback: !gpu && acceleration === 'auto',
        ...(proof ?? { offloadedLayers: 0, totalLayers: 0 }) });
      check(signal);
      stopped.signal.throwIfAborted();
      return attempt;
    } catch (error) {
      await attempt.close();
      check(signal);
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      pending = undefined;
    }
  };
  const open = async (signal?: AbortSignal) => {
    const began = performance.now();
    if (acceleration !== 'cpu') {
      try {
        if (!globalThis.navigator || !('gpu' in navigator) || !navigator.gpu)
          throw new Error('WebGPU not available');
        return await load('webgpu', began, signal);
      } catch {
        check(signal);
        if (acceleration === 'gpu-required') throw new Error('Hardware WebGPU offload required');
      }
    }
    return load('cpu', began, signal);
  };
  const start = async (signal?: AbortSignal) => {
    check(signal);
    return active ?? (loading ??= open(signal).finally(() => { loading = undefined; }));
  };
  await start(openingSignal);
  const engine: BrowserChatEngine = { async complete(messages, tools, signal, onChunk) {
    const attempt = await start(signal);
    const abort = () => { void attempt.close(); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      check(signal);
      attempt.stopped.signal.throwIfAborted();
      let firstTokenMs: number | null = null;
      let tokensPerSecond: number | null = null;
      const began = performance.now();
      await untilStopped(attempt, attempt.instance.createChatCompletion({
        messages: messages as ChatCompletionMessage[], stream: true, abortSignal: signal,
        onData: chunk => {
          if (attempt.stopped.signal.aborted || signal.aborted) return;
          if (chunk.choices[0]?.delta?.content) firstTokenMs ??= performance.now() - began;
          const rate = chunk.timings?.predicted_per_second;
          if (rate && rate > 0 && Number.isFinite(rate)) tokensPerSecond = rate;
          onChunk(chunk);
        },
        max_tokens: 384, temperature: 0, top_k: 1, cache_prompt: true,
        ...browserChatTemplateOptions(descriptor),
        ...(tools.length ? { tools: tools as unknown as ChatCompletionTool[],
          tool_choice: 'auto' as const } : {}),
      }));
      check(signal);
      report({ type: 'generation', backend: attempt.backend, firstTokenMs, tokensPerSecond });
    } finally {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) abort();
    }
  } };
  const model = { id: descriptor.id, name: descriptor.name, provider: providerId,
    api: 'browser-local-gguf', baseUrl: '/', input: descriptor.inputModalities ?? ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false,
    contextWindow: contextTokens, maxTokens: 384 } as Model<any>;
  return { model, streamFn: createBrowserGgufStream(engine), dispose: () => {
    if (disposed) return;
    disposed = true;
    void pending?.close();
    void active?.close();
  } };
}
