import { describe, expect, test } from 'bun:test';
import { isAgentTab, type Tab } from '../../shared/types/layout';
import type { AgentModelConfig } from '../../shared/types/model';
import type { Profile } from '../../shared/types/profile';
import { getDefaultModelConfig, profileToModelConfig } from '../../shared/types/profile';
import { addAgentPendingInput, clearAgentPendingInputs, getAgentPendingInputs,
  getNextDispatchableAgentPendingInput } from '../stores/agentPendingInputStore';
import { syncAgentProfileTabs } from './syncAgentProfileTabs';

function makeProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: 'profile-1',
    name: 'Profile 1',
    modelId: 'local-example',
    isBuiltin: false,
    provider: 'local',
    ...overrides,
  };
}

function makeAgentTab(
  profile: Profile,
  overrides: {
    id?: string;
    label?: string;
    modelConfig?: AgentModelConfig;
  } = {},
): Tab {
  return {
    id: overrides.id ?? 'agent-1',
    type: 'agent',
    label: overrides.label ?? 'Agent',
    agent: {
      runtime: {
        modelConfig: overrides.modelConfig ?? profileToModelConfig(profile),
      },
      session: {},
    },
  };
}

function getAgentModelConfig(tab: Tab | undefined): AgentModelConfig | undefined {
  if (!tab || !isAgentTab(tab)) return undefined;
  return tab.agent.runtime.modelConfig;
}

describe('syncAgentProfileTabs', () => {
  test.each(['seed', 'history'])('protects a bound tab during refresh: %s', kind => {
    const original = makeProfile({ provider: 'api', providerId: 'alias' });
    const tab = makeAgentTab(original);
    if (!isAgentTab(tab)) throw new Error('missing agent');
    if (kind === 'seed') tab.agent.session.initialMessage = 'old text';
    if (kind === 'history') tab.agent.session.codexThreadId = 'saved-id';
    const next = makeProfile({ id: 'new', provider: 'api',
      providerId: 'replacement', baseURL: 'https://example.invalid', modelId: 'remote' });
    const args = {
      tabs: { [tab.id]: tab }, profiles: [next], defaultProfileId: next.id,
      pendingTabIds: new Set<string>(), isAgentRunning: () => false,
    };
    const result = syncAgentProfileTabs(args);
    expect(result.tabs[tab.id]).toBe(tab);
    expect(getAgentModelConfig(result.tabs[tab.id])?.providerId).toBe('alias');
  });

  test('a provider-only edit holds a queue even when every profile field stays the same', () => {
    const profile = makeProfile({ provider: 'api', providerId: 'alias', destinationRevision: 'a' });
    const tab = makeAgentTab(profile);
    addAgentPendingInput({ id: 'draft', agentId: tab.id, draftText: 'old', messageText: 'old', previewText: 'old',
      stage: 'endOfTurn', afterNextToolState: null, submittedText: null, contextSnapshot: null, createdAt: 1 });
    try {
      const sync = (revision: string) => syncAgentProfileTabs({
        tabs: { [tab.id]: tab }, profiles: [{ ...profile, destinationRevision: revision }], defaultProfileId: profile.id,
        pendingTabIds: new Set(), isAgentRunning: () => false,
      });
      sync('a');
      expect(getNextDispatchableAgentPendingInput(tab.id)?.id).toBe('draft');
      expect(sync('b').tabs[tab.id]).toBe(tab);
      expect(getNextDispatchableAgentPendingInput(tab.id)).toBeNull();
      expect(getAgentPendingInputs(tab.id)[0].draftText).toBe('old');
    } finally {
      clearAgentPendingInputs(tab.id);
    }
  });

  test.each(['new', 'profile-1'])('a missing or edited alias cannot release a draft to %s', id => {
    const old = makeAgentTab(makeProfile({ provider: 'api', providerId: 'alias' }));
    const fresh = makeProfile({ id, provider: 'api', providerId: 'remote', modelId: 'new-model',
      baseURL: 'https://example.invalid' });
    addAgentPendingInput({
      id: 'draft', agentId: old.id, draftText: 'old', messageText: 'old', previewText: 'old',
      stage: 'endOfTurn', afterNextToolState: null, submittedText: null, contextSnapshot: null, createdAt: 1,
    });
    try {
      const result = syncAgentProfileTabs({
        tabs: { [old.id]: old }, profiles: [fresh], defaultProfileId: fresh.id,
        pendingTabIds: new Set(), isAgentRunning: () => false,
      });
      expect(getNextDispatchableAgentPendingInput(old.id)).toBeNull();
      expect(getAgentPendingInputs(old.id)[0].draftText).toBe('old');
      expect(getAgentModelConfig(result.tabs[old.id])?.providerId).toBe('alias');
    } finally {
      clearAgentPendingInputs(old.id);
    }
  });

  test('never rebinds a retired chat to a paid default, even after a new selection', () => {
    const old = makeAgentTab(makeProfile({ provider: 'hosted', modelId: 'interpreter-smart' }));
    const paid = makeProfile({ id: 'paid', provider: 'openai-oauth', modelId: 'example' });
    const result = syncAgentProfileTabs({
      tabs: { [old.id]: old }, profiles: [paid], defaultProfileId: paid.id,
      pendingTabIds: new Set([old.id]), isAgentRunning: () => false,
    });
    expect(result.tabs[old.id]).toBe(old);
    expect(result.pendingTabIds.size).toBe(0);
  });

  test('refreshes an idle agent tab to the latest profile snapshot', () => {
    const originalProfile = makeProfile();
    const updatedProfile = makeProfile({
      modelId: 'gpt-5.4',
      provider: 'openai-oauth',
      useResponsesApi: true,
    });
    const tab = makeAgentTab(originalProfile);

    const result = syncAgentProfileTabs({
      tabs: { [tab.id]: tab },
      profiles: [updatedProfile],
      defaultProfileId: updatedProfile.id,
      pendingTabIds: new Set(),
      isAgentRunning: () => false,
    });

    expect(result.changed).toBe(true);
    expect(result.pendingTabIds.size).toBe(0);
    expect(getAgentModelConfig(result.tabs[tab.id])).toEqual(profileToModelConfig(updatedProfile));
  });

  test('queues a running agent tab instead of mutating it immediately', () => {
    const originalProfile = makeProfile();
    const updatedProfile = makeProfile({
      modelId: 'gpt-5.4',
      provider: 'openai-oauth',
    });
    const tab = makeAgentTab(originalProfile);

    const result = syncAgentProfileTabs({
      tabs: { [tab.id]: tab },
      profiles: [updatedProfile],
      defaultProfileId: updatedProfile.id,
      pendingTabIds: new Set(),
      isAgentRunning: () => true,
    });

    expect(result.changed).toBe(false);
    expect(result.pendingTabIds.has(tab.id)).toBe(true);
    expect(getAgentModelConfig(result.tabs[tab.id])).toEqual(profileToModelConfig(originalProfile));
  });

  test('applies a queued refresh once the agent stops running', () => {
    const originalProfile = makeProfile();
    const updatedProfile = makeProfile({
      modelId: 'gpt-5.4',
      provider: 'openai-oauth',
      providerId: 'provider-1',
    });
    const tab = makeAgentTab(originalProfile);

    const queued = syncAgentProfileTabs({
      tabs: { [tab.id]: tab },
      profiles: [updatedProfile],
      defaultProfileId: updatedProfile.id,
      pendingTabIds: new Set(),
      isAgentRunning: () => true,
    });

    const applied = syncAgentProfileTabs({
      tabs: queued.tabs,
      profiles: [updatedProfile],
      defaultProfileId: updatedProfile.id,
      pendingTabIds: queued.pendingTabIds,
      isAgentRunning: () => false,
    });

    expect(applied.changed).toBe(true);
    expect(applied.pendingTabIds.size).toBe(0);
    expect(getAgentModelConfig(applied.tabs[tab.id])).toEqual(profileToModelConfig(updatedProfile));
  });

  test('rebinds stale agent profile ids to the latest default profile when the old profile is gone', () => {
    const defaultProfile = makeProfile({
      id: 'profile-openai',
      modelId: 'gpt-5.4',
      provider: 'api',
      apiFormat: 'openai',
      baseURL: 'https://api.openai.com/v1',
      apiKey: 'test-key',
      useResponsesApi: true,
    });
    const staleTab = makeAgentTab(defaultProfile, {
      modelConfig: {
        ...profileToModelConfig(defaultProfile),
        profileId: 'default',
      },
    });

    const result = syncAgentProfileTabs({
      tabs: { [staleTab.id]: staleTab },
      profiles: [defaultProfile],
      defaultProfileId: defaultProfile.id,
      pendingTabIds: new Set(),
      isAgentRunning: () => false,
    });

    expect(result.changed).toBe(true);
    expect(result.pendingTabIds.size).toBe(0);
    expect(getAgentModelConfig(result.tabs[staleTab.id])).toEqual(
      profileToModelConfig(defaultProfile),
    );
  });

  test('rebinds fallback agent tabs with no profile id to the latest default profile', () => {
    const defaultProfile = makeProfile({
      id: 'profile-openai',
      modelId: 'gpt-5.4',
      provider: 'api',
      apiFormat: 'openai',
      baseURL: 'https://api.openai.com/v1',
      apiKey: 'test-key',
      useResponsesApi: true,
    });
    const fallbackTab: Tab = {
      id: 'agent-fallback',
      type: 'agent',
      label: 'Agent',
      agent: {
        runtime: {
          modelConfig: getDefaultModelConfig(),
        },
        session: {},
      },
    };

    const result = syncAgentProfileTabs({
      tabs: { [fallbackTab.id]: fallbackTab },
      profiles: [defaultProfile],
      defaultProfileId: defaultProfile.id,
      defaultReasoningEffort: 'high',
      pendingTabIds: new Set(),
      isAgentRunning: () => false,
    });

    expect(result.changed).toBe(true);
    expect(result.pendingTabIds.size).toBe(0);
    expect(getAgentModelConfig(result.tabs[fallbackTab.id])).toEqual(
      profileToModelConfig(defaultProfile, { reasoningEffort: 'high' }),
    );
  });

  test('preserves a chat-level reasoning override when the profile snapshot refreshes', () => {
    const originalProfile = makeProfile({
      reasoningEffort: 'medium',
    });
    const updatedProfile = makeProfile({
      name: 'Updated Profile 1',
      reasoningEffort: 'low',
    });
    const tab = makeAgentTab(originalProfile, {
      modelConfig: {
        ...profileToModelConfig(originalProfile),
        reasoningEffort: 'high',
      },
    });

    const result = syncAgentProfileTabs({
      tabs: { [tab.id]: tab },
      profiles: [updatedProfile],
      defaultProfileId: updatedProfile.id,
      pendingTabIds: new Set(),
      isAgentRunning: () => false,
    });

    expect(getAgentModelConfig(result.tabs[tab.id])).toEqual(
      profileToModelConfig(updatedProfile, { reasoningEffort: 'high' }),
    );
  });
});
