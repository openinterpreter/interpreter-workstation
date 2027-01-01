import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { isLocalChatModel } from './first-reply';
import { FirstReplyNotice } from '../../agent/components/FirstReplyNotice';
import { hasRuntimeRestartContinuation, textContent, useChat } from './use-chat';
import type { BrowserProjectSession } from '../browser-project/host';
import { mapNotificationToUiEvents } from '@/lib/codex/event-mapper';
import { SERVER_METHOD, type AppServerNotification } from '@/lib/codex/protocol';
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
      thread: {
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

describe('first desktop reply', () => {
  const native = (notification: AppServerNotification) =>
    mapNotificationToUiEvents(notification).map(({ event, payload }) => sse(event, payload)).join('');
  const options = { agentId: 'synthetic-agent', callerToken: 'synthetic' };
  const receipt = sse('thread', { threadId: 't' }) +
    sse('turn', { threadId: 't', turnId: 'a', status: 'inProgress' });
  let stream: ReadableStreamDefaultController<Uint8Array>;
  const tick = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const emit = async (events: string) => {
    stream.enqueue(new TextEncoder().encode(events));
    await tick(20);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    ipcMocks.getApiUrl.mockImplementation(async path => path);
    ipcMocks.runtime.onRestarting.mockImplementation(() => () => {});
    ipcMocks.runtime.onRestarted.mockImplementation(() => () => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { stream = controller; },
    }))));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test('thread metadata, user echoes, retries and whitespace cannot postpone the deadline', async () => {
    const { result } = renderHook(() => useChat('test', options));
    act(() => result.current.sendMessage('original'));
    await tick(50_000);
    await emit(receipt + sse('userMessage', { text: 'original', itemId: 'u' }) +
      sse('retrying', { errorInfo: { kind: 'raw', text: 'reconnecting' } }) +
      sse('delta', { text: '  ' }));
    await tick(10_000);
    expect(result.current.firstReplyIssue).toBe('slow');
    expect(fetch).toHaveBeenCalledTimes(1);
    await emit(native({ method: SERVER_METHOD.agentMessageDelta,
      params: { threadId: 't', turnId: 'a', itemId: 'm', delta: 'answer' } }));
    expect(result.current.firstReplyIssue).toBeNull();
    expect(textContent(result.current.streamingMessage!).trim()).toBe('answer');
    await tick(120_000);
    expect(result.current.firstReplyIssue).toBeNull();
  });

  test('an empty stream is never a successful first interaction', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(streamResponse([]));
    const { result } = renderHook(() => useChat('test', options));
    act(() => result.current.sendMessage('original'));
    await tick(1);
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.firstReplyIssue).toBe('unknown');
    expect(telemetryMocks.trackFirstSuccessfulInteraction).not.toHaveBeenCalled();
    expect(messageTexts(result.current.messages)).toEqual(['original']);
  });
  test('timeout before POST permits one explicit retry, repeats preflight and ignores late success', async () => {
    let resolve!: (result: null) => void;
    const beforeSubmit = vi.fn<() => Promise<string | null>>()
      .mockImplementationOnce(() => new Promise(done => { resolve = done; }))
      .mockResolvedValue(null);
    const { result } = renderHook(() => useChat('test', options));
    act(() => {
      result.current.sendMessage('original', { beforeSubmit, workspacePath: '/synthetic' });
      result.current.sendMessage('duplicate', { beforeSubmit });
    });
    await tick(60_000);
    expect(result.current.firstReplyIssue).toBe('unsent');
    expect(result.current.isStreaming).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    act(() => {
      result.current.retryUnsent?.();
      result.current.retryUnsent?.();
    });
    await tick(1);
    resolve(null);
    await tick(1);
    expect(beforeSubmit).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toMatchObject({
      message: 'original', workspacePath: '/synthetic',
    });
    expect(messageTexts(result.current.messages)).toEqual(['original']);
    expect(result.current.isStreaming).toBe(true);
  });

  test('a denied preflight cannot dispatch, including on retry', async () => {
    ipcMocks.getApiUrl.mockRejectedValueOnce(new Error('unavailable'));
    const beforeSubmit = vi.fn().mockResolvedValueOnce(null).mockResolvedValue('refused');
    const { result } = renderHook(() => useChat('test', options));
    act(() => result.current.sendMessage('original', { beforeSubmit }));
    await tick(1);
    act(() => result.current.retryUnsent?.());
    await tick(1);
    expect(result.current.error).toBe('refused');
    expect(fetch).not.toHaveBeenCalled();
  });

  test('a lost POST response is ambiguous, detaching never sends a stop or a retry', async () => {
    let headers!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise(resolve => { headers = resolve; }));
    const { result } = renderHook(() => useChat('test', options));
    act(() => result.current.sendMessage('one'));
    await tick(60_000);
    expect(result.current.firstReplyIssue).toBe('pending');
    act(() => {
      result.current.stopWaiting();
      result.current.retryUnsent?.();
    });
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.firstReplyIssue).toBe('unknown');
    headers(streamResponse([receipt, sse('delta', { text: 'late' })]));
    await tick(100_000);
    expect(result.current.threadId).toBeNull();
    expect(messageTexts(result.current.messages)).toEqual(['one']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('stop uses only the acknowledged turn and remains attached until exact completion', async () => {
    const { result } = renderHook(() => useChat('test', options));
    act(() => result.current.sendMessage('one'));
    await tick(1);
    await emit(receipt + sse('turn', { threadId: 'other', turnId: 'b', status: 'inProgress' }));
    await tick(60_000);
    expect(result.current.firstReplyIssue).toBe('slow');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true }));
    act(() => {
      result.current.stopGeneration();
      result.current.stopGeneration();
    });
    await tick(1);
    expect(result.current.firstReplyIssue).toBe('stopping');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetch).mock.calls[1][0]).toBe('/api/agent/chat/stop');
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[1][1]?.body))).toEqual({ threadId: 't', turnId: 'a' });
    await emit(sse('completed', { turnId: 'b', status: 'interrupted', error: null }));
    await tick(15_000);
    expect(result.current.firstReplyIssue).toBe('stopFailed');
    expect(result.current.isStreaming).toBe(true);
    await emit(native({ method: SERVER_METHOD.turnCompleted, params: {
      threadId: 't', turn: { id: 'a', status: 'interrupted', error: null,
        items: [], itemsView: 'full', startedAt: 1, completedAt: 2, durationMs: 1000 },
    } }));
    // The HTTP connection never closes on its own.
    await tick(1_000);
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.firstReplyIssue).toBe('empty');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(telemetryMocks.trackFirstSuccessfulInteraction).not.toHaveBeenCalled();
  });

  test('local cold start, overlapping native tools and approval time are not stalls', async () => {
    const { result, rerender } = renderHook((pending: boolean) =>
      useChat('test', { ...options, localModel: true, waitingForApproval: pending }), { initialProps: false });
    act(() => result.current.sendMessage('one'));
    await tick(90_000);
    expect(result.current.firstReplyIssue).toBeNull();
    const item = (id: string) => ({ type: 'mcpToolCall' as const, id, server: 'synthetic',
      tool: 'example', arguments: {}, status: 'inProgress' as const, result: null, error: null,
      durationMs: null, mcpAppUi: null, pluginId: null, readOnlyHint: null, appContext: null });
    const start = (id: string) => native({ method: SERVER_METHOD.itemStarted, params: {
      threadId: 't', turnId: 'a', item: item(id), startedAtMs: 1,
    } });
    const finish = (id: string) => native({ method: SERVER_METHOD.itemCompleted, params: {
      threadId: 't', turnId: 'a', item: { ...item(id), status: 'completed' }, completedAtMs: 2,
    } });
    await emit(receipt + start('1') + start('2') + finish('1'));
    await tick(240_000);
    expect(result.current.firstReplyIssue).toBeNull();
    rerender(true);
    await emit(finish('2'));
    await tick(240_000);
    expect(result.current.firstReplyIssue).toBeNull();
    rerender(false);
    await tick(119_999);
    expect(result.current.firstReplyIssue).toBeNull();
    await tick(1);
    expect(result.current.firstReplyIssue).toBe('slow');
    await emit(native({ method: SERVER_METHOD.itemCompleted, params: {
      threadId: 't', turnId: 'a', completedAtMs: 3,
      item: { type: 'agentMessage', id: 'r', phase: 'final_answer', text: 'done',
        memoryCitation: null, delivery: null, questions: null },
    } }));
    expect(result.current.firstReplyIssue).toBeNull();
    expect(textContent(result.current.streamingMessage!)).toBe('done');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('switching threads discards the pending frame and late EOF without overwriting history', async () => {
    const { result, rerender, unmount } = renderHook((initialThreadId: string | undefined) =>
      useChat('test', { ...options, initialThreadId }), { initialProps: undefined as string | undefined });
    act(() => result.current.sendMessage('old'));
    await tick(1);
    const signal = vi.mocked(fetch).mock.calls[0][1]?.signal;
    stream.enqueue(new TextEncoder().encode(receipt + sse('delta', { text: 'old answer' })));
    vi.mocked(fetch).mockImplementation(async () => threadHistoryResponse('new'));
    rerender('new');
    stream.close();
    await tick(100);
    expect(signal?.aborted).toBe(true);
    expect(result.current.threadId).toBe('new');
    expect(messageTexts(result.current.messages)).toEqual(['Historical question', 'Historical answer']);
    expect(result.current.firstReplyIssue).toBeNull();
    unmount();
    await tick(120_000);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/chat/'))).toHaveLength(1);
  });

  function Chat() {
    const chat = useChat('test', options);
    return <>
      <button onClick={() => chat.sendMessage('original')}>Send</button>
      {chat.messages.map(message => <p key={message.id}>{textContent(message)}</p>)}
      {chat.streamingMessage && <p>{textContent(chat.streamingMessage)}</p>}
      {chat.firstReplyIssue && <FirstReplyNotice issue={chat.firstReplyIssue}
        onRetry={chat.retryUnsent} onStop={chat.stopGeneration} onDetach={chat.stopWaiting} />}
    </>;
  }

  test('renders the original message and only the actions safe at each boundary', async () => {
    ipcMocks.getApiUrl.mockImplementationOnce(() => new Promise(() => {}));
    const ui = render(<Chat />);
    fireEvent.click(ui.getByText('Send'));
    await tick(59_999);
    expect(ui.getByText('original')).toBeVisible();
    expect(ui.queryByRole('status')).toBeNull();
    await tick(1);
    expect(ui.getByRole('status')).toHaveTextContent('wasn’t sent');
    fireEvent.click(ui.getByRole('button', { name: 'Retry' }));
    await tick(60_000);
    expect(ui.getAllByText('original')).toHaveLength(1);
    expect(ui.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(ui.getByRole('button', { name: 'Stop waiting' })).toBeVisible();
    await emit(receipt);
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 500 }));
    fireEvent.click(ui.getByRole('button', { name: 'Stop agent' }));
    await tick(1);
    expect(ui.getByRole('status')).toHaveTextContent('Couldn’t confirm');
    fireEvent.click(ui.getByRole('button', { name: 'Stop waiting' }));
    expect(ui.getByRole('status')).toHaveTextContent('Check the chat');
    expect(ui.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test('idle history cannot unlock a live first send or replace its optimistic text', async () => {
    const history = () => Response.json({ thread: {
      id: 't', preview: '', createdAt: 1, updatedAt: 2, status: { type: 'idle' }, turns: [],
    } });
    const pending = new Promise<Response>(() => {});
    vi.mocked(fetch).mockImplementation(async url => String(url).includes('/threads/') ? history() : pending);
    const { result, unmount } = renderHook(() => useChat('test', { ...options, initialThreadId: 't' }));
    await tick(1);
    act(() => result.current.sendMessage('one'));
    await tick(60_000);
    expect(result.current.isStreaming).toBe(true);
    expect(result.current.firstReplyIssue).toBe('pending');
    expect(messageTexts(result.current.messages)).toEqual(['one']);
    const post = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/stream'));
    unmount();
    expect(post?.[1]?.signal?.aborted).toBe(true);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/chat/'))).toHaveLength(1);
  });

  test('a stop during preflight invalidates a late API URL without sending', async () => {
    let resolve!: (url: string) => void;
    ipcMocks.getApiUrl.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const { result } = renderHook(() => useChat('test', options));
    act(() => result.current.sendMessage('cancel me'));
    act(() => {
      result.current.stopGeneration();
      result.current.stopGeneration();
    });
    resolve('/api/agent/chat/stream');
    await tick(100_000);
    expect(result.current.firstReplyIssue).toBe('unsent');
    expect(result.current.isStreaming).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  test('an assigned thread ID and runtime restart do not replace the pending first turn', async () => {
    const { result, rerender } = renderHook((initialThreadId: string | undefined) =>
      useChat('test', { ...options, initialThreadId }), { initialProps: undefined as string | undefined });
    act(() => result.current.sendMessage('one'));
    await tick(1);
    await emit(receipt);
    rerender('t');
    act(() => {
      ipcMocks.runtime.onRestarting.mock.calls.slice(-1)[0]?.[0]();
      ipcMocks.runtime.onRestarted.mock.calls.slice(-1)[0]?.[0]();
    });
    await tick(60_000);
    expect(result.current.firstReplyIssue).toBe('slow');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(false);
    expect(hasRuntimeRestartContinuation('t')).toBe(false);
  });

  test('a buffered answer wins over the timeout even when animation frames are suspended', async () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
    const { result } = renderHook(() => useChat('test', options));
    act(() => result.current.sendMessage('one'));
    await tick(59_999);
    await emit(receipt + sse('delta', { text: 'just in time' }));
    expect(result.current.firstReplyIssue).toBeNull();
    expect(textContent(result.current.streamingMessage!)).toBe('just in time');
    act(() => result.current.stopGeneration());
    await tick(15_000);
    act(() => result.current.stopWaiting());
    expect(messageTexts(result.current.messages)).toEqual(['one', 'just in time']);
  });

  test('a genuinely unsent message can be retried once through to visible completion', async () => {
    ipcMocks.getApiUrl.mockImplementationOnce(() => new Promise(() => {}));
    const ui = render(<Chat />);
    fireEvent.click(ui.getByText('Send'));
    await tick(60_000);
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(ui.getByRole('button', { name: 'Retry' }));
    await tick(1);
    expect(ui.queryByRole('status')).toBeNull();
    await emit(receipt + native({ method: SERVER_METHOD.agentMessageDelta,
      params: { threadId: 't', turnId: 'a', itemId: 'm', delta: 'synthetic reply' } }));
    await emit(sse('completed', { turnId: 'a', status: 'completed', error: null }));
    stream.close();
    await tick(1);
    expect(ui.queryByRole('status')).toBeNull();
    expect(ui.getByText('synthetic reply')).toBeVisible();
    expect(ui.getAllByText('original')).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test.each(['headers', 'disconnect', 'eof'] as const)('a spent retry stays spent after lost %s', async kind => {
    ipcMocks.getApiUrl.mockRejectedValueOnce(new Error('unavailable'));
    const { result } = renderHook(() => useChat('test', options));
    act(() => result.current.sendMessage('original'));
    await tick(1);
    const retry = result.current.retryUnsent!;
    if (kind === 'headers') vi.mocked(fetch).mockRejectedValueOnce(new Error('transport failure'));
    act(retry);
    await tick(1);
    if (kind !== 'headers') {
      await emit(sse('thread', { threadId: 't' }));
      if (kind === 'disconnect') stream.error(new Error('lost acknowledgement'));
      else stream.close();
      await tick(1);
    }
    expect(result.current.firstReplyIssue).toBe('unknown');
    expect(result.current.retryUnsent).toBeUndefined();
    act(retry);
    await tick(120_000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('an unsent retry cannot follow a switch to another chat', async () => {
    ipcMocks.getApiUrl.mockRejectedValueOnce(new Error('unavailable'));
    const { result, rerender } = renderHook((initialThreadId: string | undefined) =>
      useChat('test', { ...options, initialThreadId }), { initialProps: undefined as string | undefined });
    act(() => result.current.sendMessage('original'));
    await tick(1);
    const retry = result.current.retryUnsent!;
    vi.mocked(fetch).mockImplementation(async () => threadHistoryResponse('other'));
    rerender('other');
    await tick(1);
    act(retry);
    await tick(1);
    expect(result.current.firstReplyIssue).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/chat/'))).toBe(false);
    expect(messageTexts(result.current.messages)).toEqual(['Historical question', 'Historical answer']);
  });

  test('a missing turn ID never authorizes a stop, even with partial output', async () => {
    const { result } = renderHook(() => useChat('test', options));
    act(() => result.current.sendMessage('one'));
    await tick(1);
    await emit(sse('thread', { threadId: 't' }) + sse('turn', { threadId: 't', turnId: ' ', status: 'inProgress' }));
    await tick(60_000);
    expect(result.current.firstReplyIssue).toBe('pending');
    await emit(sse('delta', { text: 'partial' }));
    act(() => result.current.stopGeneration());
    expect(result.current.firstReplyIssue).toBe('stopFailed');
    act(() => result.current.stopWaiting());
    expect(messageTexts(result.current.messages)).toEqual(['one', 'partial']);
    expect(result.current.firstReplyIssue).toBe('unknown');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('idle after work is bounded despite duplicate plans, tool events and progress', async () => {
    const { result } = renderHook(() => useChat('test', options));
    act(() => result.current.sendMessage('one'));
    await tick(1);
    const item = { type: 'mcpToolCall', id: 'tool-1', server: 'synthetic', tool: 'example', arguments: {} };
    const update = sse('tool', { phase: 'completed', type: item.type, item: { ...item, status: 'completed' } }) +
      sse('planUpdated', { threadId: 't', turnId: 'a', plan: [{ step: 'wait', status: 'inProgress' }] }) +
      sse('toolDelta', { itemId: 'tool-1', text: 'same status' });
    await emit(receipt + update);
    await tick(50_000);
    await emit(update + sse('tool', { phase: 'started', type: item.type, item: { ...item, status: 'inProgress' } }));
    await tick(10_000);
    expect(result.current.firstReplyIssue).toBe('slow');
    stream.close();
    await tick(1);
    expect(result.current.firstReplyIssue).toBe('unknown');
    expect(result.current.retryUnsent).toBeUndefined();
    expect(telemetryMocks.trackFirstSuccessfulInteraction).not.toHaveBeenCalled();
  });

  test('an exact terminal receipt drains late output and ends even with an unfinished tool', async () => {
    const { result } = renderHook(() => useChat('test', options));
    act(() => result.current.sendMessage('one'));
    await tick(60_000);
    await emit(sse('thread', { threadId: 't' }) + sse('turn', { threadId: 't', turnId: 'a', status: 'completed' }) +
      sse('tool', { phase: 'started', type: 'mcpToolCall',
        item: { id: 'job', type: 'mcpToolCall', server: 'synthetic', tool: 'job', arguments: {}, status: 'inProgress' } }));
    await emit(sse('final', { text: 'late answer', itemId: 'm' }));
    await tick(1_000);
    expect(result.current.firstReplyIssue).toBeNull();
    expect(result.current.isStreaming).toBe(false);
    expect(messageTexts(result.current.messages)).toContain('late answer');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('recognizes local runtimes and loopback endpoints without matching cloud names', () => {
    const api = { provider: 'api', modelId: 'synthetic' } as const;
    expect(isLocalChatModel({ ...api, provider: 'local' })).toBe(true);
    expect(isLocalChatModel({ ...api, codexProfileId: 'lmstudio' })).toBe(true);
    expect(isLocalChatModel({ ...api, codexProfileId: 'ollama-abcd' })).toBe(true);
    expect(isLocalChatModel({ ...api, baseURL: 'http://[::1]:11434/v1' })).toBe(true);
    expect(isLocalChatModel({ ...api, baseURL: 'http://127.0.0.1:9999' })).toBe(true);
    expect(isLocalChatModel({ ...api, codexProfileId: 'ollama-cloud', baseURL: 'https://localhost.invalid' })).toBe(false);
  });

  test('a disconnect after a late partial answer keeps text and cannot retry', async () => {
    const { result } = renderHook(() => useChat('test', options));
    act(() => result.current.sendMessage('one'));
    await tick(60_000);
    await emit(receipt + sse('delta', { text: 'partial' }));
    stream.error(new Error('transport disconnected'));
    await tick(1);
    expect(result.current.firstReplyIssue).toBe('unknown');
    expect(result.current.retryUnsent).toBeUndefined();
    expect(messageTexts(result.current.messages)).toEqual(['one', 'partial']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('a new agent without a thread ID invalidates the old preflight', async () => {
    let resolve!: (url: string) => void;
    ipcMocks.getApiUrl.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const { result, rerender } = renderHook((agentId: string) => useChat('test', { ...options, agentId }),
      { initialProps: 'first' });
    act(() => result.current.sendMessage('old'));
    rerender('second');
    resolve('/api/agent/chat/stream');
    await tick(60_000);
    expect(fetch).not.toHaveBeenCalled();
    expect(result.current.messages).toEqual([]);
    expect(result.current.firstReplyIssue).toBeNull();
    expect(result.current.isStreaming).toBe(false);
  });

  test('invalid request identity keeps the validation error and releases the lock', async () => {
    const { result } = renderHook(() => useChat('test', { ...options, callerToken: '' }));
    act(() => result.current.sendMessage('one'));
    await tick(60_000);
    expect(result.current.error).toContain('require both');
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.retryUnsent).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });
});
