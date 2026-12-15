// Separate process only. The parent supplies a disposable home, a synthetic
// ledger, an inert profile, and the child's nonblocking socketpair endpoint.
import { mock } from 'bun:test';
import { strict as assert } from 'node:assert';
import { fstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { StdioJsonRpcTransport } from '../../src/lib/codex/app-server-client';
import { stopWakeSources } from '../utils/wakeSourcesRuntime';

const calls: string[] = [];
let reply: (line: string) => void;
Object.assign(StdioJsonRpcTransport.prototype, {
  async start(signal: AbortSignal) {
    assert(signal);
    const probe = spawnSync('python3', ['-I', '-c',
      'import os,sys; sys.exit(int(os.path.exists("/proc/self/fd/3") and os.fstat(3).st_ino == int(sys.argv[1])))',
      String(fstatSync(3).ino)]);
    assert.equal(probe.status, 0);
  },
  onMessage(fn: typeof reply) { reply = fn; },
  onClose() {},
  async stop() {},
  send(line: string, written?: () => void) {
    const { method, id } = JSON.parse(line);
    calls.push(method);
    written?.();
    if (method !== 'initialize') return;
    queueMicrotask(() => reply(JSON.stringify({ id, result: {
      userAgent: 'test', codexHome: '/fixture', platformOs: 'linux', platformFamily: 'unix',
    } })));
  },
});
// Never start a real listener, background workers or a provider.
const boundary = new Error('server import boundary');
mock.module('../server', () => { throw boundary; });
const { runStandaloneCli } = await import('../standalone');
try {
  await runStandaloneCli(['--worker-profile', process.argv[2], '--landing-fd', '3']);
  throw Error('unexpected return');
} catch (error) {
  if (error !== boundary) throw error;
  assert.deepEqual(calls, ['initialize', 'initialized']);
  await stopWakeSources();
}
process.exit(0);
