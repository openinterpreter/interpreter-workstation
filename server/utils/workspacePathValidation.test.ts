import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canWritePathInWorkspace,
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
  it('allows existing file writes when workspace and target use different canonical aliases', () => {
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

  it('allows new file writes under workspace across canonical aliases', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-path-check-'));
    tempDirs.push(root);

    const realWorkspace = join(root, 'real-workspace');
    const workspaceAlias = join(root, 'workspace-alias');
    mkdirSync(realWorkspace, { recursive: true });
    symlinkSync(realWorkspace, workspaceAlias);

    const newFilePath = join(realWorkspace, 'nested', 'deep', 'new.md');
    expect(canWritePathInWorkspace(newFilePath, workspaceAlias)).toBe(true);
  });

  it('allows new file writes via workspace-relative path construction', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-path-check-'));
    tempDirs.push(root);

    const realWorkspace = join(root, 'real-workspace');
    const workspaceAlias = join(root, 'workspace-alias');
    mkdirSync(realWorkspace, { recursive: true });
    symlinkSync(realWorkspace, workspaceAlias);

    const newFilePath = join(workspaceAlias, 'nested', 'deep', 'new.md');
    expect(canWritePathInWorkspace(newFilePath, workspaceAlias)).toBe(true);
  });

  it('denies writes through a symlink inside workspace pointing outside', () => {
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

  it('denies writes outside the workspace', () => {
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

    it('refuses a dangling symlink that points outside the workspace', () => {
      const { workspace, outside } = layout();
      symlinkSync(join(outside, 'not-yet.txt'), join(workspace, 'dangling'));
      expect(canWritePathInWorkspace(join(workspace, 'dangling'), workspace)).toBe(false);
    });

    it('refuses a relative dangling symlink that climbs out of the workspace', () => {
      const { workspace } = layout();
      symlinkSync('../../outside/new.txt', join(workspace, 'sub', 'rel-dangling'));
      expect(canWritePathInWorkspace(join(workspace, 'sub', 'rel-dangling'), workspace)).toBe(false);
    });

    it('refuses a chain whose last link dangles outside', () => {
      const { workspace, outside } = layout();
      symlinkSync(join(outside, 'gone', 'x.txt'), join(workspace, 'second'));
      symlinkSync(join(workspace, 'second'), join(workspace, 'first'));
      expect(canWritePathInWorkspace(join(workspace, 'first'), workspace)).toBe(false);
    });

    it('refuses symlink loops', () => {
      const { workspace } = layout();
      symlinkSync(join(workspace, 'loop-b'), join(workspace, 'loop-a'));
      symlinkSync(join(workspace, 'loop-a'), join(workspace, 'loop-b'));
      expect(canWritePathInWorkspace(join(workspace, 'loop-a'), workspace)).toBe(false);
    });

    it('refuses a new file below a dangling directory symlink that points outside', () => {
      const { workspace, outside } = layout();
      symlinkSync(join(outside, 'future-dir'), join(workspace, 'dir-link'));
      expect(canWritePathInWorkspace(join(workspace, 'dir-link', 'new.txt'), workspace)).toBe(false);
    });

    it('allows a symlink to a file inside the workspace, dangling or not', () => {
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

  it('refuses a symlink swapped into the final component after the check', () => {
    const { workspace, outside } = layout();
    const target = resolveWritablePathInWorkspace(join(workspace, 'race.txt'), workspace);
    expect(target).toBe(join(realpathSync(workspace), 'race.txt'));
    // The link appears between the check and the open.
    symlinkSync(join(outside, 'secret.txt'), target!);
    expect(() => writeFileNoFollow(target!, workspace, 'overwritten')).toThrow(WorkspaceWriteRefusedError);
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('sensitive');
  });

  it('refuses a dangling symlink swapped in after the check and creates nothing outside', () => {
    const { workspace, outside } = layout();
    const target = resolveWritablePathInWorkspace(join(workspace, 'race-new.txt'), workspace)!;
    symlinkSync(join(outside, 'created.txt'), target);
    expect(() => writeFileNoFollow(target, workspace, 'x')).toThrow(WorkspaceWriteRefusedError);
    expect(existsSync(join(outside, 'created.txt'))).toBe(false);
  });

  it('writes new files (creating parents inside the workspace) and replaces existing ones', () => {
    const { workspace } = layout();
    const nested = resolveWritablePathInWorkspace(join(workspace, 'a', 'b', 'new.txt'), workspace)!;
    writeFileNoFollow(nested, workspace, 'one');
    writeFileNoFollow(nested, workspace, 'two');
    expect(readFileSync(join(workspace, 'a', 'b', 'new.txt'), 'utf8')).toBe('two');
  });
});
