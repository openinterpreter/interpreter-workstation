import type { HostCapabilities } from '../../../shared/types/hostCapabilities';

export interface OnboardingStepDefinition {
  id: string;
  telemetryName: string;
  enabled: boolean;
  includeWhenBucketDetected: boolean;
}

export const ONBOARDING_STEPS = [
  { id: 'name', telemetryName: 'name', enabled: true, includeWhenBucketDetected: true },
  { id: 'organization', telemetryName: 'organization', enabled: true, includeWhenBucketDetected: true },
  { id: 'privacy', telemetryName: 'privacy', enabled: true, includeWhenBucketDetected: true },
  { id: 'overlay-permissions', telemetryName: 'overlay_permissions', enabled: true, includeWhenBucketDetected: true },
  { id: 'browser-extension', telemetryName: 'browser_extension', enabled: true, includeWhenBucketDetected: true },
  { id: 'plugins', telemetryName: 'plugins', enabled: true, includeWhenBucketDetected: true },
  { id: 'simple-mcp', telemetryName: 'simple_mcp', enabled: false, includeWhenBucketDetected: false },
  { id: 'model-setup', telemetryName: 'model_setup', enabled: true, includeWhenBucketDetected: true },
  { id: 'model-credits', telemetryName: 'model_credits', enabled: false, includeWhenBucketDetected: false },
  { id: 'stay-connected', telemetryName: 'stay_connected', enabled: true, includeWhenBucketDetected: true },
  { id: 'feedback', telemetryName: 'feedback', enabled: true, includeWhenBucketDetected: true },
  { id: 'simple-whatsapp', telemetryName: 'simple_whatsapp', enabled: false, includeWhenBucketDetected: false },
] as const satisfies readonly OnboardingStepDefinition[];

export type OnboardingStepId = typeof ONBOARDING_STEPS[number]['id'];

export const TOTAL_ONBOARDING_STEPS = ONBOARDING_STEPS.length;

export const ONBOARDING_STEP_INDEX = Object.fromEntries(
  ONBOARDING_STEPS.map((step, index) => [step.id, index]),
) as Record<OnboardingStepId, number>;

export const ENABLED_ONBOARDING_STEP_INDICES = ONBOARDING_STEPS
  .map((step, index) => (step.enabled ? index : null))
  .filter((index): index is number => index !== null);

export const ONBOARDING_STEPS_WITHOUT_BUCKET_INDICES = ENABLED_ONBOARDING_STEP_INDICES;

/** Filter onboarding steps by host capabilities. */
export function hostOnboardingStepIndices(steps: readonly number[], host: HostCapabilities): number[] {
  return steps.filter((step) => {
    const id = getOnboardingStepId(step);
    if (id === 'overlay-permissions') return host.workspace === 'filesystem';
    if (id === 'browser-extension') return host.onboardingSteps.browserExtension;
    if (id === 'plugins' || id === 'simple-mcp') return host.onboardingSteps.mcpDiscovery;
    if (id === 'simple-whatsapp') return host.onboardingSteps.whatsapp;
    if (id === 'model-credits') return false; // Reserved index for upgrades.
    return true;
  });
}

export function getOnboardingStepTelemetryName(stepIndex: number): string {
  return ONBOARDING_STEPS[stepIndex]?.telemetryName ?? `step_${stepIndex}`;
}

export function getOnboardingStepId(stepIndex: number): OnboardingStepId | null {
  return ONBOARDING_STEPS[stepIndex]?.id ?? null;
}

export function resolveNextIncompleteOnboardingStepIndex(
  activeStepIndices: readonly number[],
  completedStepIds: readonly string[],
): number | null {
  if (activeStepIndices.length === 0 || completedStepIds.length === 0) {
    return null;
  }

  const completed = new Set(completedStepIds);
  if (completed.has('privacy')) completed.add('organization');
  for (const stepIndex of activeStepIndices) {
    const stepId = getOnboardingStepId(stepIndex);
    if (stepId && !completed.has(stepId)) {
      return stepIndex;
    }
  }

  return activeStepIndices[activeStepIndices.length - 1] ?? null;
}
