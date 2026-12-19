import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as service from '../../src/lib/codex/service';
import { GoalRevisionDeferredError } from '../../src/lib/codex/goal-revision';
import { goalAutoResumeState, goalAutoResumeThreadIds, startGoalAutoResume, stopGoalAutoResume } from './goalAutoResumeRuntime';

test('repeat capacity: runtime isolates an unfenced repeat without losing valid siblings', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'capacity-'));
  const file = path.join(dir, 'goal-capacity-episodes.json');
  const original = process.env.INTERPRETER_USER_DATA_DIR;
  const threadId = '00000000-0000-4000-8000-000000000001';
  const other = '00000000-0000-4000-8000-000000000002';
  const goalId = '00000000-0000-4000-8000-000000000003';
  const times = { attempts: 1, episodeStartedAt: Date.now() - 36_000, retryAt: Date.now() + 120_000 };
  const preflight = { ...times, threadId, turnId: 't2', goalId, missionRevision: 0,
    observedGoalId: goalId, preflightChecks: 0, phase: 'preflight' };
  const sibling = { ...times, threadId: other, turnId: 'previous', goalId: other, missionRevision: 1,
    phase: 'uncertain', expected: { goalId: other, missionRevision: 1, lifecycleRevision: 2, status: 'blocked' } };
  const unfenced = { ...times, threadId: '00000000-0000-4000-8000-000000000004', turnId: 'repeat',
    observedGoalId: goalId, preflightChecks: 0, phase: 'preflight' };
  const first = { ...unfenced, threadId: '00000000-0000-4000-8000-000000000005', turnId: 'first', attempts: 0 };
  const reads: string[] = [];
  const subscribe = spyOn(service, 'subscribeCodexNotifications').mockReturnValue(() => {});
  const get = spyOn(service, 'getCodexService').mockReturnValue({
    getThreadGoalWithRevision: async (id: string) => { reads.push(id); throw new GoalRevisionDeferredError(); },
  } as unknown as service.CodexService);
  try {
    process.env.INTERPRETER_USER_DATA_DIR = dir;
    for (const invalid of [{ goalId: undefined }, { missionRevision: undefined }, { missionRevision: -1 },
      { missionRevision: 0.5 }, { goalId: 'bad' }, { expected: sibling.expected }]) {
      writeFileSync(file, JSON.stringify({ version: 1, entries: [{ ...preflight, ...invalid }, sibling] }));
      startGoalAutoResume();
      expect(goalAutoResumeThreadIds()).toEqual([]);
    }
    expect(subscribe).not.toHaveBeenCalled();
    writeFileSync(file, JSON.stringify({ version: 1, entries: [unfenced, first, preflight, sibling] }));
    for (let restart = 1; restart <= 2; ++restart) {
      startGoalAutoResume();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(goalAutoResumeThreadIds().sort()).toEqual([threadId, other, unfenced.threadId, first.threadId]);
      expect(goalAutoResumeState(other)).toMatchObject({ state: 'exhausted', outcome: 'unconfirmed' });
      expect(reads).toEqual(Array(restart).fill([first.threadId, threadId]).flat());
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
        version: 1, entries: [sibling, unfenced, first, preflight],
      });
      stopGoalAutoResume();
    }
  } finally {
    stopGoalAutoResume();
    get.mockRestore();
    subscribe.mockRestore();
    if (original === undefined) delete process.env.INTERPRETER_USER_DATA_DIR;
    else process.env.INTERPRETER_USER_DATA_DIR = original;
    rmSync(dir, { recursive: true, force: true });
  }
});
