import { afterEach, beforeEach, describe, test } from 'bun:test';
import assert from 'node:assert/strict';
import { CodexService, ColdCallerUnloadUnconfirmed, setUnloadedThreadCarrierProvider, type CodexClient } from './service';
import { GoalRevisionConflictError } from './goal-revision';

const threadId = '00000000-0000-4000-8000-000000000077';
const goalId = '00000000-0000-4000-8000-000000000088';
const cwd = '/workspace/goal-thread';
const blocked = { goalId, status: 'blocked' as const, missionRevision: 2, lifecycleRevision: 3 };
const goal = { threadId, objective: 'Mission', status: 'active' as const, tokenBudget: null,
  tokensUsed: 4, timeUsedSeconds: 2, createdAt: 1, updatedAt: 2 };
const resumed = { ...blocked, status: 'active' as const, lifecycleRevision: 4 };

type ThreadState = 'notLoaded' | 'idle' | 'active' | 'systemError';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

/** A native runtime seam: ordered calls, a thread load state, and the
 * outcome of a Goal CAS and of a thread resume. */
function runtime(options: { state?: ThreadState | 'unreadable'; cas?: 'ok' | 'conflict';
  resume?: 'ok' | 'fail' | 'wrong-id' | 'pre-send'; beforeThreadRead?: () => Promise<void>;
  replaceDuringResume?: boolean;
  beforeLoadedList?: () => Promise<void>; unsubscribe?: 'ok' | 'lost' | 'pre-send' | 'replaced';
  disconnected?: boolean } = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  let state = options.state ?? 'notLoaded';
  let generation = 2;
  const client = {
    subscribe: () => () => {},
    configRead: async () => ({ config: {}, origins: {}, layers: null }),
    connectedRuntimeGeneration: () => options.disconnected ? undefined : generation,
    threadGoalRevisionSet: async (params: unknown) => {
      calls.push(['goal/set', params]);
      if (options.cas === 'conflict') throw { code: -32009, message: 'stale' };
      return { goal, revision: resumed };
    },
    threadRead: async (params: unknown) => {
      calls.push(['thread/read', params]);
      await options.beforeThreadRead?.();
      if (state === 'unreadable') throw Error('PRIVATE runtime detail');
      return { thread: { id: threadId, cwd, turns: [], status: state === 'active'
        ? { type: 'active', activeFlags: [] } : { type: state } } };
    },
    threadLoadedList: async () => {
      calls.push(['thread/loaded/list']);
      await options.beforeLoadedList?.();
      return { data: state === 'idle' ? [threadId] : [], nextCursor: null };
    },
    threadTurnsList: async () => ({ data: [], nextCursor: null }),
    threadQueueList: async () => ({ data: [], nextCursor: null }),
    startTurn: async (_params: unknown, expectedGeneration?: number) => {
      assert.equal(expectedGeneration, 2);
      if (expectedGeneration !== generation) throw Error('Original native connection changed before turn/start');
      calls.push(['turn/start']);
      throw Error('Unexpected synthetic turn dispatch');
    },
    threadUnsubscribe: async (params: unknown, requested: number, beforeDispatch: () => void) => {
      assert.equal(requested, generation);
      if (options.unsubscribe === 'pre-send') throw Error('Native request not sent');
      beforeDispatch();
      calls.push(['thread/unsubscribe', params]);
      state = 'notLoaded';
      if (options.unsubscribe === 'lost') throw Error('Response lost');
      if (options.unsubscribe === 'replaced') generation++;
      return { status: 'unsubscribed' };
    },
    resumeThread: async (id: string, _provider: unknown, _model: unknown, resumeCwd: unknown,
      config: unknown, _base: unknown, _developer: unknown, _roots: unknown,
      dispatch?: { generation: number; beforeDispatch(): void }) => {
      if (options.replaceDuringResume) {
        assert.equal(dispatch?.generation, generation);
        generation++;
        throw Error('Original native connection changed before thread/resume');
      }
      if (dispatch) {
        assert.equal(dispatch.generation, generation);
        if (options.resume === 'pre-send') throw Error('Native resume not sent');
        dispatch.beforeDispatch();
      }
      calls.push(['thread/resume', id, resumeCwd, config]);
      if (options.resume === 'fail') throw { code: -32603, message: 'PRIVATE resume failure' };
      if (options.resume === 'wrong-id') return 'wrong-thread';
      return id;
    },
  } as unknown as CodexClient;
  return { service: new CodexService(client), calls, replaceConnection: () => { generation++; } };
}

let restoreCarrier: () => void;
const logged: string[] = [];
const originalWarn = console.warn;
const originalInfo = console.info;
beforeEach(() => {
  // No caller carrier: the resume is the ordinary saved-thread resume.
  restoreCarrier = setUnloadedThreadCarrierProvider(null);
  logged.length = 0;
  console.warn = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  console.info = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
});
afterEach(() => {
  restoreCarrier();
  console.warn = originalWarn;
  console.info = originalInfo;
});

describe('Goal resume continuation', () => {
  const coldPolicy = { mcp_servers: {}, shell_environment_policy: { inherit: 'none' } };
  test('disconnected custody refuses a silent initial read without resume or another Goal CAS', async () => {
    const { service, calls } = runtime({
      disconnected: true, beforeThreadRead: () => new Promise<void>(() => {}),
    });
    await assert.rejects(service.startExistingThreadTurn(threadId, 'input'),
      { code: 'CARRIER_CUSTODY_READ_FAILED' });
    assert.deepEqual(calls, []);
    assert.deepEqual(await service.resumeThreadGoalWithRevision(threadId, blocked),
      { goal, revision: resumed, continuation: 'not_started' });
    assert.deepEqual(calls.map(call => call[0]), ['goal/set']);
  }, 1_000);

  test('ordinary loaded and callerless resume refuse replacement before dispatch', async () => {
    for (const state of ['idle', 'notLoaded'] as const) {
      const { service, calls } = runtime({ state, replaceDuringResume: true });
      await assert.rejects(service.startExistingThreadTurn(threadId, 'input'),
        { code: 'CARRIER_CUSTODY_READ_FAILED' });
      assert.deepEqual(calls.map(call => call[0]), ['thread/read']);
    }
    const { service, calls } = runtime({ replaceDuringResume: true });
    assert.deepEqual(await service.resumeThreadGoalWithRevision(threadId, blocked),
      { goal, revision: resumed, continuation: 'not_started' });
    assert.deepEqual(calls.map(call => call[0]), ['goal/set', 'thread/read']);
  });

  test('ordinary existing-thread start keeps the resume generation', async () => {
    const { service, calls, replaceConnection } = runtime({ state: 'idle' });
    await assert.rejects(service.startExistingThreadTurn(threadId, 'input',
      undefined, undefined, undefined, phase => {
        if (phase === 'start') replaceConnection();
      }), /Original native connection changed before turn\/start/);
    assert.deepEqual(calls.map(call => call[0]), ['thread/read', 'thread/resume']);
  });

  test('a Goal resumed on an unloaded thread loads the thread after the confirmed CAS', async () => {
    const { service, calls } = runtime({ state: 'notLoaded' });
    const result = await service.resumeThreadGoalWithRevision(threadId, blocked);
    assert.deepEqual(result, { goal, revision: resumed, continuation: 'loaded' });
    assert.deepEqual(calls.map(call => call[0]), ['goal/set', 'thread/read', 'thread/resume']);
    // The CAS carries the exact expected state; the resume keeps the thread's
    // own directory and never replaces its tool servers.
    assert.deepEqual(calls[0]![1], { threadId, status: 'active', expectedGoalId: goalId,
      expectedStatus: 'blocked', expectedMissionRevision: 2, expectedLifecycleRevision: 3 });
    assert.deepEqual(calls[1]![1], { threadId, includeTurns: false });
    assert.equal(calls[2]![1], threadId);
    assert.equal(calls[2]![2], cwd);
    assert.deepEqual((calls[2]![3] as Record<string, unknown>).mcp_servers, {});
    assert.deepEqual(logged, [
      `[Goal continuation] ${JSON.stringify({ threadId, continuation: 'loaded' })}`]);
  });

  test.each(['idle', 'systemError'] as const)(
    'a loaded %s thread is not resumed again; the runtime continues its Goal', async state => {
      // systemError only says the last turn failed (for example on a usage
      // limit); the thread is still loaded and idle.
      const { service, calls } = runtime({ state });
      assert.equal((await service.resumeThreadGoalWithRevision(threadId, blocked)).continuation,
        'already_loaded');
      assert.deepEqual(calls.map(call => call[0]), ['goal/set', 'thread/read']);
      assert.deepEqual(logged, []);
    });

  test('a thread already running a turn gets no second turn and no resume', async () => {
    const { service, calls } = runtime({ state: 'active' });
    assert.equal((await service.resumeThreadGoalWithRevision(threadId, blocked)).continuation,
      'already_running');
    assert.deepEqual(calls.map(call => call[0]), ['goal/set', 'thread/read']);
  });

  test('a failed load after a confirmed CAS still returns the new revision, and is logged', async () => {
    const { service, calls } = runtime({ state: 'notLoaded', resume: 'fail' });
    const result = await service.resumeThreadGoalWithRevision(threadId, blocked);
    assert.deepEqual(result, { goal, revision: resumed, continuation: 'not_started' });
    assert.deepEqual(calls.map(call => call[0]), ['goal/set', 'thread/read', 'thread/resume']);
    assert.deepEqual(logged, [`[Goal continuation] ${JSON.stringify({ threadId,
      continuation: 'not_started', cause: 'carrier_resume_unconfirmed', nativeCode: null })}`]);
    assert.ok(!logged.join('\n').includes('PRIVATE'));
  });

  test('a confirmed Goal CAS retains the carrier fence after an ambiguous resume reply', async () => {
    for (const resume of ['fail', 'wrong-id'] as const) {
      const { service, calls } = runtime({ resume });
      const carrierEvents: string[] = [];
      const restore = setUnloadedThreadCarrierProvider(async () => ({
        shellPolicy: { inherit: 'none' },
        commit: () => carrierEvents.push('commit'),
        rollback: () => carrierEvents.push('rollback'),
      }));
      try {
        assert.deepEqual(await service.resumeThreadGoalWithRevision(threadId, blocked),
          { goal, revision: resumed, continuation: 'not_started' });
        assert.deepEqual(calls.map(call => call[0]),
          ['goal/set', 'thread/read', 'thread/read', 'thread/loaded/list', 'thread/read', 'thread/resume']);
        const before = calls.length;
        assert.equal(await service.ensureGoalContinuation(threadId), 'not_started');
        assert.equal(calls.length, before);
        assert.deepEqual(carrierEvents, []);
        assert.ok(logged.some(line => line.includes('carrier_resume_unconfirmed')));
      } finally { restore(); }
    }
  });

  test('an unreadable or unusable thread state is not_started, never a guessed resume', async () => {
    for (const [state, cause] of [['unreadable', 'thread_read_unavailable']] as const) {
      logged.length = 0;
      const { service, calls } = runtime({ state });
      assert.equal((await service.resumeThreadGoalWithRevision(threadId, blocked)).continuation,
        'not_started');
      assert.deepEqual(calls.map(call => call[0]), ['goal/set', 'thread/read']);
      assert.deepEqual(logged, [`[Goal continuation] ${JSON.stringify({ threadId,
        continuation: 'not_started', cause, nativeCode: null })}`]);
      assert.ok(!logged.join('\n').includes('PRIVATE'));
    }
  });

  test('a CAS conflict neither reads nor loads the thread', async () => {
    const { service, calls } = runtime({ state: 'notLoaded', cas: 'conflict' });
    await assert.rejects(service.resumeThreadGoalWithRevision(threadId, blocked),
      GoalRevisionConflictError);
    assert.deepEqual(calls.map(call => call[0]), ['goal/set']);
    assert.deepEqual(logged, []);
  });

  test('caller transition blocks same-thread input and preserves the confirmed Goal revision', async () => {
    const entered = deferred();
    const held = deferred();
    const { service, calls } = runtime({ beforeLoadedList: async () => {
      entered.resolve();
      await held.promise;
      throw new Error('synthetic loaded-list refusal');
    } });
    const transition = service.resumeThread({ threadId, model: null, cwd, coldShellPolicy: true, config: coldPolicy });
    const terminal = assert.rejects(transition);
    try {
      await Promise.race([entered.promise, transition]);
      await assert.rejects(service.startExistingThreadTurn(threadId, 'input'), /transition_in_progress/);
      const result = await service.resumeThreadGoalWithRevision(threadId, blocked);
      assert.deepEqual(result, { goal, revision: resumed, continuation: 'not_started' });
      assert.deepEqual(calls.map(call => call[0]), ['thread/loaded/list', 'goal/set']);
    } finally {
      held.resolve();
      await terminal;
    }
  });

  test.each(['ok', 'lost', 'pre-send', 'replaced'] as const)(
    'loaded-idle cold caller unsubscribe: %s', async unsubscribe => {
      const { service, calls } = runtime({ state: 'idle', unsubscribe });
      const rebind = () => service.resumeThread({ threadId, model: null, cwd, coldShellPolicy: true,
        config: coldPolicy });
      if (unsubscribe === 'ok') {
        assert.equal(await rebind(), threadId);
      } else if (unsubscribe === 'pre-send') {
        await assert.rejects(rebind(), /not sent/);
        await assert.rejects(rebind(), /not sent/); // no retained fence for known non-dispatch
      } else {
        await assert.rejects(rebind(), ColdCallerUnloadUnconfirmed);
        await assert.rejects(rebind(), /transition_in_progress/);
        await assert.rejects(service.startExistingThreadTurn(threadId, 'input'), /transition_in_progress/);
      }
      assert.deepEqual(calls.filter(([method]) => method === 'thread/unsubscribe' || method === 'thread/resume'),
        unsubscribe === 'ok' ? [['thread/unsubscribe', { threadId }],
          ['thread/resume', threadId, cwd, coldPolicy]]
          : unsubscribe === 'pre-send' ? [] : [['thread/unsubscribe', { threadId }]]);
    });

  for (const stop of [1, 2, null] as const) {
    test(`cold bind rechecks exact input custody at both dispatches: ${stop}`, async () => {
      const { service, calls } = runtime({ state: 'idle' });
      let checks = 0;
      const rebind = service.withColdCallerTransition(threadId, resume => resume(
        { model: null, cwd, config: coldPolicy }, () => {
          if (++checks === stop) throw new Error('pending target input');
        }));
      if (stop) await assert.rejects(rebind, /pending target input/);
      else assert.equal(await rebind, threadId);
      assert.equal(checks, stop ?? 2);
      assert.deepEqual(calls.filter(([method]) => method === 'thread/unsubscribe' || method === 'thread/resume')
        .map(([method]) => method), stop === 1 ? [] : stop === 2 ? ['thread/unsubscribe']
        : ['thread/unsubscribe', 'thread/resume']);
      if (stop) {
        // Known non-dispatch at the blocked boundary is not a lost receipt.
        assert.equal(await service.resumeThread({
          threadId, model: null, cwd, coldShellPolicy: true, config: coldPolicy,
        }), threadId);
      }
    });
  }

  test('same-thread input holds admission before native custody read settles', async () => {
    const entered = deferred();
    const held = deferred();
    const { service, calls } = runtime({ beforeThreadRead: async () => {
      entered.resolve();
      await held.promise;
      throw new Error('synthetic thread-read refusal');
    } });
    const input = service.startExistingThreadTurn(threadId, 'input');
    const terminal = assert.rejects(input);
    try {
      await Promise.race([entered.promise, input]);
      await assert.rejects(service.resumeThread({ threadId, model: null, cwd, coldShellPolicy: true }),
        /admission_in_progress/);
      assert.deepEqual(calls.map(call => call[0]), ['thread/read']);
    } finally {
      held.resolve();
      await terminal;
    }
  });
});
