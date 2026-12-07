// Checkpoint restore writes the validated real path without following a
// symlink: a dangling link planted where a checkpointed file was must not
// carry the restore outside the workspace.
import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = mkdtempSync(path.join(tmpdir(), 'checkpoint-restore-'));
const workspace = path.join(root, 'ws');
const outside = path.join(root, 'outside');
mkdirSync(workspace);
mkdirSync(outside);
process.env.INTERPRETER_USER_DATA_DIR = path.join(root, 'data');
const { checkpointManager } = await import('./checkpointManager');

afterAll(() => rmSync(root, { recursive: true, force: true }));

test('restore through a dangling symlink pointing outside is refused', async () => {
  const file = path.join(workspace, 'doc.md');
  writeFileSync(file, 'original');
  const created = await checkpointManager.createBeforeCheckpoint('msg-symlink', [file], { force: true });
  expect(created.created).toBe(true);

  unlinkSync(file);
  symlinkSync(path.join(outside, 'planted.md'), file);
  const result = await checkpointManager.restore('msg-symlink', 'before', undefined, { workspace });
  expect(result.success).toBe(false);
  expect(existsSync(path.join(outside, 'planted.md'))).toBe(false);
});

test('restore of a regular file inside the workspace still works', async () => {
  const file = path.join(workspace, 'plain.md');
  writeFileSync(file, 'before');
  await checkpointManager.createBeforeCheckpoint('msg-plain', [file], { force: true });
  writeFileSync(file, 'changed');
  const result = await checkpointManager.restore('msg-plain', 'before', undefined, { workspace });
  expect(result.success).toBe(true);
  expect(readFileSync(file, 'utf8')).toBe('before');
});

test('restore with no workspace set never writes through a symlink', async () => {
  const file = path.join(workspace, 'noworkspace.md');
  writeFileSync(file, 'original');
  await checkpointManager.createBeforeCheckpoint('msg-noworkspace', [file], { force: true });
  unlinkSync(file);
  symlinkSync(path.join(outside, 'planted-nows.md'), file);
  const result = await checkpointManager.restore('msg-noworkspace', 'before', undefined, { workspace: null });
  expect(result.success).toBe(false);
  expect(existsSync(path.join(outside, 'planted-nows.md'))).toBe(false);
});
