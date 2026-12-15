import assert from "node:assert/strict";
import { test } from "bun:test";
import { GoalRevisionUnavailableError } from "../goal-revision";
import { checkGoalRevisionPause, type GoalSnapshot } from "./oix-goal-revision-contract";

const threadId = "00000000-0000-4000-8000-000000000077";
const goalId = "00000000-0000-4000-8000-000000000088";
const created = { goalId, status: "active" as const, missionRevision: 1, lifecycleRevision: 2 };
const edited = {
  goal: {
    threadId, objective: "Contract fixture", status: "active" as const, tokenBudget: null,
    tokensUsed: 4, timeUsedSeconds: 2, createdAt: 1, updatedAt: 2,
  },
  revision: { ...created, missionRevision: 2, lifecycleRevision: 3 },
};
const paused = {
  goal: { ...edited.goal, status: "paused" as const, updatedAt: 3 },
  revision: { ...edited.revision, status: "paused" as const, lifecycleRevision: 4 },
};
const refusal = (code: unknown) => Object.assign(new Error("revision conflict"), { code });

function fixture(options: {
  stale?: Error | GoalSnapshot;
  afterStale?: GoalSnapshot;
  receipt?: GoalSnapshot;
  final?: GoalSnapshot;
  disconnectAfterStale?: boolean;
} = {}) {
  const calls: unknown[] = [];
  const reads = [edited, options.afterStale ?? edited, options.final ?? paused];
  const writes = [options.stale ?? refusal(-32009), options.receipt ?? paused];
  let connected = true;
  const run = () => checkGoalRevisionPause({
    captureSupervisorObservation: () => () => connected,
    async threadGoalRevisionGet(params) {
      calls.push(["get", params]);
      const result = reads.shift();
      assert(result, "unexpected GET");
      return structuredClone(result);
    },
    async threadGoalRevisionSet(params) {
      calls.push(["set", params]);
      const result = writes.shift();
      assert(result, "unexpected SET");
      if (options.disconnectAfterStale) connected = false;
      if (result instanceof Error) throw result;
      return structuredClone(result);
    },
  }, threadId, created);
  return { run, calls };
}

const get = ["get", { threadId }];
const pause = (expectedMissionRevision: number, expectedLifecycleRevision: number) => ["set", {
  threadId, status: "paused", expectedGoalId: goalId, expectedStatus: "active",
  expectedMissionRevision, expectedLifecycleRevision,
}];

test("stale -32009 leaves GET unchanged; a separate current pause advances lifecycle and matches GET", async () => {
  const { run, calls } = fixture();
  assert.deepEqual(await run(), paused);
  assert.deepEqual(calls, [get, pause(1, 2), get, pause(2, 3), get]);
});

for (const code of [-32010, -32601, "-32009", undefined]) {
  test(`wrong error (${typeof code} ${code}) does not admit a current pause`, async () => {
    const { run, calls } = fixture({ stale: refusal(code) });
    await assert.rejects(run(), /expected stale Goal revision/);
    assert.deepEqual(calls, [get, pause(1, 2)]);
  });
}

test("a successful stale SET is not a conflict", async () => {
  const { run, calls } = fixture({ stale: paused });
  await assert.rejects(run(), /expected stale Goal revision/);
  assert.equal(calls.length, 2);
});

test("a disconnect during the refusal stops the sequence", async () => {
  const { run, calls } = fixture({ disconnectAfterStale: true });
  await assert.rejects(run(), /runtime disconnect/);
  assert.equal(calls.length, 2);
});

for (const afterStale of [
  { ...edited, goal: { ...edited.goal, objective: "unexpected edit" } },
  { ...edited, revision: { ...edited.revision, lifecycleRevision: 4 } },
]) {
  test(`-32009 with changed ${afterStale.goal === edited.goal ? "revision" : "Goal"} stops before current SET`, async () => {
    const { run, calls } = fixture({ afterStale });
    await assert.rejects(run(), /stale pause changed/);
    assert.deepEqual(calls, [get, pause(1, 2), get]);
  });
}

for (const change of [
  { lifecycleRevision: 3 }, { lifecycleRevision: 5 }, { missionRevision: 3 }, { goalId: threadId },
]) {
  test(`a matching GET cannot excuse an invalid pause revision: ${JSON.stringify(change)}`, async () => {
    const receipt = { ...paused, revision: { ...paused.revision, ...change } };
    const { run } = fixture({ receipt, final: receipt });
    await assert.rejects(run(), /advance only the lifecycle/);
  });
}

test("a missing SET revision cannot be supplied by a later GET", async () => {
  const { run } = fixture({ receipt: { goal: paused.goal } });
  await assert.rejects(run(), GoalRevisionUnavailableError);
});

test("a pause must preserve the objective even when GET matches the receipt", async () => {
  const receipt = { ...paused, goal: { ...paused.goal, objective: "unexpected edit" } };
  const { run } = fixture({ receipt, final: receipt });
  await assert.rejects(run(), /changed unrelated Goal fields/);
});

for (const final of [
  { ...paused, goal: { ...paused.goal, objective: "different" } },
  { ...paused, revision: { ...paused.revision, lifecycleRevision: 5 } },
]) {
  test(`current SET fails when GET disagrees on ${final.goal === paused.goal ? "revision" : "Goal"}`, async () => {
    const { run, calls } = fixture({ final });
    await assert.rejects(run(), /receipt does not match Goal GET/);
    assert.equal(calls.length, 5);
  });
}
