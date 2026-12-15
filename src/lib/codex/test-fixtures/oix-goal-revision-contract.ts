import assert from "node:assert/strict";
import type { v2 } from "../../../../server/handlers/codex-generated-types/index";
import {
  goalCasExpectedParams,
  verifyThreadGoalRevision,
  type GoalCasExpectedParams,
  type ThreadGoalRevision,
} from "../goal-revision";

export type GoalSnapshot = { goal: v2.ThreadGoal | null; revision?: unknown };
type FixtureClient = {
  captureSupervisorObservation(): () => boolean;
  threadGoalRevisionGet(params: { threadId: string }): Promise<GoalSnapshot>;
  threadGoalRevisionSet(params: GoalCasExpectedParams & { threadId: string; status: "paused" }): Promise<GoalSnapshot>;
};

/** Only for the disposable contract Goal, immediately after one managed document edit. */
export async function checkGoalRevisionPause(
  client: FixtureClient,
  threadId: string,
  created: ThreadGoalRevision,
) {
  const sameOwner = client.captureSupervisorObservation();
  const checkOwner = () => assert(sameOwner(), "Goal contract crossed a runtime disconnect");
  function snapshot({ goal, revision }: GoalSnapshot) {
    checkOwner();
    const verified = verifyThreadGoalRevision(goal, revision, threadId);
    assert(goal && verified, "expected a present Goal and revision");
    return { goal, revision: verified };
  }

  checkOwner();
  const before = snapshot(await client.threadGoalRevisionGet({ threadId }));
  assert.equal(created.status, "active");
  assert.deepEqual(before.revision, {
    ...created,
    missionRevision: created.missionRevision + 1,
    lifecycleRevision: created.lifecycleRevision + 1,
  }, "expected the edited Goal revision");

  await assert.rejects(
    client.threadGoalRevisionSet({ threadId, status: "paused", ...goalCasExpectedParams(created) }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === -32009 && /\S/.test(error.message),
    "expected stale Goal revision (-32009)",
  );
  checkOwner();
  const unchanged = snapshot(await client.threadGoalRevisionGet({ threadId }));
  assert.deepEqual(unchanged, before, "stale pause changed the Goal or revision");

  // A distinct positive control, never a retry after an ambiguous failure.
  const paused = snapshot(await client.threadGoalRevisionSet({
    threadId, status: "paused", ...goalCasExpectedParams(unchanged.revision),
  }));
  assert.deepEqual(paused.revision, {
    ...before.revision, status: "paused", lifecycleRevision: before.revision.lifecycleRevision + 1,
  }, "pause must advance only the lifecycle revision once");
  assert.deepEqual(paused.goal, {
    ...before.goal, status: "paused", updatedAt: paused.goal.updatedAt,
  }, "pause changed unrelated Goal fields");
  assert.deepEqual(snapshot(await client.threadGoalRevisionGet({ threadId })), paused,
    "pause receipt does not match Goal GET");
  return paused;
}
