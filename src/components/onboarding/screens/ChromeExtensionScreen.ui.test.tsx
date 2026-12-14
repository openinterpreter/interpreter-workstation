import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { OnboardingProvider } from '../OnboardingContext';

const ipcMocks = vi.hoisted(() => ({
  browserControl: {
    getStatus: vi.fn(),
    getPolicy: vi.fn(),
    setPolicy: vi.fn(),
    onChanged: vi.fn(() => () => {}),
  },
  openExternal: vi.fn(async () => ({ success: true })),
}));

vi.mock('../../../ipc', () => ipcMocks);

import { ChromeExtensionScreen } from './ChromeExtensionScreen';

describe('ChromeExtensionScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ipcMocks.browserControl.getPolicy.mockResolvedValue({
      policy: {
        permissions: {
          read: { mode: 'ask', allowedPatterns: [] },
          write: { mode: 'ask', allowedPatterns: [] },
          action: { mode: 'ask', allowedPatterns: [] },
        },
        profilePolicies: [],
      },
    });
  });

  test('shows Chrome logo, Not connected state initially, and transitions to Connected on refresh', async () => {
    const user = userEvent.setup();
    ipcMocks.browserControl.getStatus
      .mockResolvedValueOnce({ connectedBrowsers: 0, activeSessions: 0, connections: [], profiles: [] })
      .mockResolvedValueOnce({
        connectedBrowsers: 1,
        activeSessions: 0,
        connections: [],
        profiles: [
          {
            profileId: 'Default',
            policyProfileId: 'Default',
            profileName: 'Work Chrome',
            browserName: 'Chrome',
            connectionState: 'connected',
          },
        ],
      });

    render(
      <OnboardingProvider totalSteps={5}>
        <ChromeExtensionScreen onNext={vi.fn()} />
      </OnboardingProvider>,
    );

    expect(await screen.findByTestId('chrome-extension-status-pill')).toHaveTextContent('Not connected');
    await user.click(screen.getByTestId('chrome-extension-refresh-button'));

    await waitFor(() => {
      expect(screen.getByTestId('chrome-extension-status-pill')).toHaveTextContent('Connected');
    });
    expect(screen.getByText('Work Chrome')).toBeVisible();
  });

  test('renders only connected profiles with switches when connected, ignoring extra detected-only profiles', async () => {
    ipcMocks.browserControl.getStatus.mockResolvedValue({
      connectedBrowsers: 2,
      activeSessions: 0,
      connections: [],
      profiles: [
        {
          profileId: 'install:1',
          policyProfileId: 'install:1',
          profileName: 'wildvine.com',
          browserName: 'Chrome',
          connectionState: 'connected',
        },
        {
          profileId: 'install:2',
          policyProfileId: 'install:2',
          profileName: 'openinterpreter.com',
          browserName: 'Chrome',
          connectionState: 'connected',
        },
        {
          profileId: 'local:actions',
          policyProfileId: 'local:actions',
          profileName: 'Actions',
          browserName: 'Chrome',
          connectionState: 'detected',
        },
        {
          profileId: 'local:john',
          policyProfileId: 'local:john',
          profileName: 'John',
          browserName: 'Chrome',
          connectionState: 'detected',
        },
      ],
    });

    render(
      <OnboardingProvider totalSteps={5}>
        <ChromeExtensionScreen onNext={vi.fn()} />
      </OnboardingProvider>,
    );

    expect(await screen.findByText('Connected to 2 Chrome profiles.')).toBeVisible();
    expect(screen.getByText('wildvine.com')).toBeVisible();
    expect(screen.getByText('openinterpreter.com')).toBeVisible();
    expect(screen.queryByText('Actions')).toBeNull();
    expect(screen.queryByText('John')).toBeNull();
    expect(screen.getAllByRole('switch')).toHaveLength(2);
    expect(screen.getByTestId('chrome-extension-detected-note')).toHaveTextContent('2 other local Chrome profiles');
  });
});
