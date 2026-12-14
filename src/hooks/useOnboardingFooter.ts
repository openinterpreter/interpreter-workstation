import { useEffect, useRef } from 'react';
import { useOnboarding } from '../components/onboarding/OnboardingContext';

/** For steps whose choices advance directly, without a separate footer CTA. */
export function useHiddenOnboardingContinue(): void {
  const { currentStep, setFooterConfig } = useOnboarding();
  useEffect(() => {
    setFooterConfig({ step: currentStep, hideContinue: true });
  }, [currentStep, setFooterConfig]);
}

interface UseOnboardingFooterOptions {
  continueLabel: string;
  continueDisabled?: boolean;
  continueLoading?: boolean;
  onContinue: () => void | Promise<unknown>;
}

/**
 * Registers the active onboarding step's footer CTA inside an approved hook module,
 * stabilizing callback refs so unstable translations never cause render loops.
 */
export function useOnboardingFooter({
  continueLabel,
  continueDisabled,
  continueLoading,
  onContinue,
}: UseOnboardingFooterOptions): void {
  const { currentStep, setFooterConfig } = useOnboarding();
  const stepRef = useRef(currentStep);
  const actionRef = useRef(onContinue);
  actionRef.current = onContinue;

  useEffect(() => {
    setFooterConfig({
      step: stepRef.current,
      continueLabel,
      continueDisabled,
      continueLoading,
      continueAction: () => {
        void actionRef.current();
      },
    });
  }, [continueDisabled, continueLabel, continueLoading, setFooterConfig]);
}
