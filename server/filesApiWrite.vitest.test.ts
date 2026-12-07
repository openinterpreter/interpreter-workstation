// PUT /api/files on the production app: a symlink inside the workspace never
// carries a write outside it (dangling or not, as the file or as a parent).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { http as mockHttp, passthrough } from 'msw';
import { server as mockServer } from '../tests/setup/msw-server';
import { setWriteFileNoFollowTestHooks } from './utils/workspacePathValidation';

const sandbox = mkdtempSync(path.join(tmpdir(), 'files-api-write-'));
const workspace = path.join(sandbox, 'workspace');
const outside = path.join(sandbox, 'outside');
const savedEnv = { ...process.env };
let app: import('express').Express;

beforeAll(async () => {
  mkdirSync(path.join(workspace, 'dir'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'secret.txt'), 'outside-secret');
  writeFileSync(path.join(workspace, 'inside.txt'), 'inside');
  symlinkSync(path.join(outside, 'created.txt'), path.join(workspace, 'dangling.txt'));
  symlinkSync(path.join(outside, 'secret.txt'), path.join(workspace, 'to-secret.txt'));
  symlinkSync(outside, path.join(workspace, 'linked-dir'));
  symlinkSync(path.join(outside, 'future'), path.join(workspace, 'dangling-dir'));
  symlinkSync(path.join(workspace, 'inside.txt'), path.join(workspace, 'alias.txt'));
  process.env.HOME = path.join(sandbox, 'home');
  process.env.WORKSTATION_EXPLICIT_WORKSPACE = workspace;
  process.env.INTERPRETER_DISABLE_FILE_WATCHER = '1';
  ({ app } = await import('./server'));
}, 180_000);

// The suite resets request handlers after each test; loopback stays real.
beforeEach(() => {
  mockServer.use(mockHttp.all(/^http:\/\/127\.0\.0\.1:\d+\//, () => passthrough()));
});

afterAll(() => {
  process.env = savedEnv;
  rmSync(sandbox, { recursive: true, force: true });
});

const put = (target: string, content = 'written') => request(app).put(`/api/files/${target}`).send({ content });

describe('PUT /api/files and symlinks', () => {
  test('a dangling symlink pointing outside is refused and nothing is created', async () => {
    expect((await put('dangling.txt')).status).toBe(403);
    expect(existsSync(path.join(outside, 'created.txt'))).toBe(false);
  });

  test('a symlink to an existing outside file is refused', async () => {
    expect((await put('to-secret.txt')).status).toBe(403);
    expect(readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('outside-secret');
  });

  test('symlinked parent directories pointing outside are refused', async () => {
    expect((await put('linked-dir/new.txt')).status).toBe(403);
    expect((await put('dangling-dir/new.txt')).status).toBe(403);
    expect(existsSync(path.join(outside, 'new.txt'))).toBe(false);
    expect(existsSync(path.join(outside, 'future'))).toBe(false);
  });

  test('a symlink to an inside file writes the inside target', async () => {
    expect((await put('alias.txt', 'via-alias')).status).toBe(200);
    expect(readFileSync(path.join(workspace, 'inside.txt'), 'utf8')).toBe('via-alias');
  });

  test('new nested files and existing regular files are written', async () => {
    expect((await put('dir%2Fsub%2Fnew.txt', 'nested')).status).toBe(200);
    expect(readFileSync(path.join(workspace, 'dir', 'sub', 'new.txt'), 'utf8')).toBe('nested');
    expect((await put('inside.txt', 'replaced')).status).toBe(200);
    expect(readFileSync(path.join(workspace, 'inside.txt'), 'utf8')).toBe('replaced');
  });
});

describe('PUT /api/files editor saves', () => {
  test('round-trips a new file, a shorter overwrite and a nested new directory', async () => {
    expect((await put('save.md', 'first long content')).status).toBe(200);
    expect(readFileSync(path.join(workspace, 'save.md'), 'utf8')).toBe('first long content');
    expect((await put('save.md', 'short')).status).toBe(200);
    expect(readFileSync(path.join(workspace, 'save.md'), 'utf8')).toBe('short');
    expect((await put('fresh%2Fdeeper%2Fnote.md', 'nested')).status).toBe(200);
    expect(readFileSync(path.join(workspace, 'fresh', 'deeper', 'note.md'), 'utf8')).toBe('nested');
  });

  test('another request is served while a write is pending', async () => {
    let reached!: () => void;
    const writePending = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    setWriteFileNoFollowTestHooks({ beforeWrite: async () => { reached(); await held; } });
    try {
      const pendingWrite = put('held.md', 'held-content').then((response) => response);
      await writePending;
      const other = await request(app).get('/api/approvals');
      expect(other.status).toBe(200);
      expect(existsSync(path.join(workspace, 'held.md'))).toBe(true);
      expect(readFileSync(path.join(workspace, 'held.md'), 'utf8')).toBe('');
      release();
      expect((await pendingWrite).status).toBe(200);
      expect(readFileSync(path.join(workspace, 'held.md'), 'utf8')).toBe('held-content');
    } finally {
      setWriteFileNoFollowTestHooks(null);
      release();
    }
  });
});
