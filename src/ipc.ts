/**
 * Unified IPC Abstraction Layer
 *
 * Single module that handles both Electron IPC and browser HTTP+SSE modes.
 * Components import from here instead of using window.electron directly.
 *
 * Architecture:
 * - Electron mode: Passes through to window.electron (IPC)
 * - Browser mode: HTTP for requests, SSE for events
 */

import type { WindowsSetupStatus } from '../shared/windowsSandboxSetup';
import type { HarnessSource } from '../shared/interpreterHarness';
import { organizationOrigin } from '../shared/organizationOrigin';
import type {
  OAuthStatus,
  OllamaStatus,
  LmStudioStatus,
  EnvApiKeysResult,
  ClaudeCodeStatus,
  CodexStatus,
  ClaudeCodeLoginResult,
  SupportedOpenAIOAuthModel,
  OpenRouterModelCatalogResult,
  ApiPreset,
} from '../shared/types/provider';
import type { ProfileSetupStatus } from '../shared/types/profile';
import type { Profile } from '../shared/types/profile';
import { createDefaultOnboardingState, type OnboardingState } from '../shared/types/onboardingState';
import type { HostCapabilities } from '../shared/types/hostCapabilities';
import { DESKTOP_HOST_CAPABILITIES } from '../shared/types/hostCapabilities';
import { CLIENT_METHOD } from './lib/codex/protocol';
import type { RequestMap } from './lib/codex/protocol';
import type { ApiProviderModelOption } from './utils/apiProviderModelOptions';
import type { v2 } from '../server/handlers/codex-generated-types/index';
import type { InterpreterOverlaySettings } from '../apps/interpreter-overlay/shared/settings';
import type { InterpreterOverlayAccessState } from '../server/lib/subscriptionStatus';
import type {
  InterpreterOverlayStartWindowVoiceRequest,
  InterpreterOverlayStartWindowVoiceResponse,
  InterpreterOverlayOnboardingVoiceInterviewCompletedEvent,
} from '../electron/ipc/registry';
import type { LayoutState } from '../shared/types/layout';
import type {
  BrowserControlStatus,
  BrowserControlChangedEvent,
  BrowserControlPolicyGetResponse,
  BrowserControlPolicySetResponse,
  BrowserControlArrangeSplitRequest,
  BrowserControlArrangeSplitResponse,
  BrowserControlActivateTabRequest,
  BrowserControlActivateTabResponse,
} from '../shared/types/browserControl';
import type { BrowserAccessPolicy } from '../shared/browserAccessPolicy';
import type { CuaAccessPolicy } from '../shared/cuaAccessPolicy';
import type { FileThumbnailData } from '../shared/types/fileThumbnail';
import type { ProjectRunnerState } from '../shared/types/projectRunner';
import type {
  CodexPluginDetail,
  CodexPluginListResult,
  MarketplaceAddRequest,
  MarketplaceAddResult,
  MarketplaceRemoveRequest,
  MarketplaceUpgradeRequest,
  PluginInstallRequest,
  PluginInstallResult,
  PluginReadRequest,
  PluginSetEnabledRequest,
  PluginsListRequest,
  PluginUninstallRequest,
} from '../shared/types/plugin';
import type { McpDiscoveryResult, DiscoveredMcp } from '../shared/types/mcpDiscovery';
import {
  marketingDemoApprovalsIpc,
  marketingDemoAgentTabsIpc,
  marketingDemoBackgroundOpacityIpc,
  marketingDemoDesktopNotificationIpc,
  marketingDemoInterviewInviteIpc,
  getMarketingDemoFileUrl,
  isMarketingDemoMode,
  marketingDemoFilesIpc,
  marketingDemoGlobalToolsIpc,
  marketingDemoLocaleIpc,
  marketingDemoMcpDiscoveryIpc,
  marketingDemoPdfIpc,
  marketingDemoPluginsIpc,
  marketingDemoPrimaryColorIpc,
  marketingDemoProgrammaticTasksIpc,
  marketingDemoProfilesIpc,
  marketingDemoProvidersIpc,
  marketingDemoServersIpc,
  marketingDemoSkillsIpc,
  marketingDemoSttIpc,
  marketingDemoTelemetryIpc,
  marketingDemoThemeIpc,
  marketingDemoTopNoticesIpc,
  marketingDemoTtsIpc,
  marketingDemoToolServersIpc,
  marketingDemoUiSettingsIpc,
  marketingDemoZoomFactorIpc,
  marketingDemoUserNameIpc,
  marketingDemoWindowIpc,
  marketingDemoWorkspaceIpc,
} from './demo/marketingDemo';
import {
  getRemoteWorkstationFileUrl,
  isRemoteWorkstationMode,
  remoteWorkstationFilesIpc,
  remoteWorkstationWorkspaceIpc,
} from './remote/remoteWorkstation';
import {
  getBrowserWorkstationStorageKey,
  getWorkstationApiBaseUrl,
  isRemoteWorkstationHost,
  isWorkstationReadOnly,
  resolveWorkstationApiUrl,
  workstationFetch,
} from './remote/workstationConnection';
// A call rejects with IpcUnavailableError when the current host does not
// provide the operation at all. Features check isIpcUnavailableError() and
// treat that as an absent capability; any other rejection is a real failure.
import {
  IpcUnavailableError,
  isIpcUnavailableResponse,
} from '../shared/ipcAvailability';

// ============================================================================
// Mode Detection
// ============================================================================

const viteEnv = (import.meta as ImportMeta & {
  env?: {
    DEV?: boolean;
  };
}).env;

// Cache the browser dev mode check at module initialization time
// This must happen BEFORE browserDevShim.ts sets window.electron
const _isBrowserDevMode = typeof window !== 'undefined'
  && !window.electron
  && (viteEnv?.DEV || isMarketingDemoMode());

export const isBrowserDevMode = (): boolean => _isBrowserDevMode;

export const isUnpackagedElectron = (): boolean => {
  if (typeof window === 'undefined' || !window.electron?.isPackaged) {
    return false;
  }

  return !window.electron.isPackaged();
};

function isElectronRuntime(): boolean {
  return typeof window !== 'undefined' && !!window.electron;
}

// A paired Workstation window is an Electron window only as a shell. Its data,
// events, and workspace operations belong to the selected remote computer, so
// it must use the HTTP/SSE client rather than silently falling back to this
// Mac's preload IPC namespaces.
const isElectron = isElectronRuntime() && !isRemoteWorkstationHost();
const ELECTRON_APP_SERVER_HOST = '127.0.0.1';
const NOOP_UNSUBSCRIBE = () => {};

// ============================================================================
// Context Menu Types (re-exported from registry for convenience)
// ============================================================================

export interface ContextMenuItem {
  label: string;
  action: string;           // Returned when item is clicked
  accelerator?: string;     // e.g., 'CmdOrCtrl+B'
  disabled?: boolean;
  separator?: boolean;      // If true, renders as separator (ignores other props)
  submenu?: ContextMenuItem[]; // Optional nested submenu items
}

// ============================================================================
// Select Types (re-exported from registry for convenience)
// ============================================================================

export interface SelectItem {
  label: string;
  value: string;
  disabled?: boolean;
}

export interface DesktopSourceDescriptor {
  id: string;
  name: string;
  kind: 'screen';
  displayId: string;
  thumbnailDataUrl: string | null;
}

export interface DesktopSourceListResponse {
  sources: DesktopSourceDescriptor[];
}

// ============================================================================
// Browser Mode: SSE Event Subscriptions
// ============================================================================

type EventCallback = (data: unknown) => void;
const sseListeners = new Map<string, Set<EventCallback>>();
let sseConnection: EventSource | null = null;
let sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let browserProjectNativeEventsDisabled = false;
let browserProjectLocalProfile: Profile | null = null;
const browserProjectDefaultProfileListeners = new Set<() => void>();
let browserProjectId: string | null = null;
let browserProjectActivation = 0;
let browserProjectCapabilities: HostCapabilities | null = null;
let browserProjectDownload: ((providerId: string, modelId: string,
  onProgress: (progress: { total?: number; completed?: number; status?: string;
    done?: boolean; error?: string }) => void, signal?: AbortSignal) => Promise<void>) | undefined;
let browserProjectRequest: (<M extends keyof RequestMap>(method: M,
  params: RequestMap[M]['params']) => Promise<RequestMap[M]['result']>) | null = null;

export function getHostCapabilities(): HostCapabilities {
  return browserProjectCapabilities ?? DESKTOP_HOST_CAPABILITIES;
}

export function getBrowserProjectModelDownload() {
  return browserProjectNativeEventsDisabled ? browserProjectDownload : undefined;
}

export function registerBrowserProjectHostCapabilities(capabilities: HostCapabilities,
  download?: typeof browserProjectDownload,
  request?: typeof browserProjectRequest): void {
  if (isElectron) throw new Error('Browser project host cannot replace desktop capabilities');
  browserProjectCapabilities = capabilities;
  browserProjectDownload = download;
  browserProjectRequest = request ?? null;
}

function browserProjectStoreKey(namespace: string): string {
  if (!browserProjectNativeEventsDisabled || !browserProjectId)
    throw new IpcUnavailableError(`browserProject.${namespace}`);
  const scope = ['onboardingState', 'userName', 'telemetryEnabled'].includes(namespace)
    ? 'origin' : `browser-${browserProjectId}`;
  return `workstation:browser-project:${scope}:${namespace}`;
}

function browserProjectStored<T>(namespace: string, fallback: T): T {
  try {
    const value = localStorage.getItem(browserProjectStoreKey(namespace));
    if (value === null) return fallback;
    if (value.length > 256 * 1024) throw new Error('Browser store exceeds size limit');
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(fallback)) {
      if (!Array.isArray(parsed) || parsed.length > 32 || parsed.some(item =>
        !item || typeof item !== 'object' || typeof item.id !== 'string' ||
        typeof item.modelId !== 'string' || typeof item.name !== 'string' ||
        item.provider !== 'local')) throw new Error('Invalid browser profile store');
      parsed.forEach(item => validateBrowserProjectProfile(item as Profile));
    } else if (fallback === null) {
      if (parsed !== null && typeof parsed !== 'string') throw new Error('Invalid browser text store');
    } else if (typeof fallback === 'boolean') {
      if (typeof parsed !== 'boolean') throw new Error('Invalid browser setting store');
    } else if (namespace === 'onboardingState') {
      const state = parsed as Partial<OnboardingState> | null;
      if (!state || typeof state !== 'object' || state.version !== 1 ||
          typeof state.completed !== 'boolean' || !Array.isArray(state.completedStepIds) ||
          state.completedStepIds.length > 32 ||
          state.completedStepIds.some((id: unknown) => typeof id !== 'string' || id.length > 160) ||
          typeof state.interviewDraft !== 'string' ||
          !state.extensionDecisions || typeof state.extensionDecisions !== 'object' ||
          Array.isArray(state.extensionDecisions) ||
          state.interviewResult !== null && (
            !state.interviewResult || typeof state.interviewResult !== 'object' ||
            typeof state.interviewResult.summary !== 'string' ||
            !Array.isArray(state.interviewResult.modelPreferences) ||
            !Array.isArray(state.interviewResult.workingPreferences) ||
            typeof state.interviewResult.customInstructionsDraft !== 'string' ||
            typeof state.interviewResult.updatedAt !== 'string') ||
          !state.importedToolSummary || typeof state.importedToolSummary !== 'object' ||
          !Array.isArray(state.importedToolSummary.sources) ||
          typeof state.importedToolSummary.summary !== 'string' ||
          state.importedToolSummary.generatedAt !== null &&
          typeof state.importedToolSummary.generatedAt !== 'string')
        throw new Error('Invalid browser onboarding store');
    }
    return parsed as T;
  } catch (error) {
    console.error(`[BrowserProject] Cannot read ${namespace}; using default`, error);
    return fallback;
  }
}

function browserProjectSave(namespace: string, value: unknown): void {
  const serialized = JSON.stringify(value);
  if (serialized.length > 256 * 1024)
    throw new Error(`Browser project ${namespace} exceeds local storage limit`);
  localStorage.setItem(browserProjectStoreKey(namespace), serialized);
}

function validateBrowserProjectProfile(profile: Profile): void {
  if (profile.provider !== 'local' || !profile.modelId || profile.modelId.length > 160 ||
      !profile.id || profile.id.length > 160 || !profile.name || profile.name.length > 160 ||
      profile.apiKey || profile.environmentKey || profile.baseURL)
    throw new Error('Browser project profile must reference a local model');
}

const browserProjectLocalNamespaces: Record<string, Record<string, (...args: any[]) => unknown>> = {
  onboardingState: {
    get: async () => ({ state: browserProjectStored('onboardingState', createDefaultOnboardingState()) }),
    set: async (state) => {
      const previous = browserProjectStored('onboardingState', createDefaultOnboardingState());
      const next = { ...state, completed: previous.completed || state.completed,
        completedStepIds: Array.from(new Set([
          ...previous.completedStepIds, ...state.completedStepIds,
        ])) };
      browserProjectSave('onboardingState', next);
      return { success: true, state: next };
    },
    reset: async () => { const state = createDefaultOnboardingState();
      browserProjectSave('onboardingState', state); return { success: true, state }; },
  },
  userName: {
    get: async () => ({ userName: browserProjectStored<string | null>('userName', null) }),
    set: async (name: string) => { browserProjectSave('userName', name); return { success: true, userName: name }; },
    clear: async () => { browserProjectSave('userName', null); return { success: true }; },
  },
  telemetry: {
    get: async () => ({ enabled: browserProjectStored('telemetryEnabled', false) }),
    set: async (enabled: boolean) => { browserProjectSave('telemetryEnabled', enabled); return { success: true, enabled }; },
    track: async () => ({ success: true }),
    trackOnboarding: async () => ({ success: true }),
  },
  providers: {
    listInterpreterProviders: async (includeUnconfigured?: boolean) => {
      if (!browserProjectRequest) throw new IpcUnavailableError('providers.listInterpreterProviders');
      const result = await browserProjectRequest(CLIENT_METHOD.interpreterProviderList,
        { includeUnconfigured });
      return { providers: result.data };
    },
    listInterpreterModels: async (providerId?: string, includeHidden?: boolean) => {
      if (!browserProjectRequest) throw new IpcUnavailableError('providers.listInterpreterModels');
      const result = await browserProjectRequest(CLIENT_METHOD.interpreterModelList,
        { modelProvider: providerId, includeHidden });
      return { models: result.data.filter(model => includeHidden || !model.hidden).map(model => ({
        id: model.id, name: model.displayName, isDefault: model.isDefault,
      })) };
    },
  },
  uiSettings: {
    getAdvancedMode: async () => ({ enabled: browserProjectStored('advancedMode', true) }),
    setAdvancedMode: async (enabled: boolean) => { browserProjectSave('advancedMode', enabled);
      return { success: true, enabled }; },
    onAdvancedModeChanged: () => NOOP_UNSUBSCRIBE,
    getShowSimpleFeedback: async () => ({ enabled: browserProjectStored('showSimpleFeedback', false) }),
    setShowSimpleFeedback: async (enabled: boolean) => {
      browserProjectSave('showSimpleFeedback', enabled); return { success: true, enabled }; },
    onShowSimpleFeedbackChanged: () => NOOP_UNSUBSCRIBE,
  },
};

/** A genuinely injected browser-local Pi model, not a desktop/hosted profile fallback. */
export function registerBrowserProjectLocalProfile(projectId: string, modelId: string, name: string): void {
  if (isElectron || !/^[a-zA-Z0-9_-]{1,64}$/.test(projectId) ||
      !modelId || modelId.length > 160 || !name || name.length > 160)
    throw new Error('Invalid browser project local model profile');
  browserProjectLocalProfile = { id: `browser-${projectId}`, name, modelId,
    provider: 'local', isBuiltin: true };
  browserProjectId = projectId;
}

/** Activate the browser host before there is a selected model or session. */
export function registerBrowserProjectIdentity(projectId: string): number {
  if (isElectron || !/^[a-zA-Z0-9_-]{1,64}$/.test(projectId))
    throw new Error('Invalid browser project identity');
  browserProjectId = projectId;
  browserProjectLocalProfile = null;
  return ++browserProjectActivation;
}

/** Call before mounting a browser-project host; this does not affect desktop IPC. */
export function disableBrowserProjectNativeEvents(): void {
  if (isElectron) return;
  browserProjectNativeEventsDisabled = true;
  sseConnection?.close();
  sseConnection = null;
  if (sseReconnectTimer) clearTimeout(sseReconnectTimer);
  sseReconnectTimer = null;
  // Existing desktop subscriptions remain registered while the browser host
  // suppresses native events. Reconnect them on restoration without polling.
}

/** Undo only this host's browser-local gate when its React provider unmounts. */
export function restoreBrowserProjectNativeEvents(projectId: string, activation?: number): void {
  if (isElectron || browserProjectId !== projectId ||
      activation !== undefined && activation !== browserProjectActivation) return;
  browserProjectLocalProfile = null;
  browserProjectId = null;
  browserProjectCapabilities = null;
  browserProjectDownload = undefined;
  browserProjectRequest = null;
  browserProjectNativeEventsDisabled = false;
  if (sseListeners.size) initSSE();
}

function initSSE(): void {
  if (sseConnection || isElectron || isMarketingDemoMode() || browserProjectNativeEventsDisabled) return;

  console.log('[IPC] Initializing SSE connection');
  sseConnection = new EventSource(resolveWorkstationApiUrl('/api/events'), {
    withCredentials: true,
  });

  sseConnection.onopen = () => {
    console.log('[IPC] SSE connected');
    if (sseReconnectTimer) {
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }
  };

  sseConnection.onmessage = (event) => {
    try {
      const { channel, data } = JSON.parse(event.data);
      const listeners = sseListeners.get(channel);
      if (listeners) {
        listeners.forEach((cb) => {
          try {
            cb(data);
          } catch (err) {
            console.error(`[IPC] Error in SSE listener for ${channel}:`, err);
          }
        });
      }
    } catch (err) {
      // Ignore keepalive messages
      if (!event.data.startsWith(':')) {
        console.error('[IPC] Error parsing SSE message:', err);
      }
    }
  };

  sseConnection.onerror = () => {
    console.warn('[IPC] SSE connection error, will reconnect...');
    sseConnection?.close();
    sseConnection = null;
    // Reconnect after 2 seconds
    sseReconnectTimer = setTimeout(initSSE, 2000);
  };
}

function subscribeSSE(channel: string, callback: EventCallback): () => void {
  if (browserProjectNativeEventsDisabled) return NOOP_UNSUBSCRIBE;
  initSSE();

  if (!sseListeners.has(channel)) {
    sseListeners.set(channel, new Set());
  }
  sseListeners.get(channel)!.add(callback);

  // Return unsubscribe function
  return () => {
    const listeners = sseListeners.get(channel);
    if (listeners) {
      listeners.delete(callback);
      if (listeners.size === 0) {
        sseListeners.delete(channel);
      }
    }
  };
}

// ============================================================================
// Browser Mode: HTTP Requests
// ============================================================================

async function httpCall<T = unknown>(
  namespace: string,
  method: string,
  args: unknown[]
): Promise<T> {
  if (browserProjectNativeEventsDisabled) {
    throw new IpcUnavailableError(`${namespace}.${method}`);
  }
  const response = await workstationFetch(`/api/ipc/${namespace}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (isIpcUnavailableResponse(response.status, body)) {
      throw new IpcUnavailableError(`${namespace}.${method}`);
    }
    throw new Error((body ?? { error: 'Unknown error' }).error || `HTTP ${response.status}`);
  }

  return response.json();
}

// ============================================================================
// Browser Mode: Native Feature Implementations
// ============================================================================

async function browserOpenFolderDialog(): Promise<{
  canceled: boolean;
  filePaths: string[];
}> {
  if (isRemoteWorkstationHost()) {
    return { canceled: true, filePaths: [] };
  }
  // Use File System Access API if available
  if ('showDirectoryPicker' in window) {
    try {
      const handle = await (window as any).showDirectoryPicker();
      // Note: We only get the directory name, not the full path (browser security)
      return { canceled: false, filePaths: [handle.name] };
    } catch (err: any) {
      // User cancelled or API not supported
      if (err.name === 'AbortError') {
        return { canceled: true, filePaths: [] };
      }
      console.warn('[IPC] File System Access API error:', err);
    }
  }
  return { canceled: true, filePaths: [] };
}

// Store for pending context menu resolution
let pendingContextMenuResolve: ((action: string | null) => void) | null = null;

function browserShowContextMenu(items: ContextMenuItem[]): Promise<string | null> {
  return new Promise((resolve) => {
    pendingContextMenuResolve = resolve;
    window.dispatchEvent(
      new CustomEvent('show-context-menu', {
        detail: { items },
      })
    );
  });
}

// Called by BrowserContextMenu when an item is clicked or menu is dismissed
export function resolveContextMenu(action: string | null): void {
  if (pendingContextMenuResolve) {
    pendingContextMenuResolve(action);
    pendingContextMenuResolve = null;
  }
}

// Store for pending select resolution
let pendingSelectResolve: ((value: string | null) => void) | null = null;

interface BrowserSelectDetail {
  items: SelectItem[];
  currentValue?: string;
  x: number;
  y: number;
}

function browserShowSelect(
  items: SelectItem[],
  currentValue: string | undefined,
  x: number,
  y: number
): Promise<string | null> {
  return new Promise((resolve) => {
    pendingSelectResolve = resolve;
    window.dispatchEvent(
      new CustomEvent<BrowserSelectDetail>('show-select', {
        detail: { items, currentValue, x, y },
      })
    );
  });
}

// Called by BrowserSelect when an item is clicked or menu is dismissed
export function resolveSelect(value: string | null): void {
  if (pendingSelectResolve) {
    pendingSelectResolve(value);
    pendingSelectResolve = null;
  }
}

// ============================================================================
// Proxy-based Client
// ============================================================================

/**
 * Convert method name to SSE channel name.
 * onFilesChanged -> files-changed
 * onCreated -> created
 */
function methodToChannel(namespace: string, method: string): string {
  // Remove 'on' prefix and convert to kebab-case
  const eventName = method
    .slice(2) // Remove 'on'
    .replace(/([A-Z])/g, '-$1') // camelCase to kebab-case
    .toLowerCase()
    .slice(1); // Remove leading hyphen

  return `${namespace}:${eventName}`;
}

function createBrowserProxy(): any {
  return new Proxy(
    {},
    {
      get(_, namespace: string) {
        // Namespace proxy - each namespace is itself a proxy
        return new Proxy(
          {},
          {
            get(_, method: string) {
              if (browserProjectNativeEventsDisabled) {
                const local = browserProjectLocalNamespaces[namespace]?.[method];
                if (local) return local;
              }
              // Event subscription methods (start with 'on')
              if (method.startsWith('on') && method.length > 2) {
                const channel = methodToChannel(namespace, method);
                return (callback: EventCallback) => subscribeSSE(channel, callback);
              }

              // Regular methods - make HTTP call
              return (...args: unknown[]) => httpCall(namespace, method, args);
            },
          }
        );
      },
    }
  );
}

function createMarketingDemoClient(): any {
  return new Proxy(
    {},
    {
      get(_, namespace: string | symbol) {
        if (typeof namespace !== 'string') {
          return undefined;
        }
        return new Proxy(
          {},
          {
            get(_, method: string | symbol) {
              if (typeof method !== 'string') {
                return undefined;
              }
              if (method.startsWith('on') && method.length > 2) {
                return () => NOOP_UNSUBSCRIBE;
              }

              return async () => {
                throw new Error(`[MarketingDemo] ${namespace}.${method} is disabled.`);
              };
            },
          },
        );
      },
    },
  );
}

// Use Electron IPC if available, otherwise use browser proxy
// In Electron mode, also create a fallback proxy for namespaces not defined in window.electron
function createElectronFallbackProxy(namespace: string): any {
  // For namespaces not in window.electron, use apiRequest to hit /api/ipc/:namespace/:method
  return new Proxy(
    {},
    {
      get(_, method: string) {
        // Event subscriptions FAIL LOUDLY - namespace must be added to preload.ts
        if (method.startsWith('on') && method.length > 2) {
          throw new Error(
            `[IPC] Event subscription "${namespace}.${method}" failed: ` +
            `namespace "${namespace}" is not defined in electron/preload.ts. ` +
            `Add it to preload.ts to enable event subscriptions in Electron mode.`
          );
        }

        // Regular methods - use apiRequest to call HTTP endpoint
        return async (...args: unknown[]) => {
          const response = await window.electron.apiRequest({
            method: 'POST',
            path: `/api/ipc/${namespace}/${method}`,
            body: args,
          });
          if (!response.ok) {
            if (isIpcUnavailableResponse(response.status, response.data ?? {})) {
              throw new IpcUnavailableError(`${namespace}.${method}`);
            }
            throw new Error((response.data as any)?.error || 'Request failed');
          }
          return response.data;
        };
      },
    }
  );
}

function createElectronClient(): any {
  return new Proxy(
    {},
    {
      get(_, namespace: string) {
        // If namespace exists in window.electron, use it (proper IPC)
        if (window.electron && (window.electron as any)[namespace]) {
          return (window.electron as any)[namespace];
        }
        // Otherwise, use fallback that routes through apiRequest
        return createElectronFallbackProxy(namespace);
      },
    }
  );
}

const client = isMarketingDemoMode()
  ? createMarketingDemoClient()
  : isElectron
    ? createElectronClient()
    : createBrowserProxy();

// ============================================================================
// Typed IPC Interfaces
// ============================================================================

type OAuthProviderType = 'openai' | 'claude';

interface ProvidersIpc {
  saveSetupSelection(selection: import('../shared/types/setupConnection').SetupSelection): Promise<import('../shared/types/setupConnection').SetupSaveResult>;
  checkSetupConnection(id: string, input: import('../shared/types/setupConnection').SetupConnection): Promise<import('../shared/types/setupConnection').SetupCheckResult>;
  cancelSetupConnection(id: string): Promise<{ success: boolean }>;
  cancelOAuth(flowId: string): Promise<{ success: boolean }>;
  initiateOAuth(providerType: OAuthProviderType): Promise<{ authUrl: string; flowId: string }>;
  completeOAuth(providerType: OAuthProviderType, code: string, flowId: string): Promise<{ success: boolean; email?: string; error?: string }>;
  getOAuthStatus(providerType: OAuthProviderType, flowId?: string): Promise<OAuthStatus>;
  listOpenAIOAuthModels(): Promise<{ models: SupportedOpenAIOAuthModel[] }>;
  listOpenRouterModels(options?: { forceRefresh?: boolean }): Promise<OpenRouterModelCatalogResult>;
  listDeepSeekModels(apiKey: string): Promise<{ models: ApiProviderModelOption[] }>;
  listInterpreterProviders(includeUnconfigured?: boolean): Promise<{ providers: v2.InterpreterProvider[] }>;
  setInterpreterProvider(providerId: string, profile?: string): Promise<{ success: true }>;
  listInterpreterModels(providerId?: string, includeHidden?: boolean): Promise<{ models: SupportedOpenAIOAuthModel[] }>;
  listLatestOnboardingModels?(providerId: string, limit?: number, offline?: boolean): Promise<{ models: SupportedOpenAIOAuthModel[] }>;
  setInterpreterModel(
    model: string,
    reasoningEffort?: v2.InterpreterModelSetParams["reasoningEffort"],
    profile?: string,
  ): Promise<{ success: true }>;
  listInterpreterHarnesses(providerId: string, model?: string): Promise<{ harnesses: v2.InterpreterHarness[]; source?: HarnessSource }>;
  setInterpreterHarness(harness?: string, profile?: string): Promise<{ success: true }>;
  disconnectOAuth(providerType: OAuthProviderType): Promise<{ success: boolean }>;
  getOllamaStatus(baseURL?: string, apiKey?: string): Promise<OllamaStatus>;
  getLmStudioStatus(baseURL?: string, apiKey?: string): Promise<LmStudioStatus>;
  getEnvApiKeys(): Promise<EnvApiKeysResult>;
  getEnvApiKey(type: ApiPreset): Promise<{ key: string | null }>;
  getClaudeCodeStatus(): Promise<ClaudeCodeStatus>;
  runClaudeLogin(): Promise<ClaudeCodeLoginResult>;
  setClaudeCodePath(customPath: string | null): Promise<{ success: boolean; error?: string }>;
  setCodexPath(customPath: string | null): Promise<{ success: boolean; error?: string }>;
  getCodexStatus(): Promise<CodexStatus>;
  getGitHubCliAuth(): Promise<{
    installed: boolean;
    loggedIn: boolean;
    source?: 'gh-cli' | 'env';
    path?: string;
    error?: string;
  }>;
  addGitHubMcpServerFromCliAuth(): Promise<{
    success: boolean;
    serverId?: string;
    installed: boolean;
    loggedIn: boolean;
    source?: 'gh-cli' | 'env';
    path?: string;
    error?: string;
  }>;
  probeResponsesApiSupport(baseURL: string): Promise<{ supported: boolean; reachable: boolean }>;
  rescanBinaryPaths(): Promise<{
    claude: { found: boolean; path?: string };
    codex: { found: boolean; path?: string };
  }>;
  getAllProfileStatuses(): Promise<Record<string, ProfileSetupStatus>>;
}

interface RuntimeIpc {
  onRestarting(callback: (event: { requestedAt: number; runningAgentCount: number }) => void): () => void;
  onRestarted(callback: (event: { restartedAt: number; stoppedAgentCount?: number }) => void): () => void;
}

interface OverlaySettingsIpc {
  get(): Promise<{ settings: InterpreterOverlaySettings }>;
  set(settings: InterpreterOverlaySettings): Promise<{ success: boolean; settings: InterpreterOverlaySettings }>;
  getAccessState(options?: { forceRefresh?: boolean }): Promise<{ state: InterpreterOverlayAccessState }>;
  getPermissionStatus(): Promise<{
    status: {
      accessibilityGranted: boolean;
      screenRecordingGranted: boolean;
      screenRecordingStatus: 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown';
    };
  }>;
  requestAccessibilityPermission(): Promise<{
    success: boolean;
    status: {
      accessibilityGranted: boolean;
      screenRecordingGranted: boolean;
      screenRecordingStatus: 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown';
    };
    error?: string;
  }>;
  requestScreenRecordingPermission(): Promise<{
    success: boolean;
    status: {
      accessibilityGranted: boolean;
      screenRecordingGranted: boolean;
      screenRecordingStatus: 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown';
    };
    error?: string;
  }>;
  openAccessibilitySettings(): Promise<{ success: boolean; error?: string }>;
  openScreenRecordingSettings(): Promise<{ success: boolean; error?: string }>;
}

interface ComputerUseSetupIpc {
  onRequested(callback: (event: { reason: 'desktop-tool' }) => void): () => void;
  onStatusRequested(callback: (event: { requestId: string }) => void): () => void;
  ready(): Promise<{ success: boolean }>;
  reportStatus(
    requestId: string,
    status: {
      accessibilityGranted: boolean;
      screenRecordingGranted: boolean;
      screenRecordingStatus?: string;
    },
  ): Promise<{ success: boolean }>;
}

interface NativeToolsIpc {
  restart(): Promise<{ success: boolean }>;
  getNetworkAccess(): Promise<{ enabled: boolean }>;
  setNetworkAccess(enabled: boolean): Promise<{ success: boolean }>;
  getSandboxNetworkAccess(): Promise<{ enabled: boolean }>;
  setSandboxNetworkAccess(enabled: boolean): Promise<{ success: boolean }>;
  getApprovalPolicy(): Promise<{ policy: 'never' | 'on-failure' | 'on-request' | 'untrusted' }>;
  setApprovalPolicy(policy: 'never' | 'on-failure' | 'on-request' | 'untrusted'): Promise<{ success: boolean }>;
  getSandboxMode(): Promise<{ mode: 'read-only' | 'workspace-write' | 'danger-full-access' }>;
  setSandboxMode(mode: 'read-only' | 'workspace-write' | 'danger-full-access'): Promise<{ success: boolean }>;
  getReadAccessMode(): Promise<{ mode: 'workspace-only' | 'full-system' }>;
  setReadAccessMode(mode: 'workspace-only' | 'full-system'): Promise<{ success: boolean }>;
  getMacosTempAccess(): Promise<{ enabled: boolean }>;
  setMacosTempAccess(enabled: boolean): Promise<{ success: boolean }>;
  getMacosScreenshotAccess(): Promise<{ enabled: boolean }>;
  setMacosScreenshotAccess(enabled: boolean): Promise<{ success: boolean }>;
  getCuaAccessPolicy(): Promise<{ policy: CuaAccessPolicy }>;
  setCuaAccessPolicy(policy: CuaAccessPolicy): Promise<{ success: boolean; policy: CuaAccessPolicy }>;
  getApprovalAutoApproveForTests(): Promise<{ enabled: boolean }>;
  setApprovalAutoApproveForTests(enabled: boolean): Promise<{ success: boolean }>;
  setupWindowsSandbox(mode: 'elevated' | 'unelevated'): Promise<WindowsSetupStatus>;
  getWindowsSandboxSetupStatus(attempt: string, wait: boolean): Promise<WindowsSetupStatus>;
}

interface BrowserControlIpc {
  getStatus(): Promise<BrowserControlStatus>;
  getPolicy(): Promise<BrowserControlPolicyGetResponse>;
  setPolicy(policy: BrowserAccessPolicy): Promise<BrowserControlPolicySetResponse>;
  arrangeSplit(request: BrowserControlArrangeSplitRequest): Promise<BrowserControlArrangeSplitResponse>;
  activateTab(request: BrowserControlActivateTabRequest): Promise<BrowserControlActivateTabResponse>;
  onChanged?(callback: (event: BrowserControlChangedEvent) => void): () => void;
}

interface ProjectRunnerIpc {
  start(projectPath: string): Promise<{ success: boolean; state: ProjectRunnerState; error?: string }>;
  stop(projectPath: string): Promise<{ success: boolean; state: ProjectRunnerState; error?: string }>;
  getStatus(projectPath: string): Promise<{ success: boolean; state: ProjectRunnerState }>;
  onChanged?(callback: (event: { state: ProjectRunnerState }) => void): () => void;
}

interface AgentThreadsIpc {
  deleteThread(threadId: string): Promise<{ success: boolean; error?: string }>;
  deleteAll(): Promise<{ success: boolean; trashedCount?: number; error?: string }>;
  renameThread(threadId: string, name: string): Promise<{ success: boolean; name?: string; error?: string }>;
  archiveThread(threadId: string): Promise<{ success: boolean; error?: string }>;
  unarchiveThread(threadId: string): Promise<{ success: boolean; error?: string }>;
}

const disabledAgentThreadsIpc: AgentThreadsIpc = {
  deleteThread: async () => {
    throw new Error('[IPC] agentThreads.deleteThread is only available in Electron.');
  },
  deleteAll: async () => {
    throw new Error('[IPC] agentThreads.deleteAll is only available in Electron.');
  },
  renameThread: async () => {
    throw new Error('[IPC] agentThreads.renameThread is only available in Electron.');
  },
  archiveThread: async () => {
    throw new Error('[IPC] agentThreads.archiveThread is only available in Electron.');
  },
  unarchiveThread: async () => {
    throw new Error('[IPC] agentThreads.unarchiveThread is only available in Electron.');
  },
};

const READ_ONLY_AGENT_TAB_MUTATIONS = new Set([
  'created',
  'completed',
  'consumeStartup',
  'registerThread',
  'reportActivity',
  'disposeBinding',
]);

const readOnlyAgentTabsIpc = new Proxy(client.agentTabs, {
  get(target, method: string | symbol) {
    if (typeof method === 'string' && READ_ONLY_AGENT_TAB_MUTATIONS.has(method)) {
      return async () => ({ success: true });
    }
    return Reflect.get(target, method);
  },
});

// ============================================================================
// Exported Namespaces
// ============================================================================

export const approvals = isMarketingDemoMode() ? marketingDemoApprovalsIpc : client.approvals;
export const runtime: RuntimeIpc = isMarketingDemoMode()
  ? {
    onRestarting: () => NOOP_UNSUBSCRIBE,
    onRestarted: () => NOOP_UNSUBSCRIBE,
  }
  : client.runtime;
export const agentTabs = isMarketingDemoMode()
  ? marketingDemoAgentTabsIpc
  : isWorkstationReadOnly() ? readOnlyAgentTabsIpc : client.agentTabs;
export const agentThreads: AgentThreadsIpc = isMarketingDemoMode()
  ? disabledAgentThreadsIpc
  : isElectron
    ? window.electron.agentThreads
    : disabledAgentThreadsIpc;
export const primaryDesktop = isElectron ? window.electron.primaryDesktop : undefined;

export const simplePrimaryThread: {
  get: () => Promise<{ threadId: string | null }>;
  bind: (request: { threadId: string; expectedThreadId?: string | null }) => Promise<{ threadId: string }>;
  clear: (request: import('../shared/types/primaryPhone').ClearPrimaryRequest) => Promise<{ threadId: null }>;
  onOverlaySubmit: (callback: (event: { text: string; interfacePath?: string }) => void) => () => void;
} = client.simplePrimaryThread;
export const simpleComposerState: {
  get: () => Promise<{ draft: string }>;
  set: (state: { draft: string }) => Promise<{ success: boolean }>;
  onChanged: (callback: (state: { draft: string }) => void) => () => void;
} = client.simpleComposerState;
export const simpleLive: {
  status: () => Promise<{ configured: boolean; source: 'profile' | 'environment' | 'secure' | 'none' }>;
  configure?: (request: { apiKey: string }) => Promise<{ configured: true; source: 'secure' }>;
  clearCredential?: () => Promise<{ configured: boolean; source: 'profile' | 'environment' | 'secure' | 'none' }>;
  createSession: (request: { offerSdp: string }) => Promise<{ answerSdp: string; sessionId: string }>;
} = client.simpleLive;
export const workspace = isRemoteWorkstationMode()
  ? remoteWorkstationWorkspaceIpc
  : isMarketingDemoMode() ? marketingDemoWorkspaceIpc : client.workspace;
export const setup = client.setup;
export const computerUseSetup: ComputerUseSetupIpc = {
  onRequested: (callback) => client.computerUseSetup.onRequested(callback),
  onStatusRequested: (callback) => client.computerUseSetup.onStatusRequested(callback),
  ready: async () => {
    const response = await apiRequest({
      method: 'POST',
      path: '/api/ipc/computerUseSetup/ready',
      body: [],
    });
    if (!response.ok) {
      const error = response.data && typeof response.data === 'object' && 'error' in response.data
        ? String((response.data as { error: unknown }).error)
        : `Computer Use Setup ready failed with status ${response.status}`;
      throw new Error(error);
    }
    return response.data as { success: boolean };
  },
  reportStatus: async (requestId, status) => {
    const response = await apiRequest({
      method: 'POST',
      path: '/api/ipc/computerUseSetup/status',
      body: [requestId, status],
    });
    if (!response.ok) {
      const error = response.data && typeof response.data === 'object' && 'error' in response.data
        ? String((response.data as { error: unknown }).error)
        : `Computer Use Setup status failed with status ${response.status}`;
      throw new Error(error);
    }
    return response.data as { success: boolean };
  },
};
const browserProjectProfiles = {
  list: async () => {
    const profile = browserProjectLocalProfile;
    const saved = browserProjectStored<Profile[]>('profiles', []);
    const all = profile && saved.length === 0
      ? [structuredClone(profile), ...saved] : saved;
    const requestedDefault = browserProjectStored<string | null>('defaultProfileId', null);
    // A saved profile may be the first half of an interrupted setup. Only a
    // host with no saved profiles can supply its already-bound local model.
    const defaultProfileId = saved.length === 0 ? profile?.id ?? null
      : saved.some(item => item.id === requestedDefault) ? requestedDefault : null;
    return { profiles: all, defaultProfileId, fastProfileId: null };
  },
  get: async (id: string) => {
    const stored = browserProjectStored<Profile[]>('profiles', [])
      .find(item => item.id === id);
    const profile = browserProjectLocalProfile;
    if (!stored && profile?.id !== id) throw new Error('Browser project model profile unavailable');
    return structuredClone(stored ?? profile!);
  },
  create: async (profile: Profile) => {
    validateBrowserProjectProfile(profile);
    const saved = browserProjectStored<Profile[]>('profiles', []);
    if (saved.length >= 32) throw new Error('Browser project profile limit reached');
    if (saved.some(item => item.id === profile.id)) throw new Error('Browser profile already exists');
    browserProjectSave('profiles', [...saved, profile]);
    return { success: true, profile };
  },
  update: async (id: string, updates: Partial<Profile>) => {
    const saved = browserProjectStored<Profile[]>('profiles', []);
    const existing = saved.find(profile => profile.id === id);
    if (!existing) throw new Error('Browser project profile unavailable');
    const profile = { ...existing, ...updates, id };
    validateBrowserProjectProfile(profile);
    browserProjectSave('profiles', saved.map(item => item.id === id ? profile : item));
    return { success: true, profile };
  },
  setDefault: async (id: string) => {
    if (id !== browserProjectLocalProfile?.id && !browserProjectStored<Profile[]>('profiles', [])
      .some(item => item.id === id))
      throw new Error('Browser project profile unavailable');
    browserProjectSave('defaultProfileId', id);
    for (const listener of browserProjectDefaultProfileListeners) listener();
    return { success: true, defaultProfileId: id, fastProfileId: null };
  },
  onChanged: () => NOOP_UNSUBSCRIBE,
  onDefaultChanged: (listener: () => void) => {
    browserProjectDefaultProfileListeners.add(listener);
    return () => browserProjectDefaultProfileListeners.delete(listener);
  },
  onConfigRecovered: () => NOOP_UNSUBSCRIBE,
};
const browserProjectProfileProxy = new Proxy(client.profiles, {
  get(target, method: string) {
    if (browserProjectNativeEventsDisabled) {
      const supported = (browserProjectProfiles as Record<string, unknown>)[method];
      if (supported) return supported;
      return async () => { throw new IpcUnavailableError(`profiles.${method}`); };
    }
    return Reflect.get(target, method);
  },
});
export const profiles = isMarketingDemoMode() ? marketingDemoProfilesIpc : browserProjectProfileProxy;
export const settings = client.settings;
export const servers = isMarketingDemoMode() ? marketingDemoServersIpc : client.servers;
export const pdf = isMarketingDemoMode() ? marketingDemoPdfIpc : client.pdf;
export const markdown = client.markdown;
export const files = isRemoteWorkstationMode()
  ? remoteWorkstationFilesIpc
  : isMarketingDemoMode() ? marketingDemoFilesIpc : client.files;
export const projectRunner: ProjectRunnerIpc = client.projectRunner;
export const movie = client.movie;
export const remotion = client.remotion;
export const checkpoint = client.checkpoint;
export const shell = client.shell;
export const desktopSources = client.desktopSources as {
  list(request?: {
    types?: Array<'screen'>;
    thumbnailSize?: { width: number; height: number };
  }): Promise<DesktopSourceListResponse>;
};
export const conversations = client.conversations;
export const officeExtension = client.officeExtension;
export const voiceExtension = client.voiceExtension;
export const tts = isMarketingDemoMode() ? marketingDemoTtsIpc : client.tts;
export const stt = isMarketingDemoMode() ? marketingDemoSttIpc : client.stt;
export const browser = client.browser;
export const browserControl: BrowserControlIpc = client.browserControl;
export const locale = isMarketingDemoMode() ? marketingDemoLocaleIpc : client.locale;
export const backgroundOpacity = isMarketingDemoMode()
  ? marketingDemoBackgroundOpacityIpc
  : client.backgroundOpacity;
export const zoomFactor = isMarketingDemoMode() ? marketingDemoZoomFactorIpc : client.zoomFactor;
export const theme = isMarketingDemoMode() ? marketingDemoThemeIpc : client.theme;
export const primaryColor = isMarketingDemoMode()
  ? marketingDemoPrimaryColorIpc
  : client.primaryColor;
export const windowIpc = isMarketingDemoMode() ? marketingDemoWindowIpc : client.window;
export const tabs = client.tabs;
export const quickActions = client.quickActions;
export const workstation = client.workstation;
export const appUpdate = client.appUpdate;
export const toolServers = isMarketingDemoMode() ? marketingDemoToolServersIpc : client.toolServers;
export interface McpDiscoveryIpc {
  importedSetup?: () => Promise<any>;
  installImportedCandidate?: (candidateId: string) => Promise<{ serverId: string }>;
  discover: () => Promise<McpDiscoveryResult>;
  deepScan: () => Promise<{ discovered: DiscoveredMcp[]; scannedFolders?: string[] }>;
  importSkill?: (skillPath: string, name: string) => Promise<{ installedPath: string; name: string }>;
}
export const mcpDiscovery: McpDiscoveryIpc = (
  isMarketingDemoMode() ? marketingDemoMcpDiscoveryIpc : client.mcpDiscovery
) as McpDiscoveryIpc;
export const subagentTools = client.subagentTools;
let nativeLocalClient: import('../shared/nativeLocal').NativeLocalIpc | undefined;
export function getNativeLocal(): import('../shared/nativeLocal').NativeLocalIpc | null {
  if (!isElectron || isMarketingDemoMode() || isWorkstationReadOnly() || isRemoteWorkstationHost()
    || getHostCapabilities().modelSetup.runtimeLocalModels || !getHostCapabilities().modelSetup.localRuntimeProbes
    || typeof window.electron.onNativeLocalProgress !== 'function') return null;
  const rpc = client.nativeLocal;
  return nativeLocalClient ??= {
    list: rpc.list, acquire: rpc.acquire, cancel: rpc.cancel,
    onProgress: window.electron.onNativeLocalProgress,
  };
}

export const providers: ProvidersIpc = isMarketingDemoMode()
  ? marketingDemoProvidersIpc as ProvidersIpc
  : client.providers;
export const agentSettings = client.agentSettings;
export const uiSettings = isMarketingDemoMode() ? marketingDemoUiSettingsIpc : client.uiSettings;
export const overlaySettings: OverlaySettingsIpc = client.overlaySettings;
export const interpreterOverlay: {
  startWindowVoiceMode(request?: InterpreterOverlayStartWindowVoiceRequest): Promise<InterpreterOverlayStartWindowVoiceResponse>;
  onOnboardingVoiceInterviewCompleted(
    callback: (event: InterpreterOverlayOnboardingVoiceInterviewCompletedEvent) => void,
  ): () => void;
} = client.interpreterOverlay;
export const agentNotifications = client.agentNotifications;
export const appToasts = client.appToasts;
export const programmaticTasks = isMarketingDemoMode()
  ? marketingDemoProgrammaticTasksIpc
  : client.programmaticTasks;
export const simpleInterfaceAgents = client.simpleInterfaceAgents;
export const userName = isMarketingDemoMode() ? marketingDemoUserNameIpc : client.userName;
export const whatsNew = client.whatsNew;
export const topNotices = isMarketingDemoMode() ? marketingDemoTopNoticesIpc : client.topNotices;
export const interviewInvite = isMarketingDemoMode() ? marketingDemoInterviewInviteIpc : client.interviewInvite;
export const telemetry = isMarketingDemoMode() || isWorkstationReadOnly()
  ? marketingDemoTelemetryIpc
  : client.telemetry;
export const globalTools = isMarketingDemoMode() ? marketingDemoGlobalToolsIpc : client.globalTools;
export const nativeTools: NativeToolsIpc = client.nativeTools;
export const terminal = client.terminal;
// Codex Server IPC removed - Codex Server profile removed in model system redesign
// export const codex = client.codex;
export interface PluginsIpc {
  list(request?: PluginsListRequest): Promise<{ success: boolean; data?: CodexPluginListResult }>;
  read(request: PluginReadRequest): Promise<{ success: boolean; data?: CodexPluginDetail }>;
  install(request: PluginInstallRequest): Promise<{ success: boolean; data?: PluginInstallResult }>;
  uninstall(request: PluginUninstallRequest): Promise<{ success: boolean }>;
  setEnabled(request: PluginSetEnabledRequest): Promise<{ success: boolean }>;
  addMarketplace(request: MarketplaceAddRequest): Promise<{ success: boolean; data?: MarketplaceAddResult }>;
  removeMarketplace(request: MarketplaceRemoveRequest): Promise<{ success: boolean }>;
  upgradeMarketplace(request?: MarketplaceUpgradeRequest): Promise<{ success: boolean }>;
}

export const skills = isMarketingDemoMode() ? marketingDemoSkillsIpc : client.skills;
export const plugins: PluginsIpc = (
  isMarketingDemoMode() ? marketingDemoPluginsIpc : client.plugins
) as PluginsIpc;
export const skillSettings = client.skillSettings;
export const desktopNotification = isMarketingDemoMode()
  ? marketingDemoDesktopNotificationIpc
  : client.desktopNotification;
export const mcpSettings = client.mcpSettings;
export const userEmail = client.userEmail;
export const onboardingPersona = client.onboardingPersona;
export const onboardingState = client.onboardingState;
export const environmentDetection = client.environmentDetection;
// A manual report must never use the generic browser or remote IPC transport.
export function getDesktopFeedback() {
  if (!isElectron || isMarketingDemoMode() || isRemoteWorkstationHost() || isWorkstationReadOnly()
    || getHostCapabilities().workspace !== 'filesystem') return undefined;
  return window.electron?.publicFeedback;
}

// Never use the generic browser/HTTP fallback for desktop subscription consent.
export function getNewsletter() {
  if (!isElectron || isMarketingDemoMode() || isRemoteWorkstationHost() || isWorkstationReadOnly()
    || getHostCapabilities().workspace !== 'filesystem') return undefined;
  return window.electron?.newsletter;
}

// ============================================================================
// Top-level Methods
// ============================================================================

export interface RuntimeSystemInfo {
  platform: string;
  osRelease: string;
  nativeMacTransparencyEnabled?: boolean;
}

function getBrowserSystemInfo(): RuntimeSystemInfo {
  const userAgent = navigator.userAgent || '';

  let platform = 'unknown';
  if (/Windows/i.test(userAgent)) {
    platform = 'win32';
  } else if (/Macintosh|Mac OS X/i.test(userAgent)) {
    platform = 'darwin';
  } else if (/Linux/i.test(userAgent)) {
    platform = 'linux';
  }

  const windowsVersionMatch = userAgent.match(/Windows NT ([0-9.]+)/i);
  return {
    platform,
    osRelease: windowsVersionMatch?.[1] ?? '',
    nativeMacTransparencyEnabled: platform === 'darwin' ? true : undefined,
  };
}

export function getRuntimeSystemInfo(): RuntimeSystemInfo {
  if (!isElectron) {
    return getBrowserSystemInfo();
  }

  const platform = window.electron?.getPlatform?.();
  const osRelease = window.electron?.getOsRelease?.();
  const nativeMacTransparencyEnabled = window.electron?.isNativeMacTransparencyEnabled?.();
  if (!platform || !osRelease) {
    return getBrowserSystemInfo();
  }

  return { platform, osRelease, nativeMacTransparencyEnabled };
}

export async function getServerPort(): Promise<number> {
  if (!isElectron) return 5177;
  return window.electron.getServerPort();
}

export async function getAppServerOrigin(): Promise<string> {
  if (!isElectron) {
    return getWorkstationApiBaseUrl();
  }
  const port = await getServerPort();
  return `http://${ELECTRON_APP_SERVER_HOST}:${port}`;
}

/**
 * Get the full URL for any API path.
 * Handles browser dev mode (relative URL for Vite proxy) vs Electron (absolute URL).
 */
export async function getApiUrl(path: string): Promise<string> {
  if (!isElectron) {
    return resolveWorkstationApiUrl(path);
  }
  const origin = await getAppServerOrigin();
  return appendWindowSessionKey(`${origin}${path}`);
}

/**
 * Get the full URL for a file API endpoint.
 * In Electron, user-opened files load directly from `file://` so they are not
 * constrained by the workspace-scoped HTTP file route.
 */
export async function getFileUrl(filePath: string, raw = true): Promise<string> {
  if (isRemoteWorkstationMode()) {
    return getRemoteWorkstationFileUrl(filePath);
  }
  if (isMarketingDemoMode()) {
    const demoFileUrl = getMarketingDemoFileUrl(filePath);
    if (demoFileUrl) {
      return demoFileUrl;
    }
  }
  if (isElectron) {
    return filePathToUri(filePath);
  }
  const query = raw ? '?raw=true' : '';
  return getApiUrl(`/api/files/${encodeURIComponent(filePath)}${query}`);
}

export type { FileThumbnailData } from '../shared/types/fileThumbnail';

export async function getFileThumbnails(
  paths: string[],
  size?: number
): Promise<{ thumbnails: Record<string, FileThumbnailData> }> {
  if (isMarketingDemoMode()) {
    return files.getThumbnails(paths, size);
  }

  if (isElectron) {
    return files.getThumbnails(paths, size);
  }
  return files.getThumbnails(paths, size);
}

export async function getWindowId(): Promise<number> {
  if (!isElectron) return 1;
  return window.electron.getWindowId();
}

export function getWindowSessionKey(): string | null {
  if (!isElectron) {
    return getBrowserWorkstationStorageKey();
  }
  return window.electron.getWindowSessionKey();
}

export function getWindowBootstrapLayout(): LayoutState | null {
  if (!isElectron) {
    return null;
  }
  return window.electron.getWindowBootstrapLayout();
}

export function appendWindowSessionKey(pathOrUrl: string): string {
  const sessionKey = getWindowSessionKey();
  if (!sessionKey) {
    return pathOrUrl;
  }

  const isAbsoluteHttpUrl = pathOrUrl.startsWith('http://') || pathOrUrl.startsWith('https://');
  const url = new URL(pathOrUrl, isAbsoluteHttpUrl ? undefined : 'http://127.0.0.1');
  url.searchParams.set('windowSessionKey', sessionKey);

  return isAbsoluteHttpUrl
    ? url.toString()
    : `${url.pathname}${url.search}${url.hash}`;
}

export async function apiRequest(request: {
  method: string;
  path: string;
  body?: unknown;
}): Promise<{ ok: boolean; status: number; data: unknown }> {
  if (!isElectron) {
    if (browserProjectNativeEventsDisabled) {
      return { ok: false, status: 501,
        data: { error: 'Browser project native API capability unavailable' } };
    }
    if (isMarketingDemoMode()) {
      return {
        ok: false,
        status: 503,
        data: { error: `[MarketingDemo] ${request.method} ${request.path} is disabled.` },
      };
    }
    try {
      const options: RequestInit = {
        method: request.method,
        headers: { 'Content-Type': 'application/json' },
      };
      if (request.body && request.method !== 'GET') {
        options.body = JSON.stringify(request.body);
      }
      const response = await workstationFetch(request.path, options);
      const data = await response.json();
      return { ok: response.ok, status: response.status, data };
    } catch (err: any) {
      return { ok: false, status: 500, data: { error: err.message } };
    }
  }
  return window.electron.apiRequest(request);
}

export function log(level: string, ...args: unknown[]): void {
  if (!isElectron) {
    const logFn =
      level === 'ERROR'
        ? console.error
        : level === 'WARN'
          ? console.warn
          : console.log;
    logFn(`[${level}]`, ...args);
    return;
  }
  window.electron.log(level, ...args);
}

export async function openOrganization(origin: string, setup: boolean) {
  if (organizationOrigin(origin) !== origin) throw new Error('Invalid organization');
  if (isElectron) return window.electron.openOrganization(origin, setup);
  window.open(origin + '/organization' + (setup ? '#setup' : ''), '_blank', 'noopener,noreferrer');
}

export async function openExternal(url: string): Promise<void> {
  if (!isElectron) {
    window.open(url, '_blank');
    return;
  }
  return window.electron.openExternal(url);
}

export async function openPath(filePath: string): Promise<{ error: string | null }> {
  if (!isElectron) {
    window.open(filePath, '_blank');
    return { error: null };
  }
  return window.electron.openPath(filePath);
}

export async function writeClipboardText(text: string): Promise<void> {
  if (!isElectron) {
    if (!navigator.clipboard?.writeText) {
      throw new Error('Clipboard write is unavailable');
    }
    await navigator.clipboard.writeText(text);
    return;
  }

  const response = await window.electron.writeClipboardText(text);
  if (!response.success) {
    throw new Error(response.error || 'Failed to write text to clipboard');
  }
}

export async function openFolderDialog(): Promise<{
  canceled: boolean;
  filePaths: string[];
}> {
  if (!isElectron) {
    return browserOpenFolderDialog();
  }
  return window.electron.openFolderDialog();
}

export async function openPathDialog(options?: {
  type?: 'file' | 'folder' | 'both';
  defaultPath?: string;
  title?: string;
}): Promise<{
  canceled: boolean;
  filePaths: string[];
}> {
  if (!isElectron) {
    // Fall back to folder dialog in browser mode
    return browserOpenFolderDialog();
  }
  return window.electron.openPathDialog(options);
}

export async function savePathDialog(options?: {
  defaultPath?: string;
  title?: string;
  buttonLabel?: string;
  filters?: Array<{
    name: string;
    extensions: string[];
  }>;
}): Promise<{
  canceled: boolean;
  filePath?: string;
}> {
  if (!isElectron) {
    throw new Error('Save path dialog is unavailable outside Electron');
  }

  return window.electron.savePathDialog(options);
}

export async function showItemInFolder(path: string): Promise<void> {
  if (!isElectron) {
    if (isRemoteWorkstationHost()) {
      throw new Error('Native file-manager actions are unavailable for a remote Workstation host.');
    }
    await shell.revealInFinder(path);
    return;
  }
  return window.electron.showItemInFolder(path);
}

export async function showItemsInFolder(paths: string[]): Promise<void> {
  if (paths.length === 0) {
    return;
  }

  if (!isElectron) {
    await shell.revealInFinder(paths[0]);
    return;
  }

  return window.electron.showItemsInFolder(paths);
}

export function getPathForFile(file: File): string {
  if (!isElectronRuntime()) {
    return '';
  }
  return window.electron.getPathForFile(file) ?? '';
}

export function pathBasename(filePath: string): string {
  if (!filePath) return '';
  if (isElectronRuntime()) {
    return window.electron.pathBasename(filePath);
  }
  const segments = filePath.split(/[\\/]/);
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i]) return segments[i];
  }
  return filePath;
}

export function pathDirname(filePath: string): string {
  if (!filePath) return '';
  if (isElectronRuntime()) {
    return window.electron.pathDirname(filePath);
  }
  const segments = filePath.split(/[\\/]/);
  while (segments.length > 0 && segments[segments.length - 1] === '') {
    segments.pop();
  }
  if (segments.length === 0) return filePath;
  segments.pop();
  if (segments.length === 0) return '';
  return segments.join('/');
}

export function pathSplit(filePath: string): string[] {
  if (!filePath) return [];
  if (isElectronRuntime()) {
    return filePath.split(window.electron.pathSep).filter(Boolean);
  }
  // Browser fallback: handle both separators
  return filePath.split(/[\\/]/).filter(Boolean);
}

export function isAbsolutePath(filePath: string): boolean {
  if (!filePath) return false;
  if (isElectronRuntime()) {
    return window.electron.pathIsAbsolute(filePath);
  }
  // Browser fallback
  if (filePath.startsWith('/')) return true;
  if (/^[A-Za-z]:[\\/]/.test(filePath)) return true;
  return false;
}

export function pathNormalize(filePath: string): string {
  if (!filePath) return '';
  if (isElectronRuntime()) {
    return window.electron.pathNormalize(filePath);
  }
  if (/^[A-Za-z]:[\\/]/.test(filePath)) {
    const drive = filePath.slice(0, 2);
    const rest = filePath.slice(2).replace(/[\\/]+/g, '\\');
    return `${drive}${rest}`;
  }
  if (filePath.startsWith('\\\\') || filePath.startsWith('//')) {
    const trimmed = filePath.replace(/^[\\/]+/, '').replace(/[\\/]+/g, '\\');
    return `\\\\${trimmed}`;
  }
  const normalized = filePath.replace(/\/+/g, '/');
  if (normalized === '/') return normalized;
  return normalized.replace(/\/$/, '');
}

function getPathRoot(input: string): string {
  if (!input) return '';
  if (input.startsWith('\\\\') || input.startsWith('//')) return '\\\\';
  if (input.startsWith('/')) return '/';

  const drive = input.slice(0, 2);
  if (drive.length === 2 && drive[1] === ':') {
    return drive;
  }

  return '';
}

function stripRootSegments(segments: string[], root: string): string[] {
  if (root.length === 2 && root[1] === ':' && segments.length > 0) {
    const first = segments[0];
    if (first.length === 2 && first[1] === ':' && first.toLowerCase() === root.toLowerCase()) {
      return segments.slice(1);
    }
  }
  return segments;
}

function joinNormalizedSegments(root: string, segments: string[]): string {
  const normalized: string[] = [];
  const isAbsoluteRoot = root === '/' || root === '\\\\' || (root.length === 2 && root[1] === ':');

  for (const segment of segments) {
    if (!segment || segment === '.') continue;

    if (segment === '..') {
      if (normalized.length > 0 && normalized[normalized.length - 1] !== '..') {
        normalized.pop();
        continue;
      }
      if (!isAbsoluteRoot) {
        normalized.push(segment);
      }
      continue;
    }

    normalized.push(segment);
  }

  if (root === '/') {
    return normalized.length === 0 ? '/' : pathJoin('/', ...normalized);
  }

  if (root === '\\\\') {
    if (normalized.length === 0) return '\\\\';
    return `\\\\${normalized.join('\\')}`;
  }

  if (root.length === 2 && root[1] === ':') {
    if (normalized.length === 0) return `${root}\\`;
    return `${root}\\${normalized.join('\\')}`;
  }

  if (normalized.length === 0) return '';
  return pathJoin(...normalized);
}

export function pathResolve(fromPath: string, toPath: string): string {
  if (isElectronRuntime()) {
    return window.electron.pathResolve(fromPath, toPath);
  }

  if (!fromPath) return pathNormalize(toPath);
  if (!toPath) return pathNormalize(fromPath);

  if (isAbsolutePath(toPath) || toPath.startsWith('\\\\') || toPath.startsWith('//')) {
    return pathNormalize(toPath);
  }

  const root = getPathRoot(fromPath);
  const fromSegments = stripRootSegments(pathSplit(fromPath), root);
  const toSegments = pathSplit(toPath);

  return joinNormalizedSegments(root, [...fromSegments, ...toSegments]);
}

export function pathRelative(fromPath: string, toPath: string): string {
  if (!toPath) return '';
  if (isElectronRuntime()) {
    return window.electron.pathRelative(fromPath, toPath);
  }
  if (!fromPath) {
    return pathNormalize(toPath);
  }

  const normalizedFrom = pathNormalize(fromPath);
  const normalizedTo = pathNormalize(toPath);
  const fromRoot = getPathRoot(normalizedFrom);
  const toRoot = getPathRoot(normalizedTo);
  const rootsMatch = fromRoot.length === 2
    && fromRoot[1] === ':'
    && toRoot.length === 2
    && toRoot[1] === ':'
    ? fromRoot.toLowerCase() === toRoot.toLowerCase()
    : fromRoot === toRoot;

  if (!rootsMatch) {
    return normalizedTo;
  }

  const fromSegments = stripRootSegments(pathSplit(normalizedFrom), fromRoot);
  const toSegments = stripRootSegments(pathSplit(normalizedTo), toRoot);
  let sharedLength = 0;

  while (sharedLength < fromSegments.length && sharedLength < toSegments.length) {
    const fromSegment = fromSegments[sharedLength] ?? '';
    const toSegment = toSegments[sharedLength] ?? '';
    const segmentsMatch = fromRoot === '\\\\' || (fromRoot.length === 2 && fromRoot[1] === ':')
      ? fromSegment.toLowerCase() === toSegment.toLowerCase()
      : fromSegment === toSegment;

    if (!segmentsMatch) {
      break;
    }
    sharedLength += 1;
  }

  const parents = Array.from({ length: fromSegments.length - sharedLength }, () => '..');
  const relativeSegments = [...parents, ...toSegments.slice(sharedLength)];
  if (relativeSegments.length === 0) {
    return '';
  }

  const separator = fromRoot === '\\\\'
    || (fromRoot.length === 2 && fromRoot[1] === ':')
    || normalizedFrom.includes('\\')
    || normalizedTo.includes('\\')
    ? '\\'
    : '/';

  return relativeSegments.join(separator);
}

// NOTE(victor): Windows paths use backslashes; normalize via Node's path.normalize before comparison
export function pathStartsWith(filePath: string, prefix: string): boolean {
  if (isElectronRuntime()) {
    const normalized = window.electron.pathNormalize(filePath);
    const normalizedPrefix = window.electron.pathNormalize(prefix);
    return normalized.startsWith(normalizedPrefix + window.electron.pathSep);
  }
  const normalized = filePath.replace(/\\/g, '/');
  const normalizedPrefix = prefix.replace(/\\/g, '/');
  return normalized.startsWith(normalizedPrefix + '/');
}

export function pathStripPrefix(filePath: string, prefix: string): string {
  if (isElectronRuntime()) {
    const normalized = window.electron.pathNormalize(filePath);
    const normalizedPrefix = window.electron.pathNormalize(prefix);
    return normalized.slice(normalizedPrefix.length + 1);
  }
  const normalized = filePath.replace(/\\/g, '/');
  const normalizedPrefix = prefix.replace(/\\/g, '/');
  return normalized.slice(normalizedPrefix.length + 1);
}

// NOTE(victor): Checks if two paths refer to the same file, handling absolute
// vs relative paths (one may be a suffix of the other).
export function pathsMatch(a: string, b: string): boolean {
  if (isElectronRuntime()) {
    const na = window.electron.pathNormalize(a);
    const nb = window.electron.pathNormalize(b);
    const sep = window.electron.pathSep;
    return na === nb || na.endsWith(sep + nb) || nb.endsWith(sep + na);
  }
  const na = a.replace(/[\\/]+/g, '/').replace(/\/$/, '');
  const nb = b.replace(/[\\/]+/g, '/').replace(/\/$/, '');
  return na === nb || na.endsWith('/' + nb) || nb.endsWith('/' + na);
}

function encodeFileUriPath(filePath: string): string {
  return encodeURI(filePath)
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F');
}

export function filePathToUri(filePath: string): string {
  if (!filePath) return 'file://';
  if (isElectronRuntime()) {
    return window.electron.pathToFileURL(filePath);
  }

  const normalized = pathNormalize(filePath);
  if (normalized.startsWith('\\\\')) {
    const trimmed = normalized.slice(2).replace(/\\/g, '/');
    return `file://${encodeFileUriPath(trimmed)}`;
  }

  const slashPath = normalized.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(slashPath)) {
    return `file:///${encodeFileUriPath(slashPath)}`;
  }
  return `file://${encodeFileUriPath(slashPath)}`;
}

export function pathJoin(...segments: string[]): string {
  if (isElectronRuntime()) {
    return window.electron.pathJoin(...segments);
  }
  // Browser fallback: simple join with forward slashes
  return segments
    .filter(s => s)
    .join('/')
    .replace(/\/+/g, '/');
}

/**
 * Show a generic context menu with the given items.
 * Returns the action string of the clicked item, or null if dismissed.
 * Works in both Electron (native menu) and browser (shadcn menu) modes.
 *
 * `menu` is an optional telemetry label used to distinguish call sites
 * (e.g. "file_tree", "chat_message", "thread_list"). It is not rendered.
 */
export async function showContextMenu(
  items: ContextMenuItem[],
  menu?: string,
): Promise<string | null> {
  // In test mode, use browser-style HTML menu (which Playwright can interact with)
  // instead of native Electron menu (which Playwright cannot)
  const useHtmlMenu = !isElectron || (window as any).__TEST_USE_HTML_CONTEXT_MENU;

  const action = useHtmlMenu
    ? await browserShowContextMenu(items)
    : (await window.electron.showContextMenu({ items })).action;

  if (action) {
    // Import lazily to avoid a cycle (telemetry imports from @/ipc).
    import('./utils/telemetry')
      .then(({ trackContextMenuAction }) =>
        trackContextMenuAction({ menu: menu ?? 'unknown', action }),
      )
      .catch(() => {});
  }

  return action;
}

/**
 * Show a native select dropdown at the specified position.
 * Returns the selected value, or null if dismissed.
 * Works in both Electron (native menu) and browser (custom dropdown) modes.
 */
export async function showSelect(
  items: SelectItem[],
  currentValue: string | undefined,
  x: number,
  y: number
): Promise<string | null> {
  if (!isElectron) {
    return browserShowSelect(items, currentValue, x, y);
  }
  const result = await window.electron.showSelect({ items, currentValue, x, y });
  return result.value;
}

export function macTitlebarClicked(): void {
  if (!isElectron) return;
  window.electron.macTitlebarClicked();
}

export function signalRendererReady(): void {
  if (!isElectron) return;
  window.electron.rendererReady();
}

export async function shutdown(): Promise<{ success: boolean }> {
  if (!isElectron) {
    return { success: true };
  }
  return window.electron.shutdown();
}
