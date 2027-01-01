import { rememberInitialTab } from './initialLocalTab';
import type { AgentModelConfig } from '../../shared/types/model';
import { isNativeLocal, matchesNativeLocal } from '../../shared/nativeLocal';
/**
 * Layout Persistence Utilities
 *
 * Handles saving and loading tree-based layout state from localStorage
 * keyed by the current window session.
 */

import type { LayoutState } from '../../shared/types/layout';
import { createDefaultLayoutState, isValidLayoutState, ensureMinimumLayout } from './layoutHelpers';
import { getMarketingDemoLayoutState, isMarketingDemoMode } from '../demo/marketingDemo';

const STORAGE_KEY_PREFIX = 'workstation.layout.v6';
const BOOTSTRAP_CONSUMED_KEY_PREFIX = 'workstation.layout.bootstrap.v1';
const DEBOUNCE_DELAY = 500;

let saveTimeout: NodeJS.Timeout | null = null;
let pendingState: LayoutState | null = null;
let pendingStorageKey: string | null = null;

function getStorageKey(windowSessionKey: string): string {
  return `${STORAGE_KEY_PREFIX}.${windowSessionKey}`;
}

// Desktop windows get new session keys on restart. Recover only the saved
// routing fields for this exact thread, never a caller token, draft or startup.
export function localHistoryModel(
  threadId: string, workspacePath: string | undefined, model: string | null,
): AgentModelConfig {
  const blocked: AgentModelConfig = { provider: 'local', codexProfileId: 'local', modelId: '' };
  if (!threadId || !workspacePath || !model) return blocked;
  let found: AgentModelConfig | undefined;
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(getStorageKey('ws_'))) continue;
      const raw = localStorage.getItem(key);
      if (!raw?.includes(threadId)) continue;
      const layout: unknown = JSON.parse(raw);
      if (!isValidLayoutState(layout)) return blocked;
      for (const tab of Object.values(layout.tabs)) {
        if (tab.type !== 'agent' || tab.agent?.session.codexThreadId !== threadId) continue;
        const { modelConfig: config, workspacePath: savedWorkspace } = tab.agent.runtime;
        const { conversationId } = tab.agent.session;
        if ((conversationId && conversationId !== threadId) || savedWorkspace !== workspacePath || config.modelId !== model
          || !matchesNativeLocal(config, config.profileId) || !config.destinationRevision
          || (found && (found.destinationRevision !== config.destinationRevision || found.harness !== config.harness))) {
          return blocked;
        }
        const { profileId, destinationRevision, provider, codexProfileId, modelId, wireApi, useResponsesApi, harness } = config;
        found = { profileId, destinationRevision, provider, codexProfileId, modelId, wireApi, useResponsesApi, harness };
      }
    }
  } catch {
    return blocked;
  }
  return found ?? blocked;
}

function getBootstrapConsumedKey(windowSessionKey: string): string {
  return `${BOOTSTRAP_CONSUMED_KEY_PREFIX}.${windowSessionKey}`;
}

function sanitizeLayoutStateForPersistence(state: LayoutState): LayoutState {
  let privateTabs = false;
  const ephemeralIds = new Set<string>();
  const tabs: LayoutState['tabs'] = {};

  for (const [id, tab] of Object.entries(state.tabs)) {
    if (tab.type === 'computer-use' || tab.type === 'terminal') {
      ephemeralIds.add(id);
      continue;
    }
    if (tab.agent?.runtime?.modelConfig && isNativeLocal(tab.agent.runtime.modelConfig)) {
      // OIX owns the private transcript. Layout storage only needs a thread
      // reference, never a derived label, startup payload or draft to replay.
      const { callerToken, codexThreadId, conversationId } = tab.agent.session;
      const { modelConfig, workspacePath } = tab.agent.runtime;
      tabs[id] = { id, type: tab.type, label: 'Local', agent: {
        runtime: { modelConfig, workspacePath }, session: { callerToken, codexThreadId, conversationId },
      } };
      privateTabs = true;
    } else {
      tabs[id] = tab;
    }
  }

  if (ephemeralIds.size === 0) {
    return privateTabs ? { ...state, tabs } : state;
  }

  const nextSidebarPane = state.sidebarPane
    ? (() => {
        const nextTabIds = state.sidebarPane.tabIds.filter((id) => !ephemeralIds.has(id) && Boolean(tabs[id]));
        if (nextTabIds.length === 0) {
          return null;
        }
        return {
          ...state.sidebarPane,
          tabIds: nextTabIds,
          activeTabId: nextSidebarPaneActiveId(state.sidebarPane.activeTabId, nextTabIds),
        };
      })()
    : null;

  return {
    ...state,
    tabs,
    sidebarPane: nextSidebarPane,
  };
}

function nextSidebarPaneActiveId(current: string | null | undefined, tabIds: string[]): string | null {
  if (current && tabIds.includes(current)) {
    return current;
  }
  return tabIds[0] ?? null;
}

function writeLayoutState(storageKey: string, state: LayoutState): void {
  localStorage.setItem(storageKey, JSON.stringify(sanitizeLayoutStateForPersistence(state)));
}

function resolveInitialLayoutState(
  windowSessionKey: string,
  bootstrapLayout: LayoutState | null,
): LayoutState {
  if (bootstrapLayout) {
    const bootstrapConsumedKey = getBootstrapConsumedKey(windowSessionKey);
    if (sessionStorage.getItem(bootstrapConsumedKey) !== '1') {
      sessionStorage.setItem(bootstrapConsumedKey, '1');
      if (!isValidLayoutState(bootstrapLayout)) {
        console.warn('Invalid bootstrap layout state, using default');
        return createDefaultLayoutState();
      }
      return ensureMinimumLayout(bootstrapLayout);
    }
  }

  return createDefaultLayoutState();
}

export function saveLayoutState(windowSessionKey: string, state: LayoutState): void {
  if (isMarketingDemoMode()) {
    return;
  }

  pendingState = state;
  pendingStorageKey = getStorageKey(windowSessionKey);
  if (saveTimeout) clearTimeout(saveTimeout);
  saveTimeout = setTimeout(() => {
    try {
      if (!pendingState || !pendingStorageKey) return;
      writeLayoutState(pendingStorageKey, pendingState);
      pendingState = null;
      pendingStorageKey = null;
    } catch (error) {
      console.error('Failed to save layout state:', error);
    } finally {
      saveTimeout = null;
    }
  }, DEBOUNCE_DELAY);
}

export function flushLayoutState(windowSessionKey: string, state?: LayoutState): void {
  if (isMarketingDemoMode()) {
    return;
  }

  if (state) {
    pendingState = state;
    pendingStorageKey = getStorageKey(windowSessionKey);
  }

  if (saveTimeout) {
    clearTimeout(saveTimeout);
    saveTimeout = null;
  }

  if (!pendingState || !pendingStorageKey) {
    return;
  }

  try {
    writeLayoutState(pendingStorageKey, pendingState);
    pendingState = null;
    pendingStorageKey = null;
  } catch (error) {
    console.error('Failed to flush layout state:', error);
  }
}

export function loadLayoutState(
  windowSessionKey: string,
  bootstrapLayout: LayoutState | null = null,
): LayoutState {
  if (isMarketingDemoMode()) {
    return getMarketingDemoLayoutState();
  }

  try {
    const storageKey = getStorageKey(windowSessionKey);
    const stored = localStorage.getItem(storageKey);
    if (!stored) {
      const initial = resolveInitialLayoutState(windowSessionKey, bootstrapLayout);
      if (!bootstrapLayout) rememberInitialTab(initial);
      return initial;
    }

    const parsed = JSON.parse(stored);
    if (!isValidLayoutState(parsed)) {
      console.warn('Invalid layout state in localStorage, using default');
      return createDefaultLayoutState();
    }

    return ensureMinimumLayout(sanitizeLayoutStateForPersistence(parsed as LayoutState));
  } catch (error) {
    console.error('Failed to load layout state, using default:', error);
    return createDefaultLayoutState();
  }
}

export function clearLayoutState(windowSessionKey: string): void {
  if (isMarketingDemoMode()) {
    return;
  }

  try {
    if (saveTimeout) {
      clearTimeout(saveTimeout);
      saveTimeout = null;
    }
    pendingState = null;
    pendingStorageKey = null;
    localStorage.removeItem(getStorageKey(windowSessionKey));
    sessionStorage.removeItem(getBootstrapConsumedKey(windowSessionKey));
  } catch (error) {
    console.error('Failed to clear layout state:', error);
  }
}
