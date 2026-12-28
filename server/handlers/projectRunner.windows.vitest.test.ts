// @vitest-environment node
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import simpleRuntime from '../../resources/simple-interface-runtime/package.json';
import { trustedProjectRunner } from './projectRunner';

const { spawn, readFile, pnpm } = vi.hoisted(() => ({
  spawn: vi.fn(), readFile: vi.fn(), pnpm: vi.fn(),
}));
vi.mock('node:child_process', () => ({ spawn, execFile: vi.fn(), execFileSync: vi.fn() }));
vi.mock('node:fs/promises', () => ({ readFile, stat: async () => ({ isDirectory: () => true }) }));
vi.mock('get-port', () => ({ default: async () => 43800 }));
vi.mock('../utils/bundledPackageManager', () => ({ getBundledPnpmCommand: pnpm }));
vi.mock('../utils/permissions', () => ({ resolvePathWithWorkspace: vi.fn() }));
vi.mock('../utils/workspace', () => ({ getCurrentWorkspace: () => null }));
vi.mock('./broadcast', () => ({ broadcastEvent: vi.fn() }));

const project = path.resolve('Simple project & spaces');
const resources = path.resolve('Installed app', 'resources');
const executable = path.resolve('Installed app', 'Interpreter.exe');
const dev = 'next dev --hostname 127.0.0.1';
const origin = 'http://127.0.0.1:5100';
const stock = {
  interpreter: { runtime: 'next', version: 2 },
  dependencies: simpleRuntime.dependencies,
  scripts: { dev, start: dev },
};

afterEach(() => vi.unstubAllGlobals());

async function launch(manifest = {}, platform = 'win32', preview = true, defaultApp = false) {
  vi.stubGlobal('process', {
    ...process, platform, defaultApp, versions: { ...process.versions, electron: 'test' },
    execPath: executable, resourcesPath: resources, on: vi.fn(),
    env: { PATH: '', INTERPRETER_NODE_BIN: 'unused.exe' },
  });
  readFile.mockResolvedValue(JSON.stringify({ ...stock, ...manifest }));
  pnpm.mockReturnValue({ command: 'pnpm-runtime', args: [], env: {}, shell: false });
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  spawn.mockReturnValue(child);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 }));
  try {
    const result = await trustedProjectRunner.start(project, preview ? { INTERPRETER_WORKSTATION_ORIGIN: origin } : {});
    expect(result.state.status).toBe('running');
    expect(spawn).toHaveBeenCalledTimes(1);
    return spawn.mock.calls[0];
  } finally {
    child.emit('exit');
  }
}

test('packaged Windows Simple starts the installed Next CLI without a node command or a shell', async () => {
  const [command, args, options] = await launch();
  expect(pnpm).not.toHaveBeenCalled();
  expect(command).toBe(executable);
  expect(args).toEqual([
    path.join(resources, 'simple-interface-runtime', 'node_modules', 'next', 'dist', 'bin', 'next'),
    'dev', '--hostname', '127.0.0.1',
  ]);
  expect(options.cwd).toBe(project);
  expect(options.shell).toBe(false);
  expect(options.detached).toBe(false);
  expect(options.env.PATH).toBe('');
  expect(options.env.ELECTRON_RUN_AS_NODE).toBe('1');
  expect(options.env.INTERPRETER_WORKSTATION_ORIGIN).toBe(origin);
  expect(options.env.PORT).toBe('43800');
  expect(options.env.HOST).toBe('127.0.0.1');
  expect(Boolean(options.env.INTERPRETER_PREVIEW_PROOF)).toBe(true);
  expect(Boolean(options.env.INTERPRETER_PREVIEW_CHALLENGE)).toBe(true);
});

test.each([
  ['custom dev', { scripts: { ...stock.scripts, dev: 'custom-dev' } }],
  ['lifecycle hook', { scripts: { ...stock.scripts, predev: 'custom-setup' } }],
  ['custom Next', { dependencies: { ...stock.dependencies, next: 'custom' } }],
  ['unmanaged', { interpreter: null }],
] as const)('preserves pnpm for %s', async (_name, manifest) => {
  await launch(manifest);
  expect(pnpm).toHaveBeenCalledWith(['run', 'dev']);
});

test.each([
  ['linux', true, false],
  ['darwin', true, false],
  ['win32', false, false],
  ['win32', true, true],
] as const)('preserves ordinary runner on %s with preview=%s and defaultApp=%s', async (platform, preview, defaultApp) => {
  await launch({}, platform, preview, defaultApp);
  expect(pnpm).toHaveBeenCalledWith(['run', 'dev']);
});
