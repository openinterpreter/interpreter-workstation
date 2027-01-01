import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { getSimpleProjectSetting, setSimpleProjectSetting, loadConfig, type AppConfig } from './configStore';
import { primaryProject, primaryKey } from './primaryProjects';
import type { PrimaryFrame } from '../shared/types/primaryFrame';
import { isAppSourceOrBundlePath } from './workspacePersistence';
import {
  getCurrentWindowSessionKey,
  getWindowSessionSimpleProject,
  updateWindowSessionSimpleProject,
} from './utils/windowSessions';
import { getSimpleWorkspacePath, validateSimpleWorkspacePath } from './simpleWorkspace';
import {
  SIMPLE_INTERFACE_DESIGN_SKILL,
  SIMPLE_INTERFACE_LEGACY_AGENTS_PREFIX,
  SIMPLE_INTERFACE_MANAGED_AGENTS,
  SIMPLE_INTERFACE_MANAGED_AGENTS_MARKER,
} from './simpleInterfaceSkill';

export const SIMPLE_PROJECT_METADATA = join('.interpreter', 'project.json');

export type SimpleProjectMetadata = {
  version: 1;
  id: string;
  name: string;
  createdAt: string;
};

export type SimpleProject = {
  path: string;
  metadata: SimpleProjectMetadata;
  legacy: boolean;
};

function isChild(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function canonicalDirectory(inputPath: string): string {
  if (typeof inputPath !== 'string' || !inputPath.trim() || inputPath.includes('\0') || !isAbsolute(inputPath)) {
    throw new Error('Choose an absolute project folder.');
  }
  const requested = resolve(inputPath);
  if (!existsSync(requested)) throw new Error('The selected project folder does not exist.');
  if (lstatSync(requested).isSymbolicLink()) throw new Error('A symlink cannot be an interface project.');
  if (!statSync(requested).isDirectory()) throw new Error('An interface project must be a folder.');
  return realpathSync(requested);
}

function readMetadata(projectPath: string): SimpleProjectMetadata | null {
  const metadataPath = join(projectPath, SIMPLE_PROJECT_METADATA);
  if (!existsSync(metadataPath)) return null;
  const parsed = JSON.parse(readFileSync(metadataPath, 'utf8')) as Partial<SimpleProjectMetadata>;
  if (parsed.version !== 1 || typeof parsed.id !== 'string' || typeof parsed.name !== 'string' || typeof parsed.createdAt !== 'string') {
    throw new Error('This folder has invalid Interpreter project metadata.');
  }
  return { version: 1, id: parsed.id, name: parsed.name, createdAt: parsed.createdAt };
}

function findContainingProject(candidatePath: string): string | null {
  let cursor = dirname(candidatePath);
  while (cursor !== parse(cursor).root) {
    if (existsSync(join(cursor, SIMPLE_PROJECT_METADATA))) return cursor;
    cursor = dirname(cursor);
  }
  return null;
}

export async function validateSimpleProjectPath(inputPath: string, options?: { forCreation?: boolean }): Promise<string> {
  const projectPath = canonicalDirectory(inputPath);
  const controlPath = validateSimpleWorkspacePath(await getSimpleWorkspacePath());
  if (projectPath === controlPath || isChild(controlPath, projectPath)) {
    throw new Error('Interface projects must be separate from the Interpreter control workspace.');
  }
  if (options?.forCreation) {
    const parentProject = findContainingProject(projectPath);
    if (parentProject) throw new Error(`Start the interface outside the existing project at ${parentProject}.`);
    const existing = readdirSync(projectPath).filter((name) => name !== '.DS_Store');
    if (existing.length > 0) throw new Error('Choose an empty folder for a new interface.');
  } else if (!readMetadata(projectPath)) {
    throw new Error('This folder is not an Interpreter interface project.');
  }
  return projectPath;
}

export function assertSimpleProjectChildPath(projectPath: string, candidatePath: string): string {
  const root = canonicalDirectory(projectPath);
  if (typeof candidatePath !== 'string' || !candidatePath || candidatePath.includes('\0')) {
    throw new Error('Invalid interface project path.');
  }
  const target = resolve(root, candidatePath);
  if (!isChild(root, target)) throw new Error('Path escapes the interface project.');
  let cursor = root;
  for (const part of relative(root, target).split(sep)) {
    cursor = join(cursor, part);
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
      throw new Error('Symlinks are not allowed in an interface project.');
    }
  }
  return target;
}

function seedProject(projectPath: string, metadata: SimpleProjectMetadata): void {
  mkdirSync(join(projectPath, '.interpreter', 'runtime'), { recursive: true });
  mkdirSync(join(projectPath, 'src'), { recursive: true });
  mkdirSync(join(projectPath, 'public'), { recursive: true });
  writeFileSync(join(projectPath, SIMPLE_PROJECT_METADATA), `${JSON.stringify(metadata, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  writeFileSync(join(projectPath, 'package.json'), `${JSON.stringify({
    name: metadata.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'interpreter-interface',
    private: true,
    version: '0.0.0',
    scripts: {
      dev: 'next dev --hostname 127.0.0.1',
      start: 'next dev --hostname 127.0.0.1',
    },
    interpreter: { runtime: 'next', version: 2 },
    dependencies: {
      '@interpreter/interface': 'file:.interpreter/packages/interface',
      '@interpreter/motion': 'file:.interpreter/packages/motion',
      motion: '12.23.26',
      next: '16.4.5',
      react: '19.3.0',
      'react-dom': '19.3.0',
      'react-markdown': '10.1.0',
      'remark-gfm': '4.0.1',
    },
  }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  writeFileSync(join(projectPath, '.interpreter', 'state.json'), '{}\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  syncSimpleProjectManagedFiles(projectPath, { createAgents: true });
}

export function syncSimpleProjectManagedFiles(projectPath: string, options?: { createAgents?: boolean }): void {
  const skillPath = join(projectPath, '.interpreter', 'skills', 'interface-design', 'SKILL.md');
  mkdirSync(dirname(skillPath), { recursive: true });
  if (!existsSync(skillPath) || readFileSync(skillPath, 'utf8') !== SIMPLE_INTERFACE_DESIGN_SKILL) {
    writeFileSync(skillPath, SIMPLE_INTERFACE_DESIGN_SKILL, { encoding: 'utf8', mode: 0o600 });
  }
  const agentsPath = join(projectPath, 'AGENTS.md');
  if (options?.createAgents && !existsSync(agentsPath)) {
    writeFileSync(agentsPath, SIMPLE_INTERFACE_MANAGED_AGENTS, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return;
  }
  if (!existsSync(agentsPath)) return;

  const existingAgents = readFileSync(agentsPath, 'utf8');
  const isManaged = existingAgents.includes(SIMPLE_INTERFACE_MANAGED_AGENTS_MARKER)
    || existingAgents.startsWith(SIMPLE_INTERFACE_LEGACY_AGENTS_PREFIX);
  if (!isManaged) return;

  const nextRulesStart = existingAgents.indexOf('<!-- BEGIN:nextjs-agent-rules -->');
  const nextRules = nextRulesStart >= 0 ? existingAgents.slice(nextRulesStart).trim() : '';
  const refreshedAgents = nextRules
    ? `${SIMPLE_INTERFACE_MANAGED_AGENTS.trimEnd()}\n\n${nextRules}\n`
    : SIMPLE_INTERFACE_MANAGED_AGENTS;
  if (existingAgents !== refreshedAgents) {
    writeFileSync(agentsPath, refreshedAgents, { encoding: 'utf8', mode: 0o600 });
  }
}

async function activateSimpleProject(projectPath: string): Promise<void> {
  await setSimpleProjectSetting(projectPath);
  const sessionKey = getCurrentWindowSessionKey();
  if (sessionKey) updateWindowSessionSimpleProject(sessionKey, projectPath);
}

export async function createSimpleProject(inputPath: string, options?: { activate?: boolean }): Promise<SimpleProject> {
  const projectPath = await validateSimpleProjectPath(inputPath, { forCreation: true });
  const metadata: SimpleProjectMetadata = {
    version: 1,
    id: randomUUID(),
    name: basename(projectPath),
    createdAt: new Date().toISOString(),
  };
  seedProject(projectPath, metadata);
  if (options?.activate !== false) await activateSimpleProject(projectPath);
  else await setSimpleProjectSetting(projectPath, { activate: false });
  return { path: projectPath, metadata, legacy: false };
}

export async function openSimpleProject(inputPath: string, options?: { activate?: boolean }): Promise<SimpleProject> {
  const projectPath = await validateSimpleProjectPath(inputPath);
  const metadata = readMetadata(projectPath);
  if (!metadata) throw new Error('This folder is not an Interpreter interface project.');
  syncSimpleProjectManagedFiles(projectPath);
  if (options?.activate !== false) await activateSimpleProject(projectPath);
  else await setSimpleProjectSetting(projectPath, { activate: false });
  return { path: projectPath, metadata, legacy: false };
}

function readSimpleProject(inputPath: string): SimpleProject {
  const projectPath = canonicalDirectory(inputPath);
  const metadata = readMetadata(projectPath);
  if (!metadata) throw new Error('This folder is not an Interpreter interface project.');
  syncSimpleProjectManagedFiles(projectPath);
  return { path: projectPath, metadata, legacy: false };
}

/**
 * Resolve and validate an existing Interface project by explicit path without
 * altering Simple Mode's active global/session selection.
 */
export function resolveSimpleProjectByPath(inputPath: string): SimpleProject {
  return readSimpleProject(inputPath);
}

function sanitizeInterfaceSlug(rawName?: string): string {
  const normalized = (rawName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return normalized || 'interface';
}

export async function createWorkspaceInterfaceProject(
  workspacePath: string,
  name?: string,
): Promise<SimpleProject> {
  let effectiveWorkspacePath = workspacePath;
  if (isAppSourceOrBundlePath(effectiveWorkspacePath)) {
    const safeDefault = join(homedir(), 'Documents', 'My Workspace');
    mkdirSync(safeDefault, { recursive: true });
    console.warn('[SimpleProjects] Refusing to scaffold interface inside app source/bundle; using workspace:', safeDefault);
    effectiveWorkspacePath = safeDefault;
  }
  const root = canonicalDirectory(effectiveWorkspacePath);
  const interfacesDir = join(root, '.interpreter', 'interfaces');
  mkdirSync(interfacesDir, { recursive: true, mode: 0o700 });

  const slug = sanitizeInterfaceSlug(name);
  let candidate = '';
  for (let suffix = 0; suffix < 100; suffix += 1) {
    const folderName = suffix === 0 ? slug : `${slug}-${suffix + 1}`;
    const nextPath = join(interfacesDir, folderName);
    if (!existsSync(nextPath)) {
      candidate = nextPath;
      break;
    }
  }
  if (!candidate) {
    throw new Error('Could not allocate a unique folder for this interface.');
  }

  mkdirSync(candidate, { recursive: false, mode: 0o700 });
  const canonicalProjectPath = canonicalDirectory(candidate);
  const displayName = (name && name.trim()) || 'Workspace Interface';
  const metadata: SimpleProjectMetadata = {
    version: 1,
    id: randomUUID(),
    name: displayName,
    createdAt: new Date().toISOString(),
  };
  seedProject(canonicalProjectPath, metadata);
  return { path: canonicalProjectPath, metadata, legacy: false };
}

export function listWorkspaceInterfaceProjects(workspacePath: string): SimpleProject[] {
  const root = canonicalDirectory(workspacePath);
  const interfacesDir = join(root, '.interpreter', 'interfaces');
  if (!existsSync(interfacesDir)) return [];
  const results: SimpleProject[] = [];
  for (const entry of readdirSync(interfacesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(interfacesDir, entry.name);
    try {
      results.push(readSimpleProject(candidate));
    } catch {
      /* Ignore incomplete or invalid interface folders */
    }
  }
  return results.sort((a, b) => Date.parse(b.metadata.createdAt) - Date.parse(a.metadata.createdAt));
}

function nextDefaultProjectPath(controlPath: string, reserved: string[]): string {
  const parent = dirname(controlPath);
  const base = `${basename(controlPath)} Interface`;
  for (let suffix = 0; suffix < 100; suffix += 1) {
    const candidate = join(parent, suffix === 0 ? base : `${base} ${suffix + 1}`);
    if (reserved.includes(candidate) || (existsSync(candidate) && canonicalDirectory(candidate) !== candidate)) continue;
    if (!existsSync(candidate)) return candidate;
    const metadata = readMetadata(candidate);
    if (metadata) return candidate;
  }
  throw new Error('Could not choose a folder for the default Interpreter interface.');
}

/** Preview the native cwd after a primary clear without creating a project. */
export function previewFreshPrimaryProject(config: AppConfig, workspace: string): string {
  const next = { ...config, simpleWorkspacePath: workspace, simplePrimaryThreads: {} };
  const selected = canonicalSelection(next);
  return selected ?? nextDefaultProjectPath(workspace, [
    ...Object.values(config.primaryProjects ?? {}), ...Object.values(config.conversationInterfaces ?? {}),
  ]);
}

async function getOrCreateDefaultProject(): Promise<SimpleProject> {
  const controlPath = await getSimpleWorkspacePath();
  const config = await loadConfig();
  if (config.simpleWorkspacePath !== controlPath) throw new Error('Workspace changed');
  const projectPath = nextDefaultProjectPath(controlPath, [
    ...Object.values(config.primaryProjects ?? {}), ...Object.values(config.conversationInterfaces ?? {}),
  ]);
  const metadata = readMetadata(projectPath);
  if (metadata) {
    syncSimpleProjectManagedFiles(projectPath);
    await setSimpleProjectSetting(projectPath, {workspace: controlPath});
    return { path: projectPath, metadata, legacy: false };
  }
  mkdirSync(projectPath, { recursive: false });
  const project = await createSimpleProject(projectPath, {activate: false});
  await setSimpleProjectSetting(project.path, {workspace: controlPath});
  return project;
}

function canonicalSelection(config: AppConfig) {
  const key = primaryKey(config);
  if (!key || !config.simpleWorkspacePath) return undefined;
  const selected = primaryProject(config);
  if (!selected) {
    if (config.primaryProjects?.[key]) throw new Error('Conflicting Primary interface');
    // Standalone, unbound interface windows have no Primary and cannot issue phone credentials.
    if (!config.simplePrimaryThreads?.[config.simpleWorkspacePath] && !config.primaryProjects) return undefined;
    return null;
  }
  if (canonicalDirectory(selected) !== selected || !readMetadata(selected) ||
      selected === config.simpleWorkspacePath || isChild(config.simpleWorkspacePath, selected)) {
    throw new Error('Invalid Primary interface');
  }
  return selected;
}

// A Primary canvas never adopts an unbound global or window project.
export async function resolvePrimaryFrame(key: unknown, create = false): Promise<PrimaryFrame> {
  const config = await loadConfig();
  if (typeof key !== 'string' || primaryKey(config) !== key) throw new Error('Primary changed');
  const path = canonicalSelection(config);
  if (!path && create) {
    await getOrCreateDefaultProject();
    return resolvePrimaryFrame(key);
  }
  const metadata = path && readMetadata(path);
  if (!path || !metadata) throw new Error('Primary project unavailable');
  return { key, path, revision: metadata.id };
}

export async function checkPrimaryFrame(frame: PrimaryFrame) {
  const current = await resolvePrimaryFrame(frame?.key);
  if (frame.path !== current.path || frame.revision !== current.revision) throw new Error('Primary project changed');
}

/** Resolve the project owned by this window, or create a standalone first-run project. */
export async function getActiveSimpleProject(): Promise<SimpleProject> {
  const selected = canonicalSelection(await loadConfig());
  if (selected !== undefined) return selected ? readSimpleProject(selected) : getOrCreateDefaultProject();
  const sessionProjectPath = getWindowSessionSimpleProject(getCurrentWindowSessionKey());
  if (sessionProjectPath && existsSync(sessionProjectPath)) {
    try {
      return readSimpleProject(sessionProjectPath);
    } catch { /* fall through to the global launch default */ }
  }
  const setting = await getSimpleProjectSetting();
  if (setting.activePath && existsSync(setting.activePath)) {
    try {
      const project = readSimpleProject(setting.activePath);
      const controlPath = validateSimpleWorkspacePath(await getSimpleWorkspacePath());
      if (project.path !== controlPath && !isChild(controlPath, project.path)) return project;
    } catch { /* fall through to preserved legacy prototype */ }
  }
  return getOrCreateDefaultProject();
}

/** Where a selected Simple project comes from: a window session's own choice or the global one. */
export type SimpleProjectSelection = { path: string; scope: 'session' | 'global' };

/**
 * The project currently selected for a window session (or globally when the
 * session has none), without creating, syncing, or activating anything.
 * Returns null when nothing is selected or the selection cannot be resolved.
 */
export async function peekSelectedSimpleProject(sessionKey: string | null | undefined): Promise<SimpleProjectSelection | null> {
  try {
    const selected = canonicalSelection(await loadConfig());
    if (selected !== undefined) return selected ? {path: selected, scope: 'global'} : null;
    const sessionProjectPath = sessionKey ? getWindowSessionSimpleProject(sessionKey) : null;
    if (sessionProjectPath && existsSync(sessionProjectPath)) {
      return { path: canonicalDirectory(sessionProjectPath), scope: 'session' };
    }
    const setting = await getSimpleProjectSetting();
    if (!setting.activePath || !existsSync(setting.activePath)) return null;
    return { path: canonicalDirectory(setting.activePath), scope: 'global' };
  } catch {
    return null;
  }
}

export async function listSimpleProjects(): Promise<{ active: SimpleProject; recent: SimpleProject[] }> {
  const active = await getActiveSimpleProject();
  return { active, recent: await listRecentSimpleProjects() };
}

// Building the app menu must not resolve or create the active Primary. Its
// workspace may be unavailable before startup has restored a selection.
export async function listRecentSimpleProjects(): Promise<SimpleProject[]> {
  const setting = await getSimpleProjectSetting();
  const recent: SimpleProject[] = [];
  for (const path of setting.recentPaths) {
    try {
      const projectPath = canonicalDirectory(path);
      const metadata = readMetadata(projectPath);
      if (metadata) recent.push({ path: projectPath, metadata, legacy: false });
    } catch { /* Missing projects disappear from recents without blocking startup. */ }
  }
  return recent;
}
