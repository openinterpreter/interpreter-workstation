import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Loader2, Shield } from 'lucide-react';

import { useOnboardingFooter } from '../../../hooks/useOnboardingFooter';
import { nativeTools } from '../../../ipc';
import {
  CODEX_SANDBOX_MODE_CHANGED_EVENT,
  DEFAULT_CODEX_SANDBOX_MODE,
  type CodexSandboxMode,
} from '../../../lib/codex/sandbox-ui';
import { formatWindowsSandboxSetupError } from '../../../lib/codex/windows-sandbox-setup-error';
import { cn } from '../../../lib/utils';
import { Button } from '../../ui/button';
import { OnboardingHeading, OnboardingScreenShell, OnboardingSection } from '../components/OnboardingScreenShell';

const WINDOWS_SANDBOX_STORAGE_KEY = 'codex-windows-sandbox-setup-notice-v1';

interface WindowsSandboxSetupScreenProps {
  onNext: () => void;
}

export function WindowsSandboxSetupScreen({ onNext }: WindowsSandboxSetupScreenProps) {
  const { t } = useTranslation();
  const [ready, setReady] = useState(false);
  const [checking, setChecking] = useState(true);
  const [settingUp, setSettingUp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onNextRef = useRef(onNext);
  onNextRef.current = onNext;

  useEffect(() => {
    let active = true;
    async function checkState() {
      try {
        const storedReady =
          typeof window !== 'undefined' && window.localStorage.getItem(WINDOWS_SANDBOX_STORAGE_KEY) === 'completed';
        if (storedReady) {
          if (active) {
            setReady(true);
            setChecking(false);
          }
          return;
        }
        const result = await nativeTools.getSandboxMode();
        const mode = (result.mode ?? DEFAULT_CODEX_SANDBOX_MODE) as CodexSandboxMode;
        if (active) {
          setReady(mode === 'danger-full-access');
        }
      } catch {
        // Leave not ready so user can run setup or skip.
      } finally {
        if (active) setChecking(false);
      }
    }
    void checkState();
    return () => {
      active = false;
    };
  }, []);

  const handleSetUp = useCallback(async () => {
    setSettingUp(true);
    setError(null);
    try {
      const result = await nativeTools.setupWindowsSandbox('elevated');
      if (!result.success) {
        setError(formatWindowsSandboxSetupError(result.error));
        return;
      }
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(WINDOWS_SANDBOX_STORAGE_KEY, 'completed');
      }
      setReady(true);
      window.dispatchEvent(new CustomEvent(CODEX_SANDBOX_MODE_CHANGED_EVENT, { detail: { mode: 'workspace-write' } }));
    } catch (err) {
      setError(formatWindowsSandboxSetupError(err instanceof Error ? err.message : null));
    } finally {
      setSettingUp(false);
    }
  }, []);

  useOnboardingFooter({
    continueLabel: ready
      ? t('onboarding.nav.continue', 'Continue')
      : t('onboarding.nav.skip', 'Skip'),
    continueDisabled: settingUp,
    onContinue: () => onNextRef.current(),
  });

  return (
    <OnboardingScreenShell size="medium">
      <div className="mx-auto w-full max-w-[540px] space-y-6">
        <OnboardingHeading
          title={t('onboarding.windowsSandbox.title', 'Windows Sandbox')}
          description={t(
            'onboarding.windowsSandbox.description',
            'Configure local Windows sandbox accounts and folder permissions so Interpreter can run commands and edit files safely.',
          )}
          align="center"
        />

        <OnboardingSection tone="muted" padding="md">
          <div className="flex flex-col items-center space-y-4 py-2 text-center">
            <div
              className="flex h-12 w-12 items-center justify-center rounded-[14px]"
              style={{
                border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 58%, transparent)',
                backgroundColor: 'color-mix(in srgb, var(--oa-bg-app) 82%, var(--oa-bg-subtle) 18%)',
              }}
            >
              <Shield className="h-5 w-5 text-foreground" aria-hidden="true" />
            </div>

            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-center gap-2">
                <h2 className="text-ui-base font-semibold text-[var(--oa-text-strong)]">
                  {t('onboarding.windowsSandbox.cardTitle', 'Isolated execution environment')}
                </h2>
                <span
                  data-testid="windows-sandbox-status-pill"
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium',
                    ready
                      ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                      : 'bg-muted/60 text-[var(--oa-text-muted)]',
                  )}
                >
                  {ready ? (
                    <Check className="h-3 w-3" aria-hidden="true" />
                  ) : (
                    <span className="h-1.5 w-1.5 rounded-full bg-current opacity-70" />
                  )}
                  {ready
                    ? t('onboarding.windowsSandbox.ready', 'Ready')
                    : t('onboarding.windowsSandbox.notSetUp', 'Recommended')}
                </span>
              </div>
              <p className="mx-auto max-w-[400px] text-ui-xs leading-5 text-[var(--oa-text-muted)]">
                {t(
                  'onboarding.windowsSandbox.note',
                  'Windows will ask for administrator approval once. You can skip this now and set it up anytime in Settings → Permissions.',
                )}
              </p>
            </div>

            <Button
              type="button"
              variant={ready ? 'outline' : 'default'}
              size="sm"
              data-testid="windows-sandbox-setup-button"
              disabled={checking || settingUp || ready}
              onClick={() => void handleSetUp()}
            >
              {settingUp ? (
                <>
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  {t('onboarding.windowsSandbox.settingUp', 'Setting up...')}
                </>
              ) : ready ? (
                <>
                  <Check className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  {t('onboarding.windowsSandbox.completedButton', 'Windows Sandbox ready')}
                </>
              ) : (
                t('onboarding.windowsSandbox.setupButton', 'Set Up Windows Sandbox')
              )}
            </Button>

            {error ? <p className="text-ui-xs text-destructive">{error}</p> : null}
          </div>
        </OnboardingSection>
      </div>
    </OnboardingScreenShell>
  );
}
