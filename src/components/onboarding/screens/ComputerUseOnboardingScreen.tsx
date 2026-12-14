import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Monitor, ShieldCheck } from 'lucide-react';
import { useComputerUsePermissions } from '../../../hooks/useComputerUsePermissions';
import { useOnboardingFooter } from '../../../hooks/useOnboardingFooter';
import { ComputerUsePermissionChecklist } from '../../ComputerUsePermissionChecklist';
import { Button } from '../../ui/button';
import { OnboardingHeading, OnboardingScreenShell, OnboardingSection } from '../components/OnboardingScreenShell';

interface ComputerUseOnboardingScreenProps {
  onNext: () => void;
}

function ComputerUsePreviewMockup() {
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
          <Monitor className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="font-medium text-[var(--oa-text-strong)]">Notes &amp; Mail</span>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full bg-primary/12 px-2 py-0.5 text-[10px] font-medium text-primary">
          <ShieldCheck className="h-2.5 w-2.5" aria-hidden="true" />
          Only with your permission
        </span>
      </div>

      <div className="space-y-2 rounded-[12px] border border-[var(--oa-border)] bg-[var(--oa-bg-app)] p-3">
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-medium text-[var(--oa-text-strong)]">Read screen &amp; app controls</span>
          <span className="text-[var(--oa-text-muted)]">Ask first</span>
        </div>
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-medium text-[var(--oa-text-strong)]">Click &amp; type across apps</span>
          <span className="text-[var(--oa-text-muted)]">When approved</span>
        </div>
      </div>
    </div>
  );
}

/**
 * Centered Computer Use onboarding screen letting users grant macOS app-control
 * and screen-reading permissions upfront (or skip and grant later).
 */
export function ComputerUseOnboardingScreen({ onNext }: ComputerUseOnboardingScreenProps) {
  const { t } = useTranslation();
  const [showPermissionSetup, setShowPermissionSetup] = useState(false);
  const permissions = useComputerUsePermissions({
    pollWhileIncomplete: showPermissionSetup,
  });

  const { isMac, allGranted, error } = permissions;
  const allReady = isMac ? allGranted : true;
  const footerLabel = allReady
    ? t('onboarding.nav.continue', 'Continue')
    : t('onboarding.nav.skip', 'Skip');

  useOnboardingFooter({
    continueLabel: footerLabel,
    onContinue: onNext,
  });

  return (
    <OnboardingScreenShell size="medium">
      <div className="mx-auto w-full max-w-[540px] space-y-5">
        <OnboardingHeading
          title={t('onboarding.computerUse.title', 'Set up Computer Use')}
          description={t(
            'onboarding.computerUse.description',
            'Let Interpreter read information from and control other apps on your computer when you give it permission to.',
          )}
          align="center"
        />

        {!showPermissionSetup ? (
          <OnboardingSection tone="muted" padding="md">
            <div className="flex flex-col items-center space-y-4 py-1 text-center">
              <ComputerUsePreviewMockup />

              <div className="space-y-1">
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-[var(--oa-text-muted)]" aria-hidden="true" />
                  <h2 className="text-ui-sm font-semibold text-[var(--oa-text-strong)]">
                    {t('onboarding.computerUse.cardTitle', 'Computer Use')}
                  </h2>
                  {allReady ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                      <Check className="h-3 w-3" aria-hidden="true" />
                      {t('onboarding.computerUse.readyLabel', 'Ready')}
                    </span>
                  ) : null}
                </div>
                <p className="mx-auto max-w-[400px] text-ui-xs leading-5 text-[var(--oa-text-muted)]">
                  {isMac
                    ? t(
                      'onboarding.computerUse.cardSubtitle',
                      'Grant Accessibility and Screen Recording so Interpreter can read info and act in apps you approve.',
                    )
                    : t(
                      'onboarding.computerUse.cardSubtitleNonMac',
                      'Computer Use can inspect and control desktop apps whenever you approve an action.',
                    )}
                </p>
              </div>

              {isMac ? (
                <Button
                  type="button"
                  variant={allReady ? 'outline' : 'default'}
                  size="sm"
                  data-testid="onboarding-computer-use-setup-button"
                  onClick={() => setShowPermissionSetup(true)}
                >
                  {allReady
                    ? t('onboarding.computerUse.reviewPermissions', 'Review permissions')
                    : t('onboarding.computerUse.setUpPermissionsButton', 'Set Up Permissions')}
                </Button>
              ) : null}

              {error ? <p className="text-ui-xs text-destructive">{error}</p> : null}
            </div>
          </OnboardingSection>
        ) : (
          <OnboardingSection tone="muted" padding="md">
            <ComputerUsePermissionChecklist
              permissions={permissions}
              resetButtonTestId="onboarding-computer-use-reset-accessibility"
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
