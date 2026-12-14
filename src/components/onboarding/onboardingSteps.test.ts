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
  test('filters onboarding steps per host capability and platform, preserving desktop order', () => {
    const ordinary = [
      'name',
      'organization',
      'privacy',
      'browser-extension',
      'windows-sandbox',
      'plugins',
      'model-setup',
      'model-credits',
      'computer-use',
      'overlay-permissions',
      'simple-whatsapp',
    ].map((id) => ONBOARDING_STEP_INDEX[id as keyof typeof ONBOARDING_STEP_INDEX]);

    expect(
      hostOnboardingStepIndices(ordinary, DESKTOP_HOST_CAPABILITIES, { platform: 'win32', windowsSandboxNeeded: true }).map(getOnboardingStepId),
    ).toEqual([
      'name',
      'organization',
      'privacy',
      'browser-extension',
      'windows-sandbox',
      'plugins',
      'model-setup',
      'computer-use',
      'overlay-permissions',
      'simple-whatsapp',
    ]);

    expect(
      hostOnboardingStepIndices(ordinary, DESKTOP_HOST_CAPABILITIES, { platform: 'darwin' }).map(getOnboardingStepId),
    ).toEqual([
      'name',
      'organization',
      'privacy',
      'browser-extension',
      'plugins',
      'model-setup',
      'computer-use',
      'overlay-permissions',
      'simple-whatsapp',
    ]);

    expect(
      hostOnboardingStepIndices(ordinary, BROWSER_PROJECT_CAPABILITIES).map(getOnboardingStepId),
    ).toEqual(['name', 'organization', 'privacy', 'model-setup']);
  });

  test('keeps one ordered source of truth with computer use before overlay', () => {
    expect(TOTAL_ONBOARDING_STEPS).toBe(14);
    expect(ONBOARDING_STEP_INDEX.name).toBe(0);
    expect(ONBOARDING_STEP_INDEX.organization).toBe(1);
    expect(ONBOARDING_STEP_INDEX.privacy).toBe(2);
    expect(ONBOARDING_STEP_INDEX['browser-extension']).toBe(3);
    expect(ONBOARDING_STEP_INDEX['windows-sandbox']).toBe(4);
    expect(ONBOARDING_STEP_INDEX.plugins).toBe(5);
    expect(ONBOARDING_STEP_INDEX['simple-mcp']).toBe(6);
    expect(ONBOARDING_STEP_INDEX['model-setup']).toBe(7);
    expect(ONBOARDING_STEP_INDEX['computer-use']).toBe(9);
    expect(ONBOARDING_STEP_INDEX['overlay-permissions']).toBe(10);
    expect(ONBOARDING_STEP_INDEX.feedback).toBe(12);
  });

  test('derives the active desktop flow cleanly with computer use before overlay', () => {
    const activeStepIds = ENABLED_ONBOARDING_STEP_INDICES.map((index) => ONBOARDING_STEPS[index].id);

    expect(activeStepIds).toEqual([
      'name',
      'organization',
      'privacy',
      'browser-extension',
      'windows-sandbox',
      'plugins',
      'model-setup',
      'model-credits',
      'computer-use',
      'overlay-permissions',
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
    )).toBe(ONBOARDING_STEP_INDEX['browser-extension']);

    expect(resolveNextIncompleteOnboardingStepIndex(
      ENABLED_ONBOARDING_STEP_INDICES,
      ENABLED_ONBOARDING_STEP_INDICES
        .map((index) => ONBOARDING_STEPS[index].id)
        .filter((id) => id !== 'plugins'),
    )).toBe(ONBOARDING_STEP_INDEX.plugins);
  });
});
