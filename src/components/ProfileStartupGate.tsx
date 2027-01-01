import type { ReactNode } from 'react';
import { PROFILE_RECOVERY_DETAIL, PROFILE_RECOVERY_TITLE } from '../../shared/profileRecovery';
import type { OnboardingState } from '../../shared/types/onboardingState';
import { useProfileStartup } from '../hooks/useProfileStartup';

type Props = {
  load: () => Promise<{ state: OnboardingState }>;
  skip: boolean;
  children: (needsSetup: boolean) => ReactNode;
};

export function ProfileStartupGate({ load, skip, children }: Props) {
  const { phase, retry } = useProfileStartup(load, skip);

  if (phase === 'loading') {
    return <main className="grid h-dvh place-items-center bg-background text-foreground" role="status">
      Opening your profile…
    </main>;
  }
  if (phase === 'recovery') {
    return (
      <main className="grid h-dvh place-items-center overflow-auto bg-background p-6 text-foreground">
        <section className="w-full max-w-md space-y-4" role="alert">
          <h1 className="text-ui-lg font-medium">{PROFILE_RECOVERY_TITLE}</h1>
          <p className="text-ui-sm leading-6 text-muted-foreground">{PROFILE_RECOVERY_DETAIL}</p>
          <button type="button" onClick={retry}
            className="rounded-lg bg-primary px-4 py-2 text-ui-sm font-medium text-primary-foreground focus-visible:ring-2 focus-visible:ring-primary">
            Try again
          </button>
        </section>
      </main>
    );
  }
  return children(phase === 'onboarding');
}
