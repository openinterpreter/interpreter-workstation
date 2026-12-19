import { describe, expect, setSystemTime, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GoalInputRevisionGate, resumeBlockedGoalOnInput, type GoalInputResumeDeps } from './goalInputResumeRuntime';
import { GOAL_INPUT_CUSTODY_DEADLINE_MS, GOAL_INPUT_CUSTODY_MAX_ATTEMPTS, expireGoalInputCustodyRetry,
  goalInputCustodyDue, nextGoalInputCustodyRetry, type GoalInputAdmission, type GoalInputCustodyRetry, type GoalInputIntent,
  type GoalInputLedger, THREAD_INPUT_SOURCE, WakeSources, type WakeNative } from './wakeSources';
import { GoalRevisionConflictError, GoalRevisionDeferredError, GoalRevisionUnavailableError } from '../../src/lib/codex/goal-revision';
import { GoalRevisionReads } from '../../src/lib/codex/goal-revision-reads';
import { CodexAppServerClient, CodexRuntimeDisconnectedError, StdioJsonRpcTransport } from '../../src/lib/codex/app-server-client';
import { CodexService } from '../../src/lib/codex/service';
import { UsageLimitResume } from './usageLimitResume';

const THREAD = '00000000-0000-4000-8000-000000000071';
const GOAL = '00000000-0000-4000-8000-000000000072';
const TURN = '00000000-0000-4000-8000-000000000073';

function fixture(status: 'blocked' | 'paused' | 'usageLimited' | 'budgetLimited' |
  'complete' | 'active' = 'blocked') {
  const admission: GoalInputAdmission = { threadId: THREAD, sourceId: 'peer', eventId: 'input-1', turnId: TURN };
  const revision = { goalId: GOAL, status, missionRevision: 1, lifecycleRevision: 3 };
  const goal = { threadId: THREAD, status, objective: 'unreported', tokenBudget: null,
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 2 };
  const notices: string[] = [];
  const statuses: string[] = [];
  let resumes = 0;
  let reads = 0;
  let custodyReads = 0;
  let intent: GoalInputIntent | undefined;
  let retry: GoalInputCustodyRetry | undefined;
  let now = Date.parse('2026-12-03T00:00:00.000Z');
  const custodyNotices: unknown[] = [];
  const ledger: GoalInputLedger = {
    waitingForRevision: () => {},
    revisionDue: async () => true,
    revisionFailed: async () => {},
    custodyRetry: async () => {
      if (retry) retry = expireGoalInputCustodyRetry(retry, now);
      return retry && { ...retry, goal: { ...retry.goal } };
    },
    custodyFailed: async (failure, observed) => {
      retry = nextGoalInputCustodyRetry(retry, failure, observed, now);
      return { ...retry, goal: { ...retry.goal } };
    },
    custodyRead: async () => { if (!retry?.exhaustedAt) retry = undefined; },
    custodyNoticed: async () => {
      if (!retry?.exhaustedAt) throw Error('not exhausted');
      retry = { ...retry, noticedAt: retry.noticedAt ?? new Date(now).toISOString() };
    },
    lookup: async () => intent,
    reserve: async candidate => { intent = { ...candidate, phase: 'reserved' }; return 'reserved'; },
    confirm: async (_goalId, resultUpdatedAt) => {
      if (!intent) throw Error('missing reservation');
      intent = { ...intent, phase: 'confirmed', resultUpdatedAt };
    },
    reject: async () => {
      if (!intent) throw Error('missing reservation');
      intent = { ...intent, phase: 'rejected' };
    },
  };
  const boundLedger: GoalInputLedger = { ...ledger, reserve: async candidate => {
    intent = { ...candidate, phase: 'bounded' }; return 'bounded';
  } };
  const deps = {
    revisions: new GoalInputRevisionGate(() => now),
    custody: async () => { custodyReads++; return { status: 'active', lastTurnId: TURN,
      lastTurnStatus: 'inProgress', queuedSubmissionCount: 0 }; },
    read: async () => { reads++; return { goal, revision }; },
    resume: async () => { resumes++; return { goal: { ...goal, status: 'active', updatedAt: 3 },
      revision: { ...revision, status: 'active', lifecycleRevision: 4 }, continuation: 'already_running' }; },
    notice: async (_admission: GoalInputAdmission, _goal: unknown, revision: { status: string },
      reason: string, _updatedAt?: number, stoppedStatus?: string, custody?: unknown) => {
      notices.push(reason);
      statuses.push(`${revision.status}<-${stoppedStatus}`);
      if (custody) custodyNotices.push(custody);
    },
  } as unknown as GoalInputResumeDeps;
  return { admission, deps, ledger, boundLedger, notices, statuses, reads: () => reads,
    intent: () => intent, retry: () => retry, custodyNotices,
    now: () => now, advance: (ms: number) => { now += ms; },
    custodyReads: () => custodyReads, resumes: () => resumes };
}

// Real stdio send, JSON-RPC, service and consumers; no native child or reconnect.
function closingPipe() {
  const transport = new StdioJsonRpcTransport(() => { throw Error('unexpected launch'); });
  const client = new CodexAppServerClient(transport);
  const service = new CodexService(client);
  const rpc = Reflect.get(client, 'rpc');
  const writes: string[] = [], stages: string[] = [];
  const stdin = { writable: false, write(line: string) {
    const { id, method } = JSON.parse(line);
    writes.push(method);
    if (stdin.fail) throw new CodexRuntimeDisconnectedError('codex app-server stdio is not writable');
    queueMicrotask(() => rpc.receive({ jsonrpc: '2.0', id, result: { goal: null, revision: null } }));
  }, fail: false };
  Object.assign(transport, { process: { stdin } });
  Object.assign(client, { initialized: true });
  const read = (id: string) => service.getThreadGoalWithRevision(id, 3_000, Infinity, stage => stages.push(stage));
  return { stdin, service, read, stages, writes, pending: () => rpc.idToResolveMap.size };
}

test('closing stdin: no revision charge before write and no lost usage startup candidate', async () => {
  const pipe = closingPipe();
  const f = fixture();
  const deps = { ...f.deps, read: pipe.read };
  let charges = 0;
  const probe = () => deps.revisions!.read(THREAD, deps, undefined, async () => { charges++; });
  const usage = new UsageLimitResume({
    now: Date.now, candidates: async () => [THREAD], readRevision: async id => (await pipe.read(id)).revision,
    pendingInputs: () => 0, readAllowance: async () => { throw Error('unexpected allowance read'); },
    resume: async () => { throw Error('unexpected resume'); }, resumed: async () => {}, log: () => {},
  });
  await probe();
  await usage.reconcile();
  const before = { charges, pending: pipe.pending(), writes: [...pipe.writes], stages: [...pipe.stages] };
  pipe.stdin.writable = true;
  await usage.reconcile();
  await usage.reconcile();
  expect({ before, after: pipe.writes }).toEqual({
    before: { charges: 0, pending: 0, writes: [], stages: [] }, after: ['thread/goal/get'],
  });
  expect(await probe()).toEqual({ goal: null, revision: null });
  expect(pipe.writes).toEqual(['thread/goal/get', 'thread/goal/get']);
  pipe.stdin.writable = false;
  await expect(pipe.read(THREAD)).rejects.toBeInstanceOf(GoalRevisionDeferredError);
});

test('closing stdin: matching write error is ambiguous; never soften or replay a CAS', async () => {
  const pipe = closingPipe();
  const f = fixture();
  const cas = () => pipe.service.setThreadGoalWithRevision(THREAD,
    { goalId: GOAL, missionRevision: 1, lifecycleRevision: 3, status: 'blocked' }, { status: 'active' });
  await expect(cas()).rejects.toMatchObject({ category: 'mutation_unconfirmed' });
  expect(pipe.writes).toEqual([]);
  pipe.stdin.writable = true;
  pipe.stdin.fail = true;
  let charges = 0;
  await f.deps.revisions!.read(THREAD, { ...f.deps, read: pipe.read }, undefined, async () => { charges++; });
  expect(charges).toBe(1);
  expect(pipe.stages).toEqual(['revision_rpc']);
  await expect(cas()).rejects.toMatchObject({ category: 'mutation_unconfirmed' });
  expect(pipe.writes).toEqual(['thread/goal/get', 'thread/goal/set']);
  expect(pipe.pending()).toBe(0);
});

describe('blocked Goal resume on a native input receipt', () => {
  test('project reports cannot resume a Goal, even on direct deferred handoff', async () => {
    for (const eventId of ['projects-unknown-2026121412', 'projects-due-' + 'd'.repeat(64)]) {
      const f = fixture();
      expect(await resumeBlockedGoalOnInput({ ...f.admission, eventId }, f.ledger, f.deps)).toBe(true);
      expect([f.reads(), f.custodyReads(), f.resumes()]).toEqual([0, 0, 0]);
      expect(f.intent()).toBeUndefined();
    }
  });
  test.each(['confirmed', 'reserved'])('recover %s intent, not expired revision retry', async phase => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'goal-input-revision-'));
    const f = fixture();
    const receipts: string[] = [];
    const read = f.deps.read;
    let probes = 0;
    f.deps.read = async () => { probes++; throw new GoalRevisionUnavailableError(); };
    const native: WakeNative = {
      inspect: async () => ({ messages: [], clientIds: [...receipts],
        clientTurns: receipts.map(clientId => ({ clientId, turnId: TURN })) }),
      start: async (_id, _message, clientId) => {
        if (clientId) receipts.push(clientId);
        return TURN;
      },
      steer: async () => { throw Error('unexpected steer'); },
      onGoalInput: (admission, ledger) => resumeBlockedGoalOnInput(admission, ledger, f.deps),
    };
    const pass = async (first = false) => {
      const wake = new WakeSources(native, root, 30_000, { intervalMs: 0, followUpMs: 0, retryMs: 0 });
      try {
        await wake.initialize();
        if (first) {
          await wake.ingest(THREAD, THREAD_INPUT_SOURCE, 'revision-1', 'synthetic input');
          await wake.tick();
          await wake.tick();
        }
      } finally { await wake.stop(); }
      return wake.find(THREAD, THREAD_INPUT_SOURCE, 'revision-1');
    };
    try {
      const pending = { status: 'admitted', turnId: TURN, goalInputPending: true };
      expect(await pass(true)).toMatchObject(pending);
      expect(await pass()).toMatchObject(pending);
      expect(probes).toBe(1);
      expect(f.resumes()).toBe(0);
      f.deps.read = read;
      f.advance(60_000);
      setSystemTime(Date.now() + 61_000);
      const notice = f.deps.notice;
      f.deps.notice = async () => { throw Error('notice store offline'); };
      const interrupted = await pass();
      expect(interrupted).toMatchObject(pending);
      expect(interrupted?.goalInputRevisionRetry).toBeUndefined();
      const file = path.join(root, 'wake-sources.json');
      const state = JSON.parse(await readFile(file, 'utf8'));
      expect(state.goalResumeAttempts[0].phase).toBe('confirmed');
      // Recover a legacy snapshot with stale retry fields beside an intent.
      state.events[0].goalInputRevisionRetry = { attemptCount: 1,
        nextAttemptAt: Date.now(), deadlineAt: Date.now() + GOAL_INPUT_CUSTODY_DEADLINE_MS };
      if (phase === 'reserved') {
        state.goalResumeAttempts[0].phase = phase;
        delete state.goalResumeAttempts[0].resultUpdatedAt;
      }
      await writeFile(file, JSON.stringify(state));
      setSystemTime(Date.now() + GOAL_INPUT_CUSTODY_DEADLINE_MS + 1);
      f.deps.notice = notice;
      expect(await pass()).toMatchObject({ ...pending, goalInputPending: false });
      expect(await pass()).toMatchObject({ ...pending, goalInputPending: false });
      expect(receipts).toHaveLength(1);
      expect(f.reads()).toBe(1);
      expect(f.resumes()).toBe(1);
      expect(f.notices).toEqual([phase === 'confirmed' ? 'resumed_on_input' : 'resume_result_unconfirmed']);
    } finally { setSystemTime(); await rm(root, { recursive: true, force: true }); }
  });

  test.each(['custody', 'mixed'])('one reusable GET slot rotates across %s handover sweeps', async kind => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'goal-fair-'));
    const f = fixture();
    const reads = new GoalRevisionReads();
    const ids = Array.from({ length: 8 }, (_, i) => THREAD.slice(0, -2) + String(10 + i));
    const sent: string[] = [];
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    const held = Promise.all(Array.from({ length: 15 }, (_, i) => reads.run('held-' + i, Infinity, () => stalled)));
    f.deps.read = id => reads.run(id, Infinity, async () => {
      sent.push(id);
      await new Promise<void>(resolve => setImmediate(resolve));
      throw new GoalRevisionUnavailableError();
    });
    const native: WakeNative = {
      inspect: async () => { throw Error('unexpected inspect'); },
      start: async () => { throw Error('unexpected start'); },
      steer: async () => { throw Error('unexpected steer'); },
      onGoalInput: (a, ledger) => resumeBlockedGoalOnInput(a, ledger, f.deps),
    };
    try {
      setSystemTime(f.now());
      const retry = nextGoalInputCustodyRetry(undefined, 'read_failed', {
        goalId: GOAL, missionRevision: 1, lifecycleRevision: 3, goalCreatedAt: 1, goalUpdatedAt: 2,
      }, f.now());
      await writeFile(path.join(root, 'wake-sources.json'), JSON.stringify({ sources: [],
        events: ids.map((threadId, i) => ({ ...f.admission, threadId, createdAt: new Date().toISOString(),
          status: 'admitted', message: '', goalInputPending: true,
          goalInputCustodyRetry: kind === 'custody' || i % 2 ? retry : undefined })) }));
      for (let i = 0; i < ids.length; i++) {
        f.advance(61_000);
        setSystemTime(f.now());
        const wake = new WakeSources(native, root, 30_000, { intervalMs: 0, followUpMs: 0, retryMs: 0 });
        try { await wake.initialize(); } finally { await wake.stop(); }
      }
      expect(sent).toEqual(ids);
      expect(f.custodyReads() + f.resumes() + f.notices.length).toBe(0);
    } finally {
      release();
      await held;
      setSystemTime();
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each(['deadline', 'attempts'])('revision failure cohort persists to %s without replay', async bound => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'goal-backoff-'));
    const f = fixture();
    let probes = 0;
    f.deps.read = async () => { probes++; throw Error('private'); };
    const native: WakeNative = {
      inspect: async () => { throw Error('unexpected inspect'); },
      start: async () => { throw Error('unexpected start'); },
      steer: async () => { throw Error('unexpected steer'); },
      onGoalInput: (a, ledger) => resumeBlockedGoalOnInput(a, ledger, f.deps),
    };
    const pass = async () => {
      f.deps.revisions = new GoalInputRevisionGate();
      const wake = new WakeSources(native, root, 30_000, { intervalMs: 0, followUpMs: 0, retryMs: 0 });
      try { await wake.initialize(); } finally { await wake.stop(); }
      return wake.list(THREAD).events;
    };
    try {
      setSystemTime(f.now());
      await writeFile(path.join(root, 'wake-sources.json'), JSON.stringify({ sources: [],
        events: Array.from({ length: 64 }, (_, i) => ({ ...f.admission, eventId: 'id-' + i, createdAt: new Date().toISOString(),
          status: 'admitted', message: '', goalInputPending: true })) }));
      const first = await pass();
      expect(first.map(e => e.goalInputRevisionRetry?.attemptCount)).toEqual(Array(64).fill(1));
      expect(await pass()).toEqual(first);
      expect(probes).toBe(1);
      let events = first;
      for (let i = 1; i < GOAL_INPUT_CUSTODY_MAX_ATTEMPTS; i++) {
        setSystemTime(bound === 'deadline' ? f.now() + GOAL_INPUT_CUSTODY_DEADLINE_MS :
          events[0]!.goalInputRevisionRetry!.nextAttemptAt);
        events = await pass();
        if (bound === 'deadline') break;
        expect(events.map(e => e.goalInputRevisionRetry?.attemptCount)).toEqual(Array(64).fill(i + 1));
      }
      for (const event of events) {
        expect(event.goalInputPending).toBe(true);
        expect(event.goalInputRevisionRetry?.notice?.reason).toBe('resume_revision_unavailable');
      }
      expect(await pass()).toEqual(events);
      expect(probes).toBe(bound === 'deadline' ? 1 : GOAL_INPUT_CUSTODY_MAX_ATTEMPTS);
      expect(f.custodyReads() + f.resumes()).toBe(0);
      expect(JSON.stringify(events)).not.toContain('private');
    } finally { setSystemTime(); await rm(root, { recursive: true, force: true }); }
  }, 30_000);

  test('unsent contention spends neither a revision nor a custody failure and never replays a CAS', async () => {
    for (const priorCustodyFailure of [false, true]) {
      const f = fixture();
      const handoff = () => resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
      const read = f.deps.read;
      if (priorCustodyFailure) {
        const custody = f.deps.custody;
        f.deps.custody = async () => { throw Error('unavailable'); };
        expect(await handoff()).toBe(false);
        f.deps.custody = custody;
        f.advance(60_000);
      }
      const prior = structuredClone(f.retry());
      expect(Boolean(prior)).toBe(priorCustodyFailure);
      let failures = 0;
      let reads = 0;
      f.ledger.revisionFailed = async () => { failures++; };
      f.deps.read = async () => { reads++; throw new GoalRevisionDeferredError(); };
      const results = await Promise.all(Array.from({ length: 64 }, handoff));
      expect(results.every(result => !result)).toBe(true);
      expect(reads).toBe(1);
      expect(failures).toBe(0);
      expect(f.retry()).toEqual(prior);
      expect(f.intent()).toBeUndefined();
      f.deps.read = read;
      expect(await handoff()).toBe(true); // no local cooldown
      expect(await handoff()).toBe(true);
      expect(f.resumes()).toBe(1);
    }
  });

  test('an unavailable revision coalesces concurrent inputs without losing their admissions', async () => {
    const f = fixture();
    let reads = 0;
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const read = f.deps.read;
    f.deps.read = async () => {
      reads++;
      await waiting;
      throw new GoalRevisionUnavailableError();
    };
    const handoff = (eventId: string) => resumeBlockedGoalOnInput(
      { ...f.admission, eventId }, f.ledger, f.deps);
    const burst = Array.from({ length: 64 }, (_, i) => handoff('input-' + i));
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    const results = await Promise.allSettled(burst);
    expect(reads).toBe(1);
    expect(results.every(r => r.status === 'fulfilled' && !r.value)).toBe(true);
    expect(f.custodyReads()).toBe(0);
    expect(f.intent()).toBeUndefined();
    expect(f.retry()).toBeUndefined();
    expect(f.notices).toEqual([]);
    f.deps.read = read;
    expect(await handoff('input-1')).toBe(false);
    expect(f.reads()).toBe(0);
    f.advance(60_000);
    expect(await handoff('input-1')).toBe(true);
    expect(await handoff('input-1')).toBe(true);
    expect(f.reads()).toBe(1);
    expect(f.resumes()).toBe(1);
    expect(f.intent()?.phase).toBe('confirmed');
  });

  test('revision retries use a capped per-thread cooldown from failure and reset on a fresh read', async () => {
    const f = fixture('active');
    let probes = 0;
    const read = f.deps.read;
    const fail = async () => {
      probes++;
      f.advance(2_000);
      throw new GoalRevisionUnavailableError();
    };
    f.deps.read = fail;
    const run = () => resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    for (const minutes of [1, 2, 4, 8, 15, 15]) {
      const before = probes;
      expect(await run()).toBe(false);
      f.advance(minutes * 60_000 - 1);
      expect(await run()).toBe(false);
      expect(probes).toBe(before + 1);
      f.advance(1);
    }
    f.deps.read = read;
    expect(await run()).toBe(true);
    f.deps.read = fail;
    expect(await run()).toBe(false);
    f.deps.read = read;
    const other = fixture('active');
    other.deps.revisions = f.deps.revisions;
    other.admission.threadId = 'other-thread';
    await resumeBlockedGoalOnInput(other.admission, other.ledger, other.deps);
    expect(other.reads()).toBe(1);
    expect(await run()).toBe(false);
    f.advance(60_000);
    expect(await run()).toBe(true);
    expect(f.reads()).toBe(2);
  });

  test('a queued admission gets a fresh read or stays pending if the queue is too slow', async () => {
    for (const elapsed of [0, 3_000]) {
      const f = fixture('active');
      const gate = f.deps.revisions!;
      const read = f.deps.read;
      f.deps.read = async id => {
        const result = await read(id);
        f.advance(elapsed);
        return result;
      };
      const [first, second] = await Promise.all([gate.read(THREAD, f.deps), gate.read(THREAD, f.deps)]);
      expect(first).toBeDefined();
      expect(second !== undefined).toBe(elapsed === 0);
      expect(f.reads()).toBe(elapsed === 0 ? 2 : 1);
      expect(await gate.read(THREAD, f.deps)).toBeDefined();
    }
  });

  test('cooldown does not defer an existing intent or retry a mutation', async () => {
    const f = fixture();
    f.deps.read = async () => { throw new GoalRevisionUnavailableError(); };
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(false);
    await f.ledger.reserve({ goalId: GOAL, goalCreatedAt: 1, goalUpdatedAt: 2,
      missionRevision: 1, lifecycleRevision: 3 });
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(true);
    expect(f.notices).toEqual(['resume_result_unconfirmed']);
    expect(f.resumes()).toBe(0);
  });

  test('any pre-custody read exception trips the gate without relying on its name', async () => {
    const f = fixture();
    const read = f.deps.read;
    const error = Object.assign(Error('unrelated'), { name: 'GoalRevisionUnavailableError' });
    f.deps.read = async () => { throw error; };
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(false);
    f.deps.read = read;
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(false);
    f.advance(60_000);
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(true);
    expect(f.resumes()).toBe(1);
  });

  test.each(['peer', 'thread-input', 'wake-event'])('resumes once for %s input', async sourceId => {
    const f = fixture(); f.admission.sourceId = sourceId;
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.resumes()).toBe(1);
    expect(f.notices).toEqual(['resumed_on_input']);
  });

  test.each(['blocked', 'usageLimited'] as const)(
    'an outcome or Goal notice delivery neither resumes a %s Goal nor records a notice', async status => {
      // A delivered notice that resumed the receiver's Goal and told its
      // assigner would make two threads answer each other without end.
      for (const ledger of ['ledger', 'boundLedger'] as const) {
        const f = fixture(status);
        f.admission.sourceId = 'thread-input';
        f.admission.eventId = `outcome-${'a'.repeat(64)}`;
        expect(await resumeBlockedGoalOnInput(f.admission, f[ledger], f.deps)).toBe(true);
        expect(f.resumes()).toBe(0);
        expect(f.notices).toEqual([]);
        expect(f.reads()).toBe(0);
        expect(f.intent()).toBeUndefined();
      }
    });

  test('a delivery with a reservation left by an earlier release records no notice', async () => {
    const f = fixture();
    f.admission.eventId = `outcome-${'b'.repeat(64)}`;
    await f.ledger.reserve({ goalId: GOAL, goalCreatedAt: 1, goalUpdatedAt: 2, missionRevision: 1,
      lifecycleRevision: 3 });
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(true);
    expect(f.notices).toEqual([]);
    expect(f.resumes()).toBe(0);
  });

  test.each(['paused', 'budgetLimited', 'complete', 'active'] as const)(
    'does not resume a %s Goal', async status => {
      const f = fixture(status);
      await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
      expect(f.resumes()).toBe(0);
      expect(f.notices).toEqual([]);
      expect(f.custodyReads()).toBe(0);
    });

  test('reads the Goal but does not resume when its admitting turn ended or changed', async () => {
    const f = fixture();
    f.deps.custody = async () => ({ status: 'idle', lastTurnId: TURN,
      lastTurnStatus: 'completed', queuedSubmissionCount: 0 }) as never;
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.reads()).toBe(1);
    expect(f.resumes()).toBe(0);
  });

  test('an unavailable custody read on a blocked Goal leaves the hand-off pending', async () => {
    const f = fixture();
    let calls = 0;
    f.deps.custody = async () => { calls++; throw Error('native custody unavailable'); };
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(false);
    expect(calls).toBe(1);
    expect(f.reads()).toBe(1);
    expect(f.resumes()).toBe(0);
    expect(f.notices).toEqual([]);
    expect(f.retry()).toMatchObject({ attemptCount: 1, failure: 'read_failed',
      firstFailureAt: '2026-12-03T00:00:00.000Z', nextAttemptAt: '2026-12-03T00:01:00.000Z',
      deadlineAt: '2026-12-03T06:00:00.000Z', goal: { goalId: GOAL, lifecycleRevision: 3 } });
    expect(f.retry()?.exhaustedAt).toBeUndefined();
  });

  test('a bound refusal leaves the native input delivered and records its notice', async () => {
    const f = fixture();
    await resumeBlockedGoalOnInput(f.admission, f.boundLedger, f.deps);
    expect(f.resumes()).toBe(0);
    expect(f.notices).toEqual(['resume_bound_reached']);
  });

  test('a known stale CAS is rejected without an unconfirmed notice', async () => {
    const f = fixture();
    f.deps.resume = async () => { throw new GoalRevisionConflictError(); };
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.notices).toEqual([]);
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.resumes()).toBe(0);
  });

  test('an ambiguous native resume records an unconfirmed result without retrying CAS', async () => {
    const f = fixture();
    f.deps.resume = async () => { throw Error('transport unavailable'); };
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.notices).toEqual(['resume_result_unconfirmed']);
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.notices).toEqual(['resume_result_unconfirmed', 'resume_result_unconfirmed']);
  });

  test('a confirmed CAS with a failed notice retries only the notice', async () => {
    const f = fixture();
    const notice = f.deps.notice;
    f.deps.notice = async () => { throw Error('notice store full'); };
    await expect(resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps))
      .rejects.toThrow('notice store full');
    expect(f.resumes()).toBe(1);
    f.deps.notice = notice;
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.resumes()).toBe(1);
    expect(f.notices).toEqual(['resumed_on_input']);
  });

  test('a reserved pre-CAS intent after restart reports unconfirmed without native mutation', async () => {
    const f = fixture();
    await f.ledger.reserve({ goalId: GOAL, goalCreatedAt: 1, goalUpdatedAt: 2,
      missionRevision: 1, lifecycleRevision: 3 });
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.resumes()).toBe(0);
    expect(f.notices).toEqual(['resume_result_unconfirmed']);
  });
});

describe('usage-limited Goal resume on a native input receipt', () => {
  test('an input whose turn is running resumes the usage-limited Goal once, by exact revision', async () => {
    const f = fixture('usageLimited');
    let expected: unknown;
    const resume = f.deps.resume;
    f.deps.resume = async (threadId, revision) => { expected = revision; return resume(threadId, revision); };
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.resumes()).toBe(1);
    expect(expected).toEqual({ goalId: GOAL, status: 'usageLimited', missionRevision: 1, lifecycleRevision: 3 });
    expect(f.notices).toEqual(['resumed_on_input']);
    expect(f.statuses).toEqual(['active<-usageLimited']);
    expect(f.intent()?.goalStatus).toBe('usageLimited');
    // The same admission handed over again never mutates a second time.
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.resumes()).toBe(1);
  });

  test('an input whose turn already failed (still limited) does not resume', async () => {
    const f = fixture('usageLimited');
    f.deps.custody = async () => ({ status: 'systemError', lastTurnId: TURN,
      lastTurnStatus: 'failed', queuedSubmissionCount: 0 }) as never;
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.resumes()).toBe(0);
    expect(f.notices).toEqual([]);
  });

  test('the shared per-Goal bound applies and reports the usage-limited status', async () => {
    const f = fixture('usageLimited');
    await resumeBlockedGoalOnInput(f.admission, f.boundLedger, f.deps);
    expect(f.resumes()).toBe(0);
    expect(f.notices).toEqual(['resume_bound_reached']);
    expect(f.statuses).toEqual(['usageLimited<-usageLimited']);
  });

  test('a concurrent change is rejected without a retry', async () => {
    const f = fixture('usageLimited');
    f.deps.resume = async () => { throw new GoalRevisionConflictError(); };
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.intent()?.phase).toBe('rejected');
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.notices).toEqual([]);
  });
});

describe('bounded custody retry before a Goal resume on input', () => {
  const unreadable = [
    ['no saved latest turn', { status: 'active', lastTurnId: null, lastTurnStatus: null, queuedSubmissionCount: 0 }],
    ['an unknown thread status', { status: 'unknown', lastTurnId: TURN, lastTurnStatus: 'inProgress', queuedSubmissionCount: 0 }],
    ['an unknown turn status', { status: 'active', lastTurnId: TURN, lastTurnStatus: 'unknown', queuedSubmissionCount: 0 }],
    ['an empty result', undefined],
  ] as const;

  test.each(unreadable)('an unreadable custody result (%s) is retried, never resolved and never CAS', async (_name, result) => {
    const f = fixture();
    f.deps.custody = async () => result as never;
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(false);
    expect(f.resumes()).toBe(0);
    expect(f.intent()).toBeUndefined();
    expect(f.notices).toEqual([]);
    expect(f.retry()).toMatchObject({ attemptCount: 1, failure: 'unreadable' });
  });

  test('backoff is 1, 2, 4, 8, then 15 minutes', () => {
    const goal = { goalId: GOAL, goalCreatedAt: 1, goalUpdatedAt: 2, missionRevision: 1, lifecycleRevision: 3 };
    let at = Date.parse('2026-12-03T00:00:00.000Z');
    let record: GoalInputCustodyRetry | undefined;
    const delays: number[] = [];
    for (let attempt = 1; attempt < GOAL_INPUT_CUSTODY_MAX_ATTEMPTS; attempt++) {
      record = nextGoalInputCustodyRetry(record, 'read_failed', goal, at);
      expect(record.attemptCount).toBe(attempt);
      expect(record.exhaustedAt).toBeUndefined();
      const next = Date.parse(record.nextAttemptAt);
      delays.push((next - at) / 60_000);
      expect(goalInputCustodyDue(record, next - 1)).toBe(false);
      expect(goalInputCustodyDue(record, next)).toBe(true);
      at = next;
    }
    expect(delays).toEqual([1, 2, 4, 8, 15, 15, 15, 15, 15, 15, 15]);
    expect(record?.firstFailureAt).toBe('2026-12-03T00:00:00.000Z');
    expect(record?.deadlineAt).toBe('2026-12-03T06:00:00.000Z');
    record = nextGoalInputCustodyRetry(record, 'read_failed', goal, at);
    expect(record.attemptCount).toBe(GOAL_INPUT_CUSTODY_MAX_ATTEMPTS);
    expect(record.exhaustedAt).toBeDefined();
    // Exhausted is frozen: a later failure changes nothing.
    expect(nextGoalInputCustodyRetry(record, 'unreadable', { ...goal, goalUpdatedAt: 9 }, at + 1)).toBe(record);
    expect(goalInputCustodyDue(record, at)).toBe(true);
    expect(goalInputCustodyDue({ ...record, noticedAt: record.exhaustedAt }, at + 10 ** 9)).toBe(false);
  });

  test('the deadline ends the retry before the attempt bound', () => {
    const goal = { goalId: GOAL, goalCreatedAt: 1, goalUpdatedAt: 2, missionRevision: 1, lifecycleRevision: 3 };
    const start = Date.parse('2026-12-03T00:00:00.000Z');
    const first = nextGoalInputCustodyRetry(undefined, 'read_failed', goal, start);
    const late = nextGoalInputCustodyRetry(first, 'read_failed', goal, start + GOAL_INPUT_CUSTODY_DEADLINE_MS);
    expect(late.attemptCount).toBe(2);
    expect(late.exhaustedAt).toBe('2026-12-03T06:00:00.000Z');
  });

  test.each(['read_failed', 'unreadable'] as const)(
    'exhaustion after %s sends exactly one terminal notice and never resumes', async failure => {
      const f = fixture();
      let custodyReads = 0;
      f.deps.custody = async () => {
        custodyReads++;
        if (failure === 'read_failed') throw Error('native custody unavailable');
        return { status: 'active', lastTurnId: null, lastTurnStatus: null, queuedSubmissionCount: 0 } as never;
      };
      for (let pass = 0; pass < 6 * 60; pass++) {
        if (goalInputCustodyDue(f.retry(), f.now())) {
          expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(false);
        }
        f.advance(60_000);
      }
      expect(custodyReads).toBe(GOAL_INPUT_CUSTODY_MAX_ATTEMPTS);
      expect(f.resumes()).toBe(0);
      expect(f.intent()).toBeUndefined();
      expect(f.notices).toEqual(['resume_custody_unknown']);
      expect(f.statuses).toEqual(['blocked<-blocked']);
      expect(f.custodyNotices).toEqual([{ failure, attempts: GOAL_INPUT_CUSTODY_MAX_ATTEMPTS }]);
      expect(f.retry()?.noticedAt).toBeDefined();
      // Even when handed over again, nothing more is read, resumed or noticed.
      expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(false);
      expect(custodyReads).toBe(GOAL_INPUT_CUSTODY_MAX_ATTEMPTS);
      expect(f.reads()).toBe(GOAL_INPUT_CUSTODY_MAX_ATTEMPTS);
      expect(f.notices).toEqual(['resume_custody_unknown']);
    });

  test.each(['queued', 'probing'])('custody deadline expires while %s for a revision', async phase => {
    const f = fixture();
    const frozen = { goalId: GOAL, goalCreatedAt: 1, goalUpdatedAt: 2,
      missionRevision: 1, lifecycleRevision: 3, goalStatus: 'usageLimited' as const };
    await f.ledger.custodyFailed('unreadable', frozen);
    f.advance(GOAL_INPUT_CUSTODY_DEADLINE_MS - 500);
    expect(goalInputCustodyDue(f.retry(), f.now())).toBe(true);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const read = f.deps.read;
    f.deps.read = async id => {
      const observed = await read(id);
      await wait;
      return observed;
    };
    // A different admission occupies the same thread's gate in the queued case.
    const first = phase === 'queued' ? f.deps.revisions!.read(THREAD, f.deps) : undefined;
    const pending = resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(f.reads()).toBe(1);
    f.advance(1_000);
    release();
    if (first) expect(await first).toBeDefined();
    expect(await pending).toBe(false);
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(false);
    expect(f.reads()).toBe(1);
    expect(f.custodyReads()).toBe(0);
    expect(f.resumes()).toBe(0);
    expect(f.intent()).toBeUndefined();
    expect(f.retry()?.exhaustedAt).toBeDefined();
    expect(f.retry()?.noticedAt).toBeDefined();
    expect(f.retry()?.goal).toEqual(frozen);
    expect(f.notices).toEqual(['resume_custody_unknown']);
    expect(f.statuses).toEqual(['usageLimited<-usageLimited']);
    expect(f.custodyNotices).toEqual([{ failure: 'unreadable', attempts: 1 }]);
  });

  test('a pass after the deadline sends the one notice without a custody read', async () => {
    const f = fixture();
    let custodyReads = 0;
    f.deps.custody = async () => { custodyReads++; throw Error('native custody unavailable'); };
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(custodyReads).toBe(1);
    f.advance(GOAL_INPUT_CUSTODY_DEADLINE_MS);
    f.deps.custody = async () => { custodyReads++; return { status: 'active', lastTurnId: TURN,
      lastTurnStatus: 'inProgress', queuedSubmissionCount: 0 } as never; };
    expect(goalInputCustodyDue(f.retry(), f.now())).toBe(true);
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(false);
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(false);
    expect(custodyReads).toBe(1);
    expect(f.resumes()).toBe(0);
    expect(f.notices).toEqual(['resume_custody_unknown']);
    expect(f.custodyNotices).toEqual([{ failure: 'read_failed', attempts: 1 }]);
  });

  test('a notice that failed after exhaustion is retried without a native read', async () => {
    const f = fixture();
    let custodyReads = 0;
    f.deps.custody = async () => { custodyReads++; throw Error('native custody unavailable'); };
    for (let attempt = 1; attempt < GOAL_INPUT_CUSTODY_MAX_ATTEMPTS; attempt++) {
      await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
      f.advance(15 * 60_000);
    }
    const notice = f.deps.notice;
    f.deps.notice = async () => { throw Error('notice store full'); };
    await expect(resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).rejects.toThrow('notice store full');
    expect(f.retry()?.exhaustedAt).toBeDefined();
    expect(f.retry()?.noticedAt).toBeUndefined();
    f.deps.notice = notice;
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(false);
    expect(custodyReads).toBe(GOAL_INPUT_CUSTODY_MAX_ATTEMPTS);
    expect(f.notices).toEqual(['resume_custody_unknown']);
    expect(f.retry()?.noticedAt).toBeDefined();
  });

  test('a readable custody after failures clears the retry and resumes once', async () => {
    const f = fixture();
    const custody = f.deps.custody;
    f.deps.custody = async () => { throw Error('native custody unavailable'); };
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    f.advance(60_000);
    f.deps.custody = async () => ({ status: 'active', lastTurnId: null, lastTurnStatus: null,
      queuedSubmissionCount: 0 }) as never;
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    expect(f.retry()).toMatchObject({ attemptCount: 2, failure: 'unreadable' });
    expect(f.resumes()).toBe(0);
    f.advance(2 * 60_000);
    f.deps.custody = custody;
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(true);
    expect(f.retry()).toBeUndefined();
    expect(f.resumes()).toBe(1);
    expect(f.notices).toEqual(['resumed_on_input']);
  });

  test('a readable custody showing the turn ended clears the retry without a resume', async () => {
    const f = fixture();
    f.deps.custody = async () => { throw Error('native custody unavailable'); };
    await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps);
    f.deps.custody = async () => ({ status: 'idle', lastTurnId: TURN, lastTurnStatus: 'completed',
      queuedSubmissionCount: 0 }) as never;
    expect(await resumeBlockedGoalOnInput(f.admission, f.ledger, f.deps)).toBe(true);
    expect(f.retry()).toBeUndefined();
    expect(f.resumes()).toBe(0);
    expect(f.notices).toEqual([]);
  });
});
