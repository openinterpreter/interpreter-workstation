import { randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CURRENT_CONFIG_VERSION } from './configMigrations';
import { AppConfigSchema, SettingsSnapshotSchema } from './configSchema';
import type { AppConfig } from './configStore';

export const configStoreFs = { open, link, rename };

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
  return config;
}

async function readExisting(path: string): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error('Expected a regular settings file');
    return await readFile(path, 'utf8');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

export async function readSettingsForRecovery(path: string, legacyPath: string): Promise<AppConfig | undefined> {
  const contents = await readExisting(path) ?? await readExisting(legacyPath);
  return contents === undefined ? undefined : parseConfig(contents);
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
): Promise<boolean> {
  const active = await readExisting(path);
  const legacy = active === undefined && path !== legacyPath ? await readExisting(legacyPath) : undefined;
  const contents = active ?? legacy;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });

  let config: AppConfig;
  const replace = active !== undefined;
  try {
    config = contents === undefined ? { agents: {}, configVersion: CURRENT_CONFIG_VERSION } : parseConfig(contents);
  } catch (error) {
    if (!(error instanceof SyntaxError) || active === undefined) throw error;
    // Quarantine the original inode before replacing it. On a failed write
    // the original remains at its normal location. Do not copy its bytes.
    if (process.platform !== 'win32') await chmod(path, 0o600);
    await configStoreFs.link(path, `${path}.invalid-${randomUUID()}`);
    config = { agents: {}, configVersion: CURRENT_CONFIG_VERSION };
  }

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
  if (legacy !== undefined) {
    // A leftover after failed cleanup must never win on the next launch.
    if (await readExisting(legacyPath) === legacy) await unlink(legacyPath).catch(() => {});
    return true;
  }
  return false;
}
