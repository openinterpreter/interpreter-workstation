import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools,
  normalizeContext, validateToolArguments, type AssistantMessage, type Tool, type ToolCall,
  type TranscriptContext } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';

/** Trusted host configuration. Nodes are in topological order; [] is terminal. */
export type FunctionGemmaGraph = Readonly<{
  entry: readonly string[];
  nodes: readonly Readonly<{ tool: string; next: readonly string[] }>[];
}>;
export type BrowserRuntimeSelection = Readonly<{
  kind: 'chained-functiongemma';
  modelId: string;
  graph: FunctionGemmaGraph;
}>;

const maxNodes = 6; // At most six tool passes plus one deterministic final; Pi allows eight.
const maxBranches = 3;
const maxTextBytes = 4096;
const encoder = new TextEncoder();
const fits = (text: string) => text.length <= maxTextBytes && encoder.encode(text).length <= maxTextBytes;

function compileGraph(graph: FunctionGemmaGraph, tools: readonly Tool[]) {
  const order = new Map(graph.nodes.map(({ tool }, index) => [tool, index]));
  const registered = new Set(tools.map(tool => tool.name));
  const edges = (names: readonly string[], after: number) => {
    if (names.length > maxBranches || new Set(names).size !== names.length ||
        names.some(name => (order.get(name) ?? -1) <= after))
      throw new Error('Invalid FunctionGemma graph edge');
    return [...names];
  };
  if (!graph.entry.length || !order.size || order.size > maxNodes || order.size !== graph.nodes.length ||
      graph.nodes.some(node => !registered.has(node.tool)))
    throw new Error('Invalid FunctionGemma tool graph');
  return { entry: edges(graph.entry, -1),
    next: new Map(graph.nodes.map(({ tool, next }, index) => [tool, edges(next, index)])) };
}

function turnState(context: TranscriptContext, graph: ReturnType<typeof compileGraph>) {
  let start = context.messages.length;
  while (--start >= 0 && context.messages[start].role !== 'user') { /* latest actual user */ }
  if (start < 0) throw new Error('FunctionGemma user input unavailable');
  const messages = context.messages.slice(start);
  let allowed = graph.entry;
  let final: string | undefined;
  for (let i = 1; i < messages.length; i += 2) {
    const assistant = messages[i];
    const result = messages[i + 1];
    const call = assistant.role === 'assistant' && assistant.stopReason === 'toolUse' &&
      assistant.content.length === 1 ? assistant.content[0] : undefined;
    if (call?.type !== 'toolCall' || !allowed.includes(call.name) ||
        result?.role !== 'toolResult' || result.toolCallId !== call.id ||
        result.toolName !== call.name || result.isError ||
        result.content.some(part => part.type !== 'text'))
      throw new Error('FunctionGemma tool result unavailable');
    // Keep the result verbatim: deterministic formatting cannot invent values or units.
    const text = result.content.map(part => part.type === 'text' ? part.text : '').join('\n');
    if (!fits(text) || !text.trim()) throw new Error('FunctionGemma tool result outside text bound');
    allowed = graph.next.get(call.name)!;
    final = allowed.length ? undefined : text;
  }
  return { messages, allowed, final };
}

async function abortable<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([stopped, operation()]); }
  finally { signal.removeEventListener('abort', abort); }
}

/** Emits one validated selection or one code-formatted final. Pi alone calls tools,
 * owns turn limits and cancellation, and records/reopens the durable journal. */
export function createFunctionGemmaStream(selector: StreamFn, config: FunctionGemmaGraph,
  registered: readonly Tool[]): StreamFn {
  const graph = compileGraph(config, registered);
  return (model, context, options) => {
    const signal = options?.signal ?? new AbortController().signal;
    const stream = createAssistantMessageEventStream();
    const response: AssistantMessage = { role: 'assistant', api: model.api, provider: model.provider,
      model: model.id, timestamp: Date.now(), content: [], stopReason: 'pending',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    void (async () => {
      try {
        signal.throwIfAborted();
        const { messages, allowed, final } = turnState(context, graph);
        if (final !== undefined) {
          response.content = [{ type: 'text', text: final }];
          response.stopReason = 'stop';
          stream.push({ type: 'start', partial: response });
          stream.push({ type: 'text_start', contentIndex: 0, partial: response });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: final, partial: response });
          stream.push({ type: 'text_end', contentIndex: 0, content: final, partial: response });
          stream.push({ type: 'done', reason: 'stop', message: response });
          return;
        }
        if (options?.toolChoice === 'none') throw new Error('FunctionGemma selection requires tools');
        const available = new Map(getCurrentTools(context.messages).map(tool => [tool.name, tool]));
        const tools = allowed.map(name => available.get(name));
        if (!tools.every((tool): tool is Tool => tool !== undefined))
          throw new Error('FunctionGemma declared tool unavailable');
        // This projection is model input only, not another Pi prompt or transcript write.
        const input = normalizeContext({ systemPrompt: getCurrentSystemPrompt(context.messages),
          tools, messages });
        const selection = await abortable(signal, async () =>
          (await selector(model, input, { ...options, signal })).result());
        signal.throwIfAborted();
        const call = selection.content[0];
        const tool = call?.type === 'toolCall' ? tools.find(tool => tool.name === call.name) : undefined;
        if (selection.stopReason !== 'toolUse' || selection.content.length !== 1 || call?.type !== 'toolCall' ||
            !tool || !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments) ||
            !fits(JSON.stringify(call.arguments)))
          throw new Error('FunctionGemma selection refused');
        // Validate using the same schema implementation Pi uses before letting
        // the selection reach its dispatcher. Never publish selector prose or IDs.
        const args: unknown = validateToolArguments(tool, call);
        if (!args || typeof args !== 'object' || Array.isArray(args))
          throw new Error('FunctionGemma validated arguments outside bound');
        const encoded = JSON.stringify(args);
        if (!fits(encoded)) throw new Error('FunctionGemma validated arguments outside bound');
        const verified: ToolCall = { type: 'toolCall', id: `functiongemma_${crypto.randomUUID()}`,
          name: tool.name, arguments: JSON.parse(encoded) };
        response.content = [verified];
        response.usage = selection.usage;
        response.stopReason = 'toolUse';
        stream.push({ type: 'start', partial: response });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial: response });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: verified, partial: response });
        stream.push({ type: 'done', reason: 'toolUse', message: response });
      } catch {
        response.stopReason = signal.aborted ? 'aborted' : 'error';
        response.errorMessage = signal.aborted ? 'FunctionGemma selection interrupted' : 'FunctionGemma chain refused';
        stream.push({ type: 'error', reason: response.stopReason, error: response });
      }
    })();
    return stream;
  };
}
