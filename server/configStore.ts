import { isRetiredModel, RETIRED_MODEL_MESSAGE } from '../shared/retiredModels';
import { isDeepStrictEqual } from 'node:util';
import { isNativeLocal, matchesNativeLocal } from '../shared/nativeLocal';
import { unwatchFile, watchFile } from "node:fs";
import { localPreparation, type VerifiedSelection } from './utils/localPreparation';
import { observePrimarySelection } from './utils/primaryPreviewLease';
import { randomUUID } from "node:crypto";
import { access, copyFile, lstat, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join as pathJoin, resolve } from "node:path";
import Conf from 'conf';
import { primaryProject, setPrimaryProject } from './primaryProjects';
import { parse as parseToml, type TomlTable } from 'smol-toml';
import type { McpServerConfig, McpServerConnectionFailure } from "./tools/mcpTypes";
import type { Profile } from "../shared/types/profile";
import {
  BUILTIN_PROVIDERS,
  type Provider,
} from "../shared/types/provider";
import {
  getDefaultProfilesConfig,
  isBuiltinProfile,
  getBuiltinProfileDefaults,
} from "../shared/types/profile";
import { isValidPrimaryColor, PRIMARY_COLOR_IDS } from "../shared/types/colors";
import {
  DEFAULT_TTS_SETTINGS,
  getTtsModelById,
  TTS_PROVIDERS,
  type TtsSettings,
} from "../shared/types/tts";
import {
  STT_BACKENDS,
  DEFAULT_STT_SETTINGS,
  STT_MAX_FAST_SENTENCE_TIMEOUT_MS,
  STT_MAX_PREVIEW_BEFORE_SEND_MS,
  STT_MAX_SILENCE_TIMEOUT_MS,
  STT_MIN_FAST_SENTENCE_TIMEOUT_MS,
  STT_MIN_PREVIEW_BEFORE_SEND_MS,
  STT_MIN_SILENCE_TIMEOUT_MS,
  normalizeAmbientPhrases,
  type SttBackend,
  type SttSettings,
} from "../shared/types/stt";
import {
  isChineseLanguageCode,
  resolveEffectiveTranscriptLanguage,
} from "../shared/utils/sttTranscriptSanitizer";
import {
  DEFAULT_INTERPRETER_OVERLAY_SETTINGS,
  sanitizeInterpreterOverlaySettings,
  type InterpreterOverlaySettings,
} from "../apps/interpreter-overlay/shared/settings";
import { cancelAutomaticReports, clearTelemetryCache, profileStamp, trackFeatureUsed } from './telemetry';
import { migrateConfig, CURRENT_CONFIG_VERSION } from "./configMigrations";
import type { SettingsSnapshot as SettingsSnapshotShape } from "./configSchema";
import {
  DEFAULT_AUTO_CONTINUATION_LIMIT,
  DEFAULT_BACKGROUND_OPACITY,
  DEFAULT_MAX_STEPS,
  DEFAULT_MAX_SUBAGENT_DEPTH,
  applySettingsSnapshot,
  assertValidAppConfig,
  assertValidSettingsSnapshot,
  buildSettingsSnapshot,
} from "./settingsSnapshot";
import { normalizeCustomInstructions } from './utils/customInstructions';
import {
  assertCurrentModelConfig,
  ModelConfigChanged,
  clearInMemoryModelConfigState,
  createDefaultModelConfigState,
  extractModelConfigState,
  getBuiltinProvider,
  hasLegacyModelConfigFields,
  isModelSnapshot,
  loadModelConfigStateWithIssues,
  mergeModelConfigState,
  repairModelConfigState,
  saveModelConfigState,
  stripLegacyModelConfigFields,
  type ModelConfigState,
} from './modelConfigTomlStore';
import { broadcastEvent } from './handlers/broadcast';
import { IPC_CHANNELS, type ProfilesConfigRecoveredEvent } from '../electron/ipc/registry';
import {
  DEFAULT_BROWSER_ACCESS_POLICY,
  normalizeBrowserAccessPolicy,
  type BrowserAccessPolicy,
} from '../shared/browserAccessPolicy';
import {
  DEFAULT_CUA_ACCESS_POLICY,
  normalizeCuaAccessPolicy,
  type CuaAccessPolicy,
} from '../shared/cuaAccessPolicy';
import {
  createDefaultOnboardingState,
  type OnboardingState,
} from '../shared/types/onboardingState';
import {
  resolveInterpreterConfigFile,
  resolveInterpreterDataDir,
  resolveLegacyInterpreterConfigFile,
} from '../shared/interpreterConfigPaths';
import { getCodexClient } from './utils/codexServiceBridge';
import { migrateLegacyMcpOAuthToCodex } from './utils/legacyMcpOAuthMigration';
import { resolveInterpreterHome } from '../shared/interpreterHome';

// Re-export MCP types for convenience
export type { McpServerConfig, McpServerConnectionFailure };

export interface AgentConfig {
  selectedAuthMethod?: string;
  apiKeys?: Record<string, string>; // methodId -> API key
  authenticated?: boolean;
  oauthEmail?: string; // For display in settings
  lastAuthenticatedAt?: number; // Timestamp
  googleCloudProject?: string; // For Workspace/GCA accounts (gemini-cli specific)
}

export interface RecentFolder {
  path: string;
  name: string;
  lastOpened: number; // timestamp
}

export interface AppConfig {
  configVersion?: number; // Schema version for migrations (see configMigrations.ts)
  defaultAgent?: string; // agent ID
  agents: Record<string, AgentConfig>; // agentId -> config
  mcpServers?: Record<string, McpServerConfig>; // serverId -> config
  builtinToolsEnabled?: Record<string, boolean>; // builtinServerId -> enabled state
  profiles?: Profile[]; // Merged model profiles view (persisted in ~/.openinterpreter/config.toml)
  retiredSelections?: import('../shared/retiredModels').RetiredSelections;
  defaultProfileId?: string; // Last selected profile for new agents (persisted in ~/.openinterpreter/config.toml)
  fastProfileId?: string; // Global fast profile used by subagent tooling (persisted in ~/.openinterpreter/config.toml)
  providers?: Record<string, Provider>; // Merged provider view (persisted in ~/.openinterpreter/config.toml)
  backgroundOpacity?: number; // Background opacity (0-1 range)
  zoomFactor?: number; // Interface zoom factor (0.5-3 range)
  theme?: 'light' | 'dark' | 'system'; // Theme preference
  showSimpleFeedback?: boolean; // Floating Simple feedback button (menu action remains available)
  primaryColor?: string; // Primary accent color (e.g., "blue", "purple")
  lastWorkspace?: string | null; // Last opened workspace path
  /** The durable Simple conversation is scoped to its workspace, not an Advanced tab. */
  simplePrimaryThreads?: Record<string, string>;
  conversationInterfaces?: Record<string, string>;
  primaryProjects?: Record<string, string>;
  simpleWorkspacePath?: string; // Durable control workspace for the Simple agent
  simpleProjectPath?: string; // Active standalone interface project
  simpleRecentProjectPaths?: string[];
  simpleOpenProjectPaths?: string[]; // Interface windows restored on the next launch
  whatsappThreadBinding?: { threadId: string; accountId: string }; // One paired self-chat account to one existing thread
  whatsappReplyReceipts?: Record<string, 'offered' | 'sent' | 'held'>; // Durable no-replay receipts for channel replies
  whatsappOutboundMessageIds?: string[]; // Bounded sent-message IDs, suppress late Baileys history replay
  recentFolders?: RecentFolder[]; // Recent workspace folders

  authToken?: string;
  refreshToken?: string;

  // Agent settings
  maxSteps?: number; // Maximum tool call steps per agent task (default: 1000)
  maxSubagentDepth?: number; // Maximum subagent nesting depth (default: 5)
  autoContinuationLimit?: number; // Maximum task-list auto-continuations per conversation (default: 10)
  customInstructions?: string; // Persistent user instructions injected into Codex developer instructions

  // Global disabled tools (MCPs in this list are disabled for all agents)
  globalDisabledTools?: string[];
  // Codex native tools sandbox network access (default: true)
  codexNetworkAccess?: boolean;
  // Codex approval policy (default: "never")
  codexApprovalPolicy?: 'never' | 'on-failure' | 'on-request' | 'untrusted';
  // Codex sandbox mode (default: "workspace-write")
  codexSandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  // Codex read access scope (default: "full-system")
  codexReadAccessMode?: 'workspace-only' | 'full-system';
  // Codex macOS temp folder access (default: true)
  codexMacosTempAccess?: boolean;
  // Codex macOS screenshot staging access (default: true)
  codexMacosScreenshotAccess?: boolean;
  // MCP sandboxed bash tool network access (default: false)
  sandboxNetworkAccess?: boolean;
  // Browser page access policy
  browserAccessPolicy?: BrowserAccessPolicy;
  // Native Computer Use app access policy
  cuaAccessPolicy?: CuaAccessPolicy;
  /** Operator-owned exact-thread read grants for native app-server MCP elicitation. Never inferred from OIX approval policy. */
  nativeMcpReadGrants?: Array<{ threadId: string; serverName: 'codex_apps'; toolName: 'sites.get_site' | 'sites.list_sites' }>;
  /** Operator-owned, exact-thread grant for the no-argument Computer Use app list only. */
  nativeCuaDiscoveryGrants?: Array<{ threadId: string; toolName: 'list_apps' }>;
  /** Explicit operator choice: ungranted headless tool calls return a denial, never an invisible pending question. */
  headlessToolApprovalMode?: 'fail-closed' | 'ordinary-auto';
  /** Devices paired through Connect a device. Stores a hash of each device secret, never the secret. */
  connectedDevices?: Array<{
    id: string;
    label: string;
    kind: 'web';
    createdAt: string;
    lastSeenAt: string | null;
    secretHash: string;
  }>;

  // UI settings
  showHelpPanelPreview?: boolean; // Show file preview in help panel (default: false)
  reviewMarkdownEdits?: boolean; // Show accept/reject UI when agents edit markdown files (default: true)
  launchAtLogin?: boolean; // Launch the app when user logs into the OS (default: false)
  advancedMode?: boolean; // Explicit opt-in to the existing multi-pane Advanced experience
  whatsNewDismissed?: boolean; // Whether the "What's new" video has been dismissed
  dismissedTopNoticeVersions?: Record<string, string>; // Per-notice dismissed versions for top-of-page notices
  lastDismissedReleaseNotesVersion?: number | string; // RELEASE_NOTES_VERSION string the user last dismissed (legacy: number)
  lastDismissedInterviewInviteVersion?: string; // INTERVIEW_INVITE_VERSION string the user last dismissed
  dismissedAutomaticProfileIds?: string[]; // Automatic profiles the user explicitly removed
  appLaunchCount?: number; // Number of completed app launches
  lastMigrationVersion?: number; // Most recent config version migrated by this app launch
  lastMigrationBackupPath?: string; // Path to pre-migration config backup file
  lastMigrationUnsupportedProfiles?: Array<{
    profileId: string;
    profileName: string;
    field: 'modelId' | 'fastModel' | 'visionModel';
    previousModelId: string;
  }>;
  lastMigrationDeprecatedProfiles?: Array<{
    profileId: string;
    profileName: string;
    provider: string;
    reason: string;
  }>;

  // User info (set during onboarding)
  userName?: string; // User's display name

  // Question/Approval settings
  questionAutoTimeoutEnabled?: boolean; // Allow auto-timeout on optional questions (default: true)
  questionAutoTimeoutSeconds?: number; // Countdown duration in seconds (default: 15)
  autoApproveLowRiskMediaCards?: boolean; // Allow configured low-risk media permission cards to auto-approve (default: false)

  // Privacy settings (set during onboarding)
  telemetryEnabled?: boolean; // Whether to share anonymous usage analytics
  deviceId?: string; // Anonymous device identifier for telemetry (UUID)

  // Onboarding: user email (from Stay Connected screen)
  userEmail?: string;

  // Onboarding: explicit durable state for first-run and setup flows.
  onboardingState?: OnboardingState;

  // Onboarding: derived persona from silent environment detection
  onboardingPersona?: {
    bucket: 'non-developer' | 'developer' | 'developer-local-ai';
    subCategories: string[];             // e.g., ['frontend-dev', '3d-artist']
    detectedProviders: string[];         // e.g., ['openai-key', 'anthropic-key', 'ollama']
  };

  // Custom binary paths
  claudeCodePath?: string; // Custom path to Claude Code CLI binary
  codexPath?: string; // Custom path to Codex CLI binary

  // MCP/Tool settings
  allowAgentAddTools?: boolean; // Allow agent to add tools from the store (default: true)
  allowLocalMcpServers?: boolean; // Allow local/stdio MCP servers (default: false, advanced)

  // Skills settings
  skillFolders?: string[]; // Custom skill folder paths (in addition to default locations)
  allowModelSkillEditing?: boolean; // Allow model to write to the skills folder (default: false)

  // Interpreter Overlay settings
  interpreterOverlay?: InterpreterOverlaySettings;

  // i18n
  language?: string; // User's preferred UI language (e.g., 'en', 'zh-CN', 'ja', 'es', 'ko')

  // Text-to-speech settings
  tts?: TtsSettings;
  // Speech-to-text settings
  stt?: SttSettings;
}

export type SettingsSnapshot = SettingsSnapshotShape;

const INTERPRETER_USER_DATA_DIR_ENV = "INTERPRETER_USER_DATA_DIR";
const INTERPRETER_HOME_ENV = "INTERPRETER_HOME";
const CODEX_HOME_ENV = "CODEX_HOME";
const LEGACY_CONFIG_FILE = resolveLegacyInterpreterConfigFile();

export const configStoreFs = {
  access,
  copyFile,
  writeFile,
  open,
  mkdir,
  rename,
  unlink,
};

let store: Conf<AppConfig> | null = null;
let watchedConfigFilePath: string | null = null;

let overrideConfig: AppConfig | null = null; // For testing
let migrationDone = false;
let modelConfigMigrationDone = false;
let modelMigration: Promise<void> | null = null;
// Track the original JSON fields separately from versioned TOML snapshots.
// A delayed binding update must not reapply earlier consent (or vice versa).
const jsonSnapshots = new WeakMap<AppConfig, AppConfig>();

function stripLegacyRootFilePermissionFields(config: AppConfig): AppConfig {
  const nextConfig = config as AppConfig & {
    filePermissions?: unknown;
    permissions?: unknown;
  };

  if (!('filePermissions' in nextConfig) && !('permissions' in nextConfig)) {
    return config;
  }

  const cleanedConfig = { ...nextConfig };
  delete cleanedConfig.filePermissions;
  delete cleanedConfig.permissions;
  return cleanedConfig;
}
let migrationPromise: Promise<void> | null = null;

export function getInterpreterAppDataDir(): string {
  return resolveInterpreterDataDir();
}

function getConfigFilePath(): string {
  return resolveInterpreterConfigFile();
}

function stopConfigFileWatcher(): void {
  if (!watchedConfigFilePath) return;
  unwatchFile(watchedConfigFilePath);
  watchedConfigFilePath = null;
}

function observeSettings(config: AppConfig | null) {
  observePrimarySelection(config);
  localPreparation.observeSettings(config);
}

// NOTE(victor): conf v15.0.0's `watch: true` is a directory fs.watch with no 'error' listener,
// so async watcher failures (e.g. EMFILE broadcast by libuv's shared FSEventStream on
// macOS) crash the process as uncaught exceptions. Stat-polling fs.watchFile (conf's own
// v10-v14 macOS behavior) has no fds, no FSEvents, and no 'error' event to leave unhandled.
function startConfigFileWatcher(): void {
  const file = getConfigFilePath();
  watchedConfigFilePath = file;
  watchFile(file, { persistent: false, interval: 1000 }, () => {
    if (file !== watchedConfigFilePath) return;
    cancelAutomaticReports(file, activeStamp());
    migrationDone = false;
    try { observeSettings(overrideConfig ?? store?.store ?? null); }
    catch { observeSettings(null); }
  });
}

function createConfigStore(): Conf<AppConfig> {
  const nextStore = new Conf<AppConfig>({
    cwd: getInterpreterAppDataDir(),
    configName: 'config',
    serialize: (value: AppConfig) => JSON.stringify(value, null, 2),
    accessPropertiesByDotNotation: false,
    clearInvalidConfig: true,
    configFileMode: 0o600,
  });

  startConfigFileWatcher();

  return nextStore;
}

function getStore(): Conf<AppConfig> {
  if (!store) {
    store = createConfigStore();
  }
  return store;
}

function resetConfigStore(): void {
  if (watchedConfigFilePath) cancelAutomaticReports(watchedConfigFilePath);
  clearTelemetryCache();
  privacyRevision = undefined;
  observeSettings(null);
  stopConfigFileWatcher();
  store = null;
  migrationDone = false;
  migrationPromise = null;
  modelConfigMigrationDone = false;
  modelMigration = null;
  clearInMemoryModelConfigState();
}

function readStoreValue<K extends keyof AppConfig>(key: K): AppConfig[K] | undefined {
  try {
    return getStore().get(key as string) as AppConfig[K] | undefined;
  } catch {
    return undefined;
  }
}

function readStoreConfigSync(): AppConfig {
  try {
    return getStore().store;
  } catch {
    return createDefaultConfig();
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await configStoreFs.access(filePath);
    return true;
  } catch (error) {
    if (isFileNotFoundError(error)) return false;
    throw error;
  }
}

async function deleteLegacyConfigFile(): Promise<void> {
  try {
    await configStoreFs.unlink(LEGACY_CONFIG_FILE);
    console.log('[ConfigStore] Deleted legacy config file.');
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      console.warn('[ConfigStore] Could not delete legacy config file.');
    }
  }
}

function isFileNotFoundError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT');
}

async function migrateLegacyConfigFile(): Promise<void> {
  const configDir = getInterpreterAppDataDir();
  const configFile = getConfigFilePath();

  if (configFile === LEGACY_CONFIG_FILE) {
    return;
  }

  // The active profile wins even if a stale legacy copy survived an upgrade.
  if (await pathExists(configFile) || !await pathExists(LEGACY_CONFIG_FILE)) {
    return;
  }

  await configStoreFs.mkdir(configDir, { recursive: true });

  if (!await pathExists(configFile)) {
    try {
      await configStoreFs.rename(LEGACY_CONFIG_FILE, configFile);
    } catch (err: any) {
      if (isFileNotFoundError(err)) {
        return;
      }

      if (err?.code !== 'EXDEV') {
        throw err;
      }

      // NOTE(victor): rename() cannot cross filesystems. Copy + delete keeps first
      // NOTE(victor): launch working when userData is on a different mount than ~/.interpreter.
      try {
        await configStoreFs.copyFile(LEGACY_CONFIG_FILE, configFile);
      } catch (copyErr) {
        if (isFileNotFoundError(copyErr)) {
          return;
        }
        throw copyErr;
      }
      await deleteLegacyConfigFile();
    }
    console.log('[ConfigStore] Migrated legacy config file.');
    clearTelemetryCache();
    void trackFeatureUsed('legacy_config_json_file_migrated_to_user_data').catch(() => {});
  }
}

// Old JSON may still contain private profile data. Never inherit its mode,
// replace another recovery copy, or persist the path in shared settings.
async function backUpLegacySettings(source: string, destination: string, allowMissing: boolean): Promise<void> {
  try {
    const entry = await lstat(source).catch(error => {
      if (allowMissing && isFileNotFoundError(error)) return null;
      throw error;
    });
    if (!entry) return;
    if (!entry.isFile() || entry.nlink !== 1) throw new Error();
    const bytes = await readFile(source);
    const create = (path: string) => configStoreFs.writeFile(path, bytes, { flag: 'wx', mode: 0o600, flush: true });
    try {
      await create(destination);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      await create(`${destination}-${randomUUID()}`);
    }
    if (!(await readFile(source)).equals(bytes)) throw new Error();
  } catch {
    throw new Error('Could not safely back up settings. Check folder access and free space, then retry.');
  }
}

async function ensureMigrated(): Promise<void> {
  if (migrationPromise) {
    await migrationPromise;
    return;
  }

  if (migrationDone) return;
  migrationDone = true;

  migrationPromise = (async () => {
    try {
      await migrateLegacyConfigFile();

      let config: AppConfig;
      let currentStore: Conf<AppConfig> | null = null;
      let storePath = getConfigFilePath();
      try {
        currentStore = getStore();
        storePath = currentStore.path;
        config = currentStore.store;
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
          throw new SyntaxError('Config file does not contain a valid JSON object');
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          // A transient read failure is not evidence of damage.
          throw error;
        }
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        await backUpLegacySettings(storePath, `${storePath}.invalid-${timestamp}`, false);
        console.warn('[ConfigStore] Invalid settings. Saved a private recovery copy.');
        if (currentStore) currentStore.store = createDefaultConfig();
        return;
      }

      const original = structuredClone(config);
      if ((config.configVersion ?? 0) < CURRENT_CONFIG_VERSION) {
        await backUpLegacySettings(storePath, `${storePath}.pre-migration-v${CURRENT_CONFIG_VERSION}`,
          Object.keys(config).length === 0);
      }

      const wasMigrated = migrateConfig(config);
      const mcpOAuthMigration = await migrateLegacyMcpOAuthToCodex(config as AppConfig & { mcpOAuth?: unknown });
      const wasRepaired = repairBuiltins(config);
      if (wasMigrated || wasRepaired || mcpOAuthMigration.changed) {
        if (currentStore !== store || !isDeepStrictEqual({ ...currentStore.store }, { ...original })) {
          throw new ModelConfigChanged();
        }
        currentStore.store = config;
        if (mcpOAuthMigration.changed && mcpOAuthMigration.migratedLegacyUrls.length > 0) {
          console.log(
            `[ConfigStore] Migrated ${mcpOAuthMigration.migratedLegacyUrls.length} legacy MCP OAuth entr${mcpOAuthMigration.migratedLegacyUrls.length === 1 ? 'y' : 'ies'} into Codex fallback credentials.`,
          );
        }
        let saveReason = 'updated';
        if (wasMigrated) {
          saveReason = 'migrated';
        } else if (wasRepaired) {
          saveReason = 'repaired';
        }
        console.log(`[ConfigStore] Config ${saveReason} and saved.`);
      }
    } catch (err) {
      migrationDone = false;
      throw err;
    } finally {
      migrationPromise = null;
    }
  })();

  await migrationPromise;
}

/**
 * Create a fresh valid config.
 * New users start with zero model profiles.
 */
function createDefaultConfig(): AppConfig {
  // Build providers record from builtins
  const providers: Record<string, Provider> = {};
  for (const p of BUILTIN_PROVIDERS) {
    providers[p.id] = p;
  }

  return {
    configVersion: CURRENT_CONFIG_VERSION,
    agents: {},
    backgroundOpacity: DEFAULT_BACKGROUND_OPACITY,
    zoomFactor: 1,
    primaryColor: 'blue',
    profiles: [],
    providers,
    tts: { ...DEFAULT_TTS_SETTINGS },
    stt: { ...DEFAULT_STT_SETTINGS, backend: getDefaultSttBackendForPlatform() },
    // No defaultProfileId — selected lazily after onboarding.
  };
}

function getDefaultSttBackendForPlatform(): SttBackend {
  return process.platform === 'win32' ? 'moonshine' : 'qwen';
}

function hasValidTtsSettings(settings: TtsSettings | undefined): settings is TtsSettings {
  if (!settings) return false;
  if (!getTtsModelById(settings.modelId)) return false;
  if (!(TTS_PROVIDERS as readonly string[]).includes(settings.provider)) return false;
  if (!Number.isInteger(settings.voiceId) || settings.voiceId < 0) return false;
  if (!Number.isFinite(settings.speed) || settings.speed <= 0) return false;
  if (!Number.isFinite(settings.pitch) || settings.pitch < -5 || settings.pitch > 5) return false;
  if (typeof settings.readAssistantMessages !== 'boolean') return false;
  if (typeof settings.autotuneEnabled !== 'boolean') return false;
  if (typeof settings.voiceResetEnabled !== 'boolean') return false;
  if (typeof settings.voiceResetPhrase !== 'string' || !settings.voiceResetPhrase.trim()) return false;
  return true;
}

function applyModelConfigState(config: AppConfig, state: ReturnType<typeof extractModelConfigState>): void {
  config.profiles = state.profiles;
  config.providers = state.providers;
  if (state.retiredSelections) config.retiredSelections = state.retiredSelections;
  else delete config.retiredSelections;

  if (state.defaultProfileId) {
    config.defaultProfileId = state.defaultProfileId;
  } else {
    delete config.defaultProfileId;
  }

  if (state.fastProfileId) {
    config.fastProfileId = state.fastProfileId;
  } else {
    delete config.fastProfileId;
  }
}

function repairModelConfigFields(config: AppConfig): boolean {
  const state = extractModelConfigState(config);
  const modified = repairModelConfigState(state);
  applyModelConfigState(config, state);
  return modified;
}

/**
 * Repair config by ensuring required defaults and canonical builtin providers.
 * Returns true if config was modified, false if already valid.
 */
function repairBuiltins(config: AppConfig): boolean {
  let modified = false;

  // Retire legacy Interpreter sessions without touching provider credentials.
  if (config.authToken !== undefined || config.refreshToken !== undefined) {
    delete config.authToken;
    delete config.refreshToken;
    modified = true;
  }

  if (!config.agents) {
    config.agents = {};
    modified = true;
  }

  // Migration: Initialize global disabled tools if not set
  if (!config.globalDisabledTools) {
    config.globalDisabledTools = [];
    modified = true;
  }

  // Migration: Initialize TTS settings if not set
  if (!config.tts) {
    config.tts = { ...DEFAULT_TTS_SETTINGS };
    modified = true;
  } else {
    const hasValidModel = !!getTtsModelById(config.tts.modelId);
    const hasValidProvider = (TTS_PROVIDERS as readonly string[]).includes(config.tts.provider);
    const hasValidVoice = Number.isInteger(config.tts.voiceId) && config.tts.voiceId >= 0;
    const hasValidSpeed = Number.isFinite(config.tts.speed) && config.tts.speed > 0;
    const hasValidPitch = Number.isFinite(config.tts.pitch) && config.tts.pitch >= -5 && config.tts.pitch <= 5;
    const hasValidReadAssistantMessages = typeof config.tts.readAssistantMessages === 'boolean';
    const hasValidAutotuneEnabled = typeof config.tts.autotuneEnabled === 'boolean';

    if (
      !hasValidModel
      || !hasValidProvider
      || !hasValidVoice
      || !hasValidSpeed
      || !hasValidPitch
      || !hasValidReadAssistantMessages
      || !hasValidAutotuneEnabled
    ) {
      config.tts = { ...DEFAULT_TTS_SETTINGS };
      modified = true;
    }

    // Migration: Add voice reset fields if missing
    if (typeof config.tts.voiceResetEnabled !== 'boolean') {
      config.tts.voiceResetEnabled = DEFAULT_TTS_SETTINGS.voiceResetEnabled;
      modified = true;
    }
    if (typeof config.tts.voiceResetPhrase !== 'string' || !config.tts.voiceResetPhrase.trim()) {
      config.tts.voiceResetPhrase = DEFAULT_TTS_SETTINGS.voiceResetPhrase;
      modified = true;
    }
  }

  if (!config.stt) {
    config.stt = { ...DEFAULT_STT_SETTINGS, backend: getDefaultSttBackendForPlatform() };
    modified = true;
  } else {
    const hasValidBackend = (STT_BACKENDS as readonly string[]).includes(config.stt.backend);
    const hasValidSilenceTimeout = Number.isFinite(config.stt.silenceTimeoutMs)
      && config.stt.silenceTimeoutMs >= STT_MIN_SILENCE_TIMEOUT_MS
      && config.stt.silenceTimeoutMs <= STT_MAX_SILENCE_TIMEOUT_MS;
    const hasValidFastSentenceTimeout = Number.isFinite(config.stt.fastSentenceSilenceTimeoutMs)
      && config.stt.fastSentenceSilenceTimeoutMs >= STT_MIN_FAST_SENTENCE_TIMEOUT_MS
      && config.stt.fastSentenceSilenceTimeoutMs <= STT_MAX_FAST_SENTENCE_TIMEOUT_MS;
    const hasValidPreviewDelay = Number.isFinite(config.stt.previewBeforeSendMs)
      && config.stt.previewBeforeSendMs >= STT_MIN_PREVIEW_BEFORE_SEND_MS
      && config.stt.previewBeforeSendMs <= STT_MAX_PREVIEW_BEFORE_SEND_MS;
    const hasValidWindowsBackend = process.platform !== 'win32' || config.stt.backend === 'moonshine';

    if (!hasValidBackend || !hasValidSilenceTimeout || !hasValidFastSentenceTimeout || !hasValidPreviewDelay || !hasValidWindowsBackend) {
      config.stt = { ...DEFAULT_STT_SETTINGS, backend: getDefaultSttBackendForPlatform() };
      modified = true;
    }
    if (typeof config.stt.stripChineseCharacters !== 'boolean') {
      config.stt.stripChineseCharacters = DEFAULT_STT_SETTINGS.stripChineseCharacters;
      modified = true;
    }
    if ('interimIntervalMs' in config.stt) {
      delete (config.stt as Record<string, unknown>).interimIntervalMs;
      modified = true;
    }
    const resolvedStripChineseCharacters = resolveStripChineseCharactersForLanguage(
      config.stt.stripChineseCharacters,
      config.language ?? null,
    );
    if (config.stt.stripChineseCharacters !== resolvedStripChineseCharacters) {
      config.stt.stripChineseCharacters = resolvedStripChineseCharacters;
      modified = true;
    }
  }

  if (hasLegacyModelConfigFields(config)) {
    modified = repairModelConfigFields(config) || modified;
  }

  return modified;
}

export async function getSettingsSnapshot(): Promise<SettingsSnapshot> {
  const config = await loadConfig();
  return buildSettingsSnapshot(config);
}

const privacyConflict = 'Reload settings and use the privacy control to change usage sharing.';

export async function saveSettingsSnapshot(snapshot: SettingsSnapshot): Promise<void> {
  await updateSettingsSnapshot(() => snapshot);
}

async function updateSettingsSnapshot(
  updater: (snapshot: SettingsSnapshot) => SettingsSnapshot,
): Promise<void> {
  await updateBaseConfig(config => {
    const snapshot = assertValidSettingsSnapshot(updater(buildSettingsSnapshot(config)));
    // A view has no revision and displays an unanswered choice as false.
    // Change consent explicitly through setTelemetryEnabled.
    if (snapshot.telemetryEnabled !== (config.telemetryEnabled ?? false)) throw new Error(privacyConflict);
    const next = applySettingsSnapshot(config, snapshot);
    // An unrelated preference must not turn the UI default into a saved choice.
    if (config.telemetryEnabled === undefined) delete next.telemetryEnabled;
    Object.assign(config, assertValidAppConfig(next));
  });
}

// Conf turns ENOENT into an empty object. Once migration has succeeded a
// settings file must exist, including on first launch.
function readMigratedConfig(): AppConfig {
  try {
    const config = getStore().store;
    if (config.telemetryEnabled !== true) cancelAutomaticReports(getStore().path);
    if (Object.keys(config).length === 0) throw new Error('Settings file unavailable');
    return config;
  } catch {
    cancelAutomaticReports(getConfigFilePath());
    throw new Error('Could not open settings. Check folder access and try again.');
  }
}

export async function loadConfig(): Promise<AppConfig> {
  if (overrideConfig) return overrideConfig;
  await ensureMigrated();
  const config = readMigratedConfig();
  const cleanedConfig = stripLegacyRootFilePermissionFields(config);
  if (cleanedConfig !== config) writeProfile(cleanedConfig);
  jsonSnapshots.set(cleanedConfig, structuredClone(cleanedConfig));
  return cleanedConfig;
}

// Only the opaque revision crosses IPC. It is scoped to this store instance
// and active file, never persisted or used as an analytics identifier.
let privacyRevision: { stamp: string; value: string } | undefined;

function activeStamp(): string | undefined {
  if (overrideConfig) return 'override';
  try { return profileStamp(getStore().path); }
  catch { return undefined; }
}

// Conf atomically replaces the file on ordinary edits too. Carry evidence
// across our own writes only if the source still matches the observed file.
function writeProfile(config: AppConfig): void {
  const previous = privacyRevision;
  const same = previous && previous.stamp === activeStamp();
  try { getStore().store = config; }
  catch (error) {
    const failure = new Error('Could not save settings. Check folder access and try again.');
    if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
      Object.assign(failure, { code: error.code });
    }
    throw failure;
  }
  if (config.telemetryEnabled !== true) cancelAutomaticReports(getStore().path);
  if (previous) {
    const stamp = same && activeStamp();
    privacyRevision = stamp ? { stamp, value: previous.value } : undefined;
  }
}

async function updateBaseConfig<T>(update: (config: AppConfig) => T): Promise<T> {
  if (overrideConfig) return update(overrideConfig);
  await ensureMigrated();
  // One desktop server owns the profile. Do not yield between reading,
  // validating the revision and publishing the preference change.
  const config = stripLegacyRootFilePermissionFields(readMigratedConfig());
  const result = update(config);
  writeProfile(config);
  return result;
}

async function loadConfigForRead(fallbackReason: string): Promise<AppConfig> {
  try {
    return await loadConfig();
  } catch {
    console.warn(`[ConfigStore] Could not load config for ${fallbackReason}. Using in-memory defaults.`);
    return createDefaultConfig();
  }
}

async function ensureModelConfigMigrated(): Promise<void> {
  if (overrideConfig || modelConfigMigrationDone) return;
  if (modelMigration) return modelMigration;
  const currentStore = getStore();
  const config = currentStore.store;
  if (!hasLegacyModelConfigFields(config)) {
    modelConfigMigrationDone = true;
    return;
  }

  const migration = (async () => {
    const original = extractModelConfigState(config);
    await saveModelConfigState(original);
    // Other settings (including consent and primary bindings) may have
    // changed during the RPC. Remove only the fields we actually migrated.
    const latest = currentStore.store;
    if (store !== currentStore || !isDeepStrictEqual(extractModelConfigState(latest), original)) {
      throw new ModelConfigChanged();
    }
    currentStore.store = stripLegacyModelConfigFields(latest);
    modelConfigMigrationDone = true;
  })();
  modelMigration = migration;
  try {
    await migration;
  } finally {
    if (modelMigration === migration) modelMigration = null;
  }
}

function resolveModelConfigTomlPath(): string {
  return pathJoin(resolveInterpreterHome(), 'config.toml');
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveStripChineseCharactersForLanguage(
  stripChineseCharacters: boolean,
  language: string | null | undefined,
): boolean {
  if (isChineseLanguageCode(resolveEffectiveTranscriptLanguage(language))) {
    return false;
  }

  return stripChineseCharacters;
}

const RESERVED_LOCAL_PROVIDER_IDS = new Set(['ollama', 'lmstudio']);

function isReservedLocalProviderCollisionError(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  return message.includes('model_providers')
    && message.includes('reserved built-in provider ids');
}

function isModelProvidersValidationError(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  return message.includes('invalid configuration')
    && message.includes('model_providers')
    && message.includes('in `model_providers');
}

function isModelConfigSyntaxError(error: unknown): boolean {
  // The filename alone (even in a layer-read error) says nothing about damage.
  const message = getErrorMessage(error);
  return /config\.toml:\d+:\d+:|toml parse error/i.test(message)
    && !/timed? ?out|permission denied|access denied|disconnect|temporar/i.test(message);
}

async function repairReservedLocalProviderOverrides(filePath: string): Promise<boolean> {
  let content: string;
  try {
    content = await readFile(filePath, 'utf-8');
  } catch {
    return false;
  }

  let parsed: TomlTable;
  try {
    parsed = parseToml(content);
  } catch {
    return false;
  }

  const modelProviders = parsed.model_providers;
  if (!modelProviders || typeof modelProviders !== 'object' || Array.isArray(modelProviders)) {
    return false;
  }

  const reserved = [...RESERVED_LOCAL_PROVIDER_IDS].filter(id => Object.prototype.hasOwnProperty.call(modelProviders, id));
  if (!reserved.length) return false;
  await backupModelConfigFile(filePath);
  if (await readFile(filePath, 'utf8') !== content) throw new ModelConfigChanged();
  try {
    for (const providerId of reserved) {
      await getCodexClient().configValueWrite(`model_providers.${providerId}`, null);
    }
  } catch {
    throw new Error('Could not repair reserved model settings. Check folder access and retry.');
  }
  return true;
}

// Only damaged configurations need full recovery data. Never inherit wide
// source permissions or replace a previous copy, even on simultaneous reads.
async function backupModelConfigFile(filePath: string, invalidSyntax = false, state?: ModelConfigState): Promise<boolean> {
  try {
    const entry = await lstat(filePath).catch(error => {
      if (isFileNotFoundError(error)) return null;
      throw error;
    });
    if (!entry) {
      if (invalidSyntax) throw new ModelConfigChanged();
      return false;
    }
    if (!entry.isFile() || entry.nlink !== 1) throw new Error();
    const original = await readFile(filePath);
    if (invalidSyntax) {
      // Cross-check a parser diagnostic against the actual file. A stale
      // error, transport failure or other invalid layer must not reset it.
      let malformed = false;
      try { parseToml(original.toString('utf8')); } catch { malformed = true; }
      if (!malformed) throw new ModelConfigChanged();
    }
    if (state) await assertCurrentModelConfig(state);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const extension = extname(filePath);
    const name = basename(filePath, extension);
    const backup = pathJoin(dirname(filePath), `${name}.${timestamp}-${randomUUID()}${extension}`);
    const file = await configStoreFs.open(backup, 'wx', 0o600);
    try {
      try {
        await file.writeFile(original);
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (error) {
      await unlink(backup).catch(() => {});
      throw error;
    }
    if (!(await readFile(filePath)).equals(original)) throw new ModelConfigChanged();
    if (invalidSyntax) {
      // OIX cannot perform a versioned edit of unparseable TOML. Only reset
      // the verified, backed-up inode, never unlink a replaceable pathname.
      const source = await configStoreFs.open(filePath, 'r+');
      try {
        const current = await source.stat();
        if (entry.dev !== current.dev || entry.ino !== current.ino
          || !(await source.readFile()).equals(original)) throw new ModelConfigChanged();
        await source.truncate(0);
        await source.sync();
      } finally {
        await source.close();
      }
    }
    return true;
  } catch (error) {
    if (error instanceof ModelConfigChanged) throw error;
    throw new Error('Could not safely back up model settings. Check folder access and free space, then retry.');
  }
}

type ModelConfigLoadResult = {
  state: ModelConfigState;
  recoveryEvent: ProfilesConfigRecoveredEvent | null;
  authCredentialsMissing: boolean;
};

async function recoverModelConfig(
  state: ModelConfigState,
  filePath: string,
  invalidSyntax: boolean,
): Promise<ModelConfigLoadResult> {
  const backupSaved = await backupModelConfigFile(filePath, invalidSyntax, invalidSyntax ? undefined : state);
  if (invalidSyntax) {
    const fresh = await loadModelConfigStateWithIssues();
    if (fresh.issues.length || fresh.retirementPending || fresh.state.profiles.length
      || !isDeepStrictEqual(fresh.state, state)) throw new ModelConfigChanged();
    state = fresh.state;
  } else {
    await assertCurrentModelConfig(state);
  }
  let persisted = false;
  try {
    await saveModelConfigState(state, { readRecovery: true });
    persisted = true;
  } catch (error) {
    if (error instanceof ModelConfigChanged) throw error;
    console.warn('Could not save repaired model settings. Using in-memory settings for this session.');
  }
  // The event also reaches browser clients. Keep filenames, profile details
  // and runtime errors in the main process.
  return { state, recoveryEvent: { backupSaved, persisted }, authCredentialsMissing: false };
}

function buildRecoveredModelConfigLoadResult(): Promise<ModelConfigLoadResult> {
  return recoverModelConfig(createDefaultModelConfigState(), resolveModelConfigTomlPath(), true);
}

async function buildLoadedModelConfigResult(): Promise<ModelConfigLoadResult> {
  const loadedModelConfig = await loadModelConfigStateWithIssues();
  if (loadedModelConfig.issues.length === 0) {
    // Expected account retirement is a migration. Sending it through damage
    // recovery would duplicate the full TOML file, including provider secrets.
    if (loadedModelConfig.retirementPending) {
      try {
        await saveModelConfigState(loadedModelConfig.state);
      } catch (error) {
        if (error instanceof ModelConfigChanged) throw error;
        throw new Error('Could not save updated model settings. Check folder access and try again.');
      }
    }
    return {
      state: loadedModelConfig.state,
      recoveryEvent: null,
      authCredentialsMissing: !loadedModelConfig.retirementPending && loadedModelConfig.authCredentialsMissing,
    };
  }

  return recoverModelConfig(
    loadedModelConfig.state,
    loadedModelConfig.filePath ?? resolveModelConfigTomlPath(),
    false,
  );
}

async function loadModelConfigResultWithRecovery(): Promise<ModelConfigLoadResult> {
  try {
    return await buildLoadedModelConfigResult();
  } catch (error) {
    // A runtime diagnostic alone does not prove the user file is damaged.
    // Re-read provider schema failures without resetting unrelated settings.
    if (isModelProvidersValidationError(error) && !isReservedLocalProviderCollisionError(error)) {
      return buildLoadedModelConfigResult();
    }
    if (isModelConfigSyntaxError(error)) return buildRecoveredModelConfigLoadResult();
    throw error;
  }
}

async function buildConfigWithModelState(): Promise<AppConfig> {
  await ensureModelConfigMigrated();
  const { state: modelState, recoveryEvent, authCredentialsMissing } = await loadModelConfigResultWithRecovery();

  const mergedConfig = mergeModelConfigState(
    getStore().store as unknown as Record<string, unknown>,
    modelState,
  ) as unknown as AppConfig;

  if (repairModelConfigFields(mergedConfig) || authCredentialsMissing) {
    try {
      await saveConfig(mergedConfig);
    } catch (error) {
      if (error instanceof ModelConfigChanged) throw error;
      // NOTE(victor): write during config load is best-effort; file may be locked or unwritable
      console.warn('Could not save model settings during configuration load.');
    }
  }

  if (recoveryEvent) {
    broadcastEvent(IPC_CHANNELS.PROFILES_CONFIG_RECOVERED, recoveryEvent);
  }

  localPreparation.observeSettings(mergedConfig);
  return mergedConfig;
}

export async function loadConfigWithModelState(): Promise<AppConfig> {
  if (overrideConfig) return overrideConfig;
  await ensureMigrated();
  for (let attempt = 0; ; attempt++) {
    try {
      return await buildConfigWithModelState();
    } catch (error) {
      if (attempt >= 2) throw error;
      // Start a fresh read on conflict, never replay a stale legacy import.
      if (error instanceof ModelConfigChanged && modelConfigMigrationDone) continue;
      if (isReservedLocalProviderCollisionError(error)) {
        await repairReservedLocalProviderOverrides(resolveModelConfigTomlPath());
        continue;
      }
      throw error;
    }
  }
}

export async function saveConfig(config: AppConfig): Promise<void> {
  const cleanedConfig = stripLegacyRootFilePermissionFields(config);
  if (overrideConfig) {
    observeSettings(cleanedConfig);
    overrideConfig = cleanedConfig;
    return;
  }

  await ensureMigrated();
  if (isModelSnapshot(config)) {
    readMigratedConfig();
    // A merged model snapshot is never authority to replace JSON settings.
    await saveModelConfigState(extractModelConfigState(cleanedConfig), { source: config });
    return;
  }

  const current = readMigratedConfig();
  const original = jsonSnapshots.get(config);
  if (!original && modelConfigMigrationDone && hasLegacyModelConfigFields(cleanedConfig)) {
    // A detached copy has lost the user-layer version that authorized the edit.
    throw new ModelConfigChanged();
  }

  const consent = current.telemetryEnabled;
  const device = current.deviceId;
  let next = cleanedConfig;
  if (original) {
    next = current;
    const fields = new Set([...Object.keys(original), ...Object.keys(cleanedConfig)] as (keyof AppConfig)[]);
    for (const key of fields) {
      if (isDeepStrictEqual(original[key], cleanedConfig[key])) continue;
      if (key === 'simplePrimaryThreads' && !isDeepStrictEqual(next[key], original[key])) {
        throw new Error('Primary conversation changed. Reload and try again.');
      }
      if (Object.prototype.hasOwnProperty.call(cleanedConfig, key)) {
        Object.defineProperty(next, key, { value: cleanedConfig[key], enumerable: true, configurable: true, writable: true });
      } else {
        delete next[key];
      }
    }
  } else if (next.telemetryEnabled === undefined && consent !== undefined) {
    // A detached replacement cannot tell us whether a missing field was edited.
    next = { ...next, telemetryEnabled: consent };
  }
  // Check the merged result so unrelated edits to a tracked object still work.
  // Accept an explicit opt-out, but never infer a grant from a bulk save.
  if (next.telemetryEnabled !== consent && next.telemetryEnabled !== false) {
    throw new Error(privacyConflict);
  }
  // A detached replacement has no verifiable identity. An explicit denial
  // from an older tracked snapshot counts even when already off on disk.
  if (!original || next.deviceId !== device || next.telemetryEnabled !== consent
      || (original.telemetryEnabled !== false && cleanedConfig.telemetryEnabled === false)) {
    privacyRevision = undefined;
  }
  writeProfile(next);
  if (original) jsonSnapshots.set(config, structuredClone(cleanedConfig));
  observeSettings(next);
}

export function getConfigPath(): string {
  return getStore().path;
}

export function setInterpreterHomeDir(homeDir: string | null): void {
  if (homeDir && homeDir.trim()) {
    const resolvedHomeDir = resolve(homeDir);
    process.env[INTERPRETER_USER_DATA_DIR_ENV] = resolvedHomeDir;
    process.env[INTERPRETER_HOME_ENV] = resolvedHomeDir;
    process.env[CODEX_HOME_ENV] = resolvedHomeDir;
  } else {
    delete process.env[INTERPRETER_USER_DATA_DIR_ENV];
    delete process.env[INTERPRETER_HOME_ENV];
    delete process.env[CODEX_HOME_ENV];
  }
  resetConfigStore();
}

/**
 * Invalidate the migration flag and force re-check from disk.
 * Used by tests when the config file is modified externally.
 */
export async function reloadConfig(): Promise<AppConfig> {
  migrationDone = false;
  migrationPromise = null;
  modelConfigMigrationDone = false;
  modelMigration = null;
  clearInMemoryModelConfigState();
  return loadConfig();
}

export async function getAgentConfig(agentId: string): Promise<AgentConfig> {
  const config = await loadConfig();
  return config.agents[agentId] || {};
}

export async function setAgentConfig(agentId: string, agentConfig: AgentConfig): Promise<void> {
  const config = await loadConfig();
  config.agents[agentId] = agentConfig;
  await saveConfig(config);
}

export async function getDefaultAgent(): Promise<string | undefined> {
  const config = await loadConfig();
  return config.defaultAgent;
}

export async function setDefaultAgent(agentId: string): Promise<void> {
  const config = await loadConfig();
  config.defaultAgent = agentId;
  await saveConfig(config);
}

export async function markAuthenticated(agentId: string, methodId: string, email?: string): Promise<void> {
  const config = await loadConfig();
  const agentConfig = config.agents[agentId] || {};
  agentConfig.authenticated = true;
  agentConfig.selectedAuthMethod = methodId;
  agentConfig.lastAuthenticatedAt = Date.now();
  if (email) {
    agentConfig.oauthEmail = email;
  }
  config.agents[agentId] = agentConfig;
  await saveConfig(config);
}

export async function clearAuth(agentId: string): Promise<void> {
  const config = await loadConfig();
  const agentConfig = config.agents[agentId] || {};
  agentConfig.authenticated = false;
  agentConfig.selectedAuthMethod = undefined;
  agentConfig.apiKeys = undefined;
  agentConfig.oauthEmail = undefined;
  agentConfig.lastAuthenticatedAt = undefined;
  config.agents[agentId] = agentConfig;
  await saveConfig(config);
}

// Testing utilities
export function getWatchedConfigFilePathForTests(): string | null {
  return watchedConfigFilePath;
}

export function setConfigOverride(config: AppConfig | null): void {
  privacyRevision = undefined;
  observeSettings(config);
  overrideConfig = config;
  migrationDone = false;
  migrationPromise = null;
  modelConfigMigrationDone = false;
  modelMigration = null;
}

export function clearConfigCache(): void {
  overrideConfig = null;
  resetConfigStore();
}

// NOTE(interpreter-cli-mcp): Interpreter persists app-managed MCP server configs under
// config.mcpServers. The generated CLI never reads these directly; ToolManager
// uses them for app/display state and `CodexAppServerClient.syncMcpServersFromConfigStore()`
// syncs enabled entries into the app-server MCP runtime.
// MCP Server Configuration Functions
export async function addMcpServer(server: McpServerConfig): Promise<void> {
  const config = await loadConfig();
  if (!config.mcpServers) config.mcpServers = {};

  config.mcpServers[server.id] = server;
  await saveConfig(config);
}

export async function removeMcpServer(serverId: string): Promise<void> {
  const config = await loadConfig();
  if (config.mcpServers) {
    delete config.mcpServers[serverId];
    await saveConfig(config);
  }
}

export async function updateMcpServer(serverId: string, updates: Partial<McpServerConfig>): Promise<void> {
  const config = await loadConfig();
  if (!config.mcpServers?.[serverId]) {
    throw new Error(`MCP server ${serverId} not found`);
  }
  config.mcpServers[serverId] = { ...config.mcpServers[serverId], ...updates };
  await saveConfig(config);
}

export async function getMcpServer(serverId: string): Promise<McpServerConfig | undefined> {
  const config = await loadConfig();
  return config.mcpServers?.[serverId];
}

export async function listMcpServers(): Promise<McpServerConfig[]> {
  const config = await loadConfig();
  return Object.values(config.mcpServers || {});
}

export async function setMcpServerConnectionFailure(
  serverId: string,
  failure: McpServerConnectionFailure,
): Promise<void> {
  const config = await loadConfig();
  const server = config.mcpServers?.[serverId];
  if (!server) {
    return;
  }

  server.lastConnectionFailure = failure;
  await saveConfig(config);
}

export async function clearMcpServerConnectionFailure(serverId: string): Promise<void> {
  const config = await loadConfig();
  const server = config.mcpServers?.[serverId];
  if (!server || server.lastConnectionFailure === undefined) {
    return;
  }

  delete server.lastConnectionFailure;
  await saveConfig(config);
}

// Built-in Tools Configuration Functions
export async function isBuiltinToolEnabled(serverId: string): Promise<boolean> {
  const config = await loadConfig();
  // Default to enabled if not explicitly set
  return config.builtinToolsEnabled?.[serverId] ?? true;
}

export async function setBuiltinToolEnabled(serverId: string, enabled: boolean): Promise<void> {
  const config = await loadConfig();
  if (!config.builtinToolsEnabled) config.builtinToolsEnabled = {};
  config.builtinToolsEnabled[serverId] = enabled;
  await saveConfig(config);
}

export async function listBuiltinToolsEnabled(): Promise<Record<string, boolean>> {
  const config = await loadConfig();
  return config.builtinToolsEnabled || {};
}

export async function getCodexNetworkAccess(): Promise<boolean> {
  const config = await loadConfig();
  return config.codexNetworkAccess ?? true;
}

export async function setCodexNetworkAccess(enabled: boolean): Promise<void> {
  const config = await loadConfig();
  config.codexNetworkAccess = enabled;
  await saveConfig(config);
}

export type CodexApprovalPolicy = 'never' | 'on-failure' | 'on-request' | 'untrusted';
const VALID_APPROVAL_POLICIES: CodexApprovalPolicy[] = ['never', 'on-failure', 'on-request', 'untrusted'];

export async function getCodexApprovalPolicy(): Promise<CodexApprovalPolicy> {
  const config = await loadConfig();
  const policy = config.codexApprovalPolicy ?? 'never';
  return VALID_APPROVAL_POLICIES.includes(policy) ? policy : 'never';
}

export function getCodexApprovalPolicySync(): CodexApprovalPolicy {
  if (overrideConfig) {
    const policy = overrideConfig.codexApprovalPolicy ?? 'never';
    return VALID_APPROVAL_POLICIES.includes(policy) ? policy : 'never';
  }
  const policy = readStoreValue('codexApprovalPolicy') ?? 'never';
  return VALID_APPROVAL_POLICIES.includes(policy) ? policy : 'never';
}

export async function setCodexApprovalPolicy(policy: CodexApprovalPolicy): Promise<void> {
  if (!VALID_APPROVAL_POLICIES.includes(policy)) return;
  const config = await loadConfig();
  config.codexApprovalPolicy = policy;
  await saveConfig(config);
}

export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
const VALID_SANDBOX_MODES: CodexSandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access'];

export async function getCodexSandboxMode(): Promise<CodexSandboxMode> {
  const config = await loadConfig();
  const mode = config.codexSandboxMode ?? 'workspace-write';
  return VALID_SANDBOX_MODES.includes(mode) ? mode : 'workspace-write';
}

export function getCodexSandboxModeSync(): CodexSandboxMode {
  if (overrideConfig) {
    const mode = overrideConfig.codexSandboxMode ?? 'workspace-write';
    return VALID_SANDBOX_MODES.includes(mode) ? mode : 'workspace-write';
  }
  const mode = readStoreValue('codexSandboxMode') ?? 'workspace-write';
  return VALID_SANDBOX_MODES.includes(mode) ? mode : 'workspace-write';
}

export async function setCodexSandboxMode(mode: CodexSandboxMode): Promise<void> {
  if (!VALID_SANDBOX_MODES.includes(mode)) return;
  const config = await loadConfig();
  config.codexSandboxMode = mode;
  await saveConfig(config);
}

export type CodexReadAccessMode = 'workspace-only' | 'full-system';
const VALID_READ_ACCESS_MODES: CodexReadAccessMode[] = ['workspace-only', 'full-system'];

export async function getCodexReadAccessMode(): Promise<CodexReadAccessMode> {
  const config = await loadConfig();
  const mode = config.codexReadAccessMode ?? 'full-system';
  return VALID_READ_ACCESS_MODES.includes(mode) ? mode : 'full-system';
}

export function getCodexReadAccessModeSync(): CodexReadAccessMode {
  if (overrideConfig) {
    const mode = overrideConfig.codexReadAccessMode ?? 'full-system';
    return VALID_READ_ACCESS_MODES.includes(mode) ? mode : 'full-system';
  }
  const mode = readStoreValue('codexReadAccessMode') ?? 'full-system';
  return VALID_READ_ACCESS_MODES.includes(mode) ? mode : 'full-system';
}

export async function setCodexReadAccessMode(mode: CodexReadAccessMode): Promise<void> {
  if (!VALID_READ_ACCESS_MODES.includes(mode)) return;
  const config = await loadConfig();
  config.codexReadAccessMode = mode;
  await saveConfig(config);
}

export async function getCodexMacosTempAccess(): Promise<boolean> {
  const config = await loadConfig();
  return config.codexMacosTempAccess ?? true;
}

export function getCodexMacosTempAccessSync(): boolean {
  if (overrideConfig) return overrideConfig.codexMacosTempAccess ?? true;
  return readStoreValue('codexMacosTempAccess') ?? true;
}

export async function setCodexMacosTempAccess(enabled: boolean): Promise<void> {
  const config = await loadConfig();
  config.codexMacosTempAccess = enabled;
  await saveConfig(config);
}

export async function getCodexMacosScreenshotAccess(): Promise<boolean> {
  const config = await loadConfig();
  return config.codexMacosScreenshotAccess ?? true;
}

export function getCodexMacosScreenshotAccessSync(): boolean {
  if (overrideConfig) return overrideConfig.codexMacosScreenshotAccess ?? true;
  return readStoreValue('codexMacosScreenshotAccess') ?? true;
}

export async function setCodexMacosScreenshotAccess(enabled: boolean): Promise<void> {
  const config = await loadConfig();
  config.codexMacosScreenshotAccess = enabled;
  await saveConfig(config);
}

export async function getSandboxNetworkAccess(): Promise<boolean> {
  const config = await loadConfig();
  return config.sandboxNetworkAccess ?? false;
}

export async function setSandboxNetworkAccess(enabled: boolean): Promise<void> {
  const config = await loadConfig();
  config.sandboxNetworkAccess = enabled;
  await saveConfig(config);
}

/**
 * Get the browser shared-page access policy.
 */
export async function getBrowserAccessPolicy(): Promise<BrowserAccessPolicy> {
  const config = await loadConfig();
  return normalizeBrowserAccessPolicy(config.browserAccessPolicy ?? DEFAULT_BROWSER_ACCESS_POLICY);
}

/**
 * Synchronous version for relay enforcement hot paths.
 */
export function getBrowserAccessPolicySync(): BrowserAccessPolicy {
  if (overrideConfig) {
    return normalizeBrowserAccessPolicy(
      overrideConfig.browserAccessPolicy ?? DEFAULT_BROWSER_ACCESS_POLICY,
    );
  }

  return normalizeBrowserAccessPolicy(
    readStoreValue('browserAccessPolicy') ?? DEFAULT_BROWSER_ACCESS_POLICY,
  );
}

/**
 * Set the browser shared-page access policy.
 */
export async function setBrowserAccessPolicy(policy: BrowserAccessPolicy): Promise<BrowserAccessPolicy> {
  const config = await loadConfig();
  const normalizedPolicy = normalizeBrowserAccessPolicy(policy);
  config.browserAccessPolicy = normalizedPolicy;
  await saveConfig(config);
  return normalizedPolicy;
}

export async function getCuaAccessPolicy(): Promise<CuaAccessPolicy> {
  const config = await loadConfig();
  return normalizeCuaAccessPolicy(config.cuaAccessPolicy ?? DEFAULT_CUA_ACCESS_POLICY);
}

export function getCuaAccessPolicySync(): CuaAccessPolicy {
  if (overrideConfig) {
    return normalizeCuaAccessPolicy(
      overrideConfig.cuaAccessPolicy ?? DEFAULT_CUA_ACCESS_POLICY,
    );
  }

  return normalizeCuaAccessPolicy(
    readStoreValue('cuaAccessPolicy') ?? DEFAULT_CUA_ACCESS_POLICY,
  );
}

export function hasNativeMcpReadGrant(threadId: string, serverName: string, toolName: string): boolean {
  // An operator must provision each exact thread/tool in the host config. A
  // model's native --approval-policy never is not app-tool authorization.
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadId) ||
      serverName !== 'codex_apps' ||
      (toolName !== 'sites.get_site' && toolName !== 'sites.list_sites')) return false;
  const grants = overrideConfig ? overrideConfig.nativeMcpReadGrants : readStoreValue('nativeMcpReadGrants');
  return Array.isArray(grants) && grants.some((grant) =>
    grant?.threadId === threadId && grant.serverName === serverName && grant.toolName === toolName);
}

export function hasNativeCuaDiscoveryGrant(threadId: string | undefined, toolName: string): boolean {
  if (!threadId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadId) ||
      toolName !== 'list_apps') return false;
  const grants = overrideConfig ? overrideConfig.nativeCuaDiscoveryGrants : readStoreValue('nativeCuaDiscoveryGrants');
  return Array.isArray(grants) && grants.some((grant) =>
    grant?.threadId === threadId && grant.toolName === toolName);
}

export function failClosedOnHeadlessToolApprovalSync(): boolean {
  const mode = overrideConfig ? overrideConfig.headlessToolApprovalMode : readStoreValue('headlessToolApprovalMode');
  return mode === 'fail-closed' || mode === 'ordinary-auto';
}

/** Explicit operator mode, valid only with the native runtime's never policy.
 * Deny modes in each subsystem still take precedence over this ordinary-tool choice. */
export function autoApproveOrdinaryHeadlessToolsSync(): boolean {
  const mode = overrideConfig ? overrideConfig.headlessToolApprovalMode : readStoreValue('headlessToolApprovalMode');
  return mode === 'ordinary-auto' && getCodexApprovalPolicySync() === 'never';
}

/** Static, audited read classification; never classify arbitrary MCP servers,
 * provider gateways, Site creation, uploads, or writes as ordinary. */
export function isOrdinaryHeadlessMcpRead(serverName: string, toolName: string): boolean {
  return serverName === 'codex_apps' && (toolName === 'sites.get_site' || toolName === 'sites.list_sites');
}

export async function setCuaAccessPolicy(policy: CuaAccessPolicy): Promise<CuaAccessPolicy> {
  const config = await loadConfig();
  const normalizedPolicy = normalizeCuaAccessPolicy(policy);
  config.cuaAccessPolicy = normalizedPolicy;
  await saveConfig(config);
  return normalizedPolicy;
}

// Reset config to default
export async function resetConfig(): Promise<void> {
  await ensureMigrated();
  privacyRevision = undefined;
  writeProfile({ agents: {} });
  await saveModelConfigState(createDefaultModelConfigState());
  modelConfigMigrationDone = true;
}

// ============================================================
// Full Config - THE canonical view for agent tools and UI
// ============================================================

/**
 * Get the complete config for external use (agent tools, UI).
 * Builtin providers are ensured on load.
 * Removes sensitive fields (authToken, refreshToken).
 */
export async function getFullConfig(): Promise<Record<string, unknown>> {
  const config = await loadConfigWithModelState();

  // Clone and remove sensitive fields
  const fullConfig: Record<string, unknown> = { ...config };
  delete fullConfig.authToken;
  delete fullConfig.refreshToken;
  if (config.connectedDevices) {
    fullConfig.connectedDevices = config.connectedDevices.map(
      ({ id, label, kind, createdAt, lastSeenAt }) => ({ id, label, kind, createdAt, lastSeenAt }),
    );
  }

  return fullConfig;
}

// Profile Configuration Functions

/**
 * Get all stored profiles.
 */
export async function getAllProfiles(): Promise<Profile[]> {
  const config = await loadConfigWithModelState();
  return config.profiles || [];
}

// Provider Configuration Functions

/**
 * Get all providers as array (builtin providers are guaranteed by loadConfig)
 */
export async function getAllProviders(): Promise<Provider[]> {
  const config = await loadConfigWithModelState();
  return Object.values(config.providers || {});
}

/**
 * Get only custom profiles (excluding built-in)
 */
export async function getCustomProfiles(): Promise<Profile[]> {
  const config = await loadConfigWithModelState();
  const storedProfiles = config.profiles || [];
  return storedProfiles.filter(p => !isBuiltinProfile(p.id));
}

/**
 * Get a profile by ID (checks stored customizations first, then defaults)
 */
export async function getProfile(profileId: string): Promise<Profile | undefined> {
  const config = await loadConfigWithModelState();
  const storedProfiles = config.profiles || [];

  // Only stored profiles exist; nothing is implicitly merged in.
  const stored = storedProfiles.find(p => p.id === profileId);
  if (stored) return stored;

  return undefined;
}

/**
 * Validate that provider IDs in a profile reference existing providers
 * Checks both profile.providerId and profile.visionModel.providerId
 */
function validateProfileProviderRefs(profile: Partial<Profile>, config: AppConfig): void {
  if ([profile, profile.visionModel, profile.fastModel].some((model) => model && isRetiredModel(model))) {
    throw new Error(RETIRED_MODEL_MESSAGE);
  }
  const storedProviders = config.providers || {};

  // Helper to check if a provider exists
  const providerExists = (providerId: string): boolean => {
    // Check stored providers (includes customized builtins)
    if (storedProviders[providerId]) return true;
    // Check default builtin providers
    if (getBuiltinProvider(providerId)) return true;
    return false;
  };

  // Validate main providerId
  if (profile.providerId && !providerExists(profile.providerId)) {
    throw new Error(`Provider "${profile.providerId}" not found. Create it in Settings > Providers first.`);
  }

  // Validate visionModel.providerId
  if (profile.visionModel?.providerId && !providerExists(profile.visionModel.providerId)) {
    throw new Error(`Vision model provider "${profile.visionModel.providerId}" not found. Create it in Settings > Providers first.`);
  }

  // Validate fastModel.providerId
  if (profile.fastModel?.providerId && !providerExists(profile.fastModel.providerId)) {
    throw new Error(`Fast model provider "${profile.fastModel.providerId}" not found. Create it in Settings > Providers first.`);
  }
}

// Setup must never commit a partial pack or replace a saved connection with a
// different one that happens to have the same generated profile ID.
export async function saveSetupSelection(selection: import('../shared/types/setupConnection').SetupSelection) {
  const request = ++selectionRequests.defaultProfileId;
  let verified: VerifiedSelection | undefined;
  const native = selection.profiles.find(isNativeLocal);
  if (native) {
    if (selection.profiles.length !== 1 || native.harness !== undefined || !matchesNativeLocal(native, native.id)) return null;
    const { requireNativeLocal } = await import('./handlers/nativeLocal');
    verified = await requireNativeLocal(native.modelId);
  }
  const config = await loadConfigWithModelState();
  if (request !== selectionRequests.defaultProfileId) return null;
  if ((config.defaultProfileId ?? null) !== selection.previousDefaultId) return null;
  if (selection.firstLocalDownload && (!native || config.defaultProfileId || config.fastProfileId
    || config.retiredSelections || config.profiles?.length || Object.keys(config.simplePrimaryThreads ?? {}).length)) {
    return null;
  }

  const byId = new Map(config.profiles?.map(profile => [profile.id, profile]));
  const existing = new Set(selection.existingIds);
  const checked = new Set<string>();
  for (const profile of selection.profiles) {
    if (!profile.id || !profile.modelId || isRetiredModel(profile) || checked.has(profile.id)) return null;
    checked.add(profile.id);
    const stored = byId.get(profile.id);
    if (stored && (native || isNativeLocal(stored)) && (!native || !matchesNativeLocal(stored, stored.id))) return null;
    if (existing.has(profile.id) !== Boolean(stored)) return null;
    if (stored) {
      const endpoint = stored.baseURL?.replace(/^http:\/\/localhost:/, 'http://127.0.0.1:');
      if (stored.provider !== profile.provider || stored.modelId !== profile.modelId
        || (stored.baseURL !== profile.baseURL && endpoint !== profile.baseURL)
        || (profile.provider === 'api' && (stored.apiKey !== profile.apiKey
          || stored.environmentKey !== profile.environmentKey || stored.apiFormat !== profile.apiFormat
          || stored.providerId !== profile.providerId || stored.wireApi !== profile.wireApi))) {
        return null;
      }
      continue;
    }
    if (isBuiltinProfile(profile.id) || !profile.id.startsWith('onboarding:')) return null;
    validateProfileProviderRefs(profile, config);
    byId.set(profile.id, { ...profile, isBuiltin: false });
  }

  const { defaultProfileId } = selection;
  const fastProfileId = config.fastProfileId ?? selection.fastProfileId;
  if (!checked.has(defaultProfileId) || (fastProfileId && !byId.has(fastProfileId))) return null;
  const next = { ...config, profiles: Array.from(byId.values()), defaultProfileId, fastProfileId };
  // The settings JSON is unrelated to this transaction.
  if (overrideConfig) await saveConfig(next);
  else await saveModelConfigState(extractModelConfigState(next), { source: config });
  if (request === selectionRequests.defaultProfileId) localPreparation.committed(verified);
  return { defaultProfileId, fastProfileId: fastProfileId ?? null };
}

// The reset marker is IPC-only. Native must survive TOML's lack of nulls.
function storedHarness(value: Profile['harness']): string | undefined {
  return value === 'auto' ? undefined : value === null ? '' : value;
}

/**
 * Add a new custom profile
 */
export async function addProfile(profile: Profile): Promise<void> {
  if (isNativeLocal(profile)) throw new Error('Use Local setup to add a verified model.');
  if (isBuiltinProfile(profile.id)) {
    throw new Error('Cannot add a profile with a built-in ID');
  }

  const config = await loadConfigWithModelState();

  // Validate provider references exist
  validateProfileProviderRefs(profile, config);
  if (!config.profiles) {
    config.profiles = getDefaultProfilesConfig().profiles;
  }

  // Check for duplicate ID
  if (config.profiles.some(p => p.id === profile.id)) {
    throw new Error(`Profile with ID ${profile.id} already exists`);
  }

  config.profiles.push({
    ...profile,
    harness: storedHarness(profile.harness),
    isBuiltin: false,
  });
  await saveConfig(config);
}

/**
 * Update an existing profile (both builtin and custom)
 * Builtin profiles can have their settings customized (permissions, disabled tools, etc.)
 * They are stored in config.profiles with their customizations
 */
export async function updateProfile(profileId: string, updates: Partial<Profile>): Promise<void> {
  const config = await loadConfigWithModelState();
  if (!config.profiles) {
    config.profiles = [];
  }

  // Validate provider references exist
  validateProfileProviderRefs(updates, config);

  const isBuiltin = isBuiltinProfile(profileId);
  const index = config.profiles.findIndex(p => p.id === profileId);
  const current = config.profiles[index];
  if (current && matchesNativeLocal(current, profileId) && updates.harness !== undefined
    && Object.keys(updates).length === 1) {
    // Only a preference on an existing verified profile. Setup still owns the route.
    const next = { ...current, harness: storedHarness(updates.harness) };
    if (!matchesNativeLocal(next, profileId)) throw new Error('Invalid Local harness.');
    let verified: VerifiedSelection | undefined;
    if (next.harness !== undefined) {
      const { requireNativeLocal } = await import('./handlers/nativeLocal');
      verified = await requireNativeLocal(current.modelId);
      const { getCodexClient } = await import('./utils/codexServiceBridge');
      const { data, source } = await getCodexClient().interpreterHarnessList({ providerId: 'local', model: current.modelId });
      const { readHarnessCatalog, offeredHarness } = await import('../shared/interpreterHarness');
      if (source.legacy || !offeredHarness(readHarnessCatalog(data, source), next.harness)) {
        throw new Error('Local harness unavailable.');
      }
    }
    config.profiles[index] = next;
    await saveConfig(config);
    if (config.defaultProfileId === profileId && current.harness !== next.harness) {
      localPreparation.retire();
      if (verified) localPreparation.committed(verified);
    }
    return;
  }
  if (updates.codexProfileId === 'local' || (current && isNativeLocal(current))) {
    throw new Error('Use Local setup to choose a verified model.');
  }
  // Only an explicit reset clears an override. JSON partial edits can omit it.
  const harness = updates.harness === undefined
    ? config.profiles[index]?.harness
    : storedHarness(updates.harness);

  if (isBuiltin) {
    // For builtin profiles, get the base defaults and merge with updates
    const defaults = getBuiltinProfileDefaults(profileId);
    if (!defaults) {
      throw new Error(`Builtin profile ${profileId} not found`);
    }

    const updatedProfile = {
      ...defaults,
      ...updates,
      harness,
      id: profileId, // Prevent ID from being changed
      isBuiltin: true, // Keep builtin flag
    };

    if (index !== -1) {
      // Update existing customized builtin profile
      config.profiles[index] = updatedProfile;
    } else {
      // Add customized builtin profile to storage
      config.profiles.push(updatedProfile);
    }
  } else {
    // Custom profile - must exist
    if (index === -1) {
      throw new Error(`Profile ${profileId} not found`);
    }

    config.profiles[index] = {
      ...config.profiles[index],
      ...updates,
      harness,
      id: profileId, // Prevent ID from being changed
      isBuiltin: false, // Ensure it stays non-builtin
    };
  }

  await saveConfig(config);
}

/**
 * Delete a custom profile
 */
export async function deleteProfile(profileId: string): Promise<void> {
  if (isBuiltinProfile(profileId)) {
    throw new Error('Cannot delete built-in profiles');
  }

  const config = await loadConfigWithModelState();
  if (!config.profiles) return;

  config.profiles = config.profiles.filter(p => p.id !== profileId);

  // Clear selected/fast pointers if they point to the deleted profile
  const wasDefault = config.defaultProfileId === profileId;
  if (wasDefault) {
    delete config.defaultProfileId;
  }
  if (config.fastProfileId === profileId) {
    delete config.fastProfileId;
  }

  await saveConfig(config);
  if (wasDefault) localPreparation.committed();
}

/**
 * Get the selected profile ID for new agents.
 * Returns null if no profile has been selected yet.
 */
export async function getDefaultProfileId(): Promise<string | null> {
  const config = await loadConfigWithModelState();
  return config.defaultProfileId ?? null;
}

// A slow initial read can be retried after a newer selection committed.
// Never turn that fresh read into authorization for the earlier request.
const selectionRequests = { defaultProfileId: 0, fastProfileId: 0 };
async function selectProfile(slot: keyof typeof selectionRequests, profileId: string): Promise<void> {
  const request = ++selectionRequests[slot];
  const config = await loadConfigWithModelState();
  if (request !== selectionRequests[slot]) throw new ModelConfigChanged();
  const selected = config.profiles?.find(profile => profile.id === profileId);
  if (!selected) throw new Error(`Profile ${profileId} not found`);
  if (isRetiredModel(selected)) throw new Error(RETIRED_MODEL_MESSAGE);
  let verified: VerifiedSelection | undefined;
  if (isNativeLocal(selected)) {
    if (!matchesNativeLocal(selected, profileId)) throw new Error('Invalid built-in Local profile.');
    const { requireNativeLocal } = await import('./handlers/nativeLocal');
    verified = await requireNativeLocal(selected.modelId);
    if (request !== selectionRequests[slot]) throw new ModelConfigChanged();
  }
  config[slot] = profileId;
  await saveConfig(config);
  if (slot === 'defaultProfileId' && request === selectionRequests[slot]) localPreparation.committed(verified);
}

export async function setDefaultProfileId(profileId: string): Promise<void> {
  return selectProfile('defaultProfileId', profileId);
}

/**
 * Get the selected profile for new agents (full profile object).
 * Returns null if no profile has been selected.
 */
export async function getDefaultProfile(): Promise<Profile | null> {
  const profileId = await getDefaultProfileId();
  if (!profileId) return null;
  const profile = await getProfile(profileId);
  return profile || null;
}

/**
 * Get the global fast profile ID used by subagent tooling.
 */
export async function getFastProfileId(): Promise<string | null> {
  const config = await loadConfigWithModelState();
  return config.fastProfileId ?? null;
}

/**
 * Set the global fast profile ID used by subagent tooling.
 */
export async function setFastProfileId(profileId: string): Promise<void> {
  return selectProfile('fastProfileId', profileId);
}

/**
 * Get the global fast profile (full profile object).
 */
export async function getFastProfile(): Promise<Profile | null> {
  const profileId = await getFastProfileId();
  if (!profileId) return null;
  const profile = await getProfile(profileId);
  return profile || null;
}

/**
 * Reset a built-in profile to its original defaults
 */
export async function resetProfile(profileId: string): Promise<Profile> {
  const defaults = getBuiltinProfileDefaults(profileId);
  if (!defaults) {
    throw new Error(`Profile ${profileId} is not a built-in profile and cannot be reset`);
  }

  const config = await loadConfigWithModelState();
  if (!config.profiles) {
    config.profiles = getDefaultProfilesConfig().profiles;
  }

  // Find and update or add the profile
  const index = config.profiles.findIndex(p => p.id === profileId);
  if (index !== -1) {
    config.profiles[index] = { ...defaults };
  } else {
    config.profiles.push({ ...defaults });
  }

  await saveConfig(config);
  return defaults;
}

// Background Opacity Configuration Functions

/**
 * Get the background opacity setting (0-1 range)
 * Defaults to a translucent but readable surface if not set.
 */
export async function getBackgroundOpacity(): Promise<number> {
  const config = await loadConfig();
  return config.backgroundOpacity ?? DEFAULT_BACKGROUND_OPACITY;
}

/**
 * Set the background opacity setting (0-1 range)
 */
export async function setBackgroundOpacity(opacity: number): Promise<void> {
  if (opacity < 0 || opacity > 1) {
    throw new Error('Background opacity must be between 0 and 1');
  }

  await updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    backgroundOpacity: opacity,
  }));
}

// Zoom Configuration Functions

/**
 * Get the interface zoom factor
 * Defaults to 1 if not set
 */
export async function getZoomFactor(): Promise<number> {
  const config = await loadConfigForRead('zoom factor');
  return config.zoomFactor ?? 1;
}

/**
 * Set the interface zoom factor
 */
export async function setZoomFactor(zoomFactor: number): Promise<void> {
  if (!Number.isFinite(zoomFactor) || zoomFactor < 0.5 || zoomFactor > 3) {
    throw new Error('Zoom factor must be between 0.5 and 3');
  }

  await updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    zoomFactor,
  }));
}

// Theme Configuration Functions

/**
 * Get the theme setting
 * Defaults to 'system' if not set
 */
export async function getTheme(): Promise<'light' | 'dark' | 'system'> {
  const config = await loadConfigForRead('theme');
  return config.theme ?? 'system';
}

/**
 * Set the theme setting
 */
export async function setTheme(theme: 'light' | 'dark' | 'system'): Promise<void> {
  await updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    theme,
  }));
}

// Language Configuration Functions

/**
 * Get the language setting
 * Returns null if not set (auto-detect from OS)
 */
export async function getLanguage(): Promise<string | null> {
  const config = await loadConfigForRead('language');
  return config.language ?? null;
}

/**
 * Set the language setting
 */
export async function setLanguage(language: string): Promise<void> {
  await updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    language: language as SettingsSnapshot['language'],
  }));

  const resolvedStripChineseCharacters = resolveStripChineseCharactersForLanguage(
    DEFAULT_STT_SETTINGS.stripChineseCharacters,
    language,
  );

  const config = await loadConfig();
  const currentSttSettings = config.stt ?? { ...DEFAULT_STT_SETTINGS, backend: getDefaultSttBackendForPlatform() };
  if (currentSttSettings.stripChineseCharacters === resolvedStripChineseCharacters) {
    return;
  }

  config.stt = {
    ...currentSttSettings,
    stripChineseCharacters: resolvedStripChineseCharacters,
  };
  await saveConfig(config);
}

// Primary Color Configuration Functions

/**
 * Get the primary color setting
 * Defaults to 'blue' if not set
 */
export async function getPrimaryColor(): Promise<string> {
  const config = await loadConfig();
  return config.primaryColor ?? 'blue';
}

/**
 * Set the primary color setting
 */
export async function setPrimaryColor(color: string): Promise<void> {
  if (!isValidPrimaryColor(color)) {
    throw new Error(`Invalid primary color: ${color}. Valid options: ${PRIMARY_COLOR_IDS.join(', ')}`);
  }
  await updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    primaryColor: color,
  }));
}

// Text-to-Speech Settings Functions

/**
 * Get the text-to-speech settings
 */
export async function getTtsSettings(): Promise<TtsSettings> {
  const config = await loadConfig();
  if (!hasValidTtsSettings(config.tts)) {
    config.tts = { ...DEFAULT_TTS_SETTINGS };
    await saveConfig(config);
  }
  return config.tts;
}

/**
 * Set text-to-speech settings
 */
export async function setTtsSettings(settings: TtsSettings): Promise<void> {
  if (!getTtsModelById(settings.modelId)) {
    throw new Error(`Invalid TTS model ID: ${settings.modelId}`);
  }
  if (!(TTS_PROVIDERS as readonly string[]).includes(settings.provider)) {
    throw new Error(`Invalid TTS provider: ${settings.provider}`);
  }
  if (!Number.isInteger(settings.voiceId) || settings.voiceId < 0) {
    throw new Error('voiceId must be a non-negative integer');
  }
  if (!Number.isFinite(settings.speed) || settings.speed <= 0) {
    throw new Error('speed must be a positive number');
  }
  if (!Number.isFinite(settings.pitch) || settings.pitch < -5 || settings.pitch > 5) {
    throw new Error('pitch must be between -5 and 5 semitones');
  }
  if (typeof settings.readAssistantMessages !== 'boolean') {
    throw new Error('readAssistantMessages must be a boolean');
  }
  if (typeof settings.autotuneEnabled !== 'boolean') {
    throw new Error('autotuneEnabled must be a boolean');
  }

  const config = await loadConfig();
  config.tts = settings;
  await saveConfig(config);
}

// Speech-to-Text Settings Functions

/**
 * Get the speech-to-text settings
 */
export async function getSttSettings(): Promise<SttSettings> {
  const config = await loadConfig();
  if (!config.stt) {
    config.stt = { ...DEFAULT_STT_SETTINGS, backend: getDefaultSttBackendForPlatform() };
    await saveConfig(config);
  }
  // Backfill new fields for existing configs
  let needsSave = false;
  if (typeof config.stt.sendCommand !== 'string') {
    config.stt.sendCommand = DEFAULT_STT_SETTINGS.sendCommand;
    needsSave = true;
  }
  if (typeof config.stt.stripChineseCharacters !== 'boolean') {
    config.stt.stripChineseCharacters = DEFAULT_STT_SETTINGS.stripChineseCharacters;
    needsSave = true;
  }
  if (typeof config.stt.newChatCommand !== 'string') {
    config.stt.newChatCommand = DEFAULT_STT_SETTINGS.newChatCommand;
    needsSave = true;
  }
  if (!config.stt.voiceMode) {
    config.stt.voiceMode = DEFAULT_STT_SETTINGS.voiceMode;
    needsSave = true;
  }
  if (!Array.isArray(config.stt.ambientTriggerPhrases) || config.stt.ambientTriggerPhrases.some((phrase) => typeof phrase !== 'string')) {
    config.stt.ambientTriggerPhrases = [...DEFAULT_STT_SETTINGS.ambientTriggerPhrases];
    needsSave = true;
  }
  config.stt.ambientTriggerPhrases = normalizeAmbientPhrases(
    config.stt.ambientTriggerPhrases,
    DEFAULT_STT_SETTINGS.ambientTriggerPhrases,
  );
  if (!Array.isArray(config.stt.ambientEndPhrases) || config.stt.ambientEndPhrases.some((phrase) => typeof phrase !== 'string')) {
    config.stt.ambientEndPhrases = [...DEFAULT_STT_SETTINGS.ambientEndPhrases];
    needsSave = true;
  }
  config.stt.ambientEndPhrases = normalizeAmbientPhrases(
    config.stt.ambientEndPhrases,
    DEFAULT_STT_SETTINGS.ambientEndPhrases,
  );
  if ('ambientTriggerWord' in config.stt) {
    delete (config.stt as Record<string, unknown>).ambientTriggerWord;
    needsSave = true;
  }
  if ('ambientEndPhrase' in config.stt) {
    delete (config.stt as Record<string, unknown>).ambientEndPhrase;
    needsSave = true;
  }
  if ('interimIntervalMs' in config.stt) {
    delete (config.stt as Record<string, unknown>).interimIntervalMs;
    needsSave = true;
  }
  const resolvedStripChineseCharacters = resolveStripChineseCharactersForLanguage(
    config.stt.stripChineseCharacters,
    config.language ?? null,
  );
  if (config.stt.stripChineseCharacters !== resolvedStripChineseCharacters) {
    config.stt.stripChineseCharacters = resolvedStripChineseCharacters;
    needsSave = true;
  }
  if (needsSave) {
    await saveConfig(config);
  }
  return config.stt;
}

/**
 * Set speech-to-text settings
 */
export async function setSttSettings(settings: SttSettings): Promise<void> {
  if (!(STT_BACKENDS as readonly string[]).includes(settings.backend)) {
    throw new Error(`Invalid STT backend: ${settings.backend}`);
  }

  if (process.platform === 'win32' && settings.backend !== 'moonshine') {
    throw new Error('Windows only supports the moonshine STT backend');
  }

  if (!Number.isFinite(settings.silenceTimeoutMs)
      || settings.silenceTimeoutMs < STT_MIN_SILENCE_TIMEOUT_MS
      || settings.silenceTimeoutMs > STT_MAX_SILENCE_TIMEOUT_MS) {
    throw new Error(`silenceTimeoutMs must be between ${STT_MIN_SILENCE_TIMEOUT_MS} and ${STT_MAX_SILENCE_TIMEOUT_MS}`);
  }

  if (!Number.isFinite(settings.fastSentenceSilenceTimeoutMs)
      || settings.fastSentenceSilenceTimeoutMs < STT_MIN_FAST_SENTENCE_TIMEOUT_MS
      || settings.fastSentenceSilenceTimeoutMs > STT_MAX_FAST_SENTENCE_TIMEOUT_MS) {
    throw new Error(`fastSentenceSilenceTimeoutMs must be between ${STT_MIN_FAST_SENTENCE_TIMEOUT_MS} and ${STT_MAX_FAST_SENTENCE_TIMEOUT_MS}`);
  }

  if (!Number.isFinite(settings.previewBeforeSendMs)
      || settings.previewBeforeSendMs < STT_MIN_PREVIEW_BEFORE_SEND_MS
      || settings.previewBeforeSendMs > STT_MAX_PREVIEW_BEFORE_SEND_MS) {
    throw new Error(`previewBeforeSendMs must be between ${STT_MIN_PREVIEW_BEFORE_SEND_MS} and ${STT_MAX_PREVIEW_BEFORE_SEND_MS}`);
  }

  if (!Array.isArray(settings.ambientTriggerPhrases) || settings.ambientTriggerPhrases.length === 0) {
    throw new Error('ambientTriggerPhrases must contain at least one phrase');
  }

  if (!Array.isArray(settings.ambientEndPhrases) || settings.ambientEndPhrases.length === 0) {
    throw new Error('ambientEndPhrases must contain at least one phrase');
  }

  if (typeof settings.stripChineseCharacters !== 'boolean') {
    throw new Error('stripChineseCharacters must be a boolean');
  }

  const config = await loadConfig();
  config.stt = {
    ...settings,
    stripChineseCharacters: resolveStripChineseCharactersForLanguage(
      settings.stripChineseCharacters,
      config.language ?? null,
    ),
  };
  await saveConfig(config);
}

// Last Workspace Functions

export async function getSimpleWorkspaceSetting(): Promise<string | null> {
  const config = await loadConfig();
  return config.simpleWorkspacePath ?? null;
}

export async function setSimpleWorkspaceSetting(workspacePath: string): Promise<void> {
  const config = await loadConfig();
  config.simpleWorkspacePath = workspacePath;
  config.simpleProjectPath = primaryProject(config) ?? undefined;
  await saveConfig(config);
}

export async function getSimpleProjectSetting(): Promise<{ activePath: string | null; recentPaths: string[] }> {
  const config = await loadConfig();
  return {
    activePath: config.simpleProjectPath ?? null,
    recentPaths: config.simpleRecentProjectPaths ?? [],
  };
}

export async function setSimpleProjectSetting(projectPath: string, options?: { activate?: boolean; workspace?: string }): Promise<void> {
  const config = await loadConfig();
  const recent = [projectPath, ...(config.simpleRecentProjectPaths ?? []).filter((path) => path !== projectPath)].slice(0, 20);
  if (options?.activate !== false) {
    if (options?.workspace && options.workspace !== config.simpleWorkspacePath) throw new Error('Workspace changed');
    setPrimaryProject(config, projectPath);
    config.simpleProjectPath = projectPath;
  }
  config.simpleRecentProjectPaths = recent;
  await saveConfig(config);
}

export async function getSimpleOpenProjectPaths(): Promise<string[]> {
  const config = await loadConfig();
  return Array.from(new Set(config.simpleOpenProjectPaths ?? []));
}

export async function setSimpleOpenProjectPaths(projectPaths: string[]): Promise<void> {
  const config = await loadConfig();
  config.simpleOpenProjectPaths = Array.from(new Set(projectPaths));
  await saveConfig(config);
}

/**
 * Get the last opened workspace path
 */
export async function getLastWorkspace(): Promise<string | null> {
  const config = await loadConfig();
  return config.lastWorkspace ?? null;
}

/**
 * Set the last opened workspace path
 */
export async function setLastWorkspace(workspacePath: string | null): Promise<void> {
  const config = await loadConfig();
  config.lastWorkspace = workspacePath;
  await saveConfig(config);
}

// Recent Folders Configuration Functions

const MAX_RECENT_FOLDERS = 10;

/**
 * Get recent folders list
 */
export async function getRecentFolders(): Promise<RecentFolder[]> {
  const config = await loadConfigForRead('recent folders');
  return config.recentFolders || [];
}

/**
 * Add a folder to recent list
 */
export async function addRecentFolder(folderPath: string): Promise<void> {
  const config = await loadConfig();
  if (!config.recentFolders) {
    config.recentFolders = [];
  }

  const name = basename(folderPath) || folderPath;

  // Remove if already exists
  config.recentFolders = config.recentFolders.filter(f => f.path !== folderPath);

  // Add to front with current timestamp
  config.recentFolders.unshift({
    path: folderPath,
    name,
    lastOpened: Date.now(),
  });

  // Keep only the most recent MAX_RECENT_FOLDERS
  if (config.recentFolders.length > MAX_RECENT_FOLDERS) {
    config.recentFolders = config.recentFolders.slice(0, MAX_RECENT_FOLDERS);
  }

  await saveConfig(config);
}

/**
 * Clear recent folders list
 */
export async function clearRecentFolders(): Promise<void> {
  const config = await loadConfig();
  config.recentFolders = [];
  await saveConfig(config);
}

// =============================================================================
// Agent Settings Functions
// =============================================================================

/**
 * Get the maximum steps setting for agent tasks
 * Defaults to 1000 if not set
 */
export async function getMaxSteps(): Promise<number> {
  const config = await loadConfig();
  return config.maxSteps ?? DEFAULT_MAX_STEPS;
}

/**
 * Synchronous version for use in hot paths - uses cached config
 * Falls back to default if cache is empty
 */
export function getMaxStepsSync(): number {
  if (overrideConfig) return overrideConfig.maxSteps ?? DEFAULT_MAX_STEPS;
  return readStoreValue('maxSteps') ?? DEFAULT_MAX_STEPS;
}

/**
 * Set the maximum steps setting for agent tasks
 */
export async function setMaxSteps(maxSteps: number): Promise<void> {
  if (maxSteps < 1) {
    throw new Error('maxSteps must be at least 1');
  }
  if (maxSteps > 10000) {
    throw new Error('maxSteps cannot exceed 10000');
  }

  await updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    maxSteps,
  }));
}

/**
 * Get the maximum subagent nesting depth
 * Defaults to 5 if not set
 */
export async function getMaxSubagentDepth(): Promise<number> {
  const config = await loadConfig();
  return config.maxSubagentDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH;
}

/**
 * Synchronous version for use in hot paths - uses cached config
 * Falls back to default if cache is empty
 */
export function getMaxSubagentDepthSync(): number {
  if (overrideConfig) return overrideConfig.maxSubagentDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH;
  return readStoreValue('maxSubagentDepth') ?? DEFAULT_MAX_SUBAGENT_DEPTH;
}

/**
 * Set the maximum subagent nesting depth
 */
export async function setMaxSubagentDepth(depth: number): Promise<void> {
  if (depth < 1) {
    throw new Error('maxSubagentDepth must be at least 1');
  }
  if (depth > 20) {
    throw new Error('maxSubagentDepth cannot exceed 20');
  }

  await updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    maxSubagentDepth: depth,
  }));
}

/**
 * Get the maximum number of task-list auto-continuations per conversation
 * Defaults to 10 if not set
 */
export async function getAutoContinuationLimit(): Promise<number> {
  const config = await loadConfig();
  return config.autoContinuationLimit ?? DEFAULT_AUTO_CONTINUATION_LIMIT;
}

/**
 * Synchronous version for use in hot paths - uses cached config
 * Falls back to default if cache is empty
 */
export function getAutoContinuationLimitSync(): number {
  if (overrideConfig) return overrideConfig.autoContinuationLimit ?? DEFAULT_AUTO_CONTINUATION_LIMIT;
  return readStoreValue('autoContinuationLimit') ?? DEFAULT_AUTO_CONTINUATION_LIMIT;
}

/**
 * Set the maximum number of task-list auto-continuations per conversation
 * 0 disables auto-continuation entirely.
 */
export async function setAutoContinuationLimit(limit: number): Promise<void> {
  if (!Number.isInteger(limit)) {
    throw new Error('autoContinuationLimit must be an integer');
  }
  if (limit < 0) {
    throw new Error('autoContinuationLimit cannot be negative');
  }
  if (limit > 100) {
    throw new Error('autoContinuationLimit cannot exceed 100');
  }

  await updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    autoContinuationLimit: limit,
  }));
}

/**
 * Get persistent custom instructions configured in Settings -> General.
 */
export async function getCustomInstructions(): Promise<string | null> {
  const config = await loadConfig();
  return normalizeCustomInstructions(config.customInstructions);
}

export async function getOnboardingCustomInstructionsDraft(): Promise<string> {
  const state = await getOnboardingState();
  return state.interviewResult?.customInstructionsDraft.trim() ?? '';
}

/**
 * Set persistent custom instructions configured in Settings -> General.
 * Empty/whitespace instructions clear the saved value.
 */
export async function setCustomInstructions(customInstructions: string): Promise<string | null> {
  if (typeof customInstructions !== 'string') {
    throw new Error('customInstructions must be a string');
  }

  const normalized = normalizeCustomInstructions(customInstructions);
  const config = await loadConfig();
  if (normalized) {
    config.customInstructions = normalized;
  } else {
    delete config.customInstructions;
  }
  await saveConfig(config);

  return normalized;
}

// =============================================================================
// Boolean UI Settings (generic)
// =============================================================================

import { BOOLEAN_UI_SETTINGS, type BooleanUISettingId } from '../shared/booleanSettings';

export async function getBooleanUISetting(id: BooleanUISettingId): Promise<boolean> {
  const config = await loadConfigForRead(`boolean setting '${id}'`);
  return (config[id] as boolean | undefined) ?? BOOLEAN_UI_SETTINGS[id].default;
}

export async function setBooleanUISetting(id: BooleanUISettingId, value: boolean): Promise<void> {
  await updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    [id]: value,
  }));
}

export function getBooleanUISettingSync(id: BooleanUISettingId): boolean {
  if (overrideConfig) return (overrideConfig[id] as boolean | undefined) ?? BOOLEAN_UI_SETTINGS[id].default;
  return (readStoreValue(id) as boolean | undefined) ?? BOOLEAN_UI_SETTINGS[id].default;
}

/**
 * Get the Interpreter Overlay settings.
 */
export async function getInterpreterOverlaySettings(): Promise<InterpreterOverlaySettings> {
  const config = await loadConfig();
  return sanitizeInterpreterOverlaySettings(config.interpreterOverlay);
}

/**
 * Set the Interpreter Overlay settings.
 */
export async function setInterpreterOverlaySettings(
  settings: InterpreterOverlaySettings,
): Promise<InterpreterOverlaySettings> {
  const config = await loadConfig();
  const nextSettings = sanitizeInterpreterOverlaySettings(settings);
  config.interpreterOverlay = nextSettings;
  await saveConfig(config);
  return nextSettings;
}

/**
 * Synchronous version for use in startup paths.
 */
export function getInterpreterOverlaySettingsSync(): InterpreterOverlaySettings {
  if (overrideConfig) {
    return sanitizeInterpreterOverlaySettings(overrideConfig.interpreterOverlay);
  }

  return sanitizeInterpreterOverlaySettings(
    readStoreConfigSync().interpreterOverlay ?? DEFAULT_INTERPRETER_OVERLAY_SETTINGS,
  );
}

/**
 * Get whether the "What's new" video has been dismissed
 * Defaults to false if not set
 */
export async function getWhatsNewDismissed(): Promise<boolean> {
  const config = await loadConfig();
  return config.whatsNewDismissed ?? false;
}

/**
 * Set whether the "What's new" video has been dismissed
 */
export async function setWhatsNewDismissed(dismissed: boolean): Promise<void> {
  const config = await loadConfig();
  config.whatsNewDismissed = dismissed;
  await saveConfig(config);
}

export async function getDismissedTopNoticeVersion(noticeId: string): Promise<string> {
  const config = await loadConfig();
  return config.dismissedTopNoticeVersions?.[noticeId] ?? '';
}

export async function setDismissedTopNoticeVersion(noticeId: string, version: string): Promise<void> {
  const config = await loadConfig();
  config.dismissedTopNoticeVersions = {
    ...(config.dismissedTopNoticeVersions ?? {}),
    [noticeId]: version,
  };
  await saveConfig(config);
}

/**
 * Get the last dismissed release-notes version.
 * Returns '' if never dismissed.
 */
export async function getLastDismissedReleaseNotesVersion(): Promise<string> {
  const config = await loadConfig();
  const v = config.lastDismissedReleaseNotesVersion;
  // Legacy configs stored a number — coerce to string for comparison.
  return v == null ? '' : String(v);
}

/**
 * Persist the last dismissed release-notes version (a RELEASE_NOTES_VERSION string).
 */
export async function setLastDismissedReleaseNotesVersion(version: string): Promise<void> {
  const config = await loadConfig();
  config.lastDismissedReleaseNotesVersion = version;
  await saveConfig(config);
}

/**
 * Get the last dismissed interview-invite version.
 * Returns '' if never dismissed.
 */
export async function getLastDismissedInterviewInviteVersion(): Promise<string> {
  const config = await loadConfig();
  return config.lastDismissedInterviewInviteVersion ?? '';
}

/**
 * Persist the last dismissed interview-invite version.
 */
export async function setLastDismissedInterviewInviteVersion(version: string): Promise<void> {
  const config = await loadConfig();
  config.lastDismissedInterviewInviteVersion = version;
  await saveConfig(config);
}

export async function getAppLaunchCount(): Promise<number> {
  const config = await loadConfig();
  return config.appLaunchCount ?? 0;
}

export async function incrementAppLaunchCount(): Promise<number> {
  const config = await loadConfig();
  const nextCount = (config.appLaunchCount ?? 0) + 1;
  config.appLaunchCount = nextCount;
  await saveConfig(config);
  return nextCount;
}
// =============================================================================
// User Info Functions
// =============================================================================

/**
 * Get the user's display name
 * Returns null if not set (indicates onboarding not completed)
 */
export async function getUserName(): Promise<string | null> {
  const config = await loadConfig();
  return config.userName ?? null;
}

/**
 * Set the user's display name
 */
export async function setUserName(name: string): Promise<void> {
  const config = await loadConfig();
  config.userName = name;
  await saveConfig(config);
}

/**
 * Clear the user's display name (resets to null for onboarding re-entry)
 */
export async function clearUserName(): Promise<void> {
  const config = await loadConfig();
  delete config.userName;
  await saveConfig(config);
}

/**
 * Get the telemetry enabled setting
 * Returns null if not set (indicates onboarding not completed for privacy step)
 */
export async function getTelemetryEnabled(): Promise<boolean | null> {
  const config = await loadConfig();
  return typeof config.telemetryEnabled === 'boolean' ? config.telemetryEnabled : null;
}

export async function getTelemetryPreference() {
  if (!overrideConfig) await ensureMigrated();
  const stamp = activeStamp();
  const config = overrideConfig ?? readMigratedConfig();
  if (!stamp || stamp !== activeStamp()) throw new Error(privacyConflict);
  if (privacyRevision?.stamp !== stamp) privacyRevision = { stamp, value: randomUUID() };
  const enabled = typeof config.telemetryEnabled === 'boolean' ? config.telemetryEnabled : null;
  return { enabled, revision: privacyRevision.value };
}

export async function setTelemetryEnabled(enabled: boolean, revision?: string): Promise<string | undefined> {
  if (typeof enabled !== 'boolean') throw new TypeError('Expected an explicit privacy choice');
  const receipt = await updateBaseConfig(config => {
    // Compare and commit in one synchronous turn. A stale or blind denial
    // still wins, but cannot authorize an opt-in queued behind its reply.
    const observed = privacyRevision;
    const matches = observed && observed.value === revision && observed.stamp === activeStamp();
    if (enabled && !matches) throw Object.assign(new Error(privacyConflict), { status: 409 });
    if (!enabled) {
      privacyRevision = matches ? { stamp: observed.stamp, value: randomUUID() } : undefined;
    }
    config.telemetryEnabled = enabled;
    return privacyRevision?.value;
  });

  clearTelemetryCache();
  return receipt;
}

// =============================================================================
// Global Disabled Tools Functions
// =============================================================================

/**
 * Get the global disabled tools list
 * All MCPs in this list are disabled for all agents
 */
export async function getGlobalDisabledTools(): Promise<string[]> {
  const config = await loadConfig();
  return config.globalDisabledTools ?? [];
}

/**
 * Synchronous version for use in hot paths - uses cached config
 */
export function getGlobalDisabledToolsSync(): string[] {
  if (overrideConfig) return overrideConfig.globalDisabledTools ?? [];
  return readStoreValue('globalDisabledTools') ?? [];
}

/**
 * Set the global disabled tools list
 */
export async function setGlobalDisabledTools(tools: string[]): Promise<void> {
  const config = await loadConfig();
  config.globalDisabledTools = tools;
  await saveConfig(config);
}

// =============================================================================
// MCP/Tool Settings Functions
// =============================================================================

/**
 * Get whether the agent is allowed to add tools from the store
 * Defaults to true if not set
 */
export async function getAllowAgentAddTools(): Promise<boolean> {
  const config = await loadConfig();
  return config.allowAgentAddTools ?? true;
}

/**
 * Synchronous version for use in hot paths - uses cached config
 */
export function getAllowAgentAddToolsSync(): boolean {
  if (overrideConfig) return overrideConfig.allowAgentAddTools ?? true;
  return readStoreValue('allowAgentAddTools') ?? true;
}

/**
 * Set whether the agent is allowed to add tools from the store
 */
export async function setAllowAgentAddTools(allowed: boolean): Promise<void> {
  await updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    allowAgentAddTools: allowed,
  }));
}

/**
 * Get whether local/stdio MCP servers are allowed
 * Defaults to false if not set (more secure)
 */
export async function getAllowLocalMcpServers(): Promise<boolean> {
  const config = await loadConfig();
  return config.allowLocalMcpServers ?? false;
}

/**
 * Synchronous version for use in hot paths - uses cached config
 */
export function getAllowLocalMcpServersSync(): boolean {
  if (overrideConfig) return overrideConfig.allowLocalMcpServers ?? false;
  return readStoreValue('allowLocalMcpServers') ?? false;
}

/**
 * Set whether local/stdio MCP servers are allowed
 */
export async function setAllowLocalMcpServers(allowed: boolean): Promise<void> {
  await updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    allowLocalMcpServers: allowed,
  }));
}

// =============================================================================
// Skills Settings Functions
// =============================================================================

/**
 * Get custom skill folder paths
 * Returns empty array if not set
 */
export async function getSkillFolders(): Promise<string[]> {
  const config = await loadConfig();
  return config.skillFolders ?? [];
}

/**
 * Set custom skill folder paths
 */
export async function setSkillFolders(folders: string[]): Promise<void> {
  await updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    skillFolders: [...folders],
  }));
}

/**
 * Get whether the model is allowed to edit the skills folder
 * Defaults to false if not set
 */
export async function getAllowModelSkillEditing(): Promise<boolean> {
  const config = await loadConfig();
  return config.allowModelSkillEditing ?? true;
}

/**
 * Synchronous version for use in hot paths - uses cached config
 */
export function getAllowModelSkillEditingSync(): boolean {
  if (overrideConfig) return overrideConfig.allowModelSkillEditing ?? true;
  return readStoreValue('allowModelSkillEditing') ?? true;
}

/**
 * Set whether the model is allowed to edit the skills folder
 */
export async function setAllowModelSkillEditing(allowed: boolean): Promise<void> {
  await updateSettingsSnapshot((snapshot) => ({
    ...snapshot,
    allowModelSkillEditing: allowed,
  }));
}

// =============================================================================
// User Email Functions (from onboarding Stay Connected screen)
// =============================================================================

/**
 * Get the user's email address
 * Returns null if not set
 */
export async function getUserEmail(): Promise<string | null> {
  const config = await loadConfig();
  return config.userEmail ?? null;
}

/**
 * Set the user's email address
 */
export async function setUserEmail(email: string): Promise<void> {
  const config = await loadConfig();
  config.userEmail = email;
  await saveConfig(config);
}

// =============================================================================
// Onboarding State Functions
// =============================================================================

/**
 * Get the explicit durable onboarding state.
 */
export async function getOnboardingState(): Promise<OnboardingState> {
  const config = await loadConfig();
  return config.onboardingState ?? createDefaultOnboardingState();
}

/**
 * Persist the explicit durable onboarding state.
 */
export async function setOnboardingState(onboardingState: OnboardingState): Promise<OnboardingState> {
  return updateBaseConfig(config => {
    const previous = config.onboardingState;
    config.onboardingState = {
      ...onboardingState,
      completed: previous?.completed === true || onboardingState.completed,
      completedStepIds: [...new Set([
        ...(previous?.completedStepIds ?? []),
        ...onboardingState.completedStepIds,
      ])],
    };
    return config.onboardingState;
  });
}

/**
 * Reset onboarding progress to the current default state.
 */
export async function resetOnboardingState(): Promise<void> {
  await updateBaseConfig(config => { config.onboardingState = createDefaultOnboardingState(); });
}

// =============================================================================
// Onboarding Persona Functions (derived from silent environment detection)
// =============================================================================

export interface OnboardingPersona {
  bucket: 'non-developer' | 'developer' | 'developer-local-ai';
  subCategories: string[];
  detectedProviders: string[];
}

/**
 * Get the onboarding persona derived from environment detection
 * Returns null if not set (detection hasn't run)
 */
export async function getOnboardingPersona(): Promise<OnboardingPersona | null> {
  const config = await loadConfig();
  return config.onboardingPersona ?? null;
}

/**
 * Set the onboarding persona from environment detection results
 */
export async function setOnboardingPersona(persona: OnboardingPersona): Promise<void> {
  const config = await loadConfig();
  config.onboardingPersona = persona;
  await saveConfig(config);
}

// =============================================================================
// Onboarding Permissions Functions
// =============================================================================

export interface OnboardingPermissions {
  readOutsideWorkspace: 'deny' | 'allow';
  writeFilesInWorkspace: boolean;
}

/**
 * Get the onboarding permissions settings
 * Mirrors the effective global file permission toggles.
 */
export async function getPermissions(): Promise<OnboardingPermissions> {
  const config = await loadConfig();
  const sandboxMode = config.codexSandboxMode ?? 'workspace-write';
  const readAccessMode = config.codexReadAccessMode ?? 'full-system';
  return {
    readOutsideWorkspace: readAccessMode === 'full-system' ? 'allow' : 'deny',
    writeFilesInWorkspace: sandboxMode !== 'read-only',
  };
}

/**
 * Set the onboarding permissions settings
 */
export async function setPermissions(perms: OnboardingPermissions): Promise<void> {
  const config = await loadConfig();
  config.codexReadAccessMode = perms.readOutsideWorkspace === 'allow' ? 'full-system' : 'workspace-only';
  config.codexSandboxMode = perms.writeFilesInWorkspace ? 'workspace-write' : 'read-only';
  await saveConfig(config);
}
