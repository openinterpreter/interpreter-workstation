import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chmod, mkdir, mkdtemp, readFile, readdir, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { stringify as stringifyToml } from 'smol-toml';

import { BUILTIN_PROVIDERS, type Provider } from '../shared/types/provider';
import { resolveInterpreterConfigFile, resolveLegacyInterpreterConfigFile } from '../shared/interpreterConfigPaths';
import { resolveInterpreterHome } from '../shared/interpreterHome';
import { createDefaultModelConfigState } from './modelConfigTomlStore';

declare const Bun: {
  TOML: {
    parse(input: string): unknown;
  };
};

const CONFIG_FILE = resolveInterpreterConfigFile();
const CONFIG_DIR = dirname(CONFIG_FILE);
const LEGACY_CONFIG_FILE = resolveLegacyInterpreterConfigFile();
const MODEL_CONFIG_FILE = join(resolveInterpreterHome(), 'config.toml');
const CORRUPTED_RECOVERY_CONFIG_FIXTURE = new URL('./test-fixtures/corrupted-recovery-config.toml', import.meta.url);
const USER_RESERVED_LOCAL_PROVIDER_CONFIG_FIXTURE = new URL('./test-fixtures/user-reserved-local-provider-config.toml', import.meta.url);
const mockHome = await mkdtemp(join(tmpdir(), 'model-recovery-'));
const MOCK_MODEL_CONFIG_FILE = join(mockHome, 'config.toml');
afterAll(async () => {
  for (const entry of await readdir(mockHome)) await unlink(join(mockHome, entry));
  await rmdir(mockHome);
});

const EXACT_REPEATED_RECOVERY_CONFIG_TOML = `# Interpreter user configuration
# Hosted model IDs must be "interpreter-smart", "interpreter-fast", or <provider>/<model_id>.
# Interpreter may repair or remove invalid [interpreter_app] profiles when it reloads this file.
# OpenAI, Groq, and OpenRouter API model IDs are validated against Interpreter's generated models.dev catalog.
# For API profiles, set base_url to the API root.
# Responses is the default API wire format. API profiles use wire_api = "chat" only when Chat Completions is explicitly enabled in Settings.

[interpreter_app]
default_profile_id = "onboarding:lmstudio-qwen-qwen3-5-4b"
profiles = [{ baseURL = "http://localhost:1234/v1", codexProfileId = "lmstudio", id = "onboarding:lmstudio-qwen-qwen3-5-4b", isBuiltin = false, modelId = "qwen/qwen3.5-4b", name = "Qwen3.5 4B (4B) (LM Studio)", provider = "local", providerId = "builtin:local" }, { baseURL = "http://localhost:11434/v1", id = "custom:1775658652876", isBuiltin = false, modelId = "qwen3.5:4b", name = "Qwen3.5:4b", provider = "local", providerId = "builtin:local" }]
storage_version = 1

[interpreter_app.providers]

[interpreter_app.providers."builtin:agent"]
createdAt = 0
id = "builtin:agent"
name = "CLI Agent"
type = "agent"
updatedAt = 0

[interpreter_app.providers."builtin:hosted"]
createdAt = 0
id = "builtin:hosted"
name = "Hosted"
type = "hosted"
updatedAt = 0

[interpreter_app.providers."builtin:local"]
createdAt = 0
id = "builtin:local"
name = "Local (Ollama / LM Studio)"
type = "local"
updatedAt = 0

[interpreter_app.providers."builtin:openai-oauth"]
createdAt = 0
id = "builtin:openai-oauth"
name = "OpenAI (OAuth)"
type = "openai-oauth"
updatedAt = 0

[model_providers.ollama-62be5c93]
base_url = "http://localhost:11434/v1"
name = "Ollama"
requires_openai_auth = false
wire_api = "responses"

[projects."/Users/example/Projects/interpreter-workstation"]
trust_level = "trusted"
# Interpreter user configuration
# Hosted model IDs must be "interpreter-smart", "interpreter-fast", or <provider>/<model_id>.
# Interpreter may repair or remove invalid [interpreter_app] profiles when it reloads this file.
# OpenAI, Groq, and OpenRouter API model IDs are validated against Interpreter's generated models.dev catalog.
# For API profiles, set base_url to the API root.
# Responses is the default API wire format. API profiles use wire_api = "chat" only when Chat Completions is explicitly enabled in Settings.
`;

const exactRepeatedRecoveryConfigSchema = z.object({
  interpreter_app: z.object({
    default_profile_id: z.literal('onboarding:lmstudio-qwen-qwen3-5-4b'),
    storage_version: z.literal(1),
    profiles: z.tuple([
      z.object({
        baseURL: z.literal('http://localhost:1234/v1'),
        codexProfileId: z.literal('lmstudio'),
        id: z.literal('onboarding:lmstudio-qwen-qwen3-5-4b'),
        isBuiltin: z.literal(false),
        modelId: z.literal('qwen/qwen3.5-4b'),
        name: z.literal('Qwen3.5 4B (4B) (LM Studio)'),
        provider: z.literal('local'),
        providerId: z.literal('builtin:local'),
      }),
      z.object({
        baseURL: z.literal('http://localhost:11434/v1'),
        id: z.literal('custom:1775658652876'),
        isBuiltin: z.literal(false),
        modelId: z.literal('qwen3.5:4b'),
        name: z.literal('Qwen3.5:4b'),
        provider: z.literal('local'),
        providerId: z.literal('builtin:local'),
      }),
    ]),
    providers: z.object({
      'builtin:agent': z.object({
        createdAt: z.literal(0),
        id: z.literal('builtin:agent'),
        name: z.literal('CLI Agent'),
        type: z.literal('agent'),
        updatedAt: z.literal(0),
      }),
      'builtin:hosted': z.object({
        createdAt: z.literal(0),
        id: z.literal('builtin:hosted'),
        name: z.literal('Hosted'),
        type: z.literal('hosted'),
        updatedAt: z.literal(0),
      }),
      'builtin:local': z.object({
        createdAt: z.literal(0),
        id: z.literal('builtin:local'),
        name: z.literal('Local (Ollama / LM Studio)'),
        type: z.literal('local'),
        updatedAt: z.literal(0),
      }),
      'builtin:openai-oauth': z.object({
        createdAt: z.literal(0),
        id: z.literal('builtin:openai-oauth'),
        name: z.literal('OpenAI (OAuth)'),
        type: z.literal('openai-oauth'),
        updatedAt: z.literal(0),
      }),
    }),
  }),
  model_providers: z.object({
    'ollama-62be5c93': z.object({
      base_url: z.literal('http://localhost:11434/v1'),
      name: z.literal('Ollama'),
      requires_openai_auth: z.literal(false),
      wire_api: z.literal('responses'),
    }),
  }),
  projects: z.object({
    '/Users/example/Projects/interpreter-workstation': z.object({
      trust_level: z.literal('trusted'),
    }),
  }),
});

function parseExactRepeatedRecoveryConfigToml(): Record<string, unknown> {
  return exactRepeatedRecoveryConfigSchema.parse(Bun.TOML.parse(EXACT_REPEATED_RECOVERY_CONFIG_TOML)) as Record<string, unknown>;
}

const corruptedRecoveryConfigSchema = z.object({
  interpreter_app: z.object({
    default_profile_id: z.literal('custom:1775687765769'),
    fast_profile_id: z.literal('onboarding:interpreter-fast'),
    storage_version: z.literal(1),
    profiles: z.array(z.object({
      id: z.string(),
      name: z.string(),
      modelId: z.string(),
      provider: z.string(),
      isBuiltin: z.boolean(),
      providerId: z.string().optional(),
    }).passthrough()),
    providers: z.object({
      'builtin:agent': z.object({ id: z.literal('builtin:agent') }).passthrough(),
      'builtin:hosted': z.object({ id: z.literal('builtin:hosted') }).passthrough(),
      'builtin:local': z.object({ id: z.literal('builtin:local') }).passthrough(),
      'builtin:openai-oauth': z.object({ id: z.literal('builtin:openai-oauth') }).passthrough(),
    }),
  }),
  model_providers: z.object({
    'ollama-62be5c9dfgdfgdfgdfgdf3': z.object({
      base_url: z.literal('http://localhost:11434/v1'),
      wire_api: z.literal('responses'),
    }).passthrough(),
    interpreter: z.object({
      base_url: z.literal('https://api.example.invalid/v0/openrouter'),
      experimental_bearer_token: z.string(),
      http_headers: z.object({
        'x-api-key': z.string(),
      }),
    }).passthrough(),
  }),
  projects: z.object({
    '/Users/example/Projects/interpreter-workstation': z.object({
      trust_level: z.literal('trusted'),
    }),
  }),
});

async function parseCorruptedRecoveryConfigFixture(): Promise<Record<string, unknown>> {
  const toml = await readFile(CORRUPTED_RECOVERY_CONFIG_FIXTURE, 'utf-8');
  return corruptedRecoveryConfigSchema.parse(Bun.TOML.parse(toml)) as Record<string, unknown>;
}

const userReservedLocalProviderConfigSchema = z.object({
  interpreter_app: z.object({
    default_profile_id: z.literal('onboarding:openai-gpt-5-4'),
    fast_profile_id: z.literal('custom:1774615299811'),
    storage_version: z.literal(1),
    profiles: z.array(z.object({
      id: z.string(),
      name: z.string(),
      modelId: z.string(),
      provider: z.string(),
      isBuiltin: z.boolean(),
    }).passthrough()),
    providers: z.object({
      'builtin:agent': z.object({ id: z.literal('builtin:agent') }).passthrough(),
      'builtin:hosted': z.object({ id: z.literal('builtin:hosted') }).passthrough(),
      'builtin:local': z.object({ id: z.literal('builtin:local') }).passthrough(),
      'builtin:openai-oauth': z.object({ id: z.literal('builtin:openai-oauth') }).passthrough(),
    }),
  }),
  model_providers: z.object({
    ollama: z.object({
      base_url: z.literal('http://localhost:11434/v1'),
      wire_api: z.literal('responses'),
    }),
  }),
  projects: z.object({
    'C:\\Users\\Example\\Downloads': z.object({
      trust_level: z.literal('trusted'),
    }),
  }),
});

async function parseUserReservedLocalProviderConfigFixture(): Promise<Record<string, unknown>> {
  const toml = await readFile(USER_RESERVED_LOCAL_PROVIDER_CONFIG_FIXTURE, 'utf-8');
  return userReservedLocalProviderConfigSchema.parse(Bun.TOML.parse(toml)) as Record<string, unknown>;
}

let userLayerConfig: Record<string, unknown> = {};
let configWriteFailure: Error | null = null;
let configValueWriteFailure: Error | null = null;

const mockConfigRead = mock(async () => ({
  config: {} as any,
  origins: {},
  layers: [
    {
      name: { type: 'user', file: MOCK_MODEL_CONFIG_FILE },
      version: '1',
      config: userLayerConfig,
      disabledReason: null,
    },
  ],
}));

const AUTH_CREDENTIAL_KEYS = new Set([
  'cli_auth_credentials_store',
  'mcp_oauth_credentials_store',
]);

const mockConfigBatchWrite = mock(async ({ edits }: { expectedVersion?: string; edits?: Array<{ keyPath: string; value: unknown }> }) => {
  const hasModelConfigEdit = (edits ?? []).some((e) => e.keyPath === 'interpreter_app');

  if (configWriteFailure && hasModelConfigEdit) {
    const error = configWriteFailure;
    configWriteFailure = null;
    throw error;
  }

  for (const edit of edits ?? []) {
    if (edit.keyPath === 'interpreter_app') {
      userLayerConfig = {
        ...userLayerConfig,
        interpreter_app: edit.value as Record<string, unknown>,
      };
    } else if (AUTH_CREDENTIAL_KEYS.has(edit.keyPath)) {
      userLayerConfig = {
        ...userLayerConfig,
        [edit.keyPath]: edit.value,
      };
    } else {
      throw new Error(`Unexpected key path in test mock: ${edit.keyPath}`);
    }
  }

  return {
    status: 'ok',
    version: '1',
    filePath: MOCK_MODEL_CONFIG_FILE,
    overriddenMetadata: null,
  } as any;
});

function removeReservedProviderFromToml(content: string, providerId: string): string {
  const lines = content.split(/\r?\n/);
  const nextLines: string[] = [];
  let skipSection = false;
  const sectionPrefixes = new Set([
    `model_providers.${providerId}`,
    `model_providers."${providerId}"`,
    `model_providers.'${providerId}'`,
  ]);

  const parseHeader = (line: string): string | null => {
    const match = line.trim().match(/^\[\[?\s*(.+?)\s*\]\]?(?:\s+#.*)?$/);
    return match?.[1] ?? null;
  };

  for (const line of lines) {
    const header = parseHeader(line);
    if (header) {
      skipSection = Array.from(sectionPrefixes).some((prefix) => header === prefix || header.startsWith(`${prefix}.`));
      if (skipSection) {
        continue;
      }
    }

    if (skipSection) {
      continue;
    }

    const normalized = line.trimStart();
    if (Array.from(sectionPrefixes).some((prefix) =>
      normalized.startsWith(`${prefix} `)
      || normalized.startsWith(`${prefix}=`)
      || normalized.startsWith(`${prefix}.`),
    )) {
      continue;
    }

    nextLines.push(line);
  }

  return nextLines.join(content.includes('\r\n') ? '\r\n' : '\n');
}

const mockConfigValueWrite = mock(async (keyPath: string, value: unknown) => {
  if (configValueWriteFailure) {
    const error = configValueWriteFailure;
    configValueWriteFailure = null;
    throw error;
  }

  if (value !== null) {
    throw new Error(`Unexpected value for test mock configValueWrite: ${String(value)}`);
  }
  if (!keyPath.startsWith('model_providers.')) {
    throw new Error(`Unexpected key path for test mock configValueWrite: ${keyPath}`);
  }

  const providerId = keyPath.replace('model_providers.', '');
  if ((userLayerConfig as any).model_providers && typeof (userLayerConfig as any).model_providers === 'object') {
    delete (userLayerConfig as any).model_providers[providerId];
  }

  try {
    const current = await readFile(MODEL_CONFIG_FILE, 'utf-8');
    await writeFile(MODEL_CONFIG_FILE, removeReservedProviderFromToml(current, providerId), 'utf-8');
  } catch {}

  return {
    status: 'ok',
    version: '1',
    filePath: MOCK_MODEL_CONFIG_FILE,
    overriddenMetadata: null,
  } as any;
});

mock.module('./utils/codexServiceBridge', () => ({
  getCodexClient: () => ({
    configRead: mockConfigRead,
    configBatchWrite: mockConfigBatchWrite,
    configValueWrite: mockConfigValueWrite,
  }),
}));

const broadcastEvent = mock((_channel: string, _event: unknown) => {});
mock.module('./handlers/broadcast', () => ({ broadcastEvent }));
const configStore = await import('./configStore');

async function recoveryFiles(directory = mockHome) {
  return (await readdir(directory)).filter(entry => /^config\..+\.toml$/.test(entry)).sort();
}

let originalConfig: string | null = null;
let originalLegacyConfig: string | null = null;
let originalModelConfig: string | null = null;

async function backupFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
}

async function restoreFile(filePath: string, content: string | null) {
  if (content !== null) {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, content, 'utf-8');
    return;
  }

  try {
    await unlink(filePath);
  } catch {}
}

async function removeMatchingFiles(directoryPath: string, pattern: RegExp) {
  try {
    const entries = await readdir(directoryPath);
    await Promise.all(entries
      .filter((entry) => pattern.test(entry))
      .map(async (entry) => {
        try {
          await unlink(join(directoryPath, entry));
        } catch {}
      }));
  } catch {}
}

async function backupConfig() {
  originalConfig = await backupFile(CONFIG_FILE);
  originalLegacyConfig = await backupFile(LEGACY_CONFIG_FILE);
  originalModelConfig = await backupFile(MODEL_CONFIG_FILE);
}

async function restoreConfig() {
  await restoreFile(CONFIG_FILE, originalConfig);
  await restoreFile(LEGACY_CONFIG_FILE, originalLegacyConfig);
  await restoreFile(MODEL_CONFIG_FILE, originalModelConfig);
  configStore.clearConfigCache();
}

async function writeConfig(config: Record<string, unknown>) {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf-8');
  configStore.clearConfigCache();
}

function buildProviders(): Record<string, Provider> {
  return Object.fromEntries(BUILTIN_PROVIDERS.map((provider) => [provider.id, provider])) as Record<string, Provider>;
}

await backupConfig();
afterAll(restoreConfig);

const AUTH_CREDENTIAL_DEFAULTS = {
  cli_auth_credentials_store: 'file',
  mcp_oauth_credentials_store: 'file',
};

beforeEach(() => {
  userLayerConfig = { ...AUTH_CREDENTIAL_DEFAULTS };
  configWriteFailure = null;
  configValueWriteFailure = null;
  broadcastEvent.mockClear();
  mockConfigRead.mockClear();
  mockConfigBatchWrite.mockClear();
  mockConfigValueWrite.mockClear();
  configStore.clearConfigCache();
});

describe('configStore model config TOML migration', () => {
  test('an ambiguous gateway is editable after restart but cannot become active by ID', async () => {
    await writeConfig({ agents: {} });
    const gateway = { id: 'mine', name: 'Gateway', provider: 'api', modelId: 'interpreter-smart',
      baseURL: 'https://gateway.example.test/v1', isBuiltin: false };
    userLayerConfig.interpreter_app = { providers: buildProviders(), profiles: [gateway],
      default_profile_id: gateway.id, fast_profile_id: gateway.id };
    await configStore.loadConfigWithModelState();
    configStore.clearConfigCache();
    const stored = await configStore.loadConfigWithModelState();
    expect(stored.profiles).toEqual([gateway]);
    expect(stored.retiredSelections).toEqual({ default: true, fast: true });
    await expect(configStore.setDefaultProfileId(gateway.id)).rejects.toThrow('Choose a provider');
    await expect(configStore.setFastProfileId(gateway.id)).rejects.toThrow('Choose a provider');
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(1);
    expect(await configStore.getDefaultProfile()).toBeNull();
    expect(await configStore.getFastProfile()).toBeNull();
  });

  test('legacy profile migration privately preserves the original and never replaces an earlier copy', async () => {
    const prior = { agents: {}, configVersion: 8, profiles: [], defaultProfileId: 'builtin:smart' };
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const backups = () => readdir(CONFIG_DIR).then(files =>
      files.filter(name => name.startsWith(basename(CONFIG_FILE) + '.pre-migration-v')));
    try {
      await writeConfig(prior);
      const before = await backups();
      for (const telemetryEnabled of [true, false]) {
        await writeConfig({ ...prior, telemetryEnabled });
        if (process.platform !== 'win32') await chmod(CONFIG_FILE, 0o644);
        const result = await configStore.loadConfigWithModelState();
        expect(result.lastMigrationBackupPath).toBeUndefined();
        expect(result.telemetryEnabled).toBe(telemetryEnabled);
        expect(result.defaultProfileId).toBeUndefined();
      }
      const created = (await backups()).filter(name => !before.includes(name));
      expect(created).toHaveLength(2);
      const settings: boolean[] = [];
      for (const name of created) {
        const path = join(CONFIG_DIR, name);
        if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
        const bytes = await readFile(path, 'utf8');
        const { telemetryEnabled } = JSON.parse(bytes);
        expect(bytes).toBe(JSON.stringify({ ...prior, telemetryEnabled }, null, 2));
        settings.push(telemetryEnabled);
      }
      expect(settings.sort()).toEqual([false, true]);
      expect(JSON.stringify(log.mock.calls).includes(CONFIG_DIR)).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  test.each(['refused', 'changed'])('a %s JSON backup never authorizes a stale migration', async kind => {
    const prior = { agents: {}, configVersion: 8, telemetryEnabled: true, profiles: [] };
    await writeConfig(prior);
    const latest = { ...prior, telemetryEnabled: false, simplePrimaryThreads: { workspace: 'new' } };
    const create = spyOn(configStore.configStoreFs, 'writeFile').mockImplementationOnce(async () => {
      if (kind === 'refused') throw new Error('synthetic private diagnostic');
      await writeFile(CONFIG_FILE, JSON.stringify(latest));
    });
    try {
      await expect(configStore.loadConfigWithModelState()).rejects.toThrow('Could not safely back up settings');
      expect(JSON.parse(await readFile(CONFIG_FILE, 'utf8'))).toEqual(kind === 'changed' ? latest : prior);
      expect(mockConfigBatchWrite).not.toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
    const result = await configStore.loadConfigWithModelState();
    expect(result.telemetryEnabled).toBe(kind === 'refused');
    if (kind === 'changed') expect(result.simplePrimaryThreads).toEqual(latest.simplePrimaryThreads);
  });

  test('legacy JSON migration retains an unselected default and a working explicit local fast model', async () => {
    const old = { id: 'onboarding:interpreter-smart', name: 'Old', provider: 'hosted',
      modelId: 'interpreter-smart', isBuiltin: false };
    const paid = { id: 'remote', name: 'Remote', provider: 'openai-oauth', modelId: 'remote', isBuiltin: false };
    const local = { id: 'local', name: 'Local', provider: 'local', modelId: 'mine', isBuiltin: false,
      codexProfileId: 'ollama', baseURL: 'http://localhost:11434/v1' };
    await writeConfig({ agents: {}, profiles: [paid, old, local], providers: buildProviders(),
      defaultProfileId: old.id, fastProfileId: local.id });
    const config = await configStore.loadConfigWithModelState();
    expect(config.profiles).toEqual([paid, local]);
    expect(config.defaultProfileId).toBeUndefined();
    expect(config.fastProfileId).toBe(local.id);
    expect(config.retiredSelections).toEqual({ default: true });
    expect(userLayerConfig.interpreter_app).toMatchObject({ retired_selections: { default: true } });
    configStore.clearConfigCache();
    expect(await configStore.getDefaultProfile()).toBeNull();
    expect(await configStore.getFastProfile()).toEqual(local);
  });

  test('normalization cannot promote a paid model after dropping an incomplete hosted record', async () => {
    await writeConfig({ agents: {} });
    const old = { id: 'older', provider: 'hosted', modelId: 'vendor/model' };
    const paid = { id: 'remote', name: 'Remote', provider: 'openai-oauth', modelId: 'remote', isBuiltin: false };
    userLayerConfig.interpreter_app = { providers: buildProviders(), profiles: [paid, old],
      default_profile_id: old.id, fast_profile_id: old.id };
    const config = await configStore.loadConfigWithModelState();
    expect(config.profiles).toEqual([paid]);
    expect(config.defaultProfileId).toBeUndefined();
    expect(config.fastProfileId).toBeUndefined();
    expect(config.retiredSelections).toEqual({ default: true, fast: true });
  });

  for (const writeFails of [false, true]) {
    test(`retired selections survive reload and require an explicit choice (write failure: ${writeFails})`, async () => {
      await writeConfig({ agents: {} });
      const old = { id: 'builtin:smart', name: 'Old', provider: 'hosted', modelId: 'interpreter-smart', isBuiltin: true };
      const paid = { id: 'remote', name: 'Remote', provider: 'openai-oauth', modelId: 'remote', isBuiltin: false };
      const local = { id: 'local', name: 'Local', provider: 'local', modelId: 'mine', isBuiltin: false,
        baseURL: 'http://localhost:11434/v1' };
      userLayerConfig.interpreter_app = { providers: buildProviders(), profiles: [paid, old, { ...local, isBuiltin: writeFails }],
        default_profile_id: old.id, fast_profile_id: old.id };
      if (writeFails) configWriteFailure = new Error('read only');
      const first = await configStore.loadConfigWithModelState();
      expect(first.profiles).toEqual([paid, local]);
      expect(first.defaultProfileId).toBeUndefined();
      expect(first.fastProfileId).toBeUndefined();
      if (!writeFails) configStore.clearConfigCache();
      const reloaded = await configStore.loadConfigWithModelState();
      expect(reloaded.retiredSelections).toEqual({ default: true, fast: true });
      expect(await configStore.getDefaultProfile()).toBeNull();
      expect(await configStore.getFastProfile()).toBeNull();
      await configStore.setDefaultProfileId(local.id);
      expect(await configStore.getDefaultProfile()).toEqual(local);
      expect((await configStore.loadConfigWithModelState()).retiredSelections).toEqual({ fast: true });
      await configStore.setFastProfileId(paid.id);
      expect(await configStore.getFastProfile()).toEqual(paid);
      expect((await configStore.loadConfigWithModelState()).retiredSelections).toBeUndefined();
    });
  }

  for (const previous of ['local', 'retired', 'unsaved repair'] as const) {
    for (const slot of ['default', 'fast'] as const) {
      test(`failed selection keeps ${previous} for ${slot} while pending, after rejection and on reload`, async () => {
        await writeConfig({ agents: {} });
        const old = { id: 'builtin:smart', name: 'Old', provider: 'hosted', modelId: 'interpreter-smart', isBuiltin: true };
        const paid = { id: 'remote', name: 'Remote', provider: 'openai-oauth', modelId: 'remote', isBuiltin: false };
        const local = { id: 'local', name: 'Local', provider: 'local', modelId: 'mine', isBuiltin: false,
          baseURL: 'http://localhost:11434/v1' };
        const prior = previous === 'local' ? local.id : old.id;
        userLayerConfig.interpreter_app = { providers: buildProviders(), profiles: [paid, old, { ...local, isBuiltin: previous === 'unsaved repair' }],
          default_profile_id: prior, fast_profile_id: prior };
        if (previous === 'unsaved repair') configWriteFailure = new Error('synthetic repair failure');
        const checkPrior = async () => {
          const config = await configStore.loadConfigWithModelState();
          expect(config.defaultProfileId).toBe(previous === 'local' ? local.id : undefined);
          expect(config.fastProfileId).toBe(previous === 'local' ? local.id : undefined);
          expect(config.retiredSelections).toEqual(previous === 'local' ? undefined : { default: true, fast: true });
          expect(config.profiles).toEqual([paid, local]);
        };
        await checkPrior();
        const persisted = structuredClone(userLayerConfig);
        const select = slot === 'default' ? configStore.setDefaultProfileId : configStore.setFastProfileId;
        let entered!: () => void;
        const pending = new Promise<void>(resolve => { entered = resolve; });
        let refuse!: () => void;
        mockConfigBatchWrite.mockImplementationOnce(() => new Promise((_, reject) => {
          refuse = () => reject(new Error('synthetic selection failure'));
          entered();
        }));
        const attempt = select(paid.id);
        await pending;
        await checkPrior();
        refuse();
        await expect(attempt).rejects.toThrow('synthetic selection failure');
        expect(userLayerConfig).toEqual(persisted);
        await checkPrior();
        configStore.clearConfigCache();
        await checkPrior();
        await select(paid.id);
        configStore.clearConfigCache();
        const saved = await configStore.loadConfigWithModelState();
        expect(saved[slot === 'default' ? 'defaultProfileId' : 'fastProfileId']).toBe(paid.id);
        expect(saved.retiredSelections).toEqual(previous === 'local' ? undefined
          : slot === 'default' ? { fast: true } : { default: true });
      });
    }
  }

  test('preserves a custom runtime entry with a colliding name and path', async () => {
    const external = { name: 'External', base_url: 'https://api.example.test/v1' };
    userLayerConfig.model_providers = {
      interpreter: { name: 'Interpreter', base_url: 'https://example.test/v0/openrouter' },
      external,
    };
    await configStore.loadConfigWithModelState();
    expect(mockConfigValueWrite).not.toHaveBeenCalled();
    expect(userLayerConfig.model_providers).toHaveProperty('interpreter');
    configStore.clearConfigCache();
    userLayerConfig.model_providers = { interpreter: external };
    await configStore.loadConfigWithModelState();
    expect(userLayerConfig.model_providers).toEqual({ interpreter: external });
  });

  test('rejects hosted creations and updates without changing a working profile', async () => {
    const profile = {
      id: 'custom:existing', name: 'Local', provider: 'local' as const,
      baseURL: 'http://localhost:11434/v1', modelId: 'existing-model', isBuiltin: false,
    };
    await writeConfig({ agents: {}, profiles: [profile], defaultProfileId: profile.id });
    const before = await configStore.getAllProfiles();
    expect(before.map(p => p.id)).toEqual([profile.id]);
    await expect(configStore.addProfile({
      ...profile, id: 'custom:retired', provider: 'hosted', modelId: 'openai/gpt-5.4',
    })).rejects.toThrow('Choose a provider');
    await expect(configStore.updateProfile(profile.id, {
      fastModel: { provider: 'hosted', modelId: 'interpreter-fast' },
    })).rejects.toThrow('Choose a provider');
    expect(await configStore.getAllProfiles()).toEqual(before);
    expect(await configStore.getDefaultProfileId()).toBe(profile.id);
  });

  test('moves legacy profile/provider data out of config.json on first read', async () => {
    const providers = buildProviders();
    const profile = {
      id: 'custom:oauth-profile',
      name: 'OAuth Profile',
      modelId: 'test-model',
      provider: 'openai-oauth',
      providerId: 'builtin:openai-oauth',
      isBuiltin: false,
    };

    await writeConfig({
      agents: {},
      theme: 'dark',
      profiles: [profile],
      providers,
      defaultProfileId: profile.id,
      fastProfileId: profile.id,
    });

    const profiles = await configStore.getAllProfiles();

    expect(profiles).toEqual([profile]);
    expect(await configStore.getDefaultProfileId()).toBe(profile.id);
    expect(await configStore.getFastProfileId()).toBe(profile.id);
    expect((userLayerConfig as any).interpreter_app).toEqual({
      storage_version: 1,
      profiles: [profile],
      providers,
      default_profile_id: profile.id,
      fast_profile_id: profile.id,
    });

    const persistedJson = JSON.parse(await readFile(CONFIG_FILE, 'utf-8'));
    expect(persistedJson.theme).toBe('dark');
    expect(persistedJson.profiles).toBeUndefined();
    expect(persistedJson.providers).toBeUndefined();
    expect(persistedJson.defaultProfileId).toBeUndefined();
    expect(persistedJson.fastProfileId).toBeUndefined();
  });

  test('reads and updates TOML-backed profiles without writing them back into config.json', async () => {
    const providers = buildProviders();
    const profile = {
      id: 'custom:api-profile',
      name: 'API Profile',
      modelId: 'gpt-5.4',
      provider: 'api',
      baseURL: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      apiFormat: 'openai',
      isBuiltin: false,
    };

    userLayerConfig = {
      ...AUTH_CREDENTIAL_DEFAULTS,
      interpreter_app: {
        storage_version: 1,
        profiles: [profile],
        providers,
        default_profile_id: profile.id,
      },
    };

    await writeConfig({
      agents: {},
      theme: 'dark',
    });

    const fullConfig = await configStore.getFullConfig();
    expect(fullConfig).toMatchObject({
      theme: 'dark',
      profiles: [profile],
      providers,
      defaultProfileId: profile.id,
    });

    await configStore.updateProfile(profile.id, { modelId: 'gpt-5.4-mini' });

    expect((userLayerConfig as any).interpreter_app).toMatchObject({
      profiles: [
        {
          ...profile,
          modelId: 'gpt-5.4-mini',
        },
      ],
      default_profile_id: profile.id,
    });

    const persistedJson = JSON.parse(await readFile(CONFIG_FILE, 'utf-8'));
    expect(persistedJson.theme).toBe('dark');
    expect(persistedJson.profiles).toBeUndefined();
    expect(persistedJson.providers).toBeUndefined();
  });

  test('recovers unreadable model config into empty model selection', async () => {
    const expectedFallbackState = createDefaultModelConfigState();
    const invalidModelConfig = '[interpreter_app\nprofiles = [';

    await writeConfig({
      agents: {},
      theme: 'dark',
    });
    await mkdir(dirname(MODEL_CONFIG_FILE), { recursive: true });
    await writeFile(MODEL_CONFIG_FILE, invalidModelConfig, 'utf-8');
    const before = await recoveryFiles(dirname(MODEL_CONFIG_FILE));

    mockConfigRead.mockImplementationOnce(async () => {
      throw new Error(`failed to read configuration layers: ${MODEL_CONFIG_FILE}:1:17: unclosed table, expected \`]\``);
    });

    const fullConfig = await configStore.loadConfigWithModelState();
    const copies = (await recoveryFiles(dirname(MODEL_CONFIG_FILE))).filter(name => !before.includes(name));
    expect(copies).toHaveLength(1);
    const backup = join(dirname(MODEL_CONFIG_FILE), copies[0]);
    expect(await readFile(backup, 'utf8') === invalidModelConfig).toBe(true);
    if (process.platform !== 'win32') expect((await stat(backup)).mode & 0o777).toBe(0o600);
    expect(broadcastEvent).toHaveBeenCalledWith('profiles:config-recovered', { backupSaved: true, persisted: true });
    await unlink(backup);

    expect(fullConfig.theme).toBe('dark');
    expect(fullConfig.profiles).toEqual(expectedFallbackState.profiles);
    expect(fullConfig.defaultProfileId).toBeUndefined();
    expect(fullConfig.fastProfileId).toBeUndefined();
    expect((userLayerConfig as any).interpreter_app).toEqual({
      storage_version: 1,
      profiles: expectedFallbackState.profiles,
      providers: expectedFallbackState.providers,
    });
  });

  test('rechecks a reserved-provider error without resetting the model section', async () => {
    const expectedFallbackState = createDefaultModelConfigState();

    await writeConfig({
      agents: {},
      theme: 'dark',
    });

    mockConfigRead.mockImplementationOnce(async () => {
      throw new Error('Invalid configuration: model_providers contains reserved built-in provider IDs: `ollama`.\nin `model_providers`\n');
    });

    const fullConfig = await configStore.loadConfigWithModelState();

    expect(fullConfig.theme).toBe('dark');
    expect(fullConfig.profiles).toEqual(expectedFallbackState.profiles);
    expect(fullConfig.defaultProfileId).toBeUndefined();
    expect(fullConfig.fastProfileId).toBeUndefined();
    expect(mockConfigBatchWrite).not.toHaveBeenCalled();
    expect(userLayerConfig.interpreter_app).toBeUndefined();
  });

  test('rechecks model_providers validation without resetting the user file', async () => {
    const expectedFallbackState = createDefaultModelConfigState();

    await writeConfig({
      agents: {},
      theme: 'dark',
    });

    mockConfigRead.mockImplementationOnce(async () => {
      throw new Error(
        'Invalid configuration: `wire_api = "chat"` is no longer supported.\n'
        + 'How to fix: set `wire_api = "responses"` in your provider config.\n'
        + 'More info: https://github.com/openai/codex/discussions/7782\n'
        + 'in `model_providers.ollama-62be5c93.wire_api`\n',
      );
    });

    const fullConfig = await configStore.loadConfigWithModelState();

    expect(fullConfig.theme).toBe('dark');
    expect(fullConfig.profiles).toEqual(expectedFallbackState.profiles);
    expect(fullConfig.defaultProfileId).toBeUndefined();
    expect(fullConfig.fastProfileId).toBeUndefined();
    expect(mockConfigBatchWrite).not.toHaveBeenCalled();
    expect(userLayerConfig.interpreter_app).toBeUndefined();
  });

  const recoverableModelProviderValidationErrors = [
    {
      name: 'profile list JSON-RPC errors for deprecated Ollama wire_api values',
      error: new Error(
        'Error invoking remote method \'profiles:list\': Error: invalid configuration: `wire_api = "chat"` is no longer supported.\n'
        + 'How to fix: set `wire_api = "responses"` in your provider config.\n'
        + 'More info: https://github.com/openai/codex/discussions/7782\n'
        + 'in `model_providers.ollama-62be5c93.wire_api`\n',
      ),
    },
    {
      name: 'profile create JSON-RPC errors for deprecated Ollama wire_api values',
      error: new Error(
        'Error invoking remote method \'profiles:create\': Error: invalid configuration: `wire_api = "chat"` is no longer supported.\n'
        + 'How to fix: set `wire_api = "responses"` in your provider config.\n'
        + 'More info: https://github.com/openai/codex/discussions/7782\n'
        + 'in `model_providers.ollama-62be5c93.wire_api`\n',
      ),
    },
    {
      name: 'skills reload errors that include only the config.toml path',
      error: new Error(
        'failed to reload config: \\\\?\\C:\\Users\\MTC Admin\\AppData\\Roaming\\interpreter\\codex-home\\config.toml:61:12: `wire_api = "chat"` is no longer supported.\n'
        + 'How to fix: set `wire_api = "responses"` in your provider config.\n'
        + 'More info: https://github.com/openai/codex/discussions/7782',
      ),
    },
    {
      name: 'chat turn errors surfaced by the agent runtime',
      error: new Error(
        'Invalid configuration: `wire_api = "chat"` is no longer supported.\n'
        + 'How to fix: set `wire_api = "responses"` in your provider config.\n'
        + 'More info: https://github.com/openai/codex/discussions/7782\n'
        + 'in `model_providers.ollama-62be5c93.wire_api`\n',
      ),
    },
    {
      name: 'quoted provider IDs in model_providers validation paths',
      error: new Error(
        'Invalid configuration: missing field `base_url`\n'
        + 'in `model_providers."ollama-62be5c93".base_url`\n',
      ),
    },
    {
      name: 'LM Studio provider validation paths',
      error: new Error(
        'Invalid configuration: unknown field `wire_api`\n'
        + 'in `model_providers.lmstudio-22f8d4ab.wire_api`\n',
      ),
    },
    {
      name: 'non-Error string throws from the Codex bridge',
      error: 'Invalid configuration: `wire_api = "chat"` is no longer supported.\n'
        + 'How to fix: set `wire_api = "responses"` in your provider config.\n'
        + 'in `model_providers.ollama-62be5c93.wire_api`\n',
    },
  ];

  for (const testCase of recoverableModelProviderValidationErrors) {
    test(`rechecks ${testCase.name} without resetting the user file`, async () => {
      const expectedFallbackState = createDefaultModelConfigState();

      await writeConfig({
        agents: {},
        theme: 'dark',
      });

      mockConfigRead.mockImplementationOnce(async () => {
        throw testCase.error;
      });

      const fullConfig = await configStore.loadConfigWithModelState();

      expect(fullConfig.theme).toBe('dark');
      expect(fullConfig.profiles).toEqual(expectedFallbackState.profiles);
      expect(fullConfig.defaultProfileId).toBeUndefined();
      expect(fullConfig.fastProfileId).toBeUndefined();
      expect(mockConfigBatchWrite).not.toHaveBeenCalled();
      expect(userLayerConfig.interpreter_app).toBeUndefined();
    });
  }

  test('rechecks a second provider validation error after reserved provider repair', async () => {
    const expectedFallbackState = createDefaultModelConfigState();

    await writeConfig({
      agents: {},
      theme: 'dark',
    });
    await mkdir(dirname(MODEL_CONFIG_FILE), { recursive: true });
    await writeFile(
      MODEL_CONFIG_FILE,
      `[model_providers.ollama]
base_url = "http://localhost:11434/v1"
wire_api = "responses"
`,
      'utf-8',
    );
    userLayerConfig = {
      ...userLayerConfig,
      model_providers: {
        ollama: {
          base_url: 'http://localhost:11434/v1',
          wire_api: 'responses',
        },
      },
    };

    mockConfigRead
      .mockImplementationOnce(async () => {
        throw new Error('Invalid configuration: model_providers contains reserved built-in provider IDs: `ollama`.\nin `model_providers`\n');
      })
      .mockImplementationOnce(async () => {
        throw new Error(
          'Invalid configuration: `wire_api = "chat"` is no longer supported.\n'
          + 'How to fix: set `wire_api = "responses"` in your provider config.\n'
          + 'in `model_providers.ollama-62be5c93.wire_api`\n',
        );
      });

    const fullConfig = await configStore.loadConfigWithModelState();

    expect(fullConfig.theme).toBe('dark');
    expect(fullConfig.profiles).toEqual(expectedFallbackState.profiles);
    expect(fullConfig.defaultProfileId).toBeUndefined();
    expect(fullConfig.fastProfileId).toBeUndefined();
    expect(mockConfigBatchWrite).not.toHaveBeenCalled();
    expect(userLayerConfig.interpreter_app).toBeUndefined();
  });

  test('does not recover unrelated invalid configuration errors without model config evidence', async () => {
    await writeConfig({
      agents: {},
      theme: 'dark',
    });

    mockConfigRead.mockImplementationOnce(async () => {
      throw new Error('Invalid configuration: invalid trust level `sometimes`\nin `projects."/tmp/workspace".trust_level`\n');
    });

    await expect(configStore.loadConfigWithModelState()).rejects.toThrow('invalid trust level');
    expect((userLayerConfig as any).interpreter_app).toBeUndefined();
  });

  test('does not recover generic model_providers messages without a validation path or reserved collision', async () => {
    await writeConfig({
      agents: {},
      theme: 'dark',
    });

    mockConfigRead.mockImplementationOnce(async () => {
      throw new Error('Invalid configuration: model_providers are disabled by current policy');
    });

    await expect(configStore.loadConfigWithModelState()).rejects.toThrow('disabled by current policy');
    expect((userLayerConfig as any).interpreter_app).toBeUndefined();
  });

  test('repairs reserved local provider overrides before migrating legacy profile data out of config.json', async () => {
    const providers = buildProviders();
    const profile = {
      id: 'custom:local-profile',
      name: 'Local Profile',
      modelId: 'qwen3-vl:8b',
      provider: 'local',
      providerId: 'builtin:local',
      baseURL: 'http://localhost:11434/v1',
      codexProfileId: 'ollama',
      isBuiltin: false,
    };

    await writeConfig({
      agents: {},
      theme: 'dark',
      profiles: [profile],
      providers,
      defaultProfileId: profile.id,
      fastProfileId: profile.id,
    });
    await mkdir(dirname(MODEL_CONFIG_FILE), { recursive: true });
    await writeFile(
      MODEL_CONFIG_FILE,
      `# Interpreter user configuration
# Hosted model IDs must be "interpreter-smart", "interpreter-fast", or <provider>/<model_id>.
# Interpreter may repair or remove invalid [interpreter_app] profiles when it reloads this file.
# OpenAI, Groq, and OpenRouter API model IDs are validated against Interpreter's generated models.dev catalog.
# For API profiles, set base_url to the API root.
# Responses is the default API wire format. API profiles use wire_api = "chat" only when Chat Completions is explicitly enabled in Settings.

[model_providers.ollama]
base_url = "http://localhost:11434/v1"

[model_providers.ollama.http_headers]
Authorization = "Bearer token"

[projects."/tmp/workspace"]
trust_level = "trusted"
`,
      'utf-8',
    );
    configWriteFailure = new Error(
      'Invalid configuration: model_providers contains reserved built-in provider IDs: `ollama`.\nin `model_providers`\n',
    );

    const fullConfig = await configStore.loadConfigWithModelState();

    expect(fullConfig.theme).toBe('dark');
    expect(fullConfig.profiles).toEqual([profile]);
    expect(fullConfig.defaultProfileId).toBe(profile.id);
    expect(fullConfig.fastProfileId).toBe(profile.id);
    expect((userLayerConfig as any).interpreter_app).toEqual({
      storage_version: 1,
      profiles: [profile],
      providers,
      default_profile_id: profile.id,
      fast_profile_id: profile.id,
    });
    const persistedJson = JSON.parse(await readFile(CONFIG_FILE, 'utf-8'));
    expect(persistedJson.profiles).toBeUndefined();
    expect(persistedJson.providers).toBeUndefined();
    expect(persistedJson.defaultProfileId).toBeUndefined();
    expect(persistedJson.fastProfileId).toBeUndefined();
    const repairedToml = await readFile(MODEL_CONFIG_FILE, 'utf-8');
    expect(repairedToml).not.toContain('[model_providers.ollama]');
    expect(repairedToml).not.toContain('[model_providers.ollama.http_headers]');
    expect(repairedToml).toContain('[projects."/tmp/workspace"]');
    expect(mockConfigValueWrite).toHaveBeenCalledTimes(1);
    expect(mockConfigValueWrite).toHaveBeenCalledWith('model_providers.ollama', null);
  });

  test('keeps the original and allows retry when reserved provider repair fails', async () => {

    await writeConfig({
      agents: {},
      theme: 'dark',
    });
    await mkdir(dirname(MODEL_CONFIG_FILE), { recursive: true });
    await writeFile(
      MODEL_CONFIG_FILE,
      `# Interpreter user configuration
# Hosted model IDs must be "interpreter-smart", "interpreter-fast", or <provider>/<model_id>.
# Interpreter may repair or remove invalid [interpreter_app] profiles when it reloads this file.
# OpenAI, Groq, and OpenRouter API model IDs are validated against Interpreter's generated models.dev catalog.
# For API profiles, set base_url to the API root.
# Responses is the default API wire format. API profiles use wire_api = "chat" only when Chat Completions is explicitly enabled in Settings.

[model_providers.ollama]
base_url = "http://localhost:11434/v1"
`,
      'utf-8',
    );

    mockConfigRead.mockImplementationOnce(async () => {
      throw new Error(
        'Invalid configuration: model_providers contains reserved built-in provider IDs: `ollama`.\nin `model_providers`\n',
      );
    });
    configValueWriteFailure = new Error('permission denied while updating config.toml');

    const original = await readFile(MODEL_CONFIG_FILE, 'utf8');
    await expect(configStore.loadConfigWithModelState()).rejects.toThrow('retry');
    expect(await readFile(MODEL_CONFIG_FILE, 'utf8')).toBe(original);
    expect(mockConfigBatchWrite).not.toHaveBeenCalled();
    expect((await configStore.loadConfigWithModelState()).theme).toBe('dark');
  });

  test('returns repaired model config when persisting read recovery fails', async () => {
    const providers = buildProviders();
    const profile = {
      id: 'custom:api-profile',
      name: 'API Profile',
      modelId: 'gpt-5.4',
      provider: 'api',
      baseURL: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      apiFormat: 'openai',
      isBuiltin: false,
    };

    await writeConfig({
      agents: {},
      theme: 'dark',
    });

    userLayerConfig = {
      ...AUTH_CREDENTIAL_DEFAULTS,
      interpreter_app: {
        storage_version: 1,
        profiles: [profile],
        providers,
        default_profile_id: 'missing:default',
        fast_profile_id: 'missing:fast',
      },
    };
    configWriteFailure = new Error('permission denied while updating config.toml');

    const fullConfig = await configStore.getFullConfig();

    expect(fullConfig.theme).toBe('dark');
    expect(fullConfig.profiles).toEqual([profile]);
    expect(fullConfig.defaultProfileId).toBeUndefined();
    expect(fullConfig.fastProfileId).toBeUndefined();
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(1);

    const secondRead = await configStore.getFullConfig();

    expect(secondRead.profiles).toEqual([profile]);
    expect(secondRead.defaultProfileId).toBeUndefined();
    expect(secondRead.fastProfileId).toBeUndefined();
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(1);
  });

  test('failed first remote profile creation never supplies an implicit default or fast model', async () => {
    const customProfile = {
      id: 'custom:openai-profile',
      name: 'OpenAI Profile',
      modelId: 'synthetic-remote',
      provider: 'openai-oauth' as const,
      isBuiltin: false,
    };

    await writeConfig({
      agents: {},
      theme: 'dark',
    });
    configWriteFailure = new Error('permission denied while updating config.toml');

    await expect(configStore.addProfile(customProfile)).rejects.toThrow('permission denied while updating config.toml');
    const checkEmpty = async () => {
      const fullConfig = await configStore.loadConfigWithModelState();
      expect(fullConfig.theme).toBe('dark');
      expect(await configStore.getDefaultProfile()).toBeNull();
      expect(await configStore.getFastProfile()).toBeNull();
      expect(fullConfig.profiles).toEqual([]);
    };
    await checkEmpty();
    configStore.clearConfigCache();
    await checkEmpty();
    expect((userLayerConfig as any).interpreter_app).toBeUndefined();
  });

  const original = {
    id: 'custom:original', name: 'Original', provider: 'local' as const, isBuiltin: false,
    providerId: 'builtin:local', modelId: 'original', baseURL: 'http://127.0.0.1:11434/v1',
  };
  const second = { ...original, id: 'custom:second', name: 'Second', modelId: 'second' };
  const candidate = { ...original, id: 'onboarding:ollama-next', name: 'Next', modelId: 'next' };

  async function seedSelection() {
    await writeConfig({ agents: {}, theme: 'dark' });
    userLayerConfig = {
      ...AUTH_CREDENTIAL_DEFAULTS,
      interpreter_app: {
        storage_version: 1, profiles: [original, second], providers: buildProviders(),
        default_profile_id: original.id, fast_profile_id: second.id,
      },
    };
  }

  async function expectOriginalSelection() {
    expect(await configStore.getDefaultProfile()).toEqual(original);
    expect(await configStore.loadConfigWithModelState()).toMatchObject({
      profiles: [original, second], defaultProfileId: original.id, fastProfileId: second.id, theme: 'dark',
    });
  }

  for (const action of ['create', 'update', 'default'] as const) {
    test(`failed profile ${action} keeps the saved selection live and permits retry across reloads`, async () => {
      await seedSelection();
      const write = () => {
        if (action === 'create') return configStore.addProfile(candidate);
        if (action === 'update') return configStore.updateProfile(original.id, { modelId: candidate.modelId });
        return configStore.setDefaultProfileId(second.id);
      };
      configWriteFailure = new Error('write rejected');
      await expect(write()).rejects.toThrow('write rejected');
      await expectOriginalSelection();
      configStore.clearConfigCache();
      await expectOriginalSelection();
      await write();
      configStore.clearConfigCache();
      const updated = action === 'update' ? { ...original, modelId: candidate.modelId } : original;
      expect(await configStore.loadConfigWithModelState()).toMatchObject({
        profiles: action === 'create' ? [original, second, candidate] : [updated, second],
        defaultProfileId: action === 'default' ? second.id : original.id,
        fastProfileId: second.id,
      });
    });
  }

  const selection = {
    profiles: [candidate, second], defaultProfileId: candidate.id, fastProfileId: candidate.id,
    previousDefaultId: original.id, existingIds: [original.id, second.id],
  };

  test('commits setup and the checked default in one batch and preserves the existing fast profile', async () => {
    await seedSelection();
    configWriteFailure = new Error('write rejected');
    await expect(configStore.saveSetupSelection(selection)).rejects.toThrow('write rejected');
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(1);
    await expectOriginalSelection();
    expect(await configStore.saveSetupSelection(selection)).toEqual({
      defaultProfileId: candidate.id, fastProfileId: second.id,
    });
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(2);
    configStore.clearConfigCache();
    expect(await configStore.loadConfigWithModelState()).toMatchObject({
      profiles: [original, second, candidate], defaultProfileId: candidate.id, fastProfileId: second.id,
    });
  });

  test('rejects stale settings and colliding model IDs without writing any of the pack', async () => {
    await seedSelection();
    for (const change of [
      { previousDefaultId: second.id }, { defaultProfileId: original.id },
      { existingIds: [...selection.existingIds, candidate.id] },
      { profiles: [candidate, { ...second, modelId: 'another' }] },
      { profiles: [candidate, { ...candidate, modelId: 'another' }] },
    ]) {
      expect(await configStore.saveSetupSelection({ ...selection, ...change })).toBeNull();
    }
    expect(mockConfigBatchWrite).not.toHaveBeenCalled();
    await expectOriginalSelection();
  });

  test('a failed first create leaves setup unconfigured', async () => {
    await writeConfig({ agents: {} });
    configWriteFailure = new Error('write rejected');
    await expect(configStore.addProfile(candidate)).rejects.toThrow('write rejected');
    expect(await configStore.getDefaultProfile()).toBeNull();
    expect((await configStore.loadConfigWithModelState()).profiles).toEqual([]);
    await configStore.addProfile(candidate);
    expect(await configStore.getProfile(candidate.id)).toEqual(candidate);
  });

  test('removes only reserved local provider sections and preserves unrelated TOML content on read recovery', async () => {
    const profile = {
      id: 'custom:openai-profile',
      name: 'OpenAI Profile',
      modelId: 'gpt-5.4',
      provider: 'openai-oauth',
      providerId: 'builtin:openai-oauth',
      isBuiltin: false,
    };

    userLayerConfig = {
      ...AUTH_CREDENTIAL_DEFAULTS,
      interpreter_app: {
        storage_version: 1,
        profiles: [profile],
        providers: buildProviders(),
        default_profile_id: profile.id,
      },
      model_providers: {
        'openai-custom': {
          base_url: 'https://api.openai.com/v1',
          wire_api: 'responses',
        },
      },
      projects: {
        '/tmp/workspace': {
          trust_level: 'trusted',
        },
      },
    };

    await writeConfig({
      agents: {},
      theme: 'dark',
    });
    await mkdir(dirname(MODEL_CONFIG_FILE), { recursive: true });
    await writeFile(
      MODEL_CONFIG_FILE,
      `# Interpreter user configuration
# Hosted model IDs must be "interpreter-smart", "interpreter-fast", or <provider>/<model_id>.
# Interpreter may repair or remove invalid [interpreter_app] profiles when it reloads this file.
# OpenAI, Groq, and OpenRouter API model IDs are validated against Interpreter's generated models.dev catalog.
# For API profiles, set base_url to the API root.
# Responses is the default API wire format. API profiles use wire_api = "chat" only when Chat Completions is explicitly enabled in Settings.

[model_providers."ollama"]
base_url = "http://localhost:11434/v1"

[model_providers.lmstudio]
base_url = "http://localhost:1234/v1"

[model_providers.lmstudio.http_headers]
Authorization = "Bearer lm-studio"

[model_providers.openai-custom]
base_url = "https://api.openai.com/v1"
wire_api = "responses"

[projects."/tmp/workspace"]
trust_level = "trusted"
`,
      'utf-8',
    );

    mockConfigRead.mockImplementationOnce(async () => {
      throw new Error(
        'Invalid configuration: model_providers contains reserved built-in provider IDs: `ollama`, `lmstudio`.\nin `model_providers`\n',
      );
    });

    const fullConfig = await configStore.loadConfigWithModelState();

    expect(fullConfig.theme).toBe('dark');
    expect(fullConfig.profiles).toEqual([profile]);
    expect(fullConfig.defaultProfileId).toBe(profile.id);
    const repairedToml = await readFile(MODEL_CONFIG_FILE, 'utf-8');
    expect(repairedToml).not.toContain('[model_providers."ollama"]');
    expect(repairedToml).not.toContain('[model_providers.lmstudio]');
    expect(repairedToml).not.toContain('[model_providers.lmstudio.http_headers]');
    expect(repairedToml).toContain('[model_providers.openai-custom]');
    expect(repairedToml).toContain('[projects."/tmp/workspace"]');
    expect(mockConfigValueWrite).toHaveBeenCalledTimes(2);
    expect(mockConfigValueWrite).toHaveBeenCalledWith('model_providers.ollama', null);
    expect(mockConfigValueWrite).toHaveBeenCalledWith('model_providers.lmstudio', null);
  });

  test('removes reserved local provider dotted assignments without touching unrelated keys', async () => {
    const profile = {
      id: 'custom:openai-profile',
      name: 'OpenAI Profile',
      modelId: 'gpt-5.4',
      provider: 'openai-oauth',
      providerId: 'builtin:openai-oauth',
      isBuiltin: false,
    };

    userLayerConfig = {
      ...AUTH_CREDENTIAL_DEFAULTS,
      interpreter_app: {
        storage_version: 1,
        profiles: [profile],
        providers: buildProviders(),
        default_profile_id: profile.id,
      },
    };

    await writeConfig({
      agents: {},
      theme: 'dark',
    });
    await mkdir(dirname(MODEL_CONFIG_FILE), { recursive: true });
    await writeFile(
      MODEL_CONFIG_FILE,
      `# Interpreter user configuration
# Hosted model IDs must be "interpreter-smart", "interpreter-fast", or <provider>/<model_id>.
# Interpreter may repair or remove invalid [interpreter_app] profiles when it reloads this file.
# OpenAI, Groq, and OpenRouter API model IDs are validated against Interpreter's generated models.dev catalog.
# For API profiles, set base_url to the API root.
# Responses is the default API wire format. API profiles use wire_api = "chat" only when Chat Completions is explicitly enabled in Settings.

model_providers.ollama = { base_url = "http://localhost:11434/v1" }
model_providers.lmstudio.http_headers = { Authorization = "Bearer lm-studio" }
web_search = "disabled"
`,
      'utf-8',
    );

    mockConfigRead.mockImplementationOnce(async () => {
      throw new Error(
        'Invalid configuration: model_providers contains reserved built-in provider IDs: `ollama`, `lmstudio`.\nin `model_providers`\n',
      );
    });

    await configStore.loadConfigWithModelState();

    const repairedToml = await readFile(MODEL_CONFIG_FILE, 'utf-8');
    expect(repairedToml).not.toContain('model_providers.ollama =');
    expect(repairedToml).not.toContain('model_providers.lmstudio.http_headers =');
    expect(repairedToml).toContain('web_search = "disabled"');
    expect(mockConfigValueWrite).toHaveBeenCalledTimes(2);
    expect(mockConfigValueWrite).toHaveBeenCalledWith('model_providers.ollama', null);
    expect(mockConfigValueWrite).toHaveBeenCalledWith('model_providers.lmstudio', null);
  });

  test('repairs a Windows user fixture with reserved ollama provider overrides without rewriting unrelated state', async () => {
    const fixtureToml = await readFile(USER_RESERVED_LOCAL_PROVIDER_CONFIG_FIXTURE, 'utf-8');
    userLayerConfig = { ...AUTH_CREDENTIAL_DEFAULTS, ...await parseUserReservedLocalProviderConfigFixture() };

    await writeConfig({
      agents: {},
      theme: 'system',
    });
    await mkdir(dirname(MODEL_CONFIG_FILE), { recursive: true });
    await writeFile(MODEL_CONFIG_FILE, fixtureToml, 'utf-8');

    mockConfigRead.mockImplementationOnce(async () => {
      throw new Error(
        'Invalid configuration: model_providers contains reserved built-in provider IDs: `ollama`.\nin `model_providers`\n',
      );
    });

    const fullConfig = await configStore.loadConfigWithModelState();

    expect(fullConfig.theme).toBe('system');
    expect(fullConfig.defaultProfileId).toBe('onboarding:openai-gpt-5-4');
    expect(fullConfig.fastProfileId).toBe('custom:1774615299811');
    expect(fullConfig.profiles.map((profile) => profile.id)).toEqual(expect.arrayContaining([
      'custom:1774615269314',
      'custom:1774615283062',
      'custom:1774660196366',
    ]));

    const repairedToml = await readFile(MODEL_CONFIG_FILE, 'utf-8');
    expect(repairedToml).not.toContain('[model_providers.ollama]');
    expect(repairedToml).toContain('[projects.\'C:\\Users\\Example\\Downloads\']');
    expect(repairedToml).toContain('modelId = "qwen3-vl:8b"');
    expect(mockConfigValueWrite).toHaveBeenCalledTimes(1);
    expect(mockConfigValueWrite).toHaveBeenCalledWith('model_providers.ollama', null);
  });

  test('does not rewrite the exact LM Studio config fixture when builtin providers only differ by key order', async () => {
    const current = parseExactRepeatedRecoveryConfigToml();
    Reflect.deleteProperty((current.interpreter_app as { providers: object }).providers, 'builtin:hosted');
    userLayerConfig = { ...AUTH_CREDENTIAL_DEFAULTS, ...current };

    await writeConfig({
      agents: {},
      theme: 'dark',
    });

    const fullConfig = await configStore.loadConfigWithModelState();

    expect(fullConfig.defaultProfileId).toBe('onboarding:lmstudio-qwen-qwen3-5-4b');
    expect(fullConfig.profiles).toHaveLength(2);
    expect(mockConfigBatchWrite).not.toHaveBeenCalled();
  });

  test('removes retired hosted model IDs from the exact broken config fixture', async () => {
    userLayerConfig = { ...AUTH_CREDENTIAL_DEFAULTS, ...await parseCorruptedRecoveryConfigFixture() };

    await writeConfig({
      agents: {},
      theme: 'dark',
    });

    const fullConfig = await configStore.loadConfigWithModelState();
    const hostedProfiles = (fullConfig.profiles ?? []).filter((profile) => profile.provider === 'hosted');

    expect(hostedProfiles).toEqual([]);
    expect(fullConfig.providers?.['builtin:hosted']).toBeUndefined();
  });

  test('retirement avoids copying TOML and a failed write retries from disk', async () => {
    const current = parseExactRepeatedRecoveryConfigToml();
    userLayerConfig = { ...AUTH_CREDENTIAL_DEFAULTS, ...current };
    await writeConfig({ agents: {}, theme: 'dark', telemetryEnabled: false });
    await writeFile(MOCK_MODEL_CONFIG_FILE, EXACT_REPEATED_RECOVERY_CONFIG_TOML);
    const before = await recoveryFiles();
    configWriteFailure = new Error('synthetic write failure');
    await expect(configStore.loadConfigWithModelState()).rejects.toThrow('try again');
    expect(await recoveryFiles()).toEqual(before);
    expect(await readFile(MOCK_MODEL_CONFIG_FILE, 'utf8') === EXACT_REPEATED_RECOVERY_CONFIG_TOML).toBe(true);
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(1);
    const config = await configStore.loadConfigWithModelState();
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(2);
    expect(config.profiles).toHaveLength(2);
    expect(config.providers?.['builtin:hosted']).toBeUndefined();
    expect(config.telemetryEnabled).toBe(false);
    expect(await recoveryFiles()).toEqual(before);
    configStore.clearConfigCache();
    await configStore.loadConfigWithModelState();
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(2);
    expect(await recoveryFiles()).toEqual(before);
    expect(broadcastEvent).not.toHaveBeenCalled();
  });

  test('a gateway with a shared name and path survives repeated loads without writes or copies', async () => {
    const gateway = { name: 'Interpreter', base_url: 'https://gateway.example.test/v0/openrouter' };
    userLayerConfig.model_providers = { interpreter: gateway };
    await writeConfig({ agents: {} });
    await writeFile(MOCK_MODEL_CONFIG_FILE, 'synthetic');
    const before = await recoveryFiles();
    for (let attempt = 0; attempt < 2; attempt++) {
      configStore.clearConfigCache();
      await configStore.loadConfigWithModelState();
      expect(userLayerConfig.model_providers).toEqual({ interpreter: gateway });
    }
    expect(mockConfigBatchWrite).not.toHaveBeenCalled();
    expect(mockConfigValueWrite).not.toHaveBeenCalled();
    expect(await recoveryFiles()).toEqual(before);
  });

  test('stale hosted references leave the local model usable without a recovery notice', async () => {
    const current = parseExactRepeatedRecoveryConfigToml();
    const section = current.interpreter_app as { profiles: Array<Record<string, unknown>> };
    const local = section.profiles[0];
    local.providerId = 'builtin:hosted';
    local.fastModel = { provider: 'hosted', modelId: 'interpreter-fast' };
    const other = { ...section.profiles[1] };
    userLayerConfig = { ...AUTH_CREDENTIAL_DEFAULTS, ...current };
    await writeConfig({ agents: {} });
    await writeFile(MOCK_MODEL_CONFIG_FILE, 'synthetic');
    const before = await recoveryFiles();
    const result = await configStore.loadConfigWithModelState();
    expect(result.profiles?.[0]?.id).toBe(local.id);
    expect(result.profiles?.[0]?.baseURL).toBe(local.baseURL);
    expect(result.profiles?.[0]?.providerId).toBeUndefined();
    expect(result.profiles?.[0]?.fastModel).toBeUndefined();
    expect(result.profiles?.[1]).toEqual(other);
    expect(await recoveryFiles()).toEqual(before);
    expect(broadcastEvent).not.toHaveBeenCalled();
  });

  test('an already removed hosted selection does not mark an intact local profile as damaged', async () => {
    const current = parseExactRepeatedRecoveryConfigToml();
    const section = current.interpreter_app as Record<string, unknown>;
    section.default_profile_id = 'onboarding:interpreter-smart';
    section.fast_profile_id = 'auto:hosted-fast';
    userLayerConfig = { ...AUTH_CREDENTIAL_DEFAULTS, ...current };
    await writeConfig({ agents: {} });
    await writeFile(MOCK_MODEL_CONFIG_FILE, 'synthetic');
    const before = await recoveryFiles();
    const config = await configStore.loadConfigWithModelState();
    expect(config.profiles).toHaveLength(2);
    expect(config.defaultProfileId).toBeUndefined();
    expect(config.fastProfileId).toBeUndefined();
    expect(config.retiredSelections).toEqual({ default: true, fast: true });
    expect(await recoveryFiles()).toEqual(before);
    expect(broadcastEvent).not.toHaveBeenCalled();
  });

  test('legacy JSON retains the local selection through retirement and restart', async () => {
    const current = parseExactRepeatedRecoveryConfigToml();
    const section = current.interpreter_app as { profiles: object[]; providers: object; default_profile_id: string };
    await writeConfig({
      agents: {}, profiles: section.profiles, providers: section.providers,
      defaultProfileId: section.default_profile_id, telemetryEnabled: false,
    });
    await writeFile(MOCK_MODEL_CONFIG_FILE, 'synthetic');
    const before = await recoveryFiles();
    for (let read = 0; read < 2; read++) {
      configStore.clearConfigCache();
      const config = await configStore.loadConfigWithModelState();
      expect(config.profiles).toHaveLength(2);
      expect(config.defaultProfileId).toBe(section.default_profile_id);
      expect(config.providers?.['builtin:hosted']).toBeUndefined();
      expect(config.telemetryEnabled).toBe(false);
    }
    expect(await recoveryFiles()).toEqual(before);
    expect(broadcastEvent).not.toHaveBeenCalled();
  });

  test('mixed damage and retirement preserve a private original before cleanup', async () => {
    const current = parseExactRepeatedRecoveryConfigToml();
    const section = current.interpreter_app as { profiles: Array<Record<string, unknown>> };
    section.profiles[0].isBuiltin = true;
    userLayerConfig = {
      ...AUTH_CREDENTIAL_DEFAULTS, ...current,
      model_providers: { interpreter: { name: 'Interpreter', base_url: 'https://example.test/v0/openrouter' } },
    };
    const original = stringifyToml(userLayerConfig);
    await writeConfig({ agents: {} });
    await writeFile(MOCK_MODEL_CONFIG_FILE, original);
    if (process.platform !== 'win32') await chmod(MOCK_MODEL_CONFIG_FILE, 0o644);
    const before = await recoveryFiles();
    const result = await configStore.loadConfigWithModelState();
    expect(result.profiles).toHaveLength(2);
    expect(result.profiles?.[0]?.isBuiltin).toBe(false);
    expect(result.providers?.['builtin:hosted']).toBeUndefined();
    expect(mockConfigValueWrite).not.toHaveBeenCalled();
    const copies = (await recoveryFiles()).filter(name => !before.includes(name));
    expect(copies).toHaveLength(1);
    const copy = join(mockHome, copies[0]);
    expect(await readFile(copy, 'utf8') === original).toBe(true);
    if (process.platform !== 'win32') expect((await stat(copy)).mode & 0o777).toBe(0o600);
    expect(broadcastEvent).toHaveBeenCalledWith('profiles:config-recovered', { backupSaved: true, persisted: true });
    configStore.clearConfigCache();
    await configStore.loadConfigWithModelState();
    expect(await recoveryFiles()).toHaveLength(before.length + 1);
    expect(mockConfigValueWrite).not.toHaveBeenCalled();
    expect(userLayerConfig.model_providers).toEqual({
      interpreter: { name: 'Interpreter', base_url: 'https://example.test/v0/openrouter' },
    });
  });

  test('a private recovery copy cannot replace an existing file even on a name collision', async () => {
    await writeConfig({ agents: {} });
    userLayerConfig.interpreter_app = { profiles: 'malformed' };
    await writeFile(MOCK_MODEL_CONFIG_FILE, 'synthetic original');
    const open = configStore.configStoreFs.open;
    let existing = '';
    const collision = spyOn(configStore.configStoreFs, 'open').mockImplementationOnce(async (path, flags, mode) => {
      existing = String(path);
      await writeFile(existing, 'prior copy', { flag: 'wx', mode: 0o600 });
      return open(path, flags, mode);
    });
    try {
      await expect(configStore.loadConfigWithModelState()).rejects.toThrow('back up model settings');
      expect(await readFile(existing, 'utf8')).toBe('prior copy');
      expect(await readFile(MOCK_MODEL_CONFIG_FILE, 'utf8')).toBe('synthetic original');
      expect(mockConfigBatchWrite).not.toHaveBeenCalled();
      expect(broadcastEvent).not.toHaveBeenCalled();
    } finally {
      collision.mockRestore();
    }
  });

  test('a failed private backup blocks repair until retry', async () => {
    await writeConfig({ agents: {} });
    userLayerConfig.interpreter_app = { profiles: 'malformed' };
    const read = mockConfigRead.getMockImplementation()!;
    mockConfigRead.mockImplementationOnce(async () => {
      const response = await read();
      response.layers[0].name.file = mockHome;
      return response;
    });
    await expect(configStore.loadConfigWithModelState()).rejects.toThrow('back up model settings');
    expect(mockConfigBatchWrite).not.toHaveBeenCalled();
    expect(broadcastEvent).not.toHaveBeenCalled();
    await writeFile(MOCK_MODEL_CONFIG_FILE, 'synthetic');
    await configStore.loadConfigWithModelState();
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(1);
  });

  test('a failed recovery save reports status without runtime details', async () => {
    await writeConfig({ agents: {} });
    userLayerConfig.interpreter_app = { profiles: 'malformed' };
    await writeFile(MOCK_MODEL_CONFIG_FILE, 'synthetic');
    configWriteFailure = new Error(MOCK_MODEL_CONFIG_FILE);
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await configStore.loadConfigWithModelState();
      expect(broadcastEvent).toHaveBeenCalledWith('profiles:config-recovered', { backupSaved: true, persisted: false });
      expect(warn).toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls).includes(mockHome)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  test('backs up repaired model config as config.<timestamp>.toml', async () => {
    // Use real damage here. A retired hosted ID alone is a normal upgrade.
    userLayerConfig = {
      ...AUTH_CREDENTIAL_DEFAULTS,
      interpreter_app: { storage_version: 1, profiles: 'malformed', providers: buildProviders() },
    };

    await removeMatchingFiles(dirname(MOCK_MODEL_CONFIG_FILE), /^config\..+\.toml$/);
    await removeMatchingFiles(dirname(MOCK_MODEL_CONFIG_FILE), /^config\.toml\.invalid-/);
    await mkdir(dirname(MOCK_MODEL_CONFIG_FILE), { recursive: true });
    await writeFile(MOCK_MODEL_CONFIG_FILE, 'placeholder', 'utf-8');

    await writeConfig({
      agents: {},
      theme: 'dark',
    });

    await configStore.loadConfigWithModelState();

    const entries = await readdir(dirname(MOCK_MODEL_CONFIG_FILE));
    expect(entries.some((entry) => /^config\..+\.toml$/.test(entry) && entry !== basename(MOCK_MODEL_CONFIG_FILE))).toBe(true);
    expect(entries.some((entry) => /^config\.toml\.invalid-/.test(entry))).toBe(false);
  });

  test('requires model selection when recovery issues leave no saved profiles', async () => {
    userLayerConfig = {
      ...AUTH_CREDENTIAL_DEFAULTS,
      interpreter_app: {
        storage_version: 1,
        providers: {
          'builtin:agent': {
            createdAt: 0,
            id: 'builtin:agent',
            name: 'CLI Agent',
            type: 'agent',
            updatedAt: 0,
          },
          'builtin:local': {
            createdAt: 0,
            id: 'builtin:local',
            name: 'Local (Ollama / LM Studio)',
            type: 'local',
            updatedAt: 0,
          },
          'builtin:openai-oauth': {
            createdAt: 0,
            id: 'builtin:openai-oauth',
            name: 'OpenAI (OAuth)',
            type: 'openai-oauth',
            updatedAt: 0,
          },
        },
      },
      model_providers: {
        interpreter: {
          base_url: 'https://api.example.invalid/v0/openrouter',
          experimental_bearer_token: 'token',
          name: 'Interpreter',
          requires_openai_auth: false,
          wire_api: 'responses',
          http_headers: {
            'x-api-key': 'token',
          },
        },
      },
      storage_version: 1,
      projects: {
        '/Users/example/Projects/interpreter-workstation': {
          trust_level: 'trusted',
        },
      },
    };

    await writeConfig({
      agents: {},
      theme: 'dark',
    });

    const fullConfig = await configStore.loadConfigWithModelState();

    expect(fullConfig.profiles).toEqual([]);
    expect(fullConfig.defaultProfileId).toBeUndefined();
    expect(fullConfig.fastProfileId).toBeUndefined();
  });

  // NOTE(victor): On Windows, antivirus and search indexers briefly hold file
  // handles on config.toml, causing the Rust atomic-rename (tempfile::persist)
  // to fail with "failed to persist config.toml". saveModelConfigState retries
  // transient persist errors with backoff. See sindresorhus/conf -> stubborn-fs
  // and Git's mingw_rename for prior art on this pattern.
  test('retries transient config.toml persist failures on Windows', async () => {
    const profile = {
      id: 'custom:retry-test',
      name: 'Retry Test',
      modelId: 'test-model',
      provider: 'openai-oauth',
      providerId: 'builtin:openai-oauth',
      isBuiltin: false,
    };

    await writeConfig({ agents: {}, theme: 'dark' });

    configWriteFailure = new Error(
      'failed to persist config.toml at \\\\?\\C:\\Users\\Administrator\\AppData\\Roaming\\interpreter\\codex-home\\config.toml',
    );

    await configStore.addProfile(profile as any);

    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(2);
    const fullConfig = await configStore.loadConfigWithModelState();
    expect(fullConfig.profiles?.some((p) => p.id === profile.id)).toBe(true);
  });

  test('does not retry non-persist config write errors', async () => {
    const profile = {
      id: 'custom:no-retry-test',
      name: 'No Retry Test',
      modelId: 'test-model',
      provider: 'openai-oauth',
      providerId: 'builtin:openai-oauth',
      isBuiltin: false,
    };

    await writeConfig({ agents: {}, theme: 'dark' });

    configWriteFailure = new Error('permission denied while updating config.toml');

    await expect(configStore.addProfile(profile as any)).rejects.toThrow(
      'permission denied while updating config.toml',
    );
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(1);
  });

  test('writes file-based auth credentials store settings on first config load', async () => {
    const providers = buildProviders();
    const profile = {
      id: 'custom:auth-cred-test',
      name: 'Auth Credentials Test',
      modelId: 'test-model',
      provider: 'openai-oauth',
      providerId: 'builtin:openai-oauth',
      isBuiltin: false,
    };

    userLayerConfig = {
      interpreter_app: {
        storage_version: 1,
        profiles: [profile],
        providers,
        default_profile_id: profile.id,
      },
    };

    await writeConfig({ agents: {}, theme: 'dark' });

    await configStore.loadConfigWithModelState();

    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(1);
    const batchCall = mockConfigBatchWrite.mock.calls[0]![0] as { edits: Array<{ keyPath: string; value: unknown; mergeStrategy: string }> };
    const authEdits = batchCall.edits.filter((e) => AUTH_CREDENTIAL_KEYS.has(e.keyPath));
    expect(authEdits).toEqual([
      { keyPath: 'cli_auth_credentials_store', value: 'file', mergeStrategy: 'upsert' },
      { keyPath: 'mcp_oauth_credentials_store', value: 'file', mergeStrategy: 'upsert' },
    ]);
    expect((userLayerConfig as any).cli_auth_credentials_store).toBe('file');
    expect((userLayerConfig as any).mcp_oauth_credentials_store).toBe('file');
  });

  test('loadConfigWithModelState succeeds when auth credentials write fails due to unwritable config', async () => {
    const providers = buildProviders();
    const profile = {
      id: 'custom:auth-write-fail',
      name: 'Auth Write Fail Test',
      modelId: 'test-model',
      provider: 'openai-oauth',
      providerId: 'builtin:openai-oauth',
      isBuiltin: false,
    };

    userLayerConfig = {
      interpreter_app: {
        storage_version: 1,
        profiles: [profile],
        providers,
        default_profile_id: profile.id,
      },
    };

    await writeConfig({ agents: {}, theme: 'dark' });

    configWriteFailure = new Error('EACCES: permission denied, rename config.toml');

    const config = await configStore.loadConfigWithModelState();

    expect(config).toBeDefined();
    expect(config.theme).toBe('dark');
    expect(config.profiles).toEqual([profile]);
    expect(config.defaultProfileId).toBe(profile.id);
  });

  test('includes auth credentials edits alongside model config in profile save batch', async () => {
    const profile = {
      id: 'custom:batch-auth-test',
      name: 'Batch Auth Test',
      modelId: 'test-model',
      provider: 'openai-oauth',
      providerId: 'builtin:openai-oauth',
      isBuiltin: false,
    };

    await writeConfig({ agents: {}, theme: 'dark' });
    await configStore.addProfile(profile as any);

    const lastCall = mockConfigBatchWrite.mock.calls.at(-1)![0] as { edits: Array<{ keyPath: string; value: unknown; mergeStrategy: string }> };
    const keyPaths = lastCall.edits.map((e) => e.keyPath);
    expect(keyPaths).toContain('interpreter_app');
    expect(keyPaths).toContain('cli_auth_credentials_store');
    expect(keyPaths).toContain('mcp_oauth_credentials_store');
  });
});

describe('model persistence boundaries', () => {
  const remote = { id: 'remote', name: 'Remote', provider: 'openai-oauth', modelId: 'remote', isBuiltin: false };
  const local = { id: 'local', name: 'Local', provider: 'local', modelId: 'mine', isBuiltin: false,
    baseURL: 'http://localhost:11434/v1', codexProfileId: 'ollama' };
  const section = (id: string) => ({ storage_version: 1, providers: buildProviders(),
    profiles: [remote, local], default_profile_id: id, fast_profile_id: local.id });
  const pause = () => {
    let resume!: () => void;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    return { wait, resume };
  };
  beforeEach(async () => {
    await writeConfig({ agents: {}, telemetryEnabled: true, simplePrimaryThreads: { workspace: 'old' } });
    userLayerConfig.interpreter_app = section(local.id);
    await writeFile(MOCK_MODEL_CONFIG_FILE, stringifyToml(userLayerConfig));
  });

  test('profile discovery cannot undo setup and privacy saved during the capability check', async () => {
    const { createDefaultOnboardingState } = await import('../shared/types/onboardingState');
    const entered = pause(), release = pause();
    const discover = async () => {
      entered.resume();
      await release.wait;
      return { installed: true, loggedIn: false };
    };
    mock.module('./handlers/providers', () => ({ getClaudeCodeStatus: discover }));
    const { listProfiles } = await import('./handlers/profiles');
    const pending = listProfiles();
    try {
      await entered.wait;
      await configStore.setTelemetryEnabled(false);
      await configStore.setOnboardingState({ ...createDefaultOnboardingState(), completed: true });
      expect(await configStore.getTelemetryEnabled()).toBe(false);
      expect((await configStore.getOnboardingState()).completed).toBe(true);
    } finally {
      release.resume();
    }
    const result = await pending;
    expect(result.profiles.some(profile => profile.id === 'auto:claude-code-terminal')).toBe(true);
    configStore.clearConfigCache();
    expect(await configStore.getTelemetryEnabled()).toBe(false);
    expect((await configStore.getOnboardingState()).completed).toBe(true);
    expect(await configStore.getDefaultProfileId()).toBe(local.id);
  });

  test('a delayed transient failure cannot retry over a later selection', async () => {
    const entered = pause(), release = pause();
    mockConfigBatchWrite.mockImplementationOnce(async () => {
      entered.resume();
      await release.wait;
      throw new Error('failed to persist config.toml');
    });
    const pending = configStore.setDefaultProfileId(remote.id);
    await entered.wait;
    await configStore.setDefaultProfileId(local.id);
    release.resume();
    const failed = await pending.then(() => false, () => true);
    configStore.clearConfigCache();
    expect(await configStore.getDefaultProfileId()).toBe(local.id);
    expect(failed).toBe(true);
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(2);
  });

  test('the original version guards every retry and a conflict never rolls back the intervening edit', async () => {
    const write = mockConfigBatchWrite.getMockImplementation()!;
    mockConfigBatchWrite.mockImplementationOnce(async () => { throw new Error('failed to persist config.toml'); })
      .mockImplementationOnce(async params => {
        await write(params);
        userLayerConfig.interpreter_app = { ...section(local.id), fast_profile_id: remote.id };
        throw new Error('lost reply');
      });
    await expect(configStore.setDefaultProfileId(remote.id)).rejects.toThrow('changed');
    expect(mockConfigBatchWrite.mock.calls.map(([params]) => params.expectedVersion)).toEqual(['1', '1']);
    configStore.clearConfigCache();
    const loaded = await configStore.loadConfigWithModelState();
    expect(loaded.defaultProfileId).toBe(local.id);
    expect(loaded.fastProfileId).toBe(remote.id);
  });

  test('a delayed initial read cannot revive an older selection after a newer edit', async () => {
    await configStore.loadConfigWithModelState();
    const entered = pause(), release = pause();
    const read = mockConfigRead.getMockImplementation()!;
    mockConfigRead.mockImplementationOnce(async () => {
      const stale = structuredClone(await read());
      entered.resume();
      await release.wait;
      return stale;
    });
    const old = configStore.setDefaultProfileId(remote.id);
    await entered.wait;
    await configStore.setDefaultProfileId(local.id);
    release.resume();
    await expect(old).rejects.toThrow('changed');
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(1);
    expect(await configStore.getDefaultProfileId()).toBe(local.id);
  });

  test('a delayed snapshot cannot overwrite a newer successful edit', async () => {
    const previous = await configStore.loadConfigWithModelState();
    previous.defaultProfileId = remote.id;
    await configStore.setFastProfileId(remote.id);
    await expect(configStore.saveConfig(previous)).rejects.toThrow('changed');
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(1);
    expect(await configStore.getDefaultProfileId()).toBe(local.id);
    expect(await configStore.getFastProfileId()).toBe(remote.id);
  });

  test('a rejected repair cannot mask an intervening durable selection', async () => {
    const entered = pause(), release = pause();
    userLayerConfig.interpreter_app = { ...section(local.id), profiles: [remote, { ...local, isBuiltin: true }] };
    await writeFile(MOCK_MODEL_CONFIG_FILE, stringifyToml(userLayerConfig));
    mockConfigBatchWrite.mockImplementationOnce(async () => {
      entered.resume();
      await release.wait;
      throw new Error('write denied');
    });
    const pending = configStore.loadConfigWithModelState();
    await entered.wait;
    userLayerConfig.interpreter_app = section(remote.id);
    await writeFile(MOCK_MODEL_CONFIG_FILE, stringifyToml(userLayerConfig));
    release.resume();
    const loaded = await pending;
    expect(await configStore.getDefaultProfileId()).toBe(remote.id);
    expect(loaded.defaultProfileId).toBe(remote.id);
    expect(broadcastEvent).not.toHaveBeenCalled();
  });

  test('a lost acknowledgement is reconciled against the durable model section', async () => {
    const write = mockConfigBatchWrite.getMockImplementation()!;
    mockConfigBatchWrite.mockImplementationOnce(async params => {
      await write(params);
      throw new Error('lost reply');
    });
    await configStore.setDefaultProfileId(remote.id);
    configStore.clearConfigCache();
    expect(await configStore.getDefaultProfileId()).toBe(remote.id);
    expect(mockConfigBatchWrite).toHaveBeenCalledTimes(1);
  });

  for (const reject of [false, true]) {
    test(`stale model save preserves revoked consent and the latest primary (reject: ${reject})`, async () => {
      const snapshot = await configStore.loadConfigWithModelState();
      snapshot.defaultProfileId = remote.id;
      await configStore.saveConfig({ ...await configStore.loadConfig(), telemetryEnabled: false,
        simplePrimaryThreads: { workspace: 'new' } });
      if (reject) configWriteFailure = new Error('write denied');
      const result = configStore.saveConfig(snapshot);
      if (reject) await expect(result).rejects.toThrow('write denied');
      else await result;
      configStore.clearConfigCache();
      const loaded = await configStore.loadConfigWithModelState();
      expect(loaded.telemetryEnabled).toBe(false);
      expect(loaded.simplePrimaryThreads).toEqual({ workspace: 'new' });
      expect(loaded.defaultProfileId).toBe(reject ? local.id : remote.id);
    });
  }

  test('a delayed paired-device write preserves completed setup and revoked consent', async () => {
    const { configDevicePersistence } = await import('./deviceConnections/deviceRegistry');
    const { createDefaultOnboardingState } = await import('../shared/types/onboardingState');
    const entered = pause(), release = pause();
    const load = configStore.loadConfig;
    const delayed = spyOn(configStore, 'loadConfig').mockImplementationOnce(async () => {
      const snapshot = await load();
      entered.resume();
      await release.wait;
      return snapshot;
    });
    const pending = configDevicePersistence().write([]);
    try {
      await entered.wait;
      await configStore.setTelemetryEnabled(false);
      await configStore.setOnboardingState({ ...createDefaultOnboardingState(), completed: true });
      expect(await configStore.getTelemetryEnabled()).toBe(false);
      expect((await configStore.getOnboardingState()).completed).toBe(true);
    } finally {
      delayed.mockRestore();
      release.resume();
      await pending;
    }
    configStore.clearConfigCache();
    const saved = await configStore.loadConfig();
    expect(saved.connectedDevices).toEqual([]);
    expect(saved.telemetryEnabled).toBe(false);
    expect(saved.onboardingState?.completed).toBe(true);
  });

  test('concurrent binding and consent changes survive a delayed model write', async () => {
    const entered = pause(), release = pause();
    const write = mockConfigBatchWrite.getMockImplementation()!;
    mockConfigBatchWrite.mockImplementationOnce(async params => {
      entered.resume();
      await release.wait;
      return write(params);
    });
    const pending = configStore.setDefaultProfileId(remote.id);
    await entered.wait;
    const binding = await configStore.loadConfig();
    binding.simplePrimaryThreads = { workspace: 'later' };
    await configStore.setTelemetryEnabled(false);
    await configStore.saveConfig(binding);
    release.resume();
    await pending;
    configStore.clearConfigCache();
    const loaded = await configStore.loadConfigWithModelState();
    expect(loaded.telemetryEnabled).toBe(false);
    expect(loaded.simplePrimaryThreads).toEqual({ workspace: 'later' });
    expect(loaded.defaultProfileId).toBe(remote.id);
  });

  test('a snapshot from a previous store generation never becomes a JSON write', async () => {
    const snapshot = await configStore.loadConfigWithModelState();
    snapshot.defaultProfileId = remote.id;
    await configStore.saveConfig({ ...await configStore.loadConfig(), telemetryEnabled: false,
      simplePrimaryThreads: { workspace: 'later' } });
    configStore.clearConfigCache();
    await expect(configStore.saveConfig(snapshot)).rejects.toThrow('changed');
    expect((await configStore.loadConfig()).profiles).toBeUndefined();
    const current = await configStore.loadConfigWithModelState();
    expect(current.telemetryEnabled).toBe(false);
    expect(current.simplePrimaryThreads).toEqual({ workspace: 'later' });
    expect(current.defaultProfileId).toBe(local.id);
  });

  test('migration removes only the model fields from the latest JSON', async () => {
    await writeConfig({ agents: {}, profiles: [local], defaultProfileId: local.id, telemetryEnabled: true });
    const write = mockConfigBatchWrite.getMockImplementation()!;
    mockConfigBatchWrite.mockImplementationOnce(async params => {
      await configStore.saveConfig({ ...await configStore.loadConfig(), telemetryEnabled: false,
        simplePrimaryThreads: { workspace: 'latest' } });
      return write(params);
    });
    const result = await configStore.loadConfigWithModelState();
    const saved = await configStore.loadConfig();
    expect(saved.telemetryEnabled).toBe(false);
    expect(saved.simplePrimaryThreads).toEqual({ workspace: 'latest' });
    expect(saved.profiles).toBeUndefined();
    expect(result.simplePrimaryThreads).toEqual(saved.simplePrimaryThreads);
    expect(result.defaultProfileId).toBe(local.id);
  });

  test('v8 removal of an unrelated ACP profile cannot replace retired choices', async () => {
    await writeConfig({ agents: {}, configVersion: 8, profiles: [remote, { ...local, id: 'old', provider: 'acp' }],
      defaultProfileId: 'onboarding:interpreter-smart', fastProfileId: 'auto:hosted-fast' });
    const result = await configStore.loadConfigWithModelState();
    expect(result.profiles).toEqual([remote]);
    expect(result.defaultProfileId).toBeUndefined();
    expect(result.fastProfileId).toBeUndefined();
    expect(result.retiredSelections).toEqual({ default: true, fast: true });
  });

  for (const brokenProfile of [false, true]) {
    test(`a damaged retired provider alias cannot transfer its selections (profile damaged: ${brokenProfile})`, async () => {
      const alias = { id: 'alias', type: 'api', name: 'Alias', baseURL: 'https://oi-new-api.fly.dev/v0/openrouter' };
      const prior = { id: 'mine', provider: 'api', modelId: 'ordinary', providerId: 'alias', isBuiltin: false };
      userLayerConfig.interpreter_app = { providers: { ...buildProviders(), alias },
        profiles: [remote, brokenProfile ? prior : { ...prior, name: 'Mine' }, local],
        default_profile_id: prior.id, fast_profile_id: prior.id };
      await writeFile(MOCK_MODEL_CONFIG_FILE, stringifyToml(userLayerConfig));
      for (let pass = 0; pass < 2; pass++) {
        configStore.clearConfigCache();
        const result = await configStore.loadConfigWithModelState();
        expect(result.defaultProfileId).toBeUndefined();
        expect(result.fastProfileId).toBeUndefined();
        expect(result.retiredSelections).toEqual({ default: true, fast: true });
        expect(result.profiles).toEqual([remote, local]);
      }
      expect(mockConfigBatchWrite).toHaveBeenCalledTimes(1);
    });
  }

  test('independent damage leaves a missing fast slot unresolved and a valid explicit default intact', async () => {
    userLayerConfig.interpreter_app = { ...section(local.id), fast_profile_id: 'damaged', profiles: [remote, local, { id: 'damaged' }] };
    await writeFile(MOCK_MODEL_CONFIG_FILE, stringifyToml(userLayerConfig));
    await configStore.loadConfigWithModelState();
    configStore.clearConfigCache();
    const loaded = await configStore.loadConfigWithModelState();
    expect(loaded.defaultProfileId).toBe(local.id);
    expect(loaded.fastProfileId).toBeUndefined();
    expect(loaded.retiredSelections).toEqual({ fast: true });
    await configStore.setFastProfileId(remote.id);
    expect(await configStore.getFastProfileId()).toBe(remote.id);
  });

  test('a stale parser diagnostic cannot reset a valid file', async () => {
    await mkdir(dirname(MODEL_CONFIG_FILE), { recursive: true });
    const original = stringifyToml(userLayerConfig);
    await writeFile(MODEL_CONFIG_FILE, original);
    mockConfigRead.mockRejectedValueOnce(new Error('failed to read configuration layers: config.toml:1:1: unclosed table'));
    expect(await configStore.getDefaultProfileId()).toBe(local.id);
    expect(mockConfigBatchWrite).not.toHaveBeenCalled();
    expect(await readFile(MODEL_CONFIG_FILE, 'utf8')).toBe(original);
  });

  test('changed settings during a damaged read are reloaded before copying or repairing', async () => {
    const read = mockConfigRead.getMockImplementation()!;
    userLayerConfig.interpreter_app = { ...section('builtin:smart'), profiles: [remote, { ...local, isBuiltin: true }] };
    await writeFile(MOCK_MODEL_CONFIG_FILE, stringifyToml(userLayerConfig));
    const before = await recoveryFiles();
    mockConfigRead.mockImplementationOnce(async () => {
      const stale = structuredClone(await read());
      userLayerConfig.interpreter_app = section(local.id);
      await writeFile(MOCK_MODEL_CONFIG_FILE, stringifyToml(userLayerConfig));
      return stale;
    });
    const result = await configStore.loadConfigWithModelState();
    expect(result.defaultProfileId).toBe(local.id);
    expect(mockConfigBatchWrite).not.toHaveBeenCalled();
    expect(await recoveryFiles()).toEqual(before);
    expect(broadcastEvent).not.toHaveBeenCalled();
  });

  test('a transient layer timeout never removes or replaces healthy settings', async () => {
    await mkdir(dirname(MODEL_CONFIG_FILE), { recursive: true });
    const original = stringifyToml(userLayerConfig);
    await writeFile(MODEL_CONFIG_FILE, original);
    const before = await recoveryFiles(dirname(MODEL_CONFIG_FILE));
    const remove = spyOn(fsPromises, 'unlink').mockRejectedValue(new Error('blocked removal'));
    try {
      mockConfigRead.mockRejectedValueOnce(new Error('failed to read configuration layers: temporary timeout reading config.toml'));
      const failure = await configStore.loadConfigWithModelState().then(() => '', error => error.message);
      expect(remove).not.toHaveBeenCalled();
      expect(mockConfigBatchWrite).not.toHaveBeenCalled();
      expect(await recoveryFiles(dirname(MODEL_CONFIG_FILE))).toEqual(before);
      expect(await readFile(MODEL_CONFIG_FILE, 'utf8')).toBe(original);
      expect(failure).toContain('timeout');
      expect(await configStore.getDefaultProfileId()).toBe(local.id);
    } finally {
      remove.mockRestore();
    }
  });
});
