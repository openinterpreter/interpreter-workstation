import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setCurrentWorkspace } from '../utils/workspace';
import { existsSync } from 'node:fs';
import {
  createWorkspaceBookmark,
  createWorkspaceFile,
  duplicateWorkspaceFile,
  moveWorkspaceFile,
  readWorkspaceTextFile,
  renameWorkspaceFile,
  resolveReadableWorkspacePath,
  writeWorkspaceTextFile,
} from './workspaceFiles';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  setCurrentWorkspace(null);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => (
    rm(directory, { recursive: true, force: true })
  )));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'workstation-files-'));
  temporaryDirectories.push(root);
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  await mkdir(workspace);
  await mkdir(outside);
  await writeFile(join(workspace, 'inside.md'), 'inside', 'utf8');
  await writeFile(join(outside, 'outside.md'), 'outside', 'utf8');
  setCurrentWorkspace(workspace);
  return { root, workspace, outside };
}

describe('browser workspace file handlers', () => {
  test('reads and writes absolute or relative paths inside the configured workspace', async () => {
    const { workspace } = await fixture();

    expect(await readWorkspaceTextFile('inside.md')).toEqual({ content: 'inside' });
    expect(await readWorkspaceTextFile(join(workspace, 'inside.md'))).toEqual({ content: 'inside' });

    await writeWorkspaceTextFile(join(workspace, 'inside.md'), 'changed');
    expect(await readFile(join(workspace, 'inside.md'), 'utf8')).toBe('changed');
  });

  test('rejects traversal, outside absolute paths, and symlink escapes', async () => {
    const { workspace, outside } = await fixture();
    await symlink(outside, join(workspace, 'escape'));

    expect(() => resolveReadableWorkspacePath(join(outside, 'outside.md'))).toThrow('outside');
    expect(() => resolveReadableWorkspacePath('../outside/outside.md')).toThrow('outside');
    expect(() => resolveReadableWorkspacePath('escape/outside.md')).toThrow('outside');
    await expect(writeWorkspaceTextFile('escape/new.md', 'nope')).rejects.toThrow('outside');
  });

  describe('never writes through a symlink to a target outside the workspace', () => {
    test('a dangling symlink pointing outside is refused and nothing is created', async () => {
      const { workspace, outside } = await fixture();
      await symlink(join(outside, 'created.md'), join(workspace, 'dangling.md'));
      await expect(writeWorkspaceTextFile('dangling.md', 'nope')).rejects.toThrow('outside');
      expect(existsSync(join(outside, 'created.md'))).toBe(false);
    });

    test('a symlink to an existing outside file is refused and the file is unchanged', async () => {
      const { workspace, outside } = await fixture();
      await symlink(join(outside, 'outside.md'), join(workspace, 'link.md'));
      await expect(writeWorkspaceTextFile('link.md', 'nope')).rejects.toThrow('outside');
      expect(await readFile(join(outside, 'outside.md'), 'utf8')).toBe('outside');
    });

    test('a symlink to a file inside the workspace writes the inside target', async () => {
      const { workspace } = await fixture();
      await symlink(join(workspace, 'inside.md'), join(workspace, 'alias.md'));
      await writeWorkspaceTextFile('alias.md', 'through-alias');
      expect(await readFile(join(workspace, 'inside.md'), 'utf8')).toBe('through-alias');
    });

    test('new and existing regular files are written', async () => {
      const { workspace } = await fixture();
      await writeWorkspaceTextFile('fresh.md', 'new');
      await writeWorkspaceTextFile('inside.md', 'existing');
      expect(await readFile(join(workspace, 'fresh.md'), 'utf8')).toBe('new');
      expect(await readFile(join(workspace, 'inside.md'), 'utf8')).toBe('existing');
    });

    test('move and rename refuse a dangling outside symlink as destination', async () => {
      const { workspace, outside } = await fixture();
      await symlink(join(outside, 'moved.md'), join(workspace, 'dest-link.md'));
      await expect(moveWorkspaceFile('inside.md', 'dest-link.md')).rejects.toThrow('outside');
      await expect(renameWorkspaceFile('inside.md', 'dest-link.md')).rejects.toThrow('outside');
      expect(await readFile(join(workspace, 'inside.md'), 'utf8')).toBe('inside');
    });

    test('new files, bookmarks and duplicates never follow a planted dangling symlink', async () => {
      const { workspace, outside } = await fixture();
      await symlink(join(outside, 'note.md'), join(workspace, 'Note.md'));
      await symlink(join(outside, 'bookmark.url'), join(workspace, 'Example.url'));
      await symlink(join(outside, 'copy.md'), join(workspace, 'inside copy.md'));

      const created = await createWorkspaceFile('note', '.');
      expect(created.success).toBe(true);
      expect(created.path).not.toBe(join(workspace, 'Note.md'));
      await createWorkspaceBookmark('https://example.com', 'Example', undefined, '.');
      const duplicated = await duplicateWorkspaceFile('inside.md');
      expect(duplicated.newPath).not.toBe(join(workspace, 'inside copy.md'));

      for (const name of ['note.md', 'bookmark.url', 'copy.md']) {
        expect(existsSync(join(outside, name))).toBe(false);
      }
    });
  });
});
