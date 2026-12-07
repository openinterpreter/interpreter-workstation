import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';

function isWithin(rootPath: string, candidatePath: string): boolean {
  return candidatePath === rootPath || candidatePath.startsWith(rootPath + sep);
}

function components(value: string): string[] {
  return value.split(/[\\/]+/).filter(Boolean);
}

const MAX_SYMLINK_HOPS = 40;

/**
 * The real path a write to `targetPath` would land on, or null when it cannot
 * be determined safely (symlink loop, unreadable link, too many hops, `..`
 * below a missing directory).
 *
 * The path is walked one component at a time from the root, the way the
 * kernel resolves it. The prefix walked so far is always canonical, so a
 * relative symlink target is interpreted against the link's real directory
 * (not against the path as typed). Every symlink is followed explicitly,
 * including a dangling one as the final component or as a missing ancestor:
 * a write through a dangling link creates its target, so the target is what
 * must be inside the workspace. Components below the deepest existing one
 * are appended as plain names.
 */
export function resolveWriteTarget(targetPath: string): string | null {
  const absolute = resolve(targetPath);
  let prefix = parse(absolute).root;
  let pending = components(absolute.slice(prefix.length));
  let hops = 0;
  while (pending.length > 0) {
    const name = pending.shift()!;
    if (name === '.') continue;
    if (name === '..') {
      prefix = dirname(prefix);
      continue;
    }
    const next = join(prefix, name);
    let stats;
    try {
      stats = lstatSync(next);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') return null;
      // Missing from here on: plain names only; `..` below a missing
      // directory cannot be resolved the way a write would see it.
      const missing = [name, ...pending].filter((part) => part !== '.');
      if (missing.includes('..')) return null;
      try {
        return join(realpathSync(prefix), ...missing);
      } catch {
        return null;
      }
    }
    if (stats.isSymbolicLink()) {
      if (++hops > MAX_SYMLINK_HOPS) return null;
      let link: string;
      try {
        link = readlinkSync(next);
      } catch {
        return null;
      }
      if (isAbsolute(link)) prefix = parse(link).root;
      // A relative target stays relative to `prefix`, the link's real directory.
      pending = [...components(isAbsolute(link) ? link.slice(parse(link).root.length) : link), ...pending];
      continue;
    }
    if (pending.length > 0 && !stats.isDirectory()) return null;
    prefix = next;
  }
  try {
    return realpathSync(prefix);
  } catch {
    return null;
  }
}

// NOTE(victor): no Node/POSIX API for partial realpath on non-existent paths.
// resolveWriteTarget walks the path like the kernel does and follows every
// symlink explicitly (dangling links included), so a link planted inside the
// workspace cannot carry a write outside it.
export function canWritePathInWorkspace(targetPath: string, workspacePath: string): boolean {
  return resolveWritablePathInWorkspace(targetPath, workspacePath) !== null;
}

function realWorkspaceOf(workspacePath: string): string | null {
  try {
    return realpathSync(workspacePath);
  } catch {
    return null;
  }
}

/** The real write target when it is inside the workspace, otherwise null. */
export function resolveWritablePathInWorkspace(targetPath: string, workspacePath: string): string | null {
  const realWorkspace = realWorkspaceOf(workspacePath);
  if (!realWorkspace) return null;
  const target = resolveWriteTarget(targetPath);
  return target !== null && isWithin(realWorkspace, target) ? target : null;
}

/**
 * The existing directory entry at `targetPath` itself (a symlink stays the
 * link, it is not followed), addressed through its real parent directory, when
 * that entry is inside the workspace and is not the workspace root.
 * Deleting or trashing this path removes the link, never its target.
 */
export function resolveEntryInWorkspace(targetPath: string, workspacePath: string): string | null {
  const realWorkspace = realWorkspaceOf(workspacePath);
  if (!realWorkspace) return null;
  const absolute = resolve(targetPath);
  const name = basename(absolute);
  if (!name || name === '.' || name === '..') return null;
  const parent = resolveWriteTarget(dirname(absolute));
  if (!parent || !isWithin(realWorkspace, parent)) return null;
  const entry = join(parent, name);
  try {
    lstatSync(entry);
  } catch {
    return null;
  }
  return entry;
}

export class WorkspaceWriteRefusedError extends Error {
  status = 403;
}

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

function refuse(): never {
  throw new WorkspaceWriteRefusedError('File access is outside the configured workspace.');
}

/**
 * Create the missing directories of `realDirectory` (validated to be inside
 * the real workspace) one level at a time. mkdir never follows a final
 * symlink; every level must be a real directory afterwards, so nothing is
 * created through a link that appears on the way.
 */
function ensureDirectoryInside(realWorkspace: string, realDirectory: string): void {
  if (!isWithin(realWorkspace, realDirectory)) refuse();
  let current = realWorkspace;
  for (const name of components(realDirectory.slice(realWorkspace.length))) {
    current = join(current, name);
    try {
      mkdirSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stats = lstatSync(current);
    if (stats.isSymbolicLink() || !stats.isDirectory()) refuse();
  }
}

/**
 * Write `data` to `realTarget` (a path returned by
 * resolveWritablePathInWorkspace).
 *
 * - The containment check runs first; missing parents are then created below
 *   the validated real parent only.
 * - The final component is opened with O_NOFOLLOW (lstat immediately before
 *   the open where the flag is unavailable, i.e. Windows), so a symlink
 *   swapped in after the check is refused instead of followed.
 * - After the open, the parent is resolved again; if it changed, the write is
 *   refused before any byte is written and a file this call created is
 *   removed.
 *
 * Residual risk: a process that can already write inside the workspace could
 * swap a parent directory for a link between the open and the re-check; the
 * re-check refuses the write, but an empty file may briefly exist there.
 */
export function writeFileNoFollow(
  realTarget: string,
  workspacePath: string,
  data: string | Uint8Array,
): void {
  const realWorkspace = realWorkspaceOf(workspacePath);
  const parent = dirname(realTarget);
  if (!realWorkspace || !isWithin(realWorkspace, parent) || realTarget === realWorkspace) refuse();
  ensureDirectoryInside(realWorkspace, parent);

  let existed = true;
  try {
    if (lstatSync(realTarget).isSymbolicLink() && !NO_FOLLOW) refuse();
  } catch (error) {
    if (error instanceof WorkspaceWriteRefusedError) throw error;
    existed = false;
  }

  let fd: number;
  try {
    fd = openSync(realTarget, constants.O_WRONLY | constants.O_CREAT | NO_FOLLOW, 0o666);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') refuse();
    throw error;
  }
  try {
    let parentNow: string | null = null;
    try {
      parentNow = realpathSync(parent);
    } catch {
      parentNow = null;
    }
    if (parentNow !== parent) {
      if (!existed) {
        try {
          const opened = fstatSync(fd);
          const atPath = lstatSync(realTarget);
          if (opened.ino === atPath.ino && opened.dev === atPath.dev) unlinkSync(realTarget);
        } catch {
          // Nothing provably ours to remove.
        }
      }
      refuse();
    }
    const buffer = typeof data === 'string' ? Buffer.from(data, 'utf-8') : data;
    // Truncate through the descriptor: the file opened is the file written.
    ftruncateSync(fd, 0);
    let offset = 0;
    while (offset < buffer.byteLength) {
      offset += writeSync(fd, buffer, offset, buffer.byteLength - offset);
    }
  } finally {
    closeSync(fd);
  }
}
