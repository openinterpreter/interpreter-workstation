import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { OnboardingProvider, useOnboarding } from '../OnboardingContext';
import { BROWSER_PROJECT_CAPABILITIES } from '../../../../shared/types/hostCapabilities';

const ipc = vi.hoisted(() => ({
  listInterpreterModels: vi.fn(async () => ({
    models: [
      { id: 'active-model', name: 'Active model', isDefault: true },
      { id: 'unacquired-model', name: 'Unacquired model', isDefault: false },
    ],
  })),
  getOllamaStatus: vi.fn(),
  getLmStudioStatus: vi.fn(),
  getOAuthStatus: vi.fn(),
  download: vi.fn(async (
    _provider: string,
    _model: string,
    callback: (progress: { total: number; completed: number }) => void,
  ) => {
    callback({ total: 100, completed: 100 });
  }),
}));
const api = vi.hoisted(() => ({
  getProfiles: vi.fn(async () => ({ profiles: [] })),
  createProfile: vi.fn(async (profile: unknown) => ({ success: true, profile })),
  updateProfile: vi.fn(),
  deleteProfile: vi.fn(),
  setDefaultProfile: vi.fn(async () => ({ success: true })),
  setFastProfile: vi.fn(),
}));

vi.mock('../../../ipc', async importOriginal => ({
  ...await importOriginal<typeof import('../../../ipc')>(),
  getHostCapabilities: () => BROWSER_PROJECT_CAPABILITIES,
  getBrowserProjectModelDownload: () => ipc.download,
  providers: {
    listInterpreterModels: ipc.listInterpreterModels,
    getOllamaStatus: ipc.getOllamaStatus,
    getLmStudioStatus: ipc.getLmStudioStatus,
    getOAuthStatus: ipc.getOAuthStatus,
  },
}));
vi.mock('../../../hooks/use-interpreter-models', () => ({
  useInterpreterProviders: () => ({
    data: [{ id: 'local', name: 'Browser-local models', configured: true }],
    loading: false,
    error: null,
    refresh: vi.fn(),
  }),
}));
vi.mock('../../../api', async importOriginal => ({
  ...await importOriginal<typeof import('../../../api')>(),
  ...api,
}));

import { ModelSetupScreen } from './ModelSetupScreen';

function Footer() {
  const { footerConfig } = useOnboarding();
  return (
    <button type="button" onClick={() => footerConfig?.continueAction?.()}>
      {footerConfig?.continueLabel || 'Continue'}
    </button>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

test('browser model setup renders runtime models inline without probing desktop runtimes', async () => {
  const done = vi.fn();
  render(
    <OnboardingProvider totalSteps={4}>
      <ModelSetupScreen onComplete={done} />
      <Footer />
    </OnboardingProvider>,
  );

  expect(await screen.findByText('Active model')).toBeTruthy();
  expect(screen.queryByText('ChatGPT')).toBeNull();
  expect(ipc.getOllamaStatus).not.toHaveBeenCalled();
  expect(ipc.getLmStudioStatus).not.toHaveBeenCalled();
  expect(ipc.getOAuthStatus).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await waitFor(() => expect(done).toHaveBeenCalledWith(['browser:local']));
  expect(ipc.download).toHaveBeenCalledTimes(1);
  expect(api.createProfile).toHaveBeenCalledTimes(1);
  expect(api.setDefaultProfile).toHaveBeenCalledWith('onboarding:browser-local-active-model');
});
