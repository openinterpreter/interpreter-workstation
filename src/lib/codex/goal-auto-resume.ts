import type { AppServerNotification } from './protocol';
import { GoalRevisionConflictError, GoalRevisionDeferredError, type ThreadGoalRevision } from './goal-revision';

/**
 * Automatic resume of a Goal that the native runtime blocked only because the
 * model provider was temporarily out of capacity.
 *
 * The runtime blocks an active Goal after any turn error other than a usage
 * limit, and it does not retry a "model at capacity" refusal itself. Left
 * alone, a short provider capacity dip therefore stops a long-running Goal
 * until someone resumes it by hand. This module observes the native
 * notifications, and when a Goal was blocked by exactly such a failure it
 * resumes that same Goal (native compare-and-set on the observed revision)
 * after a bounded backoff.
 *
 * The runtime adapter persists only bounded, exact-identity episodes. A
 * pre-CAS intent is recorded before submission; an interrupted submission is
 * terminally unconfirmed, never automatically repeated after restart.
 */

const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504, 529]);
const CAPACITY_MESSAGE_RE =
  /\b(?:at capacity|overloaded|experiencing high demand|temporarily unavailable|service unavailable)\b/i;
const ACCOUNT_LIMIT_MESSAGE_RE =
  /\b(?:(?:usage|rate|subscription)\s+limits?|quota|billing|insufficient\s+credits?|(?:token|spending)\s+budget)\b/i;
const HTTP_ERROR_VARIANTS = [
  'httpConnectionFailed',
  'responseStreamConnectionFailed',
  'responseStreamDisconnected',
  'responseTooManyFailedAttempts',
] as const;

/**
 * True only for a temporary, provider-side capacity refusal: the model is at
 * capacity or overloaded, or the provider is temporarily unavailable. Usage
 * and quota limits, rate limits, authorization, context length, policy
 * refusals, bad requests and sandbox errors are never transient here, even
 * when their message happens to contain similar words.
 */
export function isTransientCapacityError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { message, codexErrorInfo: info } = error as { message?: unknown; codexErrorInfo?: unknown };
  // A contradictory structured overload code must not turn a genuine
  // subscription, quota or billing refusal into an automatic retry.
  if (typeof message === 'string' && ACCOUNT_LIMIT_MESSAGE_RE.test(message)) return false;
  const capacityMessage = typeof message === 'string' && CAPACITY_MESSAGE_RE.test(message);
  if (info === 'serverOverloaded') return true;
  // The runtime also reports unrelated internal failures with this code, so
  // only its high-demand wording counts.
  if (info === 'internalServerError') return capacityMessage;
  if (info && typeof info === 'object') {
    for (const variant of HTTP_ERROR_VARIANTS) {
      if (variant in info) {
        const status = (info as Record<string, { httpStatusCode?: unknown } | undefined>)[variant]?.httpStatusCode;
        return typeof status === 'number' && TRANSIENT_HTTP_STATUSES.has(status);
      }
    }
    return false;
  }
  if (info === null || info === undefined || info === 'other') return capacityMessage;
  return false;
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** Delay before each automatic resume attempt; the last entry repeats. */
export const GOAL_AUTO_RESUME_DELAYS_MS: readonly number[] = [30 * SECOND, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE];
/** Attempts stop once the next one would land later than this after the first capacity block. */
export const GOAL_AUTO_RESUME_WINDOW_MS = 2 * 60 * MINUTE;
/** A turn that ran at least this long counts as progress and restarts the schedule. */
export const GOAL_PROGRESS_TURN_MS = 5 * MINUTE;

export function goalAutoResumeDelayMs(attempt: number): number {
  const index = Math.min(Math.max(0, attempt), GOAL_AUTO_RESUME_DELAYS_MS.length - 1);
  return GOAL_AUTO_RESUME_DELAYS_MS[index]!;
}

export type GoalAutoResumeDeps = {
  now(): number;
  setTimer(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  /** Exact native Goal identity; throws when the runtime cannot provide it. */
  readRevision(threadId: string): Promise<ThreadGoalRevision | null>;
  /** Native compare-and-set from `expected` (blocked) to active. */
  resume(threadId: string, expected: ThreadGoalRevision): Promise<void>;
  persist?(entries: GoalAutoResumeSnapshot[]): void;
  /** Recheck the saved failed turn, not merely a blocked Goal on a reused thread. */
  verifyFailedTurn?(threadId: string, turnId: string): Promise<boolean>;
  log(line: string): void;
};

export type GoalAutoResumeSnapshot = { threadId: string; turnId: string; expected?: ThreadGoalRevision;
  goalId?: string; observedGoalId?: string; missionRevision?: number; goalCreatedAt?: number;
  preflightChecks?: number; attempts: number; episodeStartedAt: number; retryAt: number;
  phase: 'preflight' | 'scheduled' | 'uncertain' | 'exhausted' };

/** Validate the stored pair, not permission to resume. V1 initial preflights
 * can lack both fields. Isolate an unfenced repeat in resolvePreflight rather
 * than rejecting the whole ledger or dropping the row on the next write. */
export function validPreflightShape(item: GoalAutoResumeSnapshot): boolean {
  if (item.expected !== undefined) return false;
  if (item.goalId === undefined) return item.missionRevision === undefined;
  return typeof item.goalId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(item.goalId) &&
    Number.isSafeInteger(item.missionRevision) && (item.missionRevision ?? -1) >= 0;
}

export type GoalAutoResumeState =
  | { state: 'scheduled'; attempt: number; retryAt: number }
  | { state: 'waiting'; attempt: number }
  | { state: 'in_flight'; attempt: number; expected: ThreadGoalRevision; settled: Promise<void> }
  | { state: 'exhausted'; reason: string; outcome?: 'unconfirmed' | 'not_submitted'; expected?: ThreadGoalRevision };

type FailedTurn = { turnId: string; transient: boolean; durationMs: number | null };

type ThreadEntry = {
  /** Resume attempts issued since the episode started. */
  attempts: number;
  /** When the first capacity block of this episode was observed. */
  episodeStartedAt: number | null;
  /** Last failed turn and the turn that the runtime blamed for a block. */
  failedTurn?: FailedTurn;
  blockedTurnId?: string;
  /** Local start times for turns whose completion carries no duration. */
  turnStartedAt?: { turnId: string; at: number };
  timer?: unknown;
  retryAt?: number;
  expected?: ThreadGoalRevision;
  goalId?: string;
  missionRevision?: number;
  goalCreatedAt?: number;
  /** Immutable native identity from the block notification, not a later GET. */
  observedGoalId?: string;
  preflight?: boolean;
  preflightChecks?: number;
  sourceTurnId?: string;
  uncertain?: boolean;
  /** Live observations only. A restart cannot infer these from the uncertain journal row. */
  dispatchObservation?: { phase: 'in_flight'; expected: ThreadGoalRevision; settled: Promise<void> } |
    { phase: 'not_submitted' };
  /** In-memory CAS evidence only. The durable uncertain row is still a no-retry fence. */
  settledCas?: 'goal-changed' | 'resume-confirmed';
  exhaustedReason?: string;
  /** Bumped on every cancellation so in-flight reads/resumes can tell they are stale. */
  generation: number;
};

function hasPriorMission(entry: ThreadEntry): boolean {
  return entry.goalId !== undefined && entry.missionRevision !== undefined;
}

export class GoalAutoResume {
  private readonly threads = new Map<string, ThreadEntry>();
  private stopped = false;

  constructor(private readonly deps: GoalAutoResumeDeps) {}

  threadIds(): string[] { return [...this.threads.keys()]; }

  snapshot(): GoalAutoResumeSnapshot[] {
    return [...this.threads].flatMap(([threadId, entry]) => entry.sourceTurnId &&
      entry.episodeStartedAt !== null && (entry.retryAt !== undefined || entry.exhaustedReason || entry.preflight)
      ? [{ threadId, turnId: entry.sourceTurnId, expected: entry.expected,
        goalId: entry.goalId, observedGoalId: entry.preflight ? entry.observedGoalId : undefined,
        preflightChecks: entry.preflight ? entry.preflightChecks : undefined,
        missionRevision: entry.missionRevision, goalCreatedAt: entry.goalCreatedAt,
        attempts: entry.attempts,
        episodeStartedAt: entry.episodeStartedAt, retryAt: entry.retryAt ?? this.deps.now(),
        phase: entry.preflight ? 'preflight' as const : entry.uncertain ? 'uncertain' as const :
          entry.exhaustedReason ? 'exhausted' as const : 'scheduled' as const }]
      : []);
  }

  /** Startup only. Never reconstruct a CAS from a Goal status alone. */
  async restore(saved: GoalAutoResumeSnapshot[]): Promise<void> {
    const bounded = saved.slice(0, 500);
    const pending: Array<{ item: GoalAutoResumeSnapshot; entry: ThreadEntry; generation: number }> = [];
    // Install the full ledger before a native read can yield to notifications
    // that persist a replacement snapshot. Uncertain entries win duplicates.
    for (const item of [...bounded.filter(item => item?.phase === 'uncertain'),
      ...bounded.filter(item => item?.phase !== 'uncertain')]) {
      if (this.stopped || !item || !/^[0-9a-f-]{36}$/i.test(item.threadId) ||
          this.threads.has(item.threadId) ||
          typeof item.turnId !== 'string' || (item.phase === 'scheduled' && item.expected?.status !== 'blocked') ||
          (item.phase !== 'preflight' && (typeof item.goalId !== 'string' ||
            !/^[0-9a-f-]{36}$/i.test(item.goalId) || !Number.isSafeInteger(item.missionRevision))) ||
          (item.phase === 'preflight' && !validPreflightShape(item)) ||
          (item.observedGoalId !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(item.observedGoalId)) ||
          (item.preflightChecks !== undefined && (!Number.isSafeInteger(item.preflightChecks) ||
            item.preflightChecks < 0 || item.preflightChecks > 100)) ||
          (item.expected && (item.expected.goalId !== item.goalId ||
            item.expected.missionRevision !== item.missionRevision)) ||
          !Number.isSafeInteger(item.attempts) || item.attempts < 0 || item.attempts > 100 ||
          !Number.isFinite(item.episodeStartedAt) || !Number.isFinite(item.retryAt) ||
          !['preflight', 'scheduled', 'uncertain', 'exhausted'].includes(item.phase)) continue;
      const entry = this.entry(item.threadId);
      entry.attempts = item.attempts;
      entry.episodeStartedAt = item.episodeStartedAt;
      entry.sourceTurnId = item.turnId;
      entry.expected = item.expected;
      entry.goalId = item.goalId ?? item.expected?.goalId;
      entry.missionRevision = item.missionRevision ?? item.expected?.missionRevision;
      entry.retryAt = item.retryAt;
      entry.goalCreatedAt = item.goalCreatedAt;
      if (item.phase === 'preflight') {
        entry.preflight = true;
        entry.observedGoalId = item.observedGoalId;
        entry.preflightChecks = item.preflightChecks ?? 0;
        // An old runtime's second-resolution createdAt cannot identify its
        // Goal. An exact event ID may instead be revalidated after restart.
        if (!item.observedGoalId) {
          entry.exhaustedReason = 'model capacity native Goal identity absent from block notification';
          continue;
        }
      } else if (item.phase !== 'scheduled') {
        entry.exhaustedReason = item.phase === 'uncertain' ? 'model capacity resume outcome unconfirmed' :
          'model capacity retry bound reached';
        entry.uncertain = item.phase === 'uncertain';
        if (entry.uncertain) continue;
        // A preceding attempt's revision cannot identify the final failed
        // turn. Recover the terminal notice identity from this turn only.
        entry.expected = undefined;
      }
      pending.push({ item, entry, generation: ++entry.generation });
    }
    for (const { item, entry, generation } of pending) {
      const superseded = () => this.stopped || entry.generation !== generation ||
        this.threads.get(item.threadId) !== entry;
      if (superseded()) continue;
      if (item.phase === 'preflight') {
        await this.resolvePreflight(item.threadId, entry, generation);
        continue;
      }
      if (item.phase === 'exhausted') {
        await this.refreshExhaustedIdentity(item.threadId);
        continue;
      }
      const unavailable = () => {
        if (!superseded()) entry.exhaustedReason = 'model capacity retry identity unavailable after restart';
      };
      const restoreScheduled = async (): Promise<void> => {
        if (superseded()) return;
        let current: ThreadGoalRevision | null;
        try {
          current = await this.deps.readRevision(item.threadId);
        } catch (error) {
          if (superseded()) return;
          // Retry only unsent inspection, retaining the exact saved tuple.
          // Never convert this to a fresh preflight or reissue a CAS.
          if (!(error instanceof GoalRevisionDeferredError)) throw error;
          const next = this.deps.now() + 30_000;
          if (next - item.episodeStartedAt > GOAL_AUTO_RESUME_WINDOW_MS) {
            entry.exhaustedReason = 'model capacity preflight window exhausted';
            return;
          }
          entry.timer = this.deps.setTimer(() => {
            if (superseded()) return;
            entry.timer = undefined;
            void restoreScheduled().catch(unavailable).then(() => {
              // The unchanged scheduled intent is already durable.
              if (!superseded() && entry.exhaustedReason) this.persist();
            }).catch(() => this.deps.log('[goal-auto-resume] restart custody unavailable'));
          }, 30_000);
          return;
        }
        if (superseded()) return;
        const same = current && current.goalId === item.expected!.goalId &&
          current.missionRevision === item.expected!.missionRevision &&
          current.lifecycleRevision === item.expected!.lifecycleRevision && current.status === 'blocked';
        const turn = await this.deps.verifyFailedTurn?.(item.threadId, item.turnId);
        if (superseded()) return;
        if (!same || turn !== true ||
            Math.max(this.deps.now(), item.retryAt) - item.episodeStartedAt > GOAL_AUTO_RESUME_WINDOW_MS) {
          entry.exhaustedReason = 'model capacity retry identity could not be verified after restart';
          return;
        }
        entry.timer = this.deps.setTimer(() => { void this.fire(item.threadId, entry, generation); },
          Math.max(0, item.retryAt - this.deps.now()));
      };
      await restoreScheduled().catch(unavailable);
    }
    // Shutdown cleared the in-memory entries, not the durable ledger.
    // A restore that was awaiting a native read must not flush that empty map.
    if (!this.stopped) this.persist();
  }

  private persist(): void { this.deps.persist?.(this.snapshot()); }

  state(threadId: string): GoalAutoResumeState | null {
    const entry = this.threads.get(threadId);
    if (!entry || entry.settledCas) return null;
    // No native Goal ID was observed. Leave ordinary turn-error notice
    // handling in place; do not call it a terminal notice for an unverified
    // Goal or leave its assigner waiting for an identity we cannot obtain.
    if (entry.preflight) return null;
    if (entry.dispatchObservation?.phase === 'in_flight') return { state: 'in_flight',
      attempt: entry.attempts, expected: entry.dispatchObservation.expected, settled: entry.dispatchObservation.settled };
    if (entry.exhaustedReason) return { state: 'exhausted', reason: entry.exhaustedReason,
      ...(entry.uncertain && { outcome: entry.dispatchObservation?.phase === 'not_submitted'
        ? 'not_submitted' as const : 'unconfirmed' as const }), expected: entry.expected };
    if (entry.timer !== undefined && entry.retryAt !== undefined) {
      return { state: 'scheduled', attempt: entry.attempts + 1, retryAt: entry.retryAt };
    }
    return entry.episodeStartedAt === null ? null : { state: 'waiting', attempt: entry.attempts };
  }

  /** Rebind a terminal notice after a transient native read failure. This
   * never reserves a new intent or issues a Goal mutation. */
  async refreshExhaustedIdentity(threadId: string): Promise<void> {
    const entry = this.threads.get(threadId);
    if (this.stopped || !entry?.exhaustedReason || entry.uncertain || entry.preflight || entry.expected ||
        !entry.sourceTurnId || !entry.goalId || entry.missionRevision === undefined) return;
    const generation = entry.generation;
    const turnId = entry.sourceTurnId;
    try {
      const current = await this.deps.readRevision(threadId);
      const sameTurn = await this.deps.verifyFailedTurn?.(threadId, turnId);
      if (this.stopped || entry.generation !== generation || this.threads.get(threadId) !== entry ||
          current?.status !== 'blocked' || sameTurn !== true || current.goalId !== entry.goalId ||
          current.missionRevision !== entry.missionRevision) return;
      entry.expected = current;
      this.persist();
    } catch { this.deps.log(`[goal-auto-resume] terminal identity unavailable threadId=${threadId}`); }
  }

  /** Cancel every pending resume; later notifications are ignored. */
  stop(): void {
    this.stopped = true;
    for (const [threadId] of this.threads) this.cancel(threadId, 'shutdown');
    this.threads.clear();
  }

  handleNotification(notification: AppServerNotification): void {
    if (this.stopped) return;
    const method = notification.method as string;
    const params = notification.params as Record<string, unknown> | undefined;
    const threadId = typeof params?.threadId === 'string' ? params.threadId : null;
    if (!threadId) return;

    if (method === 'turn/started') {
      const turn = params?.turn as { id?: unknown } | undefined;
      // Any new turn (a message, a wake, or the runtime's own continuation)
      // supersedes a pending timer, but cannot settle a submitted CAS.
      this.cancel(threadId, 'turn started');
      const entry = this.threads.get(threadId);
      if (entry?.uncertain) {
        entry.failedTurn = undefined;
        entry.blockedTurnId = undefined;
        entry.observedGoalId = undefined;
      }
      if (typeof turn?.id === 'string') {
        this.entry(threadId).turnStartedAt = { turnId: turn.id, at: this.deps.now() };
      }
      return;
    }

    if (method === 'turn/completed') {
      const turn = params?.turn as { id?: unknown; status?: unknown; error?: unknown;
        durationMs?: unknown } | undefined;
      if (!turn || typeof turn.id !== 'string') return;
      this.turnCompleted(threadId, turn.id, turn.status, turn.error,
        typeof turn.durationMs === 'number' ? turn.durationMs : null);
      return;
    }

    if (method === 'thread/goal/cleared') {
      // The legacy event is thread-only (including resume snapshots). It
      // cannot tell us which Goal was cleared or settle a pending CAS.
      this.forget(threadId, 'goal cleared');
      return;
    }

    if (method === 'thread/goal/updated') {
      const goal = params?.goal as { status?: unknown; createdAt?: unknown } | undefined;
      const turnId = typeof params?.turnId === 'string' ? params.turnId : null;
      this.goalUpdated(threadId, goal?.status, turnId, goal?.createdAt, params?.goalId);
    }
  }

  private entry(threadId: string): ThreadEntry {
    let entry = this.threads.get(threadId);
    if (!entry) {
      entry = { attempts: 0, episodeStartedAt: null, generation: 0 };
      this.threads.set(threadId, entry);
    }
    return entry;
  }

  private turnCompleted(threadId: string, turnId: string, status: unknown, error: unknown,
    durationMs: number | null): void {
    const entry = this.entry(threadId);
    const startedAt = entry.turnStartedAt?.turnId === turnId ? entry.turnStartedAt.at : null;
    entry.turnStartedAt = undefined;
    const ranMs = durationMs ?? (startedAt === null ? null : this.deps.now() - startedAt);
    if (!entry.uncertain &&
        (status === 'completed' || (ranMs !== null && ranMs >= GOAL_PROGRESS_TURN_MS))) {
      // A turn that made progress ends the episode: a later capacity block
      // starts again from the shortest delay with a fresh time window.
      entry.attempts = 0;
      entry.episodeStartedAt = null;
      entry.exhaustedReason = undefined;
      entry.goalId = undefined;
      entry.missionRevision = undefined;
    }
    if (status !== 'failed') {
      entry.failedTurn = undefined;
      if (!entry.uncertain && entry.episodeStartedAt === null && !entry.exhaustedReason && entry.timer === undefined) {
        this.threads.delete(threadId);
      }
      return;
    }
    entry.failedTurn = { turnId, transient: isTransientCapacityError(error), durationMs: ranMs };
    this.maybeSchedule(threadId);
  }

  private goalUpdated(threadId: string, status: unknown, turnId: string | null,
    createdAt?: unknown, nativeGoalId?: unknown): void {
    if (status === 'blocked' && turnId) {
      // The runtime attributes its own turn-error block to the failed turn.
      const entry = this.entry(threadId);
      const nextGoalId = typeof nativeGoalId === 'string' &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(nativeGoalId)
        ? nativeGoalId : undefined;
      const priorGoalId = entry.goalId ?? entry.observedGoalId;
      this.cancel(threadId, 'goal blocked again');
      // A different immutable native Goal is a different retry episode, even
      // if A exhausted its budget. Never infer replacement from a missing ID.
      if (!entry.uncertain && nextGoalId && priorGoalId && nextGoalId !== priorGoalId) {
        entry.attempts = 0;
        entry.episodeStartedAt = null;
        entry.goalId = undefined;
        entry.missionRevision = undefined;
        entry.exhaustedReason = undefined;
      }
      entry.blockedTurnId = turnId;
      if (!entry.uncertain) {
        entry.goalCreatedAt = typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : undefined;
      }
      entry.observedGoalId = nextGoalId;
      this.maybeSchedule(threadId);
      return;
    }
    if (status === 'active') {
      // Resumed, by this module or anyone else. Keep the episode so an
      // immediate repeat failure continues the backoff instead of restarting.
      this.cancel(threadId, 'goal resumed');
      const entry = this.threads.get(threadId);
      if (entry) {
        entry.blockedTurnId = undefined;
        if (!entry.uncertain) entry.exhaustedReason = undefined;
      }
      return;
    }
    // Paused, completed, limited, or blocked by a person or tool rather than a turn.
    this.forget(threadId, `goal ${typeof status === 'string' ? status : 'changed'}`);
  }

  private maybeSchedule(threadId: string): void {
    const entry = this.threads.get(threadId);
    const failed = entry?.failedTurn;
    if (!entry || !failed || entry.blockedTurnId !== failed.turnId) return;
    entry.failedTurn = undefined;
    entry.blockedTurnId = undefined;
    if (!failed.transient) return;
    if (entry.uncertain) {
      if (entry.observedGoalId && entry.expected && entry.sourceTurnId !== failed.turnId) {
        void this.reconcileFreshCapacity(threadId, entry, failed.turnId, entry.observedGoalId);
      }
      return;
    }

    const now = this.deps.now();
    entry.episodeStartedAt ??= now;
    entry.exhaustedReason = undefined;
    const delayMs = goalAutoResumeDelayMs(entry.attempts);
    const retryAt = now + delayMs;
    // An exhausted ledger row must have a mission pair. Otherwise leave
    // the episode in preflight, which also enforces the window before GET.
    if (retryAt - entry.episodeStartedAt > GOAL_AUTO_RESUME_WINDOW_MS && hasPriorMission(entry)) {
      this.exhaust(threadId, entry, failed.turnId);
      return;
    }

    const generation = ++entry.generation;
    // Persist the event's immutable Goal ID and turn BEFORE the native read.
    // Without that ID, seconds-resolution createdAt cannot identify a Goal.
    entry.sourceTurnId = failed.turnId;
    entry.preflight = true;
    entry.retryAt = retryAt;
    try { this.persist(); } catch {
      entry.exhaustedReason = 'model capacity preflight custody unavailable';
      this.deps.log(`[goal-auto-resume] not scheduled threadId=${threadId} reason=custody-unavailable`);
      return;
    }
    if (!entry.observedGoalId) {
      entry.exhaustedReason = 'model capacity native Goal identity absent from block notification';
      this.persist();
      this.deps.log(`[goal-auto-resume] not scheduled threadId=${threadId} turnId=${failed.turnId} reason=native-goal-id-absent`);
      return;
    }
    void this.resolvePreflight(threadId, entry, generation);
  }

  private async reconcileFreshCapacity(
    threadId: string, entry: ThreadEntry, turnId: string, observedGoalId: string,
  ): Promise<void> {
    const expected = entry.expected;
    const generation = ++entry.generation;
    try {
      const current = await this.deps.readRevision(threadId);
      if (!expected || current?.status !== 'blocked' || current.goalId !== observedGoalId ||
          (current.goalId === expected.goalId && (current.missionRevision !== expected.missionRevision ||
            current.lifecycleRevision <= expected.lifecycleRevision)) ||
          await this.deps.verifyFailedTurn?.(threadId, turnId) !== true ||
          this.stopped || this.threads.get(threadId) !== entry || entry.generation !== generation) return;

      // The newer native tuple prevents the old CAS from applying. This
      // proves supersession, not whether the earlier submission succeeded.
      const replacement = current.goalId !== expected.goalId;
      const now = this.deps.now();
      const episodeStartedAt = replacement ? now : entry.episodeStartedAt ?? now;
      const attempts = replacement ? 0 : entry.attempts;
      const retryAt = now + goalAutoResumeDelayMs(attempts);
      if (retryAt - episodeStartedAt > GOAL_AUTO_RESUME_WINDOW_MS) return;
      const next: ThreadEntry = { attempts, episodeStartedAt, retryAt, generation: 0, expected: current,
        sourceTurnId: turnId, goalId: current.goalId, missionRevision: current.missionRevision };
      this.threads.set(threadId, next);
      try { this.persist(); } catch (error) {
        this.threads.set(threadId, entry);
        throw error;
      }
      next.timer = this.deps.setTimer(() => { void this.fire(threadId, next, 0); }, retryAt - now);
    } catch {
      this.deps.log(`[goal-auto-resume] fresh capacity reconciliation unavailable threadId=${threadId}`);
    }
  }

  private async resolvePreflight(threadId: string, entry: ThreadEntry, generation: number): Promise<void> {
    const turnId = entry.sourceTurnId;
    if (this.stopped || !turnId || !entry.observedGoalId || !entry.preflight ||
        entry.generation !== generation || this.threads.get(threadId) !== entry) return;
    // A later GET cannot prove which mission the previous attempt targeted.
    // The preflight is already durable; do not arm a timer or infer a fence.
    if (entry.attempts > 0 && !hasPriorMission(entry)) {
      entry.exhaustedReason = 'model capacity prior mission identity absent';
      return;
    }
    if (entry.episodeStartedAt === null ||
        Math.max(this.deps.now(), entry.retryAt ?? 0) - entry.episodeStartedAt > GOAL_AUTO_RESUME_WINDOW_MS) {
      entry.exhaustedReason = 'model capacity preflight window exhausted';
      this.persist();
      return;
    }
    try {
      const revision = await this.deps.readRevision(threadId);
      if (this.stopped || entry.generation !== generation || this.threads.get(threadId) !== entry) return;
      if (!revision || revision.status !== 'blocked' || revision.goalId !== entry.observedGoalId) {
        entry.exhaustedReason = 'model capacity original Goal no longer blocked';
        this.persist();
        this.deps.log(`[goal-auto-resume] not scheduled threadId=${threadId} turnId=${turnId} reason=goal-not-blocked`);
        return;
      }
      if (entry.goalId && (revision.goalId !== entry.goalId ||
          revision.missionRevision !== entry.missionRevision)) {
        entry.exhaustedReason = 'model capacity Goal identity changed';
        this.persist();
        this.deps.log(`[goal-auto-resume] not scheduled threadId=${threadId} reason=goal-identity-changed`);
        return;
      }
      try {
        if (this.deps.verifyFailedTurn && !await this.deps.verifyFailedTurn(threadId, turnId)) {
          entry.exhaustedReason = 'model capacity failed turn changed';
          this.persist();
          this.deps.log(`[goal-auto-resume] not scheduled threadId=${threadId} reason=failed-turn-changed`);
          return;
        }
      } catch {
        this.retryPreflight(threadId, entry, generation);
        return;
      }
      if (this.stopped || entry.generation !== generation || this.threads.get(threadId) !== entry) return;
      if (entry.episodeStartedAt === null ||
          Math.max(this.deps.now(), entry.retryAt ?? 0) - entry.episodeStartedAt > GOAL_AUTO_RESUME_WINDOW_MS) {
        entry.exhaustedReason = 'model capacity preflight window exhausted';
        this.persist();
        return;
      }
      entry.expected = revision;
      entry.goalId = revision.goalId;
      entry.missionRevision = revision.missionRevision;
      entry.preflight = false;
      entry.preflightChecks = undefined;
      entry.observedGoalId = undefined;
      try { this.persist(); } catch {
        entry.exhaustedReason = 'model capacity retry custody unavailable';
        this.deps.log(`[goal-auto-resume] not scheduled threadId=${threadId} reason=custody-unavailable`);
        return;
      }
      const remainingMs = Math.max(0, (entry.retryAt ?? this.deps.now()) - this.deps.now());
      entry.timer = this.deps.setTimer(() => { void this.fire(threadId, entry, generation); }, remainingMs);
      this.deps.log(`[goal-auto-resume] scheduled threadId=${threadId} turnId=${turnId} attempt=${entry.attempts + 1} retryAt=${new Date(entry.retryAt ?? 0).toISOString()} reason=model-at-capacity`);
    } catch (error) {
      if (entry.generation === generation) this.retryPreflight(threadId, entry, generation,
        error instanceof GoalRevisionDeferredError);
    }
  }

  private retryPreflight(threadId: string, entry: ThreadEntry, generation: number, deferred = false): void {
    if (this.stopped || entry.exhaustedReason || entry.generation !== generation ||
        this.threads.get(threadId) !== entry) return;
    const checks = (entry.preflightChecks ?? 0) + (deferred ? 0 : 1);
    const next = this.deps.now() + (deferred ? 30_000 : Math.min(30_000 * 2 ** Math.min(checks - 1, 5), 15 * MINUTE));
    if (entry.episodeStartedAt === null || next - entry.episodeStartedAt > GOAL_AUTO_RESUME_WINDOW_MS) {
      entry.exhaustedReason = 'model capacity Goal identity unavailable before CAS';
      try { this.persist(); } catch {
        this.deps.log(`[goal-auto-resume] preflight custody unavailable threadId=${threadId}`);
      }
      this.deps.log(`[goal-auto-resume] not scheduled threadId=${threadId} reason=preflight-window-exhausted`);
      return;
    }
    entry.preflightChecks = checks;
    // The probe can run sooner than the mission's next CAS. Keep the
    // not-before time durable even if we restart between those two timers.
    entry.retryAt = Math.max(entry.retryAt ?? 0, next);
    try { this.persist(); } catch {
      entry.exhaustedReason = 'model capacity preflight custody unavailable';
      this.deps.log(`[goal-auto-resume] preflight custody unavailable threadId=${threadId}`);
      return;
    }
    entry.timer = this.deps.setTimer(() => {
      entry.timer = undefined;
      void this.resolvePreflight(threadId, entry, generation);
    }, Math.max(0, next - this.deps.now()));
    if (!deferred) this.deps.log(`[goal-auto-resume] preflight retry threadId=${threadId} attempt=${checks} reason=goal-revision-unavailable`);
  }

  private async fire(threadId: string, entry: ThreadEntry, generation: number): Promise<void> {
    const expected = entry.expected;
    if (this.stopped || this.threads.get(threadId) !== entry || entry.generation !== generation || !expected) return;
    entry.timer = undefined;
    const remaining = (entry.retryAt ?? 0) - this.deps.now();
    if (remaining > 0) {
      entry.timer = this.deps.setTimer(() => { void this.fire(threadId, entry, generation); }, remaining);
      return;
    }
    entry.attempts += 1;
    const attempt = entry.attempts;
    entry.uncertain = true;
    entry.exhaustedReason = 'model capacity resume outcome unconfirmed';
    let settled!: () => void;
    const completion = new Promise<void>(resolve => { settled = resolve; });
    entry.dispatchObservation = { phase: 'in_flight', expected, settled: completion };
    try {
      await this.dispatchResume(threadId, entry, attempt, expected);
    } finally {
      settled();
    }
  }

  private async dispatchResume(threadId: string, entry: ThreadEntry, attempt: number,
    expected: ThreadGoalRevision): Promise<void> {
    try { this.persist(); } catch {
      entry.dispatchObservation = { phase: 'not_submitted' };
      entry.exhaustedReason = 'model capacity resume custody unavailable';
      this.deps.log(`[goal-auto-resume] not submitted threadId=${threadId} reason=custody-unavailable`);
      return;
    }
    try {
      await this.deps.resume(threadId, expected);
    } catch (error) {
      // A native update may replace this episode while the CAS is in flight.
      // Its late outcome belongs to A and must not exhaust or remove B.
      if (this.stopped || this.threads.get(threadId) !== entry || entry.expected !== expected) {
        this.deps.log(`[goal-auto-resume] ignored stale outcome threadId=${threadId} attempt=${attempt}`);
        return;
      }
      entry.dispatchObservation = undefined;
      if (error instanceof GoalRevisionConflictError) {
        // The Goal changed after the block (a person resumed, paused, edited
        // or replaced it). Never override that decision.
        this.deps.log(`[goal-auto-resume] skipped threadId=${threadId} attempt=${attempt} reason=goal-changed`);
        if (this.commitAttemptCleanup(threadId, entry, attempt, 'goal-changed')) this.threads.delete(threadId);
        return;
      }
      // The outcome is unknown. Do not resubmit; a later native Goal
      // notification shows whether the Goal resumed.
      this.deps.log(`[goal-auto-resume] unconfirmed threadId=${threadId} attempt=${attempt}`);
      // The pre-dispatch uncertain row is already durable. Rewriting it
      // adds no evidence and could reject the detached timer on a write fault.
      return;
    }
    if (this.stopped || this.threads.get(threadId) !== entry || entry.expected !== expected) return;
    entry.dispatchObservation = undefined;
    this.deps.log(`[goal-auto-resume] resume CAS confirmed threadId=${threadId} attempt=${attempt}`);
    if (!this.commitAttemptCleanup(threadId, entry, attempt, 'resume-confirmed')) return;
    entry.uncertain = undefined;
    entry.exhaustedReason = undefined;
    this.cancel(threadId, 'exact resume confirmed', false);
  }

  private commitAttemptCleanup(threadId: string, entry: ThreadEntry, attempt: number,
    outcome: NonNullable<ThreadEntry['settledCas']>): boolean {
    try {
      this.deps.persist?.(this.snapshot().filter(item => item.threadId !== threadId));
      return true;
    } catch {
      // Suppress the unconfirmed notice while this resolved attempt is fenced.
      entry.settledCas = outcome;
      // Keep the in-memory no-retry fence. The last acknowledged ledger is
      // unchanged; a failed replacement write is not proof of non-admission.
      this.deps.log(`[goal-auto-resume] cleanup custody unavailable threadId=${threadId} attempt=${attempt} outcome=${outcome}`);
      return false;
    }
  }

  private exhaust(threadId: string, entry: ThreadEntry, turnId: string): void {
    const startedAt = new Date(entry.episodeStartedAt ?? this.deps.now()).toISOString();
    const reason = `model at capacity since ${startedAt}; stopped retrying automatically after ${entry.attempts} attempts`;
    this.cancel(threadId, 'exhausted', false);
    entry.sourceTurnId = turnId;
    entry.exhaustedReason = reason;
    this.persist();
    void this.refreshExhaustedIdentity(threadId);
    this.deps.log(`[goal-auto-resume] gave up threadId=${threadId} turnId=${turnId} reason="${reason}"`);
  }

  private cancel(threadId: string, why: string, persist = true): void {
    const entry = this.threads.get(threadId);
    if (!entry) return;
    entry.generation += 1;
    if (entry.timer !== undefined) {
      this.deps.clearTimer(entry.timer);
      this.deps.log(`[goal-auto-resume] cancelled threadId=${threadId} reason="${why}"`);
    }
    entry.timer = undefined;
    if (entry.uncertain) {
      if (!this.stopped && persist) this.persist();
      return;
    }
    entry.retryAt = undefined;
    entry.expected = undefined;
    entry.sourceTurnId = undefined;
    entry.uncertain = undefined;
    entry.preflight = undefined;
    entry.preflightChecks = undefined;
    entry.observedGoalId = undefined;
    if (!this.stopped && persist) this.persist();
  }

  private forget(threadId: string, why: string): void {
    this.cancel(threadId, why);
    const entry = this.threads.get(threadId);
    if (entry?.uncertain) {
      entry.failedTurn = undefined;
      entry.blockedTurnId = undefined;
      entry.observedGoalId = undefined;
      return;
    }
    this.threads.delete(threadId);
  }
}
