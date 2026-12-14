// Isolated fixture around the actual standalone/headless server listener.
// The fixture endpoint invokes the production own-thread tool handler; it is
// never imported by production startup and never touches a real native thread.
import { mock } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WakeSources, type WakeNative } from '../utils/wakeSources';

const home = process.env.HOME!;
process.env.INTERPRETER_WORKSTATION_RENDERER_DIR ??= join(home, 'no-renderer');
const receiptFile = process.env.WAKE_FIXTURE_RECEIPT!;
let starts = 0;
const exact = process.env.WAKE_FIXTURE_EXACT === '1';
const native: WakeNative = {
  inspect: async () => ({ messages: [], clientIds: JSON.parse(readFileSync(receiptFile, 'utf8')) }),
  start: async () => { starts++; throw Error('fixture forbids native replay'); },
  steer: async () => { throw Error('fixture forbids steer'); },
  ...(exact && { readBoundedStartReceipt: async (_threadId, clientId) => {
    const receipt = JSON.parse(readFileSync(receiptFile, 'utf8')) as Record<string, string>;
    return Object.prototype.hasOwnProperty.call(receipt, clientId) ? receipt[clientId]! : null;
  } }),
};
const wakeSources = new WakeSources(native, home, 30_000,
  exact ? { intervalMs: 0, followUpMs: 0, retryMs: 0 } : undefined);
if (exact) {
  const stateWriter = wakeSources as unknown as { writeState(): Promise<void> };
  const write = stateWriter.writeState.bind(wakeSources);
  stateWriter.writeState = async () => {
    if (existsSync(join(home, 'refuse-wake-save'))) throw Error('fixture: private write error');
    await write();
  };
}
let initialization: Promise<void> | undefined;
mock.module('../utils/wakeSourcesRuntime', () => ({
  wakeSources,
  wakeReceiptFormat: () => wakeSources.receiptFormat(),
  readyWakeSources: () => initialization ??= wakeSources.initialize(),
  stopWakeSources: () => wakeSources.stop(),
  startWakeSources: () => {},
}));

const { app } = await import('../server');
const { wakeScheduleTool } = await import('../tools/builtin-tools/workstation/wakeScheduleTool');
app.post('/fixture/recovery-tool', async (req, res) => {
  // A fixture-only admission gate; the real tool is mainAgentOnly and gets its
  // thread ID from the authenticated runtime context, not caller arguments.
  if (req.header('x-fixture-assertion') !== 'fixture-own-thread') return res.sendStatus(403);
  const result = await wakeScheduleTool.handler(req.body,
    { threadId: req.header('x-fixture-thread') } as Parameters<typeof wakeScheduleTool.handler>[1]);
  res.json(result);
});
app.get('/fixture/native-starts', (_req, res) => res.json({ starts }));
const { runStandaloneCli } = await import('../standalone');
await runStandaloneCli(['--home', home, '--workspace', home,
  '--port', 'auto', '--quiet-startup', '--stream-jsonl']);
