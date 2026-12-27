import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { createDefaultOnboardingState } from '../../../shared/types/onboardingState';
import { BROWSER_PROJECT_CAPABILITIES } from '../../../shared/types/hostCapabilities';

const mock = vi.hoisted(() => ({
  completed: false,
  readPrivacy: vi.fn(async (): Promise<{ enabled: boolean; revision?: string }> => ({ enabled: false })),
  savePrivacy: vi.fn(async (enabled: boolean, _revision?: string) => ({ success: true, enabled })),
  privacyChoice: vi.fn(),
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
  telemetry: {
    get: mock.readPrivacy, set: mock.savePrivacy,
    track: async () => ({}), trackOnboarding: async () => ({}),
  },
}));
vi.mock('./simpleSetupDiscovery', async importOriginal => ({
  ...await importOriginal<typeof import('./simpleSetupDiscovery')>(),
  discoverSimpleMcps: mock.discover,
}));
vi.mock('./screens/NameScreen', () => ({
  NameScreen: ({ onNext }: { onNext: (name: string) => void }) =>
    <button onClick={() => onNext('Browser user')}>Name screen</button>,
}));
vi.mock('./screens/PrivacyScreen', () => ({
  PrivacyScreen: ({ onNext }: { onNext: (enabled: boolean) => Promise<void> }) => (
    <>
      <button onClick={() => onNext(false)}>Privacy screen</button>
      <button onClick={() => onNext(true).catch(mock.privacyChoice)}>Share</button>
    </>
  ),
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
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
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
  expect(open).not.toHaveBeenCalled();
});

test.each([
  ['Join a team', '/organization'],
  ['Set up an organization', '/organization#setup'],
])('browser overlay opens %s separately, without completing local setup', async (choice, path) => {
  mock.completed = false;
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  const complete = vi.fn();
  render(<OnboardingOverlay simpleMode onComplete={complete} />);
  fireEvent.click(await screen.findByText('Name screen'));
  fireEvent.click(await screen.findByText('Team or organization'));
  fireEvent.click(screen.getByText(choice));
  fireEvent.change(screen.getByLabelText('Organization address'), { target: { value: 'work.northstar.test' } });
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Open https://work.northstar.test'));
  expect(open).toHaveBeenCalledExactlyOnceWith('https://work.northstar.test' + path, '_blank', 'noopener,noreferrer');
  expect(await screen.findByText(/Complete sign-in/)).toBeInTheDocument();
  expect(complete).not.toHaveBeenCalled();
  expect(mock.completed).toBe(false);
  fireEvent.click(screen.getByText('Continue Workstation setup'));
  expect(await screen.findByText('Privacy screen')).toBeInTheDocument();
});

test.each(['?surface=workstation&access=read-write', '?access=read-only'])(
  'restricted overlay skips the organization step (%s)', async query => {
    const previous = window.location.href;
    try {
      window.history.replaceState(null, '', query);
      mock.completed = false;
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      render(<OnboardingOverlay simpleMode onComplete={vi.fn()} />);
      fireEvent.click(await screen.findByText('Name screen'));
      expect(await screen.findByText('Privacy screen')).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Organization' })).toBeNull();
      expect(open).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, '', previous);
    }
  },
);

test('onboarding does not refresh an old grant until another deliberate click', async () => {
  mock.completed = false;
  vi.clearAllMocks();
  mock.readPrivacy.mockResolvedValueOnce({ enabled: false, revision: 'first' })
    .mockResolvedValueOnce({ enabled: false, revision: 'second' });
  mock.savePrivacy.mockRejectedValueOnce(new Error('synthetic-private-detail'));
  render(<OnboardingOverlay simpleMode onComplete={vi.fn()} />);
  fireEvent.click(await screen.findByText('Name screen'));
  fireEvent.click(await screen.findByText('Personal'));
  fireEvent.click(await screen.findByText('Share'));
  await waitFor(() => expect(mock.readPrivacy).toHaveBeenCalledTimes(2));
  expect(mock.privacyChoice).toHaveBeenCalledOnce();
  expect(mock.savePrivacy).toHaveBeenCalledOnce();
  expect(mock.savePrivacy.mock.calls[0][1] === 'first').toBe(true);
  expect(mock.privacyChoice.mock.calls[0][0].message).not.toContain('synthetic-private-detail');
  expect(screen.queryByText('Model setup screen')).toBeNull();
  fireEvent.click(screen.getByText('Share'));
  await screen.findByText('Model setup screen');
  expect(mock.savePrivacy.mock.calls[1][1] === 'second').toBe(true);
});
