import { Agent, type AgentEvent, type AgentMessage, type AgentTool, type StreamFn } from '@earendil-works/pi-agent-core';
import { createInitialSystemMessage, getCurrentTools, getToolStateChanges, normalizeContext, toToolDeclaration,
  type Message, type Model, type SystemMessage, type Tool } from '@earendil-works/pi-ai';
import type { StreamRequestBody, StopRequestBody } from '../../../src/lib/codex/api-types';
import type { SseStreamEvent } from '../../../src/lib/codex/event-mapper';
import type { AppServerNotification } from '../../../src/lib/codex/protocol';
import { mapBrowserNotificationToUiEvents, SERVER_METHOD } from './protocolWire';
import type { v2 } from '../../../server/handlers/codex-generated-types/index';
import { BrowserProjectAppServer } from './appServer';
import { IndexedDbPiTranscriptStore, isReviewedPersistentStore, isReviewedTestStore, validatePiTranscript,
  type BrowserPiTranscript, type BrowserPiTranscriptStore } from './piTranscript';
import { projectPiHistory } from './piHistory';
import type { BrowserLocalModelCatalog } from './modelCatalog';
import { BrowserPresentationError, presentationCandidate, transcriptDigest,
  validatePresentation, type PresentationValidator, type PresentationCorrectionCategory } from './presentationGate';
import { boundBrowserModelContext, BrowserContextOverflowError } from './contextBudget';

/** Browser transport of the *existing* app-server stream, not an alternate chat protocol. */
export type BrowserAppServerEventSink = (event: SseStreamEvent, notification?: AppServerNotification) => void;
export type BrowserPiSessionOptions = {
  projectId: string;
  threadId: string;
  model: Model<any>;
  /** Browser-local model adapter implementing Pi's unmodified StreamFn contract. */
  streamFn: StreamFn;
  tools: AgentTool<any>[];
  systemPrompt: string;
  onEvent?: BrowserAppServerEventSink;
  maxTurns?: number;
  timeoutMs?: number;
  storage?: BrowserPiTranscriptStore;
  catalog?: BrowserLocalModelCatalog;
  /** Release a browser-local model worker after the session is retired. */
  onDispose?: () => void;
  /** Opt-in: nothing assistant/tool authored becomes visible before durable validation. */
  presentationValidator?: PresentationValidator;
  /** Gated only: allow exactly one isolated final-only correction after a fixed rejection category. */
  presentationCorrection?: { enabled: true };
};

const identity = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_TEXT_BYTES = 8192;
const MAX_ASSISTANT_TEXT_BYTES = 32 * 1024;
const MAX_BROWSER_TOOL_CALLS = 16;
const JOURNAL_SETTLE_AFTER_DEADLINE_MS = 2_000;
const TERMINAL_EVENT_GRACE_MS = 2_000;
const verifiedGateOpen = Symbol('verified browser presentation store and lock');
class BrowserModelPassLimitError extends Error {}
/** Local WASM inference may require more than one model pass before a tool result is grounded. */
export const DEFAULT_BROWSER_TURN_TIMEOUT_MS = 10 * 60_000;
/** Explicit opt-in only: slow browser-local CPU models may need multiple passes per turn. */
export const MAX_BROWSER_TURN_TIMEOUT_MS = 90 * 60_000;
const textEncoder = new TextEncoder();

// Match Pi's declareToolChanges before issuing any wire IDs or journal writes.
// Pi recomputes the delta even when supplied explicitly with a prompt.
function declaration(previous: Tool[], current: Tool[], timestamp: number): SystemMessage | undefined {
  if (current.some(tool => !tool || typeof tool.name !== 'string' || !tool.name ||
      typeof tool.description !== 'string' || !tool.parameters || typeof tool.parameters !== 'object' ||
      Array.isArray(tool.parameters)) || new Set(current.map(tool => tool.name)).size !== current.length)
    throw new BrowserPresentationError('incomplete');
  const { toolsAdded, toolsRemoved } = getToolStateChanges(previous, current);
  if (!toolsAdded.length && !toolsRemoved.length) return;
  return { role: 'system', content: '', timestamp,
    ...(toolsAdded.length ? { toolsAdded } : {}), ...(toolsRemoved.length ? { toolsRemoved } : {}) };
}

// Only a canonical, nonempty tool delta immediately before a user can delimit
// turns. Never search past arbitrary instructions, malformed or stacked updates.
function checkDeclarations(messages: AgentMessage[]): void {
  let tools: Tool[] = [];
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'system') continue;
    const prior: SystemMessage = { role: 'system', content: '', timestamp: 0, toolsAdded: tools };
    const current = getCurrentTools([prior, message]);
    // A pre-tool rollback can leave just Pi's initial timestamp-zero header
    // (or no messages). It is not itself a pending tool change.
    if (index === 0 && message.timestamp === 0) {
      if (typeof message.content !== 'string' || JSON.stringify(message) !==
          JSON.stringify(createInitialSystemMessage(message.content, current.map(toToolDeclaration))))
        throw new BrowserPresentationError('incomplete');
    } else if (message.timestamp <= 0 || messages[index + 1]?.role !== 'user' ||
        JSON.stringify(message) !== JSON.stringify(declaration(tools, current, message.timestamp))) {
      throw new BrowserPresentationError('incomplete');
    }
    tools = current;
  }
}

/** Pi owns the transcript, model/tool loop and tool execution; this class only speaks Workstation protocol. */
export class BrowserPiAppServerSession {
  private internalAgent: Agent;
  /** Ungated compatibility only. A gated session exposes content-free model metadata instead. */
  get agent(): Agent {
    if (this.agentOptions.presentationValidator) throw new BrowserPresentationError('capability');
    return this.internalAgent;
  }
  set agent(agent: Agent) {
    if (this.agentOptions.presentationValidator) throw new BrowserPresentationError('capability');
    this.internalAgent = agent;
  }
  readonly projectId: string;
  readonly threadId: string;
  get presentationGated(): boolean { return !!this.agentOptions.presentationValidator; }
  get model() {
    const model = this.internalAgent.state.model;
    if (!this.agentOptions.presentationValidator) return model;
    return Object.freeze({ id: model.id, name: model.name, provider: model.provider,
      input: Object.freeze([...model.input]) });
  }
  readonly appServer: BrowserProjectAppServer;
  private readonly listeners = new Set<BrowserAppServerEventSink>();
  private readonly notificationListeners = new Set<(notification: AppServerNotification) => void>();
  private readonly maxTurns: number;
  private readonly timeoutMs: number;
  private activeTurn: string | null = null;
  private checkPrompt?: (messages: AgentMessage[]) => void;
  private stoppedTurn: string | null = null;
  private cancelActiveTurn: (() => void) | null = null;
  private sentTurns = 0;
  private modelCalls = 0;
  private modelPassLimitReached = false;
  private contextOverflowReached = false;
  private toolCalls = 0;
  private readonly storage?: BrowserPiTranscriptStore;
  private gatedStorageOps?: Pick<BrowserPiTranscriptStore, 'read' | 'runExclusive' | 'compareAndSwapTerminal'>;
  private readTranscript(): Promise<BrowserPiTranscript | null> {
    return (this.gatedStorageOps?.read ?? this.storage!.read).call(this.storage!, this.projectId, this.threadId);
  }
  private runStorageExclusive<T>(action: () => Promise<T>): Promise<T> {
    return (this.gatedStorageOps?.runExclusive ?? this.storage!.runExclusive)
      .call(this.storage!, this.projectId, this.threadId, action) as Promise<T>;
  }
  private revision = 0;
  private knownDurableDigest: string | null = null;
  private unavailableReason: string | null = null;
  private unavailablePresentationError(): BrowserPresentationError {
    const reason = this.unavailableReason ?? '';
    if (reason.includes('storage unavailable') || reason.includes('could not be saved'))
      return new BrowserPresentationError('storage-unavailable');
    if (reason.includes('output limit') || reason.includes('event limit') ||
        reason.includes('pending buffer')) return new BrowserPresentationError('buffer');
    if (reason.includes('expired')) return new BrowserPresentationError('timeout');
    return new BrowserPresentationError('incomplete');
  }
  private interruptedTurnIds: string[] = [];
  private failedTurns: Record<string, 'failed' | 'truncated' | 'storage' | 'rejected' | 'model-pass-limit' | 'context-overflow'> = {};
  private readonly agentOptions: BrowserPiSessionOptions;
  private readonly correctionEnabled: boolean;
  private readonly validatedTurns = new Set<string>();
  private unverifiedHistory = false;
  private presentationRuns: Record<string, string> = {};
  private presentationPriorRevisions: Record<string, number> = {};
  #presentationCorrections: NonNullable<BrowserPiTranscript['presentationCorrections']> = {};
  private pendingItems: AppServerNotification[] = [];
  private pendingBytes = 0;
  private pendingOverflow = false;
  private publishing = false;
  private activeWriteAbort: AbortController | null = null;

  private async writeTranscript(next: BrowserPiTranscript, signal?: AbortSignal): Promise<void> {
    if (this.agentOptions.presentationValidator) {
      if (!this.gatedStorageOps?.compareAndSwapTerminal) throw new BrowserPresentationError('capability');
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const terminal = this.gatedStorageOps.compareAndSwapTerminal.call(this.storage!, next, this.revision, signal);
      const grace = new Promise<never>((_, reject) => {
        onAbort = () => { graceTimer = setTimeout(() =>
          reject(new BrowserPresentationError('storage-unavailable')), TERMINAL_EVENT_GRACE_MS); };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
      try {
        // An IndexedDB transaction is atomic even if its terminal event is lost:
        // no later tab may treat a mismatched revision/digest as validated.
        await Promise.race([terminal, grace]);
      } finally {
        if (graceTimer) clearTimeout(graceTimer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
      }
      this.knownDurableDigest = transcriptDigest(next);
    } else await this.storage!.compareAndSwap(next, this.revision);
  }

  /** Only registered catalogue entries are offered for browser acquisition. */
  get catalog(): BrowserLocalModelCatalog | undefined { return this.agentOptions.catalog; }
  availableModels(): ReadonlyArray<{ id: string; name: string }> {
    return this.agentOptions.catalog?.list() ?? [{ id: this.model.id, name: this.model.name }];
  }

  constructor(options: BrowserPiSessionOptions, gateOpen?: symbol) {
    if (options.presentationValidator && gateOpen !== verifiedGateOpen)
      throw new BrowserPresentationError('capability');
    if (!identity.test(options.projectId) || !identity.test(options.threadId))
      throw new Error('Invalid browser project or thread ID');
    this.projectId = options.projectId;
    this.threadId = options.threadId;
    // A caller may reuse or mutate its options object after opening a session.
    this.agentOptions = { ...options };
    this.correctionEnabled = options.presentationCorrection?.enabled === true;
    if (this.correctionEnabled && !options.presentationValidator)
      throw new BrowserPresentationError('capability');
    this.storage = options.storage;
    if (options.onEvent) this.listeners.add(options.onEvent);
    this.maxTurns = options.maxTurns ?? 32;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_BROWSER_TURN_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.maxTurns) || this.maxTurns < 1 || this.maxTurns > 64 ||
        !Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 100 ||
        this.timeoutMs > MAX_BROWSER_TURN_TIMEOUT_MS)
      throw new Error('Invalid browser session bounds');
    this.internalAgent = this.newAgent();
    this.appServer = new BrowserProjectAppServer(this);
  }

  // Project model input only. Count raw user indices before stripping declarations:
  // a failed/interrupted group's tool results still belong to the durable journal,
  // not to a later answer. Keep the entire active attempt on every pass.
  private modelMessages(messages: AgentMessage[], prompt: string, tools: Tool[]): AgentMessage[] {
    const system = createInitialSystemMessage(prompt, tools.map(toToolDeclaration));
    const gated = this.presentationGated;
    let include = !gated;
    const turns = messages.filter((message, index) => {
      if (message.role === 'system') return false;
      if (gated && message.role === 'user') {
        const id = `pi-turn-${index}`;
        include = id === this.activeTurn || this.validatedTurns.has(id);
      }
      return include;
    });
    return system ? [system, ...turns] : turns;
  }

  private newAgent(): Agent {
    const options = this.agentOptions;
    const agent: Agent = new Agent({
      initialState: { systemPrompt: options.systemPrompt, model: options.model, tools: options.tools },
      streamFn: options.streamFn,
      transformContext: async (messages, signal) => {
        if (signal?.aborted) throw new DOMException('Browser turn aborted', 'AbortError');
        this.checkPrompt?.(messages);
        const tools = agent.state.tools;
        try { return boundBrowserModelContext(this.modelMessages(messages, options.systemPrompt, tools), {
          contextWindow: options.model.contextWindow,
          maxTokens: options.model.maxTokens, systemPrompt: options.systemPrompt, tools }); }
        catch (error) {
          if (error instanceof BrowserContextOverflowError) this.contextOverflowReached = true;
          throw error;
        }
      },
      toolExecution: 'sequential',
      beforeToolCall: async ({ args }) => {
        if (this.unavailableReason || agent !== this.internalAgent)
          return { block: true, reason: 'Browser turn interrupted', terminate: true };
        if (++this.toolCalls > MAX_BROWSER_TOOL_CALLS)
          return { block: true, reason: 'Browser tool-call limit reached', terminate: true };
        if (textEncoder.encode(JSON.stringify(args) ?? '').byteLength > MAX_TEXT_BYTES)
          return { block: true, reason: 'Browser tool arguments exceed limit', terminate: true };
      },
      afterToolCall: async ({ result, isError }) => {
        // Pi converts thrown tool-handler exceptions into text results. Never
        // expose their raw messages to the model, the SSE UI or IndexedDB.
        if (isError) return { content: [{ type: 'text', text: 'Browser tool failed' }],
          isError: true, details: {} };
        let resultBytes: number;
        try {
          resultBytes = textEncoder.encode(JSON.stringify({ content: result.content,
            structuredContent: result.structuredContent, details: result.details })).byteLength;
        } catch { resultBytes = MAX_TEXT_BYTES + 1; }
        if (resultBytes > MAX_TEXT_BYTES)
          return { content: [{ type: 'text', text: 'Browser tool result exceeds limit' }],
            isError: true, details: {} };
      },
    });
    agent.subscribe(event => {
      if (agent !== this.internalAgent) return;
      if (event.type === 'turn_start' && ++this.modelCalls > 8) {
        this.modelPassLimitReached = true;
        agent.abort();
      }
    });
    return agent;
  }

  static async open(options: Omit<BrowserPiSessionOptions, 'storage'>,
    storage?: BrowserPiTranscriptStore): Promise<BrowserPiAppServerSession> {
    const openedOptions = { ...options };
    if (!storage) {
      if (openedOptions.presentationValidator) {
        if (typeof navigator === 'undefined' || !navigator.locks?.request)
          throw new BrowserPresentationError('capability');
        try { storage = new IndexedDbPiTranscriptStore(); }
        catch { throw new BrowserPresentationError('capability'); }
      } else storage = new IndexedDbPiTranscriptStore();
    }
    if (openedOptions.presentationValidator && (!isReviewedPersistentStore(storage) && !isReviewedTestStore(storage) ||
      storage.crossTabLockCapability !== true || !storage.compareAndSwapTerminal))
      throw new BrowserPresentationError('capability');
    const gatedStorageOps = openedOptions.presentationValidator ? {
      read: isReviewedTestStore(storage) ? storage.read : IndexedDbPiTranscriptStore.prototype.read,
      runExclusive: isReviewedTestStore(storage) ? storage.runExclusive : IndexedDbPiTranscriptStore.prototype.runExclusive,
      compareAndSwapTerminal: isReviewedTestStore(storage) ? storage.compareAndSwapTerminal :
        IndexedDbPiTranscriptStore.prototype.compareAndSwapTerminal,
    } : undefined;
    let restored: BrowserPiTranscript | null;
    try {
      restored = await (gatedStorageOps?.read ?? storage.read).call(storage,
        openedOptions.projectId, openedOptions.threadId);
    } catch {
      if (openedOptions.presentationValidator) throw new BrowserPresentationError('storage-unavailable');
      throw new Error('Browser conversation storage unavailable; reload before sending');
    }
    const session = new BrowserPiAppServerSession({ ...openedOptions, storage }, verifiedGateOpen);
    session.gatedStorageOps = gatedStorageOps;
    if (restored) {
      let transcript: BrowserPiTranscript;
      try {
        transcript = validatePiTranscript(restored, openedOptions.projectId, openedOptions.threadId);
        checkDeclarations(transcript.messages);
      }
      catch (error) {
        if (openedOptions.presentationValidator) throw new BrowserPresentationError('incomplete');
        throw error;
      }
      session.internalAgent.state.messages = transcript.messages;
      session.revision = transcript.revision;
      session.interruptedTurnIds = transcript.interruptedTurnIds ?? [];
      session.failedTurns = transcript.failedTurns ?? {};
      session.presentationRuns = transcript.presentationRuns ?? {};
      session.presentationPriorRevisions = transcript.presentationPriorRevisions ?? {};
      session.#presentationCorrections = transcript.presentationCorrections ?? {};
      if (openedOptions.presentationValidator) session.knownDurableDigest = transcriptDigest(transcript);
      // Reopening a tab must not reset the per-thread turn budget while the
      // model context and its durable revision are retained.
      session.sentTurns = transcript.messages.filter(message => message.role === 'user').length;
      if (openedOptions.presentationValidator) {
        // Never trust a persisted completed status: replay the same validator
        // over every complete turn before exposing any part of its answer.
        for (const [start, message] of transcript.messages.entries()) {
          if (message.role !== 'user') continue;
          if (transcript.failedTurns?.[`pi-turn-${start}`] === 'rejected') continue;
          const end = transcript.messages.findIndex((next, index) => index > start && next.role === 'user');
          const stop = end < 0 ? transcript.messages.length :
            transcript.messages[end - 1]?.role === 'system' ? end - 1 : end;
          try {
            const runId = transcript.presentationRuns?.[`pi-turn-${start}`];
            if (!runId) {
              if (transcript.messages.slice(start + 1, stop).some(next =>
                next.role === 'assistant' && next.stopReason === 'stop'))
                session.unverifiedHistory = true;
              continue;
            }
            const candidate = presentationCandidate(transcript, start, stop, runId,
              transcript.presentationPriorRevisions![`pi-turn-${start}`]);
            await validatePresentation(openedOptions.presentationValidator, candidate);
            session.validatedTurns.add(candidate.turnId);
          } catch (error) {
            if (!(error instanceof BrowserPresentationError)) throw error;
            // Failed, incomplete and rejected histories stay hidden, not promoted.
            session.unverifiedHistory = true;
          }
        }
      }
    }
    return session;
  }

  private notification(notification: AppServerNotification): void {
    if (this.agentOptions.presentationValidator && this.activeTurn && !this.publishing) {
      if (notification.method === SERVER_METHOD.agentMessageDelta) return;
      if (notification.method === SERVER_METHOD.itemStarted &&
          notification.params.item.type !== 'userMessage') return;
      if (notification.method === SERVER_METHOD.itemCompleted &&
          notification.params.item.type !== 'userMessage') {
        this.pendingBytes += textEncoder.encode(JSON.stringify(notification)).byteLength;
        if (this.pendingBytes > MAX_ASSISTANT_TEXT_BYTES + MAX_BROWSER_TOOL_CALLS * MAX_TEXT_BYTES) {
          this.pendingOverflow = true;
          this.unavailableReason = 'Browser presentation pending buffer exceeded its finite limit';
          this.internalAgent.abort();
          throw new BrowserPresentationError('buffer');
        }
        this.pendingItems.push(notification);
        return;
      }
    }
    for (const listener of this.notificationListeners) {
      if (!this.agentOptions.presentationValidator) listener(notification);
      else { try { listener(notification); } catch { /* observer cannot roll back durable publication */ } }
    }
    for (const event of mapBrowserNotificationToUiEvents(notification)) this.emit(event, notification);
  }

  subscribeNotifications(listener: (notification: AppServerNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  private emit(event: SseStreamEvent, notification?: AppServerNotification): void {
    for (const listener of this.listeners) {
      if (!this.agentOptions.presentationValidator) listener(event, notification);
      else { try { listener(event, notification); } catch { /* continue delivering to other observers */ } }
    }
  }

  subscribe(listener: BrowserAppServerEventSink): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Rehydrate visible chat through Workstation's ordinary thread-history mapper. */
  historyThread(): v2.Thread {
    if (this.unavailableReason) throw this.presentationGated
      ? this.unavailablePresentationError() : new Error(this.unavailableReason);
    if (this.activeTurn) throw this.presentationGated
      ? new BrowserPresentationError('busy') : new Error('Browser Pi history unavailable during an active turn');
    let thread: v2.Thread;
    try {
      thread = projectPiHistory(this.projectId, this.threadId, this.model.provider,
        this.model.id, this.internalAgent.state.messages, this.interruptedTurnIds, this.failedTurns);
    } catch (error) {
      if (this.agentOptions.presentationValidator) throw new BrowserPresentationError('incomplete');
      throw error;
    }
    if (!this.agentOptions.presentationValidator) return thread;
    return { ...thread, turns: thread.turns.map(turn => this.validatedTurns.has(turn.id) ? turn : {
      ...turn, status: 'failed' as const, items: turn.items.filter(item => item.type === 'userMessage'),
      error: { message: this.failedTurns[turn.id] === 'rejected'
        ? 'Browser presentation rejected' : this.failedTurns[turn.id] === 'model-pass-limit'
          ? 'Browser local model pass limit reached' : this.failedTurns[turn.id] === 'context-overflow'
            ? 'Browser model context capacity exceeded' : 'Browser presentation incomplete', codexErrorInfo: null,
        additionalDetails: this.failedTurns[turn.id] === 'rejected'
          ? 'browserPresentation:rejected' : this.failedTurns[turn.id] === 'model-pass-limit'
            ? 'browserModelPassLimit' : this.failedTurns[turn.id] === 'context-overflow'
              ? 'browserContextOverflow' : 'browserPresentation:incomplete', misalignment: null },
    }) };
  }

  /** Same SSE wire events parsed by useChat's existing eventsource-parser and reducer. */
  stream(request: StreamRequestBody, signal?: AbortSignal): Response {
    const encoder = new TextEncoder();
    const self = this;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        let finished = false;
        const unsubscribe = self.subscribe(event => {
          if (finished) return;
          controller.enqueue(encoder.encode(`event: ${event.event}\ndata: ${JSON.stringify(event.payload)}\n\n`));
        });
        const abort = () => { if (self.activeTurn) self.stop({ threadId: self.threadId }); };
        signal?.addEventListener('abort', abort, { once: true });
        void self.send(request, signal).catch(error => {
          if (!finished) controller.error(error);
        }).finally(() => {
          finished = true;
          unsubscribe(); signal?.removeEventListener('abort', abort);
          try { controller.close(); } catch { /* already errored */ }
        });
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }

  private item(method: typeof SERVER_METHOD.itemStarted | typeof SERVER_METHOD.itemCompleted,
    turnId: string, item: v2.ThreadItem): void {
    if (method === SERVER_METHOD.itemStarted) {
      this.notification({ method: SERVER_METHOD.itemStarted, params: {
        threadId: this.threadId, turnId, item, startedAtMs: Date.now(),
      } });
    } else {
      this.notification({ method: SERVER_METHOD.itemCompleted, params: {
        threadId: this.threadId, turnId, item, completedAtMs: Date.now(),
      } });
    }
  }

  private async handle(event: AgentEvent, turnId: string, toolItems: Map<string, Extract<v2.ThreadItem, { type: 'mcpToolCall' }>>,
    assistantId: string, output: { deltaBytes: number; completedBytes: number;
      toolStarts: number; exceeded: boolean }): Promise<void> {
    if (output.exceeded) return;
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      output.deltaBytes += textEncoder.encode(event.assistantMessageEvent.delta).byteLength;
      if (output.deltaBytes > MAX_ASSISTANT_TEXT_BYTES) {
        output.exceeded = true;
        this.unavailableReason = 'Browser Pi session exceeded assistant output limit; reload';
        this.internalAgent.abort();
        if (this.agentOptions.presentationValidator) throw new BrowserPresentationError('buffer');
        throw new Error('Browser assistant output exceeds limit');
      }
      this.notification({ method: SERVER_METHOD.agentMessageDelta, params: {
        threadId: this.threadId, turnId, itemId: assistantId, delta: event.assistantMessageEvent.delta,
      } });
    } else if (event.type === 'tool_execution_start') {
      output.toolStarts++;
      let argsBytes: number;
      try { argsBytes = textEncoder.encode(JSON.stringify(event.args) ?? '').byteLength; }
      catch { argsBytes = MAX_TEXT_BYTES + 1; }
      if (output.toolStarts > MAX_BROWSER_TOOL_CALLS || argsBytes > MAX_TEXT_BYTES ||
          event.toolCallId.length > 160 || event.toolName.length > 160) {
        // Pi emits this event *before* beforeToolCall validation. Do not place
        // unbounded model-generated arguments on Workstation's SSE/UI wire.
        output.exceeded = true;
        this.unavailableReason = 'Browser Pi session exceeded browser event limit; reload';
        this.internalAgent.abort();
        if (this.agentOptions.presentationValidator) throw new BrowserPresentationError('buffer');
        throw new Error('Browser tool event exceeds limit');
      }
      const item: Extract<v2.ThreadItem, { type: 'mcpToolCall' }> = {
        type: 'mcpToolCall', id: `pi-tool-${turnId}-${output.toolStarts}`,
        server: 'browser-project', tool: event.toolName,
        status: 'inProgress', arguments: event.args, appContext: null, mcpAppUi: null,
        pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: null,
      };
      toolItems.set(event.toolCallId, item);
      this.item(SERVER_METHOD.itemStarted, turnId, item);
    } else if (event.type === 'tool_execution_end') {
      const started = toolItems.get(event.toolCallId);
      if (!started) throw new Error('Pi completed an unknown browser tool call');
      const item: Extract<v2.ThreadItem, { type: 'mcpToolCall' }> = {
        ...started, status: event.isError ? 'failed' : 'completed', durationMs: event.durationMs ?? null,
        result: event.isError ? null : {
          content: event.result.content, structuredContent: event.result.structuredContent ?? null, _meta: null,
        }, error: event.isError ? { message: event.result.content.map((part: { type: string; text?: string }) =>
          part.type === 'text' ? part.text ?? '' : '').join('\n') } : null,
      };
      toolItems.set(event.toolCallId, item);
      this.item(SERVER_METHOD.itemCompleted, turnId, item);
    } else if (event.type === 'message_end' && event.message.role === 'assistant') {
      const answer = event.message.content.filter(part => part.type === 'text').map(part => part.text).join('');
      output.completedBytes += textEncoder.encode(answer).byteLength;
      if (output.completedBytes > MAX_ASSISTANT_TEXT_BYTES) {
        output.exceeded = true;
        this.unavailableReason = 'Browser Pi session exceeded assistant output limit; reload';
        this.internalAgent.abort();
        if (this.agentOptions.presentationValidator) throw new BrowserPresentationError('buffer');
        throw new Error('Browser assistant output exceeds limit');
      }
      if (answer && (!this.agentOptions.presentationValidator || event.message.stopReason === 'stop'))
        this.item(SERVER_METHOD.itemCompleted, turnId, {
        type: 'agentMessage', id: assistantId, text: answer, phase: 'final_answer',
        memoryCitation: null, delivery: null, questions: null,
        });
    }
  }

  /** No Agent.prompt, synthetic user, tool execution, or publication in this isolated pass. */
  private async correctFinalOnly(journal: AgentMessage[], category: PresentationCorrectionCategory,
    signal: AbortSignal, deadline: Promise<never>, interrupted: Promise<never>): Promise<AgentMessage> {
    const lastResult = journal[journal.length - 1];
    if (!this.correctionEnabled || lastResult?.role !== 'toolResult' || lastResult.isError ||
        !this.knownDurableDigest) throw new BrowserPresentationError('rejected');
    // A successful write promise alone is not proof that this is the tool
    // result in the committed journal. Compare exact durable bytes before
    // using the result for another model pass.
    const durable = await Promise.race([this.readTranscript(), deadline, interrupted]);
    if (!durable || durable.revision !== this.revision ||
        transcriptDigest(durable) !== this.knownDurableDigest ||
        JSON.stringify(durable.messages) !== JSON.stringify(journal))
      throw new BrowserPresentationError('storage-unavailable');
    if (++this.modelCalls > 8) throw new BrowserModelPassLimitError('Browser model pass budget reached');
    const instruction = `\nFinal-only correction category: ${category}. Use only verified tool results. Do not call tools. Make no unverified numeric or unit claims.`;
    const prompt = this.agentOptions.systemPrompt + instruction;
    const contextMessages = this.modelMessages(journal, prompt, []);
    let bounded: AgentMessage[];
    try { bounded = boundBrowserModelContext(contextMessages, {
      contextWindow: this.agentOptions.model.contextWindow, maxTokens: this.agentOptions.model.maxTokens,
      systemPrompt: prompt, tools: [] }); }
    catch (error) { if (error instanceof BrowserContextOverflowError) throw error;
      throw new BrowserPresentationError('incomplete'); }
    const correctionAbort = new AbortController();
    const abort = () => correctionAbort.abort();
    signal.addEventListener('abort', abort, { once: true });
    try {
      const stream = await Promise.race([Promise.resolve(this.agentOptions.streamFn(this.agentOptions.model,
        normalizeContext({ messages: bounded as Message[] }),
        { signal: correctionAbort.signal, toolChoice: 'none' })), deadline, interrupted]);
      const consume = async () => {
        let deltaBytes = 0;
        for await (const event of stream) {
          const content = event.type === 'done' ? event.message.content :
            event.type === 'error' ? event.error.content : event.partial.content;
          if (event.type.startsWith('toolcall_') || content.some(part => part.type === 'toolCall'))
            throw new BrowserPresentationError('rejected');
          if (event.type === 'text_delta' || event.type === 'thinking_delta') {
            deltaBytes += textEncoder.encode(event.delta).byteLength;
          }
          // A provider can supply a complete reasoning part without deltas,
          // or replace a large partial before the final result is read.
          if (deltaBytes > MAX_ASSISTANT_TEXT_BYTES ||
              textEncoder.encode(JSON.stringify(content)).byteLength > MAX_ASSISTANT_TEXT_BYTES ||
              ((event.type === 'text_end' || event.type === 'thinking_end') &&
                textEncoder.encode(event.content).byteLength > MAX_ASSISTANT_TEXT_BYTES))
            throw new BrowserPresentationError('buffer');
        }
        return stream.result();
      };
      const answer = await Promise.race([consume(), deadline, interrupted]);
      if (signal.aborted) throw new BrowserPresentationError('timeout');
      if (answer.stopReason !== 'stop' ||
          !answer.content.some(part => part.type === 'text' && !!part.text.trim()))
        throw new BrowserPresentationError('rejected');
      if (textEncoder.encode(JSON.stringify(answer.content)).byteLength > MAX_ASSISTANT_TEXT_BYTES)
        throw new BrowserPresentationError('buffer');
      return answer;
    } finally { correctionAbort.abort(); signal.removeEventListener('abort', abort); }
  }

  async send(request: StreamRequestBody, signal?: AbortSignal): Promise<string> {
    if (this.unavailableReason) throw this.presentationGated
      ? this.unavailablePresentationError() : new Error(this.unavailableReason);
    if (this.agentOptions.presentationValidator && this.unverifiedHistory)
      throw new BrowserPresentationError('incomplete');
    if (signal?.aborted) throw new DOMException('Browser turn aborted', 'AbortError');
    if (this.activeTurn) throw this.agentOptions.presentationValidator
      ? new BrowserPresentationError('busy') : new Error('Browser thread already has an active turn');
    if (request.threadId && request.threadId !== this.threadId)
      throw new Error('Browser thread ID does not match project session');
    if (request.workspacePath !== `browser-project:${this.projectId}`)
      throw new Error('Browser workspace capability unavailable for this path');
    if (request.attachments?.length || request.skills?.length || request.customEndpoint || request.customApiKey ||
        request.system)
      throw new Error('Browser session capability unavailable: attachments, native skills or hosted configuration');
    if (typeof request.message !== 'string' || !request.message.trim() ||
        textEncoder.encode(request.message).byteLength > MAX_TEXT_BYTES)
      throw new Error('Invalid or oversized browser message');
    if (this.sentTurns >= this.maxTurns) throw new Error('Browser session turn limit reached');
    const validatedRequest = { ...request, message: request.message };
    const onAbort = () => {
      if (this.activeTurn) this.stop({ threadId: this.threadId });
    };
    if (this.agentOptions.presentationValidator) signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (this.storage) {
      try {
        return await this.runStorageExclusive(async () => {
          let readTimer: ReturnType<typeof setTimeout> | undefined;
          const persisted = this.presentationGated ? await Promise.race([
            this.readTranscript(),
            new Promise<never>((_, reject) => {
              readTimer = setTimeout(() => reject(new BrowserPresentationError('storage-unavailable')),
                this.timeoutMs);
            }),
          ]).finally(() => { if (readTimer) clearTimeout(readTimer); }) :
            await this.readTranscript();
          // The HTTP stream may be stopped while IndexedDB is opening or reading.
          // Never start model inference or invoke tools after that cancellation.
          if (signal?.aborted) throw new DOMException('Browser turn aborted', 'AbortError');
          if (this.agentOptions.presentationValidator &&
              ((persisted?.revision ?? 0) !== this.revision ||
                (persisted ? transcriptDigest(persisted) : null) !== this.knownDurableDigest))
            throw new BrowserPresentationError('incomplete');
          if ((persisted?.revision ?? 0) !== this.revision)
            throw new Error('Browser Pi transcript changed in another tab; reload before sending');
          return this.performTurn(validatedRequest);
        });
      } catch (error) {
        if (signal?.aborted || error instanceof DOMException && error.name === 'AbortError')
          throw new DOMException('Browser turn aborted', 'AbortError');
        if (error instanceof BrowserPresentationError) throw error;
        if (this.agentOptions.presentationValidator && error instanceof Error &&
            (error.message === 'Browser Pi thread is active in another tab' ||
              error.message === 'Browser Pi cross-tab lock capability unavailable' ||
              error.message === 'Browser Pi transcript changed in another tab; reload before sending'))
          throw new BrowserPresentationError('busy');
        if (this.agentOptions.presentationValidator)
          throw new BrowserPresentationError('storage-unavailable');
        if (error instanceof Error && (error.message === 'Browser Pi thread is active in another tab' ||
            error.message === 'Browser Pi transcript changed in another tab; reload before sending' ||
            error.message === 'Browser Pi cross-tab lock capability unavailable' ||
            error.message === 'Browser conversation exceeds finite capacity; start a new thread')) throw error;
        throw new Error('Browser conversation storage unavailable; reload before sending');
      }
      }
      return this.performTurn(validatedRequest);
    } finally {
      if (this.agentOptions.presentationValidator) signal?.removeEventListener('abort', onAbort);
    }
  }

  private async performTurn(request: StreamRequestBody & { message: string }): Promise<string> {
    if (this.activeTurn) throw new Error('Browser thread already has an active turn');
    // History reconstruction keys turns by the Pi user-message index. Use that
    // same stable ID on the live app-server wire, including after IDB restore.
    const agent = this.internalAgent;
    const priorMessages = agent.state.messages.slice();
    const startedAt = Date.now();
    const update = declaration(getCurrentTools(priorMessages), agent.state.tools, startedAt);
    const userIndex = priorMessages.length + (update ? 1 : 0);
    const turnId = `pi-turn-${userIndex}`;
    const expected = JSON.stringify(update);
    const checkPrompt = (messages: AgentMessage[]) => {
      const user = messages[userIndex];
      if ((update && JSON.stringify(messages[userIndex - 1]) !== expected) ||
          user?.role !== 'user' || (typeof user.content === 'string' ? user.content !== request.message :
            user.content.length !== 1 || user.content[0].type !== 'text' || user.content[0].text !== request.message) ||
          messages.slice(userIndex + 1).some(message => message.role === 'system' || message.role === 'user'))
        throw new BrowserPresentationError('incomplete');
    };
    const assistantId = crypto.randomUUID();
    this.activeTurn = turnId;
    this.checkPrompt = checkPrompt;
    this.pendingOverflow = false;
    this.pendingBytes = 0;
    this.pendingItems = [];
    this.stoppedTurn = null;
    const interrupted = new Promise<never>((_, reject) => {
      this.cancelActiveTurn = () => reject(new DOMException('Browser turn aborted', 'AbortError'));
    });
    this.sentTurns++;
    this.modelCalls = 0;
    this.modelPassLimitReached = false;
    this.contextOverflowReached = false;
    this.toolCalls = 0;
    const turn: v2.Turn = { id: turnId, items: [], itemsView: 'full', status: 'inProgress',
      error: null, startedAt: startedAt / 1000, completedAt: null, durationMs: null };
    this.emit({ event: 'thread', payload: { threadId: this.threadId } });
    this.emit({ event: 'turn', payload: { threadId: this.threadId, turnId, status: 'inProgress' } });
    this.notification({ method: SERVER_METHOD.turnStarted, params: { threadId: this.threadId, turn } });
    const user: v2.ThreadItem = { type: 'userMessage', id: request.clientUserMessageId ?? crypto.randomUUID(),
      clientId: request.clientUserMessageId ?? null, content: [{ type: 'text', text: request.message, text_elements: [] }] };
    this.item(SERVER_METHOD.itemCompleted, turnId, user);
    const toolItems = new Map<string, Extract<v2.ThreadItem, { type: 'mcpToolCall' }>>();
    const output = { deltaBytes: 0, completedBytes: 0, toolStarts: 0, exceeded: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    let saving = false;
    const writeAbort = new AbortController();
    if (this.agentOptions.presentationValidator) this.activeWriteAbort = writeAbort;
    const priorRevision = this.revision;
    const interruptedTurnIds = [...this.interruptedTurnIds, turnId];
    const completedTools: Array<{ item: Extract<v2.ThreadItem, { type: 'mcpToolCall' }>;
      toolCallId: string }> = [];
    let journalMessages: AgentMessage[] = [];
    let correctionAttempt: NonNullable<BrowserPiTranscript['presentationCorrections']>[string] | undefined;
    let projectedTurn: v2.Turn | undefined;
    let journalWrites: Promise<void> = Promise.resolve();
    const snapshot = (): AgentMessage[] => {
      const timestamp = startedAt;
      const messages: AgentMessage[] = [...priorMessages, ...(update ? [update] : []),
        { role: 'user', content: request.message, timestamp }];
      for (const { item: tool, toolCallId } of completedTools) {
        messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: toolCallId,
          name: tool.tool, arguments: tool.arguments }], api: agent.state.model.api,
          provider: agent.state.model.provider, model: agent.state.model.id,
          stopReason: 'toolUse', timestamp: Date.now(),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
            totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0,
              cacheWrite: 0, total: 0 } } } as AgentMessage);
        messages.push({ role: 'toolResult', toolCallId, toolName: tool.tool,
          content: tool.status === 'failed' ? [{ type: 'text', text: 'Browser tool failed' }] :
            tool.result!.content as unknown as Extract<AgentMessage, { role: 'toolResult' }>['content'],
          isError: tool.status === 'failed', timestamp: Date.now() } as AgentMessage);
      }
      return messages;
    };
    const queueJournal = (): Promise<void> => {
      const messages = snapshot();
      if (!this.storage) { journalMessages = messages; return Promise.resolve(); }
      journalWrites = journalWrites.then(async () => {
        projectPiHistory(this.projectId, this.threadId, agent.state.model.provider,
          agent.state.model.id, messages, interruptedTurnIds, this.failedTurns);
        const next: BrowserPiTranscript = { version: 1, projectId: this.projectId,
          threadId: this.threadId, revision: this.revision + 1, messages, interruptedTurnIds,
          failedTurns: this.failedTurns,
          ...(this.agentOptions.presentationValidator ? { presentationRuns: this.presentationRuns,
            presentationPriorRevisions: this.presentationPriorRevisions,
            presentationCorrections: this.#presentationCorrections } : {}) };
        await this.writeTranscript(next, writeAbort.signal);
        this.revision = next.revision;
        journalMessages = messages;
      }).catch(error => {
        // An aborted IndexedDB transaction is terminal and has not written.
        // Stop can cancel a journal without making the entire session ambiguous.
        if (this.presentationGated && this.stoppedTurn === turnId &&
            error instanceof Error && error.name === 'AbortError') throw error;
        saving = true;
        this.unavailableReason = 'Browser conversation storage unavailable; reload before sending';
        agent.abort();
        throw new Error(this.unavailableReason);
      });
      return journalWrites;
    };
    const unsubscribe = agent.subscribe(async event => {
      if (expired || this.stoppedTurn === turnId || agent !== this.internalAgent) return;
      await this.handle(event, turnId, toolItems, assistantId, output);
      if (event.type === 'tool_execution_end') {
        const completed = toolItems.get(event.toolCallId);
        if (completed && (completed.status === 'completed' || completed.status === 'failed')) {
          completedTools.push({ item: completed, toolCallId: event.toolCallId });
          await queueJournal();
        }
      }
    });
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        writeAbort.abort();
        this.unavailableReason = 'Browser Pi session expired after an unresponsive model; reload';
        this.internalAgent.abort();
        reject(new Error('Browser model did not settle before the finite deadline'));
      }, this.timeoutMs);
    });
    try {
      await Promise.race([queueJournal(), deadline, interrupted]);
      if (expired) throw new Error('Browser model did not settle before the finite deadline');
      const prompt = update ? agent.prompt([update,
        { role: 'user', content: request.message, timestamp: startedAt }]) : agent.prompt(request.message);
      await Promise.race([prompt, deadline, interrupted]);
      checkPrompt(agent.state.messages);
      if (this.stoppedTurn === turnId) throw new DOMException('Browser turn aborted', 'AbortError');
      if (this.pendingOverflow) throw new BrowserPresentationError('buffer');
      if (this.agentOptions.presentationValidator && output.exceeded)
        throw new BrowserPresentationError('buffer');
      if (this.modelPassLimitReached) throw new BrowserModelPassLimitError('Browser model pass budget reached');
      if (this.contextOverflowReached) throw new BrowserContextOverflowError();
      const finalAssistant = [...agent.state.messages].reverse()
        .find(message => message.role === 'assistant');
      if (completedTools.length && finalAssistant?.role === 'assistant' &&
          finalAssistant.stopReason !== 'stop')
        throw new Error('Browser model did not finish after a completed tool');
      if (!finalAssistant || finalAssistant.role !== 'assistant' ||
          (finalAssistant.stopReason !== 'error' && finalAssistant.stopReason !== 'aborted' &&
            (finalAssistant.stopReason !== 'stop' ||
              !finalAssistant.content.some(part => part.type === 'text' && !!part.text.trim()))))
        throw new Error('Browser model did not provide a final answer');
      await Promise.race([journalWrites, deadline, interrupted]);
      if (output.exceeded) throw this.agentOptions.presentationValidator
        ? new BrowserPresentationError('buffer') : new Error('Browser assistant output exceeds limit');
      if (this.storage) {
        if (completedTools.length && !this.agentOptions.presentationValidator) {
          // Keep the ungated seal and final projection order from the original session.
          const failedTurns = { ...this.failedTurns, [turnId]: 'storage' as const };
          const sealed: BrowserPiTranscript = { version: 1, projectId: this.projectId,
            threadId: this.threadId, revision: this.revision + 1,
            messages: journalMessages, interruptedTurnIds: this.interruptedTurnIds, failedTurns };
          await Promise.race([this.storage.compareAndSwap(sealed, this.revision), deadline, interrupted]);
          this.revision = sealed.revision;
          this.failedTurns = failedTurns;
        }
        const finalFailures = { ...this.failedTurns };
        delete finalFailures[turnId];
        const next: BrowserPiTranscript = { version: 1, projectId: this.projectId,
          threadId: this.threadId, revision: this.revision + 1,
          messages: this.internalAgent.state.messages.map(message =>
            message.role === 'assistant' && message.stopReason === 'error'
              ? { ...message, errorMessage: message.errorMessage === 'Browser local model output truncated'
                ? message.errorMessage : 'Browser local model turn failed' } : message),
          interruptedTurnIds: this.interruptedTurnIds, failedTurns: finalFailures,
          ...(this.agentOptions.presentationValidator ? { presentationRuns: {
            ...this.presentationRuns, [turnId]: assistantId }, presentationPriorRevisions: {
            ...this.presentationPriorRevisions, [turnId]: priorRevision },
            presentationCorrections: this.#presentationCorrections } : {}),
        };
        const projected = projectPiHistory(this.projectId, this.threadId, this.model.provider,
          this.model.id, next.messages, next.interruptedTurnIds, next.failedTurns);
        if (this.agentOptions.presentationValidator)
          projectedTurn = projected.turns.find(turn => turn.id === turnId);
        if (this.agentOptions.presentationValidator) {
          const validateNext = () => Promise.race([validatePresentation(this.agentOptions.presentationValidator!,
            presentationCandidate(next, userIndex, next.messages.length,
              assistantId, priorRevision), writeAbort.signal), deadline, interrupted]);
          try { await validateNext(); }
          catch (error) {
            if (!(error instanceof BrowserPresentationError) || error.code !== 'rejected' ||
                !error.correctionCategory || !this.correctionEnabled || !completedTools.length)
              throw error;
            correctionAttempt = { category: error.correctionCategory,
              rejected: finalAssistant as Extract<AgentMessage, { role: 'assistant' }> };
            const correctedFinal = await this.correctFinalOnly(journalMessages, error.correctionCategory,
              writeAbort.signal, deadline, interrupted) as Extract<AgentMessage, { role: 'assistant' }>;
            correctionAttempt = { ...correctionAttempt, corrected: correctedFinal,
              correctedFinalId: assistantId, correctedAtUtc: new Date().toISOString() };
            next.messages = [...journalMessages, correctedFinal];
            next.presentationCorrections = { ...this.#presentationCorrections, [turnId]: correctionAttempt };
            let secondReason = '';
            try {
              await Promise.race([validatePresentation(this.agentOptions.presentationValidator!,
                presentationCandidate(next, userIndex, next.messages.length,
                  assistantId, priorRevision), writeAbort.signal,
                reason => { secondReason = reason; }), deadline, interrupted]);
            } catch (secondFailure) {
              if (secondFailure instanceof BrowserPresentationError && secondFailure.code === 'rejected') {
                const reasonBytes = textEncoder.encode(secondReason);
                const boundedReason = reasonBytes.byteLength <= 8192 ? secondReason :
                  new TextDecoder().decode(reasonBytes.slice(0, 8188));
                correctionAttempt.secondFailure = { category: secondFailure.correctionCategory,
                  reason: boundedReason,
                  ...(reasonBytes.byteLength > 8192 ? { reasonWasTruncated: true as const } : {}),
                  atUtc: new Date().toISOString() };
                throw error;
              }
              throw secondFailure;
            }
            projectedTurn = projectPiHistory(this.projectId, this.threadId, this.model.provider,
              this.model.id, next.messages, next.interruptedTurnIds, next.failedTurns)
              .turns.find(turn => turn.id === turnId);
          }
          if (this.pendingOverflow) throw new BrowserPresentationError('buffer');
        }
        if (completedTools.length && this.agentOptions.presentationValidator) {
          // The final CAS can fail or settle after its deadline. Seal the
          // completed-tool journal as failed *before* attempting that write;
          // a successful final CAS removes this provisional failure marker.
          const failedTurns = { ...this.failedTurns, [turnId]: 'storage' as const };
          const sealed: BrowserPiTranscript = { version: 1, projectId: this.projectId,
            threadId: this.threadId, revision: this.revision + 1,
            messages: journalMessages, interruptedTurnIds: this.interruptedTurnIds, failedTurns,
            presentationRuns: this.presentationRuns,
            presentationPriorRevisions: this.presentationPriorRevisions,
            presentationCorrections: this.#presentationCorrections };
          await this.writeTranscript(sealed, writeAbort.signal);
          this.revision = sealed.revision;
          this.failedTurns = failedTurns;
        }
        next.revision = this.revision + 1;
        // Structural JSON validation alone does not guarantee that the normal
        // Workstation thread-history mapper can restore the model/tool trace.
        // Preserve the last readable CAS revision if Pi produced invalid IDs
        // or unmatched tool results instead of persisting an unreadable thread.
        saving = true;
        if (this.agentOptions.presentationValidator) {
          // Wait for the transaction's own terminal event, then verify the exact durable bytes.
          await this.writeTranscript(next, writeAbort.signal);
          if (expired || this.stoppedTurn === turnId) throw new BrowserPresentationError('storage-unavailable');
          const readback = await Promise.race([this.readTranscript(),
            deadline, interrupted]);
          if (!readback || readback.revision !== next.revision ||
              transcriptDigest(readback) !== transcriptDigest(next))
            throw new BrowserPresentationError('storage-unavailable');
        } else await Promise.race([this.storage.compareAndSwap(next, this.revision), deadline, interrupted]);
        this.revision = next.revision;
        this.interruptedTurnIds = next.interruptedTurnIds ?? [];
        this.failedTurns = finalFailures;
        if (this.agentOptions.presentationValidator) {
          this.presentationRuns = next.presentationRuns ?? {};
          this.presentationPriorRevisions = next.presentationPriorRevisions ?? {};
          this.#presentationCorrections = next.presentationCorrections ?? {};
          this.validatedTurns.add(turnId);
        }
        // The next turn's provisional journal snapshots in-memory Pi state;
        // it must never reintroduce the raw provider failure we just sanitized.
        this.internalAgent.state.messages = next.messages;
      }
      const last = [...this.internalAgent.state.messages].reverse().find(message => message.role === 'assistant');
      const status = last?.role === 'assistant' && last.stopReason === 'error' ? 'failed' :
        last?.role === 'assistant' && last.stopReason === 'aborted' ? 'interrupted' : 'completed';
      if (timer) { clearTimeout(timer); timer = undefined; }
      if (this.agentOptions.presentationValidator) {
        this.publishing = true;
        try {
          // Publish precisely the durable projection that historyThread will
          // restore, not the richer provisional Pi event objects.
          for (const item of projectedTurn?.items ?? []) {
            if (item.type === 'userMessage') continue;
            if (item.type === 'mcpToolCall') {
              this.item(SERVER_METHOD.itemStarted, turnId, { ...item, status: 'inProgress',
                result: null, error: null, durationMs: null });
            }
            this.item(SERVER_METHOD.itemCompleted, turnId, item);
          }
        }
        finally { this.publishing = false; this.pendingItems = []; this.pendingBytes = 0; }
      }
      this.notification({ method: SERVER_METHOD.turnCompleted, params: { threadId: this.threadId,
        turn: { ...turn, status,
          error: status === 'failed' ? { message: last?.role === 'assistant' &&
            last.errorMessage === 'Browser local model output truncated'
            ? 'Browser local model output truncated' : 'Browser local model turn failed',
            codexErrorInfo: last?.role === 'assistant' && last.errorMessage === 'Browser local model output truncated'
              ? 'other' : null,
            additionalDetails: last?.role === 'assistant' && last.errorMessage === 'Browser local model output truncated'
              ? 'browserModelTruncated' : null, misalignment: null } : null,
          completedAt: Date.now() / 1000, durationMs: Date.now() - startedAt },
      } });
      return turnId;
    } catch (failure) {
      this.pendingItems = [];
      this.pendingBytes = 0;
      let cleanStoppedJournal = false;
      if (this.presentationGated && this.stoppedTurn === turnId && !expired && !saving) {
        try {
          await journalWrites.catch(error => {
            if (!(error instanceof Error) || error.name !== 'AbortError') throw error;
          });
          // The transaction's terminal abort guarantees no half-write. Still
          // compare the exact durable revision before making this tab usable.
          let readTimer: ReturnType<typeof setTimeout> | undefined;
          let persisted: BrowserPiTranscript | null;
          try {
            persisted = await Promise.race([this.readTranscript(),
              new Promise<never>((_, reject) => {
                readTimer = setTimeout(() => reject(new BrowserPresentationError('storage-unavailable')),
                  TERMINAL_EVENT_GRACE_MS);
              })]);
          } finally { if (readTimer) clearTimeout(readTimer); }
          if ((persisted?.revision ?? 0) !== this.revision ||
              (persisted ? transcriptDigest(persisted) : null) !== this.knownDurableDigest)
            throw new BrowserPresentationError('storage-unavailable');
          const replacement = this.newAgent();
          replacement.state.messages = persisted?.messages ?? priorMessages;
          this.internalAgent = replacement;
          this.interruptedTurnIds = persisted?.interruptedTurnIds ?? [];
          this.failedTurns = persisted?.failedTurns ?? {};
          this.#presentationCorrections = persisted?.presentationCorrections ?? {};
          cleanStoppedJournal = true;
        } catch {
          this.unavailableReason = 'Browser conversation storage unavailable; reload before sending';
        }
      }
      const modelFailure = [...agent.state.messages.slice(priorMessages.length)].reverse().find(message =>
        message.role === 'assistant' && message.stopReason === 'error');
      const truncated = modelFailure?.role === 'assistant' &&
        modelFailure.errorMessage === 'Browser local model output truncated' ||
        failure instanceof Error && failure.message === 'Browser local model output truncated';
      const passLimit = failure instanceof BrowserModelPassLimitError;
      const contextOverflow = this.contextOverflowReached || failure instanceof BrowserContextOverflowError;
      const rejected = this.presentationGated && failure instanceof BrowserPresentationError &&
        failure.code === 'rejected';
      if (!cleanStoppedJournal && (expired || this.stoppedTurn === turnId || completedTools.length)) {
        // A provider can ignore abort, a later output can fail validation, or
        // the final save can fail. None may erase earlier committed tool results.
        try {
          let settleTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            if (this.agentOptions.presentationValidator) await journalWrites;
            else await Promise.race([journalWrites, new Promise<never>((_, reject) => {
              settleTimer = setTimeout(() => reject(new Error('Browser journal did not settle')),
                JOURNAL_SETTLE_AFTER_DEADLINE_MS);
            })]);
          } finally { if (settleTimer) clearTimeout(settleTimer); }
          if (this.storage && this.revision === priorRevision)
            throw new Error('Browser journal was not committed');
          if (!expired && this.stoppedTurn !== turnId && !saving && this.storage) {
            // Seal the completed-tool journal as FAILED, not user-interrupted.
            const failedTurns = { ...this.failedTurns,
              [turnId]: rejected ? 'rejected' as const : truncated ? 'truncated' as const :
                passLimit ? 'model-pass-limit' as const :
                contextOverflow ? 'context-overflow' as const : 'failed' as const };
            const next: BrowserPiTranscript = { version: 1, projectId: this.projectId,
              threadId: this.threadId, revision: this.revision + 1, messages: journalMessages,
              interruptedTurnIds: this.interruptedTurnIds, failedTurns,
              ...(this.agentOptions.presentationValidator ? { presentationRuns: this.presentationRuns,
                presentationPriorRevisions: this.presentationPriorRevisions,
                presentationCorrections: { ...this.#presentationCorrections,
                  ...(correctionAttempt ? { [turnId]: correctionAttempt } : {}) } } : {}) };
            projectPiHistory(this.projectId, this.threadId, agent.state.model.provider,
              agent.state.model.id, next.messages, next.interruptedTurnIds, next.failedTurns);
            await this.writeTranscript(next, writeAbort.signal);
            this.revision = next.revision;
            this.failedTurns = failedTurns;
            if (this.agentOptions.presentationValidator)
              this.#presentationCorrections = next.presentationCorrections ?? {};
          }
          if (!expired && this.stoppedTurn !== turnId && !saving && !this.storage)
            this.failedTurns = { ...this.failedTurns, [turnId]: rejected ? 'rejected' :
              truncated ? 'truncated' :
              passLimit ? 'model-pass-limit' : contextOverflow ? 'context-overflow' : 'failed' };
          const replacement = this.newAgent();
          replacement.state.messages = journalMessages;
          this.internalAgent = replacement;
          if ((expired || this.stoppedTurn === turnId || saving) && !this.failedTurns[turnId])
            this.interruptedTurnIds = interruptedTurnIds;
          // An ambiguous final CAS may yet write after this function returns.
          // Do not start another turn until reload can revalidate durable state.
          this.unavailableReason = saving
            ? 'Browser conversation storage unavailable; reload before sending' : null;
        } catch {
          this.unavailableReason = 'Browser conversation storage unavailable; reload before sending';
        }
      } else if (!cleanStoppedJournal && this.storage && this.revision !== priorRevision && !saving) {
        // Failed model/projection turns must not leave a provisional user or
        // partial tool trace that a later reload mistakes for an interruption.
        try {
          await journalWrites;
          const previous: BrowserPiTranscript = { version: 1, projectId: this.projectId,
            threadId: this.threadId, revision: this.revision + 1,
            messages: rejected ? journalMessages : priorMessages,
            interruptedTurnIds: this.interruptedTurnIds,
            failedTurns: rejected ? { ...this.failedTurns, [turnId]: 'rejected' } : this.failedTurns,
            ...(this.agentOptions.presentationValidator ? { presentationRuns: this.presentationRuns,
              presentationPriorRevisions: this.presentationPriorRevisions,
              presentationCorrections: { ...this.#presentationCorrections,
                ...(correctionAttempt ? { [turnId]: correctionAttempt } : {}) } } : {}) };
          await this.writeTranscript(previous, writeAbort.signal);
          this.revision = previous.revision;
          if (this.presentationGated) {
            this.failedTurns = previous.failedTurns ?? {};
            this.#presentationCorrections = previous.presentationCorrections ?? {};
            const replacement = this.newAgent();
            replacement.state.messages = previous.messages;
            this.internalAgent = replacement;
          }
        } catch {
          this.unavailableReason = 'Browser conversation storage unavailable; reload before sending';
        }
      }
      if (this.presentationGated && saving)
        this.unavailableReason = 'Browser conversation storage unavailable; reload before sending';
      if (!expired && this.internalAgent === agent) {
        // A failed CAS or corrupt/oversized transcript leaves Pi's in-memory
        // messages ahead of the durable revision. Never retry from that state.
        this.unavailableReason ??= 'Browser Pi session unavailable after a failed turn; reload';
        agent.abort();
      }
      // If a model ignores abort, its prompt can still be running. If storage
      // failed, its transcript is not durable. Neither case may start a retry.
      const gatedStorageFailure = !!this.agentOptions.presentationValidator && saving;
      this.notification({ method: SERVER_METHOD.turnCompleted, params: { threadId: this.threadId,
        turn: { ...turn, status: !gatedStorageFailure && (expired || this.stoppedTurn === turnId) &&
          !this.failedTurns[turnId] ? 'interrupted' : 'failed',
          error: !gatedStorageFailure && (expired || this.stoppedTurn === turnId) &&
            !this.failedTurns[turnId] ? null : { message: gatedStorageFailure
            ? 'Browser presentation storage-unavailable' : saving && this.failedTurns[turnId]
            ? 'Browser model outcome not recorded; completed tools retained' : saving ? 'Browser conversation could not be saved' :
              truncated ? 'Browser local model output truncated' :
              passLimit ? 'Browser local model pass limit reached' :
              contextOverflow ? 'Browser model context capacity exceeded' :
              failure instanceof BrowserPresentationError ? failure.message : 'Browser local model turn failed',
            codexErrorInfo: truncated ? 'other' : null,
            additionalDetails: gatedStorageFailure ? 'browserPresentation:storage-unavailable' :
              failure instanceof BrowserPresentationError
              ? `browserPresentation:${failure.code}` : truncated ? 'browserModelTruncated' :
              passLimit ? 'browserModelPassLimit' : contextOverflow ? 'browserContextOverflow' : null,
            misalignment: null }, completedAt: Date.now() / 1000,
          durationMs: Date.now() - startedAt },
      } });
      return turnId;
    } finally {
      if (timer) clearTimeout(timer);
      unsubscribe();
      this.activeTurn = null;
      this.checkPrompt = undefined;
      this.stoppedTurn = null;
      this.cancelActiveTurn = null;
      if (this.activeWriteAbort === writeAbort) this.activeWriteAbort = null;
    }
  }

  stop(request: StopRequestBody): void {
    if (request.threadId && request.threadId !== this.threadId) throw new Error('Wrong browser thread');
    if (request.turnId && request.turnId !== this.activeTurn) throw new Error('Wrong browser turn');
    if (!this.activeTurn) throw new Error('No active browser turn');
    this.stoppedTurn = this.activeTurn;
    this.activeWriteAbort?.abort();
    this.internalAgent.abort();
    this.cancelActiveTurn?.();
  }

  /** Stop an abandoned host without allowing another turn on its transcript. */
  dispose(): void {
    if (this.unavailableReason === 'Browser session disposed') return;
    this.unavailableReason = 'Browser session disposed';
    if (this.activeTurn) this.stop({ threadId: this.threadId });
    this.internalAgent.abort();
    this.agentOptions.onDispose?.();
    this.listeners.clear();
    this.notificationListeners.clear();
  }
}
