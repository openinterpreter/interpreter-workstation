import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { OnboardingProvider, useOnboarding } from '../OnboardingContext';

const runtimeState = vi.hoisted(() => ({ platform: 'darwin' as 'darwin' | 'win32' }));
const overlaySettingsMock = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  getPermissionStatus: vi.fn(),
  requestAccessibilityPermission: vi.fn(),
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
      {footerConfig?.continueLabel ?? 'Continue'}
    </button>
  );
}

describe('OverlayPermissionsScreen (single card, simple default)', () => {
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

  test('renders a single unified card with no mode picker and defaults mode to simple', async () => {
    const onNext = vi.fn();
    render(
      <OnboardingProvider totalSteps={5}>
        <OverlayPermissionsScreen onNext={onNext} />
        <ContinueHarness />
      </OnboardingProvider>,
    );

    expect(await screen.findByText('Global Overlay')).toBeVisible();
    expect(screen.queryByTestId('onboarding-overlay-mode-sticky')).toBeNull();
    expect(screen.queryByTestId('onboarding-overlay-mode-simple')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => {
      expect(overlaySettingsMock.set).toHaveBeenCalledWith(expect.objectContaining({
        enabled: true,
        mode: 'simple',
      }));
      expect(onNext).toHaveBeenCalledTimes(1);
    });
  });

  test('supports live permission verification button on Windows', async () => {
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
      </OnboardingProvider>,
    );

    const verifyButton = await screen.findByTestId('onboarding-overlay-verify-button');
    expect(verifyButton).toBeEnabled();
    fireEvent.click(verifyButton);

    await waitFor(() => {
      expect(screen.getByTestId('onboarding-overlay-verify-button')).toBeDisabled();
      expect(overlaySettingsMock.set).toHaveBeenCalledWith(expect.objectContaining({
        enabled: true,
        mode: 'simple',
        permissionSetupPending: false,
      }));
    });
  });
});
