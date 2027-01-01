import { isNativeLocal } from '../shared/nativeLocal';
import type { JsonValue } from './handlers/codex-generated-types/serde_json/JsonValue';
import { isDeepStrictEqual } from 'node:util';
import type { Profile } from '../shared/types/profile';
import type { ModelConfig, TerminalConfig } from '../shared/types/model';
import { MODEL_OPTIONS } from '../shared/types/model';
import {
  API_PROVIDER_MODEL_DEFAULTS,
  getDefaultApiProviderModelId,
  LOCAL_MODEL_DEFAULTS,
} from '../shared/types/modelDefaults';
import {
  BUILTIN_PROVIDERS,
  BUILTIN_PROVIDER_IDS,
  getApiEndpointKind,
  getApiEnvKeyTypeForBaseURL,
  getBuiltinProviderDefaults,
  isDeepSeekApiBaseURL,
  type Provider,
} from '../shared/types/provider';
import { isBuiltinProfile } from '../shared/types/profile';
import { isRetiredEndpoint, isRetiredModel, isRetiredProfileId, isRetiredProvider, type RetiredSelections } from '../shared/retiredModels';
import { inferProfileIdFromEndpoint } from '../src/lib/codex/profile-options';
import { getCodexClient } from './utils/codexServiceBridge';

const MODEL_CONFIG_SECTION_KEY = 'interpreter_app';
const MODEL_CONFIG_STORAGE_VERSION = 1;
const REMOVED_PROVIDER_TYPES = new Set(['acp', 'claude-oauth']);
// Keep the read version out of serialized settings and renderer responses.
// The generation also covers same-value commits (unchanged OIX version).
type ModelRevision = {
  generation: number;
  version: string;
  filePath: string;
  root: Record<string, unknown>;
};
const revisions = new WeakMap<object, ModelRevision>();
let generation = 0;
let inMemoryModelConfigState: ModelConfigState | null = null;

export class ModelConfigChanged extends Error {
  constructor() {
    super('Model settings changed. Reload the current settings and try again.');
  }
}

async function readRevision(): Promise<ModelRevision> {
  const started = generation;
  const response = await getCodexClient().configRead({ includeLayers: true });
  if (started !== generation) throw new ModelConfigChanged();
  const user = response.layers?.find(layer => layer.name.type === 'user');
  if (!user || user.name.type !== 'user' || !user.version || !isRecord(user.config)) {
    throw new Error('Could not verify the current model settings. Try again.');
  }
  return { generation, version: user.version, filePath: user.name.file, root: structuredClone(user.config) };
}

export function isModelSnapshot(config: object): boolean {
  return revisions.has(config);
}

export async function assertCurrentModelConfig(state: ModelConfigState): Promise<void> {
  const expected = revisions.get(state);
  if (!expected || !isDeepStrictEqual(expected, await readRevision())) throw new ModelConfigChanged();
}

export type ModelConfigState = {
  profiles: Profile[];
  providers: Record<string, Provider>;
  retiredSelections?: RetiredSelections;
  defaultProfileId: string | null;
  fastProfileId: string | null;
};

export interface LoadedModelConfigState {
  retirementPending: boolean;
  state: ModelConfigState;
  issues: string[];
  filePath: string | null;
  authCredentialsMissing: boolean;
}

// Recovery has no live provider model list; do not let a stale bundled catalog
// silently replace the shared OpenAI preset with its first legacy entry.
const DEFAULT_OPENAI_API_MODEL = API_PROVIDER_MODEL_DEFAULTS.openai;
const DEFAULT_GROQ_API_MODEL = getDefaultApiProviderModelId('groq', MODEL_OPTIONS.groq);
const DEFAULT_OPENROUTER_API_MODEL = getDefaultApiProviderModelId('openrouter', MODEL_OPTIONS.openrouter);

function createBuiltinProviderRecord(): Record<string, Provider> {
  return Object.fromEntries(BUILTIN_PROVIDERS.map((provider) => [provider.id, { ...provider }])) as Record<string, Provider>;
}

export function createDefaultModelConfigState(): ModelConfigState {
  return {
    profiles: [],
    providers: createBuiltinProviderRecord(),
    defaultProfileId: null,
    fastProfileId: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProfileRecord(value: unknown): value is Profile {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.name === 'string'
    && typeof value.modelId === 'string'
    && typeof value.provider === 'string'
    && typeof value.isBuiltin === 'boolean';
}

function isProviderRecord(value: unknown): value is Provider {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.name === 'string'
    && typeof value.type === 'string'
    && typeof value.createdAt === 'number'
    && typeof value.updatedAt === 'number';
}

function cloneModelConfigState(state: ModelConfigState): ModelConfigState {
  const providers = {} as Record<string, Provider>;
  for (const [id, provider] of Object.entries(state.providers)) {
    providers[id] = (provider && typeof provider === 'object'
      ? { ...provider }
      : provider) as Provider;
  }

  return {
    profiles: state.profiles.map((profile) => ({ ...profile })),
    providers,
    ...(state.retiredSelections && { retiredSelections: { ...state.retiredSelections } }),
    defaultProfileId: state.defaultProfileId,
    fastProfileId: state.fastProfileId,
  };
}

export function clearInMemoryModelConfigState(): void {
  generation++;
  inMemoryModelConfigState = null;
}

function trimToUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeHttpUrl(value: unknown): string | undefined {
  const trimmed = trimToUndefined(value);
  if (!trimmed) {
    return undefined;
  }

  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? trimmed
      : undefined;
  } catch {
    return undefined;
  }
}

function isLoopbackHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '0.0.0.0' || hostname === '::1' || hostname === '[::1]') {
    return true;
  }

  const parts = hostname.split('.');
  if (parts.length !== 4) {
    return false;
  }

  return Number(parts[0]) === 127 && parts.every((part) => {
    const value = Number(part);
    return Number.isInteger(value) && value >= 0 && value <= 255;
  });
}

function detectLocalRuntime(baseURL: string | undefined): 'ollama' | 'lmstudio' | null {
  if (!baseURL) {
    return null;
  }

  try {
    const url = new URL(baseURL);
    if (!isLoopbackHost(url.hostname.toLowerCase().replace(/\.$/, ''))) {
      return null;
    }
    if (url.port === '1234') {
      return 'lmstudio';
    }
    if (url.port === '11434') {
      return 'ollama';
    }
  } catch {
    return null;
  }

  return null;
}

/*
 * NOTE(victor): Legacy local profiles from older config writes can store the
 * Ollama/LM Studio server root (`http://localhost:11434` or
 * `http://localhost:1234`) instead of the OpenAI-compatible `/v1` API root.
 * The runtime later appends `/responses`, so leaving those roots unchanged
 * produces `/responses` requests and 404s. Treat only empty/root paths as
 * repairable legacy values; custom paths are preserved as explicit user input.
 */
function normalizeLocalRuntimeBaseURL(baseURL: string | undefined): string | undefined {
  if (!baseURL) {
    return undefined;
  }

  try {
    const url = new URL(baseURL);
    if (url.pathname === '' || url.pathname === '/') {
      url.pathname = '/v1';
      return url.toString();
    }
  } catch {
    return baseURL;
  }

  return baseURL;
}

function repairApiModelId(modelId: string | undefined, baseURL: string): string | null {
  const trimmedModelId = trimToUndefined(modelId);
  // OIX is the model-catalog authority. Preserve every non-empty model id it
  // returns, including ids newer than Workstation's generated fallback catalog.
  if (trimmedModelId) {
    return trimmedModelId;
  }
  const endpointKind = getApiEndpointKind(baseURL);

  if (endpointKind === 'openai') {
    return DEFAULT_OPENAI_API_MODEL;
  }

  if (endpointKind === 'groq') {
    return DEFAULT_GROQ_API_MODEL;
  }

  if (endpointKind === 'openrouter') {
    return DEFAULT_OPENROUTER_API_MODEL;
  }

  if (endpointKind === 'deepseek') {
    return MODEL_OPTIONS.deepseek[0]?.id ?? null;
  }

  return null;
}

function isApiModelValid(modelId: string | undefined, baseURL: string): boolean {
  const trimmedModelId = trimToUndefined(modelId);
  if (!trimmedModelId) {
    return false;
  }
  return repairApiModelId(trimmedModelId, baseURL) === trimmedModelId;
}

function getRecoveryEnvironmentKey(baseURL: string | undefined): string | undefined {
  const key = (() => {
    switch (getApiEnvKeyTypeForBaseURL(baseURL)) {
      case 'openai':
        return 'OPENAI_API_KEY';
      case 'openrouter':
        return 'OPENROUTER_API_KEY';
      case 'groq':
        return 'GROQ_API_KEY';
      case 'deepseek':
        return 'DEEPSEEK_API_KEY';
      default:
        return undefined;
    }
  })();
  return key && trimToUndefined(process.env[key]) ? key : undefined;
}

function requiresApiKeyForRecovery(baseURL: string | undefined): boolean {
  return inferProfileIdFromEndpoint(baseURL ?? '') !== 'custom';
}

function isNestedModelValid(model: ModelConfig | undefined, providers: Record<string, Provider>): boolean {
  if (!model) {
    return true;
  }

  const referencedProvider = model.providerId ? providers[model.providerId] : undefined;
  const providerType = referencedProvider?.type ?? model.provider;

  switch (providerType) {
    case 'openai-oauth':
      return Boolean(trimToUndefined(model.modelId));
    case 'local': {
      const modelId = trimToUndefined(model.modelId);
      const baseURL = normalizeHttpUrl(model.baseURL ?? referencedProvider?.baseURL);
      if (!modelId || !baseURL) {
        return false;
      }

      return normalizeLocalRuntimeBaseURL(baseURL) === baseURL;
    }
    case 'api': {
      const baseURL = normalizeHttpUrl(model.baseURL ?? referencedProvider?.baseURL);
      const apiKey = trimToUndefined(model.apiKey ?? referencedProvider?.apiKey);
      const environmentKey = trimToUndefined(model.environmentKey);
      return Boolean(
        baseURL
        && isApiModelValid(model.modelId, baseURL)
        && (!requiresApiKeyForRecovery(baseURL) || apiKey || environmentKey)
      );
    }
    default:
      return false;
  }
}

function isProfileValid(profile: Profile, providers: Record<string, Provider>): boolean {
  const referencedProvider = profile.providerId ? providers[profile.providerId] : undefined;

  switch (profile.provider) {
    case 'openai-oauth':
      return Boolean(trimToUndefined(profile.modelId));
    case 'local': {
      const modelId = trimToUndefined(profile.modelId);
      if (!modelId) {
        return false;
      }

      const baseURL = normalizeHttpUrl(profile.baseURL ?? referencedProvider?.baseURL);
      if (!baseURL) {
        return Boolean(profile.codexProfileId);
      }

      return normalizeLocalRuntimeBaseURL(baseURL) === baseURL;
    }
    case 'api': {
      const baseURL = normalizeHttpUrl(profile.baseURL ?? referencedProvider?.baseURL);
      const apiKey = trimToUndefined(profile.apiKey ?? referencedProvider?.apiKey);
      const environmentKey = trimToUndefined(profile.environmentKey);
      const hasValidDeepSeekRuntime = !isDeepSeekApiBaseURL(baseURL)
        || (profile.codexProfileId === 'deepseek'
          && ((profile.wireApi === 'chat' && profile.useResponsesApi === false)
            || (profile.wireApi === 'responses' && profile.useResponsesApi === true)));
      return Boolean(
        baseURL
        && isApiModelValid(profile.modelId, baseURL)
        && (!requiresApiKeyForRecovery(baseURL) || apiKey || environmentKey)
        && hasValidDeepSeekRuntime
      );
    }
    case 'agent':
      return profile.modelId === 'claude-code' || profile.modelId === 'codex';
    case 'terminal': {
      const terminalConfig = profile.providerConfig as TerminalConfig | undefined;
      return Boolean(trimToUndefined(terminalConfig?.command) && trimToUndefined(profile.modelId));
    }
    default:
      return false;
  }
}

function stripUndefinedDeep<T>(value: T): T {
  if (value === undefined || value === null) {
    return value;
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function repairNestedModel(
  model: ModelConfig | undefined,
  providers: Record<string, Provider>,
): ModelConfig | undefined {
  if (!model) {
    return undefined;
  }

  const referencedProvider = model.providerId ? providers[model.providerId] : undefined;
  const providerType = referencedProvider?.type ?? model.provider;

  switch (providerType) {
    case 'openai-oauth': {
      const modelId = trimToUndefined(model.modelId);
      if (!modelId) {
        return undefined;
      }
      return {
        provider: 'openai-oauth',
        providerId: BUILTIN_PROVIDER_IDS.OPENAI_OAUTH,
        modelId,
      };
    }
    case 'local': {
      const baseURL = normalizeLocalRuntimeBaseURL(
        normalizeHttpUrl(model.baseURL ?? referencedProvider?.baseURL),
      );
      const modelId = trimToUndefined(model.modelId);
      if (!baseURL || !modelId) {
        return undefined;
      }
      return {
        provider: 'local',
        providerId: BUILTIN_PROVIDER_IDS.LOCAL,
        modelId,
        baseURL,
        apiKey: trimToUndefined(model.apiKey ?? referencedProvider?.apiKey),
      };
    }
    case 'api': {
      const baseURL = normalizeHttpUrl(model.baseURL ?? referencedProvider?.baseURL);
      const apiKey = trimToUndefined(model.apiKey ?? referencedProvider?.apiKey);
      const environmentKey = trimToUndefined(model.environmentKey)
        ?? (!apiKey ? getRecoveryEnvironmentKey(baseURL) : undefined);
      if (!baseURL || (requiresApiKeyForRecovery(baseURL) && !apiKey && !environmentKey)) {
        return undefined;
      }

      const repairedModelId = repairApiModelId(model.modelId, baseURL);
      if (!repairedModelId) {
        return undefined;
      }

      return {
        provider: 'api',
        ...(referencedProvider ? { providerId: referencedProvider.id } : {}),
        modelId: repairedModelId,
        baseURL,
        apiKey,
        environmentKey,
        apiFormat: 'openai',
      };
    }
    default:
      return undefined;
  }
}

function repairTerminalProfile(profile: Profile, referencedProvider: Provider | undefined): Profile {
  const terminalId = profile.modelId?.trim() === 'codex' ? 'codex' : 'claude-code';
  const existingConfig = profile.providerConfig as TerminalConfig | undefined;
  const providerCommand = trimToUndefined(referencedProvider?.terminal?.command);
  const command = trimToUndefined(existingConfig?.command)
    ?? providerCommand
    ?? (terminalId === 'codex' ? 'codex' : 'claude');

  return {
    ...profile,
    provider: 'terminal',
    providerId: undefined,
    modelId: terminalId,
    apiKey: undefined,
    baseURL: undefined,
    apiFormat: undefined,
    codexProfileId: undefined,
    wireApi: undefined,
    useResponsesApi: undefined,
    providerConfig: {
      id: terminalId,
      command,
      icon: terminalId === 'codex' ? 'openai' : 'claude',
      richInput: existingConfig?.richInput ?? true,
      hideInput: existingConfig?.hideInput ?? true,
      inputMarker: trimToUndefined(existingConfig?.inputMarker),
      titleMarker: trimToUndefined(existingConfig?.titleMarker),
    },
  };
}

function repairProfile(profile: Profile, providers: Record<string, Provider>): Profile | null {
  const referencedProvider = profile.providerId ? providers[profile.providerId] : undefined;
  const providerType = referencedProvider?.type ?? profile.provider;

  switch (providerType) {
    case 'openai-oauth': {
      const modelId = trimToUndefined(profile.modelId);
      if (!modelId) {
        return null;
      }
      return {
        ...profile,
        provider: 'openai-oauth',
        providerId: BUILTIN_PROVIDER_IDS.OPENAI_OAUTH,
        modelId,
        apiKey: undefined,
        baseURL: undefined,
        apiFormat: undefined,
        codexProfileId: undefined,
        providerConfig: undefined,
        wireApi: undefined,
        useResponsesApi: undefined,
      };
    }
    case 'local': {
      const candidateBaseURL = normalizeLocalRuntimeBaseURL(
        normalizeHttpUrl(profile.baseURL ?? referencedProvider?.baseURL),
      );
      const runtime = profile.codexProfileId === 'lmstudio' || detectLocalRuntime(candidateBaseURL) === 'lmstudio'
        ? 'lmstudio'
        : 'ollama';
      const baseURL = candidateBaseURL
        ?? (runtime === 'lmstudio' ? 'http://localhost:1234/v1' : 'http://localhost:11434/v1');

      return {
        ...profile,
        provider: 'local',
        providerId: BUILTIN_PROVIDER_IDS.LOCAL,
        modelId: trimToUndefined(profile.modelId) ?? LOCAL_MODEL_DEFAULTS[runtime],
        baseURL,
        apiKey: trimToUndefined(profile.apiKey ?? referencedProvider?.apiKey),
        apiFormat: undefined,
        codexProfileId: runtime,
        providerConfig: undefined,
        // Preserve an explicit local wireApi override; absence means the runtime
        // applies the preset default (Ollama chat, LM Studio chat).
        wireApi: profile.wireApi,
        useResponsesApi: profile.useResponsesApi,
      };
    }
    case 'api': {
      const baseURL = normalizeHttpUrl(profile.baseURL ?? referencedProvider?.baseURL);
      const apiKey = trimToUndefined(profile.apiKey ?? referencedProvider?.apiKey);
      const environmentKey = trimToUndefined(profile.environmentKey)
        ?? (!apiKey ? getRecoveryEnvironmentKey(baseURL) : undefined);
      if (!baseURL) {
        return null;
      }
      if (requiresApiKeyForRecovery(baseURL) && !apiKey && !environmentKey) {
        return null;
      }

      const repairedModelId = repairApiModelId(profile.modelId, baseURL);
      if (!repairedModelId) {
        return null;
      }

      const codexProfileId = inferProfileIdFromEndpoint(baseURL);

      return {
        ...profile,
        provider: 'api',
        ...(referencedProvider ? { providerId: referencedProvider.id } : { providerId: undefined }),
        modelId: repairedModelId,
        baseURL,
        apiKey,
        environmentKey,
        apiFormat: 'openai',
        codexProfileId,
        providerConfig: undefined,
        wireApi: profile.wireApi === 'chat'
          ? 'chat'
          : profile.wireApi === 'responses'
            ? 'responses'
            : codexProfileId === 'deepseek' ? 'chat' : 'responses',
        useResponsesApi: profile.wireApi === 'responses'
          || (profile.wireApi !== 'chat' && codexProfileId !== 'deepseek'),
      };
    }
    case 'agent': {
      return {
        ...profile,
        provider: 'agent',
        providerId: BUILTIN_PROVIDER_IDS.AGENT,
        modelId: profile.modelId?.trim() === 'codex' ? 'codex' : 'claude-code',
        apiKey: undefined,
        baseURL: undefined,
        apiFormat: undefined,
        codexProfileId: undefined,
        providerConfig: undefined,
        wireApi: undefined,
        useResponsesApi: undefined,
      };
    }
    case 'terminal':
      return repairTerminalProfile(profile, referencedProvider);
    default:
      return null;
  }
}

export function hasLegacyModelConfigFields(config: {
  profiles?: Profile[];
  providers?: Record<string, Provider>;
  retiredSelections?: RetiredSelections;
  defaultProfileId?: string;
  fastProfileId?: string;
}): boolean {
  return config.retiredSelections !== undefined
    || config.profiles !== undefined
    || config.providers !== undefined
    || config.defaultProfileId !== undefined
    || config.fastProfileId !== undefined;
}

export function extractModelConfigState(config: {
  profiles?: Profile[];
  providers?: Record<string, Provider>;
  retiredSelections?: RetiredSelections;
  defaultProfileId?: string;
  fastProfileId?: string;
}): ModelConfigState {
  const providers = {} as Record<string, Provider>;
  for (const [id, provider] of Object.entries(config.providers ?? createBuiltinProviderRecord())) {
    providers[id] = (provider && typeof provider === 'object'
      ? { ...provider }
      : provider) as Provider;
  }

  return {
    profiles: (config.profiles ?? []).map((profile) => ({ ...profile })),
    providers,
    ...(config.retiredSelections && { retiredSelections: { ...config.retiredSelections } }),
    defaultProfileId: config.defaultProfileId ?? null,
    fastProfileId: config.fastProfileId ?? null,
  };
}

export function stripLegacyModelConfigFields<T extends {
  profiles?: Profile[];
  providers?: Record<string, Provider>;
  retiredSelections?: RetiredSelections;
  defaultProfileId?: string;
  fastProfileId?: string;
}>(config: T): T {
  const next = { ...config };
  delete next.profiles;
  delete next.providers;
  delete next.retiredSelections;
  delete next.defaultProfileId;
  delete next.fastProfileId;
  return next;
}

export function mergeModelConfigState<T extends Record<string, unknown>>(
  config: T,
  state: ModelConfigState,
): T & {
  profiles: Profile[];
  providers: Record<string, Provider>;
  retiredSelections?: RetiredSelections;
  defaultProfileId?: string;
  fastProfileId?: string;
} {
  const merged = {
    ...stripLegacyModelConfigFields(config),
    profiles: state.profiles,
    providers: state.providers,
    ...(state.retiredSelections && { retiredSelections: state.retiredSelections }),
    ...(state.defaultProfileId ? { defaultProfileId: state.defaultProfileId } : {}),
    ...(state.fastProfileId ? { fastProfileId: state.fastProfileId } : {}),
  };
  const revision = revisions.get(state);
  if (revision) revisions.set(merged, revision);
  return merged;
}

export function repairModelConfigState(state: ModelConfigState, issues?: string[]): boolean {
  const addIssue = (message: string): void => {
    if (issues) {
      issues.push(message);
    }
  };

  let modified = false;

  if (!Array.isArray(state.profiles)) {
    state.profiles = [];
    modified = true;
    addIssue('Cleared a malformed profile list.');
  }

  if (!isRecord(state.providers)) {
    state.providers = {};
    modified = true;
    addIssue('Cleared a malformed provider store.');
  }

  // Apply on JSON migration, TOML reads and writes, and in-memory recovery.
  // Do not remove conversations or invent credentials for a replacement model.
  const ambiguous = new Set<string>();
  const retired = (model: ModelConfig, profileId?: string) => {
    const provider = model.providerId ? state.providers[model.providerId] : undefined;
    if (isRetiredEndpoint(model.baseURL) || (!model.baseURL && isRetiredEndpoint(provider?.baseURL))) return true;
    const retiredReference = isRetiredProvider(provider?.type)
      || (isRetiredProvider(model.providerId) && !provider);
    // Older editors could leave the previous provider reference on a direct profile.
    if (retiredReference && (model.provider === 'local' || model.provider === 'api') && model.baseURL) {
      // A saved remote URL plus a retired reference is ambiguous. Keep the
      // editable profile, but do not authorize it for a prior selection.
      if (!detectLocalRuntime(model.baseURL)) {
        if (!profileId) return true;
        ambiguous.add(profileId);
      }
      delete model.providerId;
      modified = true;
    }
    // A custom gateway may use the same model name. Keep its editable
    // settings, but never use that name to authorize a saved route.
    if (profileId && model.provider === 'api' && normalizeHttpUrl(model.baseURL ?? provider?.baseURL)
        && isRetiredModel({ modelId: model.modelId }) && !isRetiredModel({ ...model, modelId: '' })) {
      ambiguous.add(profileId);
      return false;
    }
    return isRetiredModel(model) || (retiredReference && model.providerId !== undefined);
  };
  const removed = new Set<string>();
  state.profiles = state.profiles.filter((profile) => {
    if (retired(profile, profile.id)) {
      removed.add(profile.id);
      modified = true;
      return false;
    }
    for (const key of ['fastModel', 'visionModel'] as const) {
      if (profile[key] && retired(profile[key])) {
        if (key === 'visionModel') profile.requiresVisionSelection = true;
        delete profile[key];
        modified = true;
      }
    }
    return true;
  });

  // An absent selection normally permits automatic recovery. Remember why it
  // is absent across saves, failed writes and subsequent unrelated repairs.
  for (const slot of ['default', 'fast'] as const) {
    const key = slot === 'default' ? 'defaultProfileId' : 'fastProfileId';
    const id = state[key];
    if (id && !removed.has(id) && !ambiguous.has(id) && state.profiles.some(profile => profile.id === id)) {
      if (state.retiredSelections?.[slot]) {
        delete state.retiredSelections[slot];
        if (!Object.keys(state.retiredSelections).length) delete state.retiredSelections;
        modified = true;
      }
    } else if ((removed.size || ambiguous.size || (id && isRetiredProfileId(id)))
        && (id || !state.retiredSelections?.[slot])) {
      state[key] = null;
      (state.retiredSelections ??= {})[slot] = true;
      modified = true;
    }
  }

  for (let i = 0; i < state.profiles.length; i++) {
    const profile = state.profiles[i];
    const shouldBeBuiltin = isBuiltinProfile(profile.id);
    if (profile.isBuiltin !== shouldBeBuiltin) {
      state.profiles[i] = { ...profile, isBuiltin: shouldBeBuiltin };
      modified = true;
      addIssue(`Normalized the builtin flag for profile "${profile.name}".`);
    }
  }

  for (let i = 0; i < state.profiles.length; i++) {
    const profile = state.profiles[i];
    if (!isBuiltinProfile(profile.id)) {
      const { permissions, disabledTools, maxSteps, maxSubagentDepth, ...cleanProfile } = profile as Profile & Record<string, unknown>;
      if (
        permissions !== undefined
        || disabledTools !== undefined
        || maxSteps !== undefined
        || maxSubagentDepth !== undefined
      ) {
        state.profiles[i] = cleanProfile as Profile;
        modified = true;
        addIssue(`Removed legacy per-profile settings from profile "${profile.name}".`);
      }
    }
  }

  for (const [providerId, provider] of Object.entries(state.providers)) {
    if (!provider || typeof provider !== 'object') {
      delete state.providers[providerId];
      modified = true;
      addIssue(`Removed malformed provider "${providerId}".`);
      continue;
    }

    const providerType = (provider as { type?: unknown }).type;
    const retiredProvider = isRetiredEndpoint(provider.baseURL)
      || (typeof providerType === 'string' && isRetiredProvider(providerType));
    if (retiredProvider || (typeof providerType === 'string' && REMOVED_PROVIDER_TYPES.has(providerType))) {
      delete state.providers[providerId];
      modified = true;
      if (!retiredProvider) addIssue(`Removed unsupported provider "${providerId}".`);
    }
  }

  for (const builtin of BUILTIN_PROVIDERS) {
    if (!state.providers[builtin.id] || !isDeepStrictEqual(state.providers[builtin.id], builtin)) {
      state.providers[builtin.id] = { ...builtin };
      modified = true;
      addIssue(`Restored builtin provider "${builtin.id}".`);
    }
  }

  if (
    state.defaultProfileId
    && !state.profiles.some((profile) => profile.id === state.defaultProfileId)
  ) {
    state.defaultProfileId = null;
    modified = true;
    addIssue('Cleared an invalid default profile selection.');
  }

  if (
    state.fastProfileId
    && !state.profiles.some((profile) => profile.id === state.fastProfileId)
  ) {
    state.fastProfileId = null;
    modified = true;
    addIssue('Cleared an invalid fast profile selection.');
  }

  return modified;
}

export function recoverLoadedModelConfigState(state: ModelConfigState, issues: string[]): boolean {
  const addIssue = (message: string): void => {
    issues.push(message);
  };

  const normalized = repairModelConfigState(state, issues);
  let modified = false;

  const repairedProfiles: Profile[] = [];
  for (const profile of state.profiles) {
    // Never repair an unavailable native choice into an endpoint-backed service.
    // Keep the saved identity visible. Selection and use require a fresh catalog match.
    const baseProfile = isNativeLocal(profile)
      || isProfileValid(profile, state.providers)
      ? profile
      : repairProfile(profile, state.providers);
    if (!baseProfile) {
      modified = true;
      addIssue(`Removed profile "${profile.name}" because it could not be repaired from the saved configuration.`);
      continue;
    }

    let nextProfile: Profile = baseProfile;

    const repairedVisionModel = isNestedModelValid(nextProfile.visionModel, state.providers)
      ? nextProfile.visionModel
      : repairNestedModel(nextProfile.visionModel, state.providers);
    const repairedFastModel = isNestedModelValid(nextProfile.fastModel, state.providers)
      ? nextProfile.fastModel
      : repairNestedModel(nextProfile.fastModel, state.providers);
    if (JSON.stringify(repairedVisionModel) !== JSON.stringify(nextProfile.visionModel)) {
      nextProfile = { ...nextProfile, visionModel: repairedVisionModel };
    }
    if (JSON.stringify(repairedFastModel) !== JSON.stringify(nextProfile.fastModel)) {
      nextProfile = { ...nextProfile, fastModel: repairedFastModel };
    }

    const sanitizedOriginalProfile = stripUndefinedDeep(profile);
    const sanitizedNextProfile = stripUndefinedDeep(nextProfile);
    if (JSON.stringify(sanitizedNextProfile) !== JSON.stringify(sanitizedOriginalProfile)) {
      modified = true;
      addIssue(`Repaired profile "${profile.name}" from the saved configuration.`);
      repairedProfiles.push(sanitizedNextProfile);
      continue;
    }

    repairedProfiles.push(profile);
  }
  state.profiles = repairedProfiles;

  // Neither structural repair nor a failed repair write can authorize another
  // profile. Keep intact selections, and require a choice for unresolved slots.
  for (const slot of ['default', 'fast'] as const) {
    const key = slot === 'default' ? 'defaultProfileId' : 'fastProfileId';
    if (state[key] && state.profiles.some(profile => profile.id === state[key])) continue;
    if (state[key] || modified || issues.length) {
      state[key] = null;
      (state.retiredSelections ??= {})[slot] = true;
      modified = true;
    }
  }

  return modified || normalized;
}

function parseModelConfigState(section: unknown, issues?: string[]): ModelConfigState {
  const state = createDefaultModelConfigState();
  if (!isRecord(section)) {
    return state;
  }

  if (Array.isArray(section.profiles)) {
    // A partial legacy record can fail structural validation before the
    // ordinary retirement pass sees it. Retain the reason for the missing ID.
    const validProfiles = section.profiles.filter(isProfileRecord).map((profile) => ({ ...profile }));
    if (section.profiles.some(profile => !isProfileRecord(profile) && isRecord(profile) && isRetiredModel(profile))) {
      state.retiredSelections = { default: true, fast: true };
      issues?.push('Removed an incomplete retired profile. Choose a provider in Settings > Models.');
    }
    if (validProfiles.length !== section.profiles.length && issues) {
      issues.push('Removed malformed profile entries from the saved configuration.');
    }
    state.profiles = validProfiles;
  } else if (section.profiles !== undefined && issues) {
    issues.push('Cleared a malformed profile list from the saved configuration.');
  }

  if (isRecord(section.providers)) {
    const providers: Record<string, Provider> = {};
    let invalidProvidersRemoved = false;
    for (const [id, provider] of Object.entries(section.providers)) {
      if (isProviderRecord(provider)) {
        providers[id] = { ...provider };
      } else {
        // Preserve only routing evidence until repair removes the alias and
        // its dependents. Dropping a malformed record here loses that link.
        if (isRecord(provider) && (isRetiredEndpoint(provider.baseURL)
          || (typeof provider.type === 'string' && isRetiredProvider(provider.type)))) {
          providers[id] = { id, name: '', type: 'hosted', createdAt: 0, updatedAt: 0 };
        }
        invalidProvidersRemoved = true;
      }
    }
    if (invalidProvidersRemoved && issues) {
      issues.push('Removed malformed provider entries from the saved configuration.');
    }
    state.providers = providers;
  } else if (section.providers !== undefined && issues) {
    issues.push('Cleared a malformed provider store from the saved configuration.');
  }

  if (isRecord(section.retired_selections)) {
    if (section.retired_selections.default === true) (state.retiredSelections ??= {}).default = true;
    if (section.retired_selections.fast === true) (state.retiredSelections ??= {}).fast = true;
  }
  if (typeof section.default_profile_id === 'string') {
    state.defaultProfileId = section.default_profile_id;
  } else if (section.default_profile_id !== undefined && issues) {
    issues.push('Cleared a malformed default profile selection from the saved configuration.');
  }

  if (typeof section.fast_profile_id === 'string') {
    state.fastProfileId = section.fast_profile_id;
  } else if (section.fast_profile_id !== undefined && issues) {
    issues.push('Cleared a malformed fast profile selection from the saved configuration.');
  }

  return state;
}

function omitNullishTomlValues(value: unknown): JsonValue {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== null && item !== undefined)
      .map((item) => omitNullishTomlValues(item));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== null && item !== undefined)
        .map(([key, item]) => [key, omitNullishTomlValues(item)]),
    ) as JsonValue;
  }
  return value as JsonValue;
}

function toTomlSection(state: ModelConfigState): Record<string, JsonValue> {
  const section: Record<string, JsonValue> = {
    storage_version: MODEL_CONFIG_STORAGE_VERSION,
    profiles: omitNullishTomlValues(state.profiles),
    providers: omitNullishTomlValues(state.providers),
  };

  if (state.retiredSelections) section.retired_selections = { ...state.retiredSelections };
  if (state.defaultProfileId) {
    section.default_profile_id = state.defaultProfileId;
  }

  if (state.fastProfileId) {
    section.fast_profile_id = state.fastProfileId;
  }

  return section;
}

export async function loadModelConfigState(): Promise<ModelConfigState> {
  return (await loadModelConfigStateWithIssues()).state;
}

export async function loadModelConfigStateWithIssues(): Promise<LoadedModelConfigState> {
  const revision = await readRevision();
  const { root, filePath } = revision;
  if (inMemoryModelConfigState && isDeepStrictEqual(revisions.get(inMemoryModelConfigState), revision)) {
    const state = cloneModelConfigState(inMemoryModelConfigState);
    revisions.set(state, revision);
    return { state, retirementPending: false, issues: [], filePath, authCredentialsMissing: false };
  }

  const issues: string[] = [];
  // Runtime provider tables are user-owned. Block retired routes at dispatch
  // without rewriting the selected entry or a similarly named custom endpoint.
  const state = parseModelConfigState(structuredClone(root[MODEL_CONFIG_SECTION_KEY]), issues);
  revisions.set(state, revision);
  // Retirement modifies the stored section without constituting damage.
  // Any independent repair issue still requires a private recovery copy.
  const retirementPending = recoverLoadedModelConfigState(state, issues) && issues.length === 0;
  const authCredentialsMissing = root.cli_auth_credentials_store !== 'file'
    || root.mcp_oauth_credentials_store !== 'file';
  return {
    state,
    retirementPending,
    issues,
    filePath,
    authCredentialsMissing,
  };
}

// NOTE(victor): On Windows, config.toml writes go through the Codex Rust
// app-server which uses atomic rename (tempfile::persist). Antivirus, search
// indexers, or concurrent reads can hold brief file handles that cause the
// rename to fail with EBUSY/EACCES. Retry with backoff matches the pattern
// used by sindresorhus/conf (via stubborn-fs: 200ms interval, 7.5s timeout)
// and Git's mingw_rename (retry on ERROR_ACCESS_DENIED).
const CONFIG_WRITE_MAX_RETRIES = 3;
const CONFIG_WRITE_RETRY_BASE_MS = 150;

const AUTH_FILE_CREDENTIALS_EDITS = [
  { keyPath: 'cli_auth_credentials_store', value: 'file' as JsonValue, mergeStrategy: 'upsert' as const },
  { keyPath: 'mcp_oauth_credentials_store', value: 'file' as JsonValue, mergeStrategy: 'upsert' as const },
];

export async function saveModelConfigState(
  state: ModelConfigState,
  options?: { readRecovery?: boolean; source?: object },
): Promise<void> {
  const nextState = cloneModelConfigState(state);
  repairModelConfigState(nextState);
  const section = toTomlSection(nextState);
  const baseline = revisions.get(options?.source ?? state) ?? await readRevision();
  const client = getCodexClient();
  const edits = [
    { keyPath: MODEL_CONFIG_SECTION_KEY, value: section, mergeStrategy: 'replace' as const },
    ...AUTH_FILE_CREDENTIALS_EDITS,
  ];

  for (let attempt = 0; ; attempt++) {
    if (generation !== baseline.generation) throw new ModelConfigChanged();
    let version: string;
    try {
      const receipt = await client.configBatchWrite({ expectedVersion: baseline.version, edits });
      version = receipt.version;
    } catch (error) {
      if (generation !== baseline.generation) throw new ModelConfigChanged();
      // A lost reply can follow a durable commit. Never undo a later writer,
      // or publish an unconfirmed edit as a successful in-memory selection.
      const current = await readRevision();
      if (!isDeepStrictEqual(current, baseline)) {
        if (current.filePath !== baseline.filePath || current.generation !== baseline.generation
          || !edits.every(edit => isDeepStrictEqual(current.root[edit.keyPath], edit.value))) {
          throw new ModelConfigChanged();
        }
        version = current.version;
      } else if (error instanceof Error && error.message.includes('failed to persist')
        && attempt < CONFIG_WRITE_MAX_RETRIES) {
        await new Promise(resolve => setTimeout(resolve, CONFIG_WRITE_RETRY_BASE_MS * (2 ** attempt)));
        continue;
      } else {
        if (options?.readRecovery) {
          revisions.set(nextState, baseline);
          inMemoryModelConfigState = nextState;
        }
        throw error;
      }
    }
    if (generation !== baseline.generation) throw new ModelConfigChanged();
    clearInMemoryModelConfigState();
    const root = { ...baseline.root, ...Object.fromEntries(edits.map(edit => [edit.keyPath, edit.value])) };
    const saved = { ...baseline, generation, version, root };
    revisions.set(state, saved);
    if (options?.source) revisions.set(options.source, saved);
    return;
  }
}

export function getBuiltinProvider(providerId: string): Provider | undefined {
  return getBuiltinProviderDefaults(providerId);
}
