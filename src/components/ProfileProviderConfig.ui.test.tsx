import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  API_BASE_URL_PICKER_EDIT_INPUT_ID,
  API_BASE_URL_PICKER_TRIGGER_ID,
  HOSTED_MODEL_PICKER_POPOVER_ID,
  PROFILE_CUSTOM_MODEL_INPUT_ID,
  PROFILE_MODEL_SELECT_ID,
} from '../../shared/element-ids';
import type { Profile } from '../../shared/types/profile';
import type { OAuthStatus } from '../../shared/types/provider';
import { openExternal, writeClipboardText } from '@/ipc';
import { trackOAuthModelListFailed, trackOAuthSignInCompleted, trackOAuthSignInFailed } from '../utils/telemetry';
import { ProfileProviderConfig } from './ProfileProviderConfig';

vi.mock('../utils/telemetry', () => ({
  trackOAuthModelListFailed: vi.fn(),
  trackOAuthSignInStarted: vi.fn(),
  trackOAuthSignInCompleted: vi.fn(),
  trackOAuthSignInFailed: vi.fn(),
}));

const providersMocks = vi.hoisted(() => ({
  listOpenAIOAuthModels: vi.fn(async () => ({ models: [] })),
  listOpenRouterModels: vi.fn(async () => ({ models: [], fetchedAt: Date.now(), stale: false })),
  listInterpreterModels: vi.fn(async (providerId?: string) => {
    // The app-server serves the bundled deepseek catalog without a key.
    if (providerId === 'deepseek') {
      return {
        models: [
          { id: 'deepseek-v4-flash', name: 'deepseek-v4-flash', isDefault: true },
        ] as Array<{ id: string; name: string; isDefault: boolean }>,
      };
    }
    return { models: [] as Array<{ id: string; name: string; isDefault: boolean }> };
  }),
  listDeepSeekModels: vi.fn(async () => ({ models: [] as Array<{ id: string; name: string }> })),
  getOllamaStatus: vi.fn(async () => ({
    running: true,
    models: ['qwen3.5:4b'],
    ollamaModels: [{
      id: 'qwen3.5:4b',
      displayName: 'Qwen3.5 4B',
      toolUseSupport: 'supported',
    }],
    totalChatModels: 1,
  })),
  getLmStudioStatus: vi.fn(async () => ({
    running: true,
    models: ['qwen/qwen3.5-4b'],
    lmStudioModels: [{
      id: 'qwen/qwen3.5-4b',
      displayName: 'Qwen3.5 4B',
      toolUseSupport: 'supported',
    }],
    totalChatModels: 1,
  })),
  getClaudeCodeStatus: vi.fn(async () => ({ installed: true, loggedIn: true })),
  getCodexStatus: vi.fn(async () => ({ installed: true, loggedIn: true })),
  getOAuthStatus: vi.fn(async (): Promise<OAuthStatus> => ({ isConnected: false })),
  initiateOAuth: vi.fn(async () => ({ authUrl: 'https://provider.invalid/', flowId: 'flow-1' })),
  disconnectOAuth: vi.fn(async () => undefined),
  runClaudeLogin: vi.fn(async () => undefined),
}));

vi.mock('@/ipc', () => ({
  openExternal: vi.fn(),
  writeClipboardText: vi.fn(),
  providers: providersMocks,
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true }),
}));

vi.mock('./settings/PlanSection', () => ({
  PlanSectionContent: () => <div>Plan section</div>,
}));

vi.mock('../api', () => ({
  downloadLmStudioModel: vi.fn(async () => ({ success: true })),
  pullOllamaModel: vi.fn(async () => ({ success: true })),
}));

function Harness({ profile, onChangeSpy }: { profile: Profile; onChangeSpy: (updates: Partial<Profile>) => void }) {
  const [currentProfile, setCurrentProfile] = useState(profile);

  return (
    <ProfileProviderConfig
      profile={currentProfile}
      onChange={(updates) => {
        onChangeSpy(updates);
        setCurrentProfile((previous) => ({ ...previous, ...updates }));
      }}
    />
  );
}

describe('ProfileProviderConfig', () => {
  test('marks a persisted API model absent from its provider catalog without switching it', async () => {
    const onChangeSpy = vi.fn();
    const original = providersMocks.listInterpreterModels.getMockImplementation();
    providersMocks.listInterpreterModels.mockResolvedValue({ models: [
      { id: 'gpt-6-sol', name: 'GPT-6 Sol', isDefault: true },
    ] } as never);
    try {
      render(<Harness profile={{
        id: 'api-profile', name: 'Chosen API model', modelId: 'gpt-6.1-sol',
        isBuiltin: false, provider: 'api', apiFormat: 'openai',
        baseURL: 'https://api.openai.com/v1',
      }} onChangeSpy={onChangeSpy} />);

      expect(await screen.findByText(/gpt-6\.1-sol is not in this provider's current selectable model list/)).toBeInTheDocument();
      expect(screen.getByText(/Your selection and billing method were not changed/)).toBeInTheDocument();
      expect(onChangeSpy).not.toHaveBeenCalledWith(expect.objectContaining({ modelId: 'gpt-6-sol' }));
    } finally {
      if (original) providersMocks.listInterpreterModels.mockImplementation(original);
    }
  });

  test('preserves an OAuth model absent from the account catalog and explains the boundary', async () => {
    const onChangeSpy = vi.fn();
    providersMocks.getOAuthStatus.mockResolvedValueOnce({ isConnected: true } as never);
    providersMocks.listOpenAIOAuthModels.mockResolvedValueOnce({ models: [
      { id: 'gpt-6-sol', name: 'GPT-6 Sol', isDefault: true },
    ] } as never);
    render(<Harness profile={{
      id: 'oauth-profile', name: 'Chosen Sol', modelId: 'gpt-6.1-sol',
      isBuiltin: false, provider: 'openai-oauth', providerId: 'builtin:openai-oauth',
    }} onChangeSpy={onChangeSpy} />);

    expect(await screen.findByText(/gpt-6\.1-sol is not in the model list returned/)).toBeInTheDocument();
    expect(screen.getByText(/OpenAI API listing does not establish ChatGPT subscription access/)).toBeInTheDocument();
    expect(onChangeSpy).not.toHaveBeenCalledWith(expect.objectContaining({ modelId: 'gpt-6-sol' }));
  });

  test('allows a local profile to switch to a custom model id', async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();

    render(
      <Harness
        profile={{
          id: 'local-profile',
          name: 'Local Profile',
          modelId: 'qwen3.5:4b',
          isBuiltin: false,
          provider: 'local',
          providerId: 'builtin:local',
          baseURL: 'http://localhost:11434/v1',
        }}
        onChangeSpy={onChangeSpy}
      />,
    );

    const select = await screen.findByTestId(PROFILE_MODEL_SELECT_ID);
    await user.selectOptions(select, '__custom_model__');

    const customInput = await screen.findByTestId(PROFILE_CUSTOM_MODEL_INPUT_ID);
    await user.type(customInput, 'qwen3.5:14b-custom');

    await waitFor(() => {
      expect(screen.getByTestId(PROFILE_CUSTOM_MODEL_INPUT_ID)).toHaveValue('qwen3.5:14b-custom');
    });

    const updates = onChangeSpy.mock.calls.map(([update]) => update);

    expect(updates).toContainEqual({ modelId: '', name: '' });
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      modelId: 'qwen3.5:14b-custom',
      name: 'Qwen3.5:14b Custom',
    });
  });

  test('maps known LM Studio model ids when switching a local profile to Ollama', async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();

    render(
      <Harness
        profile={{
          id: 'local-profile',
          name: 'Local Profile',
          modelId: 'qwen3.5-0.8b',
          isBuiltin: false,
          provider: 'local',
          providerId: 'builtin:local',
          codexProfileId: 'lmstudio',
          baseURL: 'http://localhost:1234/v1',
        }}
        onChangeSpy={onChangeSpy}
      />,
    );

    const runtimeSelect = await screen.findByDisplayValue('LM Studio');
    await user.selectOptions(runtimeSelect, 'ollama');

    await waitFor(() => {
      expect(onChangeSpy).toHaveBeenCalledWith({
        baseURL: 'http://localhost:11434/v1',
        codexProfileId: 'ollama',
        wireApi: 'chat',
        useResponsesApi: false,
        modelId: 'qwen3.5:0.8b',
      });
    });
  });

  test('defaults the local wire API toggle to the Ollama preset (Chat Completions) and lets it switch to Responses', async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();

    render(
      <Harness
        profile={{
          id: 'local-profile',
          name: 'Local Profile',
          modelId: 'qwen3.5:4b',
          isBuiltin: false,
          provider: 'local',
          providerId: 'builtin:local',
          codexProfileId: 'ollama',
          baseURL: 'http://localhost:11434/v1',
        }}
        onChangeSpy={onChangeSpy}
      />,
    );

    const toggle = await screen.findByRole('switch', { name: 'Use Chat Completions' });
    expect(toggle).toBeChecked();

    await waitFor(() => {
      expect(onChangeSpy).toHaveBeenCalledWith(expect.objectContaining({ wireApi: 'chat', useResponsesApi: false }));
    });

    await user.click(toggle);

    await waitFor(() => {
      expect(onChangeSpy).toHaveBeenLastCalledWith(expect.objectContaining({ wireApi: 'responses', useResponsesApi: true }));
    });
  });

  test('defaults the local wire API toggle to the LM Studio preset (Chat Completions) and lets it switch to Responses', async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();

    render(
      <Harness
        profile={{
          id: 'local-profile',
          name: 'Local Profile',
          modelId: 'qwen/qwen3.5-4b',
          isBuiltin: false,
          provider: 'local',
          providerId: 'builtin:local',
          codexProfileId: 'lmstudio',
          baseURL: 'http://localhost:1234/v1',
        }}
        onChangeSpy={onChangeSpy}
      />,
    );

    const toggle = await screen.findByRole('switch', { name: 'Use Chat Completions' });
    expect(toggle).toBeChecked();

    await waitFor(() => {
      expect(onChangeSpy).toHaveBeenCalledWith(expect.objectContaining({ wireApi: 'chat', useResponsesApi: false }));
    });

    await user.click(toggle);

    await waitFor(() => {
      expect(onChangeSpy).toHaveBeenLastCalledWith(expect.objectContaining({ wireApi: 'responses', useResponsesApi: true }));
    });
  });

  test('keeps custom API base url edits in the controlled profile state', async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();

    render(
      <Harness
        profile={{
          id: 'api-profile',
          name: 'API Profile',
          modelId: 'openai/gpt-5.4-mini',
          isBuiltin: false,
          provider: 'api',
          baseURL: 'https://api.openai.com/v1',
          apiFormat: 'openai',
        }}
        onChangeSpy={onChangeSpy}
      />,
    );

    const input = await screen.findByTestId(API_BASE_URL_PICKER_EDIT_INPUT_ID);
    await user.clear(input);
    await user.type(input, 'https://llm.example.internal/v1');

    await waitFor(() => {
      expect(screen.getByTestId(API_BASE_URL_PICKER_EDIT_INPUT_ID)).toHaveValue('https://llm.example.internal/v1');
    });

    const updates = onChangeSpy.mock.calls.map(([update]) => update);

    expect(updates).toContainEqual({
      apiFormat: 'openai',
      apiKey: '',
      baseURL: 'https://api.openai.com/v1',
      codexProfileId: 'openai-api',
      wireApi: 'responses',
      useResponsesApi: true,
    });
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      apiFormat: 'openai',
      apiKey: '',
      baseURL: 'https://llm.example.internal/v1',
      codexProfileId: 'custom',
      wireApi: 'responses',
      useResponsesApi: true,
    });
  });

  test('only enables Chat Completions for API profiles after the explicit toggle is checked', async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();

    render(
      <Harness
        profile={{
          id: 'api-profile',
          name: 'API Profile',
          modelId: 'openai/gpt-5.4-mini',
          isBuiltin: false,
          provider: 'api',
          baseURL: 'https://llm.example.internal/v1',
          apiFormat: 'openai',
        }}
        onChangeSpy={onChangeSpy}
      />,
    );

    const toggle = await screen.findByRole('switch', { name: 'Use Chat Completions' });
    expect(toggle).not.toBeChecked();

    await waitFor(() => {
      expect(onChangeSpy).toHaveBeenCalledWith(expect.objectContaining({ wireApi: 'responses' }));
    });

    await user.click(toggle);

    await waitFor(() => {
      expect(onChangeSpy).toHaveBeenLastCalledWith(expect.objectContaining({ wireApi: 'chat' }));
    });
  });

  test('hides Chat Completions for known API base URL presets', async () => {
    const onChangeSpy = vi.fn();

    render(
      <Harness
        profile={{
          id: 'api-profile',
          name: 'API Profile',
          modelId: 'openai/gpt-5.4-mini',
          isBuiltin: false,
          provider: 'api',
          baseURL: 'https://api.openai.com/v1',
          apiFormat: 'openai',
          wireApi: 'chat',
        }}
        onChangeSpy={onChangeSpy}
      />,
    );

    expect(await screen.findByTestId(API_BASE_URL_PICKER_TRIGGER_ID)).toHaveTextContent('OpenAI');
    expect(screen.queryByRole('switch', { name: 'Use Chat Completions' })).not.toBeInTheDocument();

    await waitFor(() => {
      expect(onChangeSpy).toHaveBeenCalledWith(expect.objectContaining({ wireApi: 'responses' }));
    });
  });

  test('uses Chat Completions for DeepSeek API endpoints', async () => {
    const onChangeSpy = vi.fn();

    render(
      <Harness
        profile={{
          id: 'api-profile',
          name: 'DeepSeek V4 Flash',
          modelId: '',
          isBuiltin: false,
          provider: 'api',
          baseURL: 'https://api.deepseek.com',
          codexProfileId: 'deepseek',
          apiFormat: 'openai',
          wireApi: 'chat',
        }}
        onChangeSpy={onChangeSpy}
      />,
    );

    expect(await screen.findByTestId(API_BASE_URL_PICKER_TRIGGER_ID)).toHaveTextContent('Custom endpoint');
    expect(screen.getByRole('switch', { name: 'Use Chat Completions' })).toBeChecked();

    await waitFor(() => {
      expect(onChangeSpy).toHaveBeenCalledWith(expect.objectContaining({
        codexProfileId: 'deepseek',
        wireApi: 'chat',
        useResponsesApi: false,
      }));
      expect(onChangeSpy).toHaveBeenCalledWith(expect.objectContaining({
        modelId: 'deepseek-v4-flash',
      }));
    });
  });

  test('replaces the DeepSeek model dropdown with the live /models result once a key is present', async () => {
    providersMocks.listDeepSeekModels.mockResolvedValueOnce({
      models: [
        { id: 'deepseek-v4-flash', name: 'deepseek-v4-flash' },
        { id: 'deepseek-v4-turbo', name: 'deepseek-v4-turbo' },
      ],
    });

    render(
      <Harness
        profile={{
          id: 'api-profile',
          name: 'DeepSeek V4 Flash',
          modelId: 'deepseek-v4-flash',
          isBuiltin: false,
          provider: 'api',
          baseURL: 'https://api.deepseek.com',
          codexProfileId: 'deepseek',
          apiFormat: 'openai',
          wireApi: 'chat',
          apiKey: 'sk-deepseek-test',
        }}
        onChangeSpy={vi.fn()}
      />,
    );

    const select = await screen.findByTestId(PROFILE_MODEL_SELECT_ID);

    // The key-authenticated /models result fully replaces the dropdown.
    await waitFor(() => {
      expect(within(select).getByRole('option', { name: 'deepseek-v4-turbo' })).toBeInTheDocument();
    });
    expect(within(select).getByRole('option', { name: 'deepseek-v4-flash' })).toBeInTheDocument();
    expect(providersMocks.listDeepSeekModels).toHaveBeenCalledWith('sk-deepseek-test');
  });

  test('shows an error with retry (no shipped fallback) when the live DeepSeek /models fetch fails', async () => {
    providersMocks.listDeepSeekModels.mockRejectedValueOnce(new Error('HTTP 401'));

    render(
      <Harness
        profile={{
          id: 'api-profile',
          name: 'DeepSeek V4 Flash',
          modelId: 'deepseek-v4-flash',
          isBuiltin: false,
          provider: 'api',
          baseURL: 'https://api.deepseek.com',
          codexProfileId: 'deepseek',
          apiFormat: 'openai',
          wireApi: 'chat',
          apiKey: 'sk-bad-key',
        }}
        onChangeSpy={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(providersMocks.listDeepSeekModels).toHaveBeenCalledWith('sk-bad-key');
    });
    // No silent fallback: the error surfaces and a retry control is offered.
    expect(await screen.findByText(/HTTP 401/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'deepseek-v4-pro' })).not.toBeInTheDocument();
  });

  test('keeps OpenAI base URL in custom endpoint mode when codex profile is custom', async () => {
    const onChangeSpy = vi.fn();

    render(
      <Harness
        profile={{
          id: 'api-profile',
          name: 'GPT-5.4 nano',
          modelId: 'gpt-5.4-nano',
          isBuiltin: false,
          provider: 'api',
          baseURL: 'https://api.openai.com/v1',
          codexProfileId: 'custom',
          apiFormat: 'openai',
        }}
        onChangeSpy={onChangeSpy}
      />,
    );

    expect(await screen.findByTestId(API_BASE_URL_PICKER_TRIGGER_ID)).toHaveTextContent('Custom endpoint');
    expect(screen.getByTestId(API_BASE_URL_PICKER_EDIT_INPUT_ID)).toHaveValue('https://api.openai.com/v1');
    expect(screen.getByPlaceholderText('model-id')).toHaveValue('gpt-5.4-nano');
    expect(screen.getByRole('switch', { name: 'Use Chat Completions' })).toBeVisible();

    await waitFor(() => {
      expect(onChangeSpy).toHaveBeenCalledWith(expect.objectContaining({
        codexProfileId: 'custom',
        wireApi: 'responses',
      }));
    });
  });

  test('describes API endpoints as supporting Chat Completions or Responses', async () => {
    render(
      <Harness
        profile={{
          id: 'api-profile',
          name: 'API Profile',
          modelId: 'openai/gpt-5.4-mini',
          isBuiltin: false,
          provider: 'api',
          baseURL: 'https://llm.example.internal/v1',
          apiFormat: 'openai',
        }}
        onChangeSpy={vi.fn()}
      />,
    );

    expect(await screen.findByText('Use a supported Chat Completions or Responses API endpoint. Your API key is stored locally.')).toBeVisible();
    expect(screen.getByText('Turn this on for Chat Completions endpoints. Leave it off for Responses API endpoints.')).toBeVisible();
  });

  test('fetches the runtime OpenRouter catalog for hosted model browsing', async () => {
    const user = userEvent.setup();
    providersMocks.listInterpreterModels.mockResolvedValue({
      models: [{ id: 'anthropic/claude-3.5-haiku', name: 'Claude Haiku 3.5', isDefault: false }],
    });

    render(
      <Harness
        profile={{
          id: 'hosted-profile',
          name: 'Hosted Profile',
          modelId: 'interpreter-smart',
          isBuiltin: false,
          provider: 'hosted',
          providerId: 'builtin:hosted',
        }}
        onChangeSpy={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /more models/i }));
    await screen.findByTestId(HOSTED_MODEL_PICKER_POPOVER_ID);

    expect(providersMocks.listInterpreterModels).toHaveBeenCalledWith('openrouter');
    expect(await screen.findByText('Claude Haiku 3.5')).toBeVisible();
  });

  test('fetches the runtime OpenRouter catalog for openrouter api model browsing', async () => {
    providersMocks.listInterpreterModels.mockResolvedValue({
      models: [{ id: 'anthropic/claude-3.5-haiku', name: 'Claude Haiku 3.5', isDefault: false }],
    });

    render(
      <Harness
        profile={{
          id: 'openrouter-api-profile',
          name: 'OpenRouter API',
          modelId: 'openai/gpt-5.4',
          isBuiltin: false,
          provider: 'api',
          baseURL: 'https://openrouter.ai/api/v1',
          apiFormat: 'openai',
        }}
        onChangeSpy={vi.fn()}
      />,
    );

    await screen.findByTestId(HOSTED_MODEL_PICKER_POPOVER_ID);
    expect(await screen.findByText('Claude Haiku 3.5')).toBeVisible();
  });

  test('requests OpenAI API-key models from OIX unified openai provider', async () => {
    providersMocks.listInterpreterModels.mockResolvedValue({
      models: [{ id: 'gpt-5.4', name: 'GPT-5.4', isDefault: true }],
    });

    render(
      <Harness
        profile={{
          id: 'openai-api-profile',
          name: 'OpenAI API',
          modelId: 'gpt-5.4',
          isBuiltin: false,
          provider: 'api',
          baseURL: 'https://api.openai.com/v1',
          apiFormat: 'openai',
        }}
        onChangeSpy={vi.fn()}
      />,
    );

    // OIX 0.0.34 exposes one OpenAI provider for both auth experiences.
    await waitFor(() => {
      const requestedProviderIds = providersMocks.listInterpreterModels.mock.calls.map(
        ([providerId]) => providerId,
      );
      expect(requestedProviderIds).toContain('openai');
    });
    const requestedProviderIds = providersMocks.listInterpreterModels.mock.calls.map(
      ([providerId]) => providerId,
    );
    expect(requestedProviderIds).not.toContain('openai_api_key');
  });
});

describe('Settings OpenAI login', () => {
  const deadline = 5 * 60 * 1000;

  afterEach(() => { vi.useRealTimers(); });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  const profile: Profile = {
    id: 'oauth-profile', name: 'Test', modelId: 'chosen',
    isBuiltin: false, provider: 'openai-oauth', providerId: 'builtin:openai-oauth',
  };

  async function setup() {
    vi.useFakeTimers();
    const view = render(<Harness profile={profile} onChangeSpy={vi.fn()} />);
    await act(async () => {});
    const button = screen.getByRole('button', { name: 'Connect OpenAI' });
    expect(button).toBeEnabled();
    providersMocks.getOAuthStatus.mockClear();
    const connect = () => click(/^(Connect OpenAI|Retry)$/);
    return { ...view, button, connect };
  }

  async function click(name: string | RegExp) {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
  }

  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  test('ignores a late success from a timed-out attempt during a manual retry', async () => {
    const { button, connect } = await setup();
    const firstPoll = deferred<OAuthStatus>();
    providersMocks.getOAuthStatus.mockReturnValueOnce(firstPoll.promise);
    await connect();
    await advance(deadline);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(providersMocks.initiateOAuth).toHaveBeenCalledTimes(1);
    expect(providersMocks.getOAuthStatus).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Timed out while waiting for OpenAI connection/)).toBeVisible();
    await connect();
    await act(async () => firstPoll.resolve({ isConnected: true }));
    expect(trackOAuthSignInCompleted).not.toHaveBeenCalled();
    expect(providersMocks.listOpenAIOAuthModels).not.toHaveBeenCalled();
    expect(button).toBeDisabled();
    providersMocks.getOAuthStatus.mockResolvedValueOnce({ isConnected: true });
    await advance(2000);
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    expect(trackOAuthSignInCompleted).toHaveBeenCalledTimes(1);
  });

  test('does not report a timeout after successful sign-in', async () => {
    const { connect } = await setup();
    providersMocks.getOAuthStatus.mockResolvedValueOnce({ isConnected: true });
    await connect();
    await advance(deadline);
    expect(trackOAuthSignInCompleted).toHaveBeenCalledTimes(1);
    expect(trackOAuthSignInFailed).not.toHaveBeenCalled();
  });

  test('allows only one start and ignores its late URL after the deadline', async () => {
    const { button, connect } = await setup();
    const start = deferred<{ authUrl: string; flowId: string }>();
    providersMocks.initiateOAuth.mockReturnValueOnce(start.promise);
    await connect();
    await connect();
    expect(button).toBeDisabled();
    expect(providersMocks.initiateOAuth).toHaveBeenCalledTimes(1);
    await advance(deadline);
    expect(button).toBeEnabled();
    await act(async () => start.resolve({ authUrl: 'https://provider.invalid/', flowId: 'late' }));
    expect(openExternal).not.toHaveBeenCalled();
    expect(trackOAuthSignInFailed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stage: 'timeout' }));
  });

  test('keeps a manual retry busy when the earlier failed attempt would time out', async () => {
    const { button, connect } = await setup();
    providersMocks.getOAuthStatus.mockResolvedValueOnce({ isConnected: false, error: 'Declined' });
    await connect();
    await advance(2000);
    expect(screen.getByText('OpenAI authentication failed')).toBeVisible();
    expect(screen.queryByText('Declined')).toBeNull();
    expect(button).toBeEnabled();
    await connect();
    await advance(deadline - 2000);
    expect(button).toBeDisabled();
    expect(trackOAuthSignInFailed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stage: 'poll' }));
    expect(providersMocks.initiateOAuth).toHaveBeenCalledTimes(2);
  });

  test('recovers from startup and browser failure and preserves the clipboard fallback', async () => {
    const { button, connect } = await setup();
    providersMocks.initiateOAuth.mockRejectedValueOnce(new Error('unavailable'));
    await connect();
    expect(screen.getByText('Failed to start OpenAI connection.')).toBeVisible();
    expect(button).toBeEnabled();

    vi.mocked(openExternal).mockRejectedValue(new Error('no browser'));
    vi.mocked(writeClipboardText).mockRejectedValueOnce(new Error('no clipboard'));
    await connect();
    expect(screen.getByText(/Set a default browser/)).toBeVisible();
    expect(button).toBeEnabled();
    await advance(deadline);
    expect(providersMocks.getOAuthStatus).not.toHaveBeenCalled();
    expect(trackOAuthSignInFailed).toHaveBeenCalledTimes(2);

    await connect();
    expect(screen.getByText(/copied to your clipboard/)).toBeVisible();
    providersMocks.getOAuthStatus.mockResolvedValueOnce({ isConnected: true });
    await advance(2000);
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    expect(providersMocks.disconnectOAuth).not.toHaveBeenCalled();
  });

  test.each(['throw', 'reject', 'response'])('offers safe recovery for a poll failure (%s)', async (kind) => {
    const { connect } = await setup();
    const detail = 'synthetic-private-detail';
    providersMocks.getOAuthStatus.mockImplementationOnce(() => {
      if (kind === 'throw') throw new Error(detail);
      if (kind === 'reject') return Promise.reject(new Error(detail));
      return Promise.resolve({ isConnected: false, error: detail });
    });
    await connect();
    await advance(2000);
    expect(screen.getByRole('alert')).toHaveTextContent('OpenAI authentication failed');
    expect(document.body.textContent).not.toContain(detail);
    expect(JSON.stringify(vi.mocked(trackOAuthSignInFailed).mock.calls)).not.toContain(detail);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    await click('Cancel');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Connect OpenAI' })).toBeEnabled();
    await advance(deadline);
    expect(providersMocks.initiateOAuth).toHaveBeenCalledTimes(1);
    expect(providersMocks.getOAuthStatus).toHaveBeenCalledTimes(1);
    expect(providersMocks.disconnectOAuth).not.toHaveBeenCalled();
  });

  test('cancel stops only the current wait and a late poll cannot affect a new attempt', async () => {
    const { connect } = await setup();
    const poll = deferred<OAuthStatus>();
    providersMocks.getOAuthStatus.mockReturnValueOnce(poll.promise);
    await connect();
    await advance(2000);
    await click('Cancel');
    await connect();
    await act(async () => poll.resolve({ isConnected: true }));
    expect(trackOAuthSignInCompleted).not.toHaveBeenCalled();
    expect(providersMocks.disconnectOAuth).not.toHaveBeenCalled();
    providersMocks.getOAuthStatus.mockResolvedValueOnce({ isConnected: true });
    await advance(2000);
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    await advance(deadline);
    expect(trackOAuthSignInCompleted).toHaveBeenCalledTimes(1);
    expect(trackOAuthSignInFailed).not.toHaveBeenCalled();
  });

  test('cancelling in one Settings view leaves the other view polling', async () => {
    vi.useFakeTimers();
    const first = render(<Harness profile={profile} onChangeSpy={vi.fn()} />);
    const second = render(<Harness profile={{ ...profile, id: 'second' }} onChangeSpy={vi.fn()} />);
    await act(async () => {});
    const a = within(first.container);
    const b = within(second.container);
    await act(async () => {
      fireEvent.click(a.getByRole('button', { name: 'Connect OpenAI' }));
      fireEvent.click(b.getByRole('button', { name: 'Connect OpenAI' }));
    });
    expect(providersMocks.initiateOAuth).toHaveBeenCalledTimes(2);
    fireEvent.click(a.getByRole('button', { name: 'Cancel' }));
    providersMocks.getOAuthStatus.mockClear().mockResolvedValueOnce({ isConnected: true });
    await advance(2000);
    expect(a.getByRole('button', { name: 'Connect OpenAI' })).toBeEnabled();
    expect(b.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    expect(providersMocks.getOAuthStatus).toHaveBeenCalledTimes(1);
    expect(providersMocks.disconnectOAuth).not.toHaveBeenCalled();
  });

  test('retries a stalled initial account check without starting a new login', async () => {
    vi.useFakeTimers();
    const check = deferred<OAuthStatus>();
    providersMocks.getOAuthStatus.mockReturnValueOnce(check.promise);
    render(<Harness profile={profile} onChangeSpy={vi.fn()} />);
    await advance(deadline);
    expect(screen.getByRole('alert')).toHaveTextContent(/Timed out/);
    providersMocks.getOAuthStatus.mockResolvedValueOnce({ isConnected: true });
    await click('Retry');
    await act(async () => check.resolve({ isConnected: false }));
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    expect(providersMocks.initiateOAuth).not.toHaveBeenCalled();
    expect(providersMocks.disconnectOAuth).not.toHaveBeenCalled();
    expect(trackOAuthSignInFailed).not.toHaveBeenCalled();
  });

  test('does not copy a late browser link or start polling after unmount', async () => {
    const { connect, unmount } = await setup();
    const browser = deferred<void>();
    vi.mocked(openExternal).mockReturnValueOnce(browser.promise);
    await connect();
    unmount();
    await act(async () => browser.reject(new Error('browser unavailable')));
    await advance(deadline);
    expect(writeClipboardText).not.toHaveBeenCalled();
    expect(providersMocks.getOAuthStatus).not.toHaveBeenCalled();
    expect(trackOAuthSignInFailed).not.toHaveBeenCalled();
  });

  test('keeps the account connected and redacts catalog exceptions after login', async () => {
    const { connect } = await setup();
    providersMocks.getOAuthStatus.mockResolvedValueOnce({ isConnected: true });
    providersMocks.listOpenAIOAuthModels.mockRejectedValueOnce(new Error('synthetic-private-detail'));
    await connect();
    await advance(deadline);
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    expect(document.body.textContent).not.toContain('synthetic-private-detail');
    expect(JSON.stringify(vi.mocked(trackOAuthModelListFailed).mock.calls)).not.toContain('synthetic-private-detail');
    expect(trackOAuthSignInFailed).not.toHaveBeenCalled();
  });

  test('ignores a stale catalog error after disconnecting and starting a new login', async () => {
    const { connect } = await setup();
    const models = deferred<never>();
    providersMocks.getOAuthStatus.mockResolvedValueOnce({ isConnected: true });
    providersMocks.listOpenAIOAuthModels.mockReturnValueOnce(models.promise);
    await connect();
    await advance(2000);
    expect(providersMocks.listOpenAIOAuthModels).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Disconnect' })); });
    const retry = screen.getByRole('button', { name: 'Connect OpenAI' });
    await act(async () => { fireEvent.click(retry); });
    await act(async () => models.reject(new Error('outdated catalog')));
    expect(trackOAuthModelListFailed).not.toHaveBeenCalled();
    expect(screen.queryByText('outdated catalog')).toBeNull();
    expect(retry).toBeDisabled();
    expect(providersMocks.disconnectOAuth).toHaveBeenCalledTimes(1);
  });

  test('does not start polling when the browser opens after teardown', async () => {
    const { connect, unmount } = await setup();
    const browser = deferred<void>();
    vi.mocked(openExternal).mockReturnValueOnce(browser.promise);
    await connect();
    unmount();
    await act(async () => browser.resolve());
    await advance(deadline);
    expect(providersMocks.getOAuthStatus).not.toHaveBeenCalled();
    expect(trackOAuthSignInFailed).not.toHaveBeenCalled();
    expect(providersMocks.disconnectOAuth).not.toHaveBeenCalled();
  });

  test('retires the in-flight poll and deadline on unmount', async () => {
    const { connect, unmount } = await setup();
    const poll = deferred<OAuthStatus>();
    providersMocks.getOAuthStatus.mockReturnValueOnce(poll.promise);
    await connect();
    await advance(2000);
    unmount();
    await act(async () => poll.resolve({ isConnected: false, error: 'late failure' }));
    await advance(deadline);
    expect(providersMocks.getOAuthStatus).toHaveBeenCalledTimes(1);
    expect(trackOAuthSignInFailed).not.toHaveBeenCalled();
    expect(providersMocks.disconnectOAuth).not.toHaveBeenCalled();
  });
});
