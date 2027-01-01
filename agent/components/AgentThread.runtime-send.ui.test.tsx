import { LayoutContext } from '../../src/contexts/LayoutContext';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { ChatMessage } from '../../src/hooks/use-chat';
import {
  INSUFFICIENT_INTERPRETER_TOKENS_MESSAGE,
} from '../../src/lib/codex/errors';
import {
  addAgentPendingInput,
  clearAgentPendingInputs,
  findAgentPendingInputBySubmittedText,
  getAgentPendingInputs,
} from '../../src/stores/agentPendingInputStore';
import type { AgentModelConfig } from '../../shared/types/model';
import { AgentThread } from './AgentThread';

const rawSendMessage = vi.hoisted(() => vi.fn());
const stopGeneration = vi.hoisted(() => vi.fn());
const stopBackgroundProcess = vi.hoisted(() => vi.fn());
const showError = vi.hoisted(() => vi.fn());
const showToast = vi.hoisted(() => vi.fn());
const getApiUrl = vi.hoisted(() => vi.fn(async (path: string) => path));
const reportActivity = vi.hoisted(() => vi.fn(async () => ({ success: true })));
const consumeStartup = vi.hoisted(() => vi.fn(async () => ({
  success: true,
  startup: {
    initialMessage: 'Fill the selected client intake fields.',
    completionDisposition: 'keep_open' as const,
  },
})));

const useChatState = vi.hoisted(() => ({
  current: {
    messages: [] as ChatMessage[],
    streamingMessage: {
      id: 'assistant-draft',
      role: 'assistant' as const,
      serverMessageId: 'turn_active',
      parts: [],
    } as ChatMessage | null,
    observedActiveTurnId: null as string | null,
    historyLoaded: true, historyBlocked: false,
    isStreaming: true,
    error: null as string | null,
    errorDetails: null as string | null,
    errorEndpointBaseUrl: null as string | null,
    retrying: null as string | null,
    planChecklist: null,
    showError,
    sendMessage: rawSendMessage,
    stopGeneration,
    stopBackgroundProcess,
    threadId: 'thread_active',
  },
}));

vi.mock('../../src/hooks/use-chat', () => ({
  useChat: () => useChatState.current,
  textContent: (message: ChatMessage) => message.parts
    .map((part) => (part.kind === 'text' ? part.content : ''))
    .join(''),
}));

vi.mock('../../src/ipc', () => ({
  getApiUrl,
  profiles: { get: async () => ({ id: 'profile-test', provider: 'api', modelId: 'gpt-test', destinationRevision: 'v1' }) },
  agentTabs: {
    consumeStartup,
    reportActivity,
  },
  tts: {
    getSettings: vi.fn(async () => ({
      settings: {
        voiceResetEnabled: false,
        voiceResetPhrase: '',
      },
    })),
    onSettingsChanged: vi.fn(() => () => undefined),
  },
}));

vi.mock('../../src/contexts/ToastContext', () => ({
  useToast: () => ({ showToast }),
}));

vi.mock('../hooks/useAgentNotifications', () => ({
  useAgentNotifications: () => undefined,
}));

vi.mock('./prompt-kit/thread-messages', () => ({
  ThreadMessages: () => <div data-testid="thread-messages" />,
}));

vi.mock('./composer/ContextPreview', () => ({
  setLastSentContext: vi.fn(),
}));

const modelConfig: AgentModelConfig = {
  provider: 'api',
  modelId: 'gpt-test',
  profileId: 'profile-test',
  destinationRevision: 'v1',
};

describe('AgentThread runtime sends', () => {
  beforeEach(() => {
    useChatState.current = {
      messages: [],
      streamingMessage: {
        id: 'assistant-draft',
        role: 'assistant',
        serverMessageId: 'turn_active',
        parts: [],
      } satisfies ChatMessage,
      observedActiveTurnId: null,
      historyLoaded: true, historyBlocked: false,
      isStreaming: true,
      error: null,
      errorDetails: null,
      errorEndpointBaseUrl: null,
      retrying: null,
      planChecklist: null,
      showError,
      sendMessage: rawSendMessage,
      stopGeneration,
      stopBackgroundProcess,
      threadId: 'thread_active',
    };
    rawSendMessage.mockClear();
    stopGeneration.mockClear();
    stopBackgroundProcess.mockClear();
    showError.mockClear();
    showToast.mockClear();
    getApiUrl.mockClear();
    reportActivity.mockClear();
    consumeStartup.mockClear();
    clearAgentPendingInputs('agent-1');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, turnId: 'turn_active' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })));
  });

  afterEach(() => {
    clearAgentPendingInputs('agent-1');
    vi.unstubAllGlobals();
  });

  test('a held submitted steer stays intact and does not block the next deliberate draft', async () => {
    useChatState.current = { ...useChatState.current, isStreaming: false, streamingMessage: null };
    const prior = {
      id: 'prior', agentId: 'agent-1', draftText: 'old', messageText: 'old', previewText: 'old',
      stage: 'afterNextTool', afterNextToolState: 'submitted', submittedText: 'old',
      contextSnapshot: null, createdAt: 1, heldForRetiredModel: true,
    } as const;
    addAgentPendingInput(prior);
    rawSendMessage.mockImplementationOnce((_text, options) => options.pendingDelivery.finish(true));
    render(<AgentThread agentId="agent-1" callerToken="synthetic" workspacePath="/workspace" isVisible
      modelConfig={modelConfig} onModelConfigUpdate={vi.fn()} />);
    act(() => addAgentPendingInput({ id: 'fresh', agentId: 'agent-1', draftText: 'new', messageText: 'new',
      previewText: 'new', stage: 'endOfTurn', afterNextToolState: null, submittedText: null,
      contextSnapshot: null, createdAt: 2 }));
    expect(rawSendMessage).toHaveBeenCalledOnce();
    expect(rawSendMessage.mock.calls[0][0]).toBe('new');
    expect(getAgentPendingInputs('agent-1')).toEqual([prior]);
  });

  test('unclassified saved history holds drafts, startup and retries without claiming a send', () => {
    useChatState.current = { ...useChatState.current, isStreaming: false, historyBlocked: true };
    addAgentPendingInput({
      id: 'queued', agentId: 'agent-1', draftText: 'draft', messageText: 'draft', previewText: 'draft',
      stage: 'endOfTurn', afterNextToolState: null, submittedText: null, contextSnapshot: null, createdAt: 1,
    });
    render(<AgentThread agentId="agent-1" callerToken="synthetic" workspacePath="/workspace" isVisible startupId="startup"
      codexThreadId="thread_active" modelConfig={modelConfig} onModelConfigUpdate={vi.fn()} />);
    expect(consumeStartup).not.toHaveBeenCalled();
    expect(rawSendMessage).not.toHaveBeenCalled();
    expect(getAgentPendingInputs('agent-1')).toMatchObject([{ id: 'queued', submittedText: null }]);
  });

  test('a synchronous admission refusal retains the queued draft', () => {
    useChatState.current = { ...useChatState.current, isStreaming: false };
    rawSendMessage.mockReturnValue(false);
    render(<AgentThread agentId="agent-1" callerToken="synthetic" workspacePath="/workspace" isVisible
      codexThreadId="thread_active" modelConfig={modelConfig} onModelConfigUpdate={vi.fn()} />);
    act(() => addAgentPendingInput({
      id: 'queued', agentId: 'agent-1', draftText: 'draft', messageText: 'draft', previewText: 'draft',
      stage: 'endOfTurn', afterNextToolState: null, submittedText: null, contextSnapshot: null, createdAt: 1,
    }));
    expect(rawSendMessage).toHaveBeenCalledOnce();
    expect(getAgentPendingInputs('agent-1')).toMatchObject([{ id: 'queued', submittedText: null }]);
  });

  test('retired tabs keep queued steers and cannot consume startup input or dispatch on completion', async () => {
    addAgentPendingInput({
      id: 'queued', agentId: 'agent-1', draftText: 'draft', messageText: 'draft', previewText: 'draft',
      stage: 'afterNextTool', afterNextToolState: 'local', submittedText: null, contextSnapshot: null, createdAt: 1,
    });
    const thread = () => <AgentThread
      agentId="agent-1" callerToken="synthetic" workspacePath="/workspace" isVisible startupId="startup"
      modelConfig={{ provider: 'hosted', modelId: 'interpreter-smart' }}
      onModelConfigUpdate={vi.fn()}
    />;
    const { rerender } = render(thread());
    useChatState.current = { ...useChatState.current, isStreaming: false, streamingMessage: null };
    rerender(thread());
    expect(getAgentPendingInputs('agent-1')).toMatchObject([{ id: 'queued', heldForRetiredModel: true }]);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/chat/steer'))).toBe(false);
    expect(consumeStartup).not.toHaveBeenCalled();
    expect(rawSendMessage).not.toHaveBeenCalled();
  });

  test.each([
    ['lost', () => Promise.reject(new Error('reply unavailable'))],
    ['duplicate', () => Promise.resolve(Response.json({ code: 'submission_already_recorded' }, { status: 409 }))],
    ['journal unavailable', () => Promise.resolve(Response.json({ code: 'submission_receipt_unavailable' }, { status: 503 }))],
    ['malformed success', () => Promise.resolve(new Response('{'))],
    ['wrong-turn success', () => Promise.resolve(Response.json({ ok: true, turnId: 'turn_other' }))],
  ] as const)('holds the original steer ID after a %s reply', async (_kind, reply) => {
    const steer = vi.fn((_request: RequestInit) => reply());
    vi.stubGlobal('fetch', (url: string, request: RequestInit) => (
      url === '/api/agent/chat/steer'
        ? steer(request)
        : Promise.resolve(Response.json({}))
    ));
    const thread = <AgentThread
      agentId="agent-1"
      callerToken="caller-token"
      workspacePath="/workspace"
      isVisible
      modelConfig={modelConfig}
      onModelConfigUpdate={vi.fn()}
    />;
    const { rerender } = render(thread);
    const message = 'same text is not a receipt';
    await act(async () => {
      window.dispatchEvent(new CustomEvent('agent-runtime:send', {
        detail: { tabId: 'agent-1', text: message, workspacePath: '/workspace' },
      }));
    });
    expect(steer).toHaveBeenCalledTimes(1);
    const [request] = steer.mock.calls[0];
    const { clientUserMessageId: id } = JSON.parse(String(request.body));
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(getAgentPendingInputs('agent-1')).toMatchObject([
      { id, afterNextToolState: 'unconfirmed', submittedText: null, stage: 'afterNextTool' },
    ]);
    expect(findAgentPendingInputBySubmittedText('agent-1', message)).toBeNull();

    useChatState.current = { ...useChatState.current, isStreaming: false, streamingMessage: null };
    await act(async () => {
      rerender({ ...thread });
    });
    expect(getAgentPendingInputs('agent-1')).toMatchObject([{ id, afterNextToolState: 'unconfirmed' }]);
    expect(steer).toHaveBeenCalledTimes(1);
    expect(rawSendMessage).not.toHaveBeenCalled();
  });

  test.each([
    ['confirmed', 200, { ok: true, turnId: 'turn_active' }, 'afterNextTool', 'submitted'],
    ['refused', 409, { code: 'active_turn_not_steerable' }, 'endOfTurn', null],
  ] as const)('preserves the distinct %s steer disposition', async (
    _kind, status, payload, stage, afterNextToolState,
  ) => {
    const steer = vi.fn(async () => Response.json(payload, { status }));
    vi.stubGlobal('fetch', (url: string) => (
      url === '/api/agent/chat/steer' ? steer() : Promise.resolve(Response.json({}))
    ));
    render(<AgentThread
      agentId="agent-1"
      callerToken="caller-token"
      workspacePath="/workspace"
      isVisible
      modelConfig={modelConfig}
      onModelConfigUpdate={vi.fn()}
    />);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('agent-runtime:send', {
        detail: { tabId: 'agent-1', text: 'follow up', workspacePath: '/workspace' },
      }));
    });
    expect(steer).toHaveBeenCalledTimes(1);
    expect(getAgentPendingInputs('agent-1')).toMatchObject([{ stage, afterNextToolState }]);
    expect(rawSendMessage).not.toHaveBeenCalled();
  });

  test('routes follow-up runtime sends through steer while a turn is active', async () => {
    render(
      <AgentThread
        agentId="agent-1"
        callerToken="caller-token"
        workspacePath="/workspace"
        isVisible={true}
        modelConfig={modelConfig}
        onModelConfigUpdate={vi.fn()}
      />,
    );

    await act(async () => {
      window.dispatchEvent(new CustomEvent('agent-runtime:send', {
        detail: {
          tabId: 'agent-1',
          text: 'follow up while the model is still working',
          workspacePath: '/workspace',
        },
      }));
    });

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith('/api/agent/chat/steer', expect.objectContaining({
        method: 'POST',
      }));
    });

    expect(rawSendMessage).not.toHaveBeenCalled();

    const steerCall = vi.mocked(fetch).mock.calls.find(([url, request]) => (
      url === '/api/agent/chat/steer' && request?.method === 'POST'
    ));
    expect(steerCall).toBeDefined();
    const [, request] = steerCall!;
    expect(JSON.parse(String(request?.body))).toMatchObject({
      threadId: 'thread_active',
      turnId: 'turn_active',
      clientUserMessageId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      message: 'follow up while the model is still working',
      skills: [],
    });
  });

  test('steers an active turn that this client did not start', async () => {
    useChatState.current = {
      ...useChatState.current,
      streamingMessage: null,
      observedActiveTurnId: 'turn_observed',
    };
    vi.mocked(fetch).mockImplementation(async () => new Response(
      JSON.stringify({ ok: true, turnId: 'turn_observed' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));

    render(
      <AgentThread
        agentId="agent-1"
        callerToken="caller-token"
        workspacePath="/workspace"
        isVisible={true}
        modelConfig={modelConfig}
        onModelConfigUpdate={vi.fn()}
      />,
    );

    await act(async () => {
      window.dispatchEvent(new CustomEvent('agent-runtime:send', {
        detail: {
          tabId: 'agent-1',
          text: 'adjust the running task',
          workspacePath: '/workspace',
        },
      }));
    });

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith('/api/agent/chat/steer', expect.objectContaining({
        method: 'POST',
      }));
    });
    expect(rawSendMessage).not.toHaveBeenCalled();
    const steerCall = vi.mocked(fetch).mock.calls.find(([url]) => url === '/api/agent/chat/steer');
    expect(JSON.parse(String(steerCall?.[1]?.body))).toMatchObject({
      threadId: 'thread_active',
      turnId: 'turn_observed',
      message: 'adjust the running task',
    });
  });

  test('Local holds unrelated startup, queue and editor selection until a deliberate new send', async () => {
    useChatState.current = { ...useChatState.current, isStreaming: false, streamingMessage: null, threadId: '' };
    addAgentPendingInput({ id: 'prior', agentId: 'agent-1', draftText: 'held', messageText: 'held', previewText: 'held',
      stage: 'endOfTurn', afterNextToolState: null, submittedText: null, contextSnapshot: null, createdAt: 1 });
    const getWorkstationContext = vi.fn();
    render(<LayoutContext.Provider value={{ getWorkstationContext } as never}>
      <AgentThread agentId="agent-1" callerToken="fixture" isVisible startupId="old"
        initialMessage="held" requestId="prior" onModelConfigUpdate={vi.fn()}
        modelConfig={{ provider: 'local', modelId: 'exact', profileId: 'onboarding:native-local:exact',
          codexProfileId: 'local', wireApi: 'chat', useResponsesApi: false }} />
    </LayoutContext.Provider>);
    expect(consumeStartup).not.toHaveBeenCalled();
    expect(rawSendMessage).not.toHaveBeenCalled();
    expect(getAgentPendingInputs('agent-1')[0]?.heldForRetiredModel).toBe(true);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('agent-runtime:send', { detail: { tabId: 'agent-1', text: 'synthetic' } }));
    });
    expect(rawSendMessage).toHaveBeenCalledOnce();
    expect(rawSendMessage.mock.calls[0][0] === 'synthetic').toBe(true);
    expect(getWorkstationContext).not.toHaveBeenCalled();
  });

  test('consumes backend-owned startup payloads and sends the startup message', async () => {
    useChatState.current = {
      ...useChatState.current,
      streamingMessage: {
        id: 'assistant-idle',
        role: 'assistant',
        serverMessageId: 'turn_idle',
        parts: [],
      },
      isStreaming: false,
      threadId: '',
    };
    const onStartupConsumed = vi.fn();

    render(
      <AgentThread
        agentId="agent-1"
        callerToken="caller-token"
        startupId="startup-123"
        workspacePath="/workspace"
        isVisible={true}
        modelConfig={modelConfig}
        onModelConfigUpdate={vi.fn()}
        onStartupConsumed={onStartupConsumed}
      />,
    );

    await waitFor(() => {
      expect(consumeStartup).toHaveBeenCalledWith({
        agentId: 'agent-1',
        startupId: 'startup-123',
      });
    });

    expect(onStartupConsumed).toHaveBeenCalledWith('agent-1', 'startup-123');
    expect(rawSendMessage).toHaveBeenCalledWith(
      'Fill the selected client intake fields.',
      {
        attachments: undefined,
      },
    );
  });

  test('does not prompt for payment when a saved chat contains a legacy credit error', async () => {
    useChatState.current = {
      ...useChatState.current,
      isStreaming: false,
      error: INSUFFICIENT_INTERPRETER_TOKENS_MESSAGE,
    };

    render(
      <AgentThread
        agentId="agent-1"
        callerToken="caller-token"
        workspacePath="/workspace"
        isVisible={true}
        modelConfig={modelConfig}
        onModelConfigUpdate={vi.fn()}
      />,
    );

    expect(showToast).not.toHaveBeenCalled();
  });

  test('Local activity reports counts without transcript previews or file-derived labels', async () => {
    useChatState.current = { ...useChatState.current, isStreaming: false, streamingMessage: null,
      messages: [{ id: 'private', role: 'user', parts: [{ kind: 'text', content: 'private-fixture.png' }] }] };
    render(<AgentThread agentId="agent-1" callerToken="fixture" isVisible onModelConfigUpdate={vi.fn()}
      modelConfig={{ provider: 'local', modelId: 'exact', profileId: 'onboarding:native-local:exact',
        codexProfileId: 'local', wireApi: 'chat', useResponsesApi: false }} />);
    await waitFor(() => expect(reportActivity).toHaveBeenCalled());
    expect(JSON.stringify(reportActivity.mock.calls).includes('private-fixture')).toBe(false);
    expect(JSON.stringify(reportActivity.mock.calls).includes('Local')).toBe(true);
  });

  test('reports compact agent activity through local agent tab IPC', async () => {
    useChatState.current = {
      ...useChatState.current,
      messages: [
        {
          id: 'assistant-one',
          role: 'assistant',
          parts: [{ kind: 'text', content: 'I found the selected form fields.' }],
        } satisfies ChatMessage,
      ],
      isStreaming: false,
    };

    render(
      <AgentThread
        agentId="agent-1"
        callerToken="caller-token"
        workspacePath="/workspace"
        isVisible={false}
        modelConfig={modelConfig}
        onModelConfigUpdate={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(reportActivity).toHaveBeenCalledWith({
        agentId: 'agent-1',
        activity: expect.objectContaining({
          label: 'New Agent',
          isRunning: false,
          lastMessagePreview: '',
        }),
      });
    });
    expect(reportActivity).toHaveBeenCalledWith({
      agentId: 'agent-1',
      activity: {
        messageCount: 1,
        unreadCount: 0,
      },
    });
  });

});
