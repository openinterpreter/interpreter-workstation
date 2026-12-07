// Goal notices between two Workstation hosts, end to end: a worker host and a
// caller host, each the actual standalone server with its own home and stores
// (wake sources, outcome returns, Goal assigners), joined by the configured
// outcome-return command through a thin relay that applies the peer route's
// grant contract and submits to the caller's real thread-input endpoint. Only
// the native runtime (model turns, Goal reads, notifications) is faked.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WORKER_THREAD = '00000000-0000-4000-8000-0000000000a1';
const WORKER_THREAD_2 = '00000000-0000-4000-8000-0000000000a2';
const ORIGINAL = '00000000-0000-4000-8000-0000000000c1';
const SECOND = '00000000-0000-4000-8000-0000000000c2';
const UNGRANTED = '00000000-0000-4000-8000-0000000000c3';
/** A Goal created before any release could bind an assigner. */
const OLD_GOAL = 1_700_000_000;
const OLD_GOAL_ID = '11111111-2222-4333-8444-0000000000b0';
const WAKE_TOKEN = 'fixture-wake-token-0123456789abcdef';

type Host = { base: string; home: string; child: Bun.Subprocess; log: string };
type Relayed = { id: string; kind: string; to: { computer: string; thread: string };
  goal?: { status: string; reason: string }; decision: string };
type NativeInput = { threadId: string; turnId: string; clientId: string | null; message: string };

// Every host process and temporary directory is tracked here and released in
// afterEach, also when an assertion or a timeout ends a test early. Host
// output goes to files, never to pipes this process must drain, so no
// unread pipe or inherited descriptor can keep a test or the runner alive.
const children = new Set<Bun.Subprocess>();
const dirs: string[] = [];
const STARTUP_MS = 150_000;
const TEST_MS = 420_000;
/** The step in progress, named by the suite watchdog if the suite outlives its bound. */
let currentStep = 'none';
const watchdog = setTimeout(() => {
  console.error(`[goal-cross-host] suite watchdog: still running after 20 minutes in step "${currentStep}"`);
  for (const child of children) child.kill('SIGKILL');
  process.exit(1);
}, 20 * 60_000);
watchdog.unref?.();

async function reap(child: Bun.Subprocess) {
  children.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return;
  // Descendants first (the host may have spawned a delivery command).
  Bun.spawnSync(['pkill', '-KILL', '-P', String(child.pid)]);
  child.kill('SIGTERM');
  if (await Promise.race([child.exited.then(() => true), Bun.sleep(3_000).then(() => false)])) return;
  child.kill('SIGKILL');
  if (!await Promise.race([child.exited.then(() => true), Bun.sleep(5_000).then(() => false)])) {
    throw Error(`host process ${child.pid} did not exit after SIGKILL`);
  }
}
afterEach(async () => {
  try { for (const child of [...children]) await reap(child); }
  finally { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); }
});

async function start(home: string, threads: string[], env: Record<string, string> = {}): Promise<Host> {
  currentStep = `start host ${home}`;
  const log = join(home, `host-${Date.now()}.log`);
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '__tests__', 'goalNoticeHost.fixture.ts')], {
    cwd: join(import.meta.dir, '..'), stdin: 'ignore', stdout: Bun.file(log), stderr: Bun.file(`${log}.err`),
    // Every location a host keeps state in is its own: the unit-test runner
    // exports one shared INTERPRETER_USER_DATA_DIR, which two hosts must not share.
    env: { ...process.env, HOME: home, USERPROFILE: home, INTERPRETER_HOME: home,
      INTERPRETER_USER_DATA_DIR: join(home, 'interpreter-user-data'), NODE_ENV: 'test',
      FIXTURE_THREADS: JSON.stringify(threads), WORKSTATION_WAKE_TOKEN: WAKE_TOKEN,
      WORKSTATION_OUTCOME_RETURN_COMMAND: '', INTERPRETER_WORKSTATION_RENDERER_DIR: home,
      INTERPRETER_DISABLE_FILE_WATCHER: '1', ...env },
  });
  children.add(child);
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline && child.exitCode === null) {
    const match = (existsSync(log) ? readFileSync(log, 'utf8') : '').match(/FIXTURE_PORT=(\d+)/);
    if (match) return { base: `http://127.0.0.1:${match[1]}`, home, child, log };
    await Bun.sleep(100);
  }
  await reap(child);
  const tail = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').slice(-1500) : '';
  throw Error(`step "start host ${home}" failed (exit ${child.exitCode}): ${tail(log)} ${tail(`${log}.err`)}`);
}

/** Bound on an orderly stop: the host's stores wait for an outstanding turn
 * read (RECONCILE_TIMEOUT_MS, 10 s in outcomeReturns.ts) and then their
 * fsynced writes (well under a second each); 10 s + 5 s of writes, doubled
 * for a contended CI runner, is 30 s. */
const STOP_MS = 30_000;

/** Stop a host the way the standalone server shuts down: its durable stores
 * settle their in-flight writes before it exits (the fixture's stop route). A
 * host that does not stop in order fails the test rather than being killed,
 * since a killed host can lose a write the test has already seen listed. */
async function stop(host: Host) {
  currentStep = `orderly stop of ${host.home}`;
  children.delete(host.child);
  // The host closes the connection as it exits; the exit and its log line are the answer.
  await fetch(`${host.base}/fixture/stop`, { method: 'POST' }).catch(() => null);
  const exited = await Promise.race([host.child.exited.then(() => true), Bun.sleep(STOP_MS).then(() => false)]);
  const output = existsSync(host.log) ? readFileSync(host.log, 'utf8') : '';
  if (!exited || host.child.exitCode !== 0 || !output.includes('FIXTURE_STOPPED')) {
    children.add(host.child);
    const err = existsSync(`${host.log}.err`) ? readFileSync(`${host.log}.err`, 'utf8').slice(-1500) : '';
    throw Error(`step "orderly stop of ${host.home}" failed: exited=${exited} exit=${host.child.exitCode} ` +
      `stopped=${output.includes('FIXTURE_STOPPED')} ${err}`);
  }
}

/** The worker's Goal notices as stored on disk, which is what a restarted host loads. */
function storedGoalEntries(home: string, thread = WORKER_THREAD) {
  const found = Bun.spawnSync(['find', home, '-name', 'outcome-returns-2.json']).stdout.toString()
    .trim().split('\n').filter(Boolean);
  if (found.length !== 1) return [];
  const state = JSON.parse(readFileSync(found[0]!, 'utf8')) as
    { entries: Array<{ kind?: string; threadId: string; status: string }> };
  return state.entries.filter(entry => entry.kind === 'goal' && entry.threadId === thread);
}

/** Poll until `done`; a timeout fails loudly with the step's name, its last
 * value and, from `context`, the other state that explains it. */
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, step: string, ms = 45_000,
  context?: () => Promise<unknown>): Promise<T> {
  currentStep = step;
  const started = Date.now();
  const deadline = started + ms;
  let value = await read();
  while (!done(value)) {
    if (Date.now() > deadline) {
      const extra = context ? ` context: ${JSON.stringify(await context().catch(String)).slice(0, 2500)}` : '';
      throw Error(`step "${step}" timed out after ${Date.now() - started} ms; last value: ` +
        `${JSON.stringify(value).slice(0, 1500)}${extra}`);
    }
    await Bun.sleep(100);
    value = await read();
  }
  return value;
}

const json = async <T>(response: Promise<Response>): Promise<T> => (await response).json() as Promise<T>;
const post = (host: Host, route: string, body: unknown) => fetch(`${host.base}${route}`,
  { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** Two hosts and the relay between them. `command: false` starts the worker
 * without a delivery command (it records, but nothing can be delivered). */
async function cluster(options: { duplicate?: boolean; command?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'goal-cross-host-'));
  dirs.push(root);
  const workerHome = join(root, 'worker');
  const callerHome = join(root, 'caller');
  for (const dir of [workerHome, callerHome]) mkdirSync(dir);
  const relayLog = join(root, 'relay.jsonl');
  const relayConfig = join(root, 'relay.json');
  const caller = await start(callerHome, [ORIGINAL, SECOND, UNGRANTED]);
  const workerEnv = (command: boolean) => ({ RELAY_CONFIG: relayConfig,
    WORKSTATION_OUTCOME_RETURN_COMMAND: command ? JSON.stringify([process.execPath,
      join(import.meta.dir, '__tests__', 'goalNoticeRelay.fixture.ts')]) : '' });
  const worker = { host: await start(workerHome, [WORKER_THREAD, WORKER_THREAD_2], workerEnv(options.command ?? true)) };
  writeFileSync(relayConfig, JSON.stringify({ from: 'worker-host', log: relayLog, wakeToken: WAKE_TOKEN,
    duplicate: options.duplicate ?? false,
    hosts: { 'caller-host': { base: caller.base, workspace: callerHome } },
    // The worker host's message grant: two of the caller's threads, not the third.
    grants: [['caller-host', ORIGINAL], ['caller-host', SECOND]] }));
  const custody = (host: Host, thread: string, id: string) => json<{ status?: string; turnId?: string }>(
    fetch(`${host.base}/api/agent/threads/${thread}/submissions/${id}/custody`,
      { headers: { authorization: `Bearer ${WAKE_TOKEN}` } }));
  return {
    caller, worker,
    /** A sender on the caller host hands work to the worker thread; resolves with the admitting turn. */
    async assign(from: string, id: string, workerThread = WORKER_THREAD): Promise<string> {
      const response = await post(worker.host, '/api/agent/tasks', { threadId: workerThread, mode: 'headless',
        message: 'Do the assigned work.', workspace: workerHome, clientUserMessageId: id,
        sender: { computer: 'caller-host', thread: from } });
      expect(response.status).toBe(202);
      const admitted = await until(() => custody(worker.host, workerThread, id),
        value => value.status === 'admitted' && !!value.turnId, `admission of ${id}`);
      // Its outcome watch is on disk before the next step.
      await until(() => json<{ entries: Array<{ turnId?: string }> }>(fetch(`${worker.host.base}/api/agent/outcome-returns`)),
        value => value.entries.some(entry => entry.turnId === admitted.turnId), `watch of ${id}`);
      return admitted.turnId!;
    },
    goal: async (status: string, turnId: string | null = null, withGoalId = true, workerThread = WORKER_THREAD,
      createdAt?: number, goalId?: string) => {
      expect((await post(worker.host, '/fixture/goal', { threadId: workerThread, status, turnId, withGoalId,
        ...(createdAt !== undefined && { createdAt }), ...(goalId && { goalId }) })).status)
        .toBe(200);
    },
    turnEnded: async (turnId: string, status: string) => {
      expect((await post(worker.host, '/fixture/turn-ended', { threadId: WORKER_THREAD, turnId, status })).status)
        .toBe(200);
    },
    goalEntries: async (workerThread = WORKER_THREAD) => (await json<{ entries: Array<{ kind?: string; threadId: string;
      status: string; goal?: { status: string;
      reason: string }; sender?: { computer: string; thread?: string }; unrouted?: string }> }>(
      fetch(`${worker.host.base}/api/agent/outcome-returns`))).entries
      .filter(entry => entry.kind === 'goal' && entry.threadId === workerThread),
    /** Goal notices admitted as native input on the caller host, per caller thread. */
    goalInputs: async () => (await json<NativeInput[]>(fetch(`${caller.base}/fixture/native-inputs`)))
      .filter(input => input.message.includes('[Notice: goal]')),
    relayed: (): Relayed[] => existsSync(relayLog)
      ? readFileSync(relayLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [],
    restartWorker: async (command = true) => {
      await stop(worker.host);
      worker.host = await start(workerHome, [WORKER_THREAD, WORKER_THREAD_2], workerEnv(command));
    },
    storedGoalEntries: () => storedGoalEntries(workerHome),
    /** Replace the worker's assigner records while it is stopped, as an earlier release left them. */
    seedAssigners: async (records: unknown[]) => {
      await stop(worker.host);
      const found = Bun.spawnSync(['find', workerHome, '-name', 'outcome-returns-2.json']).stdout.toString()
        .trim().split('\n').filter(Boolean);
      expect(found).toHaveLength(1);
      const state = JSON.parse(readFileSync(found[0]!, 'utf8'));
      writeFileSync(found[0]!, JSON.stringify({ ...state, goalAssigners: records }));
      worker.host = await start(workerHome, [WORKER_THREAD, WORKER_THREAD_2], workerEnv(true));
    },
  };
}

/** Wait until `count` Goal notices are delivered and admitted on the caller. */
async function delivered(c: Awaited<ReturnType<typeof cluster>>, count: number) {
  // On a timeout: the worker's notices as listed and as stored, what the relay
  // was asked to deliver, and what the caller admitted.
  const context = async () => ({ stored: c.storedGoalEntries(), relayed: c.relayed(),
    admitted: (await c.goalInputs()).map(input => input.threadId) });
  await until(c.goalEntries, entries => entries.filter(entry => entry.status === 'delivered').length >= count,
    `${count} delivered Goal notices`, undefined, context);
  return until(c.goalInputs, inputs => inputs.length >= count, `${count} admitted Goal notices`, undefined, context);
}

describe('Goal notices between two hosts', () => {
  test('(a) two distinct senders: blocked (turn_error), active and complete go to the original assigner only', async () => {
    const c = await cluster();
    const first = await c.assign(ORIGINAL, 'assign-original-1');
    // The Goal is created in the original assigner's turn.
    await c.goal('active', first);
    const second = await c.assign(SECOND, 'assign-second-1');
    // The turn of the second sender fails and the runtime blocks the Goal.
    await c.turnEnded(second, 'failed');
    await c.goal('blocked', second);
    let inputs = await delivered(c, 1);
    // An interrupted turn produces no Goal notice: the Goal status did not change.
    await c.turnEnded(second, 'interrupted');
    await c.goal('active', second);
    // Each change settles before the next, or only the last would be told.
    await delivered(c, 2);
    await c.goal('complete', second);
    inputs = await delivered(c, 3);
    const entries = await c.goalEntries();
    expect(entries.map(entry => [entry.goal?.status, entry.goal?.reason, entry.status, entry.sender?.thread])).toEqual([
      ['blocked', 'turn_error', 'delivered', ORIGINAL],
      ['active', 'changed_during_turn', 'delivered', ORIGINAL],
      ['complete', 'changed_during_turn', 'delivered', ORIGINAL]]);
    // Each was admitted on the caller host as a native input of the original
    // assigner's thread, under its own delivery ID, and never on the other.
    expect(inputs.map(input => input.threadId)).toEqual([ORIGINAL, ORIGINAL, ORIGINAL]);
    expect(new Set(inputs.map(input => input.clientId)).size).toBe(3);
    expect(c.relayed().filter(item => item.kind === 'goal').map(item => [item.to.thread, item.decision]))
      .toEqual([[ORIGINAL, 'admitted'], [ORIGINAL, 'admitted'], [ORIGINAL, 'admitted']]);
  }, TEST_MS);

  test('(b) an assigner bound before Goal IDs is kept when the Goal is seen with its ID', async () => {
    const c = await cluster();
    await c.assign(ORIGINAL, 'assign-original-2');
    // A long-lived Goal, created before Goal IDs were stored, legacy-bound to its original assigner.
    await c.seedAssigners([{ threadId: WORKER_THREAD, goalCreatedAt: OLD_GOAL,
      sender: { computer: 'caller-host', thread: ORIGINAL }, source: 'turn' }]);
    const second = await c.assign(SECOND, 'assign-second-2');
    await c.goal('blocked', second, true, WORKER_THREAD, OLD_GOAL);
    const inputs = await delivered(c, 1);
    expect(inputs.map(input => input.threadId)).toEqual([ORIGINAL]);
    expect((await c.goalEntries()).map(entry => [entry.status, entry.sender?.thread]))
      .toEqual([['delivered', ORIGINAL]]);
  }, TEST_MS);

  test('(g) an ID record bound later to another sender is repaired to the original assigner', async () => {
    const c = await cluster();
    await c.assign(ORIGINAL, 'assign-original-7');
    const second = await c.assign(SECOND, 'assign-second-7');
    // The live 01a1d5cf shape: the legacy record names the original assigner,
    // the ID record was later bound to the second sender.
    await c.seedAssigners([
      { threadId: WORKER_THREAD, goalCreatedAt: OLD_GOAL, sender: { computer: 'caller-host', thread: ORIGINAL },
        source: 'sole_sender' },
      { threadId: WORKER_THREAD, goalCreatedAt: OLD_GOAL, goalId: OLD_GOAL_ID,
        sender: { computer: 'caller-host', thread: SECOND }, source: 'sole_sender' }]);
    await c.goal('blocked', second, true, WORKER_THREAD, OLD_GOAL, OLD_GOAL_ID);
    const inputs = await delivered(c, 1);
    expect(inputs.map(input => input.threadId)).toEqual([ORIGINAL]);
    expect(c.relayed().filter(item => item.kind === 'goal').map(item => item.to.thread)).toEqual([ORIGINAL]);
  }, TEST_MS);

  test('(c) a notice recorded before a restart is delivered once after it', async () => {
    const c = await cluster({ command: false });
    const first = await c.assign(ORIGINAL, 'assign-original-3');
    await c.goal('active', first);
    await c.goal('blocked');
    await until(c.goalEntries, entries => entries.length === 1, 'the recorded notice');
    expect((await c.goalEntries())[0]).toMatchObject({ status: 'pending', sender: { thread: ORIGINAL } });
    expect(await c.goalInputs()).toEqual([]);
    // The listing shows the notice before its write has reached disk; the
    // restart is what is under test, so it starts from the stored notice.
    await until(async () => c.storedGoalEntries(), entries => entries.length === 1, 'the stored notice');
    await c.restartWorker(true);
    const inputs = await delivered(c, 1);
    // A little longer: a second delivery would have been made by now.
    await Bun.sleep(6_000);
    expect(await c.goalInputs()).toEqual(inputs);
    expect(c.relayed().filter(item => item.kind === 'goal')).toHaveLength(1);
  }, TEST_MS);

  test('(d) a repeated delivery of one notice is admitted once on the caller', async () => {
    const c = await cluster({ duplicate: true });
    const first = await c.assign(ORIGINAL, 'assign-original-4');
    await c.goal('active', first);
    await c.goal('blocked');
    const inputs = await delivered(c, 1);
    await Bun.sleep(1_000);
    expect(await c.goalInputs()).toEqual(inputs);
    expect(inputs).toHaveLength(1);
    // That one input is the caller's custody record of the delivery ID the relay used twice.
    const id = `outcome-${c.relayed().find(item => item.kind === 'goal')!.id}`;
    expect(await json(fetch(`${c.caller.base}/api/agent/threads/${ORIGINAL}/submissions/${id}/custody`,
      { headers: { authorization: `Bearer ${WAKE_TOKEN}` } }))).toMatchObject({ status: 'admitted',
      turnId: inputs[0]!.turnId });
  }, TEST_MS);

  test('(e) an unresolved assigner or an ungranted recipient receives nothing; the notices stay listed', async () => {
    const c = await cluster();
    await c.assign(ORIGINAL, 'assign-original-5');
    await c.assign(SECOND, 'assign-second-5');
    // Observed outside any turn, with two senders: the assigner is unresolved.
    await c.goal('active');
    await c.goal('usageLimited');
    await until(c.goalEntries, entries => entries.length >= 1, 'the usage-limit notice');
    await c.goal('blocked');
    const entries = await until(c.goalEntries, value => value.length >= 2, 'the blocked notice');
    expect(entries.map(entry => [entry.goal?.status, entry.status, entry.unrouted]))
      .toEqual([['usageLimited', 'unrouted', 'ambiguous_assigner'], ['blocked', 'unrouted', 'ambiguous_assigner']]);
    // Nothing reached the relay, and nothing was admitted on any caller thread.
    await Bun.sleep(6_000);
    expect(c.relayed().filter(item => item.kind === 'goal')).toEqual([]);
    expect(await c.goalInputs()).toEqual([]);

    // A Goal on a second worker thread, bound to a sender the worker host has
    // no grant for: the relay refuses it, nothing is admitted, and the notice
    // stays undelivered.
    const ungranted = await c.assign(UNGRANTED, 'assign-ungranted-5', WORKER_THREAD_2);
    await c.goal('active', ungranted, true, WORKER_THREAD_2);
    await c.goal('blocked', ungranted, true, WORKER_THREAD_2);
    await until(async () => c.relayed(), value => value.some(item => item.kind === 'goal'), 'the refused delivery');
    expect(c.relayed().filter(item => item.kind === 'goal').map(item => [item.to.thread, item.decision]))
      .toEqual([[UNGRANTED, 'denied']]);
    expect(await c.goalInputs()).toEqual([]);
    expect((await c.goalEntries(WORKER_THREAD_2)).map(entry => [entry.status, entry.sender?.thread]))
      .toEqual([['pending', UNGRANTED]]);
  }, TEST_MS);

  test('(f) a legacy record that cannot be shown to be this Goal\'s is not used: unrouted, listed, nothing sent', async () => {
    const c = await cluster();
    const first = await c.assign(ORIGINAL, 'assign-original-6');
    // A Goal created now (after assigners existed), bound by a runtime without Goal IDs.
    await c.goal('active', first, false);
    await Bun.sleep(1_000);
    await c.restartWorker();
    const second = await c.assign(SECOND, 'assign-second-6');
    await c.goal('blocked', second);
    const entries = await until(c.goalEntries, value => value.length >= 1, 'the blocked notice');
    expect(entries.map(entry => [entry.goal?.status, entry.status, entry.unrouted]))
      .toEqual([['blocked', 'unrouted', 'ambiguous_assigner']]);
    await Bun.sleep(6_000);
    expect(c.relayed().filter(item => item.kind === 'goal')).toEqual([]);
    expect(await c.goalInputs()).toEqual([]);
  }, TEST_MS);
});
