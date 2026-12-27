// @vitest-environment node
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { Request, Response } from 'express';
import { afterEach, expect, test, vi } from 'vitest';
import { validateRipgrepBinary } from '../utils/ripgrep';
import workspace from './workspace';
import { startProject, stopProject } from '../handlers/projectRunner';

const { spawn, execFile } = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn, execFile }));
vi.mock('child_process', () => ({ spawn, execFile }));
vi.mock('@vscode/ripgrep', () => ({ rgPath: import.meta.filename }));
vi.mock('../utils/workspace', () => ({ getCurrentWorkspace: () => 'fixture' }));
vi.mock('../handlers/workspace', () => ({ getWorkspace: async () => ({ workspace: 'fixture' }), setWorkspace: vi.fn() }));
vi.mock('../thumbnailService', () => ({ thumbnailService: {} }));
vi.mock('../fileTreeCache', () => ({ writeFileTreeCache: vi.fn() }));
vi.mock('../configStore', () => ({ getRecentFolders: vi.fn() }));
vi.mock('../handlers/broadcast', () => ({ broadcastEvent: vi.fn() }));
vi.mock('../utils/permissions', () => ({ resolvePathWithWorkspace: (file: string) => file }));
vi.mock('../utils/runnableProjects', () => ({ detectRunnableProject: async () => ({ runScript: 'dev' }) }));
vi.mock('../utils/bundledPackageManager', () => ({
  getBundledPnpmCommand: (args: string[]) => ({ command: 'node.exe', args: ['pnpm.cjs', ...args], shell: false, env: {} }),
}));
vi.mock('get-port', () => ({ default: async () => 43800 }));
afterEach(() => vi.unstubAllGlobals());

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    pid: 42, exitCode: null as number | null, signalCode: null,
  });
}

const rgOptions = { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 };

test('startup validates ripgrep with captured output and no console', async () => {
  const child = fakeChild();
  spawn.mockReturnValue(child);
  const validation = validateRipgrepBinary();
  child.stdout.write('ripgrep fixture\n');
  child.emit('close', 0);
  await expect(validation).resolves.toMatchObject({ ok: true, version: 'ripgrep fixture' });
  expect(spawn).toHaveBeenCalledWith(import.meta.filename, ['--version'], rgOptions);
});

test('workspace search uses literal arguments and stops the hidden process at the match limit', async () => {
  const child = fakeChild();
  spawn.mockImplementation(() => {
    queueMicrotask(() => {
      child.stdout.write(JSON.stringify({ type: 'match', data: {
        path: { text: 'note.txt' }, line_number: 1, lines: { text: '-sample' },
      } }) + '\n');
      child.emit('close', 0);
    });
    return child;
  });
  const result = await new Promise((resolve, reject) => {
    const req: Partial<Request> = { method: 'GET', url: '/search-content', query: { q: '-sample', limit: '1' } };
    workspace(req as Request, { json: resolve } as Response, reject);
  });
  expect(result).toEqual({ matches: [{ path: 'note.txt', line: 1, column: 1, text: '-sample' }] });
  expect(child.kill).toHaveBeenCalledOnce();
  const [file, args, options] = spawn.mock.calls[0];
  expect(file).toBe(import.meta.filename);
  expect(args).toContain('--fixed-strings');
  expect(args.slice(-3)).toEqual(['--', '-sample', 'fixture']);
  expect(options).toEqual(rgOptions);
});

test('preview scripts keep their console and piped logs while shutdown hides only taskkill', async () => {
  // Keep the synthetic child out of the worker's real exit cleanup.
  vi.stubGlobal('process', Object.create(process, {
    platform: { value: 'win32' }, on: { value: vi.fn() }, kill: { value: vi.fn() },
  }));
  vi.stubGlobal('fetch', async () => new Response(null, { status: 200 }));
  const child = fakeChild();
  spawn.mockReturnValue(child);
  execFile.mockImplementation((_file, _args, _options, done) => {
    child.exitCode = 0;
    child.emit('exit', 0);
    done(null);
  });
  await expect(startProject(import.meta.dirname)).resolves.toMatchObject({ success: true });
  await expect(stopProject(import.meta.dirname)).resolves.toMatchObject({ success: true });
  expect(spawn).toHaveBeenCalledWith('node.exe', ['pnpm.cjs', 'run', 'dev'],
    expect.objectContaining({ shell: false, detached: false, stdio: 'pipe' }));
  expect(spawn.mock.calls[0][2]).not.toHaveProperty('windowsHide');
  expect(execFile).toHaveBeenCalledWith('taskkill', ['/pid', '42', '/t', '/f'], { windowsHide: true }, expect.any(Function));
});
