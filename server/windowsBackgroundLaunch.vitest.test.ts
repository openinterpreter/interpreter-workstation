// @vitest-environment node
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { killPortProcessSync } from '../electron/utils/ports';
import { detectEnvironment } from './environmentDetection';
import { getAllProfileStatuses, getGitHubCliAuth, runClaudeLogin } from './handlers/providers';
import { closeSession, createSession } from './handlers/terminal';
import { requestApprovalForTest } from './tools/builtin-tools/cua-driver/tools';

const { exec, execFile, execSync, spawn, ptySpawn, approve } = vi.hoisted(() => ({
  exec: vi.fn(), execFile: vi.fn(), execSync: vi.fn(), spawn: vi.fn(), ptySpawn: vi.fn(), approve: vi.fn(),
}));
vi.mock('child_process', () => ({ exec, execFile, execSync, spawn }));
vi.mock('node:child_process', () => ({ exec, execFile, execSync, spawn }));
vi.mock('node-pty', () => ({ spawn: ptySpawn }));
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(), platform: () => 'win32', homedir: () => 'fixture',
}));
vi.mock('fs', () => ({ existsSync: (file: string) => /(?:claude|codex|gh)\.exe$/.test(file) }));
vi.mock('./configStore', () => ({
  loadConfig: async () => ({ claudeCodePath: 'claude.exe', codexPath: 'codex.exe' }),
  loadConfigWithModelState: async () => ({ profiles: [
    { id: 'ollama', provider: 'local', baseURL: 'http://localhost:11434/v1' },
    { id: 'lmstudio', provider: 'local', baseURL: 'http://localhost:1234/v1' },
  ] }),
  getCuaAccessPolicy: async () => undefined,
  getBrowserAccessPolicy: vi.fn(),
  autoApproveOrdinaryHeadlessToolsSync: () => false,
  failClosedOnHeadlessToolApprovalSync: () => false,
}));
vi.mock('./utils/codexServiceBridge', () => ({ getCodexService: () => ({ getAccount: async () => ({ account: null }) }) }));
vi.mock('./services/providerStore', () => ({}));
vi.mock('./utils/openRouterModelCatalog', () => ({}));
vi.mock('./utils/liveModelRegistry', () => ({}));
vi.mock('./handlers/broadcast', () => ({ broadcastEvent: vi.fn() }));
vi.mock('./utils/workspace', () => ({ getCurrentWorkspace: () => null }));
vi.mock('./approvalManager', () => ({ approvalManager: { createSessionAwareApproval: approve } }));
vi.mock('./thumbnailService', () => ({ thumbnailService: {} }));
vi.mock('./utils/browserExtensionRelay', () => ({ getBrowserControlStatus: vi.fn() }));
vi.mock('./utils/permissions', () => ({}));
vi.mock('./utils/sandboxManager', () => ({}));
vi.mock('./tools/builtin-tools/cua-driver/windowsUia', () => ({ callWindowsCuaDriverTool: async () => ({ content: [] }) }));

beforeEach(() => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' }, env: { value: {} } }));
});
afterEach(() => vi.unstubAllGlobals());

test('startup and quit port discovery hides the shell and still excludes protected PIDs', () => {
  const run = vi.fn(() => 'TCP local foreign LISTENING 17\nTCP local foreign LISTENING 18');
  const kill = vi.fn();
  killPortProcessSync(3333, { exec: run, kill, excludePids: [17] });
  expect(run).toHaveBeenCalledWith('netstat -ano | findstr :3333', { windowsHide: true, encoding: 'utf8', stdio: 'pipe' });
  expect(kill.mock.calls).toEqual([[18]]);
  run.mockClear();
  killPortProcessSync(3333, { platform: 'linux', exec: run, kill });
  expect(run).toHaveBeenCalledWith('lsof -ti:3333', { encoding: 'utf8', stdio: 'pipe' });
});

test('onboarding hides the where batch and retains partial results', async () => {
  exec.mockImplementation((_cmd, _options, done) => done(new Error('partial'), 'ollama:found\nlms:notfound'));
  const { commands } = await detectEnvironment();
  expect(commands).toMatchObject({ ollama: true, lms: false });
  expect(exec).toHaveBeenCalledWith(expect.stringContaining('where.exe ollama'),
    { windowsHide: true, shell: 'cmd.exe', timeout: 15000 }, expect.any(Function));
});

test('local discovery uses HTTP and leaves configurable CLI checks, auth and login unhidden', async () => {
  const fetch = vi.fn(async (_url: string) => Response.json({ models: [] }));
  vi.stubGlobal('fetch', fetch);
  execFile.mockImplementation((_file, _args, _options, done) => done(null, { stdout: 'fixture' }));
  await getAllProfileStatuses();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([
    'http://localhost:11434/api/tags', 'http://localhost:1234/api/v1/models',
  ]));
  expect(spawn).not.toHaveBeenCalled();
  expect(execFile).toHaveBeenCalledTimes(2);
  await getGitHubCliAuth();
  expect(execFile.mock.calls.map(([file, args, options]) => [
    file.split(/[\\/]/).pop(), args, options.windowsHide, options.timeout,
  ])).toEqual(expect.arrayContaining([
    ['claude.exe', ['--version'], undefined, 5000],
    ['codex.exe', ['--version'], undefined, 5000],
    ['gh.exe', ['auth', 'token'], undefined, 4000],
  ]));
  const login = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  spawn.mockImplementation(() => {
    queueMicrotask(() => login.emit('close', 0));
    return login;
  });
  await expect(runClaudeLogin()).resolves.toMatchObject({ success: true });
  expect(spawn).toHaveBeenCalledWith('claude.exe', ['login'], { stdio: ['ignore', 'pipe', 'pipe'] });
});

test('closing an interactive PTY hides only taskkill and keeps the fallback kill', async () => {
  const pty = { pid: 42, onData: vi.fn(), onExit: vi.fn(), kill: vi.fn() };
  ptySpawn.mockReturnValue(pty);
  execSync.mockImplementation(() => { throw new Error('already exited'); });
  const { sessionId } = await createSession('fixture');
  expect(ptySpawn.mock.calls[0][2]).not.toHaveProperty('windowsHide');
  await expect(closeSession(sessionId)).resolves.toEqual({ success: true });
  expect(execSync).toHaveBeenCalledWith('taskkill /pid 42 /T /F', { stdio: 'ignore', windowsHide: true });
  expect(pty.kill).toHaveBeenCalledOnce();
});

test('a failed background icon lookup still asks for Computer Use approval and honors denial', async () => {
  execFile.mockImplementation((_file, _args, _options, done) => done(new Error('no icon')));
  approve.mockResolvedValue({ approved: false });
  await expect(requestApprovalForTest('click', { pid: 42 })).rejects.toThrow('User denied');
  expect(approve).toHaveBeenCalledOnce();
  expect(execFile).toHaveBeenCalledWith('powershell.exe', expect.arrayContaining(['-NonInteractive', '42']),
    { windowsHide: true, maxBuffer: 1024 * 1024 }, expect.any(Function));
});
