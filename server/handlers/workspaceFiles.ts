import { realpathSync } from 'node:fs';
import path from 'node:path';
import {
  resolveEntryInWorkspace,
  resolveWritablePathInWorkspace,
  writeFileNoFollow,
  WorkspaceWriteRefusedError,
} from '../utils/workspacePathValidation';
import { getCurrentWorkspace } from '../utils/workspace';
import {
  createBookmark,
  createFile,
  createFolder,
  duplicateFile,
  getFileStats,
  getFileThumbnails,
  isDirectory,
  listDirectory,
  moveFile,
  readTextFile,
  renameFile,
  trashFile,
} from './files';

class WorkspaceFileAccessError extends Error {
  status = 403;
}

function workspaceRoot(): string {
  const workspace = getCurrentWorkspace();
  if (!workspace) throw new WorkspaceFileAccessError('No workspace is configured.');
  return workspace;
}

function candidatePath(inputPath: string, workspace: string): string {
  return path.isAbsolute(inputPath)
    ? path.normalize(inputPath)
    : path.resolve(workspace, inputPath);
}

function isWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

export function resolveReadableWorkspacePath(inputPath: string): string {
  const workspace = workspaceRoot();
  const candidate = candidatePath(inputPath, workspace);
  try {
    const realWorkspace = realpathSync(workspace);
    const realCandidate = realpathSync(candidate);
    if (!isWithin(realWorkspace, realCandidate)) {
      throw new WorkspaceFileAccessError('File access is outside the configured workspace.');
    }
    return realCandidate;
  } catch (error) {
    if (error instanceof WorkspaceFileAccessError) throw error;
    throw new WorkspaceFileAccessError('File is unavailable in the configured workspace.');
  }
}

/**
 * The real path a mutation of `inputPath` lands on (every symlink followed the
 * way the kernel follows it), validated to be inside the workspace. Callers
 * operate on this path, never on the path as typed.
 */
export function resolveWritableWorkspacePath(inputPath: string): string {
  const workspace = workspaceRoot();
  const target = resolveWritablePathInWorkspace(candidatePath(inputPath, workspace), workspace);
  if (!target) {
    throw new WorkspaceFileAccessError('File access is outside the configured workspace.');
  }
  return target;
}

/** The directory entry itself (a symlink is not followed), inside the workspace. */
function resolveWorkspaceEntry(inputPath: string): string {
  const workspace = workspaceRoot();
  const entry = resolveEntryInWorkspace(candidatePath(inputPath, workspace), workspace);
  if (!entry) {
    throw new WorkspaceFileAccessError('File is unavailable in the configured workspace.');
  }
  return entry;
}

function validateLeafName(name: string): void {
  if (!name || path.basename(name) !== name || name === '.' || name === '..') {
    throw new WorkspaceFileAccessError('File name must be a single path segment.');
  }
}

export async function readWorkspaceTextFile(inputPath: string) {
  return readTextFile(resolveReadableWorkspacePath(inputPath));
}

export async function writeWorkspaceTextFile(inputPath: string, content: string) {
  const workspace = workspaceRoot();
  const target = resolveWritableWorkspacePath(inputPath);
  try {
    // Writes the real target (an inside alias writes its inside file) and
    // never follows a symlink swapped into the final component after the check.
    writeFileNoFollow(target, workspace, content);
  } catch (error) {
    if (error instanceof WorkspaceWriteRefusedError) {
      throw new WorkspaceFileAccessError('File access is outside the configured workspace.');
    }
    throw error;
  }
  return { success: true };
}

export async function isWorkspaceDirectory(inputPath: string) {
  return { isDirectory: await isDirectory(resolveReadableWorkspacePath(inputPath)) };
}

export async function getWorkspaceFileStats(inputPath: string) {
  return getFileStats(resolveReadableWorkspacePath(inputPath));
}

export async function listWorkspaceDirectory(inputPath: string) {
  return listDirectory(resolveReadableWorkspacePath(inputPath));
}

export async function getWorkspaceFileThumbnails(paths: string[], size?: number) {
  const pairs = paths.map((inputPath) => ({
    inputPath,
    absolutePath: resolveReadableWorkspacePath(inputPath),
  }));
  const result = await getFileThumbnails(
    pairs.map(({ absolutePath }) => absolutePath),
    size,
    workspaceRoot(),
  );
  return {
    thumbnails: Object.fromEntries(
      pairs.flatMap(({ inputPath, absolutePath }) => {
        const thumbnail = result.thumbnails[absolutePath];
        return thumbnail ? [[inputPath, thumbnail]] : [];
      }),
    ),
  };
}

export async function moveWorkspaceFile(sourcePath: string, destinationPath: string) {
  return moveFile(
    resolveReadableWorkspacePath(sourcePath),
    resolveWritableWorkspacePath(destinationPath),
  );
}

export async function renameWorkspaceFile(inputPath: string, newName: string) {
  validateLeafName(newName);
  const sourcePath = resolveReadableWorkspacePath(inputPath);
  const destination = resolveWritableWorkspacePath(path.join(path.dirname(sourcePath), newName));
  if (destination === path.join(path.dirname(sourcePath), newName)) {
    return renameFile(sourcePath, newName);
  }
  // The new name is a symlink: rename onto the validated real target.
  const moved = await moveFile(sourcePath, destination);
  return moved.success ? { ...moved, newPath: destination } : moved;
}

export async function trashWorkspaceFile(inputPath: string) {
  // Trashing a symlink removes the link, never its target.
  return trashFile(resolveWorkspaceEntry(inputPath));
}

export async function duplicateWorkspaceFile(inputPath: string) {
  return duplicateFile(resolveReadableWorkspacePath(inputPath));
}

export async function createWorkspaceFile(type: Parameters<typeof createFile>[0], inputPath: string) {
  return createFile(type, resolveReadableWorkspacePath(inputPath));
}

export async function createWorkspaceFolder(parentPath: string, name?: string) {
  if (name !== undefined) validateLeafName(name);
  return createFolder(resolveReadableWorkspacePath(parentPath), name);
}

export async function createWorkspaceBookmark(
  url: string,
  title: string,
  faviconUrl: string | undefined,
  destinationFolder: string,
) {
  return createBookmark(
    url,
    title,
    faviconUrl,
    resolveReadableWorkspacePath(destinationFolder),
  );
}
