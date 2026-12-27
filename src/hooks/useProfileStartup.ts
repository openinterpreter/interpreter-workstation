import { useEffect, useState } from 'react';
import type { OnboardingState } from '../../shared/types/onboardingState';
import { shouldShowOnboarding } from '../lib/onboardingGate';

export function useProfileStartup(load: () => Promise<{ state: OnboardingState }>, skip: boolean) {
  const [phase, setPhase] = useState<'loading' | 'recovery' | 'onboarding' | 'ready'>(
    skip ? 'ready' : 'loading',
  );

  useEffect(() => {
    if (phase !== 'loading') return;
    let active = true;
    async function read() {
      try {
        const { state } = await load();
        if (active) setPhase(shouldShowOnboarding(state) ? 'onboarding' : 'ready');
      } catch {
        if (active) setPhase('recovery');
      }
    }
    void read();
    return () => { active = false; };
  }, [load, phase]);

  return { phase, retry: () => setPhase('loading') };
}
