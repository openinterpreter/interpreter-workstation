import { describe, expect, test } from 'bun:test';

import { DEFAULT_INTERPRETER_OVERLAY_SETTINGS } from '../apps/interpreter-overlay/shared/settings';
import type { Profile } from '../shared/types/profile';
import { BUILTIN_PROVIDER_IDS, BUILTIN_PROVIDERS } from '../shared/types/provider';
import {
  applySettingsSnapshot,
  assertValidAppConfig,
  assertValidSettingsSnapshot,
  buildSettingsSnapshot,
} from './settingsSnapshot';

const local: Profile = {
  id: 'profile-local',
  name: 'Local',
  provider: 'local',
  providerId: BUILTIN_PROVIDER_IDS.LOCAL,
  modelId: 'synthetic-local',
  isBuiltin: false,
};
const external: Profile = {
  id: 'profile-external',
  name: 'External',
  provider: 'openai-oauth',
  providerId: BUILTIN_PROVIDER_IDS.OPENAI_OAUTH,
  modelId: 'synthetic-external',
  isBuiltin: false,
};

describe('settings snapshot helpers', () => {
  test('buildSettingsSnapshot produces a concrete settings object', () => {
    const snapshot = buildSettingsSnapshot({
      agents: {},
    });

    expect(snapshot).toEqual({
      backgroundOpacity: 0.8,
      zoomFactor: 1,
      theme: 'system',
      language: 'en',
      primaryColor: 'blue',
      maxSteps: 1000,
      maxSubagentDepth: 5,
      autoContinuationLimit: 10,
      showHelpPanelPreview: false,
      reviewMarkdownEdits: true,
      launchAtLogin: false,
      advancedMode: true,
      showSimpleFeedback: true,
      autoApproveLowRiskMediaCards: false,
      telemetryEnabled: false,
      allowAgentAddTools: true,
      allowLocalMcpServers: false,
      skillFolders: [],
      allowModelSkillEditing: true,
    });
  });

  test('applySettingsSnapshot preserves unrelated config sections', () => {
    const providers: Record<string, any> = {};
    for (const provider of BUILTIN_PROVIDERS) {
      providers[provider.id] = provider;
    }

    const baseConfig = {
      agents: {
        'agent-1': { authenticated: true },
      },
      profiles: [external, local],
      defaultProfileId: local.id,
      fastProfileId: external.id,
      providers,
      mcpServers: {
        demo: {
          id: 'demo',
          transport: 'stdio',
          command: 'node',
          args: ['server.js'],
        },
      },
    };

    const nextConfig = applySettingsSnapshot(baseConfig, {
      ...buildSettingsSnapshot(baseConfig),
      theme: 'dark',
      skillFolders: ['/tmp/skills-b'],
    });

    expect(nextConfig.theme).toBe('dark');
    expect(nextConfig.skillFolders).toEqual(['/tmp/skills-b']);
    expect(nextConfig.agents).toEqual(baseConfig.agents);
    expect(nextConfig.profiles).toEqual(baseConfig.profiles);
    expect(nextConfig.defaultProfileId).toBe(local.id);
    expect(nextConfig.fastProfileId).toBe(external.id);
    expect(nextConfig.providers).toEqual(baseConfig.providers);
    expect(nextConfig.mcpServers).toEqual(baseConfig.mcpServers);
  });

  test('Advanced is the default and Simple survives a settings snapshot round trip', () => {
    const initial = buildSettingsSnapshot({ agents: {} });
    expect(initial.advancedMode).toBe(true);
    const simple = applySettingsSnapshot({ agents: {} }, { ...initial, advancedMode: false });
    expect(buildSettingsSnapshot(simple).advancedMode).toBe(false);
    expect(buildSettingsSnapshot({ agents: {} }).advancedMode).toBe(true);
  });

  test('assertValidSettingsSnapshot rejects invalid snapshots', () => {
    expect(() =>
      assertValidSettingsSnapshot({
        ...buildSettingsSnapshot({ agents: {} }),
        theme: 'neon' as any,
      }),
    ).toThrow('Invalid settings snapshot');
  });

  test('validation preserves explicit local and external overlay choices across a settings edit', () => {
    const interpreterOverlay = {
      ...DEFAULT_INTERPRETER_OVERLAY_SETTINGS,
      preferredProfileId: local.id,
      advancedVoiceModel: external.id,
      hiddenAgentModel: local.id,
      readToolPromptInjectionGuard: { enabled: true, modelProfileId: external.id },
    };
    const base = { agents: {}, profiles: [external, local], interpreterOverlay };
    const edited = applySettingsSnapshot(base, { ...buildSettingsSnapshot(base), theme: 'dark' });
    const saved = assertValidAppConfig(edited);
    expect(saved.interpreterOverlay).toEqual(interpreterOverlay);
    expect(saved.profiles).toEqual([external, local]);
    expect(saved.theme).toBe('dark');
  });

  test('assertValidAppConfig clears retired voice and leaves missing hidden model unselected', () => {
    const config = assertValidAppConfig({
      agents: {},
      profiles: [external, local],
      interpreterOverlay: {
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
      } as any,
    });

    expect(config.interpreterOverlay?.advancedVoiceModel).toBe('');
    expect(config.interpreterOverlay?.hiddenAgentModel).toBe('');
    expect(config.interpreterOverlay?.preferredProfileId).toBeNull();
    expect(config.defaultProfileId).toBeUndefined();
    expect(config.interpreterOverlay?.readToolPromptInjectionGuard).toEqual({
      enabled: false,
      modelProfileId: null,
    });
    expect(assertValidAppConfig(config)).toEqual(config);
  });
});
