import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { createDefaultOnboardingState } from '../../../shared/types/onboardingState';
import { BROWSER_PROJECT_CAPABILITIES } from '../../../shared/types/hostCapabilities';

const mock = vi.hoisted(() => ({
  completed: false,
  detect: vi.fn(),
  discover: vi.fn(),
  getSimple: vi.fn(),
  themeGet: vi.fn(),
}));

vi.mock('../../api', () => ({
  getOnboardingState: async () => ({
    state: { ...createDefaultOnboardingState(), completed: mock.completed },
  }),
  setOnboardingState: async (state: { completed: boolean }) => {
    mock.completed = state.completed;
    return { success: true, state };
  },
  getUserName: async () => ({ userName: null }),
  setUserName: async (name: string) => ({ success: true, userName: name }),
  getProfiles: async () => ({ profiles: [{ id: 'active', modelId: 'model', name: 'Active', provider: 'local' }] }),
}));
vi.mock('../../ipc', async importOriginal => ({
  ...await importOriginal<typeof import('../../ipc')>(),
  getHostCapabilities: () => BROWSER_PROJECT_CAPABILITIES,
  environmentDetection: { detect: mock.detect },
  workspace: { getSimple: mock.getSimple },
  theme: { get: mock.themeGet },
  telemetry: { set: async () => ({}), track: async () => ({}), trackOnboarding: async () => ({}) },
}));
vi.mock('./simpleSetupDiscovery', async importOriginal => ({
  ...await importOriginal<typeof import('./simpleSetupDiscovery')>(),
  discoverSimpleMcps: mock.discover,
}));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ user: null, session: null }) }));
vi.mock('../../hooks/useInterpreterTokenUsage', () => ({
  useInterpreterTokenUsage: () => ({ totalCredits: null }),
}));
vi.mock('./screens/NameScreen', () => ({
  NameScreen: ({ onNext }: { onNext: (name: string) => void }) =>
    <button onClick={() => onNext('Browser user')}>Name screen</button>,
}));
vi.mock('./screens/PrivacyScreen', () => ({
  PrivacyScreen: ({ onNext }: { onNext: (enabled: boolean) => void }) =>
    <button onClick={() => onNext(false)}>Privacy screen</button>,
}));
vi.mock('./screens/ModelSetupScreen', () => ({
  ModelSetupScreen: ({ onComplete }: { onComplete: (ids: string[]) => void }) =>
    <button onClick={() => onComplete(['browser:local'])}>Model setup screen</button>,
}));
vi.mock('./components/NavigationFooter', () => ({ NavigationFooter: () => null }));

import { OnboardingOverlay } from './OnboardingOverlay';

test('browser host follows streamlined overlay through active steps without native probes', async () => {
  mock.completed = false;
  vi.clearAllMocks();
  const complete = vi.fn();
  render(<OnboardingOverlay simpleMode onComplete={complete} />);
  fireEvent.contextMenu(await screen.findByText('Name screen'));
  expect(mock.themeGet).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByText('Name screen'));
  fireEvent.click(await screen.findByText('Personal'));
  fireEvent.click(await screen.findByText('Privacy screen'));
  fireEvent.click(await screen.findByText('Model setup screen'));
  await waitFor(() => expect(complete).toHaveBeenCalledOnce());
  expect(mock.completed).toBe(true);
  expect(mock.detect).not.toHaveBeenCalled();
  expect(mock.discover).not.toHaveBeenCalled();
  expect(mock.getSimple).not.toHaveBeenCalled();
});
