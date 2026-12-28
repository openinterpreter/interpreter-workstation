import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test, vi, beforeEach } from 'vitest';

import { nativeLocalProfile } from '../../shared/nativeLocal';
import { ProfileManager } from './ProfileManager';
import type { Profile } from '../../shared/types/profile';
import type { EnvApiKeysResult } from '../../shared/types/provider';
import type { v2 } from '../../server/handlers/codex-generated-types/index';
import en from '../../shared/locales/en.json';

// Interpreter app-server provider list driving the settings preset picker. These
// are real oix provider ids; buildVisibleProfilePresets maps them to app presets.
function makeProvider(overrides: Partial<v2.InterpreterProvider> & { id: string }): v2.InterpreterProvider {
  return {
    name: overrides.id,
    description: '',
    isCurrent: false,
    configured: false,
    isDefault: false,
    ...overrides,
  };
}

const DEFAULT_RUNTIME_PROVIDERS: v2.InterpreterProvider[] = [
  makeProvider({ id: 'openai', name: 'OpenAI', configured: true }),
  makeProvider({ id: 'openrouter', name: 'OpenRouter' }),
  makeProvider({ id: 'groq', name: 'Groq' }),
  makeProvider({ id: 'deepseek', name: 'DeepSeek' }),
  makeProvider({
    id: 'anthropic',
    name: 'Anthropic',
    description: 'Claude models',
    baseUrl: 'https://api.anthropic.com/v1',
    wireApi: 'messages',
    envKey: 'ANTHROPIC_API_KEY',
  }),
  makeProvider({ id: 'ollama', name: 'Ollama' }),
  makeProvider({ id: 'lmstudio', name: 'LM Studio' }),
  makeProvider({ id: 'openinterpreter_add_compatible_provider', name: 'Custom endpoint' }),
];
import {
  API_BASE_URL_PICKER_EDIT_INPUT_ID,
  API_BASE_URL_PICKER_TRIGGER_ID,
} from '../../shared/element-ids';

const showSelect = vi.hoisted(() => vi.fn());
const apiMocks = vi.hoisted(() => ({
  getProfiles: vi.fn(async () => ({ profiles: [] as Profile[], fastProfileId: null })),
  createProfile: vi.fn(async (profile: unknown) => ({ success: true, profile })),
  updateProfile: vi.fn(async (_id: unknown, profile: unknown) => ({ success: true, profile })),
  deleteProfile: vi.fn(async () => undefined),
  setFastProfile: vi.fn(async (fastProfileId: unknown) => ({ fastProfileId })),
  resetProfile: vi.fn(async () => undefined),
}));

const localBridge = vi.hoisted(() => vi.fn<() => import('../../shared/nativeLocal').NativeLocalIpc | null>(() => null));
const providersMocks = vi.hoisted(() => ({
  saveSetupSelection: vi.fn(async () => 'saved'),
  getEnvApiKeys: vi.fn(async (): Promise<EnvApiKeysResult> => ({
    openai: { found: false },
    anthropic: { found: false },
    openrouter: { found: false },
    groq: { found: false },
    deepseek: { found: false },
  })),
  getEnvApiKey: vi.fn(async (): Promise<{ key: string | null }> => ({ key: null })),
  listInterpreterProviders: vi.fn(async () => ({ providers: [] as v2.InterpreterProvider[] })),
  listInterpreterModels: vi.fn(async (providerId?: string) => {
    // OIX exposes one OpenAI provider for both ChatGPT login and API-key auth.
    if (providerId === 'openai') {
      return { models: [{ id: 'gpt-5.4', name: 'GPT-5.4', isDefault: true }] };
    }
    if (providerId === 'groq') {
      return { models: [{ id: 'llama-3.3-70b', name: 'Llama 3.3 70B', isDefault: true }] };
    }
    return { models: [] };
  }),
  listInterpreterHarnesses: vi.fn(async (_provider: string, _model?: string) => ({
    source: { owner: "fixture/0", legacy: true },
    harnesses: [{
      label: 'Native Codex',
      description: 'Use the native Codex harness.',
      isRecommended: true,
    }] as v2.InterpreterHarness[],
  })),
  listOpenAIOAuthModels: vi.fn(async () => ({ models: [] })),
  listOpenRouterModels: vi.fn(async () => ({ models: [], fetchedAt: Date.now(), stale: false })),
  listDeepSeekModels: vi.fn(async () => ({
    models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', isDefault: true }],
  })),
  getOllamaStatus: vi.fn(async () => ({ running: false, models: [] })),
  getLmStudioStatus: vi.fn(async () => ({ running: false, models: [] })),
  getOAuthStatus: vi.fn(async () => ({ isConnected: false })),
  probeResponsesApiSupport: vi.fn(async () => ({ reachable: true, supported: true })),
  initiateOAuth: vi.fn(async () => ({ authUrl: 'https://example.com', flowId: 'flow-1' })),
  disconnectOAuth: vi.fn(async () => undefined),
  runClaudeLogin: vi.fn(async () => undefined),
  getClaudeCodeStatus: vi.fn(async () => ({ installed: true, loggedIn: true })),
  getCodexStatus: vi.fn(async () => ({ installed: true, loggedIn: true })),
}));

vi.mock('../api', () => apiMocks);

vi.mock('../hooks/useProfileStatuses', () => ({
  useProfileStatuses: () => ({ statuses: {}, loading: false }),
}));

vi.mock('@/ipc', () => ({
  getNativeLocal: localBridge,
  providers: providersMocks,
  showSelect,
  openExternal: vi.fn(),
}));

describe('ProfileManager', () => {
  const noEnvKeys: EnvApiKeysResult = {
    openai: { found: false },
    anthropic: { found: false },
    openrouter: { found: false },
    groq: { found: false },
    deepseek: { found: false },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.updateProfile.mockImplementation(async (_id, profile) => {
      const saved = { ...(profile as Profile) };
      if (saved.harness === 'auto') delete saved.harness;
      return { success: true, profile: saved };
    });
    apiMocks.getProfiles.mockResolvedValue({ profiles: [], fastProfileId: null });
    providersMocks.getEnvApiKeys.mockResolvedValue(noEnvKeys);
    providersMocks.getEnvApiKey.mockResolvedValue({ key: null as string | null });
    providersMocks.listInterpreterProviders.mockResolvedValue({ providers: DEFAULT_RUNTIME_PROVIDERS });
    providersMocks.listDeepSeekModels.mockResolvedValue({
      models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', isDefault: true }],
    });
    providersMocks.probeResponsesApiSupport.mockResolvedValue({ reachable: true, supported: true });
  });

  test('disables Create Model for API presets without a usable key until one is entered', async () => {
    const user = userEvent.setup();

    render(<ProfileManager startInNewProfile />);

    await user.click((await screen.findByText('OpenAI API')).closest('button') as HTMLButtonElement);

    const createButton = await screen.findByRole('button', { name: en['settings.profiles.detail.createModel'] });
    await waitFor(() => {
      expect(createButton).toBeDisabled();
    });

    await user.type(screen.getByPlaceholderText(en['settings.profiles.provider.api.apiKeyPlaceholder']), 'sk-entered');

    await waitFor(() => {
      expect(createButton).toBeEnabled();
    });
  });

  test('enables Create Model for API presets when a matching env key is available', async () => {
    const user = userEvent.setup();

    providersMocks.getEnvApiKeys.mockResolvedValue({
      openai: { found: true, masked: 'sk-e...env' },
      anthropic: { found: false },
      openrouter: { found: false },
      groq: { found: false },
      deepseek: { found: false },
    } as EnvApiKeysResult);
    providersMocks.getEnvApiKey.mockResolvedValue({ key: 'sk-env-openai' as string | null });

    render(<ProfileManager startInNewProfile />);

    await user.click((await screen.findByText('OpenAI API')).closest('button') as HTMLButtonElement);

    const createButton = await screen.findByRole('button', { name: en['settings.profiles.detail.createModel'] });
    await waitFor(() => {
      expect(createButton).toBeEnabled();
    });
  });

  test('skips Responses support probe when API profile explicitly uses Chat Completions', async () => {
    const user = userEvent.setup();
    providersMocks.probeResponsesApiSupport.mockResolvedValue({ reachable: true, supported: false });

    render(<ProfileManager startInNewProfile />);

    await user.click((await screen.findByText('Custom API')).closest('button') as HTMLButtonElement);
    await user.clear(screen.getByTestId(API_BASE_URL_PICKER_EDIT_INPUT_ID));
    await user.type(screen.getByTestId(API_BASE_URL_PICKER_EDIT_INPUT_ID), 'https://llm.example.internal/v1');
    await user.type(await screen.findByPlaceholderText(en['settings.profiles.provider.api.modelIdPlaceholder']), 'gpt-5.4-nano');
    await user.type(screen.getByPlaceholderText(en['settings.profiles.provider.api.apiKeyPlaceholder']), 'sk-entered');
    await user.click(await screen.findByRole('switch', { name: 'Use Chat Completions' }));

    const createButton = await screen.findByRole('button', { name: en['settings.profiles.detail.createModel'] });
    await waitFor(() => {
      expect(createButton).toBeEnabled();
    });
    await user.click(createButton);

    await waitFor(() => {
      expect(apiMocks.createProfile).toHaveBeenCalledWith(expect.objectContaining({ wireApi: 'chat' }));
    });
    expect(providersMocks.probeResponsesApiSupport).not.toHaveBeenCalled();
  }, 15_000);

  test('creates DeepSeek API profiles with Chat Completions without probing Responses support', async () => {
    const user = userEvent.setup();
    providersMocks.probeResponsesApiSupport.mockResolvedValue({ reachable: true, supported: false });

    render(<ProfileManager startInNewProfile />);

    await user.click((await screen.findByText('DeepSeek')).closest('button') as HTMLButtonElement);
    await user.type(screen.getByPlaceholderText(en['settings.profiles.provider.api.apiKeyPlaceholder']), 'sk-deepseek');

    const createButton = await screen.findByRole('button', { name: en['settings.profiles.detail.createModel'] });
    await waitFor(() => {
      expect(createButton).toBeEnabled();
    });
    await user.click(createButton);

    await waitFor(() => {
      expect(apiMocks.createProfile).toHaveBeenCalledWith(expect.objectContaining({
        baseURL: 'https://api.deepseek.com',
        codexProfileId: 'deepseek',
        modelId: 'deepseek-v4-flash',
        wireApi: 'chat',
        useResponsesApi: false,
      }));
    });
    expect(providersMocks.probeResponsesApiSupport).not.toHaveBeenCalled();
  });

  test('creates Anthropic Messages profiles without probing Responses support', async () => {
    const user = userEvent.setup();
    providersMocks.probeResponsesApiSupport.mockResolvedValue({ reachable: true, supported: false });

    render(<ProfileManager startInNewProfile />);

    await user.click((await screen.findByText('Anthropic')).closest('button') as HTMLButtonElement);
    await user.type(
      await screen.findByPlaceholderText(en['settings.profiles.provider.api.modelIdPlaceholder']),
      'claude-sonnet-4-6',
    );
    await user.type(
      screen.getByPlaceholderText(en['settings.profiles.provider.api.apiKeyPlaceholder']),
      'sk-ant-entered',
    );

    const createButton = await screen.findByRole('button', { name: en['settings.profiles.detail.createModel'] });
    await waitFor(() => {
      expect(createButton).toBeEnabled();
    });
    await user.click(createButton);

    await waitFor(() => {
      expect(apiMocks.createProfile).toHaveBeenCalledWith(expect.objectContaining({
        codexProfileId: 'anthropic',
        modelId: 'claude-sonnet-4-6',
        wireApi: 'messages',
      }));
    });
    expect(providersMocks.probeResponsesApiSupport).not.toHaveBeenCalled();
  });

  test('uses OIX-reported environment auth for providers outside the app preset map', async () => {
    const user = userEvent.setup();
    providersMocks.listInterpreterProviders.mockResolvedValue({
      providers: DEFAULT_RUNTIME_PROVIDERS.map((provider) => (
        provider.id === 'anthropic'
          ? { ...provider, configured: true, envKey: 'ANTHROPIC_API_KEY' }
          : provider
      )),
    });

    render(<ProfileManager startInNewProfile />);

    await user.click((await screen.findByText('Anthropic')).closest('button') as HTMLButtonElement);
    await user.type(
      await screen.findByPlaceholderText(en['settings.profiles.provider.api.modelIdPlaceholder']),
      'claude-sonnet-4-6',
    );

    const createButton = await screen.findByRole('button', { name: en['settings.profiles.detail.createModel'] });
    await waitFor(() => {
      expect(createButton).toBeEnabled();
    });
    await user.click(createButton);

    await waitFor(() => {
      expect(apiMocks.createProfile).toHaveBeenCalledWith(expect.objectContaining({
        codexProfileId: 'anthropic',
        environmentKey: 'ANTHROPIC_API_KEY',
        apiKey: undefined,
      }));
    });
  });

  test('describes custom API as supporting Chat Completions or Responses endpoints', async () => {
    render(<ProfileManager startInNewProfile />);

    await screen.findByText('Custom API');

    expect(screen.getByText('Use a supported Chat Completions or Responses API endpoint.')).toBeVisible();
  });

  test('prefills Custom API with the current OpenAI default', async () => {
    const user = userEvent.setup();

    render(<ProfileManager startInNewProfile />);

    await user.click((await screen.findByText('Custom API')).closest('button') as HTMLButtonElement);

    expect(await screen.findByPlaceholderText(en['settings.profiles.detail.modelNamePlaceholder'])).toHaveValue('GPT-6 Sol');
    expect(screen.getByTestId(API_BASE_URL_PICKER_TRIGGER_ID)).toHaveTextContent('Custom endpoint');
    expect(screen.getByTestId(API_BASE_URL_PICKER_EDIT_INPUT_ID)).toHaveValue('https://api.openai.com/v1');
    expect(screen.getByPlaceholderText(en['settings.profiles.provider.api.modelIdPlaceholder'])).toHaveValue('gpt-6-sol');
    expect(screen.getByRole('switch', { name: 'Use Chat Completions' })).toBeVisible();
  });

  test('requires an explicit API key for Custom API even when an OpenAI env key exists', async () => {
    const user = userEvent.setup();
    providersMocks.getEnvApiKeys.mockResolvedValue({
      openai: { found: true, masked: 'sk-e...env' },
      anthropic: { found: false },
      openrouter: { found: false },
      groq: { found: false },
      deepseek: { found: false },
    } as EnvApiKeysResult);

    render(<ProfileManager startInNewProfile />);

    await user.click((await screen.findByText('Custom API')).closest('button') as HTMLButtonElement);

    const createButton = await screen.findByRole('button', { name: en['settings.profiles.detail.createModel'] });
    await waitFor(() => {
      expect(createButton).toBeDisabled();
    });

    await user.type(screen.getByPlaceholderText(en['settings.profiles.provider.api.apiKeyPlaceholder']), 'sk-entered');

    await waitFor(() => {
      expect(createButton).toBeEnabled();
    });
  });

  test('builds the preset list from the Interpreter app-server provider list', async () => {
    render(<ProfileManager startInNewProfile />);

    // API presets come from the runtime list (openai, groq, deepseek...).
    await screen.findByText('OpenAI API');
    expect(screen.getByText('Groq')).toBeVisible();
    expect(screen.getByText('DeepSeek')).toBeVisible();
    expect(screen.getByText('OpenRouter')).toBeVisible();
    // Providers unknown to Workstation still pass through from OIX.
    expect(screen.getByText('Anthropic')).toBeVisible();
    // Custom endpoint preset (openinterpreter_add_compatible_provider).
    expect(screen.getByText('Custom API')).toBeVisible();

    expect(screen.queryByText('Interpreter Models')).toBeNull();
    expect(screen.getByText('Claude Code (Terminal)')).toBeVisible();
    expect(screen.getByText('Codex (Terminal)')).toBeVisible();

    expect(providersMocks.listInterpreterProviders).toHaveBeenCalledWith(true);
  });

  test('hides presets whose runtime provider is absent from the app-server list', async () => {
    providersMocks.listInterpreterProviders.mockResolvedValue({
      providers: [makeProvider({ id: 'groq', name: 'Groq' })],
    });

    render(<ProfileManager startInNewProfile />);

    await screen.findByText('Groq');
    // openai / deepseek / openrouter were not listed, so their cards are gone.
    expect(screen.queryByText('OpenAI API')).not.toBeInTheDocument();
    expect(screen.queryByText('DeepSeek')).not.toBeInTheDocument();
    expect(screen.queryByText('OpenRouter')).not.toBeInTheDocument();
  });

  test('shows an error with retry when the app-server provider list fails', async () => {
    const user = userEvent.setup();
    providersMocks.listInterpreterProviders
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ providers: DEFAULT_RUNTIME_PROVIDERS });

    render(<ProfileManager startInNewProfile />);

    await screen.findByText(en['settings.profiles.presetPicker.failedProviders']);

    await user.click(screen.getByRole('button', { name: en['common.tryAgain'] }));

    await screen.findByText('OpenAI API');
  });

  const fixture: Profile = {
    id: 'custom:fixture', name: 'Fixture model', modelId: 'fixture-a', provider: 'api',
    codexProfileId: 'fixture', baseURL: 'https://fixture.example.test/v1',
    isBuiltin: false, wireApi: 'chat', environmentKey: 'FIXTURE_MODEL_KEY',
  };

  function rebuilt(recommended = 'minimal', owner = 'rebuilt/0') {
    return {
      source: { owner, legacy: false },
      // Synthetic next-generation JSON passes through the pinned IPC type.
      harnesses: ['codex', 'minimal', 'terminus'].map(configName => ({
        id: configName === 'codex' ? null : configName, configName,
        label: 'Display only', description: 'Synthetic', isRecommended: configName === recommended,
      })) as unknown as v2.InterpreterHarness[],
    };
  }

  async function edit(profile: Profile, catalog?: ReturnType<typeof rebuilt>) {
    apiMocks.getProfiles.mockResolvedValue({ profiles: [profile], fastProfileId: null });
    providersMocks.listInterpreterHarnesses.mockResolvedValue(catalog ?? { source: { owner: "fixture/0", legacy: true }, harnesses: [
      { label: 'Native Codex', description: 'Native', isRecommended: true },
      { id: 'minimal', label: 'Minimal', description: 'Shell', isRecommended: false },
      { id: 'fixture-mode', label: 'Custom', description: 'Custom', isRecommended: false },
    ] });
    const user = userEvent.setup();
    const view = render(<ProfileManager />);
    await user.click(await screen.findByText(profile.name));
    return { user, view };
  }

  test('round trips native and minimal and explicitly clears the old override', async () => {
    let stored: Profile = { ...fixture, harness: 'minimal' };
    for (const [before, action, expected] of [
      ['Minimal', '__native_harness__', ''],
      ['Native Codex', 'minimal', 'minimal'],
      ['Minimal', '__automatic_harness__', 'auto'],
    ]) {
      const { user, view } = await edit(stored);
      showSelect.mockResolvedValueOnce(action);
      await user.click(await screen.findByRole('button', { name: before }));
      await user.click(screen.getByRole('button', { name: en['settings.profiles.detail.saveChanges'] }));
      await waitFor(() => expect(apiMocks.updateProfile).toHaveBeenCalled());
      const patch = JSON.parse(JSON.stringify(apiMocks.updateProfile.mock.calls[0][1]));
      expect(patch.harness).toBe(expected);
      stored = { ...stored, ...patch };
      if (patch.harness === 'auto') delete stored.harness;
      apiMocks.updateProfile.mockClear();
      view.unmount();
    }
    await edit(stored);
    expect(await screen.findByRole('button', { name: /Automatic/ })).toBeEnabled();
  });

  test.each([undefined, '', 'minimal', 'fixture-mode'])('retains %s when editing the model ID', async harness => {
    const { user } = await edit({ ...fixture, harness });
    const input = await screen.findByDisplayValue('fixture-a');
    await user.clear(input);
    await user.type(input, 'fixture-b');
    await user.click(screen.getByRole('button', { name: en['settings.profiles.detail.saveChanges'] }));
    await waitFor(() => expect(apiMocks.updateProfile).toHaveBeenCalledTimes(1));
    const saved = JSON.parse(JSON.stringify(apiMocks.updateProfile.mock.calls[0][1]));
    expect(saved.modelId).toBe('fixture-b');
    if (harness === undefined) expect(saved).not.toHaveProperty('harness');
    else expect(saved.harness).toBe(harness);
  });

  test('keeps a failed edit visible for retry without a success transition', async () => {
    const { user } = await edit({ ...fixture, harness: 'minimal' });
    apiMocks.updateProfile.mockResolvedValueOnce({ success: false, profile: fixture });
    const save = await screen.findByRole('button', { name: en['settings.profiles.detail.saveChanges'] });
    await user.click(save);
    expect(await screen.findByRole('alert')).toHaveTextContent(/save/i);
    expect(save).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Minimal' })).toBeVisible();
    await user.click(save);
    await waitFor(() => expect(apiMocks.updateProfile).toHaveBeenCalledTimes(2));
  });

  test('creates native explicitly and keeps a rejected onboarding draft open', async () => {
    const user = userEvent.setup();
    const proceed = vi.fn();
    apiMocks.createProfile.mockRejectedValueOnce(Error('Synthetic rejection'));
    render(<ProfileManager startInNewProfile onboardingMode onSetDefaultAndContinue={proceed} />);
    await user.click((await screen.findByText('DeepSeek')).closest('button') as HTMLButtonElement);
    await user.type(screen.getByPlaceholderText(en['settings.profiles.provider.api.apiKeyPlaceholder']), 'fixture');
    showSelect.mockResolvedValueOnce('__native_harness__');
    await user.click(await screen.findByRole('button', { name: /Automatic/ }));
    const save = screen.getByRole('button', { name: 'Save and continue' });
    await user.click(save);
    expect(await screen.findByRole('alert')).toHaveTextContent(/save/i);
    expect(proceed).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Native Codex' })).toBeVisible();
    await user.click(save);
    await waitFor(() => expect(proceed).toHaveBeenCalledWith(expect.objectContaining({ harness: '' })));
  });

  const saveLabel = en['settings.profiles.detail.saveChanges'];

  test.each([['codex', 'Codex'], ['minimal', 'Simple']])('shows only offered modes and inherits the server’s %s recommendation', async (name, label) => {
    const { user } = await edit(fixture, rebuilt(name));
    const control = await screen.findByRole('button', { name: new RegExp(label + ' recommended', 'i') });
    expect(screen.getByText(/Loaded chats keep their harness/)).toBeVisible();
    expect(screen.getByText(/Simple harness works in both/)).toBeVisible();
    showSelect.mockResolvedValueOnce(null);
    await user.click(control);
    expect(showSelect.mock.calls[0][0]).toEqual([
      { value: 'codex', label: 'Codex' }, { value: 'minimal', label: 'Simple' },
      { value: 'terminus', label: 'Terminus' },
    ]);
    expect(showSelect.mock.calls[0][1]).toBeUndefined();
    await user.click(screen.getByRole('button', { name: saveLabel }));
    await waitFor(() => expect(apiMocks.updateProfile).toHaveBeenCalledOnce());
    expect(apiMocks.updateProfile.mock.calls[0][1]).not.toHaveProperty('harness');
  });

  test('persists explicit rebuilt modes, reopens and resets separately from the three choices', async () => {
    let stored = { ...fixture };
    for (const [before, action] of [
      [/Simple recommended/, 'codex'], [/^Codex$/, 'minimal'], [/^Simple$/, 'terminus'], [/^Terminus$/, 'auto'],
    ] as const) {
      const { user, view } = await edit(stored, rebuilt());
      const trigger = await screen.findByRole('button', { name: before });
      if (action === 'auto') {
        await user.click(screen.getByRole('button', { name: 'Use runtime settings' }));
        expect(screen.getByRole('button', { name: /Simple recommended/ })).toBeVisible();
      } else {
        showSelect.mockResolvedValueOnce(action);
        await user.click(trigger);
      }
      await user.click(screen.getByRole('button', { name: saveLabel }));
      await waitFor(() => expect(apiMocks.updateProfile).toHaveBeenCalledOnce());
      const patch = apiMocks.updateProfile.mock.calls[0][1] as Profile;
      expect(patch.harness).toBe(action);
      stored = { ...patch };
      if (action === 'auto') delete stored.harness;
      apiMocks.updateProfile.mockClear();
      view.unmount();
    }
    await edit(stored, rebuilt('codex'));
    expect(await screen.findByRole('button', { name: /Codex recommended/ })).toBeEnabled();
  });

  test('an unavailable saved choice cannot be saved or reselected from a forged native menu result', async () => {
    const catalog = rebuilt();
    catalog.harnesses.pop();
    const { user } = await edit({ ...fixture, harness: 'terminus' }, catalog);
    const menu = await screen.findByRole('button', { name: 'Unavailable' });
    expect(screen.getByRole('button', { name: saveLabel })).toBeDisabled();
    showSelect.mockResolvedValueOnce('terminus');
    await user.click(menu);
    expect(showSelect.mock.calls[0][0]).toHaveLength(2);
    expect(screen.getByRole('button', { name: saveLabel })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Use runtime settings' }));
    await user.click(screen.getByRole('button', { name: saveLabel }));
    await waitFor(() => expect(apiMocks.updateProfile).toHaveBeenCalledWith(fixture.id, expect.objectContaining({ harness: 'auto' })));
  });

  test('rejects changed runtime ownership and revoked modes at save without replacing the selection', async () => {
    const { user } = await edit({ ...fixture, harness: 'terminus' }, rebuilt());
    await screen.findByRole('button', { name: 'Terminus' });
    providersMocks.listInterpreterHarnesses.mockResolvedValue(rebuilt('minimal', 'rebuilt/1'));
    await user.click(screen.getByRole('button', { name: saveLabel }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Review/);
    expect(apiMocks.updateProfile).not.toHaveBeenCalled();
    const revoked = rebuilt('minimal', 'rebuilt/1');
    revoked.harnesses.pop();
    providersMocks.listInterpreterHarnesses.mockResolvedValue(revoked);
    await user.click(screen.getByRole('button', { name: saveLabel }));
    expect(await screen.findByRole('button', { name: 'Unavailable' })).toBeVisible();
    expect(apiMocks.updateProfile).not.toHaveBeenCalled();
  });

  test('a delayed model response and an old open menu cannot replace the new model’s choices', async () => {
    const { user } = await edit(fixture, rebuilt());
    let choose!: (value: string) => void;
    showSelect.mockImplementationOnce(() => new Promise<string>(resolve => { choose = resolve; }));
    await user.click(await screen.findByRole('button', { name: /Simple recommended/ }));
    let finish!: (value: ReturnType<typeof rebuilt>) => void;
    const restricted = rebuilt('codex');
    restricted.harnesses.pop();
    providersMocks.listInterpreterHarnesses
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue(restricted);
    const input = await screen.findByDisplayValue('fixture-a');
    await user.clear(input);
    expect(await screen.findByRole('button', { name: /Checking harnesses/ })).toBeDisabled();
    await user.type(input, 'b');
    await screen.findByRole('button', { name: /Codex recommended/ });
    await act(async () => { finish(rebuilt()); choose('terminus'); });
    expect(screen.getByRole('button', { name: /Codex recommended/ })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: saveLabel }));
    await waitFor(() => expect(apiMocks.updateProfile).toHaveBeenCalledOnce());
    expect(apiMocks.updateProfile.mock.calls[0][1]).not.toHaveProperty('harness');
  });

  test('requires a matching persisted selection and keeps the draft open on stale success', async () => {
    const { user } = await edit({ ...fixture, harness: '' }, rebuilt());
    showSelect.mockResolvedValueOnce('terminus');
    await user.click(await screen.findByRole('button', { name: 'Codex' }));
    apiMocks.updateProfile.mockResolvedValueOnce({ success: true, profile: { ...fixture, harness: 'minimal' } });
    await user.click(screen.getByRole('button', { name: saveLabel }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/save/i);
    expect(screen.getByRole('button', { name: 'Terminus' })).toBeEnabled();
  });

  test('creates an explicit rebuilt Codex profile from a null discovery ID', async () => {
    const user = userEvent.setup();
    const proceed = vi.fn();
    providersMocks.listInterpreterHarnesses.mockResolvedValue(rebuilt());
    render(<ProfileManager startInNewProfile onboardingMode onSetDefaultAndContinue={proceed} />);
    await user.click((await screen.findByText('DeepSeek')).closest('button') as HTMLButtonElement);
    await user.type(screen.getByPlaceholderText(en['settings.profiles.provider.api.apiKeyPlaceholder']), 'fixture');
    showSelect.mockResolvedValueOnce('codex');
    await user.click(await screen.findByRole('button', { name: /Simple recommended/ }));
    await user.click(screen.getByRole('button', { name: 'Save and continue' }));
    await waitFor(() => expect(proceed).toHaveBeenCalledWith(expect.objectContaining({ harness: 'codex' })));
  });

  test('known legacy wire incompatibility cannot appear as a selectable Native or Minimal', async () => {
    const { user } = await edit({ ...fixture, harness: '', wireApi: 'messages' });
    const menu = await screen.findByRole('button', { name: 'Unavailable' });
    showSelect.mockResolvedValueOnce(null);
    await user.click(menu);
    expect(showSelect.mock.calls[0][0].map((row: { value: string }) => row.value))
      .toEqual(['__automatic_harness__', 'fixture-mode']);
    expect(screen.getByRole('button', { name: saveLabel })).toBeDisabled();
  });

  test('invalid discovery disables the saved selection and allows a deliberate reset', async () => {
    const duplicate = rebuilt();
    duplicate.harnesses.push(duplicate.harnesses[0]);
    const { user } = await edit({ ...fixture, harness: 'codex' }, duplicate);
    expect(await screen.findByText(/could not be verified/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Unavailable' })).toBeDisabled();
    expect(screen.getByRole('button', { name: saveLabel })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Use runtime settings' }));
    expect(screen.getByRole('button', { name: saveLabel })).toBeEnabled();
  });

  test('built-in Local edits only its harness, then reopens and resets without changing the route', async () => {
    const local = nativeLocalProfile({ id: 'fixture', displayName: 'Fixture', sizeBytes: 12, downloaded: true });
    const { user, view } = await edit(local, rebuilt());
    const control = await screen.findByRole('button', { name: /Simple recommended/ });
    expect(providersMocks.listInterpreterHarnesses).toHaveBeenCalledWith('local', 'fixture');
    expect(screen.queryByRole('textbox')).toBeNull();
    showSelect.mockResolvedValueOnce('terminus');
    await user.click(control);
    await user.click(screen.getByRole('button', { name: saveLabel }));
    await waitFor(() => expect(apiMocks.updateProfile).toHaveBeenCalledWith(local.id, { harness: 'terminus' }));
    view.unmount();
    await edit({ ...local, harness: 'terminus' }, rebuilt());
    expect(await screen.findByRole('button', { name: 'Terminus' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Use runtime settings' }));
    await user.click(screen.getByRole('button', { name: saveLabel }));
    await waitFor(() => expect(apiMocks.updateProfile).toHaveBeenLastCalledWith(local.id, { harness: 'auto' }));
    expect(providersMocks.saveSetupSelection).not.toHaveBeenCalled();
    expect(providersMocks.probeResponsesApiSupport).not.toHaveBeenCalled();
  });

  test('a legacy menu cannot offer a native Local mode', async () => {
    const local = nativeLocalProfile({ id: 'fixture', displayName: 'Fixture', sizeBytes: 12, downloaded: true });
    await edit(local);
    expect(await screen.findByText(/Compatible harnesses could not be verified/)).toBeVisible();
    expect(screen.getByRole('button', { name: saveLabel })).toBeDisabled();
  });

  test('switching models cannot silently replace a previous opt-in with the recommendation', async () => {
    const { user } = await edit({ ...fixture, harness: 'terminus' }, rebuilt());
    await screen.findByRole('button', { name: 'Terminus' });
    const restricted = rebuilt('codex');
    restricted.harnesses.pop();
    providersMocks.listInterpreterHarnesses.mockResolvedValue(restricted);
    const input = screen.getByDisplayValue('fixture-a');
    await user.clear(input);
    await user.type(input, 'fixture-b');
    expect(await screen.findByRole('button', { name: 'Unavailable' })).toBeVisible();
    expect(screen.getByRole('button', { name: saveLabel })).toBeDisabled();
    expect(apiMocks.updateProfile).not.toHaveBeenCalled();
    showSelect.mockResolvedValueOnce('minimal');
    await user.click(screen.getByRole('button', { name: 'Unavailable' }));
    await user.click(screen.getByRole('button', { name: saveLabel }));
    await waitFor(() => expect(apiMocks.updateProfile).toHaveBeenCalledWith(fixture.id,
      expect.objectContaining({ harness: 'minimal', modelId: 'fixture-b' })));
  });
});

test('Settings offers verified built-in Local outside API presets, without account or endpoint setup', async () => {
  const user = userEvent.setup();
  const list = vi.fn(async () => ({ engineAvailable: true, models: [
    { id: 'local-model', displayName: 'Small', downloaded: true, sizeBytes: 1234 },
  ] }));
  const acquire = vi.fn();
  localBridge.mockReturnValue({ list, acquire, onProgress: vi.fn(), cancel: vi.fn() });
  providersMocks.listInterpreterProviders.mockResolvedValue({ providers: [
    makeProvider({ id: 'local', name: 'Gateway alias', baseUrl: 'https://example.invalid' }),
  ] });
  render(<ProfileManager />);
  await user.click(await screen.findByText('Check availability'));
  expect(await screen.findByText(/1,234 bytes/)).toBeVisible();
  await user.click(screen.getByText('Use for new chats'));
  await waitFor(() => expect(providersMocks.saveSetupSelection).toHaveBeenCalledOnce());
  expect(await screen.findByText('Small selected for new chats on this device.')).toBeVisible();
  expect(acquire).not.toHaveBeenCalled();
  expect(providersMocks.probeResponsesApiSupport).not.toHaveBeenCalled();
  expect(providersMocks.initiateOAuth).not.toHaveBeenCalled();
});
