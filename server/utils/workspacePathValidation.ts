import { closeSync, constants, lstatSync, mkdirSync, openSync, readlinkSync, realpathSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

function isWithin(rootPath: string, candidatePath: string): boolean {
  return candidatePath === rootPath || candidatePath.startsWith(rootPath + sep);
}

const MAX_SYMLINK_HOPS = 40;

/**
 * The real path a write to `targetPath` would land on, or null when it cannot
 * be determined safely (symlink loop, unreadable link, too many hops).
 *
 * Every symlink on the way is followed explicitly, including a dangling one as
 * the final component or as a missing ancestor: a write through a dangling
 * link creates its target, so the target is what must be inside the
 * workspace. Missing components below the deepest existing one are appended
 * as plain names.
 */
export function resolveWriteTarget(targetPath: string): string | null {
  let current = resolve(targetPath);
  const missing: string[] = [];
  let hops = 0;
  for (;;) {
    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      const parent = dirname(current);
      if (parent === current) return null;
      missing.unshift(basename(current));
      current = parent;
      continue;
    }
    if (stats.isSymbolicLink()) {
      if (++hops > MAX_SYMLINK_HOPS) return null;
      let link: string;
      try {
        link = readlinkSync(current);
      } catch {
        return null;
      }
      current = resolve(dirname(current), link);
      continue;
    }
    try {
      return missing.length > 0 ? join(realpathSync(current), ...missing) : realpathSync(current);
    } catch {
      return null;
    }
  }
}

// NOTE(victor): no Node/POSIX API for partial realpath on non-existent paths.
// resolveWriteTarget walks to the deepest existing component and follows every
// symlink explicitly (dangling links included), so a link planted inside the
// workspace cannot carry a write outside it.
export function canWritePathInWorkspace(targetPath: string, workspacePath: string): boolean {
  return resolveWritablePathInWorkspace(targetPath, workspacePath) !== null;
}

/** The real write target when it is inside the workspace, otherwise null. */
export function resolveWritablePathInWorkspace(targetPath: string, workspacePath: string): string | null {
  let realWorkspace: string;
  try {
    realWorkspace = realpathSync(workspacePath);
  } catch {
    return null;
  }
  const target = resolveWriteTarget(targetPath);
  return target !== null && isWithin(realWorkspace, target) ? target : null;
}

export class WorkspaceWriteRefusedError extends Error {
  status = 403;
}

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/**
 * Write `data` to `realTarget` (a path returned by
 * resolveWritablePathInWorkspace) without following a symlink in its final
 * component. A link swapped in after the check makes the open fail (ELOOP)
 * instead of redirecting the write. Where O_NOFOLLOW is unavailable (Windows)
 * the final component is checked with lstat immediately before the open.
 * Missing parent directories are created below the validated real parent only.
 */
export function writeFileNoFollow(
  realTarget: string,
  workspacePath: string,
  data: string | Uint8Array,
  options: { flag?: 'truncate' | 'exclusive' } = {},
): void {
  const parent = dirname(realTarget);
  mkdirSync(parent, { recursive: true });
  // The created parent must still be the validated one (no link raced in).
  const realWorkspace = realpathSync(workspacePath);
  if (realpathSync(parent) !== parent || !isWithin(realWorkspace, parent)) {
    throw new WorkspaceWriteRefusedError('File access is outside the configured workspace.');
  }
  if (!NO_FOLLOW) {
    try {
      if (lstatSync(realTarget).isSymbolicLink()) {
        throw new WorkspaceWriteRefusedError('File access is outside the configured workspace.');
      }
    } catch (error) {
      if (error instanceof WorkspaceWriteRefusedError) throw error;
    }
  }
  const create = options.flag === 'exclusive' ? constants.O_EXCL : constants.O_TRUNC;
  let fd: number;
  try {
    fd = openSync(realTarget, constants.O_WRONLY | constants.O_CREAT | create | NO_FOLLOW, 0o666);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new WorkspaceWriteRefusedError('File access is outside the configured workspace.');
    }
    throw error;
  }
  try {
    const buffer = typeof data === 'string' ? Buffer.from(data, 'utf-8') : data;
    let offset = 0;
    while (offset < buffer.byteLength) {
      offset += writeSync(fd, buffer, offset, buffer.byteLength - offset);
    }
  } finally {
    closeSync(fd);
  }
}
