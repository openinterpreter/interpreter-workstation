import { useEffect } from 'react';
import { useOnboarding } from '../OnboardingContext';
import { OnboardingScreenShell } from '../components/OnboardingScreenShell';
import { OrganizationConnection } from '../../settings/OrganizationConnection';

export function OrganizationScreen({ onNext }: { onNext: () => void }) {
  const { currentStep, setFooterConfig } = useOnboarding();
  useEffect(() => {
    setFooterConfig({ step: currentStep, hideContinue: true });
  }, [currentStep, setFooterConfig]);
  return <OnboardingScreenShell size="form">
    <OrganizationConnection onNext={onNext} />
  </OnboardingScreenShell>;
}
