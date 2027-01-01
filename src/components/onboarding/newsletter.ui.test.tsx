import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createDefaultOnboardingState } from '../../../shared/types/onboardingState';
import { DESKTOP_HOST_CAPABILITIES } from '../../../shared/types/hostCapabilities';
import { distributionProductConfig as product } from '../../../shared/productConfig';
import official from '../../../distribution/product.official.json';
import { ONBOARDING_CONTINUE_BUTTON_ID } from '../../../shared/element-ids';
import { OnboardingOverlay } from './OnboardingOverlay';

const mock = vi.hoisted(() => ({
  newsletter: { subscribe: vi.fn() }, save: vi.fn(), oldEmail: vi.fn(), track: vi.fn(),
}));
vi.mock('../../api', () => ({
  getOnboardingState: async () => ({
    state: { ...createDefaultOnboardingState(), completedStepIds: [
      'name', 'privacy', 'overlay-permissions', 'browser-extension', 'plugins', 'model-credits',
    ] },
  }),
  setOnboardingState: mock.save,
  getUserName: async () => ({ userName: 'Demo' }),
  getProfiles: async () => ({ profiles: [{ id: 'active', provider: 'local' }] }),
}));
vi.mock('../../ipc', async original => ({
  ...await original<typeof import('../../ipc')>(),
  getHostCapabilities: () => host,
  getNewsletter: () => mock.newsletter,
  userEmail: { get: mock.oldEmail, set: mock.oldEmail },
  telemetry: { track: mock.track, trackOnboarding: vi.fn(async () => ({})) },
  workspace: { getSimple: async () => ({}), get: async () => ({ workspace: {} }) },
  getAppServerOrigin: async () => 'https://fixture.invalid',
}));
vi.mock('./screens/ModelSetupScreen', () => ({
  ModelSetupScreen: ({ onComplete }: { onComplete: (ids: string[]) => void }) =>
    <button onClick={() => onComplete([])}>Use selected model</button>,
}));

const host = { ...DESKTOP_HOST_CAPABILITIES, onboardingSteps: {
  ...DESKTOP_HOST_CAPABILITIES.onboardingSteps, environmentDetection: false, mcpDiscovery: false,
} };
const config = { id: product.id, newsletterUrl: product.newsletterUrl };

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(product, { id: official.distribution.id, newsletterUrl: official.distribution.newsletterUrl });
  mock.save.mockImplementation(async state => ({ state }));
  mock.track.mockResolvedValue({});
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ configured: false })));
});
afterEach(() => { Object.assign(product, config); vi.unstubAllGlobals(); });

test.each([false, true])('desktop resumes at Models and can finish without subscribing (Simple %s)', async simpleMode => {
  const done = vi.fn();
  render(<OnboardingOverlay simpleMode={simpleMode} onComplete={done} />);
  fireEvent.click(await screen.findByText('Use selected model'));
  const skip = await screen.findByRole('button', { name: 'Skip' });
  expect(screen.queryByText(/sign in to Interpreter|upgrade plan|starter credits/i)).toBeNull();
  expect(screen.getByRole('checkbox')).not.toBeChecked();
  fireEvent.change(screen.getByRole('textbox', { name: 'Enter your email' }), { target: { value: 'fixture@example.invalid' } });
  if (simpleMode) fireEvent.click(skip);
  else fireEvent.keyDown(window, { key: 'Enter' });
  await screen.findByText(simpleMode ? 'Connect WhatsApp' : 'One last thing');
  const finish = screen.getByTestId(ONBOARDING_CONTINUE_BUTTON_ID);
  await waitFor(() => expect(finish).toHaveTextContent(simpleMode ? 'Skip for now' : 'Start'));
  fireEvent.click(finish);
  await waitFor(() => expect(done).toHaveBeenCalledOnce());
  expect(mock.newsletter.subscribe).not.toHaveBeenCalled();
  expect(mock.oldEmail).not.toHaveBeenCalled();
  expect(JSON.stringify(mock.save.mock.calls)).not.toContain('fixture@example.invalid');
  expect(JSON.stringify(mock.track.mock.calls)).not.toContain('stay_connected');
});

test('a deliberate subscription never holds setup open or replays after leaving', async () => {
  const done = vi.fn();
  let finish!: () => void;
  mock.newsletter.subscribe.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve('failed');
  }));
  render(<OnboardingOverlay simpleMode onComplete={done} />);
  fireEvent.click(await screen.findByText('Use selected model'));
  const email = 'fixture@example.invalid';
  const address = await screen.findByRole('textbox', { name: 'Enter your email' });
  fireEvent.change(address, { target: { value: email } });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.keyDown(address, { key: 'Enter' });
  expect(mock.newsletter.subscribe).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
  expect(mock.newsletter.subscribe).toHaveBeenCalledExactlyOnceWith({ email, consent: true, locale: 'en' });
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  await screen.findByText('Connect WhatsApp');
  expect(address).toHaveValue('');
  fireEvent.click(await screen.findByText('Skip for now'));
  await waitFor(() => expect(done).toHaveBeenCalledOnce());
  await act(async () => finish());
  expect(mock.newsletter.subscribe).toHaveBeenCalledOnce();
  expect(mock.oldEmail).not.toHaveBeenCalled();
  expect(JSON.stringify([mock.save.mock.calls, mock.track.mock.calls])).not.toContain(email);
});
