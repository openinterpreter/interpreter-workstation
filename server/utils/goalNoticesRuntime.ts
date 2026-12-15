import { getCodexClient, getCodexService, subscribeCodexNotifications } from '../../src/lib/codex/service';
import { goalAutoResumeState, goalAutoResumeThreadIds,
  refreshGoalAutoResumeTerminalIdentity } from './goalAutoResumeRuntime';
import { GoalNotices, readStartupGoalObservation } from './goalNotices';
import { outcomeReturns, readyOutcomeReturns } from './outcomeReturnsRuntime';

const RECONCILE_START_DELAY_MS = 3 * 60_000;

let notices: GoalNotices | undefined;
let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
let unsubscribe: (() => void) | undefined;

/** Tell the agent that assigned a thread's Goal when it stops, completes or
 * resumes. Started after outcome returns and the automatic Goal resume. */
export function startGoalNotices(): void {
  if (notices) return;
  const instance = new GoalNotices({
    now: () => Date.now(),
    setTimer: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return timer;
    },
    clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    bindAssigner: async (threadId, goalCreatedAt, turnId, goalId) => {
      await readyOutcomeReturns();
      return outcomeReturns.bindGoalAssigner(threadId, goalCreatedAt, turnId, goalId);
    },
    existingAssigner: (threadId, createdAt, goalId) => outcomeReturns.existingGoalAssigner(threadId, createdAt, goalId),
    recovery: {
      onGoalRoom: listener => outcomeReturns.onGoalRoom(listener),
      refusedGoals: async () => { await readyOutcomeReturns(); return outcomeReturns.refusedGoals(); },
      forgetRefusal: token => outcomeReturns.forgetRefusal(token),
      supersedeRefusal: async (threadId, goal) => {
        await readyOutcomeReturns();
        return outcomeReturns.supersedeRefusal(threadId, goal);
      },
    },
    lastNotice: async threadId => {
      await readyOutcomeReturns();
      const last = outcomeReturns.lastGoalNotice(threadId);
      return last && (outcomeReturns.lastGoalNoticeUnrouted(threadId) ? { ...last, unrouted: true } : last);
    },
    record: async (threadId, route, notice, options) => {
      await readyOutcomeReturns();
      return outcomeReturns.noticeGoal(threadId, route, notice, options);
    },
    // Bounded, and never reconnects the runtime; an old runtime has no revision.
    readRevision: async threadId => {
      const { goal, revision } = await getCodexService().getThreadGoalWithRevision(threadId);
      if (goal === null && revision === null) return null;
      if (!goal || !revision) throw new Error('Incomplete Goal revision');
      return { createdAt: goal.createdAt, updatedAt: goal.updatedAt, revision };
    },
    autoResumeState: goalAutoResumeState,
    refreshAutoResumeIdentity: refreshGoalAutoResumeTerminalIdentity,
    capacityThreads: goalAutoResumeThreadIds,
    recentSenderThreads: async limit => { await readyOutcomeReturns(); return outcomeReturns.recentSenderThreads(limit); },
    // Both startup attempts use only the no-reconnect native read.
    readGoal: threadId => readStartupGoalObservation(getCodexClient(), threadId),
    log: line => console.info(line),
  });
  notices = instance;
  unsubscribe = subscribeCodexNotifications(notification => instance.handleNotification(notification));
  // The startup pass waits until the server has finished starting, so its
  // Goal reads never compete with the first requests after a restart.
  reconcileTimer = setTimeout(() => {
    reconcileTimer = undefined;
    void instance.reconcile().catch(error => {
      console.error('[goal-notices] Startup reconciliation failed; live changes are still reported.', error);
    });
  }, RECONCILE_START_DELAY_MS);
  reconcileTimer.unref?.();
}

export function stopGoalNotices(): void {
  if (reconcileTimer) clearTimeout(reconcileTimer);
  reconcileTimer = undefined;
  unsubscribe?.();
  unsubscribe = undefined;
  notices?.stop();
  notices = undefined;
}
