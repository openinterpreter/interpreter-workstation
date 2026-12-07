import { describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  listPublicWorkspace,
  publicWorkspaceMimeType,
  resolvePublicWorkspaceEntry,
  validatePublicWorkspacePath,
} from './publicWorkspace';

async function withWorkspace(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'public-workspace-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('public workspace boundary', () => {
  test('normalizes only relative public paths', () => {
    expect(validatePublicWorkspacePath('papers/00001/')).toBe('papers/00001');
    expect(validatePublicWorkspacePath('')).toBe('');
    expect(() => validatePublicWorkspacePath('../private')).toThrow('Invalid workspace path.');
    expect(() => validatePublicWorkspacePath('/workspace/private')).toThrow('Invalid workspace path.');
  });

  test('returns lazy, relative directory listings with capabilities', async () => {
    await withWorkspace(async (root) => {
      await mkdir(path.join(root, 'papers'));
      await writeFile(path.join(root, 'manifest.json'), '{}');

      const listing = await listPublicWorkspace(root, '', 'Translations');

      expect(listing.name).toBe('Translations');
      expect(listing.capabilities).toEqual(['browse', 'read']);
      expect(listing.entries.map(({ name, path: entryPath, type }) => ({ name, path: entryPath, type }))).toEqual([
        { name: 'papers', path: 'papers', type: 'directory' },
        { name: 'manifest.json', path: 'manifest.json', type: 'file' },
      ]);
    });
  });

  test('does not list symlinks and rejects a direct symlink escape', async () => {
    await withWorkspace(async (root) => {
      const outside = await mkdtemp(path.join(tmpdir(), 'public-workspace-outside-'));
      try {
        await writeFile(path.join(outside, 'secret.txt'), 'secret');
        await symlink(outside, path.join(root, 'outside'));

        const listing = await listPublicWorkspace(root, '');
        expect(listing.entries).toEqual([]);
        await expect(resolvePublicWorkspaceEntry(root, 'outside/secret.txt')).rejects.toThrow(
          'Workspace symlinks cannot leave the public root.',
        );
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });

  test('uses an allowlisted preview MIME type', () => {
    expect(publicWorkspaceMimeType('translated.PDF')).toBe('application/pdf');
    expect(publicWorkspaceMimeType('notes.md')).toBe('text/markdown; charset=utf-8');
    expect(publicWorkspaceMimeType('page.html')).toBe('application/octet-stream');
  });
});

describe('listing cap applies to visible entries', () => {
  async function populate(dir: string, visible: number, hidden: number): Promise<void> {
    await Promise.all([
      ...Array.from({ length: visible }, (_, i) => writeFile(path.join(dir, `file-${i}.txt`), '')),
      ...Array.from({ length: hidden }, (_, i) => writeFile(path.join(dir, `.hidden-${i}`), '')),
    ]);
  }

  test('400 visible + 738 dot entries: all 400 listed, not truncated', async () => {
    await withWorkspace(async (root) => {
      await populate(root, 400, 738);
      const listing = await listPublicWorkspace(root, '');
      expect(listing.entries).toHaveLength(400);
      expect(listing.truncated).toBeUndefined();
      expect(listing.entries.some((entry) => entry.name.startsWith('.'))).toBe(false);
    });
  });

  test('1500 visible + dot entries: exactly 1000 listed, truncated', async () => {
    await withWorkspace(async (root) => {
      await populate(root, 1500, 200);
      const listing = await listPublicWorkspace(root, '');
      expect(listing.entries).toHaveLength(1000);
      expect(listing.truncated).toBe(true);
    });
  });

  test('only dot entries: identical to an empty directory', async () => {
    await withWorkspace(async (root) => {
      await mkdir(path.join(root, 'empty'));
      await mkdir(path.join(root, 'dots'));
      await populate(path.join(root, 'dots'), 0, 50);
      const empty = await listPublicWorkspace(root, 'empty');
      const dots = await listPublicWorkspace(root, 'dots');
      expect(dots.entries).toEqual([]);
      expect({ ...dots, path: '' }).toEqual({ ...empty, path: '' });
    });
  });

  test('the raw scan stops at its limit and marks the listing truncated', async () => {
    await withWorkspace(async (root) => {
      await populate(root, 3, 40);
      const listing = await listPublicWorkspace(root, '', 'Workspace', { maxEntries: 10, maxScanned: 20 });
      expect(listing.entries.length).toBeLessThanOrEqual(3);
      expect(listing.truncated).toBe(true);
      const unbounded = await listPublicWorkspace(root, '', 'Workspace', { maxEntries: 10, maxScanned: 100 });
      expect(unbounded.entries).toHaveLength(3);
      expect(unbounded.truncated).toBeUndefined();
    });
  });

  test('entries stay sorted: directories first, then natural name order', async () => {
    await withWorkspace(async (root) => {
      await mkdir(path.join(root, 'b-dir'));
      await mkdir(path.join(root, 'a-dir'));
      await populate(root, 12, 5);
      const names = (await listPublicWorkspace(root, '')).entries.map((entry) => entry.name);
      expect(names.slice(0, 4)).toEqual(['a-dir', 'b-dir', 'file-0.txt', 'file-1.txt']);
      expect(names.at(-1)).toBe('file-11.txt');
    });
  });
});
