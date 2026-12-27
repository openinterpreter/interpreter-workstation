import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';
import { createDefaultOnboardingState } from '../../../../shared/types/onboardingState';
import { DESKTOP_HOST_CAPABILITIES } from '../../../../shared/types/hostCapabilities';

const apiMock = vi.hoisted(() => ({
  getProfiles: vi.fn(async () => ({ profiles: [] })),
  createProfile: vi.fn(async (profile: unknown) => ({ success: true, profile })),
  updateProfile: vi.fn(async () => ({ success: true })),
  deleteProfile: vi.fn(async () => ({ success: true })),
  setDefaultProfile: vi.fn(async (defaultProfileId: string) => ({ success: true, defaultProfileId })),
  setFastProfile: vi.fn(async () => ({ success: true })),
}));

const ipcMock = vi.hoisted(() => ({
  check: vi.fn(async (): Promise<import('../../../../shared/types/setupConnection').SetupCheckResult> => 'ok'),
  cancel: vi.fn(async () => ({ success: true })),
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
      checkSetupConnection: ipcMock.check,
      cancelSetupConnection: ipcMock.cancel,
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

  expect(ipcMock.check).not.toHaveBeenCalled();
  await user.click(await screen.findByRole('button', { name: 'Test and save' }));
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

async function openReview() {
  const user = userEvent.setup();
  const onComplete = vi.fn();
  render(<OnboardingProvider><ModelSetupScreen onComplete={onComplete} /><FooterBtn /></OnboardingProvider>);
  await waitFor(() => expect(screen.getByTestId('provider-card-openai-toggle')).toHaveTextContent('Added'));
  await user.click(screen.getByRole('button', { name: 'Continue' }));
  const submit = await screen.findByRole('button', { name: 'Test and save' });
  expect(ipcMock.check).not.toHaveBeenCalled();
  expect(apiMock.createProfile).not.toHaveBeenCalled();
  return { submit, user, onComplete };
}

test('failed checks leave settings intact and can be retried', async () => {
  ipcMock.check.mockResolvedValueOnce('credentials');
  const { submit, user, onComplete } = await openReview();
  await user.click(submit);
  expect(await screen.findByRole('alert')).toHaveTextContent('Check the API key');
  expect(onComplete).not.toHaveBeenCalled();
  expect(apiMock.createProfile).not.toHaveBeenCalled();
  expect(apiMock.updateProfile).not.toHaveBeenCalled();
  expect(apiMock.deleteProfile).not.toHaveBeenCalled();
  expect(apiMock.setDefaultProfile).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
});

test('cancelling a pending check ignores a late success', async () => {
  let finish!: () => void;
  ipcMock.check.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('ok'); }));
  const { submit, user, onComplete } = await openReview();
  await user.click(submit);
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  finish();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(ipcMock.cancel).toHaveBeenCalledOnce();
  expect(apiMock.createProfile).not.toHaveBeenCalled();
  expect(onComplete).not.toHaveBeenCalled();
});

test('can select an installed local model beyond the first three as the checked default', async () => {
  const models = ['one', 'two', 'three', 'four'];
  ipcMock.ollama.mockResolvedValueOnce({
    running: true, models, ollamaModels: models.map(id => ({ id, displayName: id, toolUseSupport: 'supported' })),
  } as import('../../../../shared/types/provider').OllamaStatus);
  const { submit, user, onComplete } = await openReview();
  expect(ipcMock.ollama).toHaveBeenCalledWith('http://127.0.0.1:11434/v1');
  expect(ipcMock.lmStudio).toHaveBeenCalledWith('http://127.0.0.1:1234/v1');
  await user.selectOptions(screen.getByLabelText('Ollama model'), 'four');
  await user.click(screen.getByLabelText('Use Ollama by default'));
  await user.click(submit);
  await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
  expect(ipcMock.check).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ runtime: 'ollama', modelId: 'four' }));
  expect(apiMock.setDefaultProfile).toHaveBeenCalledWith('onboarding:ollama-four');
  expect(apiMock.createProfile).toHaveBeenCalledTimes(2);
});

test('an empty local server never substitutes an uninstalled recommendation', async () => {
  ipcMock.ollama.mockResolvedValueOnce({ running: true });
  const user = userEvent.setup();
  const onComplete = vi.fn();
  render(<OnboardingProvider><ModelSetupScreen onComplete={onComplete} /><FooterBtn /></OnboardingProvider>);
  await waitFor(() => expect(screen.getByTestId('provider-card-openai-toggle')).toHaveTextContent('Added'));
  await user.click(screen.getByTestId('provider-card-ollama-toggle'));
  await user.click(screen.getByRole('button', { name: 'Continue' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('install a model with tool support');
  expect(ipcMock.check).not.toHaveBeenCalled();
  expect(apiMock.createProfile).not.toHaveBeenCalled();
  expect(onComplete).not.toHaveBeenCalled();
});

test('only LM Studio models visible for inference with reported tool support are selectable', async () => {
  ipcMock.lmStudio.mockResolvedValueOnce({
    running: true, inferenceAvailable: true, inferenceModelIds: ['ready', 'unknown'],
    models: ['ready', 'offline'],
    lmStudioModels: ['ready', 'offline', 'unknown'].map(id => ({
      id, displayName: id, toolUseSupport: id === 'unknown' ? 'unknown' : 'supported',
    })),
  } as import('../../../../shared/types/provider').LmStudioStatus);
  const { submit, user, onComplete } = await openReview();
  expect(screen.getByLabelText('LM Studio model')).toHaveTextContent(/^ready$/);
  ipcMock.check.mockResolvedValueOnce('ok').mockResolvedValueOnce('missing');
  await user.click(submit);
  expect(await screen.findByRole('alert')).toHaveTextContent('LM Studio');
  expect(apiMock.createProfile).not.toHaveBeenCalled();
  expect(onComplete).not.toHaveBeenCalled();
});

test('an IPC timeout cancels the check without saving', async () => {
  ipcMock.check.mockImplementationOnce(() => new Promise(() => {}));
  const { submit, onComplete } = await openReview();
  vi.useFakeTimers();
  try {
    fireEvent.click(submit);
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(screen.getByRole('alert')).toHaveTextContent('timed out');
    expect(ipcMock.cancel).toHaveBeenCalledOnce();
    expect(onComplete).not.toHaveBeenCalled();
    expect(apiMock.createProfile).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
