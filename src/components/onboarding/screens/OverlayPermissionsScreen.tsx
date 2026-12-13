import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Layers, Monitor, MousePointer2, RefreshCw, RotateCcw, Sparkles } from 'lucide-react';

import {
  DEFAULT_INTERPRETER_OVERLAY_SETTINGS,
  type InterpreterOverlaySettings,
} from '../../../../apps/interpreter-overlay/shared/settings';
import {
  getRuntimeSystemInfo,
  overlaySettings,
  type OverlayPermissionStatusPayload,
} from '../../../ipc';
import { cn } from '../../../lib/utils';
import { isMacPlatform } from '../../../utils/platformShortcuts';
import { Button } from '../../ui/button';
import { OnboardingHeading, OnboardingScreenShell, OnboardingSection } from '../components/OnboardingScreenShell';
import { useOnboarding } from '../OnboardingContext';

type OverlayScreenRecordingStatus = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown';
type PermissionAction = 'accessibility' | 'screen-recording' | 'refresh' | 'reset-accessibility' | 'enable';
type PermissionRequest = 'accessibility' | 'screen-recording';

interface OverlayPermissionsScreenProps {
  onNext: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatScreenRecordingStatus(
  status: OverlayScreenRecordingStatus | undefined,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  switch (status) {
    case 'granted':
      return t('onboarding.overlayPermissions.statusGranted', 'Granted');
    case 'denied':
      return t('onboarding.overlayPermissions.statusDenied', 'Denied');
    case 'restricted':
      return t('onboarding.overlayPermissions.statusRestricted', 'Restricted');
    default:
      return t('onboarding.overlayPermissions.statusNotGranted', 'Not granted');
  }
}

function OverlayAdvertMockup({ shortcutLabel }: { shortcutLabel: string }) {
  return (
    <div
      className="mx-auto w-full max-w-[440px] rounded-[16px] p-3.5 text-left"
      style={{
        border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 72%, transparent)',
        background:
          'linear-gradient(180deg, color-mix(in srgb, var(--oa-bg-subtle) 58%, var(--oa-bg-app) 42%) 0%, color-mix(in srgb, var(--oa-bg-app) 96%, transparent) 100%)',
      }}
    >
      <div className="mb-2.5 flex items-center justify-between text-[11px] text-[var(--oa-text-muted)]">
        <div className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-foreground/20" />
          <span className="h-2 w-2 rounded-full bg-foreground/20" />
          <span className="h-2 w-2 rounded-full bg-foreground/20" />
        </div>
        <span className="rounded-md border border-[var(--oa-border)] bg-[var(--oa-bg-app)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--oa-text-strong)]">
          {shortcutLabel}
        </span>
      </div>

      {/* Selected target window region frame */}
      <div className="relative rounded-[12px] border border-dashed border-primary/80 bg-primary/[0.04] px-3.5 py-3">
        <span className="absolute -left-1 -top-1 h-2 w-2 rounded-full border border-primary bg-[var(--oa-bg-app)]" />
        <span className="absolute -right-1 -top-1 h-2 w-2 rounded-full border border-primary bg-[var(--oa-bg-app)]" />
        <span className="absolute -bottom-1 -left-1 h-2 w-2 rounded-full border border-primary bg-[var(--oa-bg-app)]" />
        <span className="absolute -bottom-1 -right-1 h-2 w-2 rounded-full border border-primary bg-[var(--oa-bg-app)]" />

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-[var(--oa-text-strong)]">Q4-Notes.txt</span>
            <span className="inline-flex items-center gap-1 rounded-full bg-primary/12 px-2 py-0.5 text-[10px] font-medium text-primary">
              <Sparkles className="h-2.5 w-2.5" aria-hidden="true" />
              Selected
            </span>
          </div>
          <div className="h-2 w-4/5 rounded-full bg-foreground/10" />
          <div className="h-2 w-3/5 rounded-full bg-foreground/10" />
        </div>
      </div>

      {/* Floating pill composer */}
      <div className="mt-2.5 flex items-center justify-between gap-2 rounded-full border border-[var(--oa-border)] bg-[var(--oa-bg-app)] px-3 py-1.5 shadow-sm">
        <span className="truncate text-[11px] text-[var(--oa-text-muted)]">
          Turn these notes into crisp Q4 OKRs...
        </span>
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary text-[10px] font-semibold text-primary-foreground">
          →
        </span>
      </div>
    </div>
  );
}

function PermissionCheckRow({
  stepLabel,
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
  stepLabel: string;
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
    <div className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0 text-left">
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
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[10px] font-medium uppercase tracking-wider text-[var(--oa-text-muted)]">
              {stepLabel}
            </span>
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
 * Centered single-card Overlay onboarding screen.
 * Advertises Overlay with a compact mockup and `Set Up Permissions` / `Skip`
 * (with Skip as the default footer action until Overlay is enabled/granted).
 */
export function OverlayPermissionsScreen({ onNext }: OverlayPermissionsScreenProps) {
  const { t } = useTranslation();
  const { currentStep, setFooterConfig } = useOnboarding();
  const stepRef = useRef(currentStep);
  const onNextRef = useRef(onNext);
  onNextRef.current = onNext;

  const [status, setStatus] = useState<OverlayPermissionStatusPayload | null>(null);
  const [activeAction, setActiveAction] = useState<PermissionAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadedSettings, setLoadedSettings] = useState<InterpreterOverlaySettings>(
    DEFAULT_INTERPRETER_OVERLAY_SETTINGS,
  );
  const [showPermissionSetup, setShowPermissionSetup] = useState(false);
  const [enableOverlay, setEnableOverlay] = useState<boolean>(false);
  const [accessibilityAttempted, setAccessibilityAttempted] = useState(false);
  const [screenRecordingAttempted, setScreenRecordingAttempted] = useState(false);

  const platform = typeof getRuntimeSystemInfo === 'function' ? getRuntimeSystemInfo().platform : 'darwin';
  const isMac = isMacPlatform(platform);
  const shortcutLabel = isMac ? 'Control+Space' : 'Ctrl+Space';

  const fetchStatusSilently = useCallback(async () => {
    try {
      const [permResult, settingsResult] = await Promise.all([
        overlaySettings.getPermissionStatus().then((r) => r.status),
        typeof overlaySettings.get === 'function'
          ? overlaySettings.get().catch(() => null)
          : Promise.resolve(null),
      ]);
      if (permResult) {
        setStatus(permResult);
        if (isMac && permResult.accessibilityGranted && permResult.screenRecordingGranted) {
          setEnableOverlay(true);
        }
      }
      if (settingsResult?.settings) {
        setLoadedSettings(settingsResult.settings);
        if (settingsResult.settings.enabled) {
          setEnableOverlay(true);
        }
      }
    } catch {
      // Passive status polling stays quiet.
    }
  }, [isMac]);

  const refreshStatus = useCallback(async () => {
    setActiveAction('refresh');
    setError(null);
    try {
      const permResult = await overlaySettings.getPermissionStatus().then((r) => r.status);
      if (permResult) {
        setStatus(permResult);
        if (permResult.accessibilityGranted && permResult.screenRecordingGranted) {
          setEnableOverlay(true);
        }
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setActiveAction(null);
    }
  }, []);

  useEffect(() => {
    void fetchStatusSilently();
  }, [fetchStatusSilently]);

  // Auto-poll & refresh on window focus while the macOS permission checklist is open.
  useEffect(() => {
    if (!isMac || !showPermissionSetup) {
      return;
    }
    const intervalId = window.setInterval(() => {
      void fetchStatusSilently();
    }, 1500);
    const handleFocus = () => {
      void fetchStatusSilently();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void fetchStatusSilently();
      }
    };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [fetchStatusSilently, isMac, showPermissionSetup]);

  const persistOverlayChoice = useCallback(async (enabled: boolean) => {
    if (typeof overlaySettings.set !== 'function') return;
    await overlaySettings.set({
      ...loadedSettings,
      enabled,
      mode: loadedSettings.mode === 'sticky' ? 'sticky' : 'simple',
      permissionSetupPending: false,
    });
  }, [loadedSettings]);

  const handleEnableNonMac = useCallback(async () => {
    setActiveAction('enable');
    setError(null);
    try {
      const perm = await overlaySettings.getPermissionStatus();
      if (perm?.status) {
        setStatus(perm.status);
      }
      await persistOverlayChoice(true);
      setEnableOverlay(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setActiveAction(null);
    }
  }, [persistOverlayChoice]);

  const requestPermission = useCallback(async (permission: PermissionRequest) => {
    setActiveAction(permission);
    setError(null);
    if (permission === 'accessibility') {
      setAccessibilityAttempted(true);
    } else {
      setScreenRecordingAttempted(true);
    }
    try {
      const response = permission === 'accessibility'
        ? await overlaySettings.requestAccessibilityPermission()
        : await overlaySettings.requestScreenRecordingPermission();
      setStatus(response.status);
      // For Accessibility, open System Settings calmly only if still ungranted (without flashing an error).
      if (permission === 'accessibility' && !response.status.accessibilityGranted) {
        await overlaySettings.openAccessibilitySettings();
      }
      if (permission === 'screen-recording' && response.status.screenRecordingStatus === 'restricted' && response.error) {
        setError(response.error);
      }
      if (response.status.accessibilityGranted && response.status.screenRecordingGranted) {
        setEnableOverlay(true);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setActiveAction(null);
    }
  }, []);

  const handleResetAccessibility = useCallback(async () => {
    if (typeof overlaySettings.resetAccessibilityPermission !== 'function') {
      await overlaySettings.openAccessibilitySettings();
      return;
    }
    setActiveAction('reset-accessibility');
    setError(null);
    try {
      const response = await overlaySettings.resetAccessibilityPermission();
      setStatus(response.status);
      if (response.error) {
        setError(response.error);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setActiveAction(null);
    }
  }, []);

  const accessibilityGranted = isMac
    ? Boolean(status?.accessibilityGranted)
    : enableOverlay && Boolean(status?.accessibilityGranted ?? true);
  const screenRecordingGranted = isMac
    ? Boolean(status?.screenRecordingGranted)
    : enableOverlay && Boolean(status?.screenRecordingGranted ?? true);
  const allReady = isMac
    ? accessibilityGranted && screenRecordingGranted
    : enableOverlay;

  const handleFooterAction = useCallback(async () => {
    try {
      if (allReady || enableOverlay) {
        await persistOverlayChoice(true);
      }
    } catch (persistError) {
      console.warn('[OverlayPermissionsScreen] Failed to save overlay setup:', persistError);
    }
    onNextRef.current();
  }, [allReady, enableOverlay, persistOverlayChoice]);

  const handleFooterRef = useRef(handleFooterAction);
  handleFooterRef.current = handleFooterAction;

  const footerLabel = allReady
    ? t('onboarding.nav.continue', 'Continue')
    : t('onboarding.nav.skip', 'Skip');

  useEffect(() => {
    setFooterConfig({
      step: stepRef.current,
      continueLabel: footerLabel,
      continueAction: () => {
        void handleFooterRef.current();
      },
    });
  }, [footerLabel, setFooterConfig]);

  const accessibilityStatusLabel = accessibilityGranted
    ? t('onboarding.overlayPermissions.statusGranted', 'Granted')
    : t('onboarding.overlayPermissions.statusNotGranted', 'Not granted');

  const screenRecordingStatusLabel = screenRecordingGranted
    ? t('onboarding.overlayPermissions.statusGranted', 'Granted')
    : formatScreenRecordingStatus(status?.screenRecordingStatus, t);

  const duplicateCopyCount = status?.diagnostics?.duplicateCopyCount ?? 1;
  const bundleLabel = status?.diagnostics?.bundleId;

  return (
    <OnboardingScreenShell size="medium">
      <div className="mx-auto w-full max-w-[540px] space-y-5">
        <OnboardingHeading
          title={t('onboarding.overlayPermissions.title', 'Set up Overlay')}
          description={t(
            'onboarding.overlayPermissions.description',
            'Select any window, form, or region on your screen to capture visual and UI context straight into a chat.',
          )}
          align="center"
        />

        {!showPermissionSetup ? (
          <OnboardingSection tone="muted" padding="md">
            <div className="flex flex-col items-center space-y-4 py-1 text-center">
              <OverlayAdvertMockup shortcutLabel={shortcutLabel} />

              <div className="space-y-1">
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Layers className="h-4 w-4 text-[var(--oa-text-muted)]" aria-hidden="true" />
                  <h2 className="text-ui-sm font-semibold text-[var(--oa-text-strong)]">
                    {t('onboarding.overlayPermissions.enableCardTitle', 'Global Overlay')}
                  </h2>
                  {allReady ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                      <Check className="h-3 w-3" aria-hidden="true" />
                      {t('onboarding.overlayPermissions.readyLabel', 'Ready')}
                    </span>
                  ) : null}
                </div>
                <p className="mx-auto max-w-[400px] text-ui-xs leading-5 text-[var(--oa-text-muted)]">
                  {t(
                    'onboarding.overlayPermissions.enableCardSubtitle',
                    'Press {{shortcut}} anywhere to capture a region and send it to Interpreter.',
                    { shortcut: shortcutLabel },
                  )}
                </p>
              </div>

              {isMac ? (
                <Button
                  type="button"
                  variant={allReady ? 'outline' : 'default'}
                  size="sm"
                  data-testid="onboarding-overlay-setup-button"
                  onClick={() => setShowPermissionSetup(true)}
                >
                  {allReady
                    ? t('onboarding.overlayPermissions.reviewPermissions', 'Review permissions')
                    : t('onboarding.overlayPermissions.setUpPermissionsButton', 'Set Up Permissions')}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant={allReady ? 'outline' : 'default'}
                  size="sm"
                  data-testid="onboarding-overlay-verify-button"
                  disabled={activeAction !== null || allReady}
                  onClick={() => void handleEnableNonMac()}
                >
                  {allReady ? (
                    <>
                      <Check className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                      {t('onboarding.overlayPermissions.verifiedLabel', 'Overlay enabled')}
                    </>
                  ) : activeAction === 'enable' ? (
                    t('onboarding.overlayPermissions.checking', 'Enabling...')
                  ) : (
                    t('onboarding.overlayPermissions.setUpPermissionsButton', 'Set Up Permissions')
                  )}
                </Button>
              )}

              {error ? <p className="text-ui-xs text-destructive">{error}</p> : null}
            </div>
          </OnboardingSection>
        ) : (
          <OnboardingSection tone="muted" padding="md">
            <div className="space-y-4">
              <div className="divide-y divide-[var(--oa-border)]">
                <PermissionCheckRow
                  stepLabel="Step 1"
                  icon={<MousePointer2 className="h-4 w-4 text-[var(--oa-text-muted)]" aria-hidden="true" />}
                  title={t('onboarding.overlayPermissions.accessibilityTitle', 'Accessibility')}
                  description={t(
                    'onboarding.overlayPermissions.accessibilityDescription',
                    'Lets Interpreter inspect UI controls in the window you select.',
                  )}
                  statusText={accessibilityStatusLabel}
                  granted={accessibilityGranted}
                  actionLabel={t('onboarding.overlayPermissions.grant', 'Grant')}
                  activeLabel={t('onboarding.overlayPermissions.opening', 'Opening...')}
                  active={activeAction === 'accessibility'}
                  disabled={activeAction !== null}
                  showActionButton={isMac}
                  onAction={() => void requestPermission('accessibility')}
                />

                <PermissionCheckRow
                  stepLabel="Step 2"
                  icon={<Monitor className="h-4 w-4 text-[var(--oa-text-muted)]" aria-hidden="true" />}
                  title={t('onboarding.overlayPermissions.screenRecordingTitle', 'Screen Recording')}
                  description={t(
                    'onboarding.overlayPermissions.screenRecordingDescription',
                    'Lets Interpreter capture a snapshot of the selected region.',
                  )}
                  statusText={screenRecordingStatusLabel}
                  granted={screenRecordingGranted}
                  actionLabel={t('onboarding.overlayPermissions.grant', 'Grant')}
                  activeLabel={t('onboarding.overlayPermissions.opening', 'Opening...')}
                  active={activeAction === 'screen-recording'}
                  disabled={activeAction !== null}
                  showActionButton={isMac}
                  onAction={() => void requestPermission('screen-recording')}
                />
              </div>

              {isMac && accessibilityAttempted && !accessibilityGranted ? (
                <div className="rounded-[12px] border border-[var(--oa-border)] bg-[var(--oa-bg-app)] p-3 text-left space-y-2">
                  <p className="text-ui-xs font-medium text-[var(--oa-text-strong)]">
                    Already toggled Interpreter on in System Settings?
                  </p>
                  <p className="text-ui-xs leading-5 text-[var(--oa-text-muted)]">
                    {duplicateCopyCount > 1
                      ? `macOS has ${duplicateCopyCount} registered copies (${bundleLabel ?? 'interpreter'}). A stale or unsigned copy can hold the Accessibility toggle while this app stays ungranted. Click Reset Permission Entry, then re-allow Interpreter.`
                      : 'If macOS is holding onto an older build’s permission entry, click Reset Permission Entry and re-enable Interpreter when prompted.'}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="onboarding-overlay-reset-accessibility"
                    disabled={activeAction !== null}
                    onClick={() => void handleResetAccessibility()}
                  >
                    <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                    Reset Permission Entry
                  </Button>
                </div>
              ) : null}

              {isMac && screenRecordingAttempted && !screenRecordingGranted ? (
                <p className="text-ui-xs leading-5 text-[var(--oa-text-muted)]">
                  After enabling Screen Recording in System Settings, choose Quit &amp; Reopen if macOS asks to apply it.
                </p>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--oa-border)] pt-3">
                <button
                  type="button"
                  onClick={() => setShowPermissionSetup(false)}
                  className="text-ui-xs text-[var(--oa-text-muted)] hover:text-[var(--oa-text-strong)]"
                >
                  Back to preview
                </button>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={activeAction !== null}
                  onClick={() => void refreshStatus()}
                >
                  <RefreshCw className={cn('mr-1.5 h-3.5 w-3.5', activeAction === 'refresh' && 'animate-spin')} aria-hidden="true" />
                  {activeAction === 'refresh'
                    ? t('onboarding.overlayPermissions.checking', 'Checking...')
                    : t('onboarding.overlayPermissions.checkAgain', 'Check again')}
                </Button>
              </div>

              {error ? <p className="text-ui-xs text-destructive">{error}</p> : null}
            </div>
          </OnboardingSection>
        )}
      </div>
    </OnboardingScreenShell>
  );
}
