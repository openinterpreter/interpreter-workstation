import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GoalAutoResume, type GoalAutoResumeState } from '../../src/lib/codex/goal-auto-resume';
import type { ThreadGoalRevision } from '../../src/lib/codex/goal-revision';
import type { AppServerNotification } from '../../src/lib/codex/protocol';
import { CodexAppServerClient } from '../../src/lib/codex/app-server-client';
import {
  GOAL_NOTICE_RECONCILE_LIMIT,
  GOAL_NOTICE_SETTLE_MS,
  GoalNotices,
  goalNoticeDue,
  readStartupGoalObservation,
  type ObservedGoal,
} from './goalNotices';
import type { SubmissionSender } from './nativeSubmissionJournal';
import {
  LEGACY_ASSIGNER_PROOF_BEFORE,
  OUTCOME_RETURN_LIMIT,
  OutcomeReturns,
  outcomeReturnId,
  goalNoticeId,
  goalNoticeSummary,
  type GoalAssigner,
  type GoalRefusal,
  type GoalNotice,
  type GoalUnroutedReason,
} from './outcomeReturns';

const thread = '00000000-0000-4000-8000-000000000001';
const sender: SubmissionSender = { computer: 'peer-host', thread: 'origin_thread' };
const OBJECTIVE = 'Process every item in the confidential manifest';
/** Goals are seen as they are created, so a binding from senders is in time. */
const CREATED = Math.floor(Date.now() / 1000) - 30;
/** A Goal created before any release could bind an assigner (legacy records). */
const OLD = 1_700_000_000;
const GOAL_ID = '11111111-2222-4333-8444-555555555555';

type Timer = { at: number; callback: () => void; cleared: boolean };
type Recorded = { threadId: string; sender?: SubmissionSender; unrouted?: GoalUnroutedReason; notice: GoalNotice };

function harness(options: { sender?: SubmissionSender | null; settleMs?: number; store?: OutcomeReturns;
  refuse?: () => boolean;
  capacityState?: (threadId: string) => GoalAutoResumeState | null;
  refreshTerminal?: (threadId: string, autoResume: Map<string, GoalAutoResumeState>) => Promise<void>;
  goalRead?: (goal: ObservedGoal | null) => Promise<ObservedGoal | null>;
  revisionRead?: (revision: ThreadGoalRevision | null) => Promise<ThreadGoalRevision | null> } = {}) {
  let now = Date.parse('2026-11-16T00:00:00.000Z');
  let updatedAt = CREATED;
  const timers: Timer[] = [];
  const recorded: Recorded[] = [];
  const autoResume = new Map<string, GoalAutoResumeState>();
  const goals = new Map<string, ObservedGoal>();
  const reads: string[] = [];
  const unreadable = new Set<string>();
  const logs: string[] = [];
  const senders = new Map<string, SubmissionSender>();
  /** Assigner overrides; otherwise a thread's sender is its bound assigner. */
  const assigners = new Map<string, GoalAssigner>();
  const binds: Array<{ threadId: string; goalCreatedAt: number; turnId: string | null; goalId?: string }> = [];
  let revision: ThreadGoalRevision | null = null;
  if (options.sender !== null) senders.set(thread, options.sender ?? sender);
  const store = options.store;
  let onRoom: (() => void) | undefined;
  let refused: GoalRefusal[] = [];
  const notices = new GoalNotices({
    recovery: store ?? {
      onGoalRoom: listener => { onRoom = listener; return () => { onRoom = undefined; }; },
      refusedGoals: async () => ({ rows: refused, room: 1 }),
      forgetRefusal: async () => { refused = []; },
      supersedeRefusal: async () => {},
    },
    now: () => now,
    setTimer: (callback, delayMs) => {
      const timer = { at: now + delayMs, callback, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: handle => { (handle as Timer).cleared = true; },
    bindAssigner: async (threadId, goalCreatedAt, turnId, goalId) => {
      binds.push({ threadId, goalCreatedAt, turnId, ...(goalId && { goalId }) });
      if (store) return store.bindGoalAssigner(threadId, goalCreatedAt, turnId, goalId);
      const known = assigners.get(threadId);
      if (known) return known;
      const to = senders.get(threadId);
      return to ? { threadId, goalCreatedAt, sender: to, source: 'sole_sender' } : null;
    },
    existingAssigner: (threadId, goalCreatedAt, goalId) => {
      if (store) return store.existingGoalAssigner(threadId, goalCreatedAt, goalId);
      const to = senders.get(threadId);
      return assigners.get(threadId) ?? (to ? { threadId, goalCreatedAt, goalId, sender: to, source: 'sole_sender' } : null);
    },
    lastNotice: async threadId => {
      if (store) {
        const last = store.lastGoalNotice(threadId);
        return last && (store.lastGoalNoticeUnrouted(threadId) ? { ...last, unrouted: true } : last);
      }
      return [...recorded].reverse().find(item => item.threadId === threadId)?.notice ?? null;
    },
    record: async (threadId, assigner, notice, recordOptions) => {
      if (options.refuse?.()) {
        if (recordOptions?.retainOnFull && 'sender' in assigner && notice.goalId &&
            notice.missionRevision !== undefined && notice.lifecycleRevision !== undefined) {
          refused = [{ token: GOAL_ID, threadId, sender: assigner.sender,
            perRecipient: !!recordOptions.perRecipient, notice: notice as GoalRefusal['notice'] }];
        }
        return false;
      }
      if (recordOptions?.recovery) refused = [];
      if (store) return store.noticeGoal(threadId, assigner, notice, recordOptions);
      recorded.push('sender' in assigner ? { threadId, sender: assigner.sender, notice }
        : { threadId, unrouted: assigner.unrouted, notice });
    },
    readRevision: async threadId => {
      const read = options.revisionRead ? await options.revisionRead(revision) : revision;
      return read && { createdAt: goals.get(threadId)?.createdAt ?? CREATED,
        updatedAt: goals.get(threadId)?.updatedAt ?? updatedAt, revision: read };
    },
    autoResumeState: threadId => options.capacityState ? options.capacityState(threadId) : autoResume.get(threadId) ?? null,
    refreshAutoResumeIdentity: async threadId => { await options.refreshTerminal?.(threadId, autoResume); },
    recentSenderThreads: async limit => store ? store.recentSenderThreads(limit) : [...senders.keys()].slice(0, limit),
    readGoal: async threadId => {
      reads.push(threadId);
      if (unreadable.has(threadId)) throw Error(`thread not loaded: ${OBJECTIVE}`);
      const goal = goals.get(threadId) ?? null;
      return options.goalRead ? options.goalRead(goal) : goal;
    },
    log: line => { logs.push(line); },
    settleMs: options.settleMs,
  });
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
  const send = (method: string, params: Record<string, unknown>) =>
    notices.handleNotification({ method, params } as unknown as AppServerNotification);
  return {
    notices, recorded, autoResume, goals, reads, unreadable, logs, senders, timers, assigners, binds,
    release: async () => { onRoom?.(); await flush(); },
    setRevision: (value: ThreadGoalRevision | null) => { revision = value; },
    advance: async (ms: number) => {
      now += ms;
      for (const timer of [...timers]) {
        if (!timer.cleared && timer.at <= now) { timer.cleared = true; timer.callback(); }
      }
      await flush();
    },
    /** A native Goal update; objective text is present, as on the wire. */
    goal: (status: string, turnId: string | null = null, threadId = thread, goalId?: string, createdAt = CREATED) => {
      updatedAt += 1;
      send('thread/goal/updated', { threadId, turnId, ...(goalId && { goalId }),
        goal: { threadId, objective: OBJECTIVE, status, tokenBudget: null, tokensUsed: 10, timeUsedSeconds: 5,
          createdAt, updatedAt } });
    },
    failedTurn: (turnId: string, threadId = thread) =>
      send('turn/completed', { threadId, turn: { id: turnId, status: 'failed', items: [],
        error: { message: 'boom', codexErrorInfo: null } } }),
    cleared: () => send('thread/goal/cleared', { threadId: thread }),
    updatedAt: () => updatedAt,
    flush,
  };
}

const statuses = (h: ReturnType<typeof harness>) => h.recorded.map(item => item.notice.status);

describe('goal notices', () => {
  test('each stopped status and complete is reported once after the settle delay', async () => {
    for (const [status, turnId, failed, reason] of [
      ['blocked', 'turn_1', true, 'turn_error'],
      ['blocked', 'turn_1', false, 'changed_during_turn'],
      ['blocked', null, false, 'changed_outside_turn'],
      ['paused', null, false, 'changed_outside_turn'],
      ['usageLimited', 'turn_1', true, 'usage_limit'],
      ['budgetLimited', 'turn_1', false, 'budget_limit'],
      ['complete', 'turn_1', false, 'changed_during_turn'],
    ] as const) {
      const h = harness();
      h.goal('active');
      if (failed) h.failedTurn('turn_1');
      h.goal(status, turnId);
      await h.advance(GOAL_NOTICE_SETTLE_MS - 1);
      expect(h.recorded).toEqual([]);
      await h.advance(1);
      expect(h.recorded).toEqual([{ threadId: thread, sender, notice: { status, previousStatus: 'active', reason,
        createdAt: CREATED, updatedAt: h.updatedAt() } }]);
      // The same settled state is never reported twice.
      h.goal(status, turnId);
      await h.advance(GOAL_NOTICE_SETTLE_MS);
      expect(h.recorded).toHaveLength(1);
    }
  });

  test('active again is reported only after an earlier stopped notice', async () => {
    const h = harness();
    h.goal('active');
    h.goal('paused');
    h.goal('active');
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded).toEqual([]);
    h.goal('blocked');
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    h.goal('active');
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded.map(item => [item.notice.status, item.notice.previousStatus, item.notice.reason])).toEqual([
      ['blocked', 'active', 'changed_outside_turn'], ['active', 'blocked', 'changed_outside_turn']]);
    // Usage accounting on an active Goal reports nothing further.
    h.goal('active', 'turn_9');
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded).toHaveLength(2);
    // Complete is final: a later active Goal is not "active again".
    h.goal('complete', 'turn_9');
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    h.goal('active');
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(statuses(h)).toEqual(['blocked', 'active', 'complete']);
  });

  test('flapping coalesces into at most one notice per settled state', async () => {
    const h = harness();
    h.goal('active');
    h.goal('blocked');
    await h.advance(10_000);
    h.goal('active');
    await h.advance(10_000);
    h.goal('blocked');
    await h.advance(10_000);
    h.goal('active');
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded).toEqual([]);
    h.goal('blocked');
    await h.advance(10_000);
    h.goal('active');
    await h.advance(10_000);
    h.goal('blocked');
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(statuses(h)).toEqual(['blocked']);
    // blocked -> active -> blocked inside one window after a blocked notice: nothing new.
    h.goal('active');
    await h.advance(5_000);
    h.goal('blocked');
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(statuses(h)).toEqual(['blocked']);
  });

  test('a thread with no known sender sends and stores nothing', async () => {
    const h = harness({ sender: null });
    h.goal('active');
    h.goal('blocked');
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded).toEqual([]);
    h.goals.set(thread, { status: 'blocked', createdAt: CREATED, updatedAt: 5 });
    await h.notices.reconcile();
    expect(h.reads).toEqual([]);
    expect(h.recorded).toEqual([]);
  });

  test('a capacity block that will be resumed automatically is reported once as pending, then as active again', async () => {
    const h = harness();
    h.goal('active');
    h.failedTurn('turn_1');
    h.goal('blocked', 'turn_1');
    const blockedAt = h.updatedAt();
    h.autoResume.set(thread, { state: 'scheduled', attempt: 1, retryAt: Date.parse('2026-11-16T00:00:30.000Z') });
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded).toEqual([{ threadId: thread, sender, notice: { status: 'blocked', previousStatus: 'active',
      reason: 'capacity_retry_pending', createdAt: CREATED, updatedAt: blockedAt } }]);
    // The resume works.
    h.autoResume.set(thread, { state: 'waiting', attempt: 1 });
    await h.advance(10_000);
    h.goal('active');
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded.map(item => [item.notice.status, item.notice.reason])).toEqual([
      ['blocked', 'capacity_retry_pending'], ['active', 'changed_outside_turn']]);
  });

  test('a pending capacity resume is reported once per block, and again with its final reason when it gives up', async () => {
    const h = harness();
    h.goal('active');
    h.failedTurn('turn_1');
    h.goal('blocked', 'turn_1');
    const blockedAt = h.updatedAt();
    h.autoResume.set(thread, { state: 'scheduled', attempt: 1, retryAt: Date.parse('2026-11-16T00:00:30.000Z') });
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    // The next attempt is scheduled without the Goal ever settling active: no second transient notice.
    h.autoResume.set(thread, { state: 'scheduled', attempt: 2, retryAt: Date.parse('2026-11-16T00:03:00.000Z') });
    await h.advance(30_000);
    expect(h.recorded).toHaveLength(1);
    // The resume gives up; the Goal's status and times are unchanged.
    h.setRevision({ goalId: GOAL_ID, status: 'blocked', missionRevision: 2, lifecycleRevision: 5 });
    h.autoResume.set(thread, { state: 'exhausted', reason: 'model at capacity since …',
      expected: { goalId: GOAL_ID, status: 'blocked', missionRevision: 2, lifecycleRevision: 5 } });
    await h.advance(150_000);
    expect(h.recorded.map(item => item.notice)).toEqual([
      { status: 'blocked', previousStatus: 'active', reason: 'capacity_retry_pending', createdAt: CREATED,
        updatedAt: blockedAt },
      { status: 'blocked', previousStatus: 'active', reason: 'model_capacity_exhausted', createdAt: CREATED,
        updatedAt: blockedAt, goalId: GOAL_ID, missionRevision: 2, lifecycleRevision: 5 },
    ]);
    const [transient, final] = h.recorded.map(item => goalNoticeId(thread, item.notice));
    expect(transient).not.toBe(final);
    // The final outcome is never reported twice.
    await h.advance(GOAL_NOTICE_SETTLE_MS * 4);
    expect(h.recorded).toHaveLength(2);
  });

  test('an ambiguous capacity CAS sends a fixed unconfirmed owner notice, not exhaustion', async () => {
    const h = harness();
    h.setRevision({ goalId: GOAL_ID, status: 'blocked', missionRevision: 2, lifecycleRevision: 5 });
    h.goal('active');
    h.failedTurn('turn_1');
    h.goal('blocked', 'turn_1', thread, GOAL_ID);
    h.autoResume.set(thread, { state: 'exhausted', outcome: 'unconfirmed',
      reason: 'model capacity resume outcome unconfirmed',
      expected: { goalId: GOAL_ID, status: 'blocked', missionRevision: 2, lifecycleRevision: 5 } });
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded[0]?.notice.reason).toBe('resume_result_unconfirmed');
    expect(h.recorded[0]?.notice.goalId).toBe(GOAL_ID);
  });

  for (const finish of ['journal-refused', 'confirmed', 'lost-response'] as const) {
    test(`capacity dispatch evidence reaches the exact assigner: ${finish}`, async () => {
      const expected = { goalId: GOAL_ID, status: 'blocked' as const, missionRevision: 2, lifecycleRevision: 5 };
      let dispatch: (() => void) | undefined;
      let calls = 0;
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const completion = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
      let saved: ReturnType<GoalAutoResume['snapshot']> = [];
      let now = Date.parse('2026-11-16T00:00:00.000Z');
      const auto = new GoalAutoResume({
        now: () => now,
        setTimer: (callback, delay) => {
          dispatch = () => { now += delay; callback(); };
          return callback;
        },
        clearTimer: () => { dispatch = undefined; },
        readRevision: async () => expected,
        resume: async () => { calls++; await completion; },
        persist: rows => {
          if (finish === 'journal-refused' && rows.some(row => row.phase === 'uncertain')) {
            throw new Error('synthetic refused fsync');
          }
          saved = structuredClone(rows);
        },
        log: () => {},
      });
      const h = harness({ capacityState: id => auto.state(id) });
      h.setRevision(expected);
      const notify = (method: string, params: Record<string, unknown>) =>
        auto.handleNotification({ method, params: { ...params, threadId: thread } } as unknown as AppServerNotification);
      notify('turn/completed', { turn: { id: 'turn_1', status: 'failed', error: { codexErrorInfo: 'serverOverloaded' } } });
      notify('thread/goal/updated', { turnId: 'turn_1', goalId: GOAL_ID, goal: { status: 'blocked', createdAt: CREATED } });
      h.goal('blocked', 'turn_1', thread, GOAL_ID);
      await h.flush();
      expect(auto.state(thread)?.state).toBe('scheduled');
      const fire = dispatch!;
      dispatch = undefined;
      fire();
      await h.advance(GOAL_NOTICE_SETTLE_MS);
      if (finish === 'journal-refused') {
        expect(saved.map(row => row.phase)).toEqual(['scheduled']);
        expect(auto.snapshot().map(row => row.phase)).toEqual(['uncertain']);
        expect(h.recorded).toHaveLength(1);
        expect(h.recorded[0]).toMatchObject({ sender, notice: { ...expected, reason: 'capacity_resume_not_submitted' } });
      } else {
        expect(saved.map(row => row.phase)).toEqual(['uncertain']);
        expect(calls).toBe(1);
        expect(auto.state(thread)?.state).toBe('in_flight');
        expect(h.recorded).toEqual([]);
        expect(h.timers.filter(timer => !timer.cleared)).toHaveLength(0);
        await h.advance(600_000);
        expect(h.recorded).toEqual([]);
        if (finish === 'confirmed') resolve();
        else reject(new Error('synthetic lost response'));
        await h.flush();
        await h.advance(GOAL_NOTICE_SETTLE_MS);
        if (finish === 'confirmed') {
          expect(saved).toEqual([]);
          expect(h.recorded).toEqual([]);
        } else {
          expect(h.recorded).toHaveLength(1);
          expect(h.recorded[0]).toMatchObject({ sender, notice: { ...expected, reason: 'resume_result_unconfirmed' } });
        }
      }
      await h.advance(600_000);
      expect(dispatch).toBeUndefined();
      expect(calls).toBe(finish === 'journal-refused' ? 0 : 1);
      expect(h.recorded).toHaveLength(finish === 'confirmed' ? 0 : 1);
      h.notices.stop();
      auto.stop();
    });
  }

  test('startup never records an old capacity episode under a newer lifecycle revision', async () => {
    let reads = 0;
    const expected = { goalId: GOAL_ID, status: 'blocked' as const, missionRevision: 2, lifecycleRevision: 5 };
    const h = harness({ revisionRead: async () => ++reads < 3 ? expected : { ...expected, lifecycleRevision: 6 } });
    h.goals.set(thread, { status: 'blocked', createdAt: CREATED, updatedAt: CREATED + 9 });
    h.autoResume.set(thread, { state: 'exhausted', outcome: 'unconfirmed', reason: 'capacity', expected });
    await h.notices.reconcile();
    await h.advance(5 * 60_000);
    expect(reads).toBe(3);
    expect(h.recorded).toEqual([]);
  });

  test('a live unconfirmed capacity notice retries the exact read once, to the same assigner', async () => {
    let reads = 0;
    const h = harness({ revisionRead: async revision => {
      if (++reads === 1) throw Error('unavailable');
      return revision;
    } });
    const expected = { goalId: GOAL_ID, status: 'blocked' as const, missionRevision: 2, lifecycleRevision: 5 };
    h.setRevision(expected);
    h.goal('blocked', 'turn_1', thread, GOAL_ID);
    h.autoResume.set(thread, { state: 'exhausted', outcome: 'unconfirmed', reason: 'capacity', expected });
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded).toEqual([]);
    await h.advance(5 * 60_000);
    await h.advance(5 * 60_000);
    expect(reads).toBe(2);
    expect(h.recorded).toEqual([{ threadId: thread, sender, notice: {
      ...expected, reason: 'resume_result_unconfirmed', createdAt: CREATED, updatedAt: h.updatedAt(),
    } }]);
  });

  test('startup final read unavailability gets one bounded exact retry', async () => {
    let reads = 0;
    const expected = { goalId: GOAL_ID, status: 'blocked' as const, missionRevision: 2, lifecycleRevision: 5 };
    const h = harness({ revisionRead: async () => {
      if (++reads === 3) throw Error('temporarily unavailable after bind');
      return expected;
    } });
    h.goals.set(thread, { status: 'blocked', createdAt: CREATED, updatedAt: CREATED + 9 });
    h.autoResume.set(thread, { state: 'exhausted', outcome: 'unconfirmed', reason: 'capacity', expected });
    await h.notices.reconcile();
    expect(reads).toBe(3);
    expect(h.recorded).toEqual([]);
    await h.advance(5 * 60_000);
    await h.advance(5 * 60_000);
    expect(reads).toBe(5);
    expect(h.recorded).toEqual([{ threadId: thread, sender, notice: {
      ...expected, reason: 'resume_result_unconfirmed', createdAt: CREATED, updatedAt: CREATED + 9,
    } }]);
  });

  test('backoff does not follow a superseding episode or repeat an unavailable retry', async () => {
    for (const superseded of [true, false]) {
      let reads = 0;
      const expected = { goalId: GOAL_ID, status: 'blocked' as const, missionRevision: 2, lifecycleRevision: 5 };
      const h = harness({ revisionRead: async () => { reads++; throw Error('unavailable'); } });
      h.goal('blocked', 'turn_1', thread, GOAL_ID);
      h.autoResume.set(thread, { state: 'exhausted', outcome: 'unconfirmed', reason: 'capacity', expected });
      await h.advance(GOAL_NOTICE_SETTLE_MS);
      if (superseded) h.autoResume.set(thread, { state: 'exhausted', outcome: 'unconfirmed', reason: 'capacity',
        expected: { ...expected, lifecycleRevision: 6 } });
      await h.advance(5 * 60_000);
      await h.advance(5 * 60_000);
      expect(reads).toBe(superseded ? 1 : 2);
      expect(h.recorded).toEqual([]);
    }
  });

  test('a superseded capacity episode does not reach the assigner after exact readback', async () => {
    const expected = { goalId: GOAL_ID, status: 'blocked' as const, missionRevision: 2, lifecycleRevision: 5 };
    const h = harness({ revisionRead: async () => {
      h.autoResume.set(thread, { state: 'exhausted', reason: 'new episode',
        expected: { ...expected, lifecycleRevision: 6 } });
      return expected;
    } });
    h.goal('blocked', 'turn_1', thread, GOAL_ID);
    h.autoResume.set(thread, { state: 'exhausted', outcome: 'unconfirmed', reason: 'capacity', expected });
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.binds.some(binding => binding.goalId === GOAL_ID)).toBe(true);
    expect(h.recorded).toEqual([]);
  });

  const startupExpected = { goalId: GOAL_ID, status: 'blocked' as const, missionRevision: 2, lifecycleRevision: 5 };
  const startupGoal = { status: 'blocked' as const, createdAt: CREATED, updatedAt: CREATED + 9, goalId: GOAL_ID };
  function restoreTerminal(h: ReturnType<typeof harness>) {
    h.setRevision(startupExpected);
    h.goals.set(thread, startupGoal);
    h.autoResume.set(thread, { state: 'exhausted', reason: 'capacity', expected: startupExpected, outcome: 'unconfirmed' });
  }

  for (const change of ['none', 'already-recorded', 'new-resume', 'missing-revision'] as const) {
    test(`refused live block rechecks identity and dedup without a second binding: ${change}`, async () => {
      let attempts = 0;
      const h = harness({ refuse: () => ++attempts === 1 });
      h.setRevision(change === 'missing-revision' ? null : startupExpected);
      h.goal('blocked', 'failed', thread, GOAL_ID);
      h.failedTurn('failed');
      await h.advance(GOAL_NOTICE_SETTLE_MS);
      const binds = h.binds.length;
      if (change === 'already-recorded') h.recorded.push({ threadId: thread, sender,
        notice: { ...startupGoal, ...startupExpected, reason: 'turn_error' } });
      if (change === 'new-resume') h.autoResume.set(thread, { state: 'waiting', attempt: 1 });
      await h.advance(300_000);
      expect(attempts).toBe(1);
      await h.release();
      expect(attempts).toBe(change === 'none' ? 2 : 1);
      expect(h.binds).toHaveLength(binds);
      if (change === 'none') expect(h.recorded[0]).toMatchObject({
        sender, notice: { ...startupExpected, reason: 'turn_error' },
      });
      expect(h.timers.some(timer => !timer.cleared)).toBe(false);
    });
  }

  for (const change of ['none', 'full', 'clear', 'stop', 'replacement', 'revision', 'recipient', 'episode',
    'read-error', 'during-read'] as const) {
    test(`refused startup capacity block has one exact readmission opportunity: ${change}`, async () => {
      let attempts = 0;
      let retry = false;
      let reads = 0;
      const h = harness({
        refuse: () => ++attempts === 1 || change === 'full',
        revisionRead: async revision => {
          if (retry) {
            reads++;
            if (change === 'read-error') throw Error(OBJECTIVE);
            if (change === 'during-read') h.cleared();
          }
          return revision;
        },
      });
      restoreTerminal(h);
      await h.notices.reconcile();
      expect(attempts).toBe(1);
      retry = true;
      if (change === 'clear') h.cleared();
      if (change === 'stop') h.notices.stop();
      if (change === 'replacement') h.setRevision({ ...startupExpected, goalId: thread });
      if (change === 'revision') h.setRevision({ ...startupExpected, lifecycleRevision: 6 });
      if (change === 'recipient') h.senders.set(thread, { ...sender, thread: 'other' });
      if (change === 'episode') h.autoResume.delete(thread);
      await h.advance(300_000);
      expect(attempts).toBe(1);
      await h.release();
      await h.advance(600_000);
      expect(attempts).toBe(change === 'none' || change === 'full' ? 2 : 1);
      expect(reads).toBeLessThanOrEqual(1);
      expect(h.binds).toHaveLength(1);
      expect(h.logs.join(' ')).not.toContain(OBJECTIVE);
      expect(h.recorded).toHaveLength(change === 'none' ? 1 : 0);
      if (change === 'none') expect(h.recorded[0]).toMatchObject({
        sender, notice: { ...startupExpected, reason: 'resume_result_unconfirmed' },
      });
      expect(h.timers.some(timer => !timer.cleared)).toBe(false);
    });
  }

  test('startup and backoff never reconnect or send a CAS while disconnected', async () => {
    let starts = 0;
    let attempts = 0;
    const sent: string[] = [];
    const client = new CodexAppServerClient({
      start: async () => { starts++; throw Error('unexpected native launch'); },
      send: message => { sent.push(message); },
      onMessage: () => {},
      onClose: () => {},
      stop: () => {},
    });
    const h = harness({ goalRead: async () => {
      attempts++;
      return readStartupGoalObservation(client, thread);
    } });
    restoreTerminal(h);
    await h.notices.reconcile();
    await h.advance(5 * 60_000);
    await h.advance(5 * 60_000);
    expect(attempts).toBe(2);
    expect(starts).toBe(0);
    expect(sent).toEqual([]);
    expect(h.recorded).toEqual([]);
    expect(h.timers.filter(timer => !timer.cleared)).toEqual([]);
  });

  test('startup read accepts only a valid exact or legacy result from the same connected RPC', async () => {
    const { goalId: _id, ...legacy } = startupGoal;
    const goal = { ...legacy, threadId: thread, objective: OBJECTIVE, tokenBudget: null,
      tokensUsed: 1, timeUsedSeconds: 2 };
    let calls = 0;
    const read = (receipt: { goal: typeof goal | null; revision?: unknown }) =>
      readStartupGoalObservation({ threadGoalRevisionGet: async (params) => {
        expect(params).toEqual({ threadId: thread });
        calls++;
        return receipt;
      } }, thread);
    expect(await read({ goal })).toEqual(legacy);
    expect(await read({ goal, revision: startupExpected })).toEqual(startupGoal);
    expect(await read({ goal: null, revision: null })).toBeNull();
    await expect(read({ goal, revision: null })).rejects.toMatchObject({ category: 'read_unavailable' });
    await expect(read({ goal, revision: undefined })).rejects.toMatchObject({ category: 'read_unavailable' });
    await expect(read({ goal: { ...goal, threadId: GOAL_ID } })).rejects.toMatchObject({ category: 'read_unavailable' });
    expect(calls).toBe(6);
    let failures = 0;
    await expect(readStartupGoalObservation({ threadGoalRevisionGet: async () => {
      failures++;
      throw Error('transport disconnected');
    } }, thread)).rejects.toMatchObject({ category: 'read_unavailable' });
    expect(failures).toBe(1);
  });

  test.each(['before', 'during', 'clear'] as const)('startup lifecycle fence: %s', async when => {
    let release!: () => void;
    let entered!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const h = harness({ goalRead: async goal => { entered(); await hold; return goal; } });
    restoreTerminal(h);
    if (when === 'before') h.failedTurn('failed-turn');
    const startup = h.notices.reconcile();
    await reading;
    if (when === 'during') h.failedTurn('failed-turn');
    if (when === 'clear') h.cleared();
    release();
    await startup;
    expect(h.timers).toHaveLength(0);
    if (when === 'clear') expect(h.recorded).toEqual([]);
    else expect(h.recorded).toEqual([{ threadId: thread, sender, notice: {
      ...startupGoal, reason: 'resume_result_unconfirmed', missionRevision: 2, lifecycleRevision: 5,
    } }]);
  });

  test.each(['recover', 'unavailable', 'absent', 'drift', 'clear', 'update', 'superseded', 'stop',
    'revision-unavailable'] as const)(
    'startup full Goal read backoff: %s', async mode => {
      let attempts = 0;
      const h = harness({ goalRead: async goal => {
        if (++attempts === 1 || mode === 'unavailable') throw Error('native unavailable');
        if (mode === 'absent') return null;
        if (mode === 'drift' && goal) return { ...goal, createdAt: goal.createdAt + 1 };
        return goal;
      }, revisionRead: async revision => {
        if (mode === 'revision-unavailable') throw Error('revision unavailable');
        return revision;
      } });
      restoreTerminal(h);
      await h.notices.reconcile();
      expect(h.recorded).toEqual([]);
      expect(h.timers).toHaveLength(1);
      if (mode === 'clear') h.cleared();
      if (mode === 'update') h.goal('active', null, thread, GOAL_ID);
      if (mode === 'superseded') h.autoResume.delete(thread);
      if (mode === 'stop') h.notices.stop();
      await h.advance(5 * 60_000);
      await h.advance(5 * 60_000);
      expect(attempts).toBe(['clear', 'update', 'superseded', 'stop'].includes(mode) ? 1 : 2);
      expect(h.timers.filter(timer => !timer.cleared)).toEqual([]);
      const terminal = h.recorded.filter(item => item.notice.reason === 'resume_result_unconfirmed');
      expect(terminal).toEqual(mode === 'recover' ? [{ threadId: thread, sender, notice: {
        ...startupGoal, reason: 'resume_result_unconfirmed', missionRevision: 2, lifecycleRevision: 5,
      } }] : []);
    });

  test('a terminal identity read failure retries after restart and then sends the exact-Goal notice', async () => {
    let reads = 0;
    const expected = { goalId: GOAL_ID, status: 'blocked' as const, missionRevision: 2, lifecycleRevision: 5 };
    const h = harness({ refreshTerminal: async (threadId, states) => {
      reads += 1;
      if (reads >= 2) states.set(threadId, { state: 'exhausted', reason: 'capacity bound', expected });
    } });
    h.setRevision(expected);
    h.goals.set(thread, { status: 'blocked', createdAt: CREATED, updatedAt: CREATED + 9 });
    h.autoResume.set(thread, { state: 'exhausted', reason: 'capacity bound', expected: undefined });
    await h.notices.reconcile();
    expect(h.recorded).toEqual([]);
    await h.advance(5 * 60_000);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(h.recorded.map(item => item.notice)).toEqual([{
      status: 'blocked', reason: 'model_capacity_exhausted', createdAt: CREATED,
      updatedAt: CREATED + 9, goalId: GOAL_ID, missionRevision: 2, lifecycleRevision: 5,
    }]);
  });

  test('a live replacement during startup identity refresh cannot be overwritten by the stale block', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const h = harness({ refreshTerminal: async () => pending });
    h.goals.set(thread, { status: 'blocked', createdAt: CREATED, updatedAt: CREATED + 1 });
    h.autoResume.set(thread, { state: 'exhausted', reason: 'capacity bound', expected: undefined });
    const startup = h.notices.reconcile();
    await h.flush();
    h.autoResume.delete(thread);
    const replacementId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    h.setRevision({ goalId: replacementId, status: 'blocked', missionRevision: 1, lifecycleRevision: 1 });
    h.goal('blocked', 'replacement-turn', thread, replacementId);
    release();
    await startup;
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded.map(item => item.notice.goalId)).toEqual([replacementId]);
  });

  test('a live replacement during startup native revision failure keeps its own pending notice', async () => {
    let rejectRead!: (error: Error) => void;
    const pending = new Promise<ThreadGoalRevision | null>((_resolve, reject) => { rejectRead = reject; });
    let first = true;
    const h = harness({ revisionRead: async revision => {
      if (first) { first = false; return pending; }
      return revision;
    } });
    h.goals.set(thread, { status: 'blocked', createdAt: CREATED, updatedAt: CREATED + 1 });
    h.autoResume.set(thread, { state: 'exhausted', reason: 'capacity bound',
      expected: { goalId: GOAL_ID, status: 'blocked', missionRevision: 1, lifecycleRevision: 1 } });
    const startup = h.notices.reconcile();
    await h.flush();
    h.autoResume.delete(thread);
    const replacementId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    h.setRevision({ goalId: replacementId, status: 'blocked', missionRevision: 1, lifecycleRevision: 1 });
    h.goal('blocked', 'replacement-turn', thread, replacementId);
    rejectRead(Error('temporary native read failure'));
    await startup;
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded.map(item => item.notice.goalId)).toEqual([replacementId]);
  });

  test('a scheduled resume that never reverses the block is reported after it settles', async () => {
    const h = harness();
    h.goal('active');
    h.failedTurn('turn_1');
    h.goal('blocked', 'turn_1');
    h.autoResume.set(thread, { state: 'scheduled', attempt: 1, retryAt: Date.parse('2026-11-16T00:00:30.000Z') });
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    // The attempt ran but its result never showed the Goal active again.
    h.autoResume.set(thread, { state: 'waiting', attempt: 1 });
    await h.advance(30_000);
    expect(h.recorded.map(item => item.notice.reason)).toEqual(['capacity_retry_pending']);
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded.map(item => item.notice.reason)).toEqual(['capacity_retry_pending', 'turn_error']);
  });

  test('a cleared Goal cancels a pending notice and reports nothing', async () => {
    const h = harness();
    h.goal('active');
    h.goal('blocked');
    h.cleared();
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded).toEqual([]);
  });

  test('notices never carry objective or message text', async () => {
    const h = harness();
    h.goal('active');
    h.failedTurn('turn_1');
    h.goal('blocked', 'turn_1');
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    const serialized = JSON.stringify(h.recorded);
    expect(serialized).not.toContain('confidential');
    expect(serialized).not.toContain('boom');
    expect(Object.keys(h.recorded[0]!.notice).sort())
      .toEqual(['createdAt', 'previousStatus', 'reason', 'status', 'updatedAt']);
  });

  test('restart reconciliation reports unreported stopped Goals once and corrects a stale stopped notice', async () => {
    const h = harness();
    const second = '00000000-0000-4000-8000-000000000002';
    const third = '00000000-0000-4000-8000-000000000003';
    h.senders.set(second, sender);
    h.senders.set(third, { computer: 'third-host' });
    h.goals.set(thread, { status: 'blocked', createdAt: CREATED, updatedAt: CREATED + 9 });
    h.goals.set(second, { status: 'active', createdAt: CREATED, updatedAt: CREATED + 3 });
    h.goals.set(third, { status: 'active', createdAt: CREATED, updatedAt: CREATED + 4 });
    h.recorded.push({ threadId: third, sender: { computer: 'third-host' },
      notice: { status: 'usageLimited', reason: 'usage_limit', createdAt: CREATED, updatedAt: CREATED + 1 } });
    await h.notices.reconcile();
    expect(h.recorded.slice(1)).toEqual([
      { threadId: thread, sender, notice: { status: 'blocked', reason: 'unknown', createdAt: CREATED, updatedAt: CREATED + 9 } },
      { threadId: third, sender: { computer: 'third-host' },
        notice: { status: 'active', reason: 'unknown', createdAt: CREATED, updatedAt: CREATED + 4 } },
    ]);
    // A second startup finds every state already reported.
    await h.notices.reconcile();
    expect(h.recorded).toHaveLength(3);
  });

  test('restart terminal-capacity notice refuses a changed native Goal revision', async () => {
    const h = harness();
    const expected = { goalId: GOAL_ID, status: 'blocked' as const, missionRevision: 2, lifecycleRevision: 5 };
    h.goals.set(thread, { status: 'blocked', createdAt: CREATED, updatedAt: CREATED + 9 });
    h.autoResume.set(thread, { state: 'exhausted', reason: 'capacity retry bound reached', expected });
    h.setRevision({ ...expected, lifecycleRevision: 6 });
    await h.notices.reconcile();
    expect(h.recorded).toEqual([]);
    h.setRevision(expected);
    await h.notices.reconcile();
    expect(h.recorded.map(item => item.notice)).toEqual([{
      status: 'blocked', reason: 'model_capacity_exhausted', createdAt: CREATED, updatedAt: CREATED + 9,
      goalId: GOAL_ID, missionRevision: 2, lifecycleRevision: 5,
    }]);
  });

  test('reconciliation logs each thread whose Goal it cannot read, without the read error', async () => {
    const h = harness();
    const second = '00000000-0000-4000-8000-000000000002';
    h.senders.set(second, sender);
    h.unreadable.add(thread);
    h.goals.set(second, { status: 'blocked', createdAt: CREATED, updatedAt: CREATED + 2 });
    await h.notices.reconcile();
    expect(h.logs.filter(line => line.includes('reconcile skipped'))).toEqual([
      `[goal-notices] reconcile skipped threadId=${thread} reason=goal-read-unavailable`,
    ]);
    expect(h.logs.join('\n')).not.toContain(OBJECTIVE);
    // The other threads are still reconciled.
    expect(h.recorded.map(item => item.threadId)).toEqual([second]);
  });

  test('reconciliation is bounded and defers to live notifications', async () => {
    const h = harness();
    for (let index = 0; index < GOAL_NOTICE_RECONCILE_LIMIT + 10; index++) {
      const id = `00000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`;
      h.senders.set(id, sender);
    }
    h.goal('blocked');
    h.goals.set(thread, { status: 'blocked', createdAt: CREATED, updatedAt: 1 });
    await h.notices.reconcile();
    expect(h.reads).toHaveLength(GOAL_NOTICE_RECONCILE_LIMIT);
    expect(h.recorded).toEqual([]);
  });

  test('the delivery ID is stable for one change and differs between changes', () => {
    const goal = { status: 'blocked' as const, createdAt: CREATED, updatedAt: CREATED + 5 };
    expect(goalNoticeId(thread, { ...goal, goalId: GOAL_ID })).not.toBe(goalNoticeId(thread,
      { ...goal, goalId: '00000000-0000-4000-8000-0000000000bb' }));
    expect(goalNoticeDue({ ...goal, goalId: GOAL_ID },
      { ...goal, reason: 'unknown', goalId: '00000000-0000-4000-8000-0000000000bb' })).toBe(true);
    expect(goalNoticeDue({ status: 'active', createdAt: CREATED, goalId: GOAL_ID },
      { ...goal, reason: 'unknown', goalId: '00000000-0000-4000-8000-0000000000bb' })).toBe(false);
    expect(goalNoticeId(thread, goal)).toBe(goalNoticeId(thread, { ...goal }));
    expect(goalNoticeId(thread, goal)).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set([goal, { ...goal, status: 'paused' as const }, { ...goal, updatedAt: CREATED + 6 },
      { ...goal, createdAt: CREATED + 1 }].map(item => goalNoticeId(thread, item))).size).toBe(4);
    expect(goalNoticeDue({ status: 'blocked', createdAt: CREATED }, null)).toBe(true);
    expect(goalNoticeDue({ status: 'active', createdAt: CREATED }, null)).toBe(false);
    expect(goalNoticeDue({ status: 'blocked', createdAt: CREATED + 1 },
      { status: 'blocked', reason: 'unknown', createdAt: CREATED, updatedAt: CREATED })).toBe(true);
    // Only the transient notice of a pending resume has a distinct ID input.
    expect(goalNoticeId(thread, { ...goal, reason: 'turn_error' })).toBe(goalNoticeId(thread, goal));
    expect(goalNoticeId(thread, { ...goal, reason: 'capacity_retry_pending' })).not.toBe(goalNoticeId(thread, goal));
    const transient = { status: 'blocked' as const, reason: 'capacity_retry_pending' as const, createdAt: CREATED,
      updatedAt: CREATED };
    expect(goalNoticeDue({ status: 'blocked', createdAt: CREATED, reason: 'capacity_retry_pending' }, transient))
      .toBe(false);
    expect(goalNoticeDue({ status: 'blocked', createdAt: CREATED, reason: 'model_capacity_exhausted' }, transient))
      .toBe(true);
    expect(goalNoticeDue({ status: 'active', createdAt: CREATED }, transient)).toBe(true);
  });

  test('the native Goal identity and revisions are added only when the read shows the same Goal and status', async () => {
    const h = harness();
    h.setRevision({ goalId: GOAL_ID, status: 'blocked', missionRevision: 2, lifecycleRevision: 5 });
    h.goal('active');
    h.goal('blocked', null, thread, GOAL_ID);
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    const notice = h.recorded[0]!.notice;
    expect(notice).toEqual({ status: 'blocked', previousStatus: 'active', reason: 'changed_outside_turn',
      createdAt: CREATED, updatedAt: h.updatedAt(), goalId: GOAL_ID, missionRevision: 2, lifecycleRevision: 5 });
    expect(goalNoticeSummary(thread, notice)).toBe(`Goal on thread ${thread} is blocked (status blocked, ` +
      `previously active; reason changed_outside_turn; goal ${GOAL_ID}, mission revision 2, lifecycle revision 5).`);
    // A read that no longer shows this status adds nothing.
    h.goal('active');
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded[1]!.notice).not.toHaveProperty('goalId');
    expect(h.recorded[1]!.notice).not.toHaveProperty('missionRevision');
  });

  test('the assigner is bound when the Goal is first observed, with the turn that shows it', async () => {
    const h = harness();
    h.goal('active', 'turn_1');
    h.goal('active', 'turn_2');
    await h.flush();
    expect(h.binds).toEqual([{ threadId: thread, goalCreatedAt: CREATED, turnId: 'turn_1' }]);
  });

  test('same-second replacement uses its own event identity, not the old notice or a later Goal read', async () => {
    const h = harness();
    const replacement = '11111111-2222-4333-8444-666666666666';
    h.setRevision({ goalId: replacement, status: 'blocked', missionRevision: 0, lifecycleRevision: 0 });
    h.goal('blocked', 'turn_a', thread, GOAL_ID);
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded[0]?.notice).not.toHaveProperty('goalId', replacement);
    h.goal('blocked', 'turn_b', thread, replacement);
    await h.advance(GOAL_NOTICE_SETTLE_MS);
    expect(h.recorded.at(-1)?.notice.goalId).toBe(replacement);
    expect(h.binds.some(item => item.goalId === GOAL_ID && item.turnId === 'turn_a')).toBe(true);
    expect(h.binds.some(item => item.goalId === replacement && item.turnId === 'turn_b')).toBe(true);
  });
});

async function withStore(run: (store: OutcomeReturns) => Promise<void>, command?: string[]) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'goal-notices-'));
  const store = new OutcomeReturns({ root, command: command && JSON.stringify(command), recheckMs: 0 });
  await store.initialize();
  try { await run(store); } finally { await store.stop(); await rm(root, { recursive: true, force: true }); }
}

async function waitFor(done: () => boolean) {
  const deadline = Date.now() + 20_000;
  while (!done() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
}

/** Replace the persisted assigner records, as an earlier release left them. */
async function rewriteAssigners(root: string, goalAssigners: unknown[]) {
  const file = path.join(root, 'outcome-returns-2.json');
  const state = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...state, goalAssigners }));
}

const goalEntries = (store: OutcomeReturns) => store.list().flatMap(entry => 'kind' in entry ? [entry] : []);

// Saturate with unrelated watches. The original binding survives outside
// the recent-sender scan; only an actual delivery frees an admission slot.
async function saturatedStore(root: string, recent = false) {
  const seed = new OutcomeReturns({ root, command: undefined, recheckMs: 0 });
  await seed.initialize();
  try {
    await seed.watch(thread, 'assign', sender, 'handoff_1');
    await seed.bindGoalAssigner(thread, CREATED, 'assign', GOAL_ID);
  } finally { await seed.stop(); }
  const file = path.join(root, 'outcome-returns-2.json');
  const state = JSON.parse(await readFile(file, 'utf8'));
  const assignment = state.entries[0];
  state.entries = Array.from({ length: OUTCOME_RETURN_LIMIT }, (_, i) => ({
    ...state.entries[0], threadId: 'other', turnId: `turn_${i}`, clientUserMessageId: `fill_${i}`,
    id: outcomeReturnId('other', `turn_${i}`, `fill_${i}`),
  }));
  if (recent) state.entries[state.entries.length - 1] = assignment;
  await writeFile(file, JSON.stringify(state));
}

describe('goal notices with the outcome-return store', () => {
  for (const mode of ['available', 'full', 'idless', 'unknown', 'cleared', 'different'] as const) {
    test(`refusal supersession: offline completion or ambiguous refresh: ${mode}`, async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'refused-successor-'));
      const command = JSON.stringify([process.execPath, '-e', "require('node:fs').readFileSync(0)"]);
      const before = new OutcomeReturns({ root, command, recheckMs: 0 });
      const cold = new OutcomeReturns({ root, command, recheckMs: 0 });
      const revision = { goalId: GOAL_ID, status: 'blocked' as const, missionRevision: 2, lifecycleRevision: 6 };
      const notice = { ...revision, reason: 'turn_error' as const, createdAt: CREATED, updatedAt: CREATED + 1 };
      const next = { ...revision, status: 'complete' as const, lifecycleRevision: 7,
        ...(mode === 'different' && { goalId: thread, lifecycleRevision: 1 }) };
      const recipient = mode === 'different' ? { ...sender, thread: 'new_owner' } : sender;
      let h: ReturnType<typeof harness> | undefined;
      try {
        await saturatedStore(root, true);
        await before.initialize();
        expect(await before.noticeGoal(thread, { sender }, notice, { retainOnFull: true })).toBe(false);
        if (mode !== 'full' && mode !== 'idless') {
          await before.turnEnded('other', 'turn_0', 'failed', '', []);
          await before.deliverDue();
        }
        await before.stop();
        if (mode === 'different') await rewriteAssigners(root, [
          { threadId: thread, goalCreatedAt: CREATED, goalId: GOAL_ID, sender, source: 'turn' },
          { threadId: thread, goalCreatedAt: CREATED, goalId: thread, sender: recipient, source: 'turn' },
        ]);
        await cold.initialize();
        expect(cold.recentSenderThreads(50)).toContain(thread);
        h = harness({ store: cold, revisionRead: async value => {
          if (mode === 'unknown') throw Error('unavailable');
          return value;
        } });
        if (mode !== 'cleared') h.goals.set(thread, { ...next, createdAt: CREATED, updatedAt: CREATED + 10 });
        h.setRevision(mode === 'cleared' ? null : mode === 'idless' ? revision : next);
        await h.notices.reconcile();
        if (mode === 'unknown' || mode === 'cleared') {
          const rows = (await cold.refusedGoals()).rows;
          if (mode === 'unknown') expect(rows).toMatchObject([{ notice }]);
          else expect(rows).toEqual([]);
          expect(goalEntries(cold)).toHaveLength(0);
          expect(h.binds).toHaveLength(0);
          h.notices.stop();
          await cold.stop();
          const disk = JSON.parse(await readFile(path.join(root, 'outcome-returns-2.json'), 'utf8'));
          expect(disk.refusedGoals ?? []).toEqual(rows);
          return;
        }
        if (mode === 'full' || mode === 'idless') {
          if (mode === 'idless') {
            h.goal('blocked');
            await h.advance(GOAL_NOTICE_SETTLE_MS);
            expect((await cold.refusedGoals()).rows).toMatchObject([{ notice }]);
          }
          expect(goalEntries(cold)).toHaveLength(0);
          await cold.turnEnded('other', 'turn_0', 'failed', '', []);
          await cold.deliverDue();
          await waitFor(() => goalEntries(cold).length > 0);
        }
        expect(goalEntries(cold)).toMatchObject([{ sender: recipient, goal: mode === 'idless' ? notice :
          { ...next, updatedAt: CREATED + 10, reason: 'unknown' } }]);
        expect((await cold.refusedGoals()).rows).toEqual([]);
      } finally {
        h?.notices.stop();
        await before.stop();
        await cold.stop();
        await rm(root, { recursive: true, force: true });
      }
    }, 30_000);
  }

  for (const scenario of ['restart', 'sustained'] as const) {
    test(`durable refusal: ${scenario} then ordinary capacity recovery`, async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'durable-refusal-'));
      const output = path.join(root, 'received.jsonl');
      const command = JSON.stringify([process.execPath, '-e',
        "require('node:fs').appendFileSync(process.argv[1],require('node:fs').readFileSync(0,'utf8')+'\\n')", output]);
      const open = () => new OutcomeReturns({ root, command, recheckMs: 0 });
      let store = open();
      let h = harness({ store });
      const status = scenario === 'restart' ? 'complete' as const : 'blocked' as const;
      const revision = { goalId: GOAL_ID, status, missionRevision: 2, lifecycleRevision: 6 };
      try {
        await saturatedStore(root);
        await store.initialize();
        h.setRevision(revision);
        h.goal(status, 'finish', thread, GOAL_ID);
        await h.advance(GOAL_NOTICE_SETTLE_MS);
        await waitFor(() => h.logs.length > 0);
        expect(h.logs[0]).toContain('cause=store_full');
        if (scenario === 'restart') {
          h.notices.stop();
          await store.stop();
          store = open();
          await store.initialize();
          h = harness({ store });
          h.setRevision(revision);
          await h.notices.reconcile();
          expect(h.binds).toHaveLength(0);
        }
        await h.advance(900_000);
        await h.advance(900_000);
        expect(h.timers.filter(t => !t.cleared)).toEqual([]);
        expect((await store.refusedGoals()).rows).toHaveLength(1);
        expect(goalEntries(store)).toHaveLength(0);
        await store.turnEnded('other', 'turn_0', 'failed', '', []);
        await store.deliverDue();
        await waitFor(() => goalEntries(store).length > 0);
        expect(goalEntries(store)).toMatchObject([{ threadId: thread, sender,
          goal: { ...revision, reason: 'changed_during_turn' } }]);
        await store.deliverDue();
        h.notices.stop();
        await store.stop();
        store = open();
        await store.initialize();
        h = harness({ store });
        h.setRevision(revision);
        await h.notices.reconcile();
        await store.deliverDue();
        const payloads = (await readFile(output, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        expect(payloads.filter(p => p.kind === 'goal')).toHaveLength(1);
      } finally {
        h.notices.stop();
        await store.stop();
        await rm(root, { recursive: true, force: true });
      }
    }, 30_000);
  }
  for (const change of ['none', 'mission', 'lifecycle', 'replacement', 'recipient', 'clear', 'sync'] as const) {
    test(`durable refusal: slot released before startup, then reopen: ${change}`, async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'refused-reopen-'));
      const command = JSON.stringify([process.execPath, '-e', "require('node:fs').readFileSync(0)"]);
      let store = new OutcomeReturns({ root, command, recheckMs: 0 });
      let h: ReturnType<typeof harness> | undefined;
      const revision = { goalId: GOAL_ID, status: 'complete' as const, missionRevision: 2, lifecycleRevision: 6 };
      const notice = { ...revision, reason: 'changed_during_turn' as const, createdAt: CREATED, updatedAt: CREATED + 1 };
      const id = goalNoticeId(thread, notice);
      const expected = change === 'none' || change === 'sync' ? [id] : [];
      const reopen = async () => {
        h?.notices.stop();
        await store.stop();
        if (change === 'recipient') await rewriteAssigners(root, [{ threadId: thread, goalCreatedAt: CREATED,
          goalId: GOAL_ID, sender: { ...sender, thread: 'other' }, source: 'turn' }]);
        store = new OutcomeReturns({ root, command: undefined, recheckMs: 0 });
        await store.initialize();
        return harness({ store });
      };
      try {
        await saturatedStore(root);
        await store.initialize();
        expect(await store.noticeGoal(thread, { sender }, notice, { retainOnFull: true })).toBe(false);
        const held = (await store.refusedGoals()).rows[0]!;
        expect(held).toMatchObject({ notice, sender });
        if (change === 'clear') {
          h = harness({ store });
          h.cleared();
          expect((await store.refusedGoals()).rows).toHaveLength(0);
          h.notices.stop();
        }
        await store.turnEnded('other', 'turn_0', 'failed', '', []);
        await store.deliverDue();
        h = await reopen();
        h.setRevision({ ...revision, ...(change === 'mission' && { missionRevision: 3 }),
          ...(change === 'lifecycle' && { lifecycleRevision: 7 }), ...(change === 'replacement' && { goalId: thread }) });
        const internals = store as unknown as { syncDirectory(): Promise<void> };
        const sync = internals.syncDirectory.bind(store);
        if (change === 'sync') {
          // A different payload cannot use the original admission token.
          expect(await store.noticeGoal(thread, { sender }, { ...notice, updatedAt: CREATED + 2 },
            { recovery: { token: held.token, current: () => true } })).toBe(false);
          // An unbound live refresh cannot consume the free slot instead.
          await expect(store.noticeGoal(thread, { sender }, { ...notice, lifecycleRevision: undefined },
            { retainOnFull: true })).rejects.toThrow('Exact Goal refusal already retained');
          internals.syncDirectory = async () => { throw Error(OBJECTIVE); };
        }
        await h.notices.reconcile();
        expect(h.binds).toHaveLength(0);
        expect(h.logs.join(' ')).not.toContain(OBJECTIVE);
        if (change === 'sync') {
          expect(goalEntries(store)).toHaveLength(0);
          const disk = JSON.parse(await readFile(path.join(root, 'outcome-returns-2.json'), 'utf8'));
          expect(disk.refusedGoals).toBeUndefined();
          expect(disk.entries.filter((e: { id: string }) => e.id === id)).toHaveLength(1);
          internals.syncDirectory = sync;
        }
        h = await reopen();
        h.setRevision(revision);
        await h.notices.reconcile();
        expect((await store.refusedGoals()).rows).toEqual([]);
        expect(goalEntries(store).map(e => e.id)).toEqual(expected);
        expect(h.binds).toHaveLength(0);
        expect(h.timers).toHaveLength(0);
      } finally {
        h?.notices.stop();
        await store.stop();
        await rm(root, { recursive: true, force: true });
      }
    }, 30_000);
  }

  test('durable refusal: competing watch, then uncertain command leaves one pending ID across restart', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'refused-race-'));
    const output = path.join(root, 'attempts');
    const command = JSON.stringify([process.execPath, '-e',
      "const fs=require('node:fs'),p=JSON.parse(fs.readFileSync(0,'utf8')); " +
      "if(p.kind==='goal'){fs.appendFileSync(process.argv[1],p.id);process.exitCode=1}", output]);
    const open = () => new OutcomeReturns({ root, command, recheckMs: 0 });
    const revision = { goalId: GOAL_ID, status: 'blocked' as const, missionRevision: 2, lifecycleRevision: 6 };
    const notice = { ...revision, reason: 'turn_error' as const, createdAt: CREATED, updatedAt: CREATED + 1 };
    const store = open();
    const cold = open();
    let reads = 0;
    const h = harness({ store, revisionRead: async () => {
      if (++reads === 1) await store.watch('other', 'intervening', sender, 'next');
      return revision;
    } });
    try {
      await saturatedStore(root);
      await store.initialize();
      expect(await store.noticeGoal(thread, { sender }, notice, { retainOnFull: true })).toBe(false);
      const before = await store.refusedGoals();
      await store.turnEnded('other', 'turn_0', 'failed', '', []);
      await store.deliverDue();
      await waitFor(() => store.list().some(e => 'turnId' in e && e.turnId === 'intervening'));
      expect(await store.refusedGoals()).toEqual(before);
      expect(goalEntries(store)).toHaveLength(0);
      await store.turnEnded('other', 'turn_1', 'failed', '', []);
      await store.deliverDue();
      await waitFor(() => goalEntries(store).length === 1);
      expect(reads).toBe(2);
      await store.deliverDue();
      h.notices.stop();
      await store.stop();
      await cold.initialize();
      const restarted = harness({ store: cold });
      restarted.setRevision(revision);
      await restarted.notices.reconcile();
      await cold.deliverDue();
      restarted.notices.stop();
      expect((await cold.refusedGoals()).rows).toEqual([]);
      const id = goalNoticeId(thread, notice);
      expect(goalEntries(cold)).toMatchObject([{ id, status: 'pending', attempts: 1 }]);
      expect(await readFile(output, 'utf8')).toBe(id);
    } finally {
      h.notices.stop();
      await store.stop();
      await cold.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('a lost capacity CAS response is noticed once despite a prior ordinary block and cold reopen', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'goal-capacity-notice-'));
    const before = new OutcomeReturns({ root, recheckMs: 0 });
    const after = new OutcomeReturns({ root, recheckMs: 0 });
    const expected = { goalId: GOAL_ID, status: 'blocked' as const, missionRevision: 2, lifecycleRevision: 5 };
    let now = Date.now();
    let calls = 0;
    let dispatch: (() => void) | undefined;
    let saved: ReturnType<GoalAutoResume['snapshot']> = [];
    let reject!: (error: Error) => void;
    const response = new Promise<void>((_, fail) => { reject = fail; });
    const deps = {
      now: () => now, readRevision: async () => expected,
      setTimer: (callback: () => void, delay: number) => {
        dispatch = () => { now += delay; callback(); };
        return callback;
      },
      clearTimer: () => { dispatch = undefined; },
      resume: async () => { calls++; await response; },
      persist: (rows: typeof saved) => { saved = structuredClone(rows); },
      log: () => {},
    };
    const auto = new GoalAutoResume(deps);
    const cold = new GoalAutoResume(deps);
    const live = harness({ store: before, capacityState: id => auto.state(id) });
    const restarted = harness({ store: after, capacityState: id => cold.state(id) });
    const ordinary = { ...expected, lifecycleRevision: 3, reason: 'turn_error' as const,
      createdAt: CREATED, updatedAt: CREATED + 1 };
    try {
      await before.initialize();
      await before.watch(thread, 'assigning-turn', sender, 'handoff_1');
      expect(await before.bindGoalAssigner(thread, CREATED, 'assigning-turn', GOAL_ID)).toMatchObject({ sender });
      expect(await before.noticeGoal(thread, { sender }, ordinary)).toBe(true);
      const notify = (method: string, params: Record<string, unknown>) =>
        auto.handleNotification({ method, params: { ...params, threadId: thread } } as unknown as AppServerNotification);
      notify('turn/completed', { turn: { id: 'failed-turn', status: 'failed',
        error: { codexErrorInfo: 'serverOverloaded' } } });
      notify('thread/goal/updated', { turnId: 'failed-turn', goalId: GOAL_ID,
        goal: { status: 'blocked', createdAt: CREATED } });
      live.setRevision(expected);
      live.goal('blocked', 'failed-turn', thread, GOAL_ID);
      await live.flush();
      expect(auto.state(thread)?.state).toBe('scheduled');
      const fire = dispatch!;
      dispatch = undefined;
      fire();
      await live.advance(GOAL_NOTICE_SETTLE_MS);
      expect(calls).toBe(1);
      expect(goalEntries(before)).toHaveLength(1);
      reject(new Error('synthetic lost response'));
      await live.flush();
      await live.advance(GOAL_NOTICE_SETTLE_MS);
      expect(saved.map(row => row.phase)).toEqual(['uncertain']);
      live.notices.stop();
      auto.stop();
      await before.stop();
      await after.initialize();
      const entries = goalEntries(after);
      expect(entries).toMatchObject([{ sender, goal: ordinary }, {
        sender, goal: { ...expected, reason: 'resume_result_unconfirmed', updatedAt: ordinary.updatedAt },
      }]);
      expect(entries[0]?.id).not.toBe(entries[1]?.id);
      await cold.restore(saved);
      restarted.setRevision(expected);
      restarted.goals.set(thread, { goalId: GOAL_ID, status: 'blocked', createdAt: CREATED, updatedAt: CREATED + 9 });
      await restarted.notices.reconcile();
      expect(goalEntries(after)).toEqual(entries);
      expect(dispatch).toBeUndefined();
      expect(calls).toBe(1);
    } finally {
      live.notices.stop();
      restarted.notices.stop();
      auto.stop();
      cold.stop();
      await before.stop();
      await after.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  test('the agent that assigned a Goal alone is told of each change, whoever sends to the thread later', async () => {
    await withStore(async store => {
      const h = harness({ store });
      const assigner = { computer: 'assigner-host', thread: 'assigner_thread' };
      await store.watch(thread, 'turn_1', assigner, 'handoff_1');
      // The Goal is created during the assigner's turn.
      h.goal('active', 'turn_1');
      await h.flush();
      // Two later senders: one with a thread, one without.
      await store.watch(thread, 'turn_2', { computer: 'other-host', thread: 'other_thread' }, 'handoff_2');
      await store.watch(thread, 'turn_3', { computer: 'plain-host' }, 'handoff_3');
      const awaitRecorded = async (count: number) => {
        // A fake settle timer does not flush the serialized, asynchronous
        // outcome-store write. Observe its durable receipt before replacing
        // the Goal status, even on a busy CI runner.
        for (let attempt = 0; attempt < 300 && goalEntries(store).length < count; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        expect(goalEntries(store).length).toBe(count);
      };
      let expectedCount = 0;
      for (const status of ['blocked', 'active', 'paused', 'active', 'complete']) {
        h.goal(status, 'turn_3');
        await h.advance(GOAL_NOTICE_SETTLE_MS);
        await awaitRecorded(++expectedCount);
        // Repeated observations of the settled state report nothing more.
        h.goal(status, 'turn_3');
        await h.advance(GOAL_NOTICE_SETTLE_MS);
        expect(goalEntries(store).length).toBe(expectedCount);
      }
      expect(goalEntries(store).map(entry => [entry.goal.status, 'sender' in entry ? entry.sender : null,
        entry.status])).toEqual(['blocked', 'active', 'paused', 'active', 'complete']
        .map(status => [status, assigner, 'pending']));
    });
  }, 30_000);

  test('a Goal with no sender thread, or several, gets typed unrouted notices that are never delivered', async () => {
    for (const [reason, senders] of [
      ['no_assigner', [{ computer: 'plain-host' }, { computer: 'second-host' }]],
      ['ambiguous_assigner', [{ computer: 'first-host', thread: 'first_thread' },
        { computer: 'second-host', thread: 'second_thread' }]],
    ] as const) {
      // A command that would count a failed attempt if it were ever run.
      await withStore(async store => {
        const h = harness({ store });
        for (const [index, from] of senders.entries()) {
          await store.watch(thread, `turn_${index}`, from, `handoff_${index}`);
        }
        h.goal('active');
        for (const [index, status] of ['blocked', 'active', 'blocked'].entries()) {
          h.goal(status);
          await h.advance(GOAL_NOTICE_SETTLE_MS);
          // A durable store write is asynchronous to the timer; wait for its
          // receipt before advancing this synthetic clock to the next state.
          for (let tries = 0; tries < 200 && goalEntries(store).length < index + 1; tries++) {
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          h.goal(status);
          await h.advance(GOAL_NOTICE_SETTLE_MS);
        }
        await store.deliverDue();
        // The last notice's log line follows its durable write.
        for (let tries = 0; tries < 200 && h.logs.filter(line => line.includes('unrouted')).length < 3; tries++) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        const entries = goalEntries(store);
        expect(entries.map(entry => [entry.goal.status, entry.status, 'unrouted' in entry && entry.unrouted,
          entry.attempts])).toEqual([['blocked', 'unrouted', reason, 0], ['active', 'unrouted', reason, 0],
          ['blocked', 'unrouted', reason, 0]]);
        expect(entries.every(entry => !('sender' in entry))).toBe(true);
        expect(h.logs.filter(line => line.includes('unrouted'))).toEqual(['blocked', 'active', 'blocked']
          .map(status => `[goal-notices] unrouted threadId=${thread} status=${status} reason=${reason} ` +
            'delivery=none listed=outcome-returns'));
      }, [process.execPath, '-e', 'process.exit(1)']);
    }
  }, 30_000);

  test('an unresolved assigner sends no status of any kind to a recent sender; the listing shows each', async () => {
    const recent = [{ computer: 'first-host', thread: 'first_thread' },
      { computer: 'second-host', thread: 'second_thread' }];
    await withStore(async store => {
      const h = harness({ store });
      for (const [index, from] of recent.entries()) await store.watch(thread, `turn_${index}`, from, `handoff_${index}`);
      h.goal('active');
      const changes = ['usageLimited', 'active', 'blocked', 'active', 'paused', 'active', 'budgetLimited', 'complete'];
      for (const [index, status] of changes.entries()) {
        h.goal(status);
        await h.advance(GOAL_NOTICE_SETTLE_MS);
        await waitFor(() => goalEntries(store).length >= index + 1);
      }
      const entries = goalEntries(store);
      // Listed for reconciliation, every one unrouted; none is ever pending
      // for, or sent to, a sender that is not known to be entitled to it.
      expect(entries.map(entry => [entry.goal.status, entry.status, (entry as { unrouted?: string }).unrouted]))
        .toEqual(changes.map(status => [status, 'unrouted', 'ambiguous_assigner']));
      expect(entries.some(entry => 'sender' in entry && entry.sender)).toBe(false);
      expect(h.logs.some(line => line.includes('recipients='))).toBe(false);
    });
  }, 60_000);

  test('a thread with senders but none with a thread stays unrouted as no_assigner', async () => {
    await withStore(async store => {
      const h = harness({ store });
      await store.watch(thread, 'turn_1', { computer: 'plain-host' }, 'handoff_1');
      h.goal('active');
      h.goal('blocked');
      await h.advance(GOAL_NOTICE_SETTLE_MS);
      await waitFor(() => goalEntries(store).length >= 1);
      expect(goalEntries(store).map(entry => [entry.status, (entry as { unrouted?: string }).unrouted]))
        .toEqual([['unrouted', 'no_assigner']]);
      await waitFor(() => h.logs.length >= 1);
      expect(h.logs).toEqual([`[goal-notices] unrouted threadId=${thread} status=blocked reason=no_assigner ` +
        'delivery=none listed=outcome-returns']);
    });
  }, 60_000);

  test('a legacy assigner record is adopted by the Goal with an ID: the original sender is told, not a later one', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'goal-notices-'));
    const original = { computer: 'sandra-host', thread: 'sandra_thread' };
    try {
      const first = new OutcomeReturns({ root, recheckMs: 0 });
      await first.initialize();
      await first.watch(thread, 'turn_1', original, 'handoff_1');
      await first.stop();
      // As written by a release before Goal IDs were stored.
      await rewriteAssigners(root, [{ threadId: thread, goalCreatedAt: OLD, sender: original, source: 'sole_sender' }]);
      const store = new OutcomeReturns({ root, recheckMs: 0 });
      await store.initialize();
      try {
        // A second sender arrives; the Goal is now seen with its native ID.
        await store.watch(thread, 'turn_2', { computer: 'other-host', thread: 'other_thread' }, 'handoff_2');
        const h = harness({ store });
        h.goal('active', null, thread, GOAL_ID, OLD);
        h.goal('blocked', null, thread, GOAL_ID, OLD);
        await h.advance(GOAL_NOTICE_SETTLE_MS);
        await waitFor(() => goalEntries(store).length >= 1);
        const entries = goalEntries(store);
        expect(entries.map(entry => [entry.goal.status, entry.status, 'sender' in entry && entry.sender]))
          .toEqual([['blocked', 'pending', original]]);
        const state = JSON.parse(await readFile(path.join(root, 'outcome-returns-2.json'), 'utf8'));
        expect(state.goalAssigners).toEqual([{ threadId: thread, goalCreatedAt: OLD, goalId: GOAL_ID,
          sender: original, source: 'sole_sender' }]);
      } finally { await store.stop(); }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000);

  test('a store holding the bad pair is repaired on load: the next blocked notice goes to the legacy sender', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'goal-notices-'));
    const original = { computer: 'sandra-host', thread: 'sandra_thread' };
    try {
      const first = new OutcomeReturns({ root, recheckMs: 0 });
      await first.initialize();
      await first.watch(thread, 'turn_1', original, 'handoff_1');
      await first.watch(thread, 'turn_2', { computer: 'other-host', thread: 'other_thread' }, 'handoff_2');
      await first.stop();
      await rewriteAssigners(root, [
        { threadId: thread, goalCreatedAt: OLD, sender: original, source: 'sole_sender' },
        { threadId: thread, goalCreatedAt: OLD, goalId: GOAL_ID, unrouted: 'ambiguous_assigner' }]);
      const store = new OutcomeReturns({ root, recheckMs: 0 });
      await store.initialize();
      try {
        const h = harness({ store });
        h.goal('blocked', null, thread, GOAL_ID, OLD);
        await h.advance(GOAL_NOTICE_SETTLE_MS);
        await waitFor(() => goalEntries(store).length >= 1);
        expect(goalEntries(store).map(entry => [entry.status, 'sender' in entry && entry.sender]))
          .toEqual([['pending', original]]);
      } finally { await store.stop(); }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000);

  test('a notice without a Goal ID, at a time shared by two Goals, is unrouted and listed; with an ID it routes', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'goal-notices-'));
    const original = { computer: 'sandra-host', thread: 'sandra_thread' };
    const later = { computer: 'other-host', thread: 'other_thread' };
    const otherGoal = '11111111-2222-4333-8444-666666666666';
    try {
      const first = new OutcomeReturns({ root, recheckMs: 0 });
      await first.initialize();
      await first.watch(thread, 'turn_1', original, 'handoff_1');
      await first.watch(thread, 'turn_2', later, 'handoff_2');
      await first.stop();
      await rewriteAssigners(root, [
        { threadId: thread, goalCreatedAt: CREATED, sender: original, source: 'sole_sender' },
        { threadId: thread, goalCreatedAt: CREATED, goalId: otherGoal, sender: later, source: 'turn' }]);
      const store = new OutcomeReturns({ root, recheckMs: 0 });
      await store.initialize();
      try {
        const h = harness({ store });
        h.goal('blocked');
        await h.advance(GOAL_NOTICE_SETTLE_MS);
        await waitFor(() => goalEntries(store).length >= 1);
        expect(goalEntries(store).map(entry => [entry.status, (entry as { unrouted?: string }).unrouted,
          'sender' in entry]))
          .toEqual([['unrouted', 'ambiguous_assigner', false]]);
        // The same store, with the Goal's ID: its own assigner.
        h.goal('paused', null, thread, otherGoal);
        await h.advance(GOAL_NOTICE_SETTLE_MS);
        await waitFor(() => goalEntries(store).length >= 2);
        expect(goalEntries(store).map(entry => [entry.goal.status, entry.status,
          'sender' in entry ? entry.sender : undefined])).toEqual([
          ['blocked', 'unrouted', undefined], ['paused', 'pending', later]]);
      } finally { await store.stop(); }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000);

  test('a same-second Goal with an ID is not given another Goal\'s legacy assigner: unrouted, listed, S1 told nothing', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'goal-notices-'));
    const s1 = { computer: 'sandra-host', thread: 'sandra_thread' };
    const at = LEGACY_ASSIGNER_PROOF_BEFORE + 86_400;
    try {
      const first = new OutcomeReturns({ root, recheckMs: 0 });
      await first.initialize();
      await first.watch(thread, 'turn_1', s1, 'handoff_1');
      await first.stop();
      // Goal A legacy-bound to S1, and Goal B's unrouted ID record of the same second.
      await rewriteAssigners(root, [
        { threadId: thread, goalCreatedAt: at, sender: s1, source: 'sole_sender' },
        { threadId: thread, goalCreatedAt: at, goalId: GOAL_ID, unrouted: 'ambiguous_assigner' }]);
      const store = new OutcomeReturns({ root, recheckMs: 0 });
      await store.initialize();
      try {
        const h = harness({ store });
        h.notices.handleNotification({ method: 'thread/goal/updated', params: { threadId: thread, turnId: null,
          goalId: GOAL_ID, goal: { threadId: thread, objective: OBJECTIVE, status: 'blocked', tokenBudget: null,
            tokensUsed: 0, timeUsedSeconds: 0, createdAt: at, updatedAt: at + 5 } } } as unknown as AppServerNotification);
        await h.advance(GOAL_NOTICE_SETTLE_MS);
        await waitFor(() => goalEntries(store).length >= 1);
        expect(goalEntries(store).map(entry => [entry.goal.status, entry.status,
          (entry as { unrouted?: string }).unrouted, 'sender' in entry]))
          .toEqual([['blocked', 'unrouted', 'ambiguous_assigner', false]]);
      } finally { await store.stop(); }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000);

  test('at startup a Goal still blocked whose block was recorded unrouted is told once to its repaired assigner', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'goal-notices-'));
    const original = { computer: 'sandra-host', thread: 'sandra_thread' };
    try {
      const before = new OutcomeReturns({ root, recheckMs: 0 });
      await before.initialize();
      await before.watch(thread, 'turn_1', original, 'handoff_1');
      await before.watch(thread, 'turn_2', { computer: 'other-host', thread: 'other_thread' }, 'handoff_2');
      // The block recorded unrouted by the release that lost the assigner.
      await before.noticeGoal(thread, { unrouted: 'ambiguous_assigner' },
        { status: 'blocked', reason: 'turn_error', createdAt: OLD, updatedAt: OLD + 5, goalId: GOAL_ID,
          missionRevision: 1, lifecycleRevision: 1 });
      await before.stop();
      await rewriteAssigners(root, [
        { threadId: thread, goalCreatedAt: OLD, sender: original, source: 'sole_sender' },
        { threadId: thread, goalCreatedAt: OLD, goalId: GOAL_ID, unrouted: 'ambiguous_assigner' }]);
      for (let start = 0; start < 2; start++) {
        const store = new OutcomeReturns({ root, recheckMs: 0 });
        await store.initialize();
        try {
          const h = harness({ store });
          h.goals.set(thread, { status: 'blocked', createdAt: OLD, updatedAt: OLD + 5, goalId: GOAL_ID });
          h.setRevision({ goalId: GOAL_ID, status: 'blocked', missionRevision: 1, lifecycleRevision: 1 });
          await h.notices.reconcile();
          // Once only: a second start finds the routed notice last.
          expect(goalEntries(store).map(entry => [entry.status, 'sender' in entry && entry.sender]))
            .toEqual([['unrouted', false], ['pending', original]]);
        } finally { await store.stop(); }
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000);

  test('at startup another Goal of the same second never inherits an unrouted block as a re-notice', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'goal-notices-'));
    const s2 = { computer: 'second-host', thread: 'second_thread' };
    const goalA = '11111111-2222-4333-8444-aaaaaaaaaaaa';
    try {
      const before = new OutcomeReturns({ root, recheckMs: 0 });
      await before.initialize();
      await before.watch(thread, 'turn_1', s2, 'handoff_1');
      // Goal A's block, recorded unrouted; A was then replaced in the same second by B.
      await before.noticeGoal(thread, { unrouted: 'ambiguous_assigner' },
        { status: 'blocked', reason: 'turn_error', createdAt: CREATED, updatedAt: CREATED + 5, goalId: goalA,
          missionRevision: 1, lifecycleRevision: 3 });
      await before.stop();
      // B's own assigner is resolvable.
      await rewriteAssigners(root, [{ threadId: thread, goalCreatedAt: CREATED, goalId: GOAL_ID, sender: s2,
        source: 'turn' }]);
      const store = new OutcomeReturns({ root, recheckMs: 0 });
      await store.initialize();
      try {
        const h = harness({ store });
        h.goals.set(thread, { status: 'blocked', createdAt: CREATED, updatedAt: CREATED + 7, goalId: GOAL_ID });
        h.setRevision({ goalId: GOAL_ID, status: 'blocked', missionRevision: 1, lifecycleRevision: 2 });
        await h.notices.reconcile();
        // B is told once of its own state through the normal path, never as a
        // re-notice of A's history.
        const entries = goalEntries(store);
        expect(entries.map(entry => [entry.goal.goalId, entry.goal.updatedAt, entry.status,
          'sender' in entry ? entry.sender : undefined])).toEqual([
          [goalA, CREATED + 5, 'unrouted', undefined], [GOAL_ID, CREATED + 7, 'pending', s2]]);
        expect(entries[1]!.id).toBe(goalNoticeId(thread, { ...entries[1]!.goal }));
        expect(h.logs.some(line => line.includes('renotice'))).toBe(false);
      } finally { await store.stop(); }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000);

  test('a refused completion reaches only its original assigner once after normal store drain and restart', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'goal-drain-'));
    const output = path.join(root, 'received.jsonl');
    const command = JSON.stringify([process.execPath, '-e',
      "require('node:fs').appendFileSync(process.argv[1],require('node:fs').readFileSync(0,'utf8')+'\\n')", output]);
    const store = new OutcomeReturns({ root, command, recheckMs: 0 });
    const cold = new OutcomeReturns({ root, command, recheckMs: 0 });
    const h = harness({ store });
    const revision = { goalId: GOAL_ID, status: 'complete' as const, missionRevision: 2, lifecycleRevision: 6 };
    try {
      await store.initialize();
      await store.watch(thread, 'assign', sender, 'handoff_1');
      await store.bindGoalAssigner(thread, CREATED, 'assign', GOAL_ID);
      for (let i = 1; i < OUTCOME_RETURN_LIMIT; i++) {
        await store.watch(thread, `turn_${i}`, { ...sender, thread: 'later' }, `fill_${i}`);
      }
      expect(store.list()).toHaveLength(OUTCOME_RETURN_LIMIT);
      h.setRevision(revision);
      h.goal('complete', 'finish', thread, GOAL_ID);
      const updatedAt = h.updatedAt();
      await h.advance(GOAL_NOTICE_SETTLE_MS);
      await waitFor(() => h.logs.length > 0);
      expect(h.logs[0]).toContain('cause=store_full');
      expect(goalEntries(store)).toHaveLength(0);
      h.goal('complete', 'another', thread, GOAL_ID);
      await h.advance(600_000);
      expect(goalEntries(store)).toHaveLength(0);
      await store.turnEnded(thread, 'turn_1', 'failed', '', []);
      await store.deliverDue();
      await waitFor(() => goalEntries(store).length > 0);
      expect(goalEntries(store)).toMatchObject([{ sender, goal: { ...revision, updatedAt } }]);
      await store.deliverDue();
      h.notices.stop();
      await store.stop();
      await cold.initialize();
      const restarted = harness({ store: cold });
      restarted.setRevision(revision);
      restarted.goals.set(thread, { goalId: GOAL_ID, status: 'complete', createdAt: CREATED, updatedAt });
      await restarted.notices.reconcile();
      await cold.deliverDue();
      const payloads = (await readFile(output, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      const delivered = payloads.filter(p => p.kind === 'goal');
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ to: sender, goal: revision, id: goalEntries(cold)[0]!.id });
      expect(JSON.stringify(payloads)).not.toContain(OBJECTIVE);
    } finally {
      h.notices.stop();
      await store.stop();
      await cold.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('a notice the full store refuses is logged as not recorded', async () => {
    await withStore(async store => {
      const h = harness({ store });
      await store.watch(thread, 'turn_1', sender, 'handoff_1');
      h.goal('active', 'turn_1');
      await h.flush();
      store.noticeGoal = async () => false;
      h.goal('blocked', 'turn_1');
      await h.advance(GOAL_NOTICE_SETTLE_MS);
      await waitFor(() => h.logs.length >= 1);
      expect(h.logs).toEqual([`[goal-notices] not recorded threadId=${thread} status=blocked ` +
        'reason=changed_during_turn cause=store_full']);
    });
  }, 60_000);

  test('a purely local Goal stays silent', async () => {
    await withStore(async store => {
      const h = harness({ store });
      h.goal('active');
      h.goal('blocked');
      await h.advance(GOAL_NOTICE_SETTLE_MS);
      expect(store.list()).toEqual([]);
      expect(h.logs).toEqual([]);
    });
  });
});
