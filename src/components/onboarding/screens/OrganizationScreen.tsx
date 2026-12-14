import { useHiddenOnboardingContinue } from '../../../hooks/useOnboardingFooter';
import { OnboardingScreenShell } from '../components/OnboardingScreenShell';
import { OrganizationConnection } from '../../settings/OrganizationConnection';

export function OrganizationScreen({ onNext }: { onNext: () => void }) {
  useHiddenOnboardingContinue();
  return <OnboardingScreenShell size="form">
    <OrganizationConnection onNext={onNext} />
  </OnboardingScreenShell>;
}
