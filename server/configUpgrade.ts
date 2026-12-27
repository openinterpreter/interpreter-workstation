import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CURRENT_CONFIG_VERSION } from './configMigrations';
import { AppConfigSchema, SettingsSnapshotSchema } from './configSchema';
import type { AppConfig } from './configStore';

export const configStoreFs = { open, link, rename, readFile };

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

// Only validated numbers, booleans and closed enums. Never include a whole
// profile, path, URL, free-text field or opaque extension in a settings backup.
const backupFields = {
  ...SettingsSnapshotSchema.pick({
    backgroundOpacity: true, zoomFactor: true, theme: true, language: true, primaryColor: true,
    maxSteps: true, maxSubagentDepth: true, autoContinuationLimit: true, showHelpPanelPreview: true,
    reviewMarkdownEdits: true, launchAtLogin: true, advancedMode: true, showSimpleFeedback: true,
    autoApproveLowRiskMediaCards: true, telemetryEnabled: true, allowAgentAddTools: true,
    allowLocalMcpServers: true, allowModelSkillEditing: true,
  }).shape,
  ...AppConfigSchema.pick({
    configVersion: true, codexNetworkAccess: true, codexApprovalPolicy: true,
    codexSandboxMode: true, codexReadAccessMode: true,
  }).shape,
};

async function writePrivateFile(path: string, contents: string): Promise<void> {
  const file = await configStoreFs.open(path, 'wx', 0o600);
  try {
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    await unlink(path).catch(() => {});
    throw error;
  }
}

async function backupSettings(path: string, config: AppConfig): Promise<string> {
  const settings: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(backupFields)) {
    const result = schema.safeParse(config[key as keyof AppConfig]);
    if (result.success) settings[key] = result.data;
  }
  const contents = JSON.stringify(settings, null, 2);
  const base = `${path}.pre-migration-v${CURRENT_CONFIG_VERSION}`;
  try {
    await writePrivateFile(base, contents);
    return base;
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
    const retry = `${base}-${randomUUID()}`;
    await writePrivateFile(retry, contents);
    return retry;
  }
}

export function parseConfig(contents: string): AppConfig {
  let config: AppConfig;
  try {
    config = JSON.parse(contents);
  } catch {
    // JSON.parse errors can contain fragments of the input.
    throw new SyntaxError('Invalid settings JSON');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new SyntaxError('Expected a settings object');
  }
  const version = config.configVersion;
  if (version !== undefined && (!Number.isSafeInteger(version) || version < 0 || version > CURRENT_CONFIG_VERSION)) {
    throw new Error('Unsupported settings version. Open this profile with a compatible Workstation version.');
  }
  if (!AppConfigSchema.shape.onboardingState.safeParse(config.onboardingState).success
    || !AppConfigSchema.shape.telemetryEnabled.safeParse(config.telemetryEnabled).success) {
    throw new Error('Invalid or unsupported setup or privacy settings');
  }
  return config;
}

// Keep track of an observed source across retries and file watcher events.
// A temporarily missing profile must not turn into a fresh install on retry.
type ProfileSource = { path?: string };

async function readExisting(path: string, source?: ProfileSource): Promise<string | undefined> {
  try {
    const entry = await lstat(path);
    if (source) source.path = path;
    if (!entry.isFile()) throw new Error('Expected a regular settings file');
  } catch (error) {
    if (hasCode(error, 'ENOENT') && source?.path !== path) return undefined;
    throw error;
  }
  // Once a file was observed, even ENOENT during the read is a failure.
  // Never switch to legacy settings or first launch in that case.
  return configStoreFs.readFile(path, 'utf8');
}

// Prepare the replacement in the destination directory, including when the
// legacy home and Electron userData are on different volumes.
async function publishConfig(path: string, config: AppConfig, replace: boolean): Promise<void> {
  const staged = `${path}.${randomUUID()}.tmp`;
  await writePrivateFile(staged, JSON.stringify(config, null, 2));
  try {
    if (replace) await configStoreFs.rename(staged, path);
    else await configStoreFs.link(staged, path); // Never clobber a competing first launch.
  } finally {
    await unlink(staged).catch(() => {});
  }
}

export async function upgradeSettings(
  path: string,
  legacyPath: string,
  prepare: (config: AppConfig) => Promise<boolean>,
  source: ProfileSource = {},
): Promise<boolean> {
  const active = await readExisting(path, source);
  const legacy = active === undefined && path !== legacyPath ? await readExisting(legacyPath, source) : undefined;
  const contents = active ?? legacy;
  const config: AppConfig = contents === undefined
    ? { agents: {}, configVersion: CURRENT_CONFIG_VERSION }
    : parseConfig(contents);
  const replace = active !== undefined;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });

  if (legacy !== undefined || (config.configVersion ?? 0) < CURRENT_CONFIG_VERSION) {
    config.lastMigrationBackupPath = await backupSettings(path, config);
  }
  const changed = await prepare(config);
  if (changed || !replace) {
    if (replace && await readExisting(path) !== active) {
      throw new Error('Settings changed during upgrade. Retry with one Workstation instance.');
    }
    await publishConfig(path, config, replace);
  }
  source.path = path;
  if (legacy !== undefined) {
    // A leftover after failed cleanup must never win on the next launch.
    if (await readExisting(legacyPath) === legacy) await unlink(legacyPath).catch(() => {});
    return true;
  }
  return false;
}
