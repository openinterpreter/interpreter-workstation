import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Layers, Sparkles } from 'lucide-react';

import {
  DEFAULT_INTERPRETER_OVERLAY_SETTINGS,
  type InterpreterOverlaySettings,
} from '../../../../apps/interpreter-overlay/shared/settings';
import { overlaySettings } from '../../../ipc';
import { useComputerUsePermissions } from '../../../hooks/useComputerUsePermissions';
import { useOnboardingFooter } from '../../../hooks/useOnboardingFooter';
import { useOverlayOnboardingSettings } from '../../../hooks/useOverlayPermissionsPolling';
import { ComputerUsePermissionChecklist } from '../../ComputerUsePermissionChecklist';
import { Button } from '../../ui/button';
import { OnboardingHeading, OnboardingScreenShell, OnboardingSection } from '../components/OnboardingScreenShell';

interface OverlayPermissionsScreenProps {
  onNext: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

/**
 * Overlay onboarding slide shown after Computer Use setup.
 * If macOS permissions were already granted in Computer Use, skips permission
 * prompts and lets the user enable Overlay directly; otherwise offers inline
 * permission setup.
 */
export function OverlayPermissionsScreen({ onNext }: OverlayPermissionsScreenProps) {
  const { t } = useTranslation();
  const [loadedSettings, setLoadedSettings] = useState<InterpreterOverlaySettings>(
    DEFAULT_INTERPRETER_OVERLAY_SETTINGS,
  );
  const [showPermissionSetup, setShowPermissionSetup] = useState(false);
  const [enableOverlay, setEnableOverlay] = useState(false);
  const [enablingOverlay, setEnablingOverlay] = useState(false);
  const [enableError, setEnableError] = useState<string | null>(null);

  const permissions = useComputerUsePermissions({
    pollWhileIncomplete: showPermissionSetup,
  });
  const { isMac, allGranted, activeAction, error: permissionError } = permissions;
  const shortcutLabel = isMac ? 'Control+Space' : 'Ctrl+Space';

  const handleSettingsLoaded = useCallback((settings: InterpreterOverlaySettings) => {
    setLoadedSettings(settings);
    if (settings.enabled) {
      setEnableOverlay(true);
    }
  }, []);
  useOverlayOnboardingSettings(handleSettingsLoaded);

  const persistOverlayChoice = useCallback(async (enabled: boolean) => {
    if (typeof overlaySettings?.set !== 'function') return;
    await overlaySettings.set({
      ...loadedSettings,
      enabled,
      mode: loadedSettings.mode === 'sticky' ? 'sticky' : 'simple',
      permissionSetupPending: false,
    });
  }, [loadedSettings]);

  const handleEnableOverlay = useCallback(async () => {
    setEnablingOverlay(true);
    setEnableError(null);
    try {
      await permissions.fetchStatusSilently();
      await persistOverlayChoice(true);
      setEnableOverlay(true);
    } catch (err) {
      setEnableError(errorMessage(err));
    } finally {
      setEnablingOverlay(false);
    }
  }, [permissions, persistOverlayChoice]);

  const permissionsReady = !isMac || allGranted;
  const overlayReady = enableOverlay || (showPermissionSetup && allGranted);

  const handleFooterAction = useCallback(async () => {
    try {
      if (overlayReady) {
        await persistOverlayChoice(true);
      }
    } catch (persistError) {
      console.warn('[OverlayPermissionsScreen] Failed to save overlay setup:', persistError);
    }
    onNext();
  }, [onNext, overlayReady, persistOverlayChoice]);

  const footerLabel = overlayReady
    ? t('onboarding.nav.continue', 'Continue')
    : t('onboarding.nav.skip', 'Skip');

  useOnboardingFooter({
    continueLabel: footerLabel,
    onContinue: handleFooterAction,
  });

  const displayedError = enableError ?? permissionError;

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

        {!showPermissionSetup || permissionsReady ? (
          <OnboardingSection tone="muted" padding="md">
            <div className="flex flex-col items-center space-y-4 py-1 text-center">
              <OverlayAdvertMockup shortcutLabel={shortcutLabel} />

              <div className="space-y-1">
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Layers className="h-4 w-4 text-[var(--oa-text-muted)]" aria-hidden="true" />
                  <h2 className="text-ui-sm font-semibold text-[var(--oa-text-strong)]">
                    {t('onboarding.overlayPermissions.enableCardTitle', 'Global Overlay')}
                  </h2>
                  {(enableOverlay || (isMac && allGranted)) ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                      <Check className="h-3 w-3" aria-hidden="true" />
                      {enableOverlay
                        ? t('onboarding.overlayPermissions.verifiedLabel', 'Overlay enabled')
                        : t('onboarding.overlayPermissions.permissionsReadyLabel', 'Permissions ready')}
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

              {permissionsReady ? (
                <Button
                  type="button"
                  variant={enableOverlay ? 'outline' : 'default'}
                  size="sm"
                  data-testid="onboarding-overlay-enable-button"
                  disabled={enablingOverlay || activeAction !== null || enableOverlay}
                  onClick={() => void handleEnableOverlay()}
                >
                  {enableOverlay ? (
                    <>
                      <Check className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                      {t('onboarding.overlayPermissions.verifiedLabel', 'Overlay enabled')}
                    </>
                  ) : enablingOverlay ? (
                    t('onboarding.overlayPermissions.enabling', 'Enabling...')
                  ) : (
                    t('onboarding.overlayPermissions.enableButton', 'Enable Overlay')
                  )}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  data-testid="onboarding-overlay-setup-button"
                  onClick={() => setShowPermissionSetup(true)}
                >
                  {t('onboarding.overlayPermissions.setUpPermissionsButton', 'Set Up Permissions')}
                </Button>
              )}

              {displayedError ? <p className="text-ui-xs text-destructive">{displayedError}</p> : null}
            </div>
          </OnboardingSection>
        ) : (
          <OnboardingSection tone="muted" padding="md">
            <ComputerUsePermissionChecklist
              permissions={permissions}
              accessibilityDescription={t(
                'onboarding.overlayPermissions.accessibilityDescription',
                'Lets Interpreter inspect UI controls in the window you select.',
              )}
              screenRecordingDescription={t(
                'onboarding.overlayPermissions.screenRecordingDescription',
                'Lets Interpreter capture a snapshot of the selected region.',
              )}
              resetButtonTestId="onboarding-overlay-reset-accessibility"
              footerLeading={(
                <button
                  type="button"
                  onClick={() => setShowPermissionSetup(false)}
                  className="text-ui-xs text-[var(--oa-text-muted)] hover:text-[var(--oa-text-strong)]"
                >
                  Back to preview
                </button>
              )}
            />
          </OnboardingSection>
        )}
      </div>
    </OnboardingScreenShell>
  );
}
