// A faked native runtime boundary for scoped-resume tests. It models only what
// the app observes: thread status, turn pages, the native queue, the loaded
// list and the shell environment a resumed thread's commands would receive,
// computed from the policy the way the runtime does. It reports variable
// NAMES only; tests assert on names and booleans, never on values.
import type { CodexClient } from '../../src/lib/codex/service';
import { JSONRPCErrorCode, JSONRPCErrorException } from 'json-rpc-2.0';

type Turn = { id: string; status: 'inProgress' | 'completed' | 'interrupted' | 'failed';
  itemsView: 'full'; startedAt: number; completedAt: number | null; error: null; durationMs: null;
  items: Array<Record<string, unknown>> };
export type FakeThread = { id: string; cwd: string; status: 'notLoaded' | 'idle' | 'active'; turns: Turn[];
  /** Whether any client connection is subscribed to the loaded thread (default true). */
  subscribed?: boolean };
export type FakeNativeState = { threads: FakeThread[] };
export type ResumeRecord = { threadId: string; hadPolicy: boolean; inherit: string | null;
  shellNames: string[]; setNames: string[] };

// The runtime's own core allowlist (Unix).
const CORE = ['PATH', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LOGNAME', 'USER'];
const glob = (pattern: string) => new RegExp(`^${pattern.split('*')
  .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');

/** Names a shell would receive under `policy`, from `env` (runtime populate_env). */
export function shellNamesFor(policy: unknown, env: NodeJS.ProcessEnv): string[] {
  const p = (policy && typeof policy === 'object' ? policy : {}) as { inherit?: string;
    ignore_default_excludes?: boolean; exclude?: string[]; set?: Record<string, string> };
  const inherit = p.inherit ?? 'all';
  let names = Object.keys(env).filter(name => env[name] !== undefined);
  if (inherit === 'none') names = [];
  if (inherit === 'core') names = names.filter(name => CORE.some(core => core.toLowerCase() === name.toLowerCase()));
  if (p.ignore_default_excludes === false) names = names.filter(name => !/KEY|SECRET|TOKEN/i.test(name));
  for (const pattern of p.exclude ?? []) names = names.filter(name => !glob(pattern).test(name));
  return [...new Set([...names, ...Object.keys(p.set ?? {})])].sort();
}

/** A long turn the runtime was stopped in the middle of: hundreds of items. */
export function interruptedLongTurn(id: string, startedAt: number): Turn {
  const items: Array<Record<string, unknown>> = [{ type: 'userMessage', id: `${id}-user`,
    content: [{ type: 'text', text: 'long running work' }] }];
  for (let i = 0; i < 260; i++) {
    items.push(i % 4 === 0
      ? { type: 'commandExecution', id: `${id}-cmd-${i}`, processId: null, status: 'completed', exitCode: 0,
        aggregatedOutput: '' }
      : { type: 'agentMessage', id: `${id}-msg-${i}`, text: '' });
  }
  return { id, status: 'interrupted', itemsView: 'full', startedAt, completedAt: null, error: null,
    durationMs: null, items };
}

export function createFakeNative(state: FakeNativeState, options: {
  env?: NodeJS.ProcessEnv;
  /** Loaded-list reads that fail before one succeeds (a transient read). */
  loadedListFailures?: number;
  /** The runtime unloads the thread after it was read as loaded and before
   * the resume arrives (idle eviction of a thread with no subscribers). */
  unloadBeforeResume?: boolean;
  /** Runs after each resume call returns or is refused, before the next call:
   * a thread going idle, losing its subscriber, or the runtime restarting. */
  afterResume?: (thread: FakeThread, attempt: number) => void;
  save?: () => void;
} = {}) {
  const resumes: ResumeRecord[] = [];
  const starts: Array<{ threadId: string; clientUserMessageId?: string }> = [];
  const refusedStarts: string[] = [];
  let resumeAttempts = 0;
  let loadedListFailures = options.loadedListFailures ?? 0;
  const find = (threadId: string) => {
    const thread = state.threads.find(item => item.id === threadId);
    if (!thread) throw Object.assign(new Error(`thread not found: ${threadId}`), { code: -32600 });
    return thread;
  };
  const shell = (thread: FakeThread) => ({ id: thread.id, cwd: thread.cwd, path: null, ephemeral: false,
    parentThreadId: null, status: thread.status === 'active' ? { type: 'active', activeFlags: [] }
      : { type: thread.status }, turns: [] });
  // Each fixture instance represents one initialized native connection. A
  // restart creates another instance; pinned calls cannot reconnect in place.
  const generation = 1;
  const assertGeneration = (expected?: number) => {
    if (expected !== undefined && expected !== generation) throw new Error('Native connection changed');
  };
  const client = {
    connectedRuntimeGeneration: () => generation,
    subscribe: () => () => {},
    configRead: async () => ({ config: {}, origins: {}, layers: null }),
    onDisconnect: () => () => {},
    onAuthInvalidated: () => () => {},
    threadRead: async ({ threadId }: { threadId: string }, expected?: number) => {
      assertGeneration(expected);
      return { thread: shell(find(threadId)) };
    },
    threadTurnsList: async ({ threadId, limit, cursor }: { threadId: string; limit: number; cursor?: string },
      expected?: number) => {
      assertGeneration(expected);
      const newestFirst = [...find(threadId).turns].reverse();
      const start = cursor ? Number(cursor) : 0;
      const data = newestFirst.slice(start, start + limit);
      return { data, nextCursor: start + limit < newestFirst.length ? String(start + limit) : null };
    },
    threadQueueList: async (_params: unknown, expected?: number) => {
      assertGeneration(expected);
      return { data: [], nextCursor: null };
    },
    threadLoadedList: async (_params: unknown, expected?: number) => {
      assertGeneration(expected);
      if (loadedListFailures > 0) { loadedListFailures--; throw new Error('native loaded list unavailable'); }
      return { data: state.threads.filter(thread => thread.status !== 'notLoaded').map(thread => thread.id),
        nextCursor: null };
    },
    resumeThread: async (threadId: string, _provider: unknown, _model: unknown, _cwd: unknown,
      config?: Record<string, unknown> | null, _base?: unknown, _developer?: unknown, _roots?: unknown,
      dispatch?: Parameters<CodexClient['resumeThread']>[8]) => {
      assertGeneration(dispatch?.generation);
      dispatch?.beforeDispatch();
      const thread = find(threadId);
      const attempt = ++resumeAttempts;
      try {
        const policy = config?.shell_environment_policy;
        if (options.unloadBeforeResume && thread.status !== 'notLoaded') thread.status = 'notLoaded';
        // thread_processor.rs:4404-4419: a config override on an idle loaded
        // thread with no subscribers tears it down and loads it again with
        // this resume's config, exactly like a thread that was not loaded.
        if (thread.status === 'idle' && thread.subscribed === false && config && Object.keys(config).length) {
          thread.status = 'notLoaded';
        }
        if (thread.status !== 'notLoaded') {
          // thread_processor.rs:4442 and 4463: a still-loaded thread refuses a
          // policy and keeps its live environment.
          if (policy && thread.status === 'active') {
            throw new JSONRPCErrorException('cannot update shell environment policy of an active thread',
              JSONRPCErrorCode.InvalidRequest);
          }
          if (policy) throw new JSONRPCErrorException('loaded thread may only rotate existing shell environment values',
            JSONRPCErrorCode.InvalidRequest);
          return threadId;
        }
        thread.status = 'idle';
        thread.subscribed = true;
        const set = (policy as { set?: Record<string, string> } | undefined)?.set ?? {};
        resumes.push({ threadId, hadPolicy: !!policy,
          inherit: (policy as { inherit?: string } | undefined)?.inherit ?? null,
          shellNames: shellNamesFor(policy, options.env ?? process.env), setNames: Object.keys(set).sort() });
        options.save?.();
        return threadId;
      } finally {
        options.afterResume?.(thread, attempt);
      }
    },
    startTurn: async (params: { threadId: string; message: string; clientUserMessageId?: string },
      expected?: number, beforeDispatch?: () => void) => {
      assertGeneration(expected);
      beforeDispatch?.();
      const thread = find(params.threadId);
      // turn_processor.rs:373-386: turn/start uses only a loaded thread; it
      // never loads one.
      if (thread.status === 'notLoaded') {
        refusedStarts.push(params.threadId);
        throw new Error(`thread not found: ${params.threadId}`);
      }
      starts.push({ threadId: params.threadId, clientUserMessageId: params.clientUserMessageId });
      const now = Math.floor(Date.now() / 1000);
      const turn: Turn = { id: `turn-${thread.turns.length + 1}`, status: 'completed', itemsView: 'full',
        startedAt: now, completedAt: now, error: null, durationMs: null,
        items: [{ type: 'userMessage', id: `user-${thread.turns.length + 1}`,
          ...(params.clientUserMessageId ? { clientId: params.clientUserMessageId } : {}),
          content: [{ type: 'text', text: params.message }] }] };
      thread.turns.push(turn);
      options.save?.();
      return { id: turn.id, status: 'inProgress', items: [], error: null };
    },
  } as unknown as CodexClient;
  return { client, resumes, starts, refusedStarts, resumeAttempts: () => resumeAttempts };
}
