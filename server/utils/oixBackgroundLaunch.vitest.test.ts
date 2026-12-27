// @vitest-environment node
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { StdioJsonRpcTransport } from '../../src/lib/codex/app-server-client';
import { resolveOrInstallOixRuntime } from './oixRuntime';

const { execFile, spawn } = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile, spawn }));
vi.mock('../configStore', () => ({ getCodexApprovalPolicy: async () => 'on-request' }));
vi.mock(import('./bundledRuntimePaths'), async importOriginal => ({ ...await importOriginal(), resolveBundledResourceCandidates: () => [] }));

let root: string;
let binary: string;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'oix-launch-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  binary = path.join(root, 'bundle', 'bin', 'interpreter.exe');
  mkdirSync(path.dirname(binary), { recursive: true });
  writeFileSync(binary, '');
  // Supply the result shape of Node's promisified execFile without executing a binary.
  execFile.mockImplementation((_file, args, _options, done) => {
    done(null, { stdout: args.includes('--help') ? '--listen' : 'interpreter 0.0.70', stderr: '' });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

test('explicit CLI overrides retain console access for validation and version checks', async () => {
  const env = { INTERPRETER_OIX_PATH: binary };
  await expect(resolveOrInstallOixRuntime({ env })).resolves.toMatchObject({ version: '0.0.70' });
  expect(execFile.mock.calls.map(([, args]) => args)).toEqual([['--version'], ['app-server', '--help'], ['--version']]);
  for (const [file, , options] of execFile.mock.calls) {
    expect(file).toBe(binary);
    expect(options).toMatchObject({ encoding: 'utf8', timeout: 10_000 });
    expect(options.windowsHide).not.toBe(true);
  }
  execFile.mockImplementationOnce((_file, _args, _options, done) => done(new Error('failed')));
  await expect(resolveOrInstallOixRuntime({ env })).rejects.toThrow('not a valid Open Interpreter runtime');
});

test.each([false, true])('Windows setup hides bundled probes and PATH setup only (existing CLI %s)', async existing => {
  // Exercise the Windows install branch using real temp directories on the host filesystem.
  if (process.platform !== 'win32') vi.spyOn(path.win32, 'join').mockImplementation(path.join);
  const bundle = path.join(root, 'bundle');
  writeFileSync(path.join(bundle, 'codex-package.json'), JSON.stringify({
    variant: 'open-interpreter', version: '0.0.70', target: 'test', entrypoint: 'bin/interpreter.exe',
  }));
  const visible = path.join(root, 'visible');
  const terminalDir = path.join(root, 'terminal');
  const terminal = path.join(terminalDir, 'interpreter.cmd');
  if (existing) {
    mkdirSync(terminalDir);
    writeFileSync(terminal, '');
  }
  await resolveOrInstallOixRuntime({
    platform: 'win32', homeDir: root, env: { OPEN_INTERPRETER_INSTALL_DIR: visible, Path: terminalDir },
    bundledPackageCandidates: [bundle],
  });
  const calls = execFile.mock.calls.map(([file, args, options]) => [file, args, options.windowsHide]);
  expect(calls.slice(0, 2)).toEqual([
    [binary, ['--version'], true],
    [binary, ['app-server', '--help'], true],
  ]);
  if (existing) {
    expect(calls.slice(2)).toEqual([
      [terminal, ['--version'], false],
      [terminal, ['app-server', '--help'], false],
    ]);
    return;
  }
  expect(calls).toHaveLength(3);
  expect(execFile).toHaveBeenCalledWith(
    'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', expect.stringContaining('INTERPRETER_INSTALL_BIN')],
    expect.objectContaining({ windowsHide: true, timeout: 15_000, env: expect.objectContaining({ INTERPRETER_INSTALL_BIN: visible }) }),
    expect.any(Function),
  );
});

test.each(['installed', 'development'] as const)('%s app-server keeps approval, pipes and shutdown, and MCP CLI preserves errors', async source => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: vi.fn(),
  });
  child.kill.mockImplementation(() => child.emit('close', 0));
  spawn.mockImplementation(() => {
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  const home = path.join(root, 'home');
  const transport = new StdioJsonRpcTransport(
    undefined, home,
    async () => ({
      sandboxMode: 'workspace-write', readAccessMode: 'full-system', networkAccess: false,
      macosTempAccess: false, macosScreenshotAccess: false,
    }),
    async () => ({ source, binaryPath: binary, version: '0.0.70', packageDir: path.join(root, 'bundle') }),
  );
  await transport.start();
  const [file, args, options] = spawn.mock.calls[0];
  expect(file).toBe(binary);
  expect(args[0]).toBe('app-server');
  expect(args).toContain('approval_policy="on-request"');
  expect(args.slice(-2)).toEqual(['--listen', 'stdio://']);
  expect(options.windowsHide).toBe(source === 'installed');
  expect(options.env.INTERPRETER_HOME).toBe(home);
  expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe']);
  const message = vi.fn();
  transport.onMessage(message);
  child.stdout.write('{}\n');
  expect(message).toHaveBeenCalledWith('{}');

  execFile.mockClear();
  execFile.mockImplementationOnce((_file, _args, _options, done) => done(new Error('CLI failed')));
  await expect(transport.runCodexCli(['mcp', 'list', '--json'])).rejects.toThrow('CLI failed');
  const [cli, cliArgs, cliOptions] = execFile.mock.calls[0];
  expect(cli).toBe(binary);
  expect(cliArgs).toEqual(['mcp', 'list', '--json']);
  expect(cliOptions).not.toHaveProperty('windowsHide');
  expect(cliOptions.env.INTERPRETER_HOME).toBe(home);
  expect(cliOptions.timeout).toBe(30_000);
  expect(cliOptions.maxBuffer).toBe(8 * 1024 * 1024);
  await transport.stop();
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});
