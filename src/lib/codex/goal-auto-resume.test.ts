import { describe, expect, test } from 'bun:test';
import {
  GOAL_AUTO_RESUME_WINDOW_MS,
  GoalAutoResume,
  goalAutoResumeDelayMs,
  isTransientCapacityError,
} from './goal-auto-resume';
import { GoalMutationUnconfirmedError, GoalRevisionConflictError, GoalRevisionDeferredError,
  type ThreadGoalRevision } from './goal-revision';
import type { AppServerNotification } from './protocol';
import { GoalRevisionReads } from './goal-revision-reads';

const CAPACITY = 'Selected model is at capacity. Please try a different model.';
const thread = '00000000-0000-4000-8000-000000000001';
const goalId = '00000000-0000-4000-8000-0000000000aa';

describe('isTransientCapacityError', () => {
  test('accepts the runtime capacity refusal with and without its structured code', () => {
    expect(isTransientCapacityError({ message: CAPACITY, codexErrorInfo: 'serverOverloaded' })).toBe(true);
    expect(isTransientCapacityError({ message: CAPACITY, codexErrorInfo: null })).toBe(true);
    expect(isTransientCapacityError({ message: CAPACITY })).toBe(true);
    expect(isTransientCapacityError({ message: CAPACITY, codexErrorInfo: 'other' })).toBe(true);
    expect(isTransientCapacityError({ message: 'anything', codexErrorInfo: 'serverOverloaded' })).toBe(true);
  });

  test('accepts near variants of temporary provider unavailability', () => {
    for (const message of [
      'The model is currently overloaded. Try again later.',
      'Overloaded',
      "We're currently experiencing high demand, which may cause temporary errors.",
      'Service Unavailable',
      'upstream temporarily unavailable',
    ]) {
      expect(isTransientCapacityError({ message, codexErrorInfo: null })).toBe(true);
    }
    expect(isTransientCapacityError({ message: "We're currently experiencing high demand, which may cause temporary errors.",
      codexErrorInfo: 'internalServerError' })).toBe(true);
    for (const status of [502, 503, 504, 529]) {
      expect(isTransientCapacityError({ message: 'x',
        codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: status } } })).toBe(true);
      expect(isTransientCapacityError({ message: 'x',
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: status } } })).toBe(true);
    }
  });

  test('rejects usage limits, auth, context length, interrupts, policy and other failures', () => {
    const negatives: unknown[] = [
      { message: "You've hit your usage limit. Try again at 5 PM.", codexErrorInfo: 'usageLimitExceeded' },
      { message: 'Selected model is at capacity.', codexErrorInfo: 'usageLimitExceeded' },
      { message: "You've hit your usage limit. Try again at 5 PM.", codexErrorInfo: 'serverOverloaded' },
      { message: 'Quota exceeded while provider is overloaded.', codexErrorInfo: 'serverOverloaded' },
      { message: 'Insufficient credits; service temporarily unavailable.', codexErrorInfo: 'serverOverloaded' },
      { message: 'Quota exceeded. Check your plan and billing details.', codexErrorInfo: null },
      { message: 'Rate limit reached', codexErrorInfo: 'rateLimitExceeded' },
      { message: '401 Unauthorized', codexErrorInfo: 'unauthorized' },
      { message: 'overloaded', codexErrorInfo: 'unauthorized' },
      { message: "Codex ran out of room in the model's context window.", codexErrorInfo: 'contextWindowExceeded' },
      { message: 'interrupted (Ctrl-C).', codexErrorInfo: null },
      { message: 'This request violates policy', codexErrorInfo: 'cyberPolicy' },
      { message: 'misaligned', codexErrorInfo: 'misalignmentPolicyViolation' },
      { message: 'internal error; agent loop died unexpectedly', codexErrorInfo: 'internalServerError' },
      { message: 'Bad request.', codexErrorInfo: 'badRequest' },
      { message: 'x', codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 401 } } },
      { message: 'overloaded', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } },
      { message: 'x', codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'review' } } },
      null,
      'Selected model is at capacity.',
    ];
    for (const error of negatives) expect(isTransientCapacityError(error)).toBe(false);
  });
});

describe('goalAutoResumeDelayMs', () => {
  test('backs off 30 s, 2 min, 5 min, 10 min, then every 15 min', () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(goalAutoResumeDelayMs))
      .toEqual([30_000, 120_000, 300_000, 600_000, 900_000, 900_000, 900_000]);
  });
});

type Timer = { at: number; callback: () => void; cleared: boolean };

function harness(options: { revision?: () => ThreadGoalRevision | null | Promise<ThreadGoalRevision | null>;
  notificationGoalId?: string | null | (() => string | null);
  persist?: (entries: ReturnType<GoalAutoResume['snapshot']>) => void;
  verifyFailedTurn?: () => boolean | Promise<boolean>;
  resume?: (expected: ThreadGoalRevision) => Promise<void> } = {}) {
  let now = Date.parse('2026-11-16T00:00:00.000Z');
  let lifecycle = 7;
  const timers: Timer[] = [];
  const resumed: ThreadGoalRevision[] = [];
  const logs: string[] = [];
  const blocked = (): ThreadGoalRevision => ({ goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: lifecycle });
  const auto = new GoalAutoResume({
    now: () => now,
    setTimer: (callback, delayMs) => {
      const timer = { at: now + delayMs, callback, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: handle => { (handle as Timer).cleared = true; },
    readRevision: async () => (options.revision ?? blocked)(),
    verifyFailedTurn: async () => (options.verifyFailedTurn ?? (() => true))(),
    persist: options.persist,
    resume: async (_threadId, expected) => {
      resumed.push(expected);
      if (options.resume) await options.resume(expected);
    },
    log: line => logs.push(line),
  });
  const send = (method: string, params: Record<string, unknown>) =>
    auto.handleNotification({ method, params } as unknown as AppServerNotification);
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const pending = () => timers.filter(timer => !timer.cleared && timer.at !== Infinity);
  return {
    auto, timers, resumed, logs, send, settle, pending,
    advance: async (ms: number) => {
      now += ms;
      for (const timer of timers) {
        if (!timer.cleared && timer.at <= now) {
          timer.cleared = true;
          timer.callback();
        }
      }
      await settle();
    },
    /** One continuation turn that fails with `error` after `durationMs`, then the runtime block. */
    failTurn: async (turnId: string, durationMs: number, error: unknown = { message: CAPACITY, codexErrorInfo: 'serverOverloaded' },
      order: 'turn-first' | 'goal-first' = 'turn-first') => {
      send('turn/started', { threadId: thread, turn: { id: turnId } });
      now += durationMs;
      lifecycle += 1;
      const completed = () => send('turn/completed', { threadId: thread,
        turn: { id: turnId, status: 'failed', error, durationMs, items: [] } });
      const notifiedId = typeof options.notificationGoalId === 'function'
        ? options.notificationGoalId() : options.notificationGoalId;
      const goal = () => send('thread/goal/updated', { threadId: thread, turnId,
        ...(notifiedId === null ? {} : { goalId: notifiedId ?? goalId }),
        goal: { threadId: thread, objective: 'o', status: 'blocked', createdAt: 1_700_000_000 } });
      if (order === 'turn-first') { completed(); goal(); } else { goal(); completed(); }
      await settle();
    },
    resumedByUs: () => { lifecycle += 1;
      send('thread/goal/updated', { threadId: thread, turnId: null, goal: { threadId: thread, objective: 'o', status: 'active' } }); },
  };
}

describe('GoalAutoResume', () => {
  for (const phase of ['before rename', 'after rename'] as const) {
    test(`confirmed CAS retains its no-retry fence on cleanup failure ${phase}`, async () => {
      let dispatched = false;
      let cleanupFailures = 0;
      let disk: ReturnType<GoalAutoResume['snapshot']> = [];
      const h = harness({
        resume: async () => { dispatched = true; },
        persist: rows => {
          if (!dispatched || phase === 'after rename') disk = structuredClone(rows);
          if (dispatched) {
            cleanupFailures++;
            throw new Error('synthetic cleanup failure');
          }
        },
      });
      await h.failTurn('synthetic-capacity', 100);
      await h.advance(30_000);
      expect(h.resumed).toHaveLength(1);
      expect(cleanupFailures).toBe(1);
      expect(h.logs.some(line => line.includes('resume CAS confirmed'))).toBe(true);
      expect(h.logs.some(line => line.includes('cleanup custody unavailable') && line.includes('outcome=resume-confirmed'))).toBe(true);
      expect(h.logs.some(line => line.includes('ignored stale outcome'))).toBe(false);
      expect(h.auto.state(thread)).toBeNull();
      expect(h.auto.snapshot().map(row => row.phase)).toEqual(['uncertain']);
      expect(disk.map(row => row.phase)).toEqual(phase === 'before rename' ? ['uncertain'] : []);
      await h.advance(900_000);
      expect(h.resumed).toHaveLength(1);
      h.auto.stop();
      const cold = harness();
      await cold.auto.restore(disk);
      if (phase === 'before rename') {
        expect(cold.auto.state(thread)).toMatchObject({ state: 'exhausted', outcome: 'unconfirmed' });
      } else {
        expect(cold.auto.state(thread)).toBeNull();
      }
      await cold.advance(900_000);
      expect(cold.resumed).toHaveLength(0);
    });
  }

  test('an unknown CAS result does not rewrite the durable dispatch fence', async () => {
    let dispatched = false;
    let redundantWrites = 0;
    const h = harness({
      resume: async () => { dispatched = true; throw new Error('synthetic lost response'); },
      persist: () => {
        if (dispatched) {
          redundantWrites++;
          throw new Error('synthetic write failure');
        }
      },
    });
    await h.failTurn('synthetic-capacity', 100);
    await h.advance(30_000);
    expect(h.resumed).toHaveLength(1);
    expect(redundantWrites).toBe(0);
    expect(h.auto.state(thread)).toMatchObject({ state: 'exhausted', outcome: 'unconfirmed' });
    expect(h.auto.snapshot().map(row => row.phase)).toEqual(['uncertain']);
    await h.advance(900_000);
    expect(h.resumed).toHaveLength(1);
  });

  test('a stale CAS with failed cleanup does not reject the timer or resubmit', async () => {
    let dispatched = false;
    const h = harness({
      resume: async () => { dispatched = true; throw new GoalRevisionConflictError(); },
      persist: () => { if (dispatched) throw new Error('synthetic cleanup failure'); },
    });
    await h.failTurn('synthetic-capacity', 100);
    await h.advance(30_000);
    expect(h.logs.some(line => line.includes('cleanup custody unavailable') && line.includes('outcome=goal-changed'))).toBe(true);
    expect(h.logs.some(line => line.includes('resume CAS confirmed'))).toBe(false);
    expect(h.auto.state(thread)).toBeNull();
    expect(h.auto.snapshot().map(row => row.phase)).toEqual(['uncertain']);
    await h.advance(900_000);
    expect(h.resumed).toHaveLength(1);
  });

  test('a new native Goal ID starts its own episode after A exhausted, never inheriting A bounds', async () => {
    const replacementId = '00000000-0000-4000-8000-0000000000bb';
    const original = harness();
    await original.failTurn('old', 1_000);
    const exhaustedA = original.auto.snapshot().map(item => ({ ...item, phase: 'exhausted' as const,
      episodeStartedAt: item.episodeStartedAt - GOAL_AUTO_RESUME_WINDOW_MS,
      attempts: 9, retryAt: item.retryAt - GOAL_AUTO_RESUME_WINDOW_MS }));
    original.auto.stop();
    let nativeId = goalId;
    const h = harness({ notificationGoalId: () => nativeId,
      revision: () => ({ goalId: nativeId, status: 'blocked', missionRevision: 1, lifecycleRevision: 8 }) });
    await h.auto.restore(exhaustedA);
    nativeId = replacementId;
    await h.failTurn('replacement', 1_000);
    expect(h.auto.state(thread)).toMatchObject({ state: 'scheduled', attempt: 1 });
    expect(h.auto.snapshot()).toMatchObject([{ turnId: 'replacement', goalId: replacementId,
      attempts: 0, phase: 'scheduled' }]);
    await h.advance(30_000);
    expect(h.resumed.map(item => item.goalId)).toEqual([replacementId]);
  });

  test('an unidentified replacement block does not reset A or issue a CAS for B', async () => {
    const original = harness();
    await original.failTurn('old', 1_000);
    const saved = original.auto.snapshot();
    original.auto.stop();
    const h = harness({ notificationGoalId: null,
      revision: () => ({ goalId: '00000000-0000-4000-8000-0000000000bb',
        status: 'blocked', missionRevision: 1, lifecycleRevision: 8 }) });
    await h.auto.restore(saved);
    await h.failTurn('replacement', 1_000);
    await h.advance(31_000);
    expect(h.resumed).toEqual([]);
    expect(h.auto.snapshot()).toMatchObject([{ turnId: 'replacement', phase: 'preflight',
      observedGoalId: undefined }]);
  });

  test('a same-second replacement Goal cannot acquire the failed turn CAS', async () => {
    const h = harness({ notificationGoalId: null, revision: () => ({ goalId: '00000000-0000-4000-8000-0000000000bb',
      status: 'blocked', missionRevision: 1, lifecycleRevision: 8 }) });
    // The native block notification contains the old Goal's seconds timestamp
    // but no Goal ID. The immediate read can already observe its replacement.
    await h.failTurn('t1', 1_000);
    await h.advance(31_000);
    expect(h.resumed).toEqual([]);
  });

  test('the native block Goal ID must match the subsequent CAS read', async () => {
    const h = harness({ revision: () => ({ goalId: '00000000-0000-4000-8000-0000000000bb',
      status: 'blocked', missionRevision: 1, lifecycleRevision: 8 }) });
    await h.failTurn('t1', 1_000);
    await h.advance(31_000);
    expect(h.resumed).toEqual([]);
    expect(h.auto.snapshot()).toMatchObject([{ turnId: 't1', phase: 'preflight' }]);
  });

  test('a failed pre-CAS native read with no event Goal ID never resumes an unbound Goal', async () => {
    const h = harness({ notificationGoalId: null,
      revision: () => { throw Error('transient Goal reader unavailable'); } });
    await h.failTurn('t1', 1_000);
    const saved = h.auto.snapshot();
    expect(saved).toMatchObject([{ threadId: thread, turnId: 't1', phase: 'preflight',
      goalCreatedAt: 1_700_000_000 }]);
    expect(h.resumed).toEqual([]);
    h.auto.stop();
    // Native notifications carry no goalId, and createdAt is seconds
    // precision: a replacement Goal in the same second must not be resumed.
    const replacement = harness({ revision: () => ({ goalId: '00000000-0000-4000-8000-0000000000bb',
      status: 'blocked', missionRevision: 1, lifecycleRevision: 1 }) });
    await replacement.auto.restore(saved);
    await replacement.advance(2 * GOAL_AUTO_RESUME_WINDOW_MS);
    expect(replacement.resumed).toEqual([]);
    expect(replacement.auto.snapshot()).toMatchObject([{ turnId: 't1', phase: 'preflight',
      goalId: undefined, expected: undefined }]);
  });

  test('a failed pre-CAS read with exact event ID survives restart and retries only the original Goal', async () => {
    const h = harness({ revision: () => { throw Error('transient Goal reader unavailable'); } });
    await h.failTurn('t1', 1_000);
    const saved = h.auto.snapshot();
    expect(saved).toMatchObject([{ phase: 'preflight', observedGoalId: goalId, turnId: 't1' }]);
    h.auto.stop();
    const recovered = harness();
    await recovered.auto.restore(saved);
    expect(recovered.auto.state(thread)).toMatchObject({ state: 'scheduled', attempt: 1 });
    await recovered.advance(31_000);
    expect(recovered.resumed).toHaveLength(1);
    const replaced = harness({ revision: () => ({ goalId: '00000000-0000-4000-8000-0000000000bb',
      status: 'blocked', missionRevision: 1, lifecycleRevision: 8 }) });
    await replaced.auto.restore(saved);
    await replaced.advance(2 * GOAL_AUTO_RESUME_WINDOW_MS);
    expect(replaced.resumed).toEqual([]);
  });

  test('unsent preflight reads never spend a failure or authorize a mutation', async () => {
    let full = true;
    const h = harness({ revision: () => {
      if (full) throw new GoalRevisionDeferredError();
      throw new Error('native failed');
    } });
    await h.failTurn('t1', 1_000);
    await h.advance(30_000);
    expect(h.auto.snapshot()).toMatchObject([{ phase: 'preflight', preflightChecks: 0, attempts: 0 }]);
    expect(h.logs.join(' ')).not.toContain('goal-revision-unavailable');
    full = false;
    await h.advance(30_000);
    expect(h.auto.snapshot()).toMatchObject([{ phase: 'preflight', preflightChecks: 1, attempts: 0 }]);
    expect(h.resumed).toEqual([]);
  });

  test('unsent restart reads revalidate the original tuple and turn without replay', async () => {
    const h = harness();
    await h.failTurn('t1', 1_000);
    const saved = h.auto.snapshot();
    h.auto.stop();
    for (const mode of ['same', 'changed', 'foreign', 'stopped', 'expired']) {
      let full = true;
      const cold = harness({ revision: () => {
        if (full) throw new GoalRevisionDeferredError();
        return { ...saved[0].expected!, lifecycleRevision: mode === 'changed' ? 9 : 8 };
      }, verifyFailedTurn: () => mode !== 'foreign' });
      await cold.auto.restore(saved);
      expect(cold.auto.snapshot()).toMatchObject([{ phase: 'scheduled', attempts: 0, expected: saved[0].expected }]);
      expect(cold.resumed).toEqual([]);
      if (mode === 'stopped') cold.auto.stop();
      full = false;
      await cold.advance(mode === 'expired' ? GOAL_AUTO_RESUME_WINDOW_MS * 2 : 31_000);
      await cold.advance(0);
      await cold.advance(30_000);
      expect(cold.resumed).toEqual(mode === 'same' ? [saved[0].expected!] : []);
    }
  });

  test('a transient live preflight read retries within the window, but never after a changed turn', async () => {
    let available = false;
    const h = harness({ revision: () => {
      if (!available) throw Error('temporary reader outage');
      return { goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: 8 };
    } });
    await h.failTurn('t1', 1_000);
    expect(h.auto.snapshot()).toMatchObject([{ phase: 'preflight', observedGoalId: goalId,
      preflightChecks: 1 }]);
    available = true;
    await h.advance(30_000);
    await h.advance(0);
    expect(h.resumed).toHaveLength(1);

    let changedReadable = false;
    const changed = harness({ revision: () => {
      if (!changedReadable) throw Error('temporary reader outage');
      return { goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: 8 };
    }, verifyFailedTurn: () => false });
    await changed.failTurn('t1', 1_000);
    changedReadable = true;
    await changed.advance(2 * GOAL_AUTO_RESUME_WINDOW_MS);
    expect(changed.resumed).toEqual([]);
  });

  test('restart preflight read failure stays durable and rechecks before the one CAS', async () => {
    const source = harness({ revision: () => { throw Error('first outage'); } });
    await source.failTurn('t1', 1_000);
    const saved = source.auto.snapshot();
    source.auto.stop();
    let available = false;
    const recovered = harness({ revision: () => {
      if (!available) throw Error('second outage');
      return { goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: 8 };
    } });
    await recovered.auto.restore(saved);
    expect(recovered.auto.snapshot()).toMatchObject([{ phase: 'preflight', observedGoalId: goalId,
      preflightChecks: 2 }]);
    expect(recovered.resumed).toEqual([]);
    available = true;
    await recovered.advance(60_000);
    await recovered.advance(0);
    expect(recovered.resumed).toHaveLength(1);
    await recovered.advance(GOAL_AUTO_RESUME_WINDOW_MS);
    expect(recovered.resumed).toHaveLength(1);
  });

  test('an exact-ID preflight never issues a late CAS after its bounded window', async () => {
    const source = harness({ revision: () => { throw Error('reader outage'); } });
    await source.failTurn('t1', 1_000);
    const saved = source.auto.snapshot().map(item => ({ ...item,
      episodeStartedAt: item.episodeStartedAt - GOAL_AUTO_RESUME_WINDOW_MS - 1 }));
    const recovered = harness();
    await recovered.auto.restore(saved);
    await recovered.advance(60_000);
    expect(recovered.resumed).toEqual([]);
  });

  test('a persisted scheduled episode survives restart without extending its deadline', async () => {
    const h = harness();
    await h.failTurn('t1', 1_000);
    const saved = h.auto.snapshot();
    expect(saved).toHaveLength(1);
    h.auto.stop();
    const recovered = harness({ revision: () => saved[0]!.expected ?? null });
    await recovered.auto.restore(saved);
    expect(recovered.auto.state(thread)).toMatchObject({ state: 'scheduled', attempt: 1 });
    await recovered.advance(31_000);
    expect(recovered.resumed).toHaveLength(1);
  });

  test('a persisted pre-CAS unknown is never retried after restart', async () => {
    const h = harness({ resume: async () => { throw new GoalMutationUnconfirmedError('deadline'); } });
    await h.failTurn('t1', 1_000);
    await h.advance(30_000);
    const saved = h.auto.snapshot();
    const recovered = harness();
    await recovered.auto.restore(saved);
    await recovered.advance(2 * GOAL_AUTO_RESUME_WINDOW_MS);
    expect(recovered.resumed).toHaveLength(0);
    expect(recovered.auto.state(thread)).toMatchObject({ state: 'exhausted' });
  });

  test('a persisted episode never resumes when revision or failed turn changed', async () => {
    const h = harness();
    await h.failTurn('t1', 1_000);
    const saved = h.auto.snapshot();
    for (const changed of [
      { goalId, status: 'blocked' as const, missionRevision: 1, lifecycleRevision: 99 },
      { goalId, status: 'active' as const, missionRevision: 1, lifecycleRevision: 8 },
    ]) {
      const recovered = harness({ revision: () => changed });
      await recovered.auto.restore(saved);
      await recovered.advance(60_000);
      expect(recovered.resumed).toEqual([]);
      expect(recovered.auto.state(thread)).toMatchObject({ state: 'exhausted' });
    }
  });

  test('an exhausted terminal episode binds a current native Goal only after its failed turn is verified', async () => {
    const terminal = [{ threadId: thread, turnId: 'latest-failure', attempts: 9, goalId, missionRevision: 1,
      episodeStartedAt: Date.parse('2026-11-16T00:00:00Z'),
      retryAt: Date.parse('2026-11-16T01:00:00Z'), phase: 'exhausted' as const }];
    const valid = harness();
    await valid.auto.restore(terminal);
    expect(valid.auto.state(thread)).toMatchObject({ state: 'exhausted',
      expected: { goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: 7 } });
    const changed = harness({ verifyFailedTurn: () => false });
    await changed.auto.restore(terminal);
    expect(changed.auto.state(thread)).toMatchObject({ state: 'exhausted' });
    const changedState = changed.auto.state(thread);
    expect(changedState?.state === 'exhausted' ? changedState.expected : null).toBeUndefined();
    expect(changed.resumed).toEqual([]);
    const replaced = harness({ revision: () => ({ goalId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      status: 'blocked', missionRevision: 1, lifecycleRevision: 7 }) });
    await replaced.auto.restore(terminal);
    const replacedState = replaced.auto.state(thread);
    expect(replacedState?.state === 'exhausted' ? replacedState.expected : null).toBeUndefined();
  });
  test('a terminal identity read failure can recover after restart without any late CAS', async () => {
    const terminal = [{ threadId: thread, turnId: 'latest-failure', attempts: 9, goalId, missionRevision: 1,
      episodeStartedAt: Date.parse('2026-11-16T00:00:00Z'),
      retryAt: Date.parse('2026-11-16T01:00:00Z'), phase: 'exhausted' as const }];
    let unavailable = true;
    const h = harness({ revision: () => {
      if (unavailable) throw Error('temporary native read failure');
      return { goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: 7 };
    } });
    await h.auto.restore(terminal);
    expect(h.auto.state(thread)).toMatchObject({ state: 'exhausted', expected: undefined });
    unavailable = false;
    await h.auto.refreshExhaustedIdentity(thread);
    expect(h.auto.state(thread)).toMatchObject({ state: 'exhausted',
      expected: { goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: 7 } });
    expect(h.resumed).toEqual([]);
    const replaced = harness({ revision: () => ({ goalId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      status: 'blocked', missionRevision: 1, lifecycleRevision: 7 }) });
    await replaced.auto.restore(terminal);
    await replaced.auto.refreshExhaustedIdentity(thread);
    expect(replaced.auto.state(thread)).toMatchObject({ state: 'exhausted', expected: undefined });
    expect(replaced.resumed).toEqual([]);
  });
  test('resumes the exact blocked revision after 30 s, in either notification order', async () => {
    for (const order of ['turn-first', 'goal-first'] as const) {
      const h = harness();
      await h.failTurn('t1', 60 * 60_000, undefined, order);
      expect(h.auto.state(thread)).toMatchObject({ state: 'scheduled', attempt: 1 });
      expect(h.pending().map(timer => timer.at - Date.parse('2026-11-16T01:00:00.000Z'))).toEqual([30_000]);
      await h.advance(29_999);
      expect(h.resumed).toEqual([]);
      await h.advance(1);
      expect(h.resumed).toEqual([{ goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: 8 }]);
      expect(h.logs.some(line => line.startsWith('[goal-auto-resume] scheduled') && line.includes('attempt=1'))).toBe(true);
      expect(h.logs.some(line => line.startsWith('[goal-auto-resume] resume CAS confirmed') && line.includes('attempt=1'))).toBe(true);
    }
  });

  test('repeat capacity: an unsent GET probes at 30s but never advances the 120s CAS', async () => {
    const reads = new GoalRevisionReads();
    const revision = { goalId, missionRevision: 1, status: 'blocked' as const, lifecycleRevision: 8 };
    let probes = 0;
    const h = harness({ revision: () => reads.run(thread, Infinity, async () => {
      probes++;
      return { ...revision };
    }) });
    await h.failTurn('t1', 60 * 60_000);
    await h.advance(30_000);
    h.resumedByUs();
    revision.lifecycleRevision = 10;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const full = Array.from({ length: 16 }, (_, i) => reads.run(String(i), Infinity, () => held));
    await h.failTurn('t2', 6_000);
    release();
    await Promise.all(full);
    expect(probes).toBe(1);
    expect(h.auto.snapshot()).toMatchObject([{ turnId: 't2', phase: 'preflight', preflightChecks: 0 }]);
    await h.advance(30_000);
    expect(probes).toBe(2);
    await h.advance(0);
    expect(h.resumed).toHaveLength(1);
    await h.advance(89_999);
    expect(h.resumed).toHaveLength(1);
    await h.advance(1);
    expect(h.resumed).toHaveLength(2);
    expect(h.resumed[1]).toEqual(revision);
  });

  test('repeat capacity: restart preserves the CAS floor and both preflight identity fences', async () => {
    const revision = { goalId, missionRevision: 1, status: 'blocked' as const, lifecycleRevision: 8 };
    let full = false;
    const h = harness({ revision: () => {
      if (full) throw new GoalRevisionDeferredError();
      return revision;
    } });
    await h.failTurn('t1', 60 * 60_000);
    await h.advance(30_000);
    h.resumedByUs();
    full = true;
    await h.failTurn('t2', 6_000);
    const saved: ReturnType<GoalAutoResume['snapshot']> = JSON.parse(JSON.stringify(h.auto.snapshot()));
    expect(saved).toMatchObject([{ goalId, observedGoalId: goalId, missionRevision: 1, phase: 'preflight' }]);
    h.auto.stop();
    const other = '00000000-0000-4000-8000-0000000000bb';
    for (const mode of ['mission', 'observed', 'missing', 'prior', 'turn', 'same']) {
      const current = { ...revision, lifecycleRevision: 10, missionRevision: mode === 'mission' ? 2 : 1 };
      const cold = harness({ revision: () => current, verifyFailedTurn: () => mode !== 'turn' });
      await cold.advance(3_636_000);
      const observedGoalId = mode === 'missing' ? undefined : mode === 'observed' ? other : goalId;
      await cold.auto.restore([{ ...saved[0]!, observedGoalId,
        goalId: mode === 'prior' ? other : goalId }]);
      expect(cold.auto.threadIds()).toEqual([thread]);
      if (mode === 'same') {
        // Simulate an early timer notification: the durable deadline still wins.
        const timer = cold.pending()[0]!;
        timer.cleared = true;
        timer.callback();
        await cold.settle();
      }
      await cold.advance(119_999);
      expect(cold.resumed).toEqual([]);
      await cold.advance(1);
      expect(cold.resumed).toEqual(mode === 'same' ? [current] : []);
    }
  });

  test('repeat capacity: an unfenced repeat cannot borrow a prior mission from a fresh GET', async () => {
    const episodeStartedAt = Date.parse('2026-11-16T00:00:00.000Z');
    const record = { threadId: thread, turnId: 'repeat', phase: 'preflight' as const, attempts: 1,
      observedGoalId: goalId, episodeStartedAt, retryAt: episodeStartedAt + 120_000 };
    let reads = 0;
    const h = harness({ revision: () => {
      reads++;
      return { goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: 10 };
    } });
    await h.auto.restore([record]);
    await h.advance(120_000);
    expect(h.resumed).toEqual([]);
    expect(h.auto.snapshot()).toMatchObject([record]);
    // The same episode can see another short failure, even after the window.
    // Never emit a non-preflight row lacking the required mission pair.
    for (const id of ['next', 'expired']) {
      await h.failTurn(id, 1_000);
      expect(h.auto.snapshot()).toMatchObject([{ phase: 'preflight', turnId: id, attempts: 1 }]);
      expect(h.pending()).toEqual([]);
      await h.advance(GOAL_AUTO_RESUME_WINDOW_MS);
    }
    expect(reads).toBe(0);
    expect(h.resumed).toEqual([]);
  });

  test('repeat capacity: v1 initial preflight needs no prior mission but honors one if present', async () => {
    const episodeStartedAt = Date.parse('2026-11-16T00:00:00.000Z');
    const first = { threadId: thread, turnId: 'first', phase: 'preflight' as const, attempts: 0,
      observedGoalId: goalId, episodeStartedAt, retryAt: episodeStartedAt + 30_000 };
    const h = harness();
    await h.auto.restore([first]);
    await h.advance(30_000);
    expect(h.resumed).toHaveLength(1);
    const changed = harness();
    await changed.auto.restore([{ ...first, goalId, missionRevision: 0 }]);
    await changed.advance(30_000);
    expect(changed.resumed).toEqual([]);
  });

  test('follows the incident: an immediate repeat failure backs off to 2 min, then 5 min', async () => {
    const h = harness();
    await h.failTurn('t1', 60 * 60_000);
    await h.advance(30_000);
    h.resumedByUs();
    await h.failTurn('t2', 6_000);
    expect(h.pending().length).toBe(1);
    expect(h.auto.state(thread)).toMatchObject({ state: 'scheduled', attempt: 2 });
    await h.advance(119_999);
    expect(h.resumed.length).toBe(1);
    await h.advance(1);
    expect(h.resumed.length).toBe(2);
    h.resumedByUs();
    await h.failTurn('t3', 6_000);
    expect(h.auto.state(thread)).toMatchObject({ state: 'scheduled', attempt: 3 });
    await h.advance(300_000);
    expect(h.resumed.length).toBe(3);
  });

  test('stops after the bounded window and leaves the Goal blocked with a recorded reason', async () => {
    const g = harness();
    let attempts = 0;
    for (let index = 1; index < 50; index += 1) {
      await g.failTurn(`u${index}`, 1_000);
      const state = g.auto.state(thread);
      if (state?.state !== 'scheduled') break;
      await g.advance(goalAutoResumeDelayMs(attempts));
      attempts += 1;
      g.resumedByUs();
    }
    expect(g.resumed.length).toBe(attempts);
    expect(attempts).toBeGreaterThan(4);
    expect(attempts).toBeLessThan(15);
    const final = g.auto.state(thread);
    expect(final?.state).toBe('exhausted');
    expect(final && 'reason' in final ? final.reason : '').toContain('model at capacity since');
    expect(g.logs.some(line => line.startsWith('[goal-auto-resume] gave up'))).toBe(true);
    expect(g.pending()).toEqual([]);
    const totalDelay = Array.from({ length: attempts }, (_, index) => goalAutoResumeDelayMs(index)).reduce((a, b) => a + b, 0);
    expect(totalDelay).toBeLessThanOrEqual(GOAL_AUTO_RESUME_WINDOW_MS);
  });

  test('a progressing turn resets the attempt counter and window', async () => {
    const h = harness();
    await h.failTurn('t1', 1_000);
    await h.advance(30_000);
    h.resumedByUs();
    await h.failTurn('t2', 1_000);
    expect(h.auto.state(thread)).toMatchObject({ attempt: 2 });
    await h.advance(120_000);
    h.resumedByUs();
    // This continuation runs long enough to count as progress before failing.
    await h.failTurn('t3', 20 * 60_000);
    expect(h.auto.state(thread)).toMatchObject({ state: 'scheduled', attempt: 1 });
    await h.advance(30_000);
    h.resumedByUs();
    // A completed turn also resets.
    h.send('turn/started', { threadId: thread, turn: { id: 't4' } });
    h.send('turn/completed', { threadId: thread, turn: { id: 't4', status: 'completed', error: null, durationMs: 1_000, items: [] } });
    await h.failTurn('t5', 1_000);
    expect(h.auto.state(thread)).toMatchObject({ state: 'scheduled', attempt: 1 });
  });

  test('a changed revision is never overridden', async () => {
    const h = harness({ resume: async () => { throw new GoalRevisionConflictError(); } });
    await h.failTurn('t1', 1_000);
    await h.advance(30_000);
    expect(h.resumed.length).toBe(1);
    expect(h.auto.state(thread)).toBeNull();
    expect(h.pending()).toEqual([]);
    expect(h.logs.some(line => line.includes('reason=goal-changed'))).toBe(true);
  });

  test('an unconfirmed resume is not resubmitted', async () => {
    const h = harness({ resume: async () => { throw new GoalMutationUnconfirmedError('deadline'); } });
    await h.failTurn('t1', 1_000);
    await h.advance(30_000);
    await h.advance(60 * 60_000);
    expect(h.resumed.length).toBe(1);
    expect(h.pending()).toEqual([]);
  });

  test('cold uncertainty survives turn starts, thread-only clear, duplicate capacity and shutdown', async () => {
    let disk: ReturnType<GoalAutoResume['snapshot']> = [];
    const persist = (entries: typeof disk) => { disk = JSON.parse(JSON.stringify(entries)); };
    const h = harness({ persist, resume: async () => { throw new GoalMutationUnconfirmedError('deadline'); } });
    await h.failTurn('original', 1_000);
    await h.advance(30_000);
    const saved = disk;
    expect(saved).toMatchObject([{ phase: 'uncertain', turnId: 'original', attempts: 1 }]);
    h.auto.stop();
    const cold = harness({ persist });
    await cold.auto.restore(disk);
    for (const turnId of ['original', 'different']) {
      cold.send('turn/started', { threadId: thread, turn: { id: turnId } });
      expect(disk).toEqual(saved);
    }
    cold.send('thread/goal/cleared', { threadId: thread });
    expect(disk).toEqual(saved);
    await cold.failTurn('original', 1_000);
    await cold.advance(300_000);
    expect(cold.resumed).toEqual([]);
    expect(disk).toEqual(saved);
    expect(cold.auto.state(thread)).toMatchObject({ outcome: 'unconfirmed' });
    cold.auto.stop();
    expect(disk).toEqual(saved);
  });

  test('shutdown during mixed-ledger restore leaves both durable entries intact', async () => {
    const expected: ThreadGoalRevision = { goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: 7 };
    const entry = { goalId, missionRevision: 1, expected, attempts: 1,
      episodeStartedAt: Date.parse('2026-11-16T00:00:00.000Z'),
      retryAt: Date.parse('2026-11-16T00:00:30.000Z') };
    const scheduledThread = '00000000-0000-4000-8000-000000000002';
    const saved: ReturnType<GoalAutoResume['snapshot']> = [
      { ...entry, threadId: scheduledThread, turnId: 'pending', phase: 'scheduled' },
      { ...entry, threadId: thread, turnId: 'original', phase: 'uncertain' },
    ];
    let disk = saved;
    let reads = 0;
    let finishRead!: (value: ThreadGoalRevision) => void;
    const revision = new Promise<ThreadGoalRevision>(resolve => { finishRead = resolve; });
    const h = harness({ revision: () => { reads++; return revision; }, persist: entries => { disk = entries; } });
    const restoring = h.auto.restore(disk);
    expect(reads).toBe(1);
    expect(h.auto.state(thread)).toMatchObject({ outcome: 'unconfirmed', expected });
    h.auto.stop();
    finishRead(expected);
    await restoring;
    expect(disk).toEqual(saved);
    expect(h.pending()).toEqual([]);
    expect(h.resumed).toEqual([]);
    const cold = harness();
    await cold.auto.restore(disk);
    expect(cold.auto.state(thread)).toMatchObject({ outcome: 'unconfirmed', expected });
    expect(cold.auto.state(scheduledThread)).toMatchObject({ state: 'scheduled' });
  });

  test('startup cancellation preserves a later unchecked scheduled entry for cold restore', async () => {
    const expected: ThreadGoalRevision = { goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: 7 };
    const other = '00000000-0000-4000-8000-000000000002';
    const startedAt = Date.parse('2026-11-16T00:00:00.000Z');
    const saved: ReturnType<GoalAutoResume['snapshot']> = [
      { threadId: thread, turnId: 'first', goalId, missionRevision: 1, expected,
        attempts: 1, episodeStartedAt: startedAt, retryAt: startedAt + 30_000, phase: 'scheduled' },
      { threadId: other, turnId: 'second', goalId, missionRevision: 1, expected,
        attempts: 2, episodeStartedAt: startedAt, retryAt: startedAt + 120_000, phase: 'scheduled' },
    ];
    let disk = saved;
    let reads = 0;
    let resolveRead!: (value: ThreadGoalRevision) => void;
    const revision = new Promise<ThreadGoalRevision>(resolve => { resolveRead = resolve; });
    const h = harness({ revision: () => { reads++; return revision; },
      persist: entries => { disk = JSON.parse(JSON.stringify(entries)); } });
    const restoring = h.auto.restore(disk);
    expect(reads).toBe(1);
    h.send('turn/started', { threadId: thread, turn: { id: 'fresh-first' } });
    const checkpoint = disk;
    h.auto.stop();
    resolveRead(expected);
    await restoring;
    expect(checkpoint).toEqual([saved[1]]);
    expect(disk).toEqual(checkpoint);
    expect(h.pending()).toEqual([]);
    expect(h.resumed).toEqual([]);
    let finishVerification!: (sameTurn: boolean) => void;
    const verification = new Promise<boolean>(resolve => { finishVerification = resolve; });
    let verified = 0;
    const cold = harness({ verifyFailedTurn: () => { verified++; return verification; } });
    const coldRestoring = cold.auto.restore(checkpoint);
    await cold.settle();
    expect(verified).toBe(1);
    expect(cold.pending()).toEqual([]);
    expect(cold.resumed).toEqual([]);
    finishVerification(true);
    await coldRestoring;
    expect(cold.auto.state(thread)).toBeNull();
    expect(cold.auto.state(other)).toEqual({ state: 'scheduled', attempt: 3, retryAt: startedAt + 120_000 });
    expect(cold.resumed).toEqual([]);
    cold.auto.stop();
  });

  test('only a newer blocked revision and independently verified fresh turn supersede uncertainty', async () => {
    let lifecycleRevision = 8;
    let verified = false;
    const h = harness({
      revision: () => ({ goalId, status: 'blocked', missionRevision: 1, lifecycleRevision }),
      verifyFailedTurn: () => verified,
    });
    const expected: ThreadGoalRevision = { goalId, status: 'blocked', missionRevision: 1, lifecycleRevision };
    await h.auto.restore([{ threadId: thread, turnId: 'old', goalId, missionRevision: 1, expected,
      phase: 'uncertain', attempts: 1, episodeStartedAt: Date.parse('2026-11-16T00:00:00.000Z'),
      retryAt: Date.parse('2026-11-16T00:00:30.000Z') }]);
    lifecycleRevision = 9;
    await h.failTurn('unverified', 1_000);
    expect(h.auto.state(thread)).toMatchObject({ outcome: 'unconfirmed', expected });
    lifecycleRevision = 8;
    verified = true;
    await h.failTurn('old-revision', 1_000);
    expect(h.auto.state(thread)).toMatchObject({ outcome: 'unconfirmed', expected });
    lifecycleRevision += 1;
    await h.failTurn('fresh', 1_000, undefined, 'goal-first');
    expect(h.auto.state(thread)).toMatchObject({ state: 'scheduled', attempt: 2 });
    await h.advance(120_000);
    expect(h.resumed).toEqual([{ ...expected, lifecycleRevision }]);
  });

  test('cancellation leaves the submitted tuple until its exact RPC settles', async () => {
    let confirm!: () => void;
    const h = harness({ resume: async () => new Promise<void>(resolve => { confirm = resolve; }) });
    await h.failTurn('original', 1_000);
    await h.advance(30_000);
    const submitted = h.auto.snapshot();
    expect(submitted).toMatchObject([{ phase: 'uncertain', turnId: 'original' }]);
    h.send('turn/started', { threadId: thread, turn: { id: 'different' } });
    h.send('turn/completed', { threadId: thread, turn: { id: 'different', status: 'completed' } });
    h.send('thread/goal/cleared', { threadId: thread });
    expect(h.auto.snapshot()).toEqual(submitted);
    confirm();
    await h.settle();
    expect(h.auto.snapshot()).toEqual([]);
    expect(h.resumed).toHaveLength(1);
  });

  test('a clear hint during fresh-turn verification cannot replace the submitted tuple', async () => {
    let verify!: (value: boolean) => void;
    const h = harness({
      revision: () => ({ goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: 9 }),
      verifyFailedTurn: () => new Promise(resolve => { verify = resolve; }),
    });
    const expected: ThreadGoalRevision = { goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: 8 };
    await h.auto.restore([{ threadId: thread, turnId: 'old', goalId, missionRevision: 1, expected,
      phase: 'uncertain', attempts: 1, episodeStartedAt: Date.parse('2026-11-16T00:00:00.000Z'),
      retryAt: Date.parse('2026-11-16T00:00:30.000Z') }]);
    const saved = h.auto.snapshot();
    await h.failTurn('fresh', 1_000);
    expect(verify).toBeDefined();
    h.send('thread/goal/cleared', { threadId: thread });
    verify(true);
    await h.advance(120_000);
    expect(h.auto.snapshot()).toEqual(saved);
    expect(h.resumed).toEqual([]);
  });

  test('a late uncertain A resume does not exhaust a replacement B episode', async () => {
    const replacementId = '00000000-0000-4000-8000-0000000000bb';
    let nativeId = goalId;
    let rejectA: ((error: Error) => void) | undefined;
    const h = harness({ notificationGoalId: () => nativeId,
      revision: () => ({ goalId: nativeId, status: 'blocked', missionRevision: 1, lifecycleRevision: 8 }),
      resume: async () => new Promise<void>((_resolve, reject) => { rejectA = reject; }) });
    await h.failTurn('old', 1_000);
    await h.advance(30_000);
    expect(rejectA).toBeDefined();
    nativeId = replacementId;
    await h.failTurn('replacement', 1_000);
    expect(h.auto.state(thread)).toMatchObject({ state: 'scheduled', attempt: 1 });
    rejectA!(new GoalMutationUnconfirmedError('native_error'));
    await h.settle();
    expect(h.auto.state(thread)).toMatchObject({ state: 'scheduled', attempt: 1 });
    expect(h.auto.snapshot()).toMatchObject([{ goalId: replacementId, turnId: 'replacement',
      phase: 'scheduled' }]);
  });

  test('does not schedule when the Goal is no longer blocked or its revision is unavailable', async () => {
    const h = harness({ revision: () => ({ goalId, status: 'active', missionRevision: 1, lifecycleRevision: 9 }) });
    await h.failTurn('t1', 1_000);
    expect(h.pending()).toEqual([]);
    const u = harness({ revision: () => { throw new Error('old runtime'); } });
    await u.failTurn('t1', 1_000);
    expect(u.pending()).toHaveLength(1);
    expect(u.resumed).toEqual([]);
    expect(u.logs.some(line => line.includes('reason=goal-revision-unavailable'))).toBe(true);
  });

  test('ignores non-transient failures and blocks not caused by a turn', async () => {
    const h = harness();
    await h.failTurn('t1', 1_000, { message: "You've hit your usage limit.", codexErrorInfo: 'usageLimitExceeded' });
    await h.failTurn('t2', 1_000, { message: 'Unauthorized', codexErrorInfo: 'unauthorized' });
    await h.failTurn('t3', 1_000, { message: 'context', codexErrorInfo: 'contextWindowExceeded' });
    h.send('turn/started', { threadId: thread, turn: { id: 't4' } });
    h.send('turn/completed', { threadId: thread, turn: { id: 't4', status: 'interrupted', error: null, durationMs: 1, items: [] } });
    h.send('thread/goal/updated', { threadId: thread, turnId: null, goal: { threadId: thread, objective: 'o', status: 'blocked' } });
    await h.settle();
    expect(h.pending()).toEqual([]);
    expect(h.resumed).toEqual([]);
  });

  test('cancels the pending resume when anyone resumes, pauses, clears or completes the Goal', async () => {
    for (const [method, status] of [
      ['thread/goal/updated', 'active'],
      ['thread/goal/updated', 'paused'],
      ['thread/goal/updated', 'complete'],
      ['thread/goal/cleared', null],
    ] as const) {
      const h = harness();
      await h.failTurn('t1', 1_000);
      expect(h.pending().length).toBe(1);
      h.send(method, status
        ? { threadId: thread, turnId: null, goal: { threadId: thread, objective: 'o', status } }
        : { threadId: thread });
      expect(h.pending()).toEqual([]);
      await h.advance(60 * 60_000);
      expect(h.resumed).toEqual([]);
      expect(h.logs.some(line => line.startsWith('[goal-auto-resume] cancelled'))).toBe(true);
    }
  });

  test('cancels when a new turn starts and on shutdown', async () => {
    const h = harness();
    await h.failTurn('t1', 1_000);
    h.send('turn/started', { threadId: thread, turn: { id: 'user-turn' } });
    expect(h.pending()).toEqual([]);
    await h.advance(60 * 60_000);
    expect(h.resumed).toEqual([]);

    const s = harness();
    await s.failTurn('t1', 1_000);
    s.auto.stop();
    expect(s.pending()).toEqual([]);
    await s.advance(60 * 60_000);
    await s.failTurn('t2', 1_000);
    expect(s.pending()).toEqual([]);
    expect(s.resumed).toEqual([]);
  });

  test('a cancellation during the revision read prevents scheduling', async () => {
    let release: (value: ThreadGoalRevision) => void = () => {};
    const h = harness();
    const slow = new GoalAutoResume({
      now: () => 0, setTimer: (callback, delayMs) => h.timers.push({ at: delayMs, callback, cleared: false }),
      clearTimer: () => {}, resume: async () => {}, log: () => {},
      readRevision: () => new Promise(resolve => { release = resolve; }),
    });
    const send = (method: string, params: Record<string, unknown>) =>
      slow.handleNotification({ method, params } as unknown as AppServerNotification);
    send('turn/completed', { threadId: thread, turn: { id: 't1', status: 'failed',
      error: { message: CAPACITY, codexErrorInfo: 'serverOverloaded' }, durationMs: 1, items: [] } });
    send('thread/goal/updated', { threadId: thread, turnId: 't1', goal: { status: 'blocked' } });
    send('thread/goal/updated', { threadId: thread, turnId: null, goal: { status: 'paused' } });
    release({ goalId, status: 'blocked', missionRevision: 1, lifecycleRevision: 1 });
    await h.settle();
    expect(h.timers).toEqual([]);
  });

  test('never runs two timers for one thread', async () => {
    const h = harness();
    await h.failTurn('t1', 1_000);
    // A duplicate block notification for the same failure replaces, not adds.
    h.send('turn/completed', { threadId: thread, turn: { id: 't1', status: 'failed',
      error: { message: CAPACITY, codexErrorInfo: 'serverOverloaded' }, durationMs: 1_000, items: [] } });
    h.send('thread/goal/updated', { threadId: thread, turnId: 't1', goalId, goal: { status: 'blocked' } });
    await h.settle();
    expect(h.pending().length).toBe(1);
    await h.advance(30_000);
    expect(h.resumed.length).toBe(1);
  });
});
