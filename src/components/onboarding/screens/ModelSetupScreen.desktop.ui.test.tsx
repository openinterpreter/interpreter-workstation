import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';
import { checkSetupConnection } from '../../../../server/handlers/setupConnection';
import { createDefaultOnboardingState } from '../../../../shared/types/onboardingState';
import type { SetupSelection, SetupSaveResult } from '../../../../shared/types/setupConnection';
import { DESKTOP_HOST_CAPABILITIES } from '../../../../shared/types/hostCapabilities';

const apiMock = vi.hoisted(() => ({
  getProfiles: vi.fn(async (): Promise<{ profiles: unknown[]; defaultProfileId?: string }> => ({ profiles: [] })),
  createProfile: vi.fn(async (profile: unknown) => ({ success: true, profile })),
  updateProfile: vi.fn(async () => ({ success: true })),
  deleteProfile: vi.fn(async () => ({ success: true })),
  setDefaultProfile: vi.fn(async (defaultProfileId: string) => ({ success: true, defaultProfileId })),
  setFastProfile: vi.fn(async () => ({ success: true })),
}));

const ipcMock = vi.hoisted(() => ({
  save: vi.fn(async (_selection: SetupSelection): Promise<SetupSaveResult> => 'saved'),
  initiate: vi.fn(async () => ({ flowId: 'fixture', authUrl: 'https://example.invalid' })),
  stop: vi.fn(async (_flowId: string) => ({ success: true })),
  open: vi.fn(async () => ({ status: 'opened' })),
  models: vi.fn(async () => ({
    models: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', isDefault: true }],
  })),
  check: vi.fn<typeof checkSetupConnection>(async () => 'ok'),
  cancel: vi.fn(async () => ({ success: true })),
  native: vi.fn<() => import('../../../../shared/nativeLocal').NativeLocalIpc | null>(() => null),
  download: vi.fn(() => undefined),
  oauth: vi.fn(async (): Promise<import('../../../../shared/types/provider').OAuthStatus> => ({ isConnected: false })),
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

vi.mock('../../../utils/telemetry', async original => ({
  ...(await original<typeof import('../../../utils/telemetry')>()),
  trackOAuthSignInStarted: vi.fn(),
  trackOAuthSignInCompleted: vi.fn(),
  trackOAuthSignInFailed: vi.fn(),
}));

vi.mock('../../../utils/authUrl', async original => ({
  ...await original<typeof import('../../../utils/authUrl')>(),
  openAuthUrl: ipcMock.open,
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
    getNativeLocal: ipcMock.native,
    getBrowserProjectModelDownload: () => ipcMock.download,
    onboardingState: { ...ipc.onboardingState, get: async () => ({ state: createDefaultOnboardingState() }) },
    providers: {
      ...ipc.providers,
      listInterpreterProviders: async () => ({ providers: [] }),
      listLatestOnboardingModels: ipcMock.listLatestOnboardingModels,
      initiateOAuth: ipcMock.initiate,
      cancelOAuth: ipcMock.stop,
      saveSetupSelection: ipcMock.save,
      getOAuthStatus: ipcMock.oauth,
      checkSetupConnection: ipcMock.check,
      cancelSetupConnection: ipcMock.cancel,
      listOpenAIOAuthModels: ipcMock.models,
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

  expect(ipcMock.check).not.toHaveBeenCalled();
  await user.click(await screen.findByRole('button', { name: 'Test and save' }));
  await waitFor(() => {
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  const created = ipcMock.save.mock.calls[0][0].profiles;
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
  expect(ipcMock.save).not.toHaveBeenCalled();
  return { submit, user, onComplete };
}

test('failed checks leave settings intact and can be retried', async () => {
  ipcMock.check.mockResolvedValueOnce('credentials');
  const { submit, user, onComplete } = await openReview();
  await user.click(submit);
  expect(await screen.findByRole('alert')).toHaveTextContent('Check the API key');
  expect(onComplete).not.toHaveBeenCalled();
  expect(ipcMock.save).not.toHaveBeenCalled();
  expect(apiMock.updateProfile).not.toHaveBeenCalled();
  expect(apiMock.deleteProfile).not.toHaveBeenCalled();
  expect(apiMock.setDefaultProfile).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
});

test.each([
  ['ECONNREFUSED', /refused.*port/i],
  ['ENETUNREACH', /network.*connection/i],
  ['ENOTFOUND', /resolve.*address/i],
  ['ETIMEDOUT', /timed out.*retry/i],
  ['401', /check the API key.*permissions/i],
  ['missing', /model not listed.*choose another/i],
])('setup explains %s and only rechecks the same model on deliberate retry', async (code, guidance) => {
  const { submit, user, onComplete } = await openReview();
  const request = vi.fn()
    .mockImplementationOnce(async () => {
      if (code === '401') return new Response('synthetic private detail', { status: 401 });
      if (code === 'missing') return Response.json({ data: [{ id: 'another-model' }] });
      const cause = Object.assign(new Error('synthetic private detail'), { code });
      throw Object.assign(new TypeError('fetch failed'), { cause });
    })
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'gpt-6.3-astra' }] }));
  vi.stubEnv('OPENAI_API_KEY', 'synthetic');
  vi.stubGlobal('fetch', request);
  ipcMock.check.mockImplementationOnce(checkSetupConnection).mockImplementationOnce(checkSetupConnection);
  try {
    await user.click(submit);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/OpenAI/);
    expect(alert).toHaveTextContent(guidance);
    expect(alert).not.toHaveTextContent(/synthetic|fetch failed/i);
    expect(request).toHaveBeenCalledOnce();
    expect(ipcMock.save).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(ipcMock.save).toHaveBeenCalledOnce();
    expect(ipcMock.check.mock.calls[1][1]).toEqual(ipcMock.check.mock.calls[0][1]);
    expect(request.mock.calls.map(([url]) => url)).toEqual(Array(2).fill('https://api.openai.com/v1/models'));
    for (const [, options] of request.mock.calls) {
      expect(options.body).toBeUndefined();
      expect(options.redirect).toBe('error');
    }
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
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
  expect(ipcMock.save).not.toHaveBeenCalled();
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
  expect(ipcMock.save).toHaveBeenCalledOnce();
  expect(ipcMock.save.mock.calls[0][0].defaultProfileId).toBe('onboarding:ollama-four');
  expect(ipcMock.save.mock.calls[0][0].profiles).toHaveLength(2);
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
  expect(ipcMock.save).not.toHaveBeenCalled();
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
  expect(ipcMock.save).not.toHaveBeenCalled();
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
    expect(ipcMock.save).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test('shows the actual OpenRouter URL before consent and retries a rejected save', async () => {
  const env = await ipcMock.env();
  ipcMock.env.mockResolvedValueOnce({ ...env, openrouter: { found: true } });
  ipcMock.save.mockResolvedValueOnce('failed');
  const { submit, user, onComplete } = await openReview();
  expect(screen.getByRole('dialog')).toHaveTextContent('https://openrouter.ai/api/v1/models/user');
  expect(screen.getByRole('dialog')).toHaveTextContent('https://api.openai.com/v1/models');
  await user.click(submit);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save model settings');
  expect(onComplete).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Continue' }));
  await user.click(await screen.findByRole('button', { name: 'Test and save' }));
  await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
  expect(ipcMock.save).toHaveBeenCalledTimes(2);
  expect(apiMock.createProfile).not.toHaveBeenCalled();
  expect(apiMock.setDefaultProfile).not.toHaveBeenCalled();
});

test.each(['cancel', 'timeout'])('OAuth model check ignores a stale result after %s and retries', async action => {
  ipcMock.oauth.mockResolvedValue({ isConnected: true });
  const { submit, onComplete } = await openReview();
  expect(screen.getByRole('dialog')).toHaveTextContent(/ChatGPT via the local app-server/);
  let resolveModels!: () => void;
  const result = await ipcMock.models();
  ipcMock.models.mockImplementationOnce(() => new Promise(resolve => { resolveModels = () => resolve(result); }));
  vi.useFakeTimers();
  try {
    fireEvent.click(submit);
    if (action === 'cancel') {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    } else {
      await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
      expect(screen.getByRole('alert')).toHaveTextContent('timed out');
    }
    await act(async () => { resolveModels(); });
    expect(ipcMock.check).not.toHaveBeenCalled();
    expect(ipcMock.save).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
  if (action === 'cancel') fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  fireEvent.click(await screen.findByRole('button', { name: action === 'cancel' ? 'Test and save' : 'Retry' }));
  await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
});

async function signInButton() {
  render(<OnboardingProvider><ModelSetupScreen onComplete={vi.fn()} /><FooterBtn /></OnboardingProvider>);
  const button = await screen.findByTestId('provider-card-chatgpt-toggle');
  await waitFor(() => expect(button).toBeEnabled());
  return button;
}

test.each(['cancel', 'timeout'])('ChatGPT sign-in %s ignores a late status and permits a clean retry', async action => {
  const button = await signInButton();
  let connected!: () => void;
  ipcMock.oauth.mockImplementationOnce(() => new Promise(resolve => {
    connected = () => resolve({ isConnected: true });
  }));
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(button); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    if (action === 'cancel') {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel sign-in' }));
    } else {
      await act(async () => { await vi.advanceTimersByTimeAsync(298000); });
      expect(screen.getByRole('alert')).toHaveTextContent(/timed out/i);
    }
    expect(ipcMock.oauth).toHaveBeenLastCalledWith('openai', 'fixture');
    expect(ipcMock.stop).toHaveBeenCalledExactlyOnceWith('fixture');
    await act(async () => { connected(); });
    expect(button).toBeEnabled();
    expect(button).not.toHaveTextContent('Added');
    expect(ipcMock.models).not.toHaveBeenCalled();
    ipcMock.initiate.mockResolvedValueOnce({ flowId: 'retry', authUrl: 'https://example.invalid' });
    ipcMock.oauth.mockResolvedValueOnce({ isConnected: true, flowId: 'retry' });
    await act(async () => { fireEvent.click(button); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(ipcMock.oauth).toHaveBeenLastCalledWith('openai', 'retry');
    expect(button).toHaveTextContent('Added');
    expect(ipcMock.models).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

test('a busy sign-in gives retry guidance without cancelling another window', async () => {
  const button = await signInButton();
  ipcMock.initiate.mockRejectedValueOnce(new Error('Sign-in already in progress'));
  await act(async () => { fireEvent.click(button); });
  expect(screen.getByRole('alert')).toHaveTextContent(/finish or cancel it, then try again/i);
  expect(button).toBeEnabled();
  expect(ipcMock.open).not.toHaveBeenCalled();
  expect(ipcMock.stop).not.toHaveBeenCalled();
});

test('failure to launch the browser releases the matching login', async () => {
  const button = await signInButton();
  ipcMock.open.mockResolvedValueOnce({ status: 'failed' });
  await act(async () => { fireEvent.click(button); });
  expect(screen.getByRole('alert')).toHaveTextContent(/default browser/i);
  expect(button).toBeEnabled();
  expect(ipcMock.stop).toHaveBeenCalledExactlyOnceWith('fixture');
});

test('unmount after completed sign-in never cancels a connection', async () => {
  const view = render(<OnboardingProvider><ModelSetupScreen onComplete={vi.fn()} /><FooterBtn /></OnboardingProvider>);
  const button = await screen.findByTestId('provider-card-chatgpt-toggle');
  await waitFor(() => expect(button).toBeEnabled());
  ipcMock.oauth.mockResolvedValueOnce({ isConnected: true, flowId: 'fixture' });
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(button); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300000); });
    expect(button).toHaveTextContent('Added');
    view.unmount();
    expect(ipcMock.stop).not.toHaveBeenCalled();
    expect(ipcMock.models).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

test('a shared account response cannot complete onboarding sign-in', async () => {
  const button = await signInButton();
  ipcMock.oauth.mockResolvedValueOnce({ isConnected: true });
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(button); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(button).not.toHaveTextContent('Added');
    expect(ipcMock.stop).toHaveBeenCalledExactlyOnceWith('fixture');
    expect(ipcMock.models).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test('the sign-in deadline includes initiation and a late URL never opens', async () => {
  const button = await signInButton();
  let started!: () => void;
  ipcMock.initiate.mockImplementationOnce(() => new Promise(resolve => {
    started = () => resolve({ flowId: 'late', authUrl: 'https://example.invalid' });
  }));
  vi.useFakeTimers();
  try {
    fireEvent.click(button);
    await act(async () => { await vi.advanceTimersByTimeAsync(300000); });
    expect(screen.getByRole('alert')).toHaveTextContent(/timed out/i);
    await act(async () => { started(); });
    expect(ipcMock.stop).toHaveBeenCalledWith('late');
    expect(ipcMock.open).not.toHaveBeenCalled();
    expect(button).toBeEnabled();
  } finally {
    vi.useRealTimers();
  }
});

test('a lost save acknowledgement never completes setup on a late response', async () => {
  let ack!: () => void;
  ipcMock.save.mockImplementationOnce(() => new Promise(resolve => { ack = () => resolve('saved'); }));
  const { submit, onComplete } = await openReview();
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(submit); });
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(screen.getByRole('alert')).toHaveTextContent('Could not confirm the save');
    await act(async () => { ack(); });
    expect(onComplete).not.toHaveBeenCalled();
    expect(ipcMock.save).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

test('built-in Local explicitly continues with only the verified choice, without a provider test or login', async () => {
  const done = vi.fn();
  const list = vi.fn(async () => ({ engineAvailable: true, models: [
    { id: 'public/exact', displayName: 'Example', sizeBytes: 1000, downloaded: true },
  ] }));
  const acquire = vi.fn();
  ipcMock.native.mockReturnValue({ list, acquire, cancel: vi.fn(), onProgress: vi.fn() });
  render(<OnboardingProvider><ModelSetupScreen onComplete={done} /><FooterBtn /></OnboardingProvider>);
  await screen.findByText('Refresh providers');
  expect(list).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Check availability'));
  fireEvent.click(await screen.findByText('Use Local and continue'));
  await waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(['native-local'], ipcMock.save.mock.calls[0][0].defaultProfileId));
  expect(ipcMock.save.mock.calls[0][0].profiles).toEqual([expect.objectContaining({
    modelId: 'public/exact', codexProfileId: 'local', provider: 'local',
  })]);
  expect(acquire).not.toHaveBeenCalled();
  expect(ipcMock.check).not.toHaveBeenCalled();
  expect(ipcMock.initiate).not.toHaveBeenCalled();
});

test('empty desktop setup confirms the verified Local default before advancing', async () => {
  const done = vi.fn();
  const announce = vi.fn();
  const item = { id: 'public/exact', displayName: 'Example', sizeBytes: 1000, downloaded: false };
  let downloaded = false;
  const acquire = vi.fn(async () => {
    downloaded = true;
    return { model: item.id, sizeBytes: item.sizeBytes };
  });
  ipcMock.env.mockResolvedValue({ ...(await ipcMock.env()), openai: { found: false, envVar: 'OPENAI_API_KEY' } });
  ipcMock.native.mockReturnValue({ list: async () => ({ engineAvailable: true, models: [{ ...item, downloaded }] }),
    acquire, cancel: vi.fn(), onProgress: vi.fn(() => vi.fn()) });
  ipcMock.save.mockImplementationOnce(async selection => {
    apiMock.getProfiles.mockResolvedValue({ profiles: selection.profiles, defaultProfileId: selection.defaultProfileId });
    return 'saved';
  });
  render(<OnboardingProvider><ModelSetupScreen onFirstLocalSelection={announce} onComplete={done} /><FooterBtn /></OnboardingProvider>);
  await screen.findByText('Refresh providers');
  fireEvent.click(screen.getByText('Check availability'));
  fireEvent.click(await screen.findByText('Download and use'));
  await waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(['native-local'], ipcMock.save.mock.calls[0][0].defaultProfileId));
  expect(announce).toHaveBeenCalledOnce();
  expect(acquire).toHaveBeenCalledOnce();
  expect(ipcMock.save).toHaveBeenCalledOnce();
  expect(ipcMock.save.mock.calls[0][0].profiles.map(p => p.modelId)).toEqual([item.id]);
  expect(ipcMock.initiate).not.toHaveBeenCalled();
  expect(ipcMock.check).not.toHaveBeenCalled();
});
