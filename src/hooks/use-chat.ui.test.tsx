import { WindowsSetupContext } from '../contexts/WindowsSetupContext';
import { WindowsSandboxAdvisory } from '../components/WindowsNativeToolsSetupNotice';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { rememberRuntimeRestartContinuation, forgetRuntimeRestartContinuation, hasRuntimeRestartContinuation, textContent, useChat } from './use-chat';
import type { BrowserProjectSession } from '../browser-project/host';
import { mapLiveChatNotification } from '@/lib/codex/event-mapper';
import { SERVER_METHOD } from '@/lib/codex/protocol';
import { playSound } from '@/utils/sounds';

const telemetryMocks = vi.hoisted(() => ({
  trackMessageSent: vi.fn(),
  trackResponseReceived: vi.fn(),
  trackResponseError: vi.fn(),
  trackResponseStopped: vi.fn(),
  trackFirstSuccessfulInteraction: vi.fn(),
  trackAgentTurnCompleted: vi.fn(),
  trackToolCalled: vi.fn(),
  trackToolCompleted: vi.fn(),
  trackToolFailed: vi.fn(),
}));

const ipcMocks = vi.hoisted(() => ({
  getApiUrl: vi.fn(async (path: string) => `http://localhost${path}`),
  runtime: {
    onRestarting: vi.fn((_listener: () => void) => () => {}),
    onRestarted: vi.fn((_listener: () => void) => () => {}),
  },
  telemetry: {
    track: vi.fn(async () => undefined),
    trackError: vi.fn(async () => undefined),
  },
  isAbsolutePath: (value: string) => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value),
  pathBasename: (value: string) => {
    const parts = value.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? '';
  },
  pathJoin: (...parts: string[]) => parts.filter(Boolean).join('/'),
  pathNormalize: (value: string) => value.replace(/\\/g, '/'),
}));

vi.mock('@/ipc', () => ipcMocks);
vi.mock('../ipc', () => ipcMocks);

vi.mock('@/utils/sounds', () => ({
  playSound: vi.fn(),
}));

vi.mock('@/utils/telemetry', () => telemetryMocks);

vi.mock('@/utils/telemetryContext', () => ({
  setActiveProfile: vi.fn(),
}));

vi.mock('@/utils/userVisibleErrorLog', () => ({
  logUserVisibleError: vi.fn(),
}));

vi.mock('../demo/marketingDemo', () => ({
  applyMarketingDemoScenario: vi.fn(),
  buildMarketingDemoAssistantReply: vi.fn(() => 'Done'),
  createMarketingDemoThread: vi.fn(() => 'marketing-thread'),
  getMarketingDemoScenario: vi.fn(() => null),
  getMarketingDemoTranscript: vi.fn(() => []),
  isMarketingDemoMode: vi.fn(() => false),
  saveMarketingDemoTranscript: vi.fn(),
}));

function sse(event: string, payload: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function streamResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(events.join('')));
        controller.close();
      },
    }),
    { status: 200 },
  );
}

function threadHistoryResponse(threadId: string): Response {
  return new Response(
    JSON.stringify({
      historyRoute: 'eligible',
      thread: {
        modelProvider: 'openai', model: 'synthetic',
        id: threadId,
        preview: 'Historical answer',
        createdAt: 1,
        updatedAt: 2,
        turns: [
          {
            id: 'turn-1',
            status: 'completed',
            items: [
              {
                type: 'userMessage',
                id: 'user-1',
                content: [{ type: 'text', text: 'Historical question', text_elements: [] }],
              },
              {
                type: 'agentMessage',
                id: 'assistant-1',
                text: 'Historical answer',
                phase: 'final_answer',
              },
            ],
          },
        ],
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function messageTexts(messages: ReturnType<typeof useChat>['messages']): string[] {
  return messages.map(textContent);
}

describe('browser-local history restoration', () => {
  function browserSession(threadId: string, turns: unknown[], historyId = threadId): BrowserProjectSession {
    return {
      projectId: 'browser-project', threadId,
      model: { id: 'browser-model', name: 'Browser model' },
      appServer: {
        request: vi.fn(async () => ({ thread: {
          id: historyId, preview: 'Question', createdAt: 1, updatedAt: 2, turns,
        } })),
        subscribe: vi.fn(() => () => {}),
      },
      stream: vi.fn(), dispose: vi.fn(),
    } as unknown as BrowserProjectSession;
  }

  const user = { type: 'userMessage', id: 'user-1',
    content: [{ type: 'text', text: 'Question', text_elements: [] }] };
  const rejectedTurn = { id: 'turn-rejected', status: 'failed', items: [user],
    error: { message: 'Browser presentation rejected',
      additionalDetails: 'browserPresentation:rejected',
      codexErrorInfo: null, misalignment: null } };

  test('restores only the fixed rejected-turn error and user item after reload', async () => {
    const threadId = 'browser-rejected-thread';
    const session = browserSession(threadId, [rejectedTurn]);
    const { result, unmount } = renderHook(() => useChat('interpreter', {
      agentId: 'browser-agent', callerToken: 'local', initialThreadId: threadId,
      browserSession: session,
    }));
    await waitFor(() => {
      expect(result.current.historyLoaded).toBe(true);
      expect(messageTexts(result.current.messages)).toEqual(['Question']);
      expect(result.current.error).toBe('Browser presentation rejected');
      expect(result.current.errorDetails).toBe('browserPresentation:rejected');
    });
    expect(result.current.errorEndpointBaseUrl).toBeNull();
    expect(session.appServer.request).toHaveBeenCalledTimes(1);
    unmount();
  });

  test('does not restore an older rejection or arbitrary backend error text', async () => {
    const completed = { id: 'turn-completed', status: 'completed',
      items: [{ ...user, id: 'user-2' },
        { type: 'agentMessage', id: 'answer-2', text: 'Verified answer', phase: 'final_answer' }] };
    const session = browserSession('browser-next-turn', [rejectedTurn, completed]);
    const { result, unmount } = renderHook(() => useChat('interpreter', {
      agentId: 'browser-agent', callerToken: 'local',
      initialThreadId: session.threadId, browserSession: session,
    }));
    await waitFor(() => {
      expect(messageTexts(result.current.messages)).toEqual(['Question', 'Question', 'Verified answer']);
      expect(result.current.error).toBeNull();
    });
    unmount();

    const unsafe = browserSession('browser-unsafe-error', [{ ...rejectedTurn,
      error: { ...rejectedTurn.error, message: 'UNTRUSTED MODEL CONTENT' } }]);
    const restored = renderHook(() => useChat('interpreter', {
      agentId: 'browser-agent', callerToken: 'local',
      initialThreadId: unsafe.threadId, browserSession: unsafe,
    }));
    await waitFor(() => {
      expect(messageTexts(restored.result.current.messages)).toEqual(['Question']);
      expect(restored.result.current.error).toBeNull();
    });
    restored.unmount();
  });

  test('fails visibly rather than restoring another browser thread', async () => {
    const session = browserSession('expected-thread', [rejectedTurn], 'other-thread');
    const { result, unmount } = renderHook(() => useChat('interpreter', {
      agentId: 'browser-agent', callerToken: 'local',
      initialThreadId: session.threadId, browserSession: session,
    }));
    await waitFor(() => {
      expect(result.current.error).toBe('Browser project thread identity mismatch');
      expect(result.current.historyLoaded).toBe(true);
    });
    expect(result.current.messages).toEqual([]);
    expect(result.current.errorDetails).toBeNull();
    unmount();
  });
});

describe('useChat telemetry', () => {
  beforeEach(() => {
    ipcMocks.getApiUrl.mockImplementation(async (path: string) => `http://localhost${path}`);
    ipcMocks.runtime.onRestarting.mockImplementation(() => () => {});
    ipcMocks.runtime.onRestarted.mockImplementation(() => () => {});

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        streamResponse([
          sse('thread', { threadId: 'thread-1' }),
          sse('tool', {
            phase: 'started',
            type: 'mcpToolCall',
            item: {
              id: 'tool-1',
              type: 'mcpToolCall',
              server: 'filesystem',
              tool: 'read_file',
              status: 'inProgress',
              arguments: { path: 'missing.txt' },
              result: null,
              error: null,
              durationMs: null,
              mcpAppResourceUri: null,
            },
          }),
          sse('tool', {
            phase: 'completed',
            type: 'mcpToolCall',
            item: {
              id: 'tool-1',
              type: 'mcpToolCall',
              server: 'filesystem',
              tool: 'read_file',
              status: 'failed',
              arguments: { path: 'missing.txt' },
              result: null,
              error: { message: 'missing.txt does not exist' },
              durationMs: 12,
              mcpAppResourceUri: null,
            },
          }),
          sse('completed', {
            turnId: 'turn-1',
            status: 'completed',
            error: null,
          }),
        ]),
      ),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test.each(['404', '500', 'missing route', 'wrong id', 'unknown', 'retired alias', 'eligible'])(
    'saved chat admission: %s', async kind => {
      const data = await threadHistoryResponse('saved').json();
      if (kind === 'wrong id') data.thread.id = 'different';
      if (kind === 'missing route') delete data.historyRoute;
      if (kind === 'unknown') data.historyRoute = 'unknown';
      if (kind === 'retired alias') data.historyRoute = 'retired';
      const posts: unknown[] = [];
      vi.mocked(fetch).mockImplementation(async (url, init) => {
        if (String(url).includes('/chat/stream')) {
          posts.push(JSON.parse(String(init?.body)));
          return new Response(null, { status: 503 });
        }
        return /^\d+$/.test(kind) ? new Response(null, { status: Number(kind) }) : Response.json(data);
      });
      const { result, unmount } = renderHook(() => useChat('replacement', {
        initialThreadId: 'saved', model: 'synthetic', agentId: 'agent-1', callerToken: 'fixture',
      }));
      await waitFor(() => expect(result.current.historyLoaded || !!result.current.error).toBe(true));
      act(() => result.current.setInput('synthetic queued input'));
      await act(async () => { result.current.sendMessage(); });
      expect(posts).toHaveLength(kind === 'eligible' ? 1 : 0);
      if (kind === 'eligible') expect(posts[0]).toMatchObject({ threadId: 'saved', profileId: 'replacement' });
      else {
        expect(result.current.input).toBe('synthetic queued input');
        expect(result.current.threadId).toBe('saved');
        expect(result.current.error).toBeTruthy();
        expect(messageTexts(result.current.messages)).not.toContain('synthetic queued input');
      }
      unmount();
    },
  );

  test('a new provider revision cannot inherit admission while the same saved ID is being rechecked', async () => {
    let release!: (response: Response) => void;
    const nextRead = new Promise<Response>(resolve => { release = resolve; });
    const posts: number[] = [];
    vi.mocked(fetch).mockResolvedValueOnce(threadHistoryResponse('saved')).mockImplementation(async url => {
      if (String(url).includes('/chat/stream')) posts.push(1);
      return nextRead;
    });
    const view = renderHook((revision: string) => useChat('saved-profile', {
      agentId: 'synthetic', initialThreadId: 'saved', callerToken: 'caller', model: 'synthetic', destinationRevision: revision,
    }), { initialProps: 'a' });
    await waitFor(() => expect(view.result.current.historyBlocked).toBe(false));
    view.rerender('b');
    expect(view.result.current.historyLoaded).toBe(false);
    expect(view.result.current.historyBlocked).toBe(true);
    expect(view.result.current.sendMessage('pending')).toBe(false);
    await act(async () => release(new Response(null, { status: 404 })));
    await waitFor(() => expect(view.result.current.historyLoaded).toBe(true));
    expect(view.result.current.sendMessage('missing')).toBe(false);
    expect(posts).toHaveLength(0);
    view.unmount();
  });
  test.each(['matching', 'retired', 'external', 'changed model', 'missing model', 'unknown route'])(
    'Local retains private history without automatic replay or telemetry (%s)', async kind => {
      const history = await threadHistoryResponse('prior').json();
      history.thread.modelProvider = kind === 'external' ? 'openai' : 'local';
      if (kind === 'changed model') history.thread.model = 'other';
      if (kind === 'missing model') delete history.thread.model;
      if (kind === 'unknown route') history.historyRoute = 'unknown';
      if (kind === 'retired') history.historyRoute = 'retired';
      const profile = 'onboarding:native-local:synthetic';
      const options = { agentId: 'simple', callerToken: 'fixture', model: 'synthetic', codexProfileId: 'local' };
      let requests = 0;
      let clean = false;
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        if (String(url).includes('/threads/')) return Response.json(history);
        requests++;
        const body = JSON.parse(String(init?.body));
        clean = body.profileId === profile && body.codexProfileId === 'local' && body.model === 'synthetic'
          && !body.threadId && body.message === 'synthetic' && !body.attachments?.length
          && !/Historical|previous-fixture|queued-input/.test(JSON.stringify(body));
        return streamResponse([
          sse('thread', { threadId: 'new-id' }),
          sse('completed', { turnId: 'new-turn', status: 'completed', error: null }),
        ]);
      });
      rememberRuntimeRestartContinuation('prior');
      const old = renderHook(() => useChat(profile, { ...options, initialThreadId: 'prior' }));
      await waitFor(() => expect(old.result.current.messages.length).toBeGreaterThan(0));
      expect(old.result.current.historyBlocked).toBe(kind !== 'matching');
      if (kind !== 'matching' && kind !== 'retired') {
        expect(old.result.current.error).toContain('read-only');
        expect(messageTexts(old.result.current.messages)).toContain('Historical answer');
        act(() => { old.result.current.sendMessage('do not forward'); });
        expect(requests).toBe(0);
      }
      const stale = old.result.current.sendMessage;
      old.unmount();
      forgetRuntimeRestartContinuation('prior');
      const current = renderHook(() => useChat(profile, { ...options, callerToken: 'new' }));
      act(() => { stale('queued-input', { attachments: [{
        id: 'held', kind: 'image', name: 'previous-fixture.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==',
      }] }); });
      expect(requests).toBe(0);
      act(() => { current.result.current.sendMessage('synthetic'); });
      await waitFor(() => expect(current.result.current.threadId).toBe('new-id'));
      await waitFor(() => expect(current.result.current.isStreaming).toBe(false));
      expect(requests).toBe(1);
      expect(clean).toBe(true);
      expect(Object.values(telemetryMocks).every(mock => !mock.mock.calls.length)).toBe(true);
      expect(ipcMocks.telemetry.trackError).not.toHaveBeenCalled();
    },
  );

  test('a deliberate fresh message gets a new thread without retired input or history', async () => {
    const history = await threadHistoryResponse('retired-id').json();
    history.historyRoute = 'retired';
    const posts: Record<string, unknown>[] = [];
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).includes('/threads/')) return Response.json(history);
      posts.push(JSON.parse(String(init?.body)));
      return streamResponse([
        sse('thread', { threadId: 'fresh-id' }),
        sse('completed', { turnId: 'new-turn', status: 'completed', error: null }),
      ]);
    });
    const old = renderHook(() => useChat('replacement', {
      initialThreadId: 'retired-id', agentId: 'simple', callerToken: 'old', model: 'example',
    }));
    await waitFor(() => expect(old.result.current.retiredThread).toBe(true));
    const stale = old.result.current.sendMessage;
    old.unmount();
    const fresh = renderHook(() => useChat('replacement', {
      agentId: 'simple', callerToken: 'new', model: 'example',
    }));
    act(() => { stale('held draft'); });
    expect(posts).toHaveLength(0);
    act(() => { fresh.result.current.sendMessage('deliberate message'); });
    await waitFor(() => expect(fresh.result.current.threadId).toBe('fresh-id'));
    await waitFor(() => expect(fresh.result.current.isStreaming).toBe(false));
    expect(fresh.result.current.error).toBeNull();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ profileId: 'replacement', message: 'deliberate message' });
    expect(posts[0].threadId).toBeFalsy();
    expect(JSON.stringify(posts)).not.toMatch(/retired-id|held draft|Historical/);
    expect(messageTexts(fresh.result.current.messages)).not.toContain('Historical question');
  });

  test('changing a model during URL lookup cannot send the previous text', async () => {
    let finish!: (url: string) => void;
    ipcMocks.getApiUrl.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = renderHook((model: string) => useChat('same', {
      agentId: 'agent-1', callerToken: 'fixture', model,
    }), { initialProps: 'one' });
    act(() => { view.result.current.sendMessage('previous'); });
    view.rerender('two');
    await act(async () => { finish('/api/agent/chat/stream'); });
    expect(fetch).not.toHaveBeenCalled();
  });

  test('a stale history response and captured send cannot admit a different saved tab', async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const requests = vi.mocked(fetch).mockImplementation(async url =>
      String(url).includes('/old?') ? pending : new Response(null, { status: 500 }));
    const view = renderHook((id: string) => useChat('profile', {
      initialThreadId: id, model: 'synthetic', agentId: 'agent-1', callerToken: 'fixture',
    }), { initialProps: 'old' });
    await waitFor(() => expect(requests).toHaveBeenCalled());
    const stale = view.result.current.sendMessage;
    view.rerender('new');
    await waitFor(() => expect(view.result.current.error).toBeTruthy());
    await act(async () => { finish(threadHistoryResponse('old')); });
    act(() => { stale('stale'); view.result.current.sendMessage('held'); });
    expect(view.result.current.threadId).toBe('new');
    expect(view.result.current.messages).toHaveLength(0);
    expect(requests.mock.calls.every(([url]) => String(url).includes('/threads/'))).toBe(true);
  });

  test('reopening provider-only retired history blocks sends even after a saved replacement', async () => {
    const history = await threadHistoryResponse('saved').json();
    history.thread.modelProvider = 'interpreter';
    const requests = vi.mocked(fetch).mockImplementation(async () => Response.json(history));
    for (const profile of ['local', 'explicit-remote']) {
      const { result, unmount } = renderHook(() => useChat(profile, {
        initialThreadId: 'saved', model: 'synthetic', agentId: 'agent-1', callerToken: 'synthetic',
      }));
      await waitFor(() => expect(result.current.historyLoaded).toBe(true));
      act(() => result.current.sendMessage('synthetic queued input'));
      expect(result.current.error).toContain('Choose a provider');
      expect(messageTexts(result.current.messages)).toEqual(['Historical question', 'Historical answer']);
      expect(requests.mock.calls.every(([url]) => String(url).includes('/api/agent/threads/saved?'))).toBe(true);
      unmount();
    }
  });

  test('counts failed tool calls from the finalized assistant draft', async () => {
    const { result } = renderHook(() =>
      useChat('interpreter', {
        agentId: 'agent-1',
        callerToken: 'caller-token',
        model: 'interpreter-smart',
      }),
    );

    act(() => {
      result.current.sendMessage('read the file');
    });

    await waitFor(() => {
      expect(telemetryMocks.trackAgentTurnCompleted).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: 'natural_stop',
          toolCallCount: 1,
          toolFailCount: 1,
          threadId: 'thread-1',
        }),
      );
    });
  });

  const destination = {
    agentId: 'agent-1', callerToken: 'fixture', model: 'small', workspacePath: '/project',
    destinationRevision: 'A', verifyRecovery: async () => true,
  };

  test('preflight failure allows one explicit retry of the original request and image', async () => {
    vi.useFakeTimers();
    try {
      ipcMocks.getApiUrl.mockRejectedValueOnce(new Error('Preparation failed'));
      const { result } = renderHook(() => useChat('saved', destination));
      const image = { kind: 'image' as const, id: 'one', name: 'one.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' };
      act(() => { result.current.sendMessage('literal <tag>question</tag>', { attachments: [image] }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(fetch).not.toHaveBeenCalled();
      expect(result.current.recovery?.kind).toBe('retry');
      const retry = result.current.recovery!;
      act(() => result.current.setInput('a separate draft'));
      await act(async () => {
        if (retry.kind === 'retry') { retry.run(); retry.run(); }
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body))).toMatchObject({
        message: 'literal <tag>question</tag>', attachments: [image], profileId: 'saved',
        model: 'small', threadId: null, workspacePath: '/project',
      });
      expect(result.current.messages.filter(row => row.role === 'user')).toHaveLength(1);
      expect(result.current.input).toBe('a separate draft');
    } finally { vi.useRealTimers(); }
  });

  test.each(['model', 'workspacePath', 'destinationRevision', 'unmount'] as const)(
    'a change to %s during retry verification never replays the earlier input', async field => {
      ipcMocks.getApiUrl.mockRejectedValueOnce(new Error('Preparation failed'));
      let release!: (valid: boolean) => void;
      const verifyRecovery = vi.fn(() => new Promise<boolean>(resolve => { release = resolve; }));
      const mount = () => renderHook(options => useChat('saved', { ...options, verifyRecovery }),
        { initialProps: destination });
      const view = mount();
      await act(async () => {
        view.result.current.sendMessage('synthetic', { attachments: [{
          kind: 'image', id: 'one', name: 'one.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==',
        }] });
      });
      const retry = view.result.current.recovery;
      expect(retry?.kind).toBe('retry');
      await act(async () => { if (retry?.kind === 'retry') retry.run(); });
      expect(verifyRecovery).toHaveBeenCalledOnce();
      if (field === 'unmount') {
        view.unmount();
        expect(mount().result.current.recovery).toBeUndefined();
      } else {
        view.rerender({ ...destination, [field]: 'changed' });
      }
      await act(async () => { release(true); });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  test('a restart during first-turn content never schedules a hidden continuation', async () => {
    let close!: () => void;
    const data = sse('thread', { threadId: 'partial' })
      + sse('turn', { threadId: 'partial', turnId: 'a', status: 'inProgress' })
      + sse('delta', { itemId: 'answer', text: 'Partial' });
    vi.mocked(fetch).mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(data));
        close = () => controller.close();
      },
    })));
    const { result } = renderHook(() => useChat('saved', destination));
    act(() => { result.current.sendMessage('synthetic'); });
    await waitFor(() => expect(result.current.streamingMessage).not.toBeNull());
    act(() => ipcMocks.runtime.onRestarting.mock.calls.slice(-1)[0]?.[0]());
    expect(hasRuntimeRestartContinuation('partial')).toBe(false);
    act(() => ipcMocks.runtime.onRestarted.mock.calls.slice(-1)[0]?.[0]());
    await act(async () => { close(); });
    expect(result.current.recovery?.kind).toBe('review');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('Continue asks for a new turn on the interrupted thread without replaying the original input', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(streamResponse([
      sse('thread', { threadId: 't' }),
      sse('turn', { threadId: 't', turnId: 'a', status: 'inProgress' }),
      sse('delta', { itemId: 'answer', text: 'Partial' }),
      sse('completed', { turnId: 'a', status: 'failed', error: null }),
    ]));
    const { result } = renderHook(() => useChat('saved', destination));
    await act(async () => { result.current.sendMessage('synthetic'); });
    const action = result.current.recovery;
    expect(action?.kind).toBe('continue');
    await act(async () => { if (action?.kind === 'continue') action.run(); });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[1]?.[1]?.body))).toMatchObject({
      message: 'Continue', attachments: [], profileId: 'saved', threadId: 't',
    });
  });

  test('a slow first reply stays attached without sending twice', async () => {
    vi.useFakeTimers();
    try {
      let release!: (response: Response) => void;
      vi.mocked(fetch).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
      const { result } = renderHook(() => useChat('saved', destination));
      await act(async () => {
        result.current.sendMessage('wait');
        await vi.advanceTimersByTimeAsync(60_001);
      });
      expect(result.current.slowFirstReply).toBe(true);
      expect(result.current.recovery).toBeUndefined();
      await act(async () => {
        release(streamResponse([sse('thread', { threadId: 't' }),
          sse('turn', { threadId: 't', turnId: 'a', status: 'inProgress' }),
          sse('final', { text: 'late reply' }),
          sse('completed', { turnId: 'a', status: 'completed', error: null })]));
      });
      expect(result.current.slowFirstReply).toBe(false);
      expect(messageTexts(result.current.messages)).toEqual(['wait', 'late reply']);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  test.each(['drop', 'empty', 'partial', 'other-turn', 'restart'] as const)(
    'first response recovery after %s', async kind => {
      let close!: () => void;
      vi.mocked(fetch).mockImplementationOnce(async () => {
        if (kind === 'drop') throw new TypeError('Failed to fetch');
        if (kind === 'restart') return new Response(new ReadableStream({ start(c) { close = () => c.close(); } }));
        return streamResponse([
          sse('thread', { threadId: 't' }),
          sse('turn', { threadId: 't', turnId: 'a', status: 'inProgress' }),
          ...(kind === 'empty' ? [] : [sse('delta', { itemId: 'answer', text: 'Partial answer' })]),
          sse('completed', { turnId: kind === 'other-turn' ? 'b' : 'a', status: 'failed', error: null }),
        ]);
      });
      const { result, rerender } = renderHook(model => useChat('saved', { ...destination, model }),
        { initialProps: 'small' });
      act(() => { result.current.sendMessage('question'); });
      if (kind === 'restart') {
        await waitFor(() => expect(close).toBeDefined());
        act(() => ipcMocks.runtime.onRestarting.mock.calls.slice(-1)[0]?.[0]());
        act(() => ipcMocks.runtime.onRestarted.mock.calls.slice(-1)[0]?.[0]());
        close();
      }
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(result.current.recovery?.kind).toBe(kind === 'partial' ? 'continue' : 'review');
      const saved = result.current.recovery;
      rerender('other');
      if (saved?.kind === 'continue') await act(async () => saved.run());
      expect(result.current.recovery?.kind).toBe('review');
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(messageTexts(result.current.messages)[0]).toBe('question');
    },
  );

  test('a live advisory is coalesced, review is inert, and disconnection clears it', async () => {
    const reopen = vi.fn();
    const route = { threadId: 'synthetic-thread', turnId: 'synthetic-turn' };
    const [notice] = mapLiveChatNotification({
      method: SERVER_METHOD.windowsSandboxBackendInactive, params: route,
    }, {}, 'win32');
    let close!: () => void;
    vi.mocked(fetch).mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) {
        close = () => controller.close();
        controller.enqueue(new TextEncoder().encode(
          sse('thread', { threadId: route.threadId }) + sse('turn', { ...route, status: 'inProgress' })
          + sse(notice.event, notice.payload).repeat(2),
        ));
      },
    })));
    function Chat() {
      const chat = useChat('saved', destination);
      return <WindowsSetupContext.Provider value={{ reopen, awaitingResult: false }}>
        <button onClick={() => chat.sendMessage('test')}>Send</button>
        {chat.windowsSandboxInactive && <WindowsSandboxAdvisory />}
      </WindowsSetupContext.Provider>;
    }
    render(<Chat />);
    fireEvent.click(screen.getByText('Send'));
    const review = await screen.findByRole('button', { name: 'Review Windows setup' });
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(document.body.textContent).not.toContain(route.threadId);
    expect(document.body.textContent).not.toContain(route.turnId);
    expect(reopen).not.toHaveBeenCalled();
    fireEvent.click(review);
    expect(reopen).toHaveBeenCalledTimes(1);
    await act(async () => close());
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test.each(['live', 'other thread', 'other turn', 'early', 'late', 'terminal', 'old server',
    'disconnected', 'later turn', 'unknown', 'linux', 'malformed', 'failed'] as const)(
    'Windows advisory stays with its live submission (%s)', async kind => {
      const route = { threadId: 't', turnId: 'a' };
      const events = mapLiveChatNotification({
        method: SERVER_METHOD.windowsSandboxBackendInactive,
        params: { threadId: kind === 'other thread' ? 'x' : 't', turnId: kind === 'other turn' ? 'b' : 'a' },
      }, {}, kind === 'linux' ? 'linux' : 'win32').map(e => sse(e.event, e.payload));
      const turn = (turnId: string) => sse('turn', { threadId: 't', turnId, status: 'inProgress' });
      const echo = 'windowsSandbox/backendInactive';
      vi.mocked(fetch).mockResolvedValueOnce(streamResponse([
        sse('thread', { threadId: 't' }),
        ...(kind === 'early' ? events : []),
        kind === 'terminal' ? sse('turn', { ...route, status: 'completed' }) : turn('a'),
        sse('userMessage', { itemId: 'echo', text: echo }),
        ...(kind === 'unknown' ? [sse('unknown', route)]
          : kind === 'malformed' ? [sse('windowsSandboxInactive', { ...route, extra: true })]
          : ['early', 'late', 'old server'].includes(kind) ? [] : events),
        ...(kind === 'later turn' ? [turn('b')] : []),
        sse('final', { itemId: 'answer', text: echo }),
        ...(kind === 'disconnected' ? [] : [sse('completed', {
          turnId: kind === 'later turn' ? 'b' : 'a', status: kind === 'failed' ? 'failed' : 'completed',
          error: kind === 'failed' ? { message: 'Rejected', codexErrorInfo: 'other', additionalDetails: null } : null,
        })]),
        ...(kind === 'late' ? events : []),
      ]));
      const { result, rerender } = renderHook(workspacePath => useChat('saved', { ...destination, workspacePath }),
        { initialProps: '/project' });
      act(() => { result.current.sendMessage('synthetic task'); result.current.setInput('unsent'); });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(result.current.windowsSandboxInactive).toBe(kind === 'live' || kind === 'failed');
      expect(result.current.input).toBe('unsent');
      if (kind === 'failed') expect(result.current.error).toBeTruthy();
      if (kind === 'live') {
        expect(result.current.error).toBeNull();
        expect(result.current.recovery).toBeUndefined();
        expect(messageTexts(result.current.messages)).toEqual(['synthetic task', echo]);
        rerender('/other');
        expect(result.current.windowsSandboxInactive).toBe(false);
      }
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  test.each(['partial', 'empty', 'prose', 'unrelated'] as const)(
    'sandbox recovery requires a bound typed failure and keeps the draft (%s)', async kind => {
      vi.mocked(fetch).mockImplementationOnce(async () => streamResponse([
        sse('thread', { threadId: 't' }),
        sse('turn', { threadId: 't', turnId: 'a', status: 'inProgress' }),
        ...(kind === 'empty' ? [] : [sse('delta', { itemId: 'answer', text: 'Windows setup needed' })]),
        sse('completed', { turnId: kind === 'unrelated' ? 'b' : 'a', status: 'failed',
          error: { codexErrorInfo: kind === 'prose' ? 'other' : 'sandboxError',
            message: 'Sandbox policy blocked this action.', additionalDetails: null } }),
      ]));
      const { result } = renderHook(() => useChat('saved', destination));
      act(() => { result.current.sendMessage('synthetic task'); });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      act(() => result.current.setInput('independent draft'));
      const recovery = result.current.recovery;
      expect(!!recovery?.sandboxBlocked).toBe(kind === 'partial' || kind === 'empty');
      expect(messageTexts(result.current.messages)[0]).toBe('synthetic task');
      expect(fetch).toHaveBeenCalledTimes(1);
      if (kind === 'empty') expect(recovery?.kind).toBe('review');
      if (kind === 'partial') {
        expect(recovery?.kind).toBe('continue');
        if (recovery?.kind !== 'continue') throw Error();
        await act(async () => { recovery.run(); recovery.run(); });
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(JSON.parse(String(vi.mocked(fetch).mock.calls[1]?.[1]?.body))).toMatchObject({
          threadId: 't', message: 'Continue', profileId: 'saved', workspacePath: '/project',
        });
        expect(result.current.input).toBe('independent draft');
      }
    },
  );

  test('accepts only one send when the composer is activated twice in one render', async () => {
    const { result } = renderHook(() =>
      useChat('interpreter', {
        agentId: 'agent-1',
        callerToken: 'caller-token',
        model: 'interpreter-smart',
      }),
    );

    act(() => {
      result.current.sendMessage('submit exactly once');
      result.current.sendMessage('submit exactly once');
    });

    expect(messageTexts(result.current.messages)).toEqual(['submit exactly once']);
    await waitFor(() => {
      const streamRequests = vi.mocked(fetch).mock.calls.filter(([input]) =>
        String(input).includes('/api/agent/chat/stream'),
      );
      expect(streamRequests).toHaveLength(1);
    });
  });

  test.each(['exact', 'wrong-message', 'acknowledged', 'exact-then-disconnect', 'wrong-thread', 'eof-before-receipt', 'disconnect-before-receipt', 'disconnect-before-headers', 'http-refusal', 'journal-duplicate', 'journal-unavailable', 'unbound-completion', 'wrong-thread-then-completion', 'eof-after-admission', 'wrong-completion-after-admission', 'exact-completion', 'terminal-receipt'] as const)(
    'handles %s admission evidence without resubmitting', async (kind) => {
      vi.clearAllMocks();
      const threadId = 'thread-1';
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.includes(`/api/agent/threads/${threadId}`)) return threadHistoryResponse(threadId);
        if (url.includes('/api/agent/chat/stream')) {
          const body = JSON.parse(String(init?.body));
          expect(body.threadId).toBe(threadId);
          expect(body.clientUserMessageId).toEqual(expect.any(String));
          if (kind === 'disconnect-before-headers') throw new TypeError('Failed to fetch');
          if (kind === 'http-refusal') return new Response(null, { status: 403 });
          if (kind === 'journal-duplicate' || kind === 'journal-unavailable') {
            const duplicate = kind === 'journal-duplicate';
            const receipt = JSON.stringify({ code: duplicate
              ? 'submission_already_recorded' : 'submission_receipt_unavailable' });
            return new Response(receipt, { status: duplicate ? 409 : 503,
              headers: { 'content-type': 'application/json', 'content-length': String(receipt.length) } });
          }
          if (kind === 'unbound-completion' || kind === 'wrong-thread-then-completion') {
            return streamResponse([
              ...(kind === 'wrong-thread-then-completion'
                ? [sse('turn', { threadId: 'other-thread', turnId: 'other-turn', status: 'inProgress' })]
                : []),
              sse('completed', { turnId: 'other-turn', status: 'completed', error: null }),
            ]);
          }
          if (kind === 'eof-before-receipt') return streamResponse([]);
          if (kind === 'eof-after-admission' || kind === 'wrong-completion-after-admission' ||
              kind === 'exact-completion' || kind === 'terminal-receipt') {
            return streamResponse([
              sse('turn', { threadId, turnId: 'turn-2', status: kind === 'terminal-receipt' ? 'completed' : 'inProgress' }),
              ...(kind === 'wrong-completion-after-admission' || kind === 'exact-completion' ? [
                sse('completed', {
                  turnId: kind === 'exact-completion' ? 'turn-2' : 'other-turn', status: 'completed', error: null,
                }),
              ] : []),
            ]);
          }
          if (kind === 'disconnect-before-receipt') return new Response(new ReadableStream({
            pull(controller) {
              controller.error(new Error('stream disconnected before any admission event'));
            },
          }));
          const errorEvent = sse('error', {
            errorInfo: { kind: 'raw', text: 'Native admission could not be confirmed' },
            admission: {
              status: 'unconfirmed',
              threadId: kind === 'wrong-thread' ? 'other-thread' : threadId,
              clientUserMessageId: kind === 'wrong-message' ? 'other-input' : body.clientUserMessageId,
            },
          });
          if (kind !== 'exact-then-disconnect') return streamResponse([
            ...(kind === 'acknowledged' ? [sse('turn', { threadId, turnId: 'turn-2', status: 'inProgress' })] : []),
            errorEvent,
          ]);
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(errorEvent));
            },
            pull(controller) {
              controller.error(new Error('stream disconnected after the admission event'));
            },
          }));
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      });

      const { result } = renderHook(() => useChat('interpreter', {
        agentId: 'agent-1', callerToken: 'caller-token', model: 'interpreter-smart', initialThreadId: threadId,
      }));
      await waitFor(() => expect(result.current.historyLoaded).toBe(true));
      act(() => result.current.sendMessage('keep this input'));
      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
        if (kind === 'http-refusal') {
          expect(result.current.error).toContain('403');
        } else if (kind === 'journal-duplicate') {
          expect(result.current.error).toBe('This input was previously recorded, but its native admission could not be confirmed.');
        } else if (kind === 'journal-unavailable') {
          expect(result.current.error).toBe("This input's submission receipt is unavailable; native admission could not be confirmed.");
        } else if (kind === 'exact-completion' || kind === 'terminal-receipt') {
          expect(result.current.error).toBeNull();
        } else if (kind === 'eof-after-admission' || kind === 'wrong-completion-after-admission') {
          expect(result.current.error).toBe(
            "This stream ended after admission, but the native turn's outcome could not be confirmed.",
          );
        } else {
          expect(result.current.error).toBe(
            kind === 'eof-before-receipt' || kind === 'disconnect-before-receipt' || kind === 'disconnect-before-headers'
              || kind === 'unbound-completion' || kind === 'wrong-thread-then-completion'
              ? "This stream ended before the input's admission could be confirmed."
              : 'Native admission could not be confirmed',
          );
        }
      });
      expect(messageTexts(result.current.messages)).toEqual([
        'Historical question', 'Historical answer', 'keep this input',
      ]);
      expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/api/agent/chat/stream'))).toHaveLength(1);
      const finished = kind === 'exact-completion' || kind === 'terminal-receipt' ? 1 : 0;
      const refused = kind === 'http-refusal' ? 1 : 0;
      expect(telemetryMocks.trackAgentTurnCompleted).toHaveBeenCalledTimes(finished + refused);
      expect(telemetryMocks.trackResponseReceived).toHaveBeenCalledTimes(finished);
      expect(telemetryMocks.trackResponseError).toHaveBeenCalledTimes(refused);
      expect(vi.mocked(playSound).mock.calls.filter(([sound]) => sound === 'agentFinished')).toHaveLength(finished);
    },
  );

  test.each(['unacknowledged', 'acknowledged'] as const)(
    'an %s existing-thread stream does not stop or replace work on restart', async (receipt) => {
    vi.clearAllMocks();
    const threadId = 'thread-restart-before-receipt';
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let clientUserMessageId: string | undefined;
    let requestSignal: AbortSignal | null | undefined;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes(`/api/agent/threads/${threadId}`)) return threadHistoryResponse(threadId);
      if (url.includes('/api/agent/chat/stream')) {
        clientUserMessageId = JSON.parse(String(init?.body)).clientUserMessageId;
        requestSignal = init?.signal;
        return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }));
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    const { result } = renderHook(() => useChat('interpreter', {
      agentId: 'agent-1', callerToken: 'caller-token', model: 'interpreter-smart', initialThreadId: threadId,
    }));
    await waitFor(() => expect(result.current.historyLoaded).toBe(true));
    act(() => result.current.sendMessage('one input during restart'));
    await waitFor(() => {
      expect(result.current.isStreaming).toBe(true);
      expect(stream).toBeDefined();
    });
    if (receipt === 'acknowledged') {
      stream!.enqueue(new TextEncoder().encode([
        sse('turn', { threadId, turnId: 'turn-2', status: 'inProgress' }),
        sse('delta', { text: 'Original turn still running' }),
      ].join('')));
      await waitFor(() => expect(textContent(result.current.streamingMessage!)).toBe('Original turn still running'));
    }
    const restarting = ipcMocks.runtime.onRestarting.mock.calls.slice(-1)[0]?.[0];
    const restarted = ipcMocks.runtime.onRestarted.mock.calls.slice(-1)[0]?.[0];
    expect(restarting).toBeTypeOf('function');
    expect(restarted).toBeTypeOf('function');
    act(() => restarting?.());
    expect(result.current.isStreaming).toBe(true);
    expect(requestSignal?.aborted).toBe(false);
    expect(hasRuntimeRestartContinuation(threadId)).toBe(false);
    act(() => restarted?.());
    stream!.enqueue(new TextEncoder().encode(receipt === 'acknowledged'
      ? sse('completed', { turnId: 'turn-2', status: 'completed', error: null })
      : sse('error', {
        errorInfo: { kind: 'raw', text: 'Native admission could not be confirmed' },
        admission: { status: 'unconfirmed', threadId, clientUserMessageId },
      })));
    stream!.close();
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    if (receipt === 'unacknowledged') {
      expect(result.current.error).toBe('Native admission could not be confirmed');
    }
    expect(messageTexts(result.current.messages)).toEqual([
      'Historical question', 'Historical answer', 'one input during restart',
      ...(receipt === 'acknowledged' ? ['Original turn still running'] : []),
    ]);
    const chatRequests = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/api/agent/chat/'));
    expect(chatRequests.map(([url]) => String(url))).toEqual(['http://localhost/api/agent/chat/stream']);
  });

  test('keeps the existing stream attached before acknowledgement and stops only its exact turn afterward', async () => {
    const threadId = 'thread-1';
    const turnId = 'turn-stop-exact';
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);

      if (url.includes(`/api/agent/threads/${threadId}`)) {
        return threadHistoryResponse(threadId);
      }

      if (url.includes('/api/agent/chat/stream')) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            init?.signal?.addEventListener('abort', () => {
              controller.error(new DOMException('Aborted', 'AbortError'));
            }, { once: true });
          },
        }));
      }

      if (url.includes('/api/agent/chat/stop')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const { result } = renderHook(() =>
      useChat('interpreter', {
        agentId: 'agent-1',
        callerToken: 'caller-token',
        model: 'interpreter-smart',
        initialThreadId: threadId,
      }),
    );

    await waitFor(() => {
      expect(result.current.historyLoaded).toBe(true);
      expect(messageTexts(result.current.messages)).toEqual([
        'Historical question',
        'Historical answer',
      ]);
      expect(result.current.error).toBeNull();
    });

    await waitFor(() => {
      expect(
        vi.mocked(fetch).mock.calls.some(([input]) =>
          String(input).includes(
            `/api/agent/threads/${threadId}?limit=2&bestEffort=1`,
          ),
        ),
      ).toBe(true);
    });

    act(() => {
      result.current.sendMessage('stop this request');
    });

    await waitFor(() => {
      expect(messageTexts(result.current.messages)).toEqual([
        'Historical question',
        'Historical answer',
        'stop this request',
      ]);
    });
    await waitFor(() => {
      const sends = vi.mocked(fetch).mock.calls.filter(([input]) =>
        String(input).includes('/api/agent/chat/stream'),
      );
      expect(sends).toHaveLength(1);
      const inputId = result.current.messages.slice(-1)[0]?.id;
      expect(inputId).toMatch(/^[A-Za-z0-9_-]{1,160}$/);
      expect(JSON.parse(String(sends[0]?.[1]?.body))).toMatchObject({
        threadId,
        clientUserMessageId: inputId,
      });
    });

    act(() => {
      result.current.stopGeneration();
    });
    expect(result.current.isStreaming).toBe(true);
    expect(result.current.error).toBe('Cannot stop this input until its active turn is confirmed.');
    const stopCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/api/agent/chat/stop'));
    expect(stopCalls()).toHaveLength(0);

    stream!.enqueue(new TextEncoder().encode([
      sse('turn', { threadId, turnId, status: 'inProgress' }),
      sse('delta', { text: 'Output before stop' }),
    ].join('')));
    await waitFor(() => expect(textContent(result.current.streamingMessage!)).toBe('Output before stop'));
    act(() => result.current.stopGeneration());

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(false);
      expect(stopCalls()).toHaveLength(1);
    });
    expect(JSON.parse(String(stopCalls()[0]?.[1]?.body))).toEqual({ threadId, turnId });
    expect(messageTexts(result.current.messages)).toEqual([
      'Historical question',
      'Historical answer',
      'stop this request',
      'Output before stop',
    ]);
  });
});

describe('useChat history refresh', () => {
  beforeEach(() => {
    ipcMocks.getApiUrl.mockImplementation(async (path: string) => `http://localhost${path}`);
    ipcMocks.runtime.onRestarting.mockImplementation(() => () => {});
    ipcMocks.runtime.onRestarted.mockImplementation(() => () => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test.each([
    'reused ids', 'distinct ids', 'repeated text', 'declined command', 'live partial', 'blank ids',
    'new ids', 'repeat follow up', 'live tool', 'missing turn', 'conflicting turns', 'wrong model',
  ])(
    'keeps restored Local turns in order when the two-turn window slides: %s', async kind => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const threadId = 'saved';
      const model = 'synthetic';
      const profile = 'onboarding:native-local:synthetic';
      const same = kind === 'repeated text';
      const user = (id: string, text: string) => ({ type: 'userMessage', id, content: [{ type: 'text', text }] });
      const turn = (n: number) => {
        const key = kind === 'distinct ids' || kind === 'live partial' ? n : 1;
        return { id: 'turn-' + n, status: 'completed', items: [
          user(same ? 'user' : 'user-' + n, same ? 'Repeat' : 'Question ' + n),
          { type: 'reasoning', id: kind === 'blank ids' ? '' : 'reason-' + key, summary: [], content: [] },
          ...(kind === 'declined command' && n === 2 ? [{
            type: 'commandExecution', id: 'cmd', command: 'synthetic', cwd: '/project',
            commandActions: [], status: 'declined', aggregatedOutput: null, exitCode: null, durationMs: null,
          }] : []),
          { type: 'agentMessage', id: kind === 'blank ids' ? '' : 'answer-' + key, text: same ? 'Same' : 'Answer ' + n, phase: 'final_answer' },
        ] };
      };
      const first = [turn(1), turn(2)] as const;
      const follow = kind === 'repeat follow up' ? 'Question 2' : 'Follow up';
      const third = { id: 'turn-3', status: 'inProgress', items: [user('user-3', follow)] };
      const posts: unknown[] = [];
      let stream!: ReadableStreamDefaultController<Uint8Array>;
      let complete = false;
      let polls = 0;
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        if (url.includes('/chat/stream')) {
          posts.push(JSON.parse(String(init?.body)));
          return new Response(new ReadableStream({ start(controller) { stream = controller; } }));
        }
        const active = posts.length > 0;
        if (active) polls++;
        const tool = { type: 'reasoning', id: 'reason-1', summary: [], content: [] };
        const last = complete ? {
          ...third, status: 'completed',
          items: [...third.items, ...(kind === 'live tool' ? [tool] : []),
            { type: 'agentMessage', id: 'final', text: 'Done', phase: 'final_answer' }],
        } : kind === 'live partial'
          ? { ...third, items: [...third.items, { type: 'agentMessage', id: 'transient', text: 'Do' }] }
          : third;
        // The active read has slid from turns 1–2 to 2–3. Invalid pages
        // must leave the existing transcript and live draft alone.
        const second = ['missing turn', 'conflicting turns', 'wrong model'].includes(kind) && !complete
          ? { ...first[1], id: kind === 'missing turn' ? '' : kind === 'conflicting turns' ? third.id : 'turn-2',
              items: [user('user-1', 'Conflict')] }
          : kind === 'new ids'
            ? { ...first[1], items: first[1].items.map((item, n) => ({ ...item, id: 'new-' + n })) }
            : first[1];
        return Response.json({ historyRoute: 'eligible', thread: {
          id: threadId, cwd: '/project', modelProvider: 'local', preview: '', createdAt: 1, updatedAt: 2,
          model: active && !complete && kind === 'wrong model' ? 'other' : model,
          status: { type: active && !complete ? 'active' : 'idle' }, turns: active ? [second, last] : first,
        } });
      });
      const { result, unmount } = renderHook(() => useChat(profile, {
        initialThreadId: threadId, agentId: 'agent-test', callerToken: 'test', workspacePath: '/project',
        model, codexProfileId: 'local', destinationRevision: 'revision',
      }));
      await waitFor(() => expect(result.current.historyLoaded).toBe(true));
      const original = structuredClone(result.current.messages);
      expect(messageTexts(original)).toEqual(same ? ['Repeat', '', 'Same', 'Repeat', '', 'Same']
        : ['Question 1', '', 'Answer 1', 'Question 2', '', 'Answer 2']);
      expect(posts).toHaveLength(0);
      act(() => { result.current.sendMessage(follow); result.current.setInput('unsent'); });
      await waitFor(() => expect(posts).toHaveLength(1));
      const emit = (event: string, data: object) => stream.enqueue(new TextEncoder().encode(sse(event, data)));
      await act(async () => {
        emit('thread', { threadId });
        emit('turn', { threadId, turnId: third.id, status: 'inProgress' });
        if (kind === 'live partial') emit('delta', { itemId: 'final', text: 'Do' });
        if (kind === 'live tool') emit('tool', { phase: 'completed', type: 'reasoning', item: { type: 'reasoning', id: 'reason-1', summary: [], content: [] } });
        await vi.advanceTimersByTimeAsync(2600);
      });
      expect(polls).toBeGreaterThan(0);
      const during = messageTexts(result.current.messages);
      const liveTools = result.current.streamingMessage?.parts.filter(part => part.kind === 'tool-call').length ?? 0;
      const liveText = result.current.streamingMessage && textContent(result.current.streamingMessage);
      await act(async () => {
        if (kind === 'live partial') emit('delta', { itemId: 'final', text: 'ne' });
        emit('final', { text: 'Done', itemId: 'final' });
        emit('completed', { threadId, turnId: third.id, status: 'completed', error: null });
        stream.close();
        complete = true;
        await vi.advanceTimersByTimeAsync(5200);
      });
      const expected = [...messageTexts(original), follow];
      expect(during).toEqual(expected);
      expect(messageTexts(result.current.messages)).toEqual([...expected, ...(kind === 'live tool' ? [''] : []), 'Done']);
      if (kind === 'live tool') expect(liveTools).toBe(1);
      if (kind === 'live partial') expect(liveText).toBe('Do');
      expect(result.current.messages.map(row => row.id).slice(0, 6)).toEqual(original.map(row => row.id));
      expect(result.current.messages[4]?.parts.map(part => part.kind === 'tool-call' && part.toolCall.state))
        .toEqual(kind === 'declined command' ? ['complete', 'error'] : ['complete']);
      expect(posts).toEqual([expect.objectContaining({ threadId, profileId: profile, model, message: follow })]);
      expect(result.current.input).toBe('unsent');
      unmount();
    },
  );

  test('skips refresh ticks while a slow refresh is still in flight and aborts it on unmount', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const threadId = 'thread-slow';
    const refreshSignals: AbortSignal[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('bestEffort=1')) {
        refreshSignals.push(init!.signal!);
        return new Promise<Response>(() => {});
      }
      if (url.includes(`/api/agent/threads/${threadId}?limit=24`)) {
        return threadHistoryResponse(threadId);
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }));

    const { result, unmount } = renderHook(() =>
      useChat('interpreter', {
        agentId: 'agent-1',
        callerToken: 'caller-token',
        model: 'interpreter-smart',
        initialThreadId: threadId,
      }),
    );

    await waitFor(() => {
      expect(result.current.historyLoaded).toBe(true);
      expect(refreshSignals).toHaveLength(1);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(refreshSignals).toHaveLength(1);
    expect(refreshSignals[0]!.aborted).toBe(false);

    unmount();
    expect(refreshSignals[0]!.aborted).toBe(true);
  });

  test('records the in-progress turn of an active thread for steering', async () => {
    const threadId = 'thread-active';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('bestEffort=1')) {
        return new Response(JSON.stringify({
          thread: {
            id: threadId,
            preview: 'Historical question',
            createdAt: 1,
            updatedAt: 3,
            status: { type: 'active', activeFlags: [] },
            // The newest two turns: the one already shown and the new one.
            turns: [{
              id: 'turn-1',
              status: 'completed',
              items: [
                {
                  type: 'userMessage',
                  id: 'user-1',
                  content: [{ type: 'text', text: 'Historical question', text_elements: [] }],
                },
                { type: 'agentMessage', id: 'assistant-1', text: 'Historical answer', phase: 'final_answer' },
              ],
            }, {
              id: 'turn-2',
              status: 'inProgress',
              items: [{
                type: 'userMessage',
                id: 'user-2',
                content: [{ type: 'text', text: 'Started elsewhere', text_elements: [] }],
              }],
            }],
          },
          historyPage: { nextCursor: 'older', hasMore: true },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes(`/api/agent/threads/${threadId}?limit=24`)) {
        return threadHistoryResponse(threadId);
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }));

    const { result } = renderHook(() =>
      useChat('interpreter', {
        agentId: 'agent-1',
        callerToken: 'caller-token',
        model: 'interpreter-smart',
        initialThreadId: threadId,
      }),
    );

    await waitFor(() => {
      expect(result.current.observedActiveTurnId).toBe('turn-2');
      expect(result.current.isStreaming).toBe(true);
      expect(messageTexts(result.current.messages)).toEqual([
        'Historical question',
        'Historical answer',
        'Started elsewhere',
      ]);
    });
  });
});

function qaTurn(n: number) {
  return {
    id: `turn-${n}`,
    status: 'completed',
    items: [
      { type: 'userMessage', id: `user-${n}`, content: [{ type: 'text', text: `Q${n}`, text_elements: [] }] },
      { type: 'agentMessage', id: `assistant-${n}`, text: `A${n}`, phase: 'final_answer' },
    ],
  };
}

function pageResponse(threadId: string, turnNumbers: number[], nextCursor: string | null): Response {
  return new Response(JSON.stringify({
    thread: {
      id: threadId,
      preview: 'Q1',
      createdAt: 1,
      updatedAt: 2,
      turns: turnNumbers.map(qaTurn),
    },
    historyPage: { nextCursor, hasMore: nextCursor !== null },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function qaTexts(...turnNumbers: number[]): string[] {
  return turnNumbers.flatMap((n) => [`Q${n}`, `A${n}`]);
}

describe('useChat refresh gap reconciliation', () => {
  beforeEach(() => {
    ipcMocks.getApiUrl.mockImplementation(async (path: string) => `http://localhost${path}`);
    ipcMocks.runtime.onRestarting.mockImplementation(() => () => {});
    ipcMocks.runtime.onRestarted.mockImplementation(() => () => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const urls = () => vi.mocked(fetch).mock.calls.map(([input]) => String(input));
  const newestReads = () => urls().filter((url) => url.includes('limit=2&bestEffort=1'));
  const gapReads = () => urls().filter((url) => url.includes('before=') && url.includes('bestEffort=1'));

  function renderChat(threadId: string) {
    return renderHook(() =>
      useChat('interpreter', {
        agentId: 'agent-1',
        callerToken: 'caller-token',
        model: 'interpreter-smart',
        initialThreadId: threadId,
      }),
    );
  }

  test('shows every turn finished between refreshes, in order and once', async () => {
    const threadId = 'thread-gap';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('limit=2&bestEffort=1')) return pageResponse(threadId, [4, 5], 'c-before-4');
      if (url.includes('before=c-before-4')) return pageResponse(threadId, [1, 2, 3], null);
      if (url.endsWith(`/api/agent/threads/${threadId}?limit=24`)) return pageResponse(threadId, [1], null);
      throw new Error(`Unexpected fetch URL: ${url}`);
    }));

    const { result } = renderChat(threadId);

    await waitFor(() => {
      expect(messageTexts(result.current.messages)).toEqual(qaTexts(1, 2, 3, 4, 5));
    });
    expect(gapReads()).toHaveLength(1);
    expect(gapReads()[0]).toContain(`limit=24&before=c-before-4`);
    const ids = result.current.messages.map((message) => message.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('a refresh that reaches a shown turn makes no extra request', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const threadId = 'thread-connected';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('limit=2&bestEffort=1')) return pageResponse(threadId, [1, 2], 'c-before-1');
      if (url.endsWith(`/api/agent/threads/${threadId}?limit=24`)) return pageResponse(threadId, [1], null);
      throw new Error(`Unexpected fetch URL: ${url}`);
    }));

    const { result } = renderChat(threadId);
    await waitFor(() => {
      expect(messageTexts(result.current.messages)).toEqual(qaTexts(1, 2));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(newestReads().length).toBeGreaterThanOrEqual(2);
    expect(gapReads()).toHaveLength(0);
    expect(messageTexts(result.current.messages)).toEqual(qaTexts(1, 2));
  });

  test('stops at the page cap and exposes the gap through older history', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const threadId = 'thread-capped';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('limit=2&bestEffort=1')) return pageResponse(threadId, [9, 10], 'p1');
      if (url.includes('before=p1&bestEffort=1')) return pageResponse(threadId, [7, 8], 'p2');
      if (url.includes('before=p2&bestEffort=1')) return pageResponse(threadId, [5, 6], 'p3');
      if (url.includes('before=p3&bestEffort=1')) return pageResponse(threadId, [3, 4], 'p4');
      if (url.includes('before=p4&bestEffort=1')) return pageResponse(threadId, [2], 'p5');
      if (url.endsWith('limit=24&before=p5')) return pageResponse(threadId, [1], null);
      if (url.endsWith(`/api/agent/threads/${threadId}?limit=24`)) return pageResponse(threadId, [1], null);
      throw new Error(`Unexpected fetch URL: ${url}`);
    }));

    const { result } = renderChat(threadId);
    await waitFor(() => {
      expect(messageTexts(result.current.messages)).toEqual(qaTexts(2, 3, 4, 5, 6, 7, 8, 9, 10));
    });
    expect(gapReads()).toHaveLength(4);
    expect(urls().some((url) => url.includes('before=p5&bestEffort=1'))).toBe(false);
    expect(result.current.hasOlderHistory).toBe(true);

    // Later refreshes connect to the new window and read nothing further back.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(gapReads()).toHaveLength(4);

    // "Load older" continues from the gap and restores the full order.
    await act(async () => {
      await result.current.loadOlderHistory();
    });
    expect(messageTexts(result.current.messages)).toEqual(qaTexts(1, 2, 3, 4, 5, 6, 7, 8, 9, 10));
    expect(result.current.hasOlderHistory).toBe(false);
  });

  test('a reconciliation in progress blocks the next refresh tick', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const threadId = 'thread-reconciling';
    const gapSignals: AbortSignal[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('limit=2&bestEffort=1')) return pageResponse(threadId, [4, 5], 'c-before-4');
      if (url.includes('before=c-before-4')) {
        gapSignals.push(init!.signal!);
        return new Promise<Response>(() => {});
      }
      if (url.endsWith(`/api/agent/threads/${threadId}?limit=24`)) return pageResponse(threadId, [1], null);
      throw new Error(`Unexpected fetch URL: ${url}`);
    }));

    const { result, unmount } = renderChat(threadId);
    await waitFor(() => {
      expect(result.current.historyLoaded).toBe(true);
      expect(gapSignals).toHaveLength(1);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(newestReads()).toHaveLength(1);
    expect(gapSignals).toHaveLength(1);
    expect(messageTexts(result.current.messages)).toEqual(qaTexts(1));

    unmount();
    expect(gapSignals[0]!.aborted).toBe(true);
  });
});

describe('Local diagnostics', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const profile = 'onboarding:native-local:synthetic';
  const options = { agentId: 'fixture', callerToken: 'fixture', model: 'synthetic', codexProfileId: 'local' };

  test.each([200, 202, 409])('explicit Stop waits for a fresh Local cancellation receipt (%i)', async status => {
    let close!: () => void;
    let signal!: AbortSignal;
    const posts: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/chat/stop')) {
        posts.push(JSON.parse(String(init.body)));
        return Response.json({ cancelled: status === 200 }, { status });
      }
      signal = init.signal!;
      return new Response(new ReadableStream({
        start(controller) {
          close = () => controller.close();
          signal.addEventListener('abort', () => controller.error(new DOMException('Stopped', 'AbortError')));
        },
      }), { headers: { 'X-Local-Stop': 'one-use' } });
    });
    const { result } = renderHook(() => useChat(profile, options));
    act(() => { result.current.sendMessage('synthetic'); });
    await waitFor(() => expect(signal).toBeDefined());
    act(() => {
      result.current.stopGeneration(undefined, true);
      result.current.stopGeneration(undefined, true);
    });
    await waitFor(() => expect(posts).toEqual([{ pendingLocalId: 'one-use', agentId: 'fixture', callerToken: 'fixture' }]));
    await waitFor(() => expect(status === 200 ? !result.current.isStreaming : !!result.current.error).toBe(true));
    expect(signal.aborted).toBe(status === 200);
    if (status !== 200) {
      expect(result.current.isStreaming).toBe(true);
      await act(async () => close());
    }
  });

  test.each(['confirmed', 'receipt first', 'rejected', 'lost', 'missing', 'new send', 'new Stop', 'other error', 'other chat'])(
    'fresh Local Stop feedback belongs to its request (%s)', async scenario => {
      let close!: () => void;
      let reply!: (response: Response) => void;
      let lose!: () => void;
      const receipt = new Promise<Response>((resolve, reject) => {
        reply = resolve;
        lose = () => reject(new Error('offline'));
      });
      let sends = 0;
      let stops = 0;
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('/chat/stop')) {
          stops++;
          return stops === 1 ? receipt : new Promise<Response>(() => {});
        }
        sends++;
        if (sends === 2 && scenario === 'new send') return streamResponse([]);
        return new Response(new ReadableStream({
          start(controller) { close = () => controller.close(); },
        }), { headers: { 'X-Local-Stop': `one-use-${sends}` } });
      });
      const { result, rerender } = renderHook((agentId: string) => useChat(profile, { ...options, agentId }),
        { initialProps: options.agentId });
      act(() => { result.current.sendMessage('synthetic'); });
      await waitFor(() => expect(sends).toBe(1));
      act(() => result.current.stopGeneration(undefined, true));
      await waitFor(() => expect(stops).toBe(1));
      const confirm = () => reply(Response.json({ cancelled: true }));
      // Simulate a reader whose EOF is already queued even if abort wins.
      if (scenario === 'receipt first') await act(async () => confirm());
      await act(async () => close());
      expect(result.current.isStreaming).toBe(false);
      if (scenario !== 'receipt first') {
        expect(result.current.error).toBeTruthy();
        expect(result.current.recovery?.kind).toBe('review');
        if (scenario === 'new send' || scenario === 'new Stop') {
          await act(async () => { result.current.sendMessage('next'); });
          expect(sends).toBe(2);
          if (scenario === 'new Stop') {
            act(() => result.current.stopGeneration(undefined, true));
            await waitFor(() => expect(stops).toBe(2));
            await act(async () => close());
          }
          expect(result.current.isStreaming).toBe(false);
        }
        if (scenario === 'other chat') {
          rerender('another');
          expect(result.current.error).toBeNull();
          expect(result.current.recovery).toBeUndefined();
        }
        if (scenario === 'other error' || scenario === 'other chat') {
          act(() => result.current.showError('Independent failure'));
        }
        act(() => result.current.setInput('unsent draft'));
        await act(async () => {
          if (scenario === 'lost') lose();
          else if (scenario === 'rejected') reply(Response.json({ cancelled: false }, { status: 409 }));
          else if (scenario !== 'missing') confirm();
        });
        expect(result.current.input).toBe('unsent draft');
      }
      if (scenario === 'confirmed' || scenario === 'receipt first') {
        expect(result.current.error).toBeNull();
        expect(result.current.recovery).toBeUndefined();
      } else if (scenario === 'other error' || scenario === 'other chat') {
        expect(result.current.error).toBe('Independent failure');
      } else {
        expect(result.current.error).toContain(scenario === 'new send' ? 'could not finish' : 'Could not confirm Stop');
        expect(result.current.recovery?.kind).toBe('review');
      }
      expect(stops).toBe(scenario === 'new Stop' ? 2 : 1);
      expect(sends).toBe(scenario === 'new send' || scenario === 'new Stop' ? 2 : 1);
    },
  );

  test('an actual read failure stays distinct from a readable, unverified conversation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('private fixture'); }));
    const { result } = renderHook(() => useChat(profile, { ...options, initialThreadId: 'saved' }));
    await waitFor(() => expect(result.current.historyLoaded).toBe(true));
    expect(result.current.messages).toHaveLength(0);
    expect(result.current.historyBlocked).toBe(true);
    expect(result.current.error).toContain('Could not read Local history');
    expect(result.current.error).not.toContain('private fixture');
  });

  test.each([
    ['raw', 'could not finish'], ['timeout', 'timed out'], ['engine', 'engine missing'],
    ['installation', 'not installed'], ['interrupted', 'response stopped'], ['transport', 'could not finish'],
  ])('uses fixed guidance with no provider diagnostics (%s)', async (kind, guidance) => {
    let posts = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      posts++;
      if (kind === 'transport') throw new Error('private fixture');
      const key = kind === 'engine' ? 'local.missingEngine' : 'local.notInstalled';
      const error = { message: 'private fixture timeout', additionalDetails: 'private fixture',
        codexErrorInfo: kind === 'timeout' ? { responseStreamDisconnected: { httpStatusCode: 504 } } : null };
      return streamResponse([kind === 'engine' || kind === 'installation'
        ? sse('error', { errorInfo: { kind: 'key', key }, additionalDetails: 'private fixture' })
        : sse('completed', { turnId: 'a', status: kind === 'interrupted' ? 'interrupted' : 'failed', error })]);
    }));
    const { result } = renderHook(() => useChat(profile, options));
    act(() => { result.current.sendMessage('synthetic'); });
    await waitFor(() => expect(result.current.error).toContain(guidance));
    expect(result.current.error).not.toContain('private fixture');
    expect(result.current.errorDetails).toBeNull();
    expect(posts).toBe(1);
  });
});
