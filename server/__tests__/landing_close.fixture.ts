// Process-local synthetic home and executable only. Exercise the real Bun
// child and stdio lifecycle, never a listener, provider or real app-server.
import { mock } from 'bun:test';
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { StdioJsonRpcTransport } from '../../src/lib/codex/app-server-client';
import * as cli from '../utils/interpreterCliRuntime';

const root = process.env.INTERPRETER_USER_DATA_DIR;
assert(root && root === process.env.HOME && process.env.NODE_ENV === 'test');
const binary = join(root, 'fixture-stdio');
assert.equal(binary, process.env.INTERPRETER_OIX_PATH);
Object.assign(StdioJsonRpcTransport.prototype, {
  resolveCodexHome: async () => join(root, 'codex'),
  resolveInterpreterCliBinary: async () => binary,
  installBundledSkills: async () => {},
});
const forbidden = () => { throw Error('Unexpected server or launcher'); };
mock.module('../utils/interpreterCliRuntime', () => ({ ...cli, materializeInterpreterCliLauncher: forbidden }));
mock.module('../server', forbidden);
const { runStandaloneCli } = await import('../standalone');
await runStandaloneCli(['--worker-profile', join(root, 'worker.json'), '--landing-fd', '3', '--landing-close-only']);
// No forced successful exit: a leaked handle must fail the supervisor's wait.
