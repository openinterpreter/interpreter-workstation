// Isolated HTTP fixture: the actual Workstation server module with a faked
// native runtime boundary whose saved threads persist in a state file across
// restarts. Never use a real home, provider or runtime.
import { mock } from 'bun:test';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createFakeNative, type FakeNativeState } from './scopedResumeNative.fixture';
import type { WakeEvent } from '../utils/wakeSources';

const stateFile = process.env.SCOPED_FIXTURE_STATE!;
const threadId = process.env.SCOPED_FIXTURE_THREAD!;
// Off: the service runs with its inputs on disk but admits nothing (the host
// before its restart).
const wakeOn = process.env.SCOPED_FIXTURE_WAKE !== 'off';
const state = JSON.parse(readFileSync(stateFile, 'utf8')) as FakeNativeState;
// The runtime restarted with the service: no saved thread is loaded.
for (const thread of state.threads) thread.status = 'notLoaded';
const save = () => writeFileSync(stateFile, JSON.stringify(state));
save();

const carrierLines: string[] = [];
const warn = console.warn;
console.warn = (...args: unknown[]) => {
  const line = args.map(String).join(' ');
  if (line.startsWith('[Unloaded thread carrier]')) carrierLines.push(line);
  warn(...args);
};

const native = createFakeNative(state, { save,
  loadedListFailures: Number(process.env.SCOPED_FIXTURE_LOADED_FAILURES ?? '0') });
const client = native.client;

const realCodexService = await import('../../src/lib/codex/service');
const service = new realCodexService.CodexService(client);
mock.module('../../src/lib/codex/service', () => ({ ...realCodexService, getCodexService: () => service }));

const { app, agentTabManager } = await import('../server');
const { getInterpreterAppDataDir } = await import('../configStore');
const { wakeSources, startWakeSources } = await import('../utils/wakeSourcesRuntime');
const seed = process.env.SCOPED_FIXTURE_WAKE_SEED;
const wakeFile = `${getInterpreterAppDataDir()}/wake-sources.json`;
if (seed && !existsSync(wakeFile)) {
  mkdirSync(getInterpreterAppDataDir(), { recursive: true, mode: 0o700 });
  writeFileSync(wakeFile, seed);
}
if (wakeOn) startWakeSources();

// Names, statuses and booleans only.
app.get('/fixture/observation', (_req, res) => {
  const binding = agentTabManager.getBindingForThread(threadId);
  res.json({
    resumes: native.resumes,
    starts: native.starts.map(start => ({ threadId: start.threadId, clientUserMessageId: start.clientUserMessageId })),
    events: (wakeOn ? wakeSources.list(threadId).events
      : (JSON.parse(readFileSync(wakeFile, 'utf8')) as { events: WakeEvent[] }).events)
      .filter(event => event.threadId === threadId).map(event => ({ eventId: event.eventId, status: event.status,
      turnId: event.turnId ?? null, failureCode: event.failure?.code ?? null, failurePhase: event.failure?.phase ?? null })),
    carrierBound: !!binding,
    carrierLines,
  });
});
const server = createServer(app);
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address !== 'string') process.stdout.write(`FIXTURE_PORT=${address.port}\n`);
});
