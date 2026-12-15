import { describe, test } from 'bun:test';
import assert from 'node:assert/strict';

import { scopeInterpreterOverlaySettingsToCurrentAccount } from './settings';
import type { InterpreterOverlaySettings } from '../../apps/interpreter-overlay/shared/settings';

const baseSettings: InterpreterOverlaySettings = {
  accountUserId: null,
  enabled: false,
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

describe('interpreter overlay device-local settings', () => {
  test('keeps enabled overlay settings unlocked regardless of account id', () => {
    const enabledSettings = {
      ...baseSettings,
      enabled: true,
    };
    const result = scopeInterpreterOverlaySettingsToCurrentAccount(enabledSettings, 'user_123');

    assert.equal(result.enabled, true);
    assert.equal(result.accountUserId, null);
  });

  test('leaves disabled overlay settings unchanged', () => {
    const settings = scopeInterpreterOverlaySettingsToCurrentAccount(
      {
        ...baseSettings,
        accountUserId: 'user_123',
      },
      'user_456',
    );

    assert.equal(settings.enabled, false);
    assert.equal(settings.accountUserId, 'user_123');
  });
});
