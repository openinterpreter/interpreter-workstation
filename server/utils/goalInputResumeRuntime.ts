import { createHash } from 'node:crypto';
import { isProjectReport } from './wakeSources';
import { getCodexService } from '../../src/lib/codex/service';
import { GoalRevisionConflictError, GoalRevisionDeferredError, type ThreadGoalRevision } from '../../src/lib/codex/goal-revision';
import { outcomeReturns, readyOutcomeReturns } from './outcomeReturnsRuntime';
import type { GoalInputAdmission, GoalInputCustodyFailure, GoalInputCustodyRetry, GoalInputIntent,
  GoalInputLedger } from './wakeSources';
import { isOutcomeDelivery, type GoalNotice, type GoalNoticeReason } from './outcomeReturns';

type Read = Awaited<ReturnType<ReturnType<typeof getCodexService>['getThreadGoalWithRevision']>>;
type Resume = Awaited<ReturnType<ReturnType<typeof getCodexService>['resumeThreadGoalWithRevision']>>;
type Custody = Awaited<ReturnType<ReturnType<typeof getCodexService>['readNativeCustody']>>;

export type GoalInputResumeDeps = {
  revisions?: GoalInputRevisionGate;
  custody(threadId: string): Promise<Custody>;
  read(threadId: string): Promise<Read>;
  resume(threadId: string, expected: ThreadGoalRevision): Promise<Resume>;
  notice(admission: GoalInputAdmission, goal: NonNullable<Read['goal']>,
    revision: ThreadGoalRevision, reason: GoalNoticeReason, updatedAt?: number,
    stoppedStatus?: StoppedStatus, custody?: CustodyNotice): Promise<void>;
};

const MAX_REVISION_BACKOFF_MS = 15 * 60_000;

/** WakeSources owns durable pending flags and the retry clock. Serialize only
 * the revision probes for one thread: coalesce failures, never share a Goal,
 * CAS token or completion across admissions. No private timers or replay. */
export class GoalInputRevisionGate {
  // An unsent admission defers only the current queue. A new sweep after
  // it drains gets a fresh chance without paying a native failure cooldown.
  private readonly tails = new Map<string, Promise<boolean>>();
  private readonly failures = new Map<string, { delay: number; until: number }>();
  private pruneAt = 0;
  constructor(private readonly now = () => performance.now()) {}

  async read(id: string, deps: GoalInputResumeDeps,
    canProbeAfterWait = async () => true, failed: () => Promise<void> = async () => {}): Promise<Read | undefined> {
    const queued = this.now();
    // Retired threads may never probe again. Keep a grace period for a
    // late retry tick, but do not retain old thread IDs for process life.
    if (queued >= this.pruneAt) {
      this.pruneAt = queued + MAX_REVISION_BACKOFF_MS;
      for (const [key, failure] of this.failures) {
        if (queued - failure.until >= MAX_REVISION_BACKOFF_MS) this.failures.delete(key);
      }
    }
    if (queued < (this.failures.get(id)?.until ?? 0)) return;
    const previous = this.tails.get(id);
    let deferred = false;
    let release!: (deferred: boolean) => void;
    const tail = new Promise<boolean>(resolve => { release = resolve; });
    this.tails.set(id, tail);
    try {
      if (previous) deferred = await previous;
      if (!await canProbeAfterWait() || deferred) return;
      const prior = this.failures.get(id);
      const now = this.now();
      // Don't let a backlog chain slow reads indefinitely during stop().
      if (now < (prior?.until ?? 0) || now - queued >= 3_000) return;
      try {
        const result = await deps.read(id);
        this.failures.delete(id);
        return result;
      } catch (error) {
        if (error instanceof GoalRevisionDeferredError) {
          deferred = true;
          return;
        }
        // Only an actual pre-custody read failure spends retry budget.
        const delay = Math.min(MAX_REVISION_BACKOFF_MS, prior ? prior.delay * 2 : 60_000);
        this.failures.set(id, { delay, until: this.now() + delay });
        await failed();
        return;
      }
    } finally {
      if (this.tails.get(id) === tail) this.tails.delete(id);
      release(deferred);
    }
  }
}

const nativeRevisions = new GoalInputRevisionGate();

type CustodyNotice = { failure: GoalInputCustodyFailure; attempts: number };
type StoppedStatus = NonNullable<GoalInputIntent['goalStatus']>;

function observedGoal(admission: GoalInputAdmission,
  intent: Pick<GoalInputIntent, 'goalCreatedAt' | 'goalUpdatedAt'>) {
  return { threadId: admission.threadId, createdAt: intent.goalCreatedAt,
    updatedAt: intent.goalUpdatedAt } as NonNullable<Read['goal']>;
}

async function noticeIntent(admission: GoalInputAdmission, intent: GoalInputIntent,
  deps: GoalInputResumeDeps): Promise<void> {
  const reason: GoalNoticeReason = intent.phase === 'confirmed' ? 'resumed_on_input' :
    intent.phase === 'bounded' ? 'resume_bound_reached' : 'resume_result_unconfirmed';
  await deps.notice(admission, observedGoal(admission, intent), {
    goalId: intent.goalId, status: intent.phase === 'confirmed' ? 'active' : intent.goalStatus ?? 'blocked',
    missionRevision: intent.missionRevision, lifecycleRevision: intent.lifecycleRevision +
      (intent.phase === 'confirmed' ? 1 : 0),
  }, reason, intent.resultUpdatedAt ?? intent.goalUpdatedAt, intent.goalStatus ?? 'blocked');
}

/** The one terminal notice of an exhausted custody retry, from its frozen
 * record: the Goal was not resumed, and no further custody read is made. */
async function noticeCustodyUnknown(admission: GoalInputAdmission, retry: GoalInputCustodyRetry,
  ledger: GoalInputLedger, deps: GoalInputResumeDeps): Promise<void> {
  const goal = retry.goal;
  const status = goal.goalStatus ?? 'blocked';
  await deps.notice(admission, observedGoal(admission, goal), {
    goalId: goal.goalId, status, missionRevision: goal.missionRevision,
    lifecycleRevision: goal.lifecycleRevision,
  }, 'resume_custody_unknown', goal.goalUpdatedAt, status,
  { failure: retry.failure, attempts: retry.attemptCount });
  await ledger.custodyNoticed();
}

const THREAD_STATUSES: ReadonlySet<unknown> = new Set(['notLoaded', 'idle', 'systemError', 'active']);
const TURN_STATUSES: ReadonlySet<unknown> = new Set(['inProgress', 'completed', 'interrupted', 'failed']);
/** A custody result says whether the admitting turn is live only with a
 * known thread status and a saved latest turn with a known status. The
 * admission itself names a turn, so a result without one is not evidence. */
function custodyKnown(custody: Custody | null | undefined): custody is Custody {
  return !!custody && typeof custody === 'object' && THREAD_STATUSES.has(custody.status) &&
    typeof custody.lastTurnId === 'string' && custody.lastTurnId.length > 0 &&
    TURN_STATUSES.has(custody.lastTurnStatus);
}

/** Goal statuses an admitted input may resume. A usage-limited Goal never
 * resumes by itself; a turn that is running the admitted input shows that
 * the account can run the model again. */
const RESUMABLE_ON_INPUT: ReadonlySet<string> = new Set(['blocked', 'usageLimited']);

/** Native admission is already saved by the caller. A failed Goal read, CAS,
 * notice, or bounded reservation must never revoke or resubmit that input. */
export async function resumeBlockedGoalOnInput(admission: GoalInputAdmission,
  ledger: GoalInputLedger,
  deps: GoalInputResumeDeps): Promise<boolean> {
  // A delivered outcome or Goal notice is a report, not work for the Goal. If
  // it resumed the Goal and told its assigner, that notice would be delivered
  // back and resume the other side's Goal in turn: two threads would answer
  // each other without end.
  if (isProjectReport(admission.eventId) || isOutcomeDelivery(admission.eventId)) return true;
  // A persisted pre-CAS intent is the recovery boundary. No retry may make a
  // second native mutation; an unconfirmed result is reported as such, never
  // inferred from a later Goal status that another actor could have changed.
  const existing = await ledger.lookup();
  if (existing) {
    if (existing.phase !== 'rejected') await noticeIntent(admission, existing, deps);
    return true;
  }
  // An exhausted custody retry (attempts used up or deadline passed, decided
  // by the ledger before any read) makes no native read: it only owes its
  // one notice, and stays pending (never resumed, never dropped) after it.
  const retry = await ledger.custodyRetry();
  if (retry?.noticedAt) return false;
  if (retry?.exhaustedAt) {
    await noticeCustodyUnknown(admission, retry, ledger, deps);
    return false;
  }
  // Only the ledger can expire a custody retry. Check again before a queued
  // probe and after the probe, without keeping the thread gate during notice I/O.
  const canProbeAfterWait = async () => {
    // Both paths must rejoin the same admission batch after the ledger read.
    if (!retry) return await ledger.revisionDue();
    const current = await ledger.custodyRetry();
    return !!current && !current.exhaustedAt && !current.noticedAt;
  };
  let observed: Read | undefined;
  if (!retry) ledger.waitingForRevision(true);
  try {
    observed = await (deps.revisions ?? nativeRevisions).read(admission.threadId, deps, canProbeAfterWait,
      async () => {
        await ledger.revisionFailed();
        if (retry) await ledger.custodyFailed('read_failed', retry.goal);
      });
  } finally {
    if (!retry) ledger.waitingForRevision(false);
  }
  if (retry) {
    const current = await ledger.custodyRetry();
    if (!current || current.noticedAt) return false;
    if (current.exhaustedAt) {
      await noticeCustodyUnknown(admission, current, ledger, deps);
      return false;
    }
  }
  if (!observed || (!retry && !await ledger.revisionDue())) return false;
  const { goal, revision } = observed;
  if (!goal || !revision || goal.threadId !== admission.threadId ||
      !RESUMABLE_ON_INPUT.has(goal.status) || revision.status !== goal.status) return true;
  const intent = { goalId: revision.goalId, goalCreatedAt: goal.createdAt,
    goalUpdatedAt: goal.updatedAt, missionRevision: revision.missionRevision,
    lifecycleRevision: revision.lifecycleRevision,
    ...(revision.status === 'usageLimited' && { goalStatus: 'usageLimited' as const }) };
  // Most inputs have no stopped Goal. Native custody can reject long turns;
  // it is only needed before mutating a blocked Goal, never for delivery.
  // The admission is durable, but a failed or unreadable custody read cannot
  // prove whether its turn is live: never CAS on it. Keep the hand-over
  // pending and retry on a bounded backoff; when that is used up, tell the
  // Goal's assigner once that the Goal was not resumed.
  let custody: Custody | undefined;
  let failure: GoalInputCustodyFailure | undefined;
  try { custody = await deps.custody(admission.threadId); }
  catch { failure = 'read_failed'; }
  if (!failure && !custodyKnown(custody)) failure = 'unreadable';
  if (failure || !custody) {
    const saved = await ledger.custodyFailed(failure ?? 'unreadable', intent);
    if (saved.exhaustedAt) await noticeCustodyUnknown(admission, saved, ledger, deps);
    return false;
  }
  if (retry) await ledger.custodyRead();
  if (custody.lastTurnId !== admission.turnId || custody.lastTurnStatus !== 'inProgress' ||
      custody.status !== 'active') return true;
  const decision = await ledger.reserve(intent);
  if (decision === 'duplicate') {
    const saved = await ledger.lookup();
    if (!saved) throw new Error('Goal input reservation unavailable');
    await noticeIntent(admission, saved, deps);
    return true;
  }
  if (decision === 'bounded') {
    await noticeIntent(admission, { ...intent, phase: 'bounded' }, deps);
    return true;
  }
  // The CAS verifies that this is still the observed blocked Goal. A conflict
  // or ambiguous transport outcome must not be retried from this admission.
  let resumed: Resume;
  try { resumed = await deps.resume(admission.threadId, revision); }
  catch (error) {
    if (error instanceof GoalRevisionConflictError) {
      await ledger.reject(revision.goalId);
      return true;
    }
    await noticeIntent(admission, { ...intent, phase: 'reserved' }, deps);
    return true;
  }
  await ledger.confirm(revision.goalId, resumed.goal.updatedAt);
  await noticeIntent(admission, { ...intent, phase: 'confirmed',
    resultUpdatedAt: resumed.goal.updatedAt }, deps);
  return true;
}

/** Record fixed, input-specific notices; never relay message text or logs. */
async function noticeGoalInput(admission: GoalInputAdmission, goal: NonNullable<Read['goal']>,
  revision: ThreadGoalRevision, reason: GoalNoticeReason, updatedAt = goal.updatedAt,
  stoppedStatus: StoppedStatus = 'blocked', custody?: CustodyNotice): Promise<void> {
  await readyOutcomeReturns();
  const assigner = outcomeReturns.existingGoalAssigner(admission.threadId, goal.createdAt,
    revision.goalId);
  const inputId = createHash('sha256').update(JSON.stringify([
    admission.threadId, admission.sourceId, admission.eventId,
  ])).digest('hex');
  const notice: GoalNotice = { status: reason === 'resumed_on_input' ? 'active' : stoppedStatus,
    previousStatus: reason === 'resumed_on_input' ? stoppedStatus : undefined,
    reason, createdAt: goal.createdAt, updatedAt, goalId: revision.goalId,
    missionRevision: revision.missionRevision, lifecycleRevision: revision.lifecycleRevision,
    inputId, ...(custody && { custodyFailure: custody.failure, custodyAttempts: custody.attempts }) };
  const stored = await outcomeReturns.noticeGoal(admission.threadId,
    assigner && 'sender' in assigner ? { sender: assigner.sender } :
      { unrouted: assigner && 'unrouted' in assigner ? assigner.unrouted : 'no_assigner' }, notice);
  if (!stored) throw new Error('Goal notice store full');
}

export async function resumeBlockedGoalOnNativeInput(admission: GoalInputAdmission,
  ledger: GoalInputLedger): Promise<boolean> {
  const service = getCodexService();
  return resumeBlockedGoalOnInput(admission, ledger, {
    custody: id => service.readNativeCustody(id),
    read: id => service.getThreadGoalWithRevision(id),
    resume: (id, expected) => service.resumeThreadGoalWithRevision(id, expected),
    notice: noticeGoalInput,
  });
}
