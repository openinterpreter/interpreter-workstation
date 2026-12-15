import { describe, expect, test } from 'bun:test';

import {
  getOverlayUnavailableDialog,
  resolveEffectiveOverlaySettings,
  resolveOverlaySettingsForCurrentAccount,
} from './access';

const settings = {
  accountUserId: 'user_123',
  enabled: true,
  permissionSetupPending: false,
  hotkey: 'Control+Space',
  preferredWorkspacePath: null,
  preferredNoWorkspace: false,
  preferredProfileId: null,
  advancedVoiceEnabled: true,
  advancedVoiceWorkspacePath: null,
  advancedVoiceModel: 'interpreter-fast',
  hiddenAgentModel: 'interpreter-fast',
  readToolPromptInjectionGuard: {
    enabled: false,
    modelProfileId: null,
  },
};

describe('overlay access helpers', () => {
  test('resolveEffectiveOverlaySettings preserves settings when access is allowed', () => {
    expect(
      resolveEffectiveOverlaySettings(settings, { allowed: true, reason: 'allowed' }, false),
    ).toEqual(settings);
  });

  test('getOverlayUnavailableDialog does not prompt to sign in or upgrade plans', () => {
    expect(getOverlayUnavailableDialog({ allowed: false, reason: 'signed-out' })).toEqual({
      message: 'Interpreter Overlay is available.',
      detail: '',
    });
    expect(getOverlayUnavailableDialog({ allowed: false, reason: 'unpaid' })).toEqual({
      message: 'Interpreter Overlay is available.',
      detail: '',
    });
  });

  test('resolveOverlaySettingsForCurrentAccount preserves enabled overlay regardless of signed-in user', () => {
    expect(resolveOverlaySettingsForCurrentAccount(settings, 'user_456')).toEqual(settings);
    expect(resolveOverlaySettingsForCurrentAccount(settings, null)).toEqual(settings);
    const localSettings = { ...settings, accountUserId: null };
    expect(resolveOverlaySettingsForCurrentAccount(localSettings, 'user_123')).toEqual(localSettings);
  });
});
