import type { GoalAutoResumeState } from '../../src/lib/codex/goal-auto-resume';
import { GoalRevisionUnavailableError, verifyThreadGoalRevision, type ThreadGoalRevision } from '../../src/lib/codex/goal-revision';
import type { CodexClient } from '../../src/lib/codex/service';
import type { AppServerNotification } from '../../src/lib/codex/protocol';
import { CAPACITY_RETRY_PENDING, GOAL_NOTICE_STATUSES, type GoalAssigner, type GoalNotice, type GoalNoticeReason,
  type GoalNoticeStatus, type GoalUnroutedReason } from './outcomeReturns';
import type { SubmissionSender } from './nativeSubmissionJournal';

/**
 * Tells the agent that assigned a thread's Goal when that Goal stops (paused,
 * blocked, usage or budget limited), completes, or becomes active again after
 * such a notice.
 *
 * Each Goal's assigner is bound once, the first time the Goal is observed, and
 * later senders to the thread never replace it. A Goal whose assigner cannot
 * be determined gets unrouted notices, recorded and listed but never
 * delivered: being a recent sender to a thread does not entitle an agent to
 * that thread's Goal status, and entitlement cannot be checked from here.
 *
 * A change must stay settled for a short delay before it counts, so a Goal
 * that flips back and forth produces at most one notice per settled state. A
 * block that the automatic capacity resume is about to retry is reported once
 * as pending that resume (`capacity_retry_pending`); its outcome follows as an
 * active notice when the resume works, or as a second blocked notice when it
 * gives up. Notices carry status words, Goal times, native identity and a
 * fixed reason only, and go through the durable outcome-return store and its
 * configured command.
 */

export const GOAL_NOTICE_SETTLE_MS = 25_000;
/** Startup reconciliation reads at most this many recently attributed threads. */
export const GOAL_NOTICE_RECONCILE_LIMIT = 50;
const RECONCILE_CONCURRENCY = 5;
const TRACKED_THREAD_LIMIT = 1_000;
const FAILED_TURNS_KEPT = 4;
const CAPACITY_NOTICE_READ_BACKOFF_MS = 5 * 60_000;
const STOPPED: ReadonlySet<GoalNoticeStatus> = new Set(['paused', 'blocked', 'usageLimited', 'budgetLimited']);

/** The native Goal fields a notice uses. */
export type ObservedGoal = { status: GoalNoticeStatus; createdAt: number; updatedAt: number; goalId?: string };

export type GoalNoticesDeps = {
  now(): number;
  setTimer(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  /** The Goal's assigner record, bound on first call and immutable after;
   * null for a thread with no recorded attributed input. */
  bindAssigner(threadId: string, goalCreatedAt: number, turnId: string | null,
    goalId?: string): Promise<GoalAssigner | null>;
  /** The last notice recorded for the thread, or null; `unrouted` when it was
   * recorded without a recipient. */
  lastNotice(threadId: string): Promise<(GoalNotice & { unrouted?: boolean }) | null>;
  /** Durably queue a notice for delivery to the assigner, or record it unrouted.
   * `perRecipient` gives each of several recipients of one change its own entry.
   * False when the store is full of undelivered entries and refused it. */
  record(threadId: string, route: { sender: SubmissionSender } | { unrouted: GoalUnroutedReason },
    notice: GoalNotice, options?: { perRecipient?: boolean }): Promise<boolean | void>;
  /** The thread's current native Goal identity and revisions; may throw. */
  readRevision(threadId: string): Promise<{ createdAt: number; revision: ThreadGoalRevision } | null>;
  /** The automatic capacity resume's view of the thread. */
  autoResumeState(threadId: string): GoalAutoResumeState | null;
  /** Recheck an exhausted episode's exact native Goal/failed-turn identity
   * after a transient read failure; never submits or retries a Goal CAS. */
  refreshAutoResumeIdentity?(threadId: string): Promise<void>;
  /** Startup only: threads with a known sender, most recent first. */
  recentSenderThreads(limit: number): Promise<string[]>;
  /** Persisted capacity episodes must not be omitted by the recent-sender cap. */
  capacityThreads?(): string[];
  /** Startup only: the thread's current Goal, or null when it has none. */
  readGoal(threadId: string): Promise<ObservedGoal | null>;
  log(line: string): void;
  settleMs?: number;
};

/** Whether `current` differs from what the assigner was last told. Active is
 * reported only to correct an earlier stopped notice; a completed Goal stays
 * reported as complete. After a notice that an automatic resume is pending,
 * the same block is reported again once with its final reason. */
export function goalNoticeDue(current: Pick<ObservedGoal, 'status' | 'createdAt' | 'goalId'> & { reason?: GoalNoticeReason },
  last: GoalNotice | null): boolean {
  if (last && 'goalId' in current && current.goalId !== last.goalId) return current.status !== 'active';
  if (current.status === 'active') return !!last && STOPPED.has(last.status);
  if (!last || last.status !== current.status || last.createdAt !== current.createdAt) return true;
  return last.reason === CAPACITY_RETRY_PENDING && current.reason !== undefined &&
    current.reason !== CAPACITY_RETRY_PENDING;
}

function capacityOutcomeReason(episode: Extract<GoalAutoResumeState, { state: 'exhausted' }>): GoalNoticeReason {
  if (episode.outcome === 'unconfirmed') return 'resume_result_unconfirmed';
  if (episode.outcome === 'not_submitted') return 'capacity_resume_not_submitted';
  return 'model_capacity_exhausted';
}

/** The fixed-vocabulary cause of a change, from what the notifications show. */
export function goalChangeReason(status: GoalNoticeStatus, turnId: string | null, turnFailed: boolean,
  autoResume: GoalAutoResumeState | null): GoalNoticeReason {
  if (status === 'usageLimited') return 'usage_limit';
  if (status === 'budgetLimited') return 'budget_limit';
  if (status === 'blocked' && turnId && turnFailed) {
    return autoResume?.state === 'exhausted'
      ? capacityOutcomeReason(autoResume)
      : 'turn_error';
  }
  return turnId ? 'changed_during_turn' : 'changed_outside_turn';
}

function observedGoal(value: unknown): ObservedGoal | null {
  const goal = value as Partial<ObservedGoal> | null;
  return goal && typeof goal === 'object' && GOAL_NOTICE_STATUSES.includes(goal.status as GoalNoticeStatus) &&
    Number.isFinite(goal.createdAt) && Number.isFinite(goal.updatedAt)
    ? { status: goal.status!, createdAt: goal.createdAt!, updatedAt: goal.updatedAt! } : null;
}

/** Startup notices may use a connected legacy result, but must not launch a runtime. */
export async function readStartupGoalObservation(
  client: Pick<CodexClient, 'threadGoalRevisionGet'>, threadId: string,
): Promise<ObservedGoal | null> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!client.threadGoalRevisionGet) throw new GoalRevisionUnavailableError();
    const result = await Promise.race([
      client.threadGoalRevisionGet({ threadId }),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new GoalRevisionUnavailableError()), 5_000);
      }),
    ]);
    const { goal } = result;
    const legacy = !Object.prototype.hasOwnProperty.call(result, 'revision');
    const revision = legacy ? null : verifyThreadGoalRevision(goal,
      (result as { revision?: unknown }).revision, threadId);
    if (goal === null) return null;
    const observation = observedGoal(goal);
    if (!observation || goal.threadId !== threadId) throw new GoalRevisionUnavailableError();
    return revision ? { ...observation, goalId: revision.goalId } : observation;
  } catch {
    throw new GoalRevisionUnavailableError();
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
  }
}

type CapacityNoticeRetry = { expected: ThreadGoalRevision; reason: GoalNoticeReason; startup: boolean };
type Pending = {
  goal: ObservedGoal;
  turnId: string | null;
  /** Status seen just before this change began, when known. */
  from?: GoalNoticeStatus;
  timer?: unknown;
  /** Settle checks that found the automatic resume between attempts. */
  waitingChecks: number;
  observedDispatch?: ThreadGoalRevision;
  capacityRetry?: CapacityNoticeRetry;
};
type ThreadState = { lastSeen?: GoalNoticeStatus; failedTurns: string[]; pending?: Pending; generation: number;
  sawGoalNotification?: boolean;
  startupGoalReadTimer?: { handle?: unknown };
  /** Creation time of the Goal whose assigner record is known to exist. */
  boundGoal?: string };

export class GoalNotices {
  private readonly threads = new Map<string, ThreadState>();
  private chain = Promise.resolve();
  private stopped = false;
  private readonly settleMs: number;

  constructor(private readonly deps: GoalNoticesDeps) {
    this.settleMs = deps.settleMs ?? GOAL_NOTICE_SETTLE_MS;
  }

  handleNotification(notification: AppServerNotification): void {
    if (this.stopped) return;
    const method = notification.method as string;
    const params = notification.params as Record<string, unknown> | undefined;
    const threadId = typeof params?.threadId === 'string' ? params.threadId : null;
    if (!threadId) return;

    if (method === 'turn/completed') {
      const turn = params?.turn as { id?: unknown; status?: unknown } | undefined;
      if (turn?.status !== 'failed' || typeof turn.id !== 'string') return;
      const state = this.state(threadId);
      state.failedTurns = [...state.failedTurns, turn.id].slice(-FAILED_TURNS_KEPT);
      return;
    }

    if (method === 'thread/goal/cleared') {
      // Invalidate a startup observation even if no Goal was seen locally yet.
      // The thread-only event does not establish which native Goal was cleared.
      const state = this.state(threadId);
      state.sawGoalNotification = true;
      this.cancel(state);
      state.lastSeen = undefined;
      return;
    }

    if (method !== 'thread/goal/updated') return;
    const goal = observedGoal(params?.goal);
    if (!goal) return;
    // Native IDs come from the event's own Goal, not a later read of the
    // thread, which may already refer to a replacement in the same second.
    if (params && Object.prototype.hasOwnProperty.call(params, 'goalId')) {
      if (typeof params.goalId !== 'string' ||
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(params.goalId)) return;
      goal.goalId = params.goalId;
    }
    const turnId = typeof params?.turnId === 'string' ? params.turnId : null;
    const state = this.state(threadId);
    state.sawGoalNotification = true;
    this.clearStartupGoalReadTimer(state);
    const goalKey = JSON.stringify([goal.createdAt, goal.goalId ?? null]);
    if (state.boundGoal !== goalKey) this.bind(threadId, state, goal, turnId);
    const previous = state.lastSeen;
    state.lastSeen = goal.status;
    if (state.pending) {
      const statusChanged = state.pending.goal.status !== goal.status ||
        state.pending.goal.goalId !== goal.goalId || state.pending.goal.createdAt !== goal.createdAt;
      state.pending.goal = goal;
      // Usage accounting refreshes an unchanged status; only a real change restarts the settle delay.
      if (!statusChanged) return;
      state.pending.from ??= previous;
      state.pending.turnId = turnId;
      state.pending.waitingChecks = 0;
      state.pending.observedDispatch = undefined;
      state.pending.capacityRetry = undefined;
      this.arm(threadId, state, this.settleMs);
      return;
    }
    if (previous === goal.status && state.boundGoal === goalKey) return;
    state.pending = { goal, turnId, from: previous, waitingChecks: 0 };
    this.arm(threadId, state, this.settleMs);
  }

  /** Once at startup: report a Goal that stopped, completed or resumed while
   * this server was not running and was never reported. */
  async reconcile(): Promise<void> {
    const threads = [...new Set([...(this.deps.capacityThreads?.() ?? []),
      ...await this.deps.recentSenderThreads(GOAL_NOTICE_RECONCILE_LIMIT)])].slice(0, 500);
    let next = 0;
    const worker = async () => {
      while (!this.stopped && next < threads.length) {
        const threadId = threads[next++]!;
        await this.reconcileThread(threadId, this.state(threadId));
      }
    };
    await Promise.all(Array.from({ length: Math.min(RECONCILE_CONCURRENCY, threads.length) }, worker));
  }

  private async reconcileThread(threadId: string, state: ThreadState, retry?: CapacityNoticeRetry): Promise<void> {
    // Failure-only turn history does not invalidate a startup Goal observation.
    const current = () => !this.stopped && this.threads.get(threadId) === state &&
      !state.sawGoalNotification && !state.pending && !state.startupGoalReadTimer &&
      (!retry || this.matchesCapacityEpisode(threadId, retry.expected, retry.reason));
    if (retry && !current()) return;
    const prior = this.deps.autoResumeState(threadId);
    let goal: ObservedGoal | null;
    try { goal = await this.deps.readGoal(threadId); } catch {
      if (!retry && current() && prior?.state === 'exhausted' && prior.expected?.status === 'blocked') {
        const reason = capacityOutcomeReason(prior);
        if (!this.matchesCapacityEpisode(threadId, prior.expected, reason)) return;
        const timer: NonNullable<ThreadState['startupGoalReadTimer']> = {};
        const exact = { expected: { ...prior.expected }, reason, startup: true } as const;
        state.startupGoalReadTimer = timer;
        timer.handle = this.deps.setTimer(() => {
          if (state.startupGoalReadTimer !== timer) return;
          state.startupGoalReadTimer = undefined;
          void this.reconcileThread(threadId, state, exact)
            .catch(error => this.deps.log(`[goal-notices] failed threadId=${threadId} error=${String(error)}`));
        }, Math.max(this.settleMs, CAPACITY_NOTICE_READ_BACKOFF_MS));
        return;
      }
      // The read's own error text may carry runtime detail; only the id is logged.
      this.deps.log(`[goal-notices] reconcile skipped threadId=${threadId} reason=goal-read-unavailable`);
      return;
    }
    if (!goal || !current() || (retry && goal.status !== 'blocked')) return;
    let capacity = goal.status === 'blocked' ? this.deps.autoResumeState(threadId) : null;
    if (capacity?.state === 'in_flight') {
      state.pending = { goal, turnId: null, waitingChecks: 0, observedDispatch: capacity.expected };
      this.arm(threadId, state, this.settleMs);
      return;
    }
    const terminalCapacity = capacity?.state === 'exhausted';
    if (terminalCapacity && capacity?.state === 'exhausted' && !capacity.expected) {
      try { await this.deps.refreshAutoResumeIdentity?.(threadId); } catch { /* Keep the exact notice pending. */ }
      if (!current()) return;
      capacity = this.deps.autoResumeState(threadId);
      if (capacity?.state !== 'exhausted' || !capacity.expected) {
        state.pending = { goal, turnId: null, waitingChecks: 0 };
        this.arm(threadId, state, Math.max(this.settleMs, 5 * 60_000));
        return;
      }
    }
    const expected = capacity?.state === 'exhausted' ? capacity.expected : undefined;
    const reason = capacity?.state === 'exhausted' ? capacityOutcomeReason(capacity) : 'unknown';
    const backoff = () => {
      if (!retry && expected && current()) this.armCapacityRetry(threadId, state,
        { goal, turnId: null, waitingChecks: 0 }, { expected, reason, startup: true });
    };
    if (terminalCapacity) {
      try {
        const read = await this.deps.readRevision(threadId);
        if (!current() || !read || !expected || read.createdAt !== goal.createdAt ||
            read.revision.goalId !== expected.goalId ||
            read.revision.missionRevision !== expected.missionRevision ||
            read.revision.lifecycleRevision !== expected.lifecycleRevision ||
            read.revision.status !== 'blocked') return;
      } catch {
        backoff();
        return;
      }
    }
    try { await this.serialize(async () => {
      if (current()) await this.decide(threadId, goal, { reason }, null, current, expected, true, backoff);
    }); }
    catch (error) { this.deps.log(`[goal-notices] failed threadId=${threadId} error=${String(error)}`); }
  }

  stop(): void {
    this.stopped = true;
    for (const state of this.threads.values()) this.cancel(state);
    this.threads.clear();
  }

  private state(threadId: string): ThreadState {
    let state = this.threads.get(threadId);
    if (!state) {
      if (this.threads.size >= TRACKED_THREAD_LIMIT) {
        for (const [id, candidate] of this.threads) {
          if (!candidate.pending && !candidate.startupGoalReadTimer) { this.threads.delete(id); break; }
        }
      }
      state = { failedTurns: [], generation: 0 };
      this.threads.set(threadId, state);
    }
    return state;
  }

  /** Bind the Goal's assigner when it is first observed, in the turn that
   * shows it, before any later decision about that Goal. */
  private bind(threadId: string, state: ThreadState, goal: ObservedGoal, turnId: string | null): void {
    const goalKey = JSON.stringify([goal.createdAt, goal.goalId ?? null]);
    void this.serialize(async () => {
      if (this.stopped || state.boundGoal === goalKey) return;
      if (await this.deps.bindAssigner(threadId, goal.createdAt, turnId, goal.goalId)) state.boundGoal = goalKey;
    }).catch(error => this.deps.log(`[goal-notices] failed threadId=${threadId} error=${String(error)}`));
  }

  private arm(threadId: string, state: ThreadState, delayMs: number): void {
    if (state.pending?.timer !== undefined) this.deps.clearTimer(state.pending.timer);
    const generation = ++state.generation;
    state.pending!.timer = this.deps.setTimer(() => {
      void this.serialize(() => this.settle(threadId, state, generation))
        .catch(error => this.deps.log(`[goal-notices] failed threadId=${threadId} error=${String(error)}`));
    }, delayMs);
  }

  private cancel(state: ThreadState): void {
    state.generation += 1;
    this.clearStartupGoalReadTimer(state);
    if (state.pending?.timer !== undefined) this.deps.clearTimer(state.pending.timer);
    state.pending = undefined;
  }

  private clearStartupGoalReadTimer(state: ThreadState): void {
    const timer = state.startupGoalReadTimer;
    state.startupGoalReadTimer = undefined;
    if (timer?.handle !== undefined) this.deps.clearTimer(timer.handle);
  }

  private matchesCapacityEpisode(threadId: string, expected: ThreadGoalRevision, reason: GoalNoticeReason): boolean {
    const episode = this.deps.autoResumeState(threadId);
    if (episode?.state !== 'exhausted' || capacityOutcomeReason(episode) !== reason) return false;
    const live = episode.expected;
    return !!live && live.goalId === expected.goalId && live.status === expected.status &&
      live.missionRevision === expected.missionRevision && live.lifecycleRevision === expected.lifecycleRevision;
  }

  private armCapacityRetry(threadId: string, state: ThreadState, pending: Pending, retry: CapacityNoticeRetry): void {
    if (!this.matchesCapacityEpisode(threadId, retry.expected, retry.reason)) return;
    state.pending = { ...pending, capacityRetry: retry };
    this.arm(threadId, state, Math.max(this.settleMs, CAPACITY_NOTICE_READ_BACKOFF_MS));
  }

  private async settle(threadId: string, state: ThreadState, generation: number): Promise<void> {
    const pending = state.pending;
    const current = () => this.threads.get(threadId) === state && state.generation === generation;
    if (this.stopped || !current() || !pending) return;
    pending.timer = undefined;
    const { goal, turnId } = pending;
    if (pending.capacityRetry) {
      const { expected, reason, startup } = pending.capacityRetry;
      state.pending = undefined;
      if (!this.matchesCapacityEpisode(threadId, expected, reason)) return;
      await this.decide(threadId, goal, { reason, from: pending.from }, turnId,
        current, expected, startup);
      return;
    }
    let autoResume = goal.status === 'blocked' ? this.deps.autoResumeState(threadId) : null;
    if (autoResume?.state === 'in_flight') {
      if (pending.observedDispatch && pending.observedDispatch !== autoResume.expected) {
        state.pending = undefined;
        return;
      }
      pending.observedDispatch = autoResume.expected;
      // Wait outside the serialized notice path. A new Goal event or stop
      // invalidates this wake; a slow dispatch does not need a polling timer.
      void autoResume.settled.then(() => {
        if (!this.stopped && current() && state.pending === pending) this.arm(threadId, state, 0);
      }).catch(error => this.deps.log(`[goal-notices] failed threadId=${threadId} error=${String(error)}`));
      return;
    }
    if (pending.observedDispatch &&
        (autoResume?.state !== 'exhausted' || autoResume.expected !== pending.observedDispatch)) {
      // A resolved or superseded dispatch is not a new blocked observation.
      state.pending = undefined;
      return;
    }
    if (autoResume?.state === 'scheduled' || (autoResume?.state === 'waiting' && pending.waitingChecks < 1)) {
      // The automatic resume acts first. Report the block once as pending
      // that resume, then look again after its attempt settles.
      const current = () => state.generation === generation && state.pending === pending;
      await this.decide(threadId, goal, { reason: CAPACITY_RETRY_PENDING, from: pending.from }, turnId, current);
      if (this.stopped || !current()) return;
      if (autoResume.state === 'scheduled') {
        this.arm(threadId, state, Math.max(0, autoResume.retryAt - this.deps.now()) + this.settleMs);
      } else {
        // Between scheduling and an attempt's result; give it one more delay.
        pending.waitingChecks += 1;
        this.arm(threadId, state, this.settleMs);
      }
      return;
    }
    if (goal.status === 'blocked' && autoResume?.state === 'exhausted' && !autoResume.expected) {
      try { await this.deps.refreshAutoResumeIdentity?.(threadId); } catch { /* Retry only the read later. */ }
      if (this.stopped || state.generation !== generation || state.pending !== pending) return;
      autoResume = this.deps.autoResumeState(threadId);
    }
    if (goal.status === 'blocked' && autoResume?.state === 'exhausted' && !autoResume.expected) {
      // The last capacity block's identity has not survived a native read
      // yet. Keep the same pending notice instead of recording an unbound
      // terminal outcome; a later settled check may bind it.
      this.arm(threadId, state, Math.max(this.settleMs, 5 * 60_000));
      return;
    }
    state.pending = undefined;
    const reason = autoResume?.state === 'exhausted' && goal.status === 'blocked'
      ? capacityOutcomeReason(autoResume)
      : goalChangeReason(goal.status, turnId, !!turnId && state.failedTurns.includes(turnId), autoResume);
    const expected = autoResume?.state === 'exhausted' ? autoResume.expected : undefined;
    await this.decide(threadId, goal, { reason, from: pending.from }, turnId, current, expected, false, () => {
      if (expected && !this.stopped && current()) {
        this.armCapacityRetry(threadId, state, pending, { expected, reason, startup: false });
      }
    });
  }

  private async decide(threadId: string, goal: ObservedGoal, cause: { reason: GoalNoticeReason;
    from?: GoalNoticeStatus }, turnId: string | null, current: () => boolean = () => true,
    expected?: ThreadGoalRevision, startup = false, onRevisionUnavailable?: () => void): Promise<void> {
    const terminal = cause.reason === 'model_capacity_exhausted' || cause.reason === 'resume_result_unconfirmed' ||
      cause.reason === 'capacity_resume_not_submitted';
    if (terminal && (!expected || expected.status !== goal.status ||
        (goal.goalId !== undefined && goal.goalId !== expected.goalId))) return;
    if (expected && !goal.goalId) {
      try {
        const read = await this.deps.readRevision(threadId);
        if (!read || read.createdAt !== goal.createdAt || read.revision.goalId !== expected.goalId ||
            read.revision.missionRevision !== expected.missionRevision ||
            read.revision.lifecycleRevision !== expected.lifecycleRevision ||
            read.revision.status !== goal.status) return;
        goal = { ...goal, goalId: expected.goalId };
      } catch {
        if (terminal) onRevisionUnavailable?.();
        return;
      }
    }
    const assigner = await this.deps.bindAssigner(threadId, goal.createdAt, turnId, goal.goalId);
    if (!assigner || this.stopped || !current()) return;
    const last = await this.deps.lastNotice(threadId);
    // At startup only, a Goal that is blocked now and whose block was last
    // recorded unrouted (an assigner lost before the legacy record was
    // adopted) is told once to the assigner it now resolves to. Only for the
    // same native Goal: the last notice and the current Goal must carry the
    // same Goal ID, since another Goal of the same second shares the
    // creation time. Recorded per recipient, so its ID differs from the
    // unrouted entry's and the routed entry becomes the last notice; nothing
    // older is replayed.
    const renotice = startup && goal.status === 'blocked' && !!last?.unrouted && last.status === 'blocked' &&
      last.createdAt === goal.createdAt && last.goalId !== undefined && last.goalId === goal.goalId &&
      'sender' in assigner;
    // Capacity dispatch outcomes are different observations from an ordinary
    // blocked notice, even when both describe the same Goal and timestamp.
    const exactDispatchOutcome = cause.reason === 'capacity_resume_not_submitted' ||
      cause.reason === 'resume_result_unconfirmed';
    const due = renotice || (exactDispatchOutcome
      ? !last || last.inputId !== undefined || last.reason !== cause.reason ||
        last.goalId !== expected?.goalId || last.status !== expected?.status ||
        last.missionRevision !== expected?.missionRevision || last.lifecycleRevision !== expected?.lifecycleRevision
      : goalNoticeDue({ ...goal, reason: cause.reason }, last));
    if (!due || this.stopped || !current()) return;
    let identity: Pick<GoalNotice, 'goalId' | 'missionRevision' | 'lifecycleRevision'>;
    try { identity = await this.identity(threadId, goal); }
    catch {
      if (terminal) {
        onRevisionUnavailable?.();
        return;
      }
      identity = {};
    }
    const notice: GoalNotice = { status: goal.status, reason: cause.reason, createdAt: goal.createdAt,
      updatedAt: goal.updatedAt, ...(cause.from && cause.from !== goal.status && { previousStatus: cause.from }),
      ...identity };
    if (expected) {
      // Binding the assigner and checking deduplication both await. Never
      // stamp a terminal episode with whatever revision is current afterward.
      if (notice.goalId !== expected.goalId || notice.missionRevision !== expected.missionRevision ||
          notice.lifecycleRevision !== expected.lifecycleRevision ||
          !this.matchesCapacityEpisode(threadId, expected, cause.reason)) return;
    }
    if (this.stopped || !current()) return;
    const refused = () => this.deps.log(`[goal-notices] not recorded threadId=${threadId} status=${goal.status} ` +
      `reason=${cause.reason} cause=store_full`);
    if ('unrouted' in assigner) {
      if (await this.deps.record(threadId, assigner, notice) === false) return refused();
      this.deps.log(`[goal-notices] unrouted threadId=${threadId} status=${goal.status} reason=${assigner.unrouted} ` +
        'delivery=none listed=outcome-returns');
      return;
    }
    if (await this.deps.record(threadId, assigner, notice, renotice ? { perRecipient: true } : undefined) === false) {
      return refused();
    }
    this.deps.log(`[goal-notices] queued threadId=${threadId} status=${goal.status} reason=${cause.reason}` +
      (renotice ? ' renotice=last-unrouted' : ''));
  }

  /** The native Goal identity and revisions, only when the read shows this
   * same Goal (creation time) in this same status. */
  private async identity(threadId: string, goal: ObservedGoal):
    Promise<Pick<GoalNotice, 'goalId' | 'missionRevision' | 'lifecycleRevision'>> {
    if (!goal.goalId) return {};
    const read = await this.deps.readRevision(threadId);
    if (!read || read.createdAt !== goal.createdAt || read.revision.status !== goal.status ||
        read.revision.goalId !== goal.goalId) return {};
    const { goalId, missionRevision, lifecycleRevision } = read.revision;
    return { goalId, missionRevision, lifecycleRevision };
  }

  /** One decision at a time, so two changes never both see "no earlier notice". */
  private serialize(fn: () => Promise<void>): Promise<void> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }
}
