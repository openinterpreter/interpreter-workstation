/**
 * FeedbackScreen - Final onboarding screen
 *
 * Points new users accurately to Settings -> General -> Send Feedback
 * and Help -> Leave Feedback, and completes onboarding on Start.
 */

import { useCallback, useEffect, useRef } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { motion, useReducedMotion } from 'motion/react';
import { MessageSquare, Settings } from 'lucide-react';
import { Button } from '../../ui/button';
import { openFeedbackPopover } from '../../../utils/feedback';
import { OnboardingHeading, OnboardingScreenShell, OnboardingSection } from '../components/OnboardingScreenShell';
import { useOnboarding } from '../OnboardingContext';

interface FeedbackScreenProps {
  /** Called when the user clicks "Start" to complete onboarding. */
  onComplete: () => void | Promise<boolean | void>;
  /** User name collected earlier in onboarding. */
  name: string;
}

export function FeedbackScreen({ onComplete, name }: FeedbackScreenProps) {
  const { t } = useTranslation();
  const { currentStep, setFooterConfig } = useOnboarding();
  const stepRef = useRef(currentStep);
  const reducedMotion = useReducedMotion();

  const handleGetStarted = useCallback(async () => {
    const completionResult = await onComplete();
    if (completionResult === false) {
      return;
    }
  }, [onComplete]);

  const handleGetStartedRef = useRef(handleGetStarted);
  handleGetStartedRef.current = handleGetStarted;
  const startLabel = t('onboarding.nav.start', 'Start');

  useEffect(() => {
    setFooterConfig({
      step: stepRef.current,
      continueLabel: startLabel,
      continueAction: () => { void handleGetStartedRef.current(); },
    });
  }, [setFooterConfig, startLabel]);

  return (
    <OnboardingScreenShell size="medium">
      <div className="space-y-6 text-center">
        <OnboardingHeading
          title={t('onboarding.feedback.title')}
          className="space-y-4"
        />

        <motion.div
          className="mx-auto max-w-[460px]"
          initial={reducedMotion ? { opacity: 1, y: 0 } : { opacity: 0, y: -12, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={reducedMotion ? { duration: 0 } : { duration: 0.4, delay: 0.1, ease: [0.22, 1, 0.36, 1] }}
        >
          <OnboardingSection tone="muted" padding="md" className="text-left">
            <div className="flex items-center justify-between gap-4">
              <div className="flex min-w-0 items-center gap-3">
                <div
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]"
                  style={{
                    border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 58%, transparent)',
                    backgroundColor: 'color-mix(in srgb, var(--oa-bg-app) 72%, var(--oa-bg-subtle) 28%)',
                  }}
                >
                  <Settings className="h-4 w-4 text-[var(--oa-text-muted)]" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <p className="text-ui-sm font-medium text-[var(--oa-text-strong)]">
                    {t('onboarding.feedback.settingsPath', 'Settings → General → Feedback')}
                  </p>
                  <p className="text-ui-xs text-[var(--oa-text-muted)]">
                    {t('onboarding.feedback.helpMenuHint', 'Or Help → Leave Feedback')}
                  </p>
                </div>
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => openFeedbackPopover()}
                className="shrink-0"
              >
                <MessageSquare className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                {t('settings.general.sendFeedback', 'Send Feedback')}
              </Button>
            </div>
          </OnboardingSection>
        </motion.div>

        <div className="mx-auto max-w-[42rem] space-y-3 text-center text-[15px] leading-7 text-[var(--oa-text-muted)]">
          <p>
            <Trans
              i18nKey="onboarding.feedback.descriptionIntro"
              components={{
                strong: <strong className="font-semibold text-[var(--oa-text-strong)]" />,
              }}
            />
          </p>
          <p>{t('onboarding.feedback.descriptionResponseTime')}</p>
        </div>

        <p className="mx-auto max-w-[28rem] pt-2 text-[15px] leading-7 text-[var(--oa-text-muted)]">
          {t('onboarding.feedback.thanks', { name })}
        </p>
      </div>
    </OnboardingScreenShell>
  );
}
