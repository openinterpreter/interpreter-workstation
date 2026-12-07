import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canWritePathInWorkspace,
  resolveEntryInWorkspace,
  resolveWritablePathInWorkspace,
  writeFileNoFollow,
  WorkspaceWriteRefusedError,
} from './workspacePathValidation';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('canWritePathInWorkspace', () => {
  it('allows existing file writes when workspace and target use different canonical aliases', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-path-check-'));
    tempDirs.push(root);

    const realWorkspace = join(root, 'real-workspace');
    const workspaceAlias = join(root, 'workspace-alias');
    mkdirSync(realWorkspace, { recursive: true });
    symlinkSync(realWorkspace, workspaceAlias);

    const existingFile = join(realWorkspace, 'note.md');
    writeFileSync(existingFile, 'hello');

    expect(canWritePathInWorkspace(existingFile, workspaceAlias)).toBe(true);
  });

  it('allows new file writes under workspace across canonical aliases', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-path-check-'));
    tempDirs.push(root);

    const realWorkspace = join(root, 'real-workspace');
    const workspaceAlias = join(root, 'workspace-alias');
    mkdirSync(realWorkspace, { recursive: true });
    symlinkSync(realWorkspace, workspaceAlias);

    const newFilePath = join(realWorkspace, 'nested', 'deep', 'new.md');
    expect(canWritePathInWorkspace(newFilePath, workspaceAlias)).toBe(true);
  });

  it('allows new file writes via workspace-relative path construction', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-path-check-'));
    tempDirs.push(root);

    const realWorkspace = join(root, 'real-workspace');
    const workspaceAlias = join(root, 'workspace-alias');
    mkdirSync(realWorkspace, { recursive: true });
    symlinkSync(realWorkspace, workspaceAlias);

    const newFilePath = join(workspaceAlias, 'nested', 'deep', 'new.md');
    expect(canWritePathInWorkspace(newFilePath, workspaceAlias)).toBe(true);
  });

  it('denies writes through a symlink inside workspace pointing outside', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-path-check-'));
    tempDirs.push(root);

    const workspace = join(root, 'workspace');
    const outside = join(root, 'outside');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'sensitive');

    symlinkSync(join(outside, 'secret.txt'), join(workspace, 'evil-link'));

    expect(canWritePathInWorkspace(join(workspace, 'evil-link'), workspace)).toBe(false);
  });

  it('denies writes outside the workspace', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-path-check-'));
    tempDirs.push(root);

    const workspace = join(root, 'workspace');
    const outside = join(root, 'outside');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const outsideFile = join(outside, 'note.md');
    writeFileSync(outsideFile, 'x');

    expect(canWritePathInWorkspace(outsideFile, workspace)).toBe(false);
  });

  describe('symlinks as the final component', () => {
    function layout() {
      const root = mkdtempSync(join(tmpdir(), 'ws-path-link-'));
      tempDirs.push(root);
      const workspace = join(root, 'workspace');
      const outside = join(root, 'outside');
      mkdirSync(join(workspace, 'sub'), { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(workspace, 'inside.md'), 'inside');
      writeFileSync(join(outside, 'secret.txt'), 'sensitive');
      return { workspace, outside };
    }

    it('refuses a dangling symlink that points outside the workspace', async () => {
      const { workspace, outside } = layout();
      symlinkSync(join(outside, 'not-yet.txt'), join(workspace, 'dangling'));
      expect(canWritePathInWorkspace(join(workspace, 'dangling'), workspace)).toBe(false);
    });

    it('refuses a relative dangling symlink that climbs out of the workspace', async () => {
      const { workspace } = layout();
      symlinkSync('../../outside/new.txt', join(workspace, 'sub', 'rel-dangling'));
      expect(canWritePathInWorkspace(join(workspace, 'sub', 'rel-dangling'), workspace)).toBe(false);
    });

    it('refuses a chain whose last link dangles outside', async () => {
      const { workspace, outside } = layout();
      symlinkSync(join(outside, 'gone', 'x.txt'), join(workspace, 'second'));
      symlinkSync(join(workspace, 'second'), join(workspace, 'first'));
      expect(canWritePathInWorkspace(join(workspace, 'first'), workspace)).toBe(false);
    });

    it('refuses symlink loops', async () => {
      const { workspace } = layout();
      symlinkSync(join(workspace, 'loop-b'), join(workspace, 'loop-a'));
      symlinkSync(join(workspace, 'loop-a'), join(workspace, 'loop-b'));
      expect(canWritePathInWorkspace(join(workspace, 'loop-a'), workspace)).toBe(false);
    });

    it('refuses a new file below a dangling directory symlink that points outside', async () => {
      const { workspace, outside } = layout();
      symlinkSync(join(outside, 'future-dir'), join(workspace, 'dir-link'));
      expect(canWritePathInWorkspace(join(workspace, 'dir-link', 'new.txt'), workspace)).toBe(false);
    });

    it('allows a symlink to a file inside the workspace, dangling or not', async () => {
      const { workspace } = layout();
      symlinkSync(join(workspace, 'inside.md'), join(workspace, 'inside-link'));
      symlinkSync(join(workspace, 'sub', 'later.md'), join(workspace, 'inside-dangling'));
      expect(canWritePathInWorkspace(join(workspace, 'inside-link'), workspace)).toBe(true);
      expect(canWritePathInWorkspace(join(workspace, 'inside-dangling'), workspace)).toBe(true);
    });
  });
});

describe('writeFileNoFollow', () => {
  function layout() {
    const root = mkdtempSync(join(tmpdir(), 'ws-nofollow-'));
    tempDirs.push(root);
    const workspace = join(root, 'workspace');
    const outside = join(root, 'outside');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'sensitive');
    return { workspace, outside };
  }

  it('refuses a symlink swapped into the final component after the check', async () => {
    const { workspace, outside } = layout();
    const target = resolveWritablePathInWorkspace(join(workspace, 'race.txt'), workspace);
    expect(target).toBe(join(realpathSync(workspace), 'race.txt'));
    // The link appears between the check and the open.
    symlinkSync(join(outside, 'secret.txt'), target!);
    await expect(writeFileNoFollow(target!, 'overwritten', { workspace })).rejects.toThrow(WorkspaceWriteRefusedError);
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('sensitive');
  });

  it('refuses a dangling symlink swapped in after the check and creates nothing outside', async () => {
    const { workspace, outside } = layout();
    const target = resolveWritablePathInWorkspace(join(workspace, 'race-new.txt'), workspace)!;
    symlinkSync(join(outside, 'created.txt'), target);
    await expect(writeFileNoFollow(target, 'x', { workspace })).rejects.toThrow(WorkspaceWriteRefusedError);
    expect(existsSync(join(outside, 'created.txt'))).toBe(false);
  });

  it('writes new files (creating parents inside the workspace) and replaces existing ones', async () => {
    const { workspace } = layout();
    const nested = resolveWritablePathInWorkspace(join(workspace, 'a', 'b', 'new.txt'), workspace)!;
    await writeFileNoFollow(nested, 'one', { workspace });
    await writeFileNoFollow(nested, 'two', { workspace });
    expect(readFileSync(join(workspace, 'a', 'b', 'new.txt'), 'utf8')).toBe('two');
  });
});

describe('relative symlink targets resolve against the link\'s real directory', () => {
  function layout() {
    const root = mkdtempSync(join(tmpdir(), 'ws-real-dir-'));
    tempDirs.push(root);
    const workspace = join(root, 'ws');
    mkdirSync(join(workspace, 'p', 'q'), { recursive: true });
    mkdirSync(join(workspace, 'a', 'b'), { recursive: true });
    mkdirSync(join(root, 'out'));
    // ws/p/q/r -> ws ; ws/L2 -> ../out (outside)
    symlinkSync(workspace, join(workspace, 'p', 'q', 'r'));
    symlinkSync('../out', join(workspace, 'L2'));
    // ws/docs -> ws/a/b ; ws/a/b/note.md -> ../shared.md (= ws/a/shared.md)
    symlinkSync(join(workspace, 'a', 'b'), join(workspace, 'docs'));
    symlinkSync('../shared.md', join(workspace, 'a', 'b', 'note.md'));
    return { root, workspace };
  }

  it('refuses p/q/r/L2/moved.md, which the kernel resolves to <root>/out', async () => {
    const { workspace } = layout();
    expect(resolveWritablePathInWorkspace(join(workspace, 'p', 'q', 'r', 'L2', 'moved.md'), workspace)).toBeNull();
  });

  it('resolves docs/note.md to ws/a/shared.md, not ws/shared.md', async () => {
    const { workspace } = layout();
    expect(resolveWritablePathInWorkspace(join(workspace, 'docs', 'note.md'), workspace))
      .toBe(join(realpathSync(workspace), 'a', 'shared.md'));
    await writeFileNoFollow(resolveWritablePathInWorkspace(join(workspace, 'docs', 'note.md'), workspace)!, 'shared', { workspace });
    expect(readFileSync(join(workspace, 'a', 'shared.md'), 'utf8')).toBe('shared');
    expect(existsSync(join(workspace, 'shared.md'))).toBe(false);
  });

  it('addresses a link entry itself through its real parent', async () => {
    const { workspace } = layout();
    expect(resolveEntryInWorkspace(join(workspace, 'docs', 'note.md'), workspace))
      .toBe(join(realpathSync(workspace), 'a', 'b', 'note.md'));
    expect(resolveEntryInWorkspace(join(workspace, 'p', 'q', 'r', 'L2', 'x'), workspace)).toBeNull();
  });
});

describe('writeFileNoFollow ordering', () => {
  it('creates no directory outside the workspace when the target is refused', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-mkdir-order-'));
    tempDirs.push(root);
    const workspace = join(root, 'ws');
    mkdirSync(workspace);
    await expect(writeFileNoFollow(join(root, 'outside', 'deep', 'f.txt'), 'x', { workspace })).rejects.toThrow(WorkspaceWriteRefusedError);
    expect(existsSync(join(root, 'outside'))).toBe(false);
  });

  it('refuses when a missing parent level turns out to be a symlink', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-mkdir-link-'));
    tempDirs.push(root);
    const workspace = join(root, 'ws');
    mkdirSync(workspace);
    mkdirSync(join(root, 'out'));
    const target = resolveWritablePathInWorkspace(join(workspace, 'new', 'f.txt'), workspace)!;
    symlinkSync(join(root, 'out'), join(workspace, 'new'));
    await expect(writeFileNoFollow(target, 'x', { workspace })).rejects.toThrow(WorkspaceWriteRefusedError);
    expect(existsSync(join(root, 'out', 'f.txt'))).toBe(false);
  });
});

describe('writeFileNoFollow parent swap between check and open', () => {
  function layout() {
    const root = mkdtempSync(join(tmpdir(), 'ws-swap-'));
    tempDirs.push(root);
    const workspace = join(root, 'ws');
    const out = join(root, 'out');
    mkdirSync(join(workspace, 'pd'), { recursive: true });
    mkdirSync(out);
    const swap = () => {
      renameSync(join(workspace, 'pd'), join(workspace, 'pd-old'));
      symlinkSync(out, join(workspace, 'pd'));
    };
    return { workspace, out, swap };
  }

  it('an absent target landing on an existing outside file is refused and the file is intact', async () => {
    const { workspace, out, swap } = layout();
    writeFileSync(join(out, 'victim.txt'), 'victim');
    const target = resolveWritablePathInWorkspace(join(workspace, 'pd', 'victim.txt'), workspace)!;
    await expect(writeFileNoFollow(target, 'x', { workspace, hooks: { beforeOpen: swap } })).rejects.toThrow(WorkspaceWriteRefusedError);
    expect(readFileSync(join(out, 'victim.txt'), 'utf8')).toBe('victim');
  });

  it('a file created exclusively through a swapped parent is removed and nothing is written', async () => {
    const { workspace, out, swap } = layout();
    const target = resolveWritablePathInWorkspace(join(workspace, 'pd', 'new.txt'), workspace)!;
    await expect(writeFileNoFollow(target, 'x', { workspace, hooks: { beforeOpen: swap } })).rejects.toThrow(WorkspaceWriteRefusedError);
    expect(existsSync(join(out, 'new.txt'))).toBe(false);
  });

  it('a pre-existing file is never deleted or changed on a parent mismatch', async () => {
    const { workspace, out, swap } = layout();
    writeFileSync(join(workspace, 'pd', 'keep.txt'), 'inside-keep');
    writeFileSync(join(out, 'keep.txt'), 'outside-keep');
    const target = resolveWritablePathInWorkspace(join(workspace, 'pd', 'keep.txt'), workspace)!;
    await expect(writeFileNoFollow(target, 'x', { workspace, hooks: { beforeOpen: swap } })).rejects.toThrow(WorkspaceWriteRefusedError);
    expect(readFileSync(join(out, 'keep.txt'), 'utf8')).toBe('outside-keep');
    expect(readFileSync(join(workspace, 'pd-old', 'keep.txt'), 'utf8')).toBe('inside-keep');
  });
});
