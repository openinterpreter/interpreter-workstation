import { ONBOARDING_STATE_VERSION, type OnboardingState } from '../../shared/types/onboardingState';

export function shouldShowOnboarding(state: Pick<OnboardingState, 'version' | 'completed'>): boolean {
  if (state.version !== ONBOARDING_STATE_VERSION || typeof state.completed !== 'boolean') {
    throw new Error('Invalid or unsupported setup state');
  }
  return !state.completed;
}
