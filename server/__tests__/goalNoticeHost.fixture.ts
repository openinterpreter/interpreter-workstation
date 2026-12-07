// One Workstation host for the cross-host Goal notice test: the actual
// standalone server, wake-source queue, outcome-return store and delivery,
// assigner binding and Goal notices. Only the native runtime is replaced by an
// in-memory fake, kept in the host's own home so a restart sees the same
// threads and turns. Never imported by production startup.
import { mock } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const home = process.env.HOME!;
const nativeFile = join(home, 'fixture-native.json');
type Turn = { id: string; status: string; startedAt: number; completedAt: number | null; error: null;
  items: Array<{ type: 'userMessage'; id: string; clientId?: string; content: Array<{ type: 'text'; text: string }> }> };
type Goal = { status: string; createdAt: number; updatedAt: number; goalId: string };
type Native = { threads: string[]; turns: Record<string, Turn[]>; goals: Record<string, Goal>;
  inputs: Array<{ threadId: string; turnId: string; clientId: string | null; message: string }> };
const native: Native = existsSync(nativeFile) ? JSON.parse(readFileSync(nativeFile, 'utf8'))
  : { threads: JSON.parse(process.env.FIXTURE_THREADS ?? '[]'), turns: {}, goals: {}, inputs: [] };
const save = () => writeFileSync(nativeFile, JSON.stringify(native));
save();

const realService = await import('../../src/lib/codex/service');
const listeners = new Set<(notification: unknown) => void>();
const shell = (threadId: string) => {
  if (!native.threads.includes(threadId)) throw new realService.ThreadNotFoundError(threadId);
  return { id: threadId, cwd: home, status: 'idle', parentThreadId: null, ephemeral: false };
};
const goalRead = (threadId: string) => {
  const goal = native.goals[threadId];
  return goal ? { goal: { threadId, objective: 'fixture objective', status: goal.status, tokenBudget: null,
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: goal.createdAt, updatedAt: goal.updatedAt },
  revision: { goalId: goal.goalId, status: goal.status, missionRevision: 1, lifecycleRevision: goal.updatedAt } }
    : { goal: null, revision: null };
};
const start = (threadId: string, message: string, clientId?: string) => {
  shell(threadId);
  const turnId = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  // The fake model answers at once: the turn is saved as completed.
  (native.turns[threadId] ??= []).push({ id: turnId, status: 'completed', startedAt: now, completedAt: now,
    error: null, items: [{ type: 'userMessage', id: randomUUID(), ...(clientId && { clientId }),
      content: [{ type: 'text', text: message }] }] });
  native.inputs.push({ threadId, turnId, clientId: clientId ?? null, message });
  save();
  return turnId;
};
const fakeService = {
  readThreadShell: async (threadId: string) => shell(threadId),
  scanTurnsNewestFirst: async (threadId: string, visit: (turn: Turn) => boolean) => {
    shell(threadId);
    for (const turn of [...(native.turns[threadId] ?? [])].reverse()) if (visit(turn)) return;
  },
  readNativeCustody: async (threadId: string) => {
    const last = (native.turns[threadId] ?? []).at(-1);
    return { status: 'idle', lastTurnId: last?.id ?? null, lastTurnStatus: last?.status ?? null,
      queuedSubmissionCount: 0 };
  },
  startExistingThreadTurn: async (threadId: string, message: string, _cwd?: string, _config?: unknown,
    clientId?: string) => start(threadId, message, clientId),
  steer: async () => { throw Error('fixture has no running turn to steer'); },
  getThreadGoalWithRevision: async (threadId: string) => goalRead(threadId),
  getThreadGoal: async (threadId: string) => goalRead(threadId).goal,
};
mock.module('../../src/lib/codex/service', () => ({
  ...realService,
  getCodexService: () => fakeService,
  subscribeCodexNotifications: (handler: (notification: unknown) => void) => {
    listeners.add(handler);
    return () => listeners.delete(handler);
  },
}));
// The settle delay is shortened; nothing else about Goal notices changes.
const realNotices = await import('../utils/goalNotices');
mock.module('../utils/goalNotices', () => ({
  ...realNotices,
  GoalNotices: class extends realNotices.GoalNotices {
    constructor(deps: ConstructorParameters<typeof realNotices.GoalNotices>[0]) { super({ ...deps, settleMs: 200 }); }
  },
}));

const { app } = await import('../server');
const { startWakeSources, stopWakeSources } = await import('../utils/wakeSourcesRuntime');
const { startOutcomeReturns, stopOutcomeReturns } = await import('../utils/outcomeReturnsRuntime');
const { startGoalNotices, stopGoalNotices } = await import('../utils/goalNoticesRuntime');
startWakeSources();
startOutcomeReturns();
startGoalNotices();

const emit = (notification: unknown) => { for (const listener of listeners) listener(notification); };
// A native Goal change, as the runtime notifies it. `goalId: false` omits the
// native ID, as a runtime before Goal IDs did.
app.post('/fixture/goal', (req, res) => {
  // A new Goal is created now, unless the test names its creation time and ID.
  const { threadId, status, turnId = null, withGoalId = true, createdAt = Math.floor(Date.now() / 1000),
    goalId } = req.body as { threadId: string; status: string; turnId?: string | null; withGoalId?: boolean;
    createdAt?: number; goalId?: string };
  const previous = native.goals[threadId];
  const goal: Goal = { status, createdAt: previous?.createdAt ?? createdAt,
    updatedAt: (previous?.updatedAt ?? createdAt) + 1, goalId: previous?.goalId ?? goalId ?? randomUUID() };
  native.goals[threadId] = goal;
  save();
  emit({ method: 'thread/goal/updated', params: { threadId, turnId, ...(withGoalId && { goalId: goal.goalId }),
    goal: { threadId, objective: 'fixture objective', status, tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0,
      createdAt: goal.createdAt, updatedAt: goal.updatedAt } } });
  res.json(goal);
});
app.post('/fixture/turn-ended', (req, res) => {
  const { threadId, turnId, status } = req.body as { threadId: string; turnId: string; status: string };
  emit({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status, items: [],
    error: status === 'failed' ? { message: 'fixture failure', codexErrorInfo: null } : null } } });
  res.json({ ok: true });
});
app.get('/fixture/native-inputs', (_req, res) => res.json(native.inputs));

// An orderly stop, as the standalone server stops (shutdownServer in
// ../standalone.ts): the durable stores settle their in-flight writes before
// the process exits. The test restarts this host right after it has seen an
// entry in the outcome-return listing, which shows an entry before its write
// has reached disk; exiting at once could lose it, and the restarted host
// would never deliver it. A route rather than SIGTERM: a dependency
// (when-exit, through atomically) registers its own SIGTERM listener first
// and re-raises the signal, so a handler here would not run before the exit.
let stopping = false;
app.post('/fixture/stop', (_req, res) => {
  if (stopping) { res.status(409).json({ error: 'stopping' }); return; }
  stopping = true;
  void (async () => {
    try {
      await stopWakeSources();
      stopGoalNotices();
      await stopOutcomeReturns();
      process.stdout.write('FIXTURE_STOPPED\n');
      res.json({ stopped: true });
    } catch (error) {
      res.status(500).json({ error: String(error) });
    } finally {
      server.closeAllConnections();
      server.close();
      process.exit(0);
    }
  })();
});

// The actual server app on a loopback listener, as the supervisor peer fixture does.
const server = createServer(app);
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address !== 'string') process.stdout.write(`FIXTURE_PORT=${address.port}\n`);
});
// Exit promptly when the test reaps this host after a test ends.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => { server.closeAllConnections(); server.close(); process.exit(0); });
}
