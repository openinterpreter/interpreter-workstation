import { createHash } from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import { readStableSupervisorGoal } from './supervisorGoalRead';

const threadId = '00000000-0000-4000-8000-000000000001';
const objective = 'managed-goals pointer';
const content = '# Complete mission\n' + 'Retained requirement.\n'.repeat(300);
const sha256 = createHash('sha256').update(content).digest('hex');
const goal = { threadId, status: 'blocked', objective, tokenBudget: 1000,
  tokensUsed: 17, timeUsedSeconds: 5, createdAt: 101, updatedAt: 107 };
const revision = { goalId: '00000000-0000-4000-8000-000000000002', status: 'blocked',
  missionRevision: 4, lifecycleRevision: 7 };
const managed = { path: `managed-goals/${threadId}/mission-4-${sha256}.md`, sha256,
  byteLength: Buffer.byteLength(content), missionRevision: 4 };
function reader(overrides: Record<string, unknown> = {}) {
  return {
    getThreadGoalWithRevision: async () => ({ goal, revision }),
    getThreadGoalDocument: async () => ({ goal, document: managed, content }),
    ...overrides,
  } as never;
}

describe('stable managed supervisor Goal read', () => {
  it('returns an entire >4000-character mission with its exact native revision', async () => {
    expect(content.length).toBeGreaterThan(4_000);
    const result = await readStableSupervisorGoal(reader(), threadId);
    expect(result).toEqual({ goal, revision, document: {
      content, sha256, byteLength: Buffer.byteLength(content), missionRevision: 4,
    } });
  });
  it('denies revision drift and mismatched document bytes without returning a partial mission', async () => {
    let reads = 0;
    const changed = reader({ getThreadGoalWithRevision: async () => ({ goal,
      revision: { ...revision, lifecycleRevision: ++reads === 1 ? 7 : 8 } }) });
    await expect(readStableSupervisorGoal(changed, threadId)).rejects.toThrow('unavailable');
    await expect(readStableSupervisorGoal(reader({ getThreadGoalDocument: async () => ({ goal,
      document: managed, content: content + 'late mutation' }) }), threadId)).rejects.toThrow();
  });
  it('accepts semantically identical native readbacks with reordered JSON fields', async () => {
    let reads = 0;
    const reorderedGoal = { updatedAt: goal.updatedAt, createdAt: goal.createdAt,
      timeUsedSeconds: goal.timeUsedSeconds, tokensUsed: goal.tokensUsed,
      tokenBudget: goal.tokenBudget, objective, status: goal.status, threadId };
    const reorderedRevision = { lifecycleRevision: revision.lifecycleRevision,
      missionRevision: revision.missionRevision, status: revision.status,
      goalId: revision.goalId };
    const stable = reader({
      getThreadGoalWithRevision: async () => ++reads === 1
        ? { goal, revision } : { revision: reorderedRevision, goal: reorderedGoal },
      getThreadGoalDocument: async () => ({ goal: reorderedGoal, document: managed, content }),
    });
    expect((await readStableSupervisorGoal(stable, threadId)).revision).toEqual(revision);
    expect(reads).toBe(2);
    await expect(readStableSupervisorGoal(reader({
      getThreadGoalDocument: async () => ({ goal: { ...goal, objective: 'different mission' },
        document: managed, content }),
    }), threadId)).rejects.toThrow('unavailable');
  });
  it('projects an exact field set and allows accounting to change between observations', async () => {
    let native = { ...goal, nativeOnly: 'not in receipt' };
    const service = reader({
      getThreadGoalWithRevision: async () => ({ goal: native, revision }),
      getThreadGoalDocument: async () => ({ goal: native, document: managed, content }),
    });
    expect((await readStableSupervisorGoal(service, threadId)).goal).toEqual(goal);
    native = { ...native, tokensUsed: 19, timeUsedSeconds: 6, updatedAt: 108 };
    expect((await readStableSupervisorGoal(service, threadId)).goal)
      .toEqual({ ...goal, tokensUsed: 19, timeUsedSeconds: 6, updatedAt: 108 });
    let reads = 0;
    const advancing = reader({
      getThreadGoalWithRevision: async () => ({ goal: ++reads === 1 ? goal : native, revision }),
      getThreadGoalDocument: async () => ({
        goal: { ...goal, tokensUsed: 18, updatedAt: 108 }, document: managed, content,
      }),
    });
    expect((await readStableSupervisorGoal(advancing, threadId)).goal)
      .toEqual({ ...goal, tokensUsed: 19, timeUsedSeconds: 6, updatedAt: 108 });
  });
  it('refuses malformed native fields even when all observations agree', async () => {
    const { tokenBudget: _budget, ...missingBudget } = goal;
    const { tokensUsed: _used, ...missingUsage } = goal;
    for (const native of [missingBudget, missingUsage, { ...goal, tokenBudget: 0 },
      { ...goal, tokenBudget: 1.5 }, { ...goal, tokensUsed: -1 },
      { ...goal, timeUsedSeconds: 1.5 }, { ...goal, createdAt: '101' },
      { ...goal, updatedAt: Number.MAX_SAFE_INTEGER + 1 }, { ...goal, objective: ' ' },
      { ...goal, threadId: '00000000-0000-4000-8000-000000000004' }]) {
      await expect(readStableSupervisorGoal(reader({
        getThreadGoalWithRevision: async () => ({ goal: native, revision }),
        getThreadGoalDocument: async () => ({ goal: native, document: managed, content }),
      }), threadId)).rejects.toThrow('unavailable');
    }
  });
  it('reads a Goal without a document, or with an older one, after an objective-only change', async () => {
    const initial = { ...revision, missionRevision: 0 };
    const unmanaged = (rev: typeof revision) => reader({
      getThreadGoalWithRevision: async () => ({ goal, revision: rev }),
      getThreadGoalDocument: async () => ({ goal, document: null, content: null }),
    });
    expect(await readStableSupervisorGoal(unmanaged(initial), threadId))
      .toEqual({ goal, revision: initial, document: null });
    // An objective change advances the mission revision without a document.
    expect(await readStableSupervisorGoal(unmanaged(revision), threadId))
      .toEqual({ goal, revision, document: null });
    const later = { ...revision, missionRevision: 5 };
    expect((await readStableSupervisorGoal(reader({
      getThreadGoalWithRevision: async () => ({ goal, revision: later }),
    }), threadId)).document?.missionRevision).toBe(4);
    // A document newer than its Goal is never returned.
    await expect(readStableSupervisorGoal(reader({
      getThreadGoalWithRevision: async () => ({ goal, revision: { ...revision, missionRevision: 3 } }),
    }), threadId)).rejects.toThrow('unavailable');
    // No Goal never has a document.
    await expect(readStableSupervisorGoal(reader({
      getThreadGoalWithRevision: async () => ({ goal: null, revision: null }),
      getThreadGoalDocument: async () => ({ goal: null, document: managed, content }),
    }), threadId)).rejects.toThrow();
  });
  it('times out without claiming an absent or cancelled native read; late result is not returned', async () => {
    let finish!: (value: unknown) => void;
    let reads = 0;
    const pending = reader({
      getThreadGoalWithRevision: async () => { reads++; return { goal, revision }; },
      getThreadGoalDocument: () => new Promise(resolve => { finish = resolve; }),
    });
    await expect(readStableSupervisorGoal(pending, threadId, 10)).rejects.toThrow('unavailable');
    finish({ goal, document: managed, content });
    await Promise.resolve();
    expect(reads).toBe(1);
  });
});
