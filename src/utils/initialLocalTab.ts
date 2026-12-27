import type { AgentTabSessionState, LayoutState } from '../../shared/types/layout';
import type { AgentModelConfig } from '../../shared/types/model';
import { getDefaultModelConfig, profileToModelConfig, type Profile } from '../../shared/types/profile';
import { areAgentModelConfigsEqual } from './syncAgentProfileTabs';
import { getAgentActivity } from '../stores/agentActivityStore';
import { getAgentPendingInputs } from '../stores/agentPendingInputStore';

// In-memory only. Restoring a layout, opening a new tab or resetting a chat
// must not make an existing draft eligible for an onboarding selection.
const initialTabs = new WeakMap<AgentTabSessionState, AgentModelConfig>();

export function rememberInitialTab(state: LayoutState) {
  const [tab] = Object.values(state.tabs);
  if (tab?.agent) initialTabs.set(tab.agent.session, tab.agent.runtime.modelConfig);
}

export function applyInitialLocalChoice(
  state: LayoutState,
  profile: Profile,
  update: (id: string, config: AgentModelConfig) => void,
) {
  const [tab, other] = Object.values(state.tabs);
  if (!tab?.agent || other || tab.type !== 'agent' || state.activeTabRegion !== 'main'
    || state.tree.kind !== 'pane' || state.tree.activeTabId !== tab.id) return;
  const { runtime, session } = tab.agent;
  const activity = getAgentActivity(tab.id);
  if (initialTabs.get(session) !== runtime.modelConfig || !session.callerToken || runtime.systemPrompt
    || !areAgentModelConfigsEqual(runtime.modelConfig, getDefaultModelConfig())
    || runtime.didSwitchRuntimeDuringConversation || session.codexThreadId || session.conversationId
    || session.initialMessage || session.startupId || session.requestId || session.agentChannel
    || session.agentChannelThreadId || activity.messageCount || activity.isRunning
    || getAgentPendingInputs(tab.id).length) return;
  initialTabs.delete(session);
  update(tab.id, profileToModelConfig(profile));
}
