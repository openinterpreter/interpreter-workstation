import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync, statSync, lstatSync, realpathSync } from 'fs';
import { join, dirname, resolve as pathResolve, isAbsolute, relative, sep } from 'path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'os';
import * as configStore from './configStore';

const CONFIG_DIR = join(homedir(), '.interpreter');
const DEFAULT_WORKSPACE_BASE = 'Interpreter';

function resolveDocumentsDirectory(): string {
  const documentsPath = join(homedir(), 'Documents');
  if (!existsSync(documentsPath)) {
    mkdirSync(documentsPath, { recursive: true });
  }
  return documentsPath;
}

function safeRealpathOrResolve(inputPath: string): string {
  const resolved = pathResolve(inputPath);
  if (!existsSync(resolved)) {
    return resolved;
  }
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isSameOrChildPath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Returns true if `candidatePath` points to (or inside) the Workstation
 * source repository or packaged app bundle resources. Used so user workspaces
 * and scaffolded interfaces never default into application source code.
 */
export function isAppSourceOrBundlePath(candidatePath: string): boolean {
  if (!candidatePath || typeof candidatePath !== 'string') {
    return false;
  }

  const candidate = safeRealpathOrResolve(candidatePath);
  const roots = new Set<string>();

  if (existsSync(join(process.cwd(), 'server', 'simpleWorkspace.ts'))) {
    roots.add(safeRealpathOrResolve(process.cwd()));
  }

  let cursor = safeRealpathOrResolve(
    dirname(typeof __filename === 'string' && __filename ? __filename : fileURLToPath(import.meta.url)),
  );
  for (let depth = 0; depth < 5; depth += 1) {
    if (
      existsSync(join(cursor, 'server', 'simpleWorkspace.ts'))
      || (existsSync(join(cursor, 'electron', 'main.ts')) && existsSync(join(cursor, 'package.json')))
    ) {
      roots.add(cursor);
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  if (process.resourcesPath && existsSync(process.resourcesPath)) {
    roots.add(safeRealpathOrResolve(process.resourcesPath));
  }

  for (const root of roots) {
    if (isSameOrChildPath(root, candidate)) {
      return true;
    }
  }
  return false;
}

/**
 * Find the next available workspace name.
 * If "My Workspace" exists, tries "My Workspace (1)", "My Workspace (2)", etc.
 */
function getNextAvailableWorkspaceName(basePath: string, baseName: string): string {
  // Try the base name first
  if (!existsSync(join(basePath, baseName))) {
    return baseName;
  }

  // Find the next available number
  let counter = 1;
  while (true) {
    const numberedName = `${baseName} (${counter})`;
    if (!existsSync(join(basePath, numberedName))) {
      return numberedName;
    }
    counter++;
    // Safety limit to prevent infinite loop
    if (counter > 1000) {
      throw new Error('Too many workspace folders exist');
    }
  }
}

/**
 * Get the path to sample workspace files (works in both dev and packaged app)
 */
function getSampleWorkspacePath(): string {
  const moduleDirectory = dirname(
    typeof __filename === 'string' && __filename ? __filename : fileURLToPath(import.meta.url),
  );
  // In packaged app, use process.resourcesPath
  if (process.resourcesPath) {
    const prodPath = join(process.resourcesPath, 'resources', 'sample-workspace');
    if (existsSync(prodPath)) {
      console.log('[WorkspacePersistence] Using production sample path:', prodPath);
      return prodPath;
    }
  }

  // In dev mode, __dirname is dist-electron/electron (compiled output)
  // Need to go up two levels to reach project root where resources/ lives
  const projectRoot = join(dirname(moduleDirectory), '..');
  const devPath = join(projectRoot, 'resources', 'sample-workspace');
  console.log('[WorkspacePersistence] Checking dev sample path:', devPath);
  if (existsSync(devPath)) {
    return devPath;
  }

  // Fallback: try relative to source location (for sidecar/standalone mode)
  const sourcePath = join(dirname(moduleDirectory), 'resources', 'sample-workspace');
  console.log('[WorkspacePersistence] Checking source sample path:', sourcePath);
  if (existsSync(sourcePath)) {
    return sourcePath;
  }

  console.log('[WorkspacePersistence] No sample workspace found at any path');
  return devPath; // Return dev path even if it doesn't exist (will handle gracefully)
}

/**
 * Recursively copy a directory
 */
function copyDirSync(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  const entries = readdirSync(src);

  for (const entry of entries) {
    const srcPath = join(src, entry);
    const destPath = join(dest, entry);
    const stat = statSync(srcPath);

    if (stat.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      copyFileSync(srcPath, destPath);
    }
  }
}

function getSampleWorkspaceModifierKey(): string {
  return process.platform === 'darwin' ? 'Cmd' : 'Ctrl';
}

function applySampleWorkspaceTemplate(workspacePath: string): void {
  const welcomeDocPath = join(workspacePath, 'Welcome.md');
  const welcomeDocTemplate = readFileSync(welcomeDocPath, 'utf-8');
  const welcomeDoc = welcomeDocTemplate.split('{{MOD_KEY}}').join(getSampleWorkspaceModifierKey());
  writeFileSync(welcomeDocPath, welcomeDoc, 'utf-8');
}

/**
 * Create the default workspace with sample files for first-time users.
 * Uses "My Workspace" as the name, or "My Workspace (1)", etc. if it already exists.
 */
async function createDefaultWorkspace(): Promise<string | null> {
  try {
    const documentsPath = resolveDocumentsDirectory();
    // Get the next available workspace name
    const workspaceName = getNextAvailableWorkspaceName(documentsPath, DEFAULT_WORKSPACE_BASE);
    const workspacePath = join(documentsPath, workspaceName);

    const samplePath = getSampleWorkspacePath();

    if (existsSync(samplePath)) {
      // Copy sample files
      console.log('[WorkspacePersistence] Creating default workspace with samples:', workspacePath);
      copyDirSync(samplePath, workspacePath);
      applySampleWorkspaceTemplate(workspacePath);
    } else {
      // Just create empty folder
      console.log('[WorkspacePersistence] Creating empty default workspace:', workspacePath);
      mkdirSync(workspacePath, { recursive: true });
    }

    return workspacePath;
  } catch (error) {
    console.error('[WorkspacePersistence] Error creating default workspace:', error);
    return null;
  }
}

/**
 * Get the default workspace path.
 * In test mode or browser dev mode (BROWSER_DEV=true), returns test workspace.
 * Otherwise returns Desktop if it exists, then home directory.
 */
function getDefaultWorkspace(): string {
  // In test mode or browser dev mode, use the test workspace
  if (process.env.NODE_ENV === 'test' || process.env.BROWSER_DEV === 'true') {
    const testWorkspacePath = join(process.cwd(), 'tests', 'test-workspace');
    if (existsSync(testWorkspacePath)) {
      console.log('[WorkspacePersistence] Using test workspace:', testWorkspacePath);
      return testWorkspacePath;
    }
  }

  const desktopPath = join(homedir(), 'Desktop');

  if (existsSync(desktopPath)) {
    return desktopPath;
  }

  // Fall back to home directory instead of cwd (which could be inside app bundle when packaged)
  return homedir();
}

/**
 * Load the last saved workspace path.
 * For first-time users, creates ~/Documents/My Workspace with sample files.
 * Returns the saved workspace if it exists and is valid.
 * In browser dev mode (BROWSER_DEV=true), always uses the test workspace.
 * Returns null if no workspace is set (e.g., user closed folder).
 */
export async function loadLastWorkspace(): Promise<string | null> {
  // In test mode, use test workspace
  if (process.env.NODE_ENV === 'test') {
    const testWorkspacePath = join(process.cwd(), 'tests', 'test-workspace');
    if (existsSync(testWorkspacePath)) {
      console.log('[WorkspacePersistence] Using test workspace:', testWorkspacePath);
      return testWorkspacePath;
    }
  }

  // In browser dev mode, always use test workspace (ignore saved workspace)
  if (process.env.BROWSER_DEV === 'true') {
    const defaultWorkspace = getDefaultWorkspace();
    console.log('[WorkspacePersistence] Browser dev mode - using:', defaultWorkspace);
    return defaultWorkspace;
  }

  try {
    // Try to read the saved workspace from config
    const savedPath = await configStore.getLastWorkspace();

    if (savedPath) {
      // Use pathResolve instead of normalizePath to preserve Unicode characters
      const resolvedPath = pathResolve(savedPath);

      // Never treat the application source tree or bundle as a user workspace
      if (isAppSourceOrBundlePath(resolvedPath)) {
        console.warn('[WorkspacePersistence] Ignoring app source/bundle path as workspace:', resolvedPath);
      } else if (existsSync(resolvedPath)) {
        // Verify the path still exists
        console.log('[WorkspacePersistence] Loaded last workspace:', resolvedPath);
        return resolvedPath;
      } else {
        console.log('[WorkspacePersistence] Last workspace no longer exists:', resolvedPath);
      }
    }
    // If savedPath is null/undefined, continue to fallbacks below
  } catch (error) {
    console.error('[WorkspacePersistence] Error loading last workspace:', error);
  }

  // Fallback 2: Try file-tree-cache.json workspacePath
  const cacheFile = join(CONFIG_DIR, 'file-tree-cache.json');
  if (existsSync(cacheFile)) {
    try {
      const cache = JSON.parse(readFileSync(cacheFile, 'utf-8'));
      if (
        cache.workspacePath
        && existsSync(cache.workspacePath)
        && !isAppSourceOrBundlePath(cache.workspacePath)
      ) {
        console.log('[WorkspacePersistence] Using workspace from cache:', cache.workspacePath);
        return cache.workspacePath;
      }
    } catch {
      // Ignore parse errors
    }
  }

  // Fallback 3: Try first recent folder that is not the app source or bundle
  try {
    const recentFolders = await configStore.getRecentFolders();
    const recent = recentFolders.find((entry) => entry?.path && existsSync(entry.path) && !isAppSourceOrBundlePath(entry.path))?.path;
    if (recent) {
      console.log('[WorkspacePersistence] Using most recent folder:', recent);
      await configStore.setLastWorkspace(recent);
      return recent;
    }
  } catch {
    // Ignore errors
  }

  // Fallback 4: Reuse existing ~/Documents/Interpreter before minting numbered copies
  const existingDefaultWorkspace = join(homedir(), 'Documents', DEFAULT_WORKSPACE_BASE);
  try {
    if (
      existsSync(existingDefaultWorkspace)
      && !lstatSync(existingDefaultWorkspace).isSymbolicLink()
      && statSync(existingDefaultWorkspace).isDirectory()
    ) {
      console.log('[WorkspacePersistence] Reusing existing default workspace:', existingDefaultWorkspace);
      await configStore.setLastWorkspace(existingDefaultWorkspace);
      return existingDefaultWorkspace;
    }
  } catch {
    // Ignore and fall through to createDefaultWorkspace
  }

  // First launch - create default workspace
  console.log('[WorkspacePersistence] No workspace history, creating default workspace');
  const defaultWorkspace = await createDefaultWorkspace();
  if (defaultWorkspace) {
    await configStore.setLastWorkspace(defaultWorkspace);
    return defaultWorkspace;
  }

  // Ultimate fallback to Desktop or home
  const fallbackWorkspace = getDefaultWorkspace();
  console.log('[WorkspacePersistence] Using fallback workspace:', fallbackWorkspace);
  return fallbackWorkspace;
}

/**
 * Save the current workspace path for future sessions.
 */
export async function saveLastWorkspace(workspacePath: string): Promise<void> {
  try {
    await configStore.setLastWorkspace(workspacePath);
    console.log('[WorkspacePersistence] Saved workspace:', workspacePath);
  } catch (error) {
    console.error('[WorkspacePersistence] Error saving workspace:', error);
  }
}

/**
 * Close the current workspace (for the current session only).
 * Does NOT clear lastWorkspace from config - on restart, the last opened folder will reopen.
 * This allows the app to run without a folder open temporarily.
 */
export async function closeWorkspace(): Promise<void> {
  // Don't clear lastWorkspace from config - we want to reopen it on restart
  // The in-memory workspace is already cleared by setCurrentWorkspace(null) in menu.ts
  console.log('[WorkspacePersistence] Workspace closed (session only, will reopen on restart)');
}

/**
 * Create a new workspace folder with sample files.
 * Uses "My Workspace" as the base name, with automatic numbering if needed.
 * Returns the path to the created workspace.
 */
export async function createNewWorkspace(): Promise<string | null> {
  return createDefaultWorkspace();
}

/**
 * Rename a workspace folder and return the new path.
 * @param oldPath The current full path of the workspace
 * @param newName The new folder name (not full path)
 * @returns The new full path, or null if rename failed
 */
export async function renameWorkspace(oldPath: string, newName: string): Promise<string | null> {
  try {
    const { rename } = await import('fs/promises');
    const parentDir = dirname(oldPath);
    const newPath = join(parentDir, newName);

    // Check if the new path already exists
    if (existsSync(newPath)) {
      console.error('[WorkspacePersistence] Cannot rename: destination already exists:', newPath);
      return null;
    }

    await rename(oldPath, newPath);
    console.log('[WorkspacePersistence] Renamed workspace:', oldPath, '->', newPath);
    return newPath;
  } catch (error) {
    console.error('[WorkspacePersistence] Error renaming workspace:', error);
    return null;
  }
}
