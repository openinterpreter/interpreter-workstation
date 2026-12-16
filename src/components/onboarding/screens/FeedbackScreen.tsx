/**
 * FeedbackScreen - Final onboarding screen
 *
 * Shows a centered OS-aware mockup of Help -> Leave Feedback and completes onboarding on Start.
 */

import { useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { motion, useReducedMotion } from 'motion/react';
import { MousePointer } from 'lucide-react';
import { getRuntimeSystemInfo } from '../../../ipc';
import { isMacPlatform } from '../../../utils/platformShortcuts';
import { openFeedbackPopover } from '../../../utils/feedback';
import { OnboardingHeading, OnboardingScreenShell, OnboardingSection } from '../components/OnboardingScreenShell';
import { useOnboarding } from '../OnboardingContext';

interface FeedbackScreenProps {
  /** Called when the user clicks "Start" to complete onboarding. */
  onComplete: () => void | Promise<boolean | void>;
  /** User name collected earlier in onboarding. */
  name: string;
}

function HelpMenuMockup({
  isMac,
  onTryOpen,
}: {
  isMac: boolean;
  onTryOpen: () => void;
}) {
  const menuItems = isMac
    ? ['File', 'Edit', 'View', 'Window', 'Help']
    : ['File', 'Edit', 'View', 'Help'];

  return (
    <div
      data-testid={isMac ? 'help-menu-mockup-macos' : 'help-menu-mockup-windows'}
      className="mx-auto w-full max-w-[440px] select-none overflow-hidden rounded-[14px]"
      style={{
        border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 72%, transparent)',
        backgroundColor: 'color-mix(in srgb, var(--oa-bg-app) 96%, transparent)',
      }}
    >
      {/* Top menu strip */}
      <div
        className="flex items-center justify-between px-3 py-2 text-[12px]"
        style={{
          borderBottom: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 55%, transparent)',
          backgroundColor: 'color-mix(in srgb, var(--oa-bg-subtle) 58%, var(--oa-bg-app) 42%)',
        }}
      >
        <div className="flex items-center gap-3">
          {isMac ? (
            <>
              <span className="font-semibold text-[var(--oa-text-strong)]" aria-hidden="true"></span>
              <span className="font-semibold text-[var(--oa-text-strong)]">Interpreter</span>
            </>
          ) : (
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-foreground/75" aria-hidden="true" />
          )}
          <div className="flex items-center gap-2.5 text-[var(--oa-text-muted)]">
            {menuItems.map((label) => {
              const isHelp = label === 'Help';
              return (
                <span
                  key={label}
                  className={
                    isHelp
                      ? 'rounded-[6px] bg-foreground/[0.1] px-2 py-0.5 font-medium text-[var(--oa-text-strong)]'
                      : 'px-0.5'
                  }
                >
                  {label}
                </span>
              );
            })}
          </div>
        </div>

        {!isMac ? (
          <div className="flex items-center gap-2 text-[10px] text-[var(--oa-text-muted)]" aria-hidden="true">
            <span>—</span>
            <span>□</span>
            <span>×</span>
          </div>
        ) : null}
      </div>

      {/* Dropdown anchored beneath Help */}
      <div className="relative flex justify-end px-4 pb-4 pt-2 sm:pr-20">
        <div
          className="w-[210px] rounded-[10px] p-1 text-left shadow-lg"
          style={{
            border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 78%, transparent)',
            backgroundColor: 'var(--oa-bg-app)',
          }}
        >
          <button
            type="button"
            onClick={onTryOpen}
            className="relative flex w-full items-center justify-between rounded-[7px] bg-primary px-2.5 py-1.5 text-[12px] font-medium text-primary-foreground"
          >
            <span>Leave Feedback…</span>
            <MousePointer className="h-3.5 w-3.5 translate-y-1 fill-white text-black drop-shadow" aria-hidden="true" />
          </button>
          <div className="px-2.5 py-1.5 text-[12px] text-[var(--oa-text-muted)]">What&apos;s New…</div>
          <div className="my-1 h-px bg-[var(--oa-border)]/60" />
          <div className="px-2.5 py-1.5 text-[12px] text-[var(--oa-text-muted)]">Learn More</div>
        </div>
      </div>
    </div>
  );
}

export function FeedbackScreen({ onComplete, name }: FeedbackScreenProps) {
  const { t } = useTranslation();
  const { currentStep, setFooterConfig } = useOnboarding();
  const stepRef = useRef(currentStep);
  const reducedMotion = useReducedMotion();
  const platform = typeof getRuntimeSystemInfo === 'function' ? getRuntimeSystemInfo().platform : 'darwin';
  const isMac = isMacPlatform(platform);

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
      <div className="mx-auto w-full max-w-[540px] space-y-5 text-center">
        <OnboardingHeading
          title={t('onboarding.feedback.title', 'One last thing')}
          description={t(
            'onboarding.feedback.helpOnlySubtitle',
            'If anything feels broken or could be better, open Help → Leave Feedback anytime.',
          )}
          align="center"
        />

        <motion.div
          initial={reducedMotion ? { opacity: 1, y: 0 } : { opacity: 0, y: -10, scale: 0.985 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={reducedMotion ? { duration: 0 } : { duration: 0.35, delay: 0.08, ease: [0.22, 1, 0.36, 1] }}
        >
          <OnboardingSection tone="muted" padding="md">
            <HelpMenuMockup isMac={isMac} onTryOpen={() => openFeedbackPopover()} />
          </OnboardingSection>
        </motion.div>

        <div className="mx-auto max-w-[440px] space-y-1.5 text-ui-sm text-[var(--oa-text-muted)]">
          <p>{t('onboarding.feedback.descriptionResponseTime', 'We read every message and usually respond within 24 hours.')}</p>
          <p className="text-[var(--oa-text-strong)]">
            {t('onboarding.feedback.thanks', { name })}
          </p>
        </div>
      </div>
    </OnboardingScreenShell>
  );
}
