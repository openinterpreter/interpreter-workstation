import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Layers, Monitor, MousePointer2, RefreshCw, ShieldCheck } from 'lucide-react';

import {
  DEFAULT_INTERPRETER_OVERLAY_SETTINGS,
  type InterpreterOverlaySettings,
} from '../../../../apps/interpreter-overlay/shared/settings';
import { getRuntimeSystemInfo, overlaySettings } from '../../../ipc';
import { cn } from '../../../lib/utils';
import { isMacPlatform } from '../../../utils/platformShortcuts';
import { Button } from '../../ui/button';
import { Switch } from '../../ui/switch';
import { OnboardingHeading, OnboardingScreenShell, OnboardingSection } from '../components/OnboardingScreenShell';
import { useOnboarding } from '../OnboardingContext';

type OverlayScreenRecordingStatus = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown';

interface OverlayPermissionStatus {
  accessibilityGranted: boolean;
  screenRecordingGranted: boolean;
  screenRecordingStatus: OverlayScreenRecordingStatus;
}

type PermissionAction = 'accessibility' | 'screen-recording' | 'refresh' | 'verify-all';
type PermissionRequest = 'accessibility' | 'screen-recording';

interface OverlayPermissionsScreenProps {
  onNext: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function PermissionCheckRow({
  icon,
  title,
  description,
  statusText,
  granted,
  actionLabel,
  activeLabel,
  active,
  disabled,
  showActionButton,
  onAction,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  statusText: string;
  granted: boolean;
  actionLabel?: string;
  activeLabel?: string;
  active?: boolean;
  disabled?: boolean;
  showActionButton: boolean;
  onAction?: () => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
      <div className="flex min-w-0 items-start gap-3">
        <div
          className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px]"
          style={{
            border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 58%, transparent)',
            backgroundColor: 'color-mix(in srgb, var(--oa-bg-app) 75%, var(--oa-bg-subtle) 25%)',
          }}
        >
          {icon}
        </div>
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2">
            <h3 className="text-ui-sm font-medium leading-5 text-[var(--oa-text-strong)]">
              {title}
            </h3>
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                granted
                  ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                  : 'bg-muted/60 text-[var(--oa-text-muted)]',
              )}
            >
              {granted ? <Check className="h-3 w-3" aria-hidden="true" /> : null}
              {statusText}
            </span>
          </div>
          <p className="text-ui-xs leading-5 text-[var(--oa-text-muted)]">
            {description}
          </p>
        </div>
      </div>

      {showActionButton && onAction && actionLabel ? (
        <Button
          type="button"
          variant={granted ? 'secondary' : 'outline'}
          size="sm"
          disabled={disabled || granted}
          onClick={onAction}
          className="shrink-0"
        >
          {active ? activeLabel : granted ? statusText : actionLabel}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Single-card Overlay setup screen.
 * Defaults overlay mode to Simple (direct screenshot + AX capture into a new chat)
 * without presenting a mode picker here, and runs live permission/capture setup.
 */
export function OverlayPermissionsScreen({ onNext }: OverlayPermissionsScreenProps) {
  const { t } = useTranslation();
  const { currentStep, setFooterConfig } = useOnboarding();
  const stepRef = useRef(currentStep);
  const [status, setStatus] = useState<OverlayPermissionStatus | null>(null);
  const [activeAction, setActiveAction] = useState<PermissionAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadedSettings, setLoadedSettings] = useState<InterpreterOverlaySettings>(
    DEFAULT_INTERPRETER_OVERLAY_SETTINGS,
  );
  const [enableOverlay, setEnableOverlay] = useState<boolean>(true);
  const [nonMacVerified, setNonMacVerified] = useState<boolean>(false);
  const userToggledOverlayRef = useRef(false);

  const platform = typeof getRuntimeSystemInfo === 'function' ? getRuntimeSystemInfo().platform : 'darwin';
  const isMac = isMacPlatform(platform);
  const shortcutLabel = isMac ? 'Control+Space' : 'Ctrl+Space';

  const refreshStatus = useCallback(async () => {
    setActiveAction('refresh');
    setError(null);
    try {
      const [permResult, settingsResult] = await Promise.all([
        overlaySettings.getPermissionStatus().then((r) => r.status),
        typeof overlaySettings.get === 'function'
          ? overlaySettings.get().catch(() => null)
          : Promise.resolve(null),
      ]);
      if (permResult) {
        setStatus(permResult);
      }
      if (settingsResult?.settings) {
        setLoadedSettings(settingsResult.settings);
        if (!userToggledOverlayRef.current && settingsResult.settings.enabled) {
          setEnableOverlay(true);
          if (settingsResult.settings.enabled && !isMac && permResult?.accessibilityGranted && permResult?.screenRecordingGranted) {
            setNonMacVerified(true);
          }
        }
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setActiveAction(null);
    }
  }, [isMac]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const requestPermission = useCallback(async (permission: PermissionRequest) => {
    setActiveAction(permission);
    setError(null);
    try {
      const response = permission === 'accessibility'
        ? await overlaySettings.requestAccessibilityPermission()
        : await overlaySettings.requestScreenRecordingPermission();
      setStatus(response.status);
      if (permission === 'accessibility' && !response.status.accessibilityGranted) {
        await overlaySettings.openAccessibilitySettings();
      }
      if (permission === 'screen-recording' && !response.status.screenRecordingGranted) {
        await overlaySettings.openScreenRecordingSettings();
      }
      if (!response.success) {
        setError(response.error ?? t('onboarding.overlayPermissions.permissionStillNeeded'));
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setActiveAction(null);
    }
  }, [t]);

  const handleVerifyNonMac = useCallback(async () => {
    setActiveAction('verify-all');
    setError(null);
    try {
      const perm = await overlaySettings.getPermissionStatus();
      setStatus(perm.status);
      setEnableOverlay(true);
      if (typeof overlaySettings.set === 'function') {
        await overlaySettings.set({
          ...loadedSettings,
          enabled: true,
          mode: 'simple',
          permissionSetupPending: false,
        });
      }
      setNonMacVerified(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setActiveAction(null);
    }
  }, [loadedSettings]);

  const handleContinue = useCallback(async () => {
    try {
      if (typeof overlaySettings.set === 'function') {
        await overlaySettings.set({
          ...loadedSettings,
          enabled: enableOverlay,
          mode: loadedSettings.mode === 'sticky' ? 'sticky' : 'simple',
          permissionSetupPending: false,
        });
      }
    } catch (persistError) {
      console.warn('[OverlayPermissionsScreen] Failed to save overlay setup:', persistError);
    }
    onNext();
  }, [enableOverlay, loadedSettings, onNext]);

  const handleContinueRef = useRef(handleContinue);
  handleContinueRef.current = handleContinue;
  const continueLabel = t('onboarding.nav.continue', 'Continue');

  useEffect(() => {
    setFooterConfig({
      step: stepRef.current,
      continueLabel,
      continueAction: () => {
        void handleContinueRef.current();
      },
    });
  }, [continueLabel, setFooterConfig]);

  const accessibilityGranted = isMac
    ? Boolean(status?.accessibilityGranted)
    : nonMacVerified && Boolean(status?.accessibilityGranted ?? true);
  const screenRecordingGranted = isMac
    ? Boolean(status?.screenRecordingGranted)
    : nonMacVerified && Boolean(status?.screenRecordingGranted ?? true);
  const allReady = accessibilityGranted && screenRecordingGranted;

  const accessibilityStatusLabel = accessibilityGranted
    ? t('onboarding.overlayPermissions.statusGranted', 'Granted')
    : isMac
      ? t('onboarding.overlayPermissions.statusNotGranted', 'Not granted')
      : t('onboarding.overlayPermissions.readyToVerify', 'Ready to verify');

  const screenRecordingStatusLabel = screenRecordingGranted
    ? t('onboarding.overlayPermissions.statusGranted', 'Granted')
    : isMac
      ? t('onboarding.overlayPermissions.statusNotRequested', 'Not granted')
      : t('onboarding.overlayPermissions.readyToVerify', 'Ready to verify');

  return (
    <OnboardingScreenShell size="medium" align="top">
      <div className="mx-auto w-full max-w-[560px] space-y-6">
        <OnboardingHeading
          title={t('onboarding.overlayPermissions.title', 'Set up Overlay')}
          description={t(
            'onboarding.overlayPermissions.description',
            'Select any window, form, or region on your screen to capture visual and UI context straight into a chat.',
          )}
          align="center"
        />

        <OnboardingSection tone="muted" padding="md">
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-4 border-b border-[var(--oa-border)] pb-4">
              <div className="flex min-w-0 items-start gap-3">
                <div
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px]"
                  style={{
                    border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 58%, transparent)',
                    backgroundColor: 'color-mix(in srgb, var(--oa-bg-app) 75%, var(--oa-bg-subtle) 25%)',
                  }}
                >
                  <Layers className="h-5 w-5 text-foreground" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-ui-base font-semibold leading-5 text-[var(--oa-text-strong)]">
                      {t('onboarding.overlayPermissions.enableCardTitle', 'Global Overlay')}
                    </h2>
                    <span className="rounded-md border border-[var(--oa-border)] px-1.5 py-0.5 text-ui-xs font-medium text-[var(--oa-text-muted)] tabular-nums">
                      {shortcutLabel}
                    </span>
                  </div>
                  <p className="mt-1 text-ui-xs leading-5 text-[var(--oa-text-muted)]">
                    {t(
                      'onboarding.overlayPermissions.enableCardSubtitle',
                      'Press {{shortcut}} anywhere to capture your selection and send it directly to Interpreter.',
                      { shortcut: shortcutLabel },
                    )}
                  </p>
                </div>
              </div>
              <Switch
                data-testid="onboarding-overlay-enable-switch"
                checked={enableOverlay}
                onCheckedChange={(checked) => {
                  userToggledOverlayRef.current = true;
                  setEnableOverlay(checked);
                }}
              />
            </div>

            <div className="divide-y divide-[var(--oa-border)]">
              <PermissionCheckRow
                icon={<MousePointer2 className="h-4 w-4 text-[var(--oa-text-muted)]" aria-hidden="true" />}
                title={t('onboarding.overlayPermissions.accessibilityTitle', 'Accessibility')}
                description={t(
                  'onboarding.overlayPermissions.accessibilityDescription',
                  'Lets Interpreter read UI elements and interact with controls in the selected window.',
                )}
                statusText={accessibilityStatusLabel}
                granted={accessibilityGranted}
                actionLabel={t('onboarding.overlayPermissions.accessibilityAction', 'Grant')}
                activeLabel={t('onboarding.overlayPermissions.opening', 'Opening...')}
                active={activeAction === 'accessibility'}
                disabled={activeAction !== null}
                showActionButton={isMac}
                onAction={() => void requestPermission('accessibility')}
              />

              <PermissionCheckRow
                icon={<Monitor className="h-4 w-4 text-[var(--oa-text-muted)]" aria-hidden="true" />}
                title={t('onboarding.overlayPermissions.screenRecordingTitle', 'Screen capture')}
                description={t(
                  'onboarding.overlayPermissions.screenRecordingDescription',
                  'Lets Interpreter capture a snapshot of the selected region or window.',
                )}
                statusText={screenRecordingStatusLabel}
                granted={screenRecordingGranted}
                actionLabel={t('onboarding.overlayPermissions.screenRecordingAction', 'Grant')}
                activeLabel={t('onboarding.overlayPermissions.opening', 'Opening...')}
                active={activeAction === 'screen-recording'}
                disabled={activeAction !== null}
                showActionButton={isMac}
                onAction={() => void requestPermission('screen-recording')}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--oa-border)] pt-3">
              <p className="text-ui-xs text-[var(--oa-text-muted)]">
                {error
                  ? error
                  : allReady
                    ? t('onboarding.overlayPermissions.allReadyNote', 'Overlay permissions and hotkey are ready.')
                    : t('onboarding.overlayPermissions.verifyNote', 'Verify capture & UI access permissions before continuing.')}
              </p>

              {isMac ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={activeAction !== null}
                  onClick={() => void refreshStatus()}
                >
                  <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  {activeAction === 'refresh'
                    ? t('onboarding.overlayPermissions.checking', 'Checking...')
                    : t('onboarding.overlayPermissions.checkAgain', 'Check again')}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant={allReady ? 'secondary' : 'default'}
                  size="sm"
                  data-testid="onboarding-overlay-verify-button"
                  disabled={activeAction !== null || allReady}
                  onClick={() => void handleVerifyNonMac()}
                >
                  <ShieldCheck className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  {allReady
                    ? t('onboarding.overlayPermissions.verifiedLabel', 'Permissions verified')
                    : activeAction === 'verify-all'
                      ? t('onboarding.overlayPermissions.checking', 'Verifying...')
                      : t('onboarding.overlayPermissions.verifyAction', 'Verify permissions')}
                </Button>
              )}
            </div>
          </div>
        </OnboardingSection>
      </div>
    </OnboardingScreenShell>
  );
}
