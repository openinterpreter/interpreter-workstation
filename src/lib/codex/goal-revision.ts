import type { v2 } from '../../../server/handlers/codex-generated-types/index';

/** Native-owned identity for an exact, content-free Goal read. Never infer this from timestamps. */
export type ThreadGoalRevision = {
  goalId: string;
  status: v2.ThreadGoalStatus;
  missionRevision: number;
  lifecycleRevision: number;
};

export type GoalCasExpectedParams = {
  expectedGoalId: string;
  expectedStatus: v2.ThreadGoalStatus;
  expectedMissionRevision: number;
  expectedLifecycleRevision: number;
};

const GOAL_STATUSES: readonly string[] = [
  'active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete',
];
const GOAL_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Content-free local failure boundary. Never derive a stage from a thrown value. */
export const goalReadStages = [
  'revision_rpc', 'revision_deadline', 'revision_missing', 'revision_invalid',
  'document_rpc', 'document_deadline', 'document_invalid', 'snapshot_check', 'projection',
] as const;
export type GoalReadStage = typeof goalReadStages[number];
export type ReportGoalRead = (stage: GoalReadStage) => void;

/** Omission on a complete, same-thread JSON Goal is distinct from an
 * absent Goal, explicit null, wrong owner, or malformed response. */
export function omittedGoalRevision(result: Partial<v2.ThreadGoalGetResponse>, threadId: string): boolean {
  if (!result || typeof result !== 'object' || Array.isArray(result) || 'revision' in result) return false;
  const goal = result.goal;
  return !!goal && typeof goal === 'object' && !Array.isArray(goal) &&
    goal.threadId === threadId && GOAL_STATUSES.includes(goal.status) &&
    typeof goal.objective === 'string' && !!goal.objective.trim() &&
    (goal.tokenBudget === null || (Number.isSafeInteger(goal.tokenBudget) && goal.tokenBudget > 0)) &&
    [goal.tokensUsed, goal.timeUsedSeconds, goal.createdAt, goal.updatedAt]
      .every(value => Number.isSafeInteger(value) && value >= 0);
}

function validRevision(value: Partial<ThreadGoalRevision>): value is ThreadGoalRevision {
  return typeof value.goalId === 'string' && GOAL_ID.test(value.goalId) &&
    typeof value.status === 'string' && GOAL_STATUSES.includes(value.status) &&
    // OIX backfills pre-existing Goals with revision zero. Zero is native CAS
    // identity, not an absent revision; only negative/non-integral values are invalid.
    Number.isSafeInteger(value.missionRevision) && (value.missionRevision ?? -1) >= 0 &&
    Number.isSafeInteger(value.lifecycleRevision) && (value.lifecycleRevision ?? -1) >= 0;
}

export class GoalRevisionUnavailableError extends Error {
  readonly category = 'read_unavailable';

  constructor() {
    super('Native Goal identity and revision are unavailable.');
    this.name = 'GoalRevisionUnavailableError';
  }
}

/** Internal scheduling outcome. On the wire this is still read_unavailable,
 * never evidence that the native runtime saw (or failed) a request. */
export class GoalRevisionDeferredError extends GoalRevisionUnavailableError {}

/** A failed CAS RPC may have reached native state; callers must reconcile, not retry. */
export class GoalMutationUnconfirmedError extends Error {
  readonly category = 'mutation_unconfirmed';

  /** Why the outcome is unknown: the runtime did not answer in time, it
   * answered with an error, or it answered with a result that did not verify.
   * `nativeCode` is the runtime's numeric error code when it gave one. */
  constructor(
    readonly cause: 'deadline' | 'native_error' | 'unverified_result' = 'native_error',
    readonly nativeCode?: number,
  ) {
    super('Native Goal mutation outcome is unconfirmed.');
    this.name = 'GoalMutationUnconfirmedError';
  }
}

/** Only native's fixed CAS-conflict code establishes that the old revision was
 * rejected. Transport failure or a late response never establishes this. */
export class GoalRevisionConflictError extends Error {
  readonly category = 'stale_revision';

  constructor() {
    super('Native Goal revision changed; obtain a fresh revision.');
    this.name = 'GoalRevisionConflictError';
  }
}

/** An old native runtime can return a Goal without the CAS identity: fail closed. */
export function verifyThreadGoalRevision(
  goal: v2.ThreadGoal | null,
  revision: unknown,
  threadId: string,
): ThreadGoalRevision | null {
  if (!GOAL_ID.test(threadId)) {
    throw new GoalRevisionUnavailableError();
  }
  if (goal === null && revision === null) return null;
  if (!goal || goal.threadId !== threadId || !revision || typeof revision !== 'object') {
    throw new GoalRevisionUnavailableError();
  }
  const value = revision as Partial<ThreadGoalRevision>;
  if (!validRevision(value) || value.status !== goal.status) {
    throw new GoalRevisionUnavailableError();
  }
  return value as ThreadGoalRevision;
}

/** A full native precondition, never a read-then-write approximation of CAS. */
export function goalCasExpectedParams(revision: ThreadGoalRevision): GoalCasExpectedParams {
  if (!revision || !validRevision(revision)) throw new GoalRevisionUnavailableError();
  return {
    expectedGoalId: revision.goalId,
    expectedStatus: revision.status,
    expectedMissionRevision: revision.missionRevision,
    expectedLifecycleRevision: revision.lifecycleRevision,
  };
}
