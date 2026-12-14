import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { OnboardingProvider, useOnboarding } from '../OnboardingContext';

const runtimeState = vi.hoisted(() => ({ platform: 'darwin' as 'darwin' | 'win32' }));
const overlaySettingsMock = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  getPermissionStatus: vi.fn(),
  requestAccessibilityPermission: vi.fn(),
  resetAccessibilityPermission: vi.fn(),
  requestScreenRecordingPermission: vi.fn(),
  openAccessibilitySettings: vi.fn(),
  openScreenRecordingSettings: vi.fn(),
}));

const mockTranslate = (_key: string, defaultOrOpts?: string | Record<string, unknown>, opts?: Record<string, unknown>) => {
  const template = typeof defaultOrOpts === 'string' ? defaultOrOpts : _key;
  const params = typeof defaultOrOpts === 'object' ? defaultOrOpts : opts;
  if (params && typeof template === 'string') {
    return template.replace(/\{\{(\w+)\}\}/g, (_, k) => String(params[k] ?? ''));
  }
  return template;
};
const mockTranslationResult = { t: mockTranslate };
vi.mock('react-i18next', () => ({
  useTranslation: () => mockTranslationResult,
}));

vi.mock('../../../ipc', () => ({
  getRuntimeSystemInfo: () => ({ platform: runtimeState.platform }),
  overlaySettings: overlaySettingsMock,
}));

import { OverlayPermissionsScreen } from './OverlayPermissionsScreen';

function ContinueHarness() {
  const { footerConfig } = useOnboarding();
  return (
    <button
      type="button"
      disabled={!footerConfig?.continueAction || footerConfig.continueDisabled || footerConfig.continueLoading}
      onClick={() => footerConfig?.continueAction?.()}
    >
      {footerConfig?.continueLabel ?? 'Skip'}
    </button>
  );
}

describe('OverlayPermissionsScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runtimeState.platform = 'darwin';
    overlaySettingsMock.get.mockResolvedValue({
      settings: {
        accountUserId: null,
        enabled: false,
        mode: 'simple',
        permissionSetupPending: false,
        hotkey: 'Control+Space',
        preferredWorkspacePath: null,
        preferredNoWorkspace: false,
        preferredProfileId: null,
        advancedVoiceEnabled: true,
        advancedVoiceWorkspacePath: null,
        advancedVoiceModel: 'interpreter-fast',
        hiddenAgentModel: 'interpreter-fast',
        readToolPromptInjectionGuard: { enabled: false, modelProfileId: null },
      },
    });
    overlaySettingsMock.set.mockResolvedValue({ success: true });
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

  test('asks for permissions on Overlay slide when Computer Use permissions were skipped', async () => {
    const onNext = vi.fn();
    render(
      <OnboardingProvider totalSteps={5}>
        <OverlayPermissionsScreen onNext={onNext} />
        <ContinueHarness />
      </OnboardingProvider>,
    );

    expect(await screen.findByText('Global Overlay')).toBeVisible();
    expect(screen.getByText('Turn these notes into crisp Q4 OKRs...')).toBeVisible();
    expect(screen.getByTestId('onboarding-overlay-setup-button')).toHaveTextContent('Set Up Permissions');

    const skipButton = screen.getByRole('button', { name: 'Skip' });
    fireEvent.click(skipButton);
    await waitFor(() => {
      expect(onNext).toHaveBeenCalledTimes(1);
    });
    expect(overlaySettingsMock.set).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('onboarding-overlay-setup-button'));
    expect(await screen.findByText('Accessibility')).toBeVisible();
    expect(screen.getByText('Screen Recording')).toBeVisible();
  });

  test('skips permission prompt on Overlay slide when macOS permissions were already granted', async () => {
    overlaySettingsMock.getPermissionStatus.mockResolvedValue({
      status: {
        accessibilityGranted: true,
        screenRecordingGranted: true,
        screenRecordingStatus: 'granted',
      },
    });

    render(
      <OnboardingProvider totalSteps={5}>
        <OverlayPermissionsScreen onNext={vi.fn()} />
        <ContinueHarness />
      </OnboardingProvider>,
    );

    expect(await screen.findByText('Permissions ready')).toBeVisible();
    expect(screen.queryByTestId('onboarding-overlay-setup-button')).toBeNull();
    const enableBtn = screen.getByTestId('onboarding-overlay-enable-button');
    expect(enableBtn).toHaveTextContent('Enable Overlay');
    expect(screen.getByRole('button', { name: 'Skip' })).toBeVisible();

    fireEvent.click(enableBtn);
    await waitFor(() => {
      expect(overlaySettingsMock.set).toHaveBeenCalledWith(expect.objectContaining({
        enabled: true,
        mode: 'simple',
        permissionSetupPending: false,
      }));
      expect(screen.getByRole('button', { name: 'Continue' })).toBeVisible();
    });
  });

  test('enables Overlay on Windows and transitions footer from Skip to Continue', async () => {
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
        <OverlayPermissionsScreen onNext={vi.fn()} />
        <ContinueHarness />
      </OnboardingProvider>,
    );

    const enableBtn = await screen.findByTestId('onboarding-overlay-enable-button');
    expect(enableBtn).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Skip' })).toBeVisible();

    fireEvent.click(enableBtn);

    await waitFor(() => {
      expect(overlaySettingsMock.set).toHaveBeenCalledWith(expect.objectContaining({
        enabled: true,
        mode: 'simple',
        permissionSetupPending: false,
      }));
      expect(screen.getByRole('button', { name: 'Continue' })).toBeVisible();
    });
  });
});
