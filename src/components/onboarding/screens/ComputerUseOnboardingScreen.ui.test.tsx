import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { OnboardingProvider, useOnboarding } from '../OnboardingContext';

const runtimeState = vi.hoisted(() => ({ platform: 'darwin' as 'darwin' | 'win32' }));
const overlaySettingsMock = vi.hoisted(() => ({
  getPermissionStatus: vi.fn(),
  requestAccessibilityPermission: vi.fn(),
  resetAccessibilityPermission: vi.fn(),
  requestScreenRecordingPermission: vi.fn(),
  openAccessibilitySettings: vi.fn(),
  openScreenRecordingSettings: vi.fn(),
}));

const mockTranslate = (_key: string, defaultOrOpts?: string | Record<string, unknown>) =>
  typeof defaultOrOpts === 'string' ? defaultOrOpts : _key;
const mockTranslationResult = { t: mockTranslate };
vi.mock('react-i18next', () => ({
  useTranslation: () => mockTranslationResult,
}));

vi.mock('../../../ipc', () => ({
  getRuntimeSystemInfo: () => ({ platform: runtimeState.platform }),
  overlaySettings: overlaySettingsMock,
}));

import { ComputerUseOnboardingScreen } from './ComputerUseOnboardingScreen';

function ContinueHarness() {
  const { footerConfig } = useOnboarding();
  return (
    <button
      type="button"
      onClick={() => footerConfig?.continueAction?.()}
    >
      {footerConfig?.continueLabel ?? 'Skip'}
    </button>
  );
}

describe('ComputerUseOnboardingScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runtimeState.platform = 'darwin';
    overlaySettingsMock.getPermissionStatus.mockResolvedValue({
      status: {
        accessibilityGranted: false,
        screenRecordingGranted: false,
        screenRecordingStatus: 'not-determined',
      },
    });
    overlaySettingsMock.requestAccessibilityPermission.mockResolvedValue({
      success: true,
      status: {
        accessibilityGranted: true,
        screenRecordingGranted: false,
        screenRecordingStatus: 'not-determined',
      },
    });
    overlaySettingsMock.requestScreenRecordingPermission.mockResolvedValue({
      success: true,
      status: {
        accessibilityGranted: true,
        screenRecordingGranted: true,
        screenRecordingStatus: 'granted',
      },
    });
  });

  test('renders Computer Use setup on macOS with Skip default and switches to Continue when granted', async () => {
    const onNext = vi.fn();
    render(
      <OnboardingProvider totalSteps={5}>
        <ComputerUseOnboardingScreen onNext={onNext} />
        <ContinueHarness />
      </OnboardingProvider>,
    );

    expect(await screen.findByText('Set up Computer Use')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Skip' })).toBeVisible();

    fireEvent.click(screen.getByTestId('onboarding-computer-use-setup-button'));
    expect(await screen.findByText('Accessibility')).toBeVisible();
    expect(screen.getByText('Screen Recording')).toBeVisible();

    fireEvent.click(screen.getByTestId('computer-use-grant-accessibility'));
    await waitFor(() => {
      expect(overlaySettingsMock.requestAccessibilityPermission).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId('computer-use-grant-screen-recording'));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Continue' })).toBeVisible();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  test('shows Computer Use Ready immediately on Windows with Continue', async () => {
    runtimeState.platform = 'win32';
    overlaySettingsMock.getPermissionStatus.mockResolvedValue({
      status: {
        accessibilityGranted: true,
        screenRecordingGranted: true,
        screenRecordingStatus: 'granted',
      },
    });

    render(
      <OnboardingProvider totalSteps={5}>
        <ComputerUseOnboardingScreen onNext={vi.fn()} />
        <ContinueHarness />
      </OnboardingProvider>,
    );

    expect(await screen.findByText('Ready')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeVisible();
    expect(screen.queryByTestId('onboarding-computer-use-setup-button')).toBeNull();
  });
});
