import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';
import { createDefaultOnboardingState } from '../../../../shared/types/onboardingState';
import { DESKTOP_HOST_CAPABILITIES } from '../../../../shared/types/hostCapabilities';

const apiMock = vi.hoisted(() => ({
  getProfiles: vi.fn(async () => ({ profiles: [] })),
  createProfile: vi.fn(async (profile: unknown) => ({ success: true, profile })),
  updateProfile: vi.fn(async () => ({ success: true })),
  deleteProfile: vi.fn(async () => ({ success: true })),
  setDefaultProfile: vi.fn(async () => ({ success: true })),
  setFastProfile: vi.fn(async () => ({ success: true })),
}));

const ipcMock = vi.hoisted(() => ({
  download: vi.fn(() => undefined),
  oauth: vi.fn(async (): Promise<{ isConnected: boolean; email?: string }> => ({ isConnected: false })),
  env: vi.fn(async () => ({
    openai: { found: true, envVar: 'OPENAI_API_KEY' },
    anthropic: { found: false },
    openrouter: { found: false },
    groq: { found: false },
    deepseek: { found: false },
    gemini: { found: false },
  })),
  ollama: vi.fn(async () => ({ running: false })),
  lmStudio: vi.fn(async () => ({ running: false })),
  listLatestOnboardingModels: vi.fn(async (providerId: string) => ({
    models: providerId === 'openai'
      ? [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', isDefault: true }]
      : [{ id: `${providerId}-latest`, name: `${providerId} Latest`, isDefault: true }],
  })),
}));

vi.mock('../../../api', async original => ({
  ...(await original<typeof import('../../../api')>()),
  ...apiMock,
}));

vi.mock('../../../ipc', async original => {
  const ipc = await original<typeof import('../../../ipc')>();
  return {
    ...ipc,
    getHostCapabilities: () => DESKTOP_HOST_CAPABILITIES,
    getBrowserProjectModelDownload: () => ipcMock.download,
    onboardingState: { ...ipc.onboardingState, get: async () => ({ state: createDefaultOnboardingState() }) },
    providers: {
      ...ipc.providers,
      listInterpreterProviders: async () => ({ providers: [] }),
      listLatestOnboardingModels: ipcMock.listLatestOnboardingModels,
      getOAuthStatus: ipcMock.oauth,
      listOpenAIOAuthModels: async () => ({
        models: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', isDefault: true }],
      }),
      getEnvApiKeys: ipcMock.env,
      getOllamaStatus: ipcMock.ollama,
      getLmStudioStatus: ipcMock.lmStudio,
    },
  };
});

import { OnboardingProvider, useOnboarding } from '../OnboardingContext';
import { ModelSetupScreen } from './ModelSetupScreen';

function FooterBtn() {
  const { footerConfig } = useOnboarding();
  return (
    <button type="button" onClick={() => footerConfig?.continueAction?.()}>
      {footerConfig?.continueLabel || 'Continue'}
    </button>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  ipcMock.oauth.mockResolvedValue({ isConnected: false });
});

test('desktop onboarding renders unified provider cards with ChatGPT, auto-adds detected env key, and supports un-adding', async () => {
  const user = userEvent.setup();
  const onComplete = vi.fn();

  render(
    <OnboardingProvider>
      <ModelSetupScreen onComplete={onComplete} />
      <FooterBtn />
    </OnboardingProvider>,
  );

  expect(await screen.findByText('ChatGPT')).toBeTruthy();
  expect(screen.getByText('OpenAI API')).toBeTruthy();
  expect(screen.getByText('Google Gemini')).toBeTruthy();
  expect(screen.queryByTestId('provider-card-hosted')).toBeNull();
  expect(screen.queryByText(/sign in to Interpreter|upgrade plan|starter credits/i)).toBeNull();
  expect(screen.getByText('Ollama')).toBeTruthy();
  expect(screen.getByText('LM Studio')).toBeTruthy();
  expect(screen.getByText(/custom model/i)).toBeTruthy();

  await waitFor(() => {
    expect(screen.getByTestId('provider-card-openai-toggle')).toHaveTextContent('Added');
  });
  expect(screen.getAllByText(/GPT-6.3 Astra/).length).toBeGreaterThanOrEqual(2);
  expect(ipcMock.download).not.toHaveBeenCalled();

  await user.click(screen.getByTestId('provider-card-openai-toggle'));
  expect(screen.getByTestId('provider-card-openai-toggle')).toHaveTextContent('Add');
});

test('saving both ChatGPT OAuth and OpenAI API produces non-colliding IDs with undefined providerId on API profiles', async () => {
  const user = userEvent.setup();
  const onComplete = vi.fn();
  ipcMock.oauth.mockResolvedValue({ isConnected: true, email: 'k@example.com' });

  render(
    <OnboardingProvider>
      <ModelSetupScreen onComplete={onComplete} />
      <FooterBtn />
    </OnboardingProvider>,
  );

  await waitFor(() => {
    expect(screen.getByTestId('provider-card-chatgpt-toggle')).toHaveTextContent('Added');
    expect(screen.getByTestId('provider-card-openai-toggle')).toHaveTextContent('Added');
  });

  await user.click(screen.getByRole('button', { name: 'Continue' }));

  await waitFor(() => {
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  const created = apiMock.createProfile.mock.calls.map(([arg]) => arg as {
    id: string;
    provider: string;
    providerId?: string;
  });
  const oauthProfiles = created.filter((p) => p.provider === 'openai-oauth');
  const apiProfiles = created.filter((p) => p.provider === 'api');

  expect(oauthProfiles.length).toBeGreaterThan(0);
  expect(apiProfiles.length).toBeGreaterThan(0);
  for (const p of oauthProfiles) {
    expect(p.id.startsWith('onboarding:openai-')).toBe(true);
    expect(p.providerId).toBe('builtin:openai-oauth');
  }
  for (const p of apiProfiles) {
    expect(p.id.startsWith('onboarding:api-openai-')).toBe(true);
    expect(p.providerId).toBeUndefined();
  }
});
