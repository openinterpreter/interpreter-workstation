import { describe, expect, test } from 'bun:test';

import {
  ENABLED_ONBOARDING_STEP_INDICES,
  getOnboardingStepId,
  getOnboardingStepTelemetryName,
  hostOnboardingStepIndices,
  ONBOARDING_STEP_INDEX,
  ONBOARDING_STEPS,
  resolveNextIncompleteOnboardingStepIndex,
  TOTAL_ONBOARDING_STEPS,
} from './onboardingSteps';
import { BROWSER_PROJECT_CAPABILITIES, DESKTOP_HOST_CAPABILITIES } from '../../../shared/types/hostCapabilities';

describe('onboarding step registry', () => {
  test('filters onboarding steps per host capability, preserving desktop options', () => {
    const ordinary = [
      'name',
      'organization',
      'privacy',
      'overlay-permissions',
      'browser-extension',
      'plugins',
      'model-setup',
      'model-credits',
      'simple-whatsapp',
    ].map((id) => ONBOARDING_STEP_INDEX[id as keyof typeof ONBOARDING_STEP_INDEX]);

    expect(hostOnboardingStepIndices(ordinary, DESKTOP_HOST_CAPABILITIES)).toEqual(ordinary.filter(i => i !== ONBOARDING_STEP_INDEX['model-credits']));
    expect(DESKTOP_HOST_CAPABILITIES.modelSetup.hostedAccount).toBe(false);
    expect(
      hostOnboardingStepIndices(ordinary, BROWSER_PROJECT_CAPABILITIES).map(getOnboardingStepId),
    ).toEqual(['name', 'organization', 'privacy', 'model-setup']);
  });

  test('keeps one ordered source of truth for step indices', () => {
    expect(TOTAL_ONBOARDING_STEPS).toBe(12);
    expect(ONBOARDING_STEP_INDEX.name).toBe(0);
    expect(ONBOARDING_STEP_INDEX.organization).toBe(1);
    expect(ONBOARDING_STEP_INDEX.privacy).toBe(2);
    expect(ONBOARDING_STEP_INDEX['overlay-permissions']).toBe(3);
    expect(ONBOARDING_STEP_INDEX['browser-extension']).toBe(4);
    expect(ONBOARDING_STEP_INDEX.plugins).toBe(5);
    expect(ONBOARDING_STEP_INDEX['simple-mcp']).toBe(6);
    expect(ONBOARDING_STEP_INDEX['model-setup']).toBe(7);
    expect(ONBOARDING_STEP_INDEX.feedback).toBe(10);
  });

  test('derives the active desktop flow cleanly without legacy feature slides or workspaces', () => {
    const activeStepIds = ENABLED_ONBOARDING_STEP_INDICES.map((index) => ONBOARDING_STEPS[index].id);

    expect(activeStepIds).toEqual([
      'name',
      'organization',
      'privacy',
      'overlay-permissions',
      'browser-extension',
      'plugins',
      'model-setup',
      'stay-connected',
      'feedback',
    ]);
  });

  test('uses registry telemetry names and maps indices to durable step ids', () => {
    expect(getOnboardingStepTelemetryName(ONBOARDING_STEP_INDEX['browser-extension'])).toBe('browser_extension');
    expect(getOnboardingStepTelemetryName(ONBOARDING_STEP_INDEX.plugins)).toBe('plugins');
    expect(getOnboardingStepTelemetryName(123)).toBe('step_123');
    expect(getOnboardingStepId(ONBOARDING_STEP_INDEX['model-setup'])).toBe('model-setup');
    expect(getOnboardingStepId(123)).toBeNull();
  });

  test('resolves the next incomplete active step from durable completed ids', () => {
    expect(resolveNextIncompleteOnboardingStepIndex(
      ENABLED_ONBOARDING_STEP_INDICES,
      ['name', 'privacy'],
    )).toBe(ONBOARDING_STEP_INDEX['overlay-permissions']);

    expect(resolveNextIncompleteOnboardingStepIndex(
      ENABLED_ONBOARDING_STEP_INDICES,
      ENABLED_ONBOARDING_STEP_INDICES
        .map((index) => ONBOARDING_STEPS[index].id)
        .filter((id) => id !== 'plugins'),
    )).toBe(ONBOARDING_STEP_INDEX.plugins);
  });
});
