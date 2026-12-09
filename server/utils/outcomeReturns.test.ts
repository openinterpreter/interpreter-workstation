import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  COALESCED_ACTIONABLE_LIMIT,
  CREATED_WATCH_MAX_AGE_MS,
  GOAL_ASSIGNER_BIND_WINDOW_S,
  GOAL_ASSIGNER_LIMIT,
  NO_SEPARATE_REPLY_SUMMARY,
  OUTCOME_MAX_ATTEMPTS,
  OUTCOME_RETURN_LIMIT,
  UNKNOWN_REPLY_SUMMARY,
  OUTCOME_SUMMARY_LIMIT,
  LEGACY_ASSIGNER_PROOF_BEFORE,
  OutcomeReturns,
  createdTurnReturnId,
  earlierOutcomeReturnId,
  goalNoticeId,
  goalNoticeSummary,
  outcomeReturnId,
  outcomeRetryDelayMs,
  parseOutcomeReturnCommand,
  unansweredNoticeId,
  unansweredNoticeSummary,
  type OutcomeReturnsOptions,
} from './outcomeReturns';
// Read through the namespace so that a missing export fails only its own test.
import * as returnsModule from './outcomeReturns';

/** The fixture clock's start, in seconds: Goals created then are seen in time to be bound. */
const T0 = Date.parse('2026-11-16T00:00:00.000Z') / 1000;
const thread = '00000000-0000-4000-8000-000000000001';
const sender = { computer: 'peer-host', thread: 'origin_thread' };
const secondSender = { computer: 'second-host', thread: 'second_thread' };
/** Native turn items, in order. */
const userItem = (clientId: string | null) => ({ type: 'userMessage', id: `user_${clientId}`, clientId,
  content: [{ type: 'text', text: 'input' }] });
const agentItem = (text: string) => ({ type: 'agentMessage', id: `agent_${text}`, text, phase: null });

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'outcome-returns-'));
  const output = path.join(root, 'received.jsonl');
  const script = path.join(root, 'receiver.js');
  // A tiny receiving command: append stdin as one line, exit with argv[3].
  await writeFile(script, `const fs = require('node:fs');
let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  fs.appendFileSync(process.argv[2], input + '\\n');
  process.exit(Number(process.argv[3] ?? 0));
});
`);
  let now = Date.parse('2026-11-16T00:00:00.000Z');
  const instances: OutcomeReturns[] = [];
  const make = async (exitCode: number | null, extra: Partial<OutcomeReturnsOptions> = {},
    setup?: (store: OutcomeReturns) => void) => {
    const store = new OutcomeReturns({ root, now: () => now,
      command: exitCode === null ? undefined : JSON.stringify([process.execPath, script, output, String(exitCode)]),
      ...extra });
    instances.push(store);
    setup?.(store);
    await store.initialize();
    return store;
  };
  const received = async (): Promise<unknown[]> => {
    try { return (await readFile(output, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  };
  return { root, make, received, advance: (ms: number) => { now += ms; }, now: () => now,
    cleanup: async () => { for (const store of instances) await store.stop(); await rm(root, { recursive: true, force: true }); } };
}

describe('outcome returns', () => {
  test('Goal notice and capacity eviction remain invisible while persistence is pending or refused before rename', async () => {
    const f = await fixture();
    try {
      const seed = await f.make(null);
      const goal = { status: 'blocked' as const, reason: 'resume_result_unconfirmed' as const,
        goalId: '11111111-2222-4333-8444-555555555555',
        missionRevision: 2, lifecycleRevision: 5, createdAt: T0, updatedAt: T0 + 1 };
      expect(await seed.noticeGoal(thread, { unrouted: 'no_assigner' }, { ...goal, lifecycleRevision: 4 })).toBe(true);
      const file = path.join(f.root, 'outcome-returns-2.json');
      const state = JSON.parse(await readFile(file, 'utf8'));
      const initial = Array.from({ length: OUTCOME_RETURN_LIMIT }, (_, i) => {
        const storedGoal = { ...goal, lifecycleRevision: 100 + i };
        return { ...state.entries[0], goal: storedGoal, id: goalNoticeId(thread, storedGoal) };
      });
      await writeFile(file, JSON.stringify({ ...state, entries: initial }));
      const store = await f.make(0);
      const internals = store as unknown as { save(...args: unknown[]): Promise<void> };
      const save = internals.save.bind(store);
      let entered!: () => void;
      let release!: () => void;
      const writing = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      let attempts = 0;
      internals.save = async () => { attempts++; entered(); await gate; throw new Error('before rename'); };
      const notice = store.noticeGoal(thread, { sender }, goal);
      const fault = notice.then(() => undefined, (error: Error) => error.message);
      await Promise.race([writing, fault]);
      try {
        expect(attempts).toBe(1);
        expect(store.list().map(row => row.id)).toEqual(initial.map(row => row.id));
        await store.deliverDue();
        expect(await f.received()).toEqual([]);
      } finally { release(); }
      expect(await fault).toBe('before rename');
      await expect(store.noticeGoal(thread, { sender }, { ...goal, updatedAt: T0 + 2 }))
        .rejects.toThrow('before rename');
      expect(attempts).toBe(2);
      const cold = await f.make(null);
      expect(cold.list().map(row => row.id)).toEqual(initial.map(row => row.id));
      internals.save = save;
      expect(await store.noticeGoal(thread, { sender }, goal)).toBe(true);
      expect(store.list()).toHaveLength(OUTCOME_RETURN_LIMIT);
      expect(store.list()[0]?.id).toBe(initial[1].id);
      await store.deliverDue();
      expect(await f.received()).toEqual([expect.objectContaining({ kind: 'goal', to: sender, goal })]);
    } finally { await f.cleanup(); }
  });

  test.each(['duplicate', 'delivery tick'] as const)(
    'Goal notice visible after rename waits for directory sync without replacing it again (%s)', async recovery => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const internals = store as unknown as { syncDirectory(): Promise<void> };
      const sync = internals.syncDirectory.bind(store);
      internals.syncDirectory = async () => { throw new Error('directory sync refused'); };
      const goal = { status: 'blocked' as const, reason: 'resume_result_unconfirmed' as const,
        goalId: '11111111-2222-4333-8444-555555555555',
        missionRevision: 2, lifecycleRevision: 5, createdAt: T0, updatedAt: T0 + 1 };
      await expect(store.noticeGoal(thread, { sender }, goal)).rejects.toThrow('directory sync refused');
      const file = path.join(f.root, 'outcome-returns-2.json');
      const bytes = await readFile(file, 'utf8');
      const [{ id }] = JSON.parse(bytes).entries;
      const cold = await f.make(null);
      expect(cold.list().map(row => row.id)).toEqual([id]);
      expect(store.list()).toEqual([]);
      await store.deliverDue();
      expect(await f.received()).toEqual([]);
      const duplicate = { ...goal, updatedAt: T0 + 2 };
      await expect(store.noticeGoal(thread, { sender }, duplicate)).rejects.toThrow('directory sync refused');
      let confirmations = 0;
      internals.syncDirectory = async () => {
        if (confirmations++ === 0) expect(await readFile(file, 'utf8')).toBe(bytes);
        await sync();
      };
      if (recovery === 'duplicate') {
        expect(await store.noticeGoal(thread, { sender }, duplicate)).toBe(true);
        expect(await readFile(file, 'utf8')).toBe(bytes);
      }
      await store.deliverDue();
      await store.deliverDue();
      expect(confirmations).toBe(2); // Confirmation and the ordinary delivery-result write.
      expect(store.list().map(row => row.id)).toEqual([id]);
      expect(await f.received()).toEqual([expect.objectContaining({ kind: 'goal', id, to: sender, goal })]);
    } finally { await f.cleanup(); }
  });

  test('cold reopen fences startup writes and enabled Goal delivery until directory sync succeeds', async () => {
    const f = await fixture();
    try {
      const original = await f.make(null, { recheckMs: 0 });
      expect(await original.watchCreated(thread, 'still_watched', secondSender, 'watch_input')).toBe(true);
      f.advance(CREATED_WATCH_MAX_AGE_MS + 1);
      const goal = { status: 'blocked' as const, reason: 'resume_result_unconfirmed' as const,
        goalId: '11111111-2222-4333-8444-555555555555',
        missionRevision: 2, lifecycleRevision: 5, createdAt: T0, updatedAt: T0 + 1 };
      const rejectSync = async () => { throw new Error('directory sync refused'); };
      (original as unknown as { syncDirectory(): Promise<void> }).syncDirectory = rejectSync;
      await expect(original.noticeGoal(thread, { sender }, goal)).rejects.toThrow('directory sync refused');
      await original.stop();
      const file = path.join(f.root, 'outcome-returns-2.json');
      const bytes = await readFile(file, 'utf8');
      const id = goalNoticeId(thread, goal);
      expect(JSON.parse(bytes).entries).toContainEqual(expect.objectContaining({ id, status: 'pending' }));

      let recovered = false;
      let refused = 0;
      const cold = await f.make(0, { recheckMs: 0 }, store => {
        const internals = store as unknown as { syncDirectory(): Promise<void> };
        const sync = internals.syncDirectory.bind(store);
        internals.syncDirectory = async () => {
          if (!recovered) { refused++; await rejectSync(); }
          await sync();
        };
      });
      expect(refused).toBe(1);
      expect(await readFile(file, 'utf8')).toBe(bytes); // No startup expiry write.
      expect(cold.lastGoalNotice(thread)).toBeNull();
      await cold.deliverDue();
      expect(await f.received()).toEqual([]);
      await expect(cold.noticeGoal(thread, { sender }, { ...goal, updatedAt: T0 + 2 }))
        .rejects.toThrow('directory sync refused');
      await expect(cold.noticeGoal(thread, { sender }, { ...goal, lifecycleRevision: 6 }))
        .rejects.toThrow('directory sync refused');
      expect(refused).toBe(4);
      expect(await readFile(file, 'utf8')).toBe(bytes);

      recovered = true;
      await cold.deliverDue();
      await cold.deliverDue();
      expect(await f.received()).toEqual([expect.objectContaining({ kind: 'goal', id, to: sender, goal })]);
      expect(cold.lastGoalNotice(thread)).toEqual(goal);
      await cold.stop();
      const confirmed = await f.make(0, { recheckMs: 0 });
      await confirmed.deliverDue();
      expect(await f.received()).toEqual([
        expect.objectContaining({ kind: 'goal', id, to: sender, goal }),
        expect.objectContaining({ kind: 'created_turn', to: secondSender, outcome: 'unknown' }),
      ]);
    } finally { await f.cleanup(); }
  });

  test('created first turn sends only IDs and status for all native terminal outcomes', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      for (const outcome of ['completed', 'failed', 'interrupted', 'usageLimited'] as const) {
        const turnId = `created_${outcome}`;
        expect(await store.watchCreated(thread, turnId, sender, `create_${outcome}`)).toBe(true);
        await store.turnEnded(thread, turnId, outcome === 'usageLimited' ? 'failed' : outcome,
          'PRIVATE_MARKER never delivered', [userItem(`create_${outcome}`),
            { type: 'agentMessage', id: `native_${outcome}`, text: 'PRIVATE_MARKER never delivered' }], outcome);
      }
      expect(await store.createdWithoutTurn(thread, sender, 'create_unknown')).toBe(true);
      await store.deliverDue();
      const received = await f.received();
      expect(received).toHaveLength(5);
      for (const outcome of ['completed', 'failed', 'interrupted', 'usageLimited'] as const) {
        expect(received).toContainEqual({ version: 1, kind: 'created_turn', origin: 'create',
          id: createdTurnReturnId(thread, `created_${outcome}`, `create_${outcome}`), to: sender,
          from: { threadId: thread, turnId: `created_${outcome}` },
          clientUserMessageId: `create_${outcome}`, outcome });
      }
      expect(received).toContainEqual({ version: 1, kind: 'created_turn', origin: 'create',
        id: createdTurnReturnId(thread, null, 'create_unknown'), to: sender,
        from: { threadId: thread }, clientUserMessageId: 'create_unknown',
        outcome: 'unknown' });
      expect(new Set(received.map(value => (value as { outcome: string }).outcome))).toEqual(
        new Set(['completed', 'failed', 'interrupted', 'usageLimited', 'unknown']));
      expect(JSON.stringify(received)).not.toContain('lastAgentMessageItemId');
      expect(JSON.stringify(received)).not.toContain('PRIVATE_MARKER');
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a created watch receives the classified terminal outcome from its saved read', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0, { readTurn: async () => ({ outcome: 'failed',
        terminalOutcome: 'usageLimited', summary: 'PRIVATE_MARKER',
        items: [userItem('create_saved'), agentItem('PRIVATE_MARKER')] }) });
      expect(await store.watchCreated(thread, 'created_saved', sender, 'create_saved')).toBe(true);
      await store.deliverDue();
      expect(await f.received()).toEqual([{ version: 1, kind: 'created_turn', origin: 'create',
        id: createdTurnReturnId(thread, 'created_saved', 'create_saved'), to: sender,
        from: { threadId: thread, turnId: 'created_saved' },
        clientUserMessageId: 'create_saved', outcome: 'usageLimited' }]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('created watch waits for saved turn items; reopens and delivers once without outcome loop', async () => {
    const f = await fixture();
    try {
      const first = await f.make(null);
      expect(await first.watchCreated(thread, 'created_restart', sender, 'create_restart')).toBe(true);
      await first.turnEnded(thread, 'created_restart', 'completed', 'PRIVATE_MARKER');
      expect(first.list()[0]?.status).toBe('watching');
      await first.stop();
      const second = await f.make(0, { readTurn: async () => ({ outcome: 'completed', summary: 'PRIVATE_MARKER',
        items: [userItem('create_restart'), { type: 'agentMessage', id: 'native_1', text: 'PRIVATE_MARKER' }] }) });
      await second.deliverDue();
      await second.deliverDue();
      expect(await f.received()).toHaveLength(1);
      expect(await second.watchCreated(thread, 'loop', sender, 'outcome-abc')).toBe(true);
      expect(second.list()).toHaveLength(1);
      expect(JSON.stringify(await f.received())).not.toContain('PRIVATE_MARKER');
    } finally { await f.cleanup(); }
  }, 30_000);

  test('created turn resolves a mismatched saved input as unknown without a pointer', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      expect(await store.watchCreated(thread, 'turn_mismatch', sender, 'create_owner')).toBe(true);
      await store.turnEnded(thread, 'turn_mismatch', 'completed', 'Other answer',
        [userItem('someone_else'), agentItem('Other answer')]);
      expect(store.list()[0]).toMatchObject({ status: 'pending', outcome: 'unknown',
        lastAgentMessageItemId: null });
      await store.deliverDue();
      expect(await f.received()).toEqual([{ version: 1, kind: 'created_turn', origin: 'create',
        id: createdTurnReturnId(thread, 'turn_mismatch', 'create_owner'), to: sender,
        from: { threadId: thread, turnId: 'turn_mismatch' }, clientUserMessageId: 'create_owner',
        outcome: 'unknown' }]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a create without a native turn ID persists one honest unknown notice', async () => {
    const f = await fixture();
    try {
      const first = await f.make(null);
      expect(await first.createdWithoutTurn(thread, sender, 'create_missing')).toBe(true);
      expect(await first.createdWithoutTurn(thread, sender, 'create_missing')).toBe(true);
      await first.stop();
      const second = await f.make(0);
      await second.deliverDue();
      await second.deliverDue();
      expect(await f.received()).toEqual([{ version: 1, kind: 'created_turn', origin: 'create',
        id: createdTurnReturnId(thread, null, 'create_missing'), to: sender,
        from: { threadId: thread }, clientUserMessageId: 'create_missing',
        outcome: 'unknown' }]);
      expect(JSON.stringify(await f.received())).not.toContain('"turnId"');
    } finally { await f.cleanup(); }
  }, 30_000);

  test('an unanswered created watch expires to unknown once after 24 hours including restart', async () => {
    const f = await fixture();
    try {
      const first = await f.make(null);
      expect(await first.watchCreated(thread, 'created_expiry', sender, 'create_expiry')).toBe(true);
      await first.stop();
      f.advance(CREATED_WATCH_MAX_AGE_MS + 1);
      const second = await f.make(0, { readTurn: async () => null });
      await second.deliverDue();
      expect(await f.received()).toEqual([{ version: 1, kind: 'created_turn', origin: 'create',
        id: createdTurnReturnId(thread, 'created_expiry', 'create_expiry'), to: sender,
        from: { threadId: thread, turnId: 'created_expiry' }, clientUserMessageId: 'create_expiry',
        outcome: 'unknown' }]);
      await second.stop();
      const third = await f.make(0);
      await third.deliverDue();
      expect(await f.received()).toHaveLength(1);
    } finally { await f.cleanup(); }
  }, 30_000);
  test('watch, turn end and delivery write the exact JSON to the command', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      expect(await store.watch(thread, 'turn_1', sender, 'handoff_1', 'wake_1')).toBe(true);
      expect(store.list()[0]).toMatchObject({ status: 'watching', attempts: 0 });
      await store.turnEnded(thread, 'turn_1', 'completed', 'All done.', [userItem('wake_1'), agentItem('All done.')]);
      await store.deliverDue();
      const id = outcomeReturnId(thread, 'turn_1', 'handoff_1');
      expect(await f.received()).toEqual([{ version: 1, kind: 'turn', id, to: sender,
        from: { threadId: thread, turnId: 'turn_1' }, clientUserMessageId: 'handoff_1',
        outcome: 'completed', admission: 'started', reply: 'own_reply', summary: 'All done.' }]);
      const [entry] = store.list();
      expect(entry).toMatchObject({ id, status: 'delivered', outcome: 'completed', admission: 'started',
        reply: 'own_reply', attempts: 0, sender });
      expect(entry).not.toHaveProperty('summary');
      await store.deliverDue();
      expect(await f.received()).toHaveLength(1);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a usage-limited message turn returns usageLimited; another failure stays failed', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_limit', sender, 'handoff_limit', 'wake_limit');
      await store.watch(thread, 'turn_fail', sender, 'handoff_fail', 'wake_fail');
      await store.turnEnded(thread, 'turn_limit', 'failed', '', [userItem('wake_limit')], 'usageLimited');
      await store.turnEnded(thread, 'turn_fail', 'failed', '', [userItem('wake_fail')], 'failed');
      await store.deliverDue();
      const outcomes = new Map((await f.received() as { clientUserMessageId: string; kind: string; outcome: string }[])
        .map(payload => [payload.clientUserMessageId, [payload.kind, payload.outcome]]));
      expect(outcomes.get('handoff_limit')).toEqual(['turn', 'usageLimited']);
      expect(outcomes.get('handoff_fail')).toEqual(['turn', 'failed']);
      expect(store.list().map(entry => entry.outcome)).toEqual(['usageLimited', 'failed']);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a message watch takes the classified outcome from its saved read and from a watch after the end', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0, { readTurn: async (_thread, turnId) => ({ outcome: 'failed',
        terminalOutcome: 'usageLimited', summary: '', items: [userItem(`wake_${turnId}`)] }) });
      await store.watch(thread, 'read', sender, 'handoff_read', 'wake_read');
      await store.turnEnded(thread, 'read', 'failed', '');
      // Ended before its watch was recorded.
      await store.turnEnded(thread, 'late', 'failed', '', [userItem('wake_late')], 'usageLimited');
      await store.watch(thread, 'late', sender, 'handoff_late', 'wake_late');
      expect(store.list().map(entry => [entry.turnId, entry.status, entry.outcome]))
        .toEqual([['read', 'pending', 'usageLimited'], ['late', 'pending', 'usageLimited']]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a pending usageLimited message entry reloads after a restart and is delivered as such', async () => {
    const f = await fixture();
    try {
      const first = await f.make(null);
      await first.watch(thread, 'turn_reload', sender, 'handoff_reload', 'wake_reload');
      await first.turnEnded(thread, 'turn_reload', 'failed', '', [userItem('wake_reload')], 'usageLimited');
      await first.stop();
      const second = await f.make(0);
      expect(second.list()).toEqual([expect.objectContaining({ turnId: 'turn_reload', status: 'pending',
        outcome: 'usageLimited' })]);
      await second.deliverDue();
      expect(await f.received()).toEqual([expect.objectContaining({ kind: 'turn',
        clientUserMessageId: 'handoff_reload', outcome: 'usageLimited' })]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a turn started by the delivery of an outcome is never watched', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      expect(await store.watch(thread, 'turn_delivery', sender, `outcome-${outcomeReturnId(thread, 'turn_0', 'handoff_0')}`)).toBe(true);
      expect(store.list()).toEqual([]);
      await store.turnEnded(thread, 'turn_delivery', 'completed', 'Acknowledged.');
      await store.deliverDue();
      expect(await f.received()).toEqual([]);
      // Ordinary sender-attributed work joining that same turn is still returned.
      expect(await store.watch(thread, 'turn_delivery_2', sender, 'handoff_after_delivery')).toBe(true);
      expect(store.list()).toHaveLength(1);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a failing command is retried with backoff and gives up after the attempt limit', async () => {
    const f = await fixture();
    try {
      const store = await f.make(3);
      await store.watch(thread, 'turn_2', { computer: 'peer-host' }, 'handoff_2', 'wake_2');
      // A single input whose turn failed without any assistant text.
      await store.turnEnded(thread, 'turn_2', 'failed', '', [userItem('wake_2')]);
      await store.deliverDue();
      expect(store.list()[0]).toMatchObject({ status: 'pending', attempts: 1,
        nextAttemptAt: new Date(f.now() + 60_000).toISOString() });
      await store.deliverDue();
      expect(await f.received()).toHaveLength(1);
      f.advance(60_000);
      await store.deliverDue();
      expect(store.list()[0]).toMatchObject({ status: 'pending', attempts: 2,
        nextAttemptAt: new Date(f.now() + 120_000).toISOString() });
      expect(await f.received()).toEqual([expect.objectContaining({ outcome: 'failed', admission: 'started',
        reply: 'no_separate_reply', summary: NO_SEPARATE_REPLY_SUMMARY, to: { computer: 'peer-host' } }),
      expect.anything()]);
      expect([1, 2, 3, 4, 5, 6, 40].map(outcomeRetryDelayMs))
        .toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 900_000]);
      await store.stop();
      // The last allowed attempt marks the entry failed and keeps it visible.
      const file = path.join(f.root, 'outcome-returns-2.json');
      const state = JSON.parse(await readFile(file, 'utf8'));
      state.entries[0].attempts = 39;
      await writeFile(file, JSON.stringify(state));
      f.advance(900_000);
      const restarted = await f.make(3);
      await restarted.deliverDue();
      expect(restarted.list()[0]).toMatchObject({ status: 'failed', attempts: 40 });
      expect(restarted.list()[0].nextAttemptAt).toBeUndefined();
    } finally { await f.cleanup(); }
  }, 30_000);

  test('watching and pending entries survive a restart; pending is then delivered', async () => {
    const f = await fixture();
    try {
      const first = await f.make(null);
      await first.watch(thread, 'turn_w', sender, 'handoff_w', 'wake_w');
      await first.watch(thread, 'turn_p', sender, 'handoff_p', 'wake_p');
      await first.turnEnded(thread, 'turn_p', 'interrupted', 'Stopped early.',
        [userItem('wake_p'), agentItem('Stopped early.')]);
      await first.stop();
      const second = await f.make(0);
      expect(second.list().map(entry => [entry.turnId, entry.status]))
        .toEqual([['turn_w', 'watching'], ['turn_p', 'pending']]);
      await second.deliverDue();
      expect(await f.received()).toEqual([expect.objectContaining({ from: { threadId: thread, turnId: 'turn_p' },
        outcome: 'interrupted', admission: 'started', reply: 'own_reply', summary: 'Stopped early.' })]);
      await second.turnEnded(thread, 'turn_w', 'completed', 'Later.', [userItem('wake_w'), agentItem('Later.')]);
      await second.deliverDue();
      expect(second.list().map(entry => entry.status)).toEqual(['delivered', 'delivered']);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('an unset or invalid command spawns nothing and leaves the outcome pending', async () => {
    const f = await fixture();
    try {
      for (const raw of [undefined, '', 'not json', '[]', '[""]', '["ok", 1]', '{"argv":["x"]}']) {
        expect(parseOutcomeReturnCommand(raw)).toBeNull();
      }
      expect(parseOutcomeReturnCommand('["/bin/true","--x"]')).toEqual(['/bin/true', '--x']);
      const store = await f.make(null);
      await store.watch(thread, 'turn_3', sender, 'handoff_3', 'wake_3');
      await store.turnEnded(thread, 'turn_3', 'completed', 'Done.', [userItem('wake_3'), agentItem('Done.')]);
      f.advance(3_600_000);
      await store.deliverDue();
      expect(store.list()[0]).toMatchObject({ status: 'pending', attempts: 0 });
      expect(await f.received()).toEqual([]);
    } finally { await f.cleanup(); }
  });

  test('an unknown turn ending is a no-op and watch is idempotent', async () => {
    const f = await fixture();
    try {
      const store = await f.make(null);
      await store.turnEnded(thread, 'turn_unknown', 'completed', 'Nobody asked.');
      expect(store.list()).toEqual([]);
      await store.watch(thread, 'turn_4', sender, 'handoff_4', 'wake_4');
      await store.watch(thread, 'turn_4', sender, 'handoff_4', 'wake_4');
      expect(store.list()).toHaveLength(1);
      await store.turnEnded(thread, 'turn_4', 'completed', 'First.', [userItem('wake_4'), agentItem('First.')]);
      await store.watch(thread, 'turn_4', sender, 'handoff_4', 'wake_4');
      await store.turnEnded(thread, 'turn_4', 'failed', 'Second.', [userItem('wake_4'), agentItem('Second.')]);
      expect(store.list()).toEqual([expect.objectContaining({ status: 'pending', outcome: 'completed',
        admission: 'started', reply: 'own_reply' })]);
      // A turn that ended just before its watch was recorded is still returned.
      await store.turnEnded(thread, 'turn_fast', 'completed', 'Quick.', [userItem('wake_fast'), agentItem('Quick.')]);
      await store.watch(thread, 'turn_fast', sender, 'handoff_fast', 'wake_fast');
      expect(store.list()[1]).toMatchObject({ turnId: 'turn_fast', status: 'pending', outcome: 'completed',
        admission: 'started', reply: 'own_reply' });
    } finally { await f.cleanup(); }
  });

  test('the summary is truncated to the limit', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_5', sender, 'handoff_5', 'wake_5');
      const long = 'x'.repeat(OUTCOME_SUMMARY_LIMIT + 500);
      await store.turnEnded(thread, 'turn_5', 'completed', long, [userItem('wake_5'), agentItem(long)]);
      await store.deliverDue();
      const [payload] = await f.received() as Array<{ summary: string; reply: string }>;
      expect(payload.reply).toBe('own_reply');
      expect(payload.summary).toBe('x'.repeat(OUTCOME_SUMMARY_LIMIT));
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a Goal notice is delivered through the same command with its own kind and stable ID', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_g', sender, 'handoff_g', 'wake_g');
      const goal = { status: 'blocked' as const, previousStatus: 'active' as const, reason: 'turn_error' as const,
        createdAt: 1_700_000_000, updatedAt: 1_700_000_500 };
      expect(await store.noticeGoal(thread, { sender }, goal)).toBe(true);
      expect(await store.noticeGoal(thread, { sender }, goal)).toBe(true);
      const id = goalNoticeId(thread, goal);
      expect(id).toBe(goalNoticeId(thread, { ...goal, reason: 'unknown' } as typeof goal));
      expect(id).not.toBe(goalNoticeId(thread, { ...goal, updatedAt: goal.updatedAt + 1 }));
      expect(id).not.toBe(outcomeReturnId(thread, 'turn_g', 'handoff_g'));
      expect(store.lastGoalNotice(thread)).toEqual(goal);
      await store.turnEnded(thread, 'turn_g', 'completed', 'Worker answer.',
        [userItem('wake_g'), agentItem('Worker answer.')]);
      await store.deliverDue();
      const received = await f.received();
      expect(received).toContainEqual({ version: 1, kind: 'goal', id, to: sender, from: { threadId: thread },
        goal, summary: goalNoticeSummary(thread, goal) });
      expect(received).toContainEqual(expect.objectContaining({ kind: 'turn',
        id: outcomeReturnId(thread, 'turn_g', 'handoff_g'), admission: 'started', reply: 'own_reply',
        summary: 'Worker answer.' }));
      expect(goalNoticeSummary(thread, goal))
        .toBe(`Goal on thread ${thread} is blocked (status blocked, previously active; reason turn_error).`);
      expect(store.list().find(entry => entry.id === id)).toMatchObject({ kind: 'goal', status: 'delivered', goal });
      // The delivery of the notice to the sender's thread is never watched there.
      expect(await store.watch(thread, 'turn_delivery', { computer: 'other-host', thread: 'other_thread' },
        `outcome-${id}`)).toBe(true);
      // A Goal first seen long after its creation is not bound from the thread's senders.
      expect(await store.bindGoalAssigner(thread, goal.createdAt, null)).toEqual({ threadId: thread,
        goalCreatedAt: goal.createdAt, unrouted: 'ambiguous_assigner' });
      // Goal entries survive a restart and still validate.
      await store.stop();
      const restarted = await f.make(null);
      expect(restarted.lastGoalNotice(thread)).toEqual(goal);
      expect(restarted.recentSenderThreads(50)).toEqual([thread]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a pre-dispatch refusal requires exact durable identity and has its own notice ID', async () => {
    const f = await fixture();
    try {
      const store = await f.make(null);
      const goal = { status: 'blocked' as const, reason: 'capacity_resume_not_submitted' as const,
        createdAt: 1_700_000_000, updatedAt: 1_700_000_500, goalId: '00000000-0000-4000-8000-000000000042',
        missionRevision: 2, lifecycleRevision: 5 };
      await expect(store.noticeGoal(thread, { sender }, { ...goal, lifecycleRevision: undefined })).rejects
        .toThrow('Invalid Goal notice');
      expect(await store.noticeGoal(thread, { sender }, goal)).toBe(true);
      expect(await store.noticeGoal(thread, { sender }, { ...goal, updatedAt: goal.updatedAt + 1 })).toBe(true);
      expect(goalNoticeId(thread, goal)).not.toBe(goalNoticeId(thread, { ...goal, reason: 'resume_result_unconfirmed' }));
      await store.stop();
      const restarted = await f.make(null);
      expect(restarted.list()).toMatchObject([{ kind: 'goal', id: goalNoticeId(thread, goal), goal, sender }]);
    } finally { await f.cleanup(); }
  });

  test.each([false, true])('exact capacity uncertainty keeps durable dedup across timestamp drift (prior ID: %s)', async prior => {
    const f = await fixture();
    try {
      const store = await f.make(null);
      const goal = { status: 'blocked' as const, reason: 'resume_result_unconfirmed' as const,
        createdAt: 1_700_000_000, updatedAt: 1_700_000_500, goalId: '00000000-0000-4000-8000-000000000042',
        missionRevision: 2, lifecycleRevision: 5 };
      const digest = (value: string) => createHash('sha256').update(value).digest('hex');
      const timed = `goal:${thread}:${goal.createdAt}:${goal.status}:${goal.updatedAt}`;
      const inputId = '5'.repeat(64);
      expect(goalNoticeId(thread, { ...goal, inputId })).toBe(digest(`${timed}:${goal.reason}:${inputId}:${goal.goalId}`));
      expect(await store.noticeGoal(thread, { sender }, goal)).toBe(true);
      await store.stop();
      const file = path.join(f.root, 'outcome-returns-2.json');
      const id = prior ? digest(`${timed}:${goal.goalId}`) : goalNoticeId(thread, goal);
      if (prior) {
        const rows = JSON.parse(await readFile(file, 'utf8'));
        rows.entries[0].id = id;
        await writeFile(file, JSON.stringify(rows));
      }
      const cold = await f.make(null);
      expect(cold.list()).toMatchObject([{ kind: 'goal', id, sender }]);
      expect(await cold.noticeGoal(thread, { sender }, { ...goal, updatedAt: goal.updatedAt + 9 })).toBe(true);
      expect(cold.list()).toHaveLength(1);
      expect(await cold.noticeGoal(thread, { sender }, { ...goal, lifecycleRevision: 7 })).toBe(true);
      expect(cold.list()).toHaveLength(2);
    } finally { await f.cleanup(); }
  });

  test('only attributed turns count as senders; most recent thread first', async () => {
    const f = await fixture();
    try {
      const store = await f.make(null);
      const other = '00000000-0000-4000-8000-000000000002';
      await store.watch(thread, 'turn_only_delivery', sender, 'outcome-abc');
      expect(store.recentSenderThreads(50)).toEqual([]);
      // A delivery is not an input: the Goal is local and gets no record.
      expect(await store.bindGoalAssigner(thread, 1, 'turn_only_delivery')).toBeNull();
      await store.watch(thread, 'turn_a', { computer: 'first-host' }, 'handoff_a');
      await store.watch(other, 'turn_b', sender, 'handoff_b');
      await store.watch(thread, 'turn_c', { computer: 'second-host' }, 'handoff_c');
      expect(store.recentSenderThreads(50)).toEqual([thread, other]);
      expect(store.recentSenderThreads(1)).toEqual([thread]);
    } finally { await f.cleanup(); }
  });

  test('a Goal assigner is bound by its turn, then by a sole sender with a thread, else recorded unrouted', async () => {
    const f = await fixture();
    try {
      const store = await f.make(null);
      const first = { computer: 'first-host', thread: 'first_thread' };
      const second = { computer: 'second-host', thread: 'second_thread' };
      await store.watch(thread, 'turn_1', first, 'handoff_1');
      await store.watch(thread, 'turn_1', { computer: 'plain-host' }, 'handoff_plain');
      await store.watch(thread, 'turn_2', second, 'handoff_2');
      // A later retry peer never becomes the Goal's assigner merely by
      // supplying the first input observed after a restart.
      expect(store.existingGoalAssigner(thread, T0 + 10)).toBeNull();
      // The turn's one sender with a thread, although the thread has two.
      expect(await store.bindGoalAssigner(thread, T0 + 10, 'turn_1')).toEqual({ threadId: thread, goalCreatedAt: T0 + 10,
        sender: first, source: 'turn' });
      // Several senders with a thread and no deciding turn.
      expect(await store.bindGoalAssigner(thread, T0 + 20, 'turn_unknown')).toEqual({ threadId: thread, goalCreatedAt: T0 + 20,
        unrouted: 'ambiguous_assigner' });
      // Bound once: later calls and senders never change it.
      expect(await store.bindGoalAssigner(thread, T0 + 10, 'turn_2')).toMatchObject({ sender: first, source: 'turn' });
      expect(store.existingGoalAssigner(thread, T0 + 10)).toMatchObject({ sender: first, source: 'turn' });
      const other = '00000000-0000-4000-8000-000000000002';
      await store.watch(other, 'turn_3', { computer: 'plain-host' }, 'handoff_3');
      expect(await store.bindGoalAssigner(other, T0 + 30, null)).toEqual({ threadId: other, goalCreatedAt: T0 + 30,
        unrouted: 'no_assigner' });
      await store.watch(other, 'turn_4', second, 'handoff_4');
      expect(await store.bindGoalAssigner(other, T0 + 30, 'turn_4')).toEqual({ threadId: other, goalCreatedAt: T0 + 30,
        unrouted: 'no_assigner' });
      // A new Goal on that thread has its own binding.
      expect(await store.bindGoalAssigner(other, T0 + 31, null)).toEqual({ threadId: other, goalCreatedAt: T0 + 31,
        sender: second, source: 'sole_sender' });
      await store.stop();
      // The bindings survive a restart and stay immutable.
      const restarted = await f.make(null);
      await restarted.watch(thread, 'turn_5', { computer: 'third-host', thread: 'third_thread' }, 'handoff_5');
      expect(await restarted.bindGoalAssigner(thread, T0 + 10, 'turn_5')).toEqual({ threadId: thread, goalCreatedAt: T0 + 10,
        sender: first, source: 'turn' });
      expect(await restarted.bindGoalAssigner(other, T0 + 30, null)).toMatchObject({ unrouted: 'no_assigner' });
      const state = JSON.parse(await readFile(path.join(f.root, 'outcome-returns-2.json'), 'utf8'));
      expect(state.goalAssigners).toHaveLength(4);
    } finally { await f.cleanup(); }
  });

  test('distinct native Goals created in the same second bind to their own assigners across restart', async () => {
    const f = await fixture();
    try {
      const store = await f.make(null);
      const first = { computer: 'first-host', thread: 'first_thread' };
      const second = { computer: 'second-host', thread: 'second_thread' };
      const idA = '11111111-2222-4333-8444-555555555555';
      const idB = '11111111-2222-4333-8444-666666666666';
      await store.watch(thread, 'turn_a', first, 'handoff_a');
      expect(await store.bindGoalAssigner(thread, T0 + 10, 'turn_a', idA)).toMatchObject({ sender: first, goalId: idA });
      await store.watch(thread, 'turn_b', second, 'handoff_b');
      expect(await store.bindGoalAssigner(thread, T0 + 10, 'turn_b', idB)).toMatchObject({ sender: second, goalId: idB });
      expect(store.existingGoalAssigner(thread, T0 + 10, idA)).toMatchObject({ sender: first });
      await store.stop();
      const restarted = await f.make(null);
      expect(await restarted.bindGoalAssigner(thread, T0 + 10, 'turn_b', idA)).toMatchObject({ sender: first });
      expect(await restarted.bindGoalAssigner(thread, T0 + 10, 'turn_a', idB)).toMatchObject({ sender: second });
    } finally { await f.cleanup(); }
  });

  test('a legacy assigner record is adopted once, by the first Goal ID at its time, and survives restart', async () => {
    const f = await fixture();
    try {
      const original = { computer: 'first-host', thread: 'first_thread' };
      const later = { computer: 'second-host', thread: 'second_thread' };
      const idA = '11111111-2222-4333-8444-555555555555';
      const idB = '11111111-2222-4333-8444-666666666666';
      const file = path.join(f.root, 'outcome-returns-2.json');
      const store = await f.make(null);
      await store.watch(thread, 'turn_a', original, 'handoff_a');
      expect(await store.bindGoalAssigner(thread, T0 + 10, 'turn_a')).toMatchObject({ sender: original });
      await store.watch(thread, 'turn_b', later, 'handoff_b');
      // An admitted input may look the Goal up by ID before it is observed; that read adopts nothing.
      expect(store.existingGoalAssigner(thread, T0 + 10, idA)).toMatchObject({ sender: original });
      expect(JSON.parse(await readFile(file, 'utf8')).goalAssigners[0].goalId).toBeUndefined();
      // The first ID seen at that time adopts it, even in the later sender's turn.
      expect(await store.bindGoalAssigner(thread, T0 + 10, 'turn_b', idA)).toEqual({ threadId: thread, goalCreatedAt: T0 + 10,
        goalId: idA, sender: original, source: 'turn' });
      // A distinct Goal created in the same second binds on its own.
      expect(await store.bindGoalAssigner(thread, T0 + 10, 'turn_b', idB)).toEqual({ threadId: thread, goalCreatedAt: T0 + 10,
        goalId: idB, sender: later, source: 'turn' });
      expect(JSON.parse(await readFile(file, 'utf8')).goalAssigners).toHaveLength(2);
      await store.stop();
      const restarted = await f.make(null);
      expect(await restarted.bindGoalAssigner(thread, T0 + 10, null, idA)).toMatchObject({ goalId: idA, sender: original });
      expect(await restarted.bindGoalAssigner(thread, T0 + 10, null, idB)).toMatchObject({ goalId: idB, sender: later });
      expect(restarted.existingGoalAssigner(thread, T0 + 10, idA)).toMatchObject({ sender: original });
      expect(JSON.parse(await readFile(file, 'utf8')).goalAssigners).toHaveLength(2);
    } finally { await f.cleanup(); }
  });

  test('an ID record beside a legacy sender, unrouted or with another sender, is repaired on load, durably and once', async () => {
    const f = await fixture();
    try {
      const original = { computer: 'first-host', thread: 'first_thread' };
      const kept = { computer: 'kept-host', thread: 'kept_thread' };
      const idA = '11111111-2222-4333-8444-555555555555';
      const idB = '11111111-2222-4333-8444-666666666666';
      const other = '00000000-0000-4000-8000-000000000002';
      const third = '00000000-0000-4000-8000-000000000003';
      const file = path.join(f.root, 'outcome-returns-2.json');
      const store = await f.make(null);
      await store.watch(thread, 'turn_a', original, 'handoff_a');
      await store.stop();
      const state = JSON.parse(await readFile(file, 'utf8'));
      const unrepaired = [
        // Two ID records at the legacy record's time: which Goal it was cannot be told.
        { threadId: third, goalCreatedAt: T0 + 30, sender: original, source: 'sole_sender' },
        { threadId: third, goalCreatedAt: T0 + 30, goalId: idA, unrouted: 'ambiguous_assigner' },
        { threadId: third, goalCreatedAt: T0 + 30, goalId: idB, unrouted: 'ambiguous_assigner' },
      ];
      await writeFile(file, JSON.stringify({ ...state, goalAssigners: [
        { threadId: thread, goalCreatedAt: T0 + 10, sender: original, source: 'sole_sender' },
        { threadId: thread, goalCreatedAt: T0 + 10, goalId: idA, unrouted: 'ambiguous_assigner' },
        ...unrepaired,
        // The live 01a1d5cf shape: the legacy record names the supervisor; the
        // ID record was later bound to another sender. The legacy one wins.
        { threadId: other, goalCreatedAt: T0 + 20, sender: original, source: 'sole_sender' },
        { threadId: other, goalCreatedAt: T0 + 20, goalId: idA, sender: kept, source: 'sole_sender' },
      ] }));
      const expected = [
        { threadId: thread, goalCreatedAt: T0 + 10, goalId: idA, sender: original, source: 'sole_sender' },
        ...unrepaired,
        { threadId: other, goalCreatedAt: T0 + 20, goalId: idA, sender: original, source: 'sole_sender' },
      ];
      for (let start = 0; start < 2; start++) {
        const loaded = await f.make(null);
        expect(JSON.parse(await readFile(file, 'utf8')).goalAssigners).toEqual(expected);
        expect(await loaded.bindGoalAssigner(thread, T0 + 10, null, idA)).toMatchObject({ sender: original });
        expect(await loaded.bindGoalAssigner(third, T0 + 30, null, idA)).toMatchObject({ unrouted: 'ambiguous_assigner' });
        expect(await loaded.bindGoalAssigner(other, T0 + 20, null, idA)).toMatchObject({ sender: original });
        await loaded.stop();
      }
    } finally { await f.cleanup(); }
  });

  test('without a Goal ID, a time shared by several Goals is unresolved; with its ID each Goal has its own', async () => {
    const f = await fixture();
    try {
      // After the cutoff: a legacy record that cannot be attributed to any Goal ID.
      const AT = LEGACY_ASSIGNER_PROOF_BEFORE + 10;
      const original = { computer: 'first-host', thread: 'first_thread' };
      const later = { computer: 'second-host', thread: 'second_thread' };
      const idB = '11111111-2222-4333-8444-666666666666';
      const file = path.join(f.root, 'outcome-returns-2.json');
      const store = await f.make(null);
      await store.watch(thread, 'turn_a', original, 'handoff_a');
      await store.stop();
      const state = JSON.parse(await readFile(file, 'utf8'));
      // A legacy record, and a different Goal of the same second bound with its ID.
      const records = [{ threadId: thread, goalCreatedAt: AT, sender: original, source: 'sole_sender' },
        { threadId: thread, goalCreatedAt: AT, goalId: idB, sender: later, source: 'turn' }];
      await writeFile(file, JSON.stringify({ ...state, goalAssigners: records }));
      const loaded = await f.make(null);
      const ambiguous = { threadId: thread, goalCreatedAt: AT, unrouted: 'ambiguous_assigner' };
      expect(await loaded.bindGoalAssigner(thread, AT, 'turn_a')).toEqual(ambiguous);
      expect(loaded.existingGoalAssigner(thread, AT)).toEqual(ambiguous);
      // Nothing is bound or adopted by the unresolved lookup.
      expect(JSON.parse(await readFile(file, 'utf8')).goalAssigners).toEqual(records);
      expect(await loaded.bindGoalAssigner(thread, AT, null, idB)).toMatchObject({ goalId: idB, sender: later });
      // A third ID at that time never adopts a record shared with another ID,
      // and is not bound from later senders while the legacy record is there.
      const idA = '11111111-2222-4333-8444-555555555555';
      expect(await loaded.bindGoalAssigner(thread, AT, 'turn_a', idA)).toEqual({ ...ambiguous, goalId: idA });
      expect(JSON.parse(await readFile(file, 'utf8')).goalAssigners).toEqual(records);
    } finally { await f.cleanup(); }
  });

  test('a legacy record of a Goal created after assigners existed is never attributed to a Goal ID', async () => {
    const f = await fixture();
    try {
      // Goal A, legacy-bound to S1, and a distinct Goal B created in the same
      // second, seen with its ID; nothing proves B is A.
      const s1 = { computer: 'first-host', thread: 'first_thread' };
      const later = { computer: 'second-host', thread: 'second_thread' };
      const idB = '11111111-2222-4333-8444-666666666666';
      const at = LEGACY_ASSIGNER_PROOF_BEFORE + 86_400;
      const file = path.join(f.root, 'outcome-returns-2.json');
      const store = await f.make(null);
      await store.watch(thread, 'turn_a', s1, 'handoff_a');
      expect(await store.bindGoalAssigner(thread, at, 'turn_a')).toMatchObject({ sender: s1 });
      await store.watch(thread, 'turn_b', later, 'handoff_b');
      const legacyOnly = JSON.parse(await readFile(file, 'utf8')).goalAssigners;
      // The first observation of B does not adopt A's record, and binds nothing.
      const unresolved = { threadId: thread, goalCreatedAt: at, goalId: idB, unrouted: 'ambiguous_assigner' };
      expect(await store.bindGoalAssigner(thread, at, 'turn_b', idB)).toEqual(unresolved);
      expect(store.existingGoalAssigner(thread, at, idB)).toEqual(unresolved);
      expect(JSON.parse(await readFile(file, 'utf8')).goalAssigners).toEqual(legacyOnly);
      await store.stop();
      // A store with B's unrouted ID record beside A's: a restart does not give S1 to B.
      const state = JSON.parse(await readFile(file, 'utf8'));
      const pair = [...legacyOnly, unresolved];
      await writeFile(file, JSON.stringify({ ...state, goalAssigners: pair }));
      const restarted = await f.make(null);
      expect(JSON.parse(await readFile(file, 'utf8')).goalAssigners).toEqual(pair);
      expect(await restarted.bindGoalAssigner(thread, at, null, idB)).toEqual(unresolved);
    } finally { await f.cleanup(); }
  });

  test('the record of a Goal created before assigners existed is its own, with or without an ID', async () => {
    const f = await fixture();
    try {
      // The real migration: one long-lived Goal, bound before Goal IDs, later seen with its ID.
      const supervisor = { computer: 'sandra-host', thread: 'sandra_thread' };
      const id = '11111111-2222-4333-8444-555555555555';
      const at = LEGACY_ASSIGNER_PROOF_BEFORE - 86_400 * 5;
      const file = path.join(f.root, 'outcome-returns-2.json');
      const store = await f.make(null);
      await store.watch(thread, 'turn_a', supervisor, 'handoff_a');
      await store.stop();
      const state = JSON.parse(await readFile(file, 'utf8'));
      await writeFile(file, JSON.stringify({ ...state, goalAssigners: [
        { threadId: thread, goalCreatedAt: at, sender: supervisor, source: 'sole_sender' },
        { threadId: thread, goalCreatedAt: at, goalId: id, unrouted: 'ambiguous_assigner' }] }));
      const loaded = await f.make(null);
      expect(await loaded.bindGoalAssigner(thread, at, null, id)).toEqual({ threadId: thread, goalCreatedAt: at,
        goalId: id, sender: supervisor, source: 'sole_sender' });
    } finally { await f.cleanup(); }
  });

  test('a full assigner store gives up superseded, then completed Goals first, and never a live one', async () => {
    const f = await fixture();
    try {
      const file = path.join(f.root, 'outcome-returns-2.json');
      const store = await f.make(null);
      await store.watch(thread, 'turn_1', sender, 'handoff_1');
      await store.stop();
      const threadOf = (index: number) => `00000000-0000-4000-9000-${String(index).padStart(12, '0')}`;
      const live = Array.from({ length: GOAL_ASSIGNER_LIMIT - 3 }, (_, index) => ({ threadId: threadOf(index),
        goalCreatedAt: T0 - 86_400, sender: { computer: 'old-host', thread: `old_${index}` }, source: 'turn' }));
      // The newest records, at the end: two Goals on one thread superseded by a third.
      const ownGoals = [1, 2, 3].map(n => ({ threadId: thread, goalCreatedAt: T0 + n, sender,
        source: 'turn' }));
      const state = JSON.parse(await readFile(file, 'utf8'));
      await writeFile(file, JSON.stringify({ ...state, goalAssigners: [...live, ...ownGoals] }));
      const loaded = await f.make(null);
      // Superseded records go first, however recent; the oldest live records stay.
      expect(await loaded.bindGoalAssigner(thread, T0 + 4, 'turn_1')).toMatchObject({ sender, source: 'turn' });
      let saved = JSON.parse(await readFile(file, 'utf8')).goalAssigners;
      expect(saved).toHaveLength(GOAL_ASSIGNER_LIMIT);
      expect(saved[0]).toEqual(live[0]);
      expect(saved.filter((item: { threadId: string }) => item.threadId === thread)
        .map((item: { goalCreatedAt: number }) => item.goalCreatedAt - T0)).toEqual([2, 3, 4]);
      await loaded.stop();
      // Every record a live Goal's: the new Goal is unresolved and nothing is given up.
      const full = Array.from({ length: GOAL_ASSIGNER_LIMIT }, (_, index) => ({ ...live[0]!,
        threadId: threadOf(index) }));
      await writeFile(file, JSON.stringify({ ...state, goalAssigners: full }));
      const crowded = await f.make(null);
      expect(await crowded.bindGoalAssigner(thread, T0 + 5, 'turn_1')).toEqual({ threadId: thread,
        goalCreatedAt: T0 + 5, unrouted: 'ambiguous_assigner' });
      expect(JSON.parse(await readFile(file, 'utf8')).goalAssigners).toEqual(full);
      // A Goal last reported complete may be given up.
      await crowded.noticeGoal(threadOf(7), { sender: full[7]!.sender }, { status: 'complete',
        reason: 'changed_during_turn', createdAt: T0 - 86_400, updatedAt: T0 - 86_000 });
      expect(await crowded.bindGoalAssigner(thread, T0 + 5, 'turn_1')).toMatchObject({ sender });
      saved = JSON.parse(await readFile(file, 'utf8')).goalAssigners;
      expect(saved.some((item: { threadId: string }) => item.threadId === threadOf(7))).toBe(false);
      expect(saved).toHaveLength(GOAL_ASSIGNER_LIMIT);
    } finally { await f.cleanup(); }
  }, 60_000);

  test('a Goal first seen long after its creation is not bound from the current sender', async () => {
    const f = await fixture();
    try {
      const store = await f.make(null);
      await store.watch(thread, 'turn_1', sender, 'handoff_1');
      const late = T0 - GOAL_ASSIGNER_BIND_WINDOW_S - 60;
      expect(await store.bindGoalAssigner(thread, late, 'turn_1')).toEqual({ threadId: thread, goalCreatedAt: late,
        unrouted: 'ambiguous_assigner' });
      // Not recorded: nothing to evict later, and nothing a later sender could inherit.
      expect(JSON.parse(await readFile(path.join(f.root, 'outcome-returns-2.json'), 'utf8')).goalAssigners)
        .toEqual([]);
      // Seen in time, in the turn that created it: bound.
      const fresh = T0 - 60;
      expect(await store.bindGoalAssigner(thread, fresh, 'turn_1')).toMatchObject({ sender, source: 'turn' });
    } finally { await f.cleanup(); }
  });

  test('a notice without a Goal ID never takes the record of a Goal with an ID, even the only one', async () => {
    const f = await fixture();
    try {
      const store = await f.make(null);
      const later = { computer: 'second-host', thread: 'second_thread' };
      await store.watch(thread, 'turn_1', sender, 'handoff_1');
      const id = '11111111-2222-4333-8444-555555555555';
      // G1 is bound with its ID; G2 replaced it in the same second and is seen without one.
      expect(await store.bindGoalAssigner(thread, T0 + 1, 'turn_1', id)).toMatchObject({ sender });
      await store.watch(thread, 'turn_2', later, 'handoff_2');
      const unresolved = { threadId: thread, goalCreatedAt: T0 + 1, unrouted: 'ambiguous_assigner' };
      expect(await store.bindGoalAssigner(thread, T0 + 1, 'turn_2')).toEqual(unresolved);
      expect(store.existingGoalAssigner(thread, T0 + 1)).toEqual(unresolved);
      expect(JSON.parse(await readFile(path.join(f.root, 'outcome-returns-2.json'), 'utf8')).goalAssigners)
        .toHaveLength(1);
    } finally { await f.cleanup(); }
  });

  test('a bound sender without a thread is not a valid assigner record', async () => {
    const f = await fixture();
    try {
      const store = await f.make(null);
      await store.stop();
      const file = path.join(f.root, 'outcome-returns-2.json');
      const state = JSON.parse(await readFile(file, 'utf8'));
      await writeFile(file, JSON.stringify({ ...state, goalAssigners: [{ threadId: thread, goalCreatedAt: 1,
        sender: { computer: 'peer-host' }, source: 'sole_sender' }] }));
      await expect(f.make(null)).rejects.toThrow('Invalid outcome return state');
    } finally { await f.cleanup(); }
  });

  test('a state file without assigner records and with existing Goal notices loads', async () => {
    const f = await fixture();
    try {
      const goal = { status: 'blocked' as const, reason: 'turn_error' as const, createdAt: 1_700_000_000,
        updatedAt: 1_700_000_100 };
      const at = '2026-11-16T00:00:00.000Z';
      await writeFile(path.join(f.root, 'outcome-returns.json'), JSON.stringify({ version: 1, entries: [
        // Written by the earlier release, whose ID did not include the input.
        { id: earlierOutcomeReturnId(thread, 'turn_old'), threadId: thread, turnId: 'turn_old', sender,
          clientUserMessageId: 'handoff_old', status: 'delivered', outcome: 'completed', attempts: 0,
          createdAt: at, updatedAt: at },
        { kind: 'goal', id: goalNoticeId(thread, goal), threadId: thread, sender, goal, status: 'delivered',
          attempts: 0, createdAt: at, updatedAt: at },
      ] }));
      const earlierBytes = await readFile(path.join(f.root, 'outcome-returns.json'), 'utf8');
      const store = await f.make(null);
      // The first start writes the state file with the carried entries, before any change.
      const started = JSON.parse(await readFile(path.join(f.root, 'outcome-returns-2.json'), 'utf8'));
      expect(started.version).toBe(2);
      expect(started.entries).toEqual(JSON.parse(earlierBytes).entries);
      expect(started.goalAssigners).toEqual([]);
      expect(await readFile(path.join(f.root, 'outcome-returns.json'), 'utf8')).toBe(earlierBytes);
      expect(store.lastGoalNotice(thread)).toEqual(goal);
      // The Goal that existed long before is not bound from the thread's senders, and nothing is recorded.
      expect(await store.bindGoalAssigner(thread, goal.createdAt, null)).toEqual({ threadId: thread,
        goalCreatedAt: goal.createdAt, unrouted: 'ambiguous_assigner' });
      // The earlier file is carried over, not rewritten: the release that wrote it can still read it.
      const earlier = JSON.parse(await readFile(path.join(f.root, 'outcome-returns.json'), 'utf8'));
      expect(earlier).toEqual({ version: 1, entries: expect.any(Array) });
      expect(earlier.entries).toHaveLength(2);
      const current = JSON.parse(await readFile(path.join(f.root, 'outcome-returns-2.json'), 'utf8'));
      expect(current.version).toBe(2);
      expect(current.entries).toHaveLength(2);
      expect(current.goalAssigners).toHaveLength(0);
      // The carried input is known under its earlier ID, and the state loads again on the next start.
      expect(await store.watch(thread, 'turn_old', sender, 'handoff_old')).toBe(true);
      await store.stop();
      const again = await f.make(null);
      expect(again.lastGoalNotice(thread)).toEqual(goal);
      await again.stop();
      const reloaded = JSON.parse(await readFile(path.join(f.root, 'outcome-returns-2.json'), 'utf8'));
      expect(reloaded.entries).toEqual(JSON.parse(earlierBytes).entries);
    } finally { await f.cleanup(); }
  });

  test('a full store of the earlier release carries over whole and is never delivered again', async () => {
    const f = await fixture();
    try {
      const at = '2026-11-16T00:00:00.000Z';
      const turns = Array.from({ length: 35 }, (_, index) => {
        const failed = index === 34;
        return { id: earlierOutcomeReturnId(thread, `turn_${index}`), threadId: thread, turnId: `turn_${index}`,
          // One input came from a host without a thread, and its return failed.
          sender: failed ? { computer: 'other-host' } : sender, clientUserMessageId: `handoff_${index}`,
          status: failed ? 'failed' : 'delivered', outcome: 'completed', summary: 'Done.',
          attempts: failed ? 40 : 1, createdAt: at, updatedAt: at };
      });
      const reasons = ['changed_during_turn', 'changed_outside_turn', 'unknown'] as const;
      const goals = Array.from({ length: 11 }, (_, index) => {
        const goal = { status: index % 2 ? 'active' as const : 'blocked' as const, reason: reasons[index % 3]!,
          createdAt: 1_700_000_000, updatedAt: 1_700_000_100 + index,
          ...(index > 0 && { previousStatus: index % 2 ? 'blocked' as const : 'active' as const }) };
        const failed = index < 2;
        return { kind: 'goal', id: goalNoticeId(thread, goal), threadId: thread,
          sender: failed ? { computer: 'other-host' } : sender, goal, status: failed ? 'failed' : 'delivered',
          attempts: failed ? 40 : 1, createdAt: at, updatedAt: at };
      });
      const earlierBytes = JSON.stringify({ version: 1, entries: [...turns, ...goals] });
      await writeFile(path.join(f.root, 'outcome-returns.json'), earlierBytes);
      const store = await f.make(0);
      const file = path.join(f.root, 'outcome-returns-2.json');
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 2, entries: [...turns, ...goals],
        goalAssigners: [] });
      // Settled entries stay settled: nothing is sent for them.
      f.advance(24 * 60 * 60_000);
      await store.deliverDue();
      expect(await f.received()).toEqual([]);
      // The Goal, first seen long after its creation, is not bound from the thread's senders.
      expect(await store.bindGoalAssigner(thread, 1_700_000_000, null)).toEqual({ threadId: thread,
        goalCreatedAt: 1_700_000_000, unrouted: 'ambiguous_assigner' });
      await store.stop();
      const again = await f.make(0);
      expect(again.list()).toHaveLength(46);
      expect(JSON.parse(await readFile(file, 'utf8')).entries).toEqual([...turns, ...goals]);
      expect(await readFile(path.join(f.root, 'outcome-returns.json'), 'utf8')).toBe(earlierBytes);
    } finally { await f.cleanup(); }
  });

  test('an unrouted Goal notice is stored typed, never delivered, and dropped first when the store is full', async () => {
    const f = await fixture();
    try {
      const store = await f.make(3);
      const goal = { status: 'paused' as const, reason: 'changed_outside_turn' as const, createdAt: 1, updatedAt: 2 };
      expect(await store.noticeGoal(thread, { unrouted: 'ambiguous_assigner' }, goal)).toBe(true);
      expect(await store.noticeGoal(thread, { unrouted: 'ambiguous_assigner' }, goal)).toBe(true);
      await store.deliverDue();
      expect(await f.received()).toEqual([]);
      expect(store.list()).toEqual([{ kind: 'goal', id: goalNoticeId(thread, goal), threadId: thread, goal,
        unrouted: 'ambiguous_assigner', status: 'unrouted', attempts: 0, nextAttemptAt: undefined,
        updatedAt: expect.any(String) }]);
      expect(store.lastGoalNotice(thread)).toEqual(goal);
      await store.stop();
      const restarted = await f.make(null);
      expect(restarted.list()).toHaveLength(1);
      for (let index = 1; index < OUTCOME_RETURN_LIMIT; index++) {
        await restarted.watch(thread, `turn_${index}`, sender, `handoff_${index}`);
      }
      // The unrouted entry makes room; undelivered watches do not.
      expect(await restarted.watch(thread, 'turn_last', sender, 'handoff_last')).toBe(true);
      expect(restarted.list().some(entry => 'kind' in entry)).toBe(false);
    } finally { await f.cleanup(); }
  }, 60_000);

  test('the transient notice of a pending resume and the block\'s final notice are both delivered', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const transient = { status: 'blocked' as const, previousStatus: 'active' as const,
        reason: 'capacity_retry_pending' as const, createdAt: 1_700_000_000, updatedAt: 1_700_000_100,
        goalId: '11111111-2222-4333-8444-555555555555', missionRevision: 0, lifecycleRevision: 3 };
      const final = { ...transient, reason: 'model_capacity_exhausted' as const };
      expect(await store.noticeGoal(thread, { sender }, transient)).toBe(true);
      expect(await store.noticeGoal(thread, { sender }, final)).toBe(true);
      await store.deliverDue();
      const received = await f.received() as Array<{ id: string; goal: unknown; summary: string }>;
      expect(received.map(payload => payload.goal)).toEqual([transient, final]);
      expect(received[0]!.id).not.toBe(received[1]!.id);
      expect(received[0]!.summary).toBe(`Goal on thread ${thread} is blocked (status blocked, previously active; ` +
        'reason capacity_retry_pending; goal 11111111-2222-4333-8444-555555555555, mission revision 0, ' +
        'lifecycle revision 3).');
      await store.stop();
      // Both reload and validate.
      expect((await f.make(null)).list()).toHaveLength(2);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('two senders whose inputs steered one turn each get their own return', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const other = { computer: 'second-host' };
      expect(await store.watch(thread, 'turn_shared', sender, 'handoff_first', 'wake_first')).toBe(true);
      expect(await store.watch(thread, 'turn_shared', other, 'handoff_second', 'wake_second')).toBe(true);
      // A repeat of either input is idempotent.
      expect(await store.watch(thread, 'turn_shared', other, 'handoff_second', 'wake_second')).toBe(true);
      expect(store.list()).toHaveLength(2);
      await store.turnEnded(thread, 'turn_shared', 'completed', 'Both handled.', [
        userItem('wake_first'), userItem('wake_second'), agentItem('Both handled.')]);
      await store.deliverDue();
      const all = await f.received() as Array<Record<string, unknown>>;
      // The first input's part holds no reply: its sender also gets the one unanswered notice.
      expect(all.filter(payload => payload.kind === 'unanswered').map(payload => payload.returnId))
        .toEqual([outcomeReturnId(thread, 'turn_shared', 'handoff_first')]);
      const received = all.filter(payload => payload.kind === 'turn');
      expect(received.map(payload => [payload.id, payload.to, payload.clientUserMessageId])).toEqual([
        [outcomeReturnId(thread, 'turn_shared', 'handoff_first'), sender, 'handoff_first'],
        [outcomeReturnId(thread, 'turn_shared', 'handoff_second'), other, 'handoff_second'],
      ]);
      // The first input was not answered separately; the reply that followed the second is its own.
      expect(received.map(payload => [payload.admission, payload.reply, payload.summary])).toEqual([
        ['started', 'no_separate_reply', NO_SEPARATE_REPLY_SUMMARY],
        ['steered', 'own_reply', 'Both handled.']]);
      // A sender joining after the turn ended still gets the outcome; a delivery never does.
      expect(await store.watch(thread, 'turn_shared', { computer: 'third-host' }, 'handoff_third', 'wake_third'))
        .toBe(true);
      expect(await store.watch(thread, 'turn_shared', other, 'outcome-abc')).toBe(true);
      expect(store.list().map(entry => entry.status)).toEqual(['delivered', 'delivered', 'pending']);
      expect(store.list()[0]).toMatchObject({ result: 'closed_unanswered', notice: { status: 'delivered' } });
      await store.stop();
      // Both kinds of entry reload and validate after a restart.
      const restarted = await f.make(null);
      expect(restarted.list()).toHaveLength(3);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a watch recorded after startup for a turn that already ended resolves at once', async () => {
    const f = await fixture();
    try {
      const reads: string[] = [];
      const store = await f.make(null, { readTurn: async (_thread, turnId) => {
        reads.push(turnId);
        return turnId === 'turn_over' ? { outcome: 'interrupted', summary: 'Ended while unobserved.',
          items: [userItem('wake_late'), agentItem('Ended while unobserved.')] } : null;
      } });
      expect(reads).toEqual([]);
      await store.watch(thread, 'turn_over', sender, 'handoff_late', 'wake_late');
      await store.watch(thread, 'turn_running', sender, 'handoff_live', 'wake_live');
      expect(reads).toEqual(['turn_over', 'turn_running']);
      expect(store.list().map(entry => [entry.turnId, entry.status, entry.outcome, entry.reply])).toEqual([
        ['turn_over', 'pending', 'interrupted', 'own_reply'], ['turn_running', 'watching', undefined, undefined]]);
      // A repeated watch reads nothing again.
      await store.watch(thread, 'turn_running', sender, 'handoff_live', 'wake_live');
      expect(reads).toHaveLength(2);
    } finally { await f.cleanup(); }
  });

  test('replayed bound refusal is one notice per immutable Goal revision, but new transitions remain distinct', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const goalId = '11111111-2222-4333-8444-555555555555';
      const base = { status: 'blocked' as const, reason: 'resume_bound_reached' as const,
        createdAt: 1_700_000_000, updatedAt: 1_700_000_500, goalId,
        missionRevision: 2, lifecycleRevision: 4 };
      const first = { ...base, inputId: '1'.repeat(64) };
      const second = { ...base, inputId: '2'.repeat(64) };
      const revised = { ...base, lifecycleRevision: 5, inputId: '4'.repeat(64) };
      const replacement = { ...base, goalId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        inputId: '6'.repeat(64) };
      const uncertain = { ...base, reason: 'resume_result_unconfirmed' as const, inputId: '5'.repeat(64) };
      const resumed = { ...base, status: 'active' as const, previousStatus: 'blocked' as const,
        reason: 'resumed_on_input' as const, inputId: '3'.repeat(64) };
      expect(await store.noticeGoal(thread, { unrouted: 'no_assigner' }, first)).toBe(true);
      expect(await store.noticeGoal(thread, { unrouted: 'no_assigner' }, second)).toBe(true);
      expect(await store.noticeGoal(thread, { unrouted: 'no_assigner' }, revised)).toBe(true);
      expect(await store.noticeGoal(thread, { unrouted: 'no_assigner' }, replacement)).toBe(true);
      expect(await store.noticeGoal(thread, { unrouted: 'no_assigner' }, uncertain)).toBe(true);
      expect(await store.noticeGoal(thread, { unrouted: 'no_assigner' }, resumed)).toBe(true);
      expect(store.list().map(entry => [entry.kind, entry.goal?.reason, entry.goal?.lifecycleRevision]))
        .toEqual([['goal', 'resume_bound_reached', 4], ['goal', 'resume_bound_reached', 5],
          ['goal', 'resume_bound_reached', 4],
          ['goal', 'resume_result_unconfirmed', 4], ['goal', 'resumed_on_input', 4]]);
      expect(JSON.stringify(store.list())).not.toContain('unreported project');
      await store.stop();
      expect((await f.make(null)).list()).toHaveLength(5);
    } finally { await f.cleanup(); }
  });

  test('a custody-unknown notice names the input, failure class and attempts, and is stored once', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const goal = { status: 'blocked' as const, reason: 'resume_custody_unknown' as const,
        createdAt: 1_700_000_000, updatedAt: 1_700_000_500, goalId: '11111111-2222-4333-8444-555555555555',
        missionRevision: 2, lifecycleRevision: 4, inputId: '7'.repeat(64),
        custodyFailure: 'read_failed' as const, custodyAttempts: 12 };
      expect(await store.noticeGoal(thread, { sender }, goal)).toBe(true);
      expect(await store.noticeGoal(thread, { sender }, goal)).toBe(true);
      await store.stop();
      const restarted = await f.make(0);
      expect(await restarted.noticeGoal(thread, { sender }, goal)).toBe(true);
      expect(restarted.list().filter(entry => entry.kind === 'goal')).toHaveLength(1);
      expect(goalNoticeSummary(thread, goal)).toBe(`Goal on thread ${thread} was NOT resumed for input ` +
        `${'7'.repeat(64)}: native custody of its turn stayed unknown (read_failed) after 12 attempts; ` +
        'the input itself was delivered (goal 11111111-2222-4333-8444-555555555555, status blocked).');
      // The custody fields belong to this reason only, and it requires them.
      const { custodyFailure: _f, ...withoutFailure } = goal;
      await expect(restarted.noticeGoal(thread, { sender }, withoutFailure)).rejects.toThrow('Invalid Goal notice');
      await expect(restarted.noticeGoal(thread, { sender }, { ...goal, inputId: undefined }))
        .rejects.toThrow('Invalid Goal notice');
      await expect(restarted.noticeGoal(thread, { sender }, { ...goal, reason: 'resume_result_unconfirmed' }))
        .rejects.toThrow('Invalid Goal notice');
      await expect(restarted.noticeGoal(thread, { sender }, { ...goal, custodyFailure: 'other' as never }))
        .rejects.toThrow('Invalid Goal notice');
    } finally { await f.cleanup(); }
  });

  test('a historical per-input bound refusal survives restart without replaying a new notice', async () => {
    const f = await fixture();
    try {
      const goal = { status: 'blocked' as const, reason: 'resume_bound_reached' as const,
        createdAt: 1_700_000_000, updatedAt: 1_700_000_500,
        goalId: '11111111-2222-4333-8444-555555555555', missionRevision: 2,
        lifecycleRevision: 4, inputId: '1'.repeat(64) };
      const store = await f.make(null);
      expect(await store.noticeGoal(thread, { sender }, goal)).toBe(true);
      await store.stop();
      const file = path.join(f.root, 'outcome-returns-2.json');
      const persisted = JSON.parse(await readFile(file, 'utf8'));
      persisted.entries[0].id = createHash('sha256').update(
        `goal:${thread}:${goal.createdAt}:${goal.status}:${goal.updatedAt}:${goal.reason}:${goal.inputId}`)
        .digest('hex');
      await writeFile(file, JSON.stringify(persisted));
      const restarted = await f.make(null);
      expect(restarted.list()).toHaveLength(1);
      expect(await restarted.noticeGoal(thread, { sender }, { ...goal, inputId: '2'.repeat(64) })).toBe(true);
      expect(restarted.list()).toHaveLength(1);
    } finally { await f.cleanup(); }
  });

  test('a bounded revision is delivered once per distinct recipient, even across restart', async () => {
    const f = await fixture();
    try {
      const goal = { status: 'blocked' as const, reason: 'resume_bound_reached' as const,
        createdAt: 1_700_000_000, updatedAt: 1_700_000_500,
        goalId: '11111111-2222-4333-8444-555555555555', missionRevision: 2,
        lifecycleRevision: 4, inputId: '1'.repeat(64) };
      const store = await f.make(null);
      expect(await store.noticeGoal(thread, { sender }, goal, { perRecipient: true })).toBe(true);
      expect(await store.noticeGoal(thread, { sender: secondSender }, { ...goal, inputId: '2'.repeat(64) },
        { perRecipient: true })).toBe(true);
      expect(await store.noticeGoal(thread, { sender }, { ...goal, inputId: '3'.repeat(64) },
        { perRecipient: true })).toBe(true);
      expect(store.list().map(entry => entry.sender)).toEqual([sender, secondSender]);
      await store.stop();
      expect((await f.make(null)).list().map(entry => entry.sender)).toEqual([sender, secondSender]);
    } finally { await f.cleanup(); }
  });

  test('an unrouted bounded revision cannot suppress its first later routed delivery', async () => {
    const f = await fixture();
    try {
      const goal = { status: 'blocked' as const, reason: 'resume_bound_reached' as const,
        createdAt: 1_700_000_000, updatedAt: 1_700_000_500,
        goalId: '11111111-2222-4333-8444-555555555555', missionRevision: 2,
        lifecycleRevision: 4, inputId: '1'.repeat(64) };
      const store = await f.make(null);
      expect(await store.noticeGoal(thread, { unrouted: 'no_assigner' }, goal)).toBe(true);
      expect(await store.noticeGoal(thread, { sender }, { ...goal, inputId: '2'.repeat(64) })).toBe(true);
      expect(store.list().map(entry => entry.status)).toEqual(['unrouted', 'pending']);
      const replacement = { ...goal, goalId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
      expect(await store.noticeGoal(thread, { sender }, replacement)).toBe(true);
      expect(await store.noticeGoal(thread, { unrouted: 'no_assigner' },
        { ...replacement, inputId: '3'.repeat(64) })).toBe(true);
      expect(store.list().map(entry => entry.status)).toEqual(['unrouted', 'pending', 'pending', 'unrouted']);
    } finally { await f.cleanup(); }
  });

  test('a watched turn whose end was missed is read again on the re-check interval, without a restart', async () => {
    const f = await fixture();
    try {
      const reads: string[] = [];
      let ended = false;
      let failing = true;
      const store = await f.make(null, { recheckMs: 20, readTurn: async (_thread, turnId) => {
        reads.push(turnId);
        if (failing) { failing = false; throw new Error('read failed'); }
        return ended ? { outcome: 'completed', summary: 'Ended while unobserved.',
          items: [userItem('wake_missed'), agentItem('Ended while unobserved.')] } : null;
      } });
      // The read when the watch is recorded fails, and no notification ever arrives.
      await store.watch(thread, 'turn_missed', sender, 'handoff_missed', 'wake_missed');
      expect(store.list()[0]).toMatchObject({ status: 'watching' });
      ended = true;
      for (let i = 0; i < 200 && store.list()[0]?.status === 'watching'; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(store.list()[0]).toMatchObject({ status: 'pending', outcome: 'completed', admission: 'started',
        reply: 'own_reply' });
      // A turn no longer watched is not read again.
      const count = reads.length;
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(reads.length).toBe(count);
    } finally { await f.cleanup(); }
  });

  test('a watch whose write failed is not reported recorded by a retry; once written it survives a restart', async () => {
    const f = await fixture();
    try {
      const store = await f.make(null);
      const save = (store as any).save.bind(store);
      let failing = true;
      (store as any).save = async () => { if (failing) throw new Error('disk full'); return save(); };
      await expect(store.watch(thread, 'turn_s', sender, 'handoff_s')).rejects.toThrow('disk full');
      expect(store.list()).toEqual([]);
      // The retry writes it again instead of finding it known.
      await expect(store.watch(thread, 'turn_s', sender, 'handoff_s')).rejects.toThrow('disk full');
      await store.stop();
      // Nothing reached disk, so nothing may have been reported recorded.
      expect((await f.make(null)).list()).toEqual([]);
      const again = await f.make(null);
      expect(await again.watch(thread, 'turn_s', sender, 'handoff_s')).toBe(true);
      await again.stop();
      const restarted = await f.make(null);
      expect(restarted.list().map(entry => [entry.turnId, entry.status])).toEqual([['turn_s', 'watching']]);
    } finally { await f.cleanup(); }
  });

  test('a turn whose read never settles is read once, however many re-checks pass', async () => {
    const f = await fixture();
    try {
      let reads = 0;
      const store = await f.make(null, { recheckMs: 20, readTimeoutMs: 20,
        readTurn: () => { reads++; return new Promise<null>(() => {}); } });
      const started = Date.now();
      expect(await store.watch(thread, 'turn_hung', sender, 'handoff_hung')).toBe(true);
      expect(Date.now() - started).toBeLessThan(5_000);
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(reads).toBe(1);
      expect(store.list()[0]).toMatchObject({ status: 'watching' });
    } finally { await f.cleanup(); }
  });

  test('startup reconciles a watched turn that already ended', async () => {
    const f = await fixture();
    try {
      const first = await f.make(null);
      await first.watch(thread, 'turn_done', sender, 'handoff_6', 'wake_6');
      await first.watch(thread, 'turn_live', sender, 'handoff_7', 'wake_7');
      await first.stop();
      const reads: string[] = [];
      const second = await f.make(null, { readTurn: async (_thread, turnId) => {
        reads.push(turnId);
        return turnId === 'turn_done' ? { outcome: 'completed', summary: 'Finished offline.',
          items: [userItem('wake_6'), agentItem('Finished offline.')] } : null;
      } });
      expect(reads.sort()).toEqual(['turn_done', 'turn_live']);
      expect(second.list().map(entry => [entry.turnId, entry.status, entry.reply]))
        .toEqual([['turn_done', 'pending', 'own_reply'], ['turn_live', 'watching', undefined]]);
    } finally { await f.cleanup(); }
  });
});

describe('outcome of each input of a turn', () => {
  type Payload = Record<string, unknown> & { summary: string };
  const byInput = async (received: () => Promise<unknown[]>) =>
    new Map((await received() as Payload[]).filter(payload => payload.kind === 'turn')
      .map(payload => [payload.clientUserMessageId as string, payload]));

  test('two inputs steered into one turn and answered in order each get only their own answer', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_both', sender, 'handoff_a', 'wake_a');
      await store.watch(thread, 'turn_both', secondSender, 'handoff_b', 'wake_b');
      await store.turnEnded(thread, 'turn_both', 'completed', 'MARKER_BRAVO answer.', [
        userItem('wake_a'), agentItem('MARKER_ALPHA draft.'), agentItem('MARKER_ALPHA answer.'),
        userItem('wake_b'), agentItem('MARKER_BRAVO answer.')]);
      await store.deliverDue();
      const payloads = await byInput(f.received);
      expect(payloads.get('handoff_a')).toMatchObject({ to: sender, outcome: 'completed', admission: 'started',
        reply: 'own_reply', summary: 'MARKER_ALPHA answer.' });
      expect(payloads.get('handoff_b')).toMatchObject({ to: secondSender, outcome: 'completed', admission: 'steered',
        reply: 'own_reply', summary: 'MARKER_BRAVO answer.' });
      // Nothing of one input's part of the turn reaches the other's outcome.
      expect(JSON.stringify(payloads.get('handoff_a'))).not.toContain('MARKER_BRAVO');
      expect(JSON.stringify(payloads.get('handoff_b'))).not.toContain('MARKER_ALPHA');
      expect(store.list().map(entry => [entry.admission, entry.reply]))
        .toEqual([['started', 'own_reply'], ['steered', 'own_reply']]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a saved read earlier than the turn\'s final text does not end the watch as unanswered', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_lagging', sender, 'handoff_a', 'wake_a');
      // The live notification carries the final text; it has no items.
      await store.turnEnded(thread, 'turn_lagging', 'completed', 'MARKER_FINAL answer.');
      // A saved read that does not hold the final assistant item yet.
      await store.turnEnded(thread, 'turn_lagging', 'completed', '', [userItem('wake_a')]);
      expect(store.list().map(entry => entry.status)).toEqual(['watching']);
      // The next read holds it: the input gets its own answer.
      await store.turnEnded(thread, 'turn_lagging', 'completed', 'MARKER_FINAL answer.',
        [userItem('wake_a'), agentItem('MARKER_FINAL answer.')]);
      await store.deliverDue();
      expect((await byInput(f.received)).get('handoff_a')).toMatchObject({ admission: 'started',
        reply: 'own_reply', summary: 'MARKER_FINAL answer.' });
      // A read that keeps disagreeing is accepted after a bounded number of tries.
      await store.watch(thread, 'turn_differs', sender, 'handoff_b', 'wake_b');
      await store.turnEnded(thread, 'turn_differs', 'completed', 'MARKER_LIVE text.');
      for (let read = 0; read < 3; read++) {
        await store.turnEnded(thread, 'turn_differs', 'completed', '', [userItem('wake_b')]);
        expect(store.list().find(entry => entry.turnId === 'turn_differs')?.status).toBe('watching');
      }
      await store.turnEnded(thread, 'turn_differs', 'completed', '', [userItem('wake_b')]);
      await store.deliverDue();
      expect((await byInput(f.received)).get('handoff_b')).toMatchObject({ reply: 'no_separate_reply',
        summary: NO_SEPARATE_REPLY_SUMMARY });
    } finally { await f.cleanup(); }
  }, 30_000);

  test('an input the agent did not answer separately says so instead of taking the next answer', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_one_answer', sender, 'handoff_a', 'wake_a');
      await store.watch(thread, 'turn_one_answer', secondSender, 'handoff_b', 'wake_b');
      await store.turnEnded(thread, 'turn_one_answer', 'completed', 'MARKER_BRAVO answer.', [
        userItem('wake_a'), userItem('wake_b'), agentItem('MARKER_BRAVO answer.')]);
      await store.deliverDue();
      const payloads = await byInput(f.received);
      expect(payloads.get('handoff_a')).toMatchObject({ admission: 'started', reply: 'no_separate_reply',
        summary: NO_SEPARATE_REPLY_SUMMARY });
      expect(payloads.get('handoff_b')).toMatchObject({ admission: 'steered', reply: 'own_reply',
        summary: 'MARKER_BRAVO answer.' });
      expect(JSON.stringify(payloads.get('handoff_a'))).not.toContain('MARKER_BRAVO');
      // The last input of a turn that ended without answering it says the same.
      await store.watch(thread, 'turn_unanswered', sender, 'handoff_c', 'wake_c');
      await store.turnEnded(thread, 'turn_unanswered', 'interrupted', 'MARKER_LOCAL answer.', [
        userItem('local_input'), agentItem('MARKER_LOCAL answer.'), userItem('wake_c')]);
      await store.deliverDue();
      const late = (await byInput(f.received)).get('handoff_c');
      expect(late).toMatchObject({ outcome: 'interrupted', admission: 'steered', reply: 'no_separate_reply',
        summary: NO_SEPARATE_REPLY_SUMMARY });
      expect(JSON.stringify(late)).not.toContain('MARKER_LOCAL');
    } finally { await f.cleanup(); }
  }, 30_000);

  test('an entry without an input id is resolved as unknown from a notification, without any text of the turn', async () => {
    const f = await fixture();
    try {
      const reads: string[] = [];
      const store = await f.make(0, { readTurn: async (_thread, turnId) => { reads.push(turnId); return null; } });
      await store.watch(thread, 'turn_mixed', sender, 'handoff_x');
      expect(reads).toEqual(['turn_mixed']);
      // The live notification carries only the final text, which answered an input nobody watches.
      await store.turnEnded(thread, 'turn_mixed', 'completed', 'MARKER_LOCAL answer.');
      // Nothing in the turn's items could identify the entry, so they are not read for it.
      expect(reads).toEqual(['turn_mixed']);
      expect(store.list()).toEqual([expect.objectContaining({ status: 'pending', outcome: 'completed',
        admission: 'unknown', reply: 'unknown' })]);
      // A later read of the saved items does not change it.
      await store.turnEnded(thread, 'turn_mixed', 'completed', 'MARKER_LOCAL answer.', [
        userItem('local_input'), agentItem('MARKER_LOCAL answer.'), userItem('other')]);
      expect(store.list()).toEqual([expect.objectContaining({ status: 'pending', outcome: 'completed',
        admission: 'unknown', reply: 'unknown' })]);
      await store.deliverDue();
      const payloads = await f.received();
      expect(payloads).toEqual([{ version: 1, kind: 'turn', id: outcomeReturnId(thread, 'turn_mixed', 'handoff_x'),
        to: sender, from: { threadId: thread, turnId: 'turn_mixed' }, clientUserMessageId: 'handoff_x',
        outcome: 'completed', admission: 'unknown', reply: 'unknown', summary: UNKNOWN_REPLY_SUMMARY }]);
      expect(JSON.stringify(payloads)).not.toContain('MARKER_LOCAL');
    } finally { await f.cleanup(); }
  }, 30_000);

  test('an entry without an input id never takes the final text of a turn with a single input', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_alone', sender, 'handoff_x');
      // The saved items hold one input, which may be another one than this entry's.
      await store.turnEnded(thread, 'turn_alone', 'interrupted', 'MARKER_LOCAL answer.', [
        userItem('local_input'), agentItem('MARKER_LOCAL answer.')]);
      expect(store.list()).toEqual([expect.objectContaining({ status: 'pending', outcome: 'interrupted',
        admission: 'unknown', reply: 'unknown' })]);
      await store.deliverDue();
      const payloads = await f.received();
      expect(payloads).toEqual([{ version: 1, kind: 'turn',
        id: outcomeReturnId(thread, 'turn_alone', 'handoff_x'), to: sender,
        from: { threadId: thread, turnId: 'turn_alone' }, clientUserMessageId: 'handoff_x',
        outcome: 'interrupted', admission: 'unknown', reply: 'unknown', summary: UNKNOWN_REPLY_SUMMARY }]);
      expect(JSON.stringify(payloads)).not.toContain('MARKER_LOCAL');
      // Recorded after the turn ended, such an entry is resolved the same way.
      await store.watch(thread, 'turn_alone', secondSender, 'handoff_y');
      expect(store.list()[1]).toMatchObject({ status: 'pending', outcome: 'interrupted', admission: 'unknown',
        reply: 'unknown' });
      await store.deliverDue();
      const later = await f.received();
      expect(later[1]).toEqual({ version: 1, kind: 'turn', id: outcomeReturnId(thread, 'turn_alone', 'handoff_y'),
        to: secondSender, from: { threadId: thread, turnId: 'turn_alone' }, clientUserMessageId: 'handoff_y',
        outcome: 'interrupted', admission: 'unknown', reply: 'unknown', summary: UNKNOWN_REPLY_SUMMARY });
      expect(JSON.stringify(later)).not.toContain('MARKER_LOCAL');
    } finally { await f.cleanup(); }
  }, 30_000);

  test('an entry without an input id never receives the text of a turn that holds another input', async () => {
    const f = await fixture();
    try {
      const file = path.join(f.root, 'outcome-returns-2.json');
      const id = outcomeReturnId(thread, 'turn_private', 'handoff_x');
      const expected = { version: 1, kind: 'turn', id, to: sender,
        from: { threadId: thread, turnId: 'turn_private' }, clientUserMessageId: 'handoff_x',
        outcome: 'completed', admission: 'unknown', reply: 'unknown', summary: UNKNOWN_REPLY_SUMMARY };
      const noMarkers = async (store: OutcomeReturns) => {
        const seen = JSON.stringify(store.list()) + await readFile(file, 'utf8') + JSON.stringify(await f.received());
        expect(seen).not.toContain('MARKER_PRIVATE');
        expect(seen).not.toContain('MARKER_LIVE');
      };
      const store = await f.make(0);
      await store.watch(thread, 'turn_private', sender, 'handoff_x');
      await noMarkers(store);
      await store.turnEnded(thread, 'turn_private', 'completed', 'MARKER_LIVE final.');
      expect(store.list()).toEqual([expect.objectContaining({ id, status: 'pending', outcome: 'completed',
        admission: 'unknown', reply: 'unknown' })]);
      await noMarkers(store);
      for (let read = 0; read < 4; read++) {
        await store.turnEnded(thread, 'turn_private', 'completed', 'MARKER_PRIVATE answer.',
          [userItem('local_only'), agentItem('MARKER_PRIVATE answer.')]);
        expect(store.list()).toEqual([expect.objectContaining({ id, status: 'pending', outcome: 'completed',
          admission: 'unknown', reply: 'unknown' })]);
        await noMarkers(store);
      }
      await store.deliverDue();
      expect(await f.received()).toEqual([expected]);
      expect(store.list()).toEqual([expect.objectContaining({ id, status: 'delivered', reply: 'unknown' })]);
      await noMarkers(store);
      await store.stop();
      const restarted = await f.make(0);
      await restarted.deliverDue();
      expect(await f.received()).toEqual([expected]);
      expect(restarted.list()).toEqual([expect.objectContaining({ id, status: 'delivered', admission: 'unknown',
        reply: 'unknown' })]);
      await noMarkers(restarted);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('an outcome already pending before the change is delivered unchanged', async () => {
    const f = await fixture();
    try {
      const at = '2026-11-16T00:00:00.000Z';
      const id = outcomeReturnId(thread, 'turn_before', 'handoff_before');
      await writeFile(path.join(f.root, 'outcome-returns-2.json'), JSON.stringify({ version: 2, entries: [
        { id, threadId: thread, turnId: 'turn_before', sender, clientUserMessageId: 'handoff_before',
          status: 'pending', outcome: 'interrupted', summary: 'Resolved before.', attempts: 0, nextAttemptAt: at,
          createdAt: at, updatedAt: at }], goalAssigners: [] }));
      const store = await f.make(0);
      expect(store.list()).toEqual([expect.objectContaining({ id, status: 'pending', outcome: 'interrupted',
        admission: undefined, reply: undefined })]);
      // A later report of the same turn does not touch an entry that is no longer watching.
      await store.turnEnded(thread, 'turn_before', 'completed', 'MARKER_NEW answer.', [
        userItem('a'), userItem('b'), agentItem('MARKER_NEW answer.')]);
      await store.deliverDue();
      expect(await f.received()).toEqual([{ version: 1, kind: 'turn', id, to: sender,
        from: { threadId: thread, turnId: 'turn_before' }, clientUserMessageId: 'handoff_before',
        outcome: 'interrupted', admission: 'unknown', reply: 'turn_reply', summary: 'Resolved before.' }]);
      expect(store.list()).toEqual([expect.objectContaining({ id, status: 'delivered', outcome: 'interrupted' })]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a single input that started its own turn gets the turn\'s final answer, as before', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_single', sender, 'handoff_single', 'wake_single');
      await store.turnEnded(thread, 'turn_single', 'completed', 'All done.', [
        userItem('wake_single'), agentItem('Working on it.'), { type: 'commandExecution', id: 'cmd_1' },
        agentItem('All done.')]);
      await store.deliverDue();
      expect(await f.received()).toEqual([{ version: 1, kind: 'turn',
        id: outcomeReturnId(thread, 'turn_single', 'handoff_single'), to: sender,
        from: { threadId: thread, turnId: 'turn_single' }, clientUserMessageId: 'handoff_single',
        outcome: 'completed', admission: 'started', reply: 'own_reply', summary: 'All done.' }]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('an input whose item is not in its turn gets an explicit unknown outcome, never the final text', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_missing', sender, 'handoff_missing', 'wake_missing');
      await store.turnEnded(thread, 'turn_missing', 'completed', 'MARKER_OTHER answer.', [
        userItem('wake_other'), agentItem('MARKER_OTHER answer.')]);
      // The same ID twice is not trusted either.
      await store.watch(thread, 'turn_twice', sender, 'handoff_twice', 'wake_twice');
      await store.turnEnded(thread, 'turn_twice', 'completed', 'MARKER_TWICE answer.', [
        userItem('wake_twice'), agentItem('MARKER_TWICE first.'), userItem('wake_twice'),
        agentItem('MARKER_TWICE answer.')]);
      await store.deliverDue();
      const payloads = await byInput(f.received);
      for (const id of ['handoff_missing', 'handoff_twice']) {
        expect(payloads.get(id)).toMatchObject({ outcome: 'completed', admission: 'unknown', reply: 'unknown',
          summary: UNKNOWN_REPLY_SUMMARY });
      }
      expect(JSON.stringify([...payloads.values()])).not.toMatch(/MARKER_/);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a turn reported without its items is read once for them before its outcome is set', async () => {
    const f = await fixture();
    try {
      let ended = false;
      const reads: string[] = [];
      const store = await f.make(0, { readTurn: async (_thread, turnId) => {
        reads.push(turnId);
        return ended ? { outcome: 'completed', summary: 'MARKER_BRAVO answer.', items: [
          userItem('wake_a'), agentItem('MARKER_ALPHA answer.'), userItem('wake_b'),
          agentItem('MARKER_BRAVO answer.')] } : null;
      } });
      await store.watch(thread, 'turn_live', sender, 'handoff_a', 'wake_a');
      await store.watch(thread, 'turn_live', secondSender, 'handoff_b', 'wake_b');
      expect(reads).toEqual(['turn_live', 'turn_live']);
      ended = true;
      // The live notification carries only the turn's final text.
      await store.turnEnded(thread, 'turn_live', 'completed', 'MARKER_BRAVO answer.');
      expect(reads).toHaveLength(3);
      // A later watch of the ended turn uses the items already read.
      await store.watch(thread, 'turn_live', { computer: 'third-host' }, 'handoff_c', 'wake_c');
      expect(reads).toHaveLength(3);
      await store.deliverDue();
      const payloads = await byInput(f.received);
      expect(payloads.get('handoff_a')).toMatchObject({ admission: 'started', summary: 'MARKER_ALPHA answer.' });
      expect(payloads.get('handoff_b')).toMatchObject({ admission: 'steered', summary: 'MARKER_BRAVO answer.' });
      expect(payloads.get('handoff_c')).toMatchObject({ admission: 'unknown', reply: 'unknown',
        summary: UNKNOWN_REPLY_SUMMARY });
      // Without a successful read the watch stays watching rather than taking the final text.
      ended = false;
      await store.watch(thread, 'turn_unread', sender, 'handoff_d', 'wake_d');
      await store.turnEnded(thread, 'turn_unread', 'completed', 'MARKER_FINAL answer.');
      expect(store.list().find(entry => entry.turnId === 'turn_unread')).toMatchObject({ status: 'watching' });
    } finally { await f.cleanup(); }
  }, 30_000);

  test('entries stored before inputs had their own outcome still load and never borrow another answer', async () => {
    const f = await fixture();
    try {
      const at = '2026-11-16T00:00:00.000Z';
      const stored = (turnId: string, clientUserMessageId: string, extra: Record<string, unknown> = {}) => ({
        id: outcomeReturnId(thread, turnId, clientUserMessageId), threadId: thread, turnId, sender,
        clientUserMessageId, status: 'watching', attempts: 0, createdAt: at, updatedAt: at, ...extra });
      const entries = [
        stored('turn_old_single', 'handoff_single'),
        stored('turn_old_shared', 'handoff_first'),
        stored('turn_old_shared', 'handoff_second'),
        stored('turn_old_pending', 'handoff_pending', { status: 'pending', outcome: 'completed',
          summary: 'Resolved earlier.', nextAttemptAt: at }),
      ];
      await writeFile(path.join(f.root, 'outcome-returns-2.json'),
        JSON.stringify({ version: 2, entries, goalAssigners: [] }));
      const store = await f.make(0);
      expect(store.list().map(entry => [entry.turnId, entry.status, entry.admission])).toEqual([
        ['turn_old_single', 'watching', undefined], ['turn_old_shared', 'watching', undefined],
        ['turn_old_shared', 'watching', undefined], ['turn_old_pending', 'pending', undefined]]);
      await store.turnEnded(thread, 'turn_old_single', 'completed', 'MARKER_SINGLE answer.', [
        userItem('wake_unrecorded'), agentItem('MARKER_SINGLE answer.')]);
      await store.turnEnded(thread, 'turn_old_shared', 'completed', 'MARKER_SHARED answer.', [
        userItem('wake_first'), agentItem('MARKER_FIRST answer.'), userItem('wake_second'),
        agentItem('MARKER_SHARED answer.')]);
      await store.deliverDue();
      const payloads = await byInput(f.received);
      // Without an item ID no entry can be matched to its input, whether its turn holds one input or several.
      for (const id of ['handoff_single', 'handoff_second']) {
        expect(payloads.get(id)).toMatchObject({ outcome: 'completed', admission: 'unknown', reply: 'unknown' });
        // A grouped return opens with its fixed sentence, then the input's own summary.
        expect((payloads.get(id)!.summary as string).endsWith(UNKNOWN_REPLY_SUMMARY)).toBe(true);
        expect(JSON.stringify(payloads.get(id))).not.toMatch(/MARKER_/);
      }
      // The same sender's earlier input of that turn is named in the later return, not sent on its own.
      expect(payloads.has('handoff_first')).toBe(false);
      expect(payloads.get('handoff_second')).toMatchObject({ coalesced: { count: 2,
        actionable: [{ clientUserMessageId: 'handoff_first', result: 'unknown' }] } });
      expect(store.list()[1]).toMatchObject({ status: 'delivered', reply: 'unknown',
        coalescedInto: outcomeReturnId(thread, 'turn_old_shared', 'handoff_second') });
      // An entry resolved earlier is delivered with the text it was given then.
      expect(payloads.get('handoff_pending')).toMatchObject({ admission: 'unknown', reply: 'turn_reply',
        summary: 'Resolved earlier.' });
      await store.stop();
      // The resolved entries reload with their new fields.
      const restarted = await f.make(null);
      expect(restarted.list().map(entry => entry.reply))
        .toEqual(['unknown', 'unknown', 'unknown', undefined]);
    } finally { await f.cleanup(); }
  }, 30_000);
});

describe('result of an assigned turn', () => {
  type Payload = Record<string, unknown>;
  const ofKind = async (received: () => Promise<unknown[]>, kind: string) =>
    (await received() as Payload[]).filter(payload => payload.kind === kind);

  test('a turn whose input has its own reply is delivered and gives no notice', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_answered', sender, 'handoff_answered', 'wake_answered');
      await store.turnEnded(thread, 'turn_answered', 'completed', 'Result attached.',
        [userItem('wake_answered'), agentItem('Result attached.')]);
      await store.deliverDue();
      expect(store.list()).toEqual([expect.objectContaining({ status: 'delivered', outcome: 'completed',
        reply: 'own_reply', result: 'delivered' })]);
      expect(await ofKind(f.received, 'unanswered')).toEqual([]);
      // The return itself is sent exactly as before.
      expect(await f.received()).toEqual([{ version: 1, kind: 'turn',
        id: outcomeReturnId(thread, 'turn_answered', 'handoff_answered'), to: sender,
        from: { threadId: thread, turnId: 'turn_answered' }, clientUserMessageId: 'handoff_answered',
        outcome: 'completed', admission: 'started', reply: 'own_reply', summary: 'Result attached.' }]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a closed turn without a reply gives exactly one notice, and a restart gives none again', async () => {
    const f = await fixture();
    try {
      const first = await f.make(null);
      await first.watch(thread, 'turn_closed', sender, 'handoff_closed', 'wake_closed');
      const items = [userItem('wake_closed'), { type: 'commandExecution', id: 'cmd_1', aggregatedOutput: 'ok' }];
      await first.turnEnded(thread, 'turn_closed', 'completed', '', items);
      // The same end observed again changes nothing.
      await first.turnEnded(thread, 'turn_closed', 'completed', '', items);
      const returnId = outcomeReturnId(thread, 'turn_closed', 'handoff_closed');
      expect(first.list()).toEqual([expect.objectContaining({ id: returnId, status: 'pending',
        reply: 'no_separate_reply', result: 'closed_unanswered',
        notice: expect.objectContaining({ status: 'pending', attempts: 0 }) })]);
      await first.stop();
      // Pending across a restart, then delivered once.
      const second = await f.make(0);
      await second.deliverDue();
      const notices = await ofKind(f.received, 'unanswered');
      const summary = unansweredNoticeSummary({ returnId, threadId: thread, turnId: 'turn_closed',
        clientUserMessageId: 'handoff_closed', outcome: 'completed' });
      expect(notices).toEqual([{ version: 1, kind: 'unanswered', id: unansweredNoticeId(returnId), returnId,
        to: sender, from: { threadId: thread, turnId: 'turn_closed' }, clientUserMessageId: 'handoff_closed',
        outcome: 'completed', summary }]);
      for (const part of [returnId, thread, 'turn_closed', 'closed without an answer to the assignment',
        'reconcile this specific outstanding result']) expect(summary).toContain(part);
      // The return is still sent, unchanged, and never as delivered.
      expect(await ofKind(f.received, 'turn')).toEqual([expect.objectContaining({ id: returnId,
        outcome: 'completed', reply: 'no_separate_reply', summary: NO_SEPARATE_REPLY_SUMMARY })]);
      await second.turnEnded(thread, 'turn_closed', 'completed', '', items);
      await second.stop();
      const third = await f.make(0);
      await third.turnEnded(thread, 'turn_closed', 'completed', '', items);
      await third.deliverDue();
      expect(await f.received()).toHaveLength(2);
      expect(third.list()).toEqual([expect.objectContaining({ status: 'delivered', result: 'closed_unanswered',
        notice: expect.objectContaining({ status: 'delivered' }) })]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('an interrupted turn with no reply is closed_unanswered', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_interrupted', sender, 'handoff_interrupted', 'wake_interrupted');
      await store.turnEnded(thread, 'turn_interrupted', 'interrupted', '', [userItem('wake_interrupted')]);
      await store.deliverDue();
      expect(store.list()[0]).toMatchObject({ outcome: 'interrupted', result: 'closed_unanswered' });
      expect(await ofKind(f.received, 'unanswered')).toEqual([expect.objectContaining({
        returnId: outcomeReturnId(thread, 'turn_interrupted', 'handoff_interrupted'), outcome: 'interrupted' })]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('usage-limited and failed returns are unchanged and give no notice', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_limited', sender, 'handoff_limited', 'wake_limited');
      await store.watch(thread, 'turn_failed', sender, 'handoff_failed', 'wake_failed');
      await store.turnEnded(thread, 'turn_limited', 'failed', '', [userItem('wake_limited')], 'usageLimited');
      await store.turnEnded(thread, 'turn_failed', 'failed', '', [userItem('wake_failed')]);
      await store.deliverDue();
      expect(store.list().map(entry => [entry.outcome, 'result' in entry && entry.result]))
        .toEqual([['usageLimited', 'usage_limited'], ['failed', 'failed']]);
      expect(await ofKind(f.received, 'unanswered')).toEqual([]);
      expect(await f.received()).toEqual([
        { version: 1, kind: 'turn', id: outcomeReturnId(thread, 'turn_limited', 'handoff_limited'), to: sender,
          from: { threadId: thread, turnId: 'turn_limited' }, clientUserMessageId: 'handoff_limited',
          outcome: 'usageLimited', admission: 'started', reply: 'no_separate_reply', summary: NO_SEPARATE_REPLY_SUMMARY },
        { version: 1, kind: 'turn', id: outcomeReturnId(thread, 'turn_failed', 'handoff_failed'), to: sender,
          from: { threadId: thread, turnId: 'turn_failed' }, clientUserMessageId: 'handoff_failed',
          outcome: 'failed', admission: 'started', reply: 'no_separate_reply', summary: NO_SEPARATE_REPLY_SUMMARY }]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('the result follows item structure only, never message text', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_says_done', sender, 'handoff_says_done', 'wake_says_done');
      await store.watch(thread, 'turn_says_not', sender, 'handoff_says_not', 'wake_says_not');
      // Text saying "done" everywhere except in an assistant message after the input.
      await store.turnEnded(thread, 'turn_says_done', 'completed', 'done', [
        userItem('local_before'), agentItem('done'), userItem('wake_says_done'),
        { type: 'reasoning', id: 'reasoning_1', summary: ['done'], content: ['done'] },
        { type: 'commandExecution', id: 'cmd_done', command: 'echo done', aggregatedOutput: 'done' }]);
      // An assistant message after the input counts, whatever it says.
      await store.turnEnded(thread, 'turn_says_not', 'completed', 'not answered', [
        userItem('wake_says_not'), agentItem('not answered')]);
      expect(store.list().filter(entry => !('kind' in entry && entry.kind)).map(entry => [entry.turnId,
        'result' in entry && entry.result])).toEqual([['turn_says_done', 'closed_unanswered'],
        ['turn_says_not', 'delivered']]);
      await store.deliverDue();
      expect((await ofKind(f.received, 'unanswered')).map(payload => payload.clientUserMessageId))
        .toEqual(['handoff_says_done']);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a created first turn without an assistant message gives one notice; with one, none', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watchCreated(thread, 'created_silent', sender, 'create_silent');
      await store.watchCreated(thread, 'created_answered', sender, 'create_answered');
      await store.turnEnded(thread, 'created_silent', 'completed', '', [userItem('create_silent')]);
      await store.turnEnded(thread, 'created_answered', 'completed', 'Ready.',
        [userItem('create_answered'), { type: 'agentMessage', id: 'native_ready', text: 'Ready.' }]);
      await store.deliverDue();
      expect(store.list().filter(entry => 'origin' in entry).map(entry => 'result' in entry && entry.result))
        .toEqual(['closed_unanswered', 'delivered']);
      const silentId = createdTurnReturnId(thread, 'created_silent', 'create_silent');
      expect(await ofKind(f.received, 'unanswered')).toEqual([expect.objectContaining({
        id: unansweredNoticeId(silentId), returnId: silentId, to: sender,
        from: { threadId: thread, turnId: 'created_silent' }, clientUserMessageId: 'create_silent' })]);
      // A reply to a later steered input never answers the creating input.
      await store.watchCreated(thread, 'created_steered', sender, 'create_steered');
      await store.turnEnded(thread, 'created_steered', 'completed', 'Steer answered.', [
        userItem('create_steered'), userItem('local_steer'),
        { type: 'agentMessage', id: 'native_steer', text: 'Steer answered.' }]);
      await store.deliverDue();
      const steeredId = createdTurnReturnId(thread, 'created_steered', 'create_steered');
      expect(store.list().find(entry => entry.id === steeredId)).toMatchObject({ result: 'closed_unanswered' });
      expect((await ofKind(f.received, 'unanswered')).map(payload => payload.returnId))
        .toEqual([silentId, steeredId]);
      // Created-turn payloads themselves are unchanged.
      expect(await ofKind(f.received, 'created_turn')).toHaveLength(3);
      expect(JSON.stringify(await ofKind(f.received, 'created_turn'))).not.toContain('result');
    } finally { await f.cleanup(); }
  }, 30_000);
});

describe('unanswered notice in a full store', () => {
  test('a closed_unanswered return in a store full of undelivered entries keeps its one notice', async () => {
    const f = await fixture();
    try {
      const first = await f.make(null);
      // The store is full: every slot is undelivered, so nothing can be dropped.
      for (let index = 0; index < OUTCOME_RETURN_LIMIT - 1; index++) {
        expect(await first.watch(thread, `turn_fill_${index}`, secondSender, `handoff_fill_${index}`,
          `wake_fill_${index}`)).toBe(true);
      }
      expect(await first.watch(thread, 'turn_full', sender, 'handoff_full', 'wake_full')).toBe(true);
      expect(first.list()).toHaveLength(OUTCOME_RETURN_LIMIT);
      await first.turnEnded(thread, 'turn_full', 'completed', '', [userItem('wake_full')]);
      const returnId = outcomeReturnId(thread, 'turn_full', 'handoff_full');
      const owed = () => first.list().find(entry => entry.id === returnId);
      expect(owed()).toMatchObject({ result: 'closed_unanswered', notice: { status: 'pending' } });
      await first.stop();
      // It survives a restart and is delivered once a command runs.
      const second = await f.make(0);
      expect(second.list().find(entry => entry.id === returnId))
        .toMatchObject({ notice: { status: 'pending' } });
      await second.deliverDue();
      const notices = (await f.received() as Array<Record<string, unknown>>)
        .filter(payload => payload.kind === 'unanswered');
      expect(notices).toEqual([expect.objectContaining({ id: unansweredNoticeId(returnId), returnId })]);
      // Making room for new entries later never drops it undelivered, nor sends it again.
      await second.stop();
      const third = await f.make(0);
      await third.deliverDue();
      expect((await f.received() as Array<Record<string, unknown>>)
        .filter(payload => payload.kind === 'unanswered')).toHaveLength(1);
    } finally { await f.cleanup(); }
  }, 60_000);

  test('a store full of returns that still owe a notice evicts none of them', async () => {
    const f = await fixture();
    try {
      // A command that accepts the return but refuses its notice.
      const script = path.join(f.root, 'refuse-notice.js');
      await writeFile(script, `let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => process.exit(JSON.parse(input).kind === 'unanswered' ? 1 : 0));
`);
      const store = await f.make(0, { command: JSON.stringify([process.execPath, script]) });
      await store.watch(thread, 'turn_owed', sender, 'handoff_owed', 'wake_owed');
      await store.turnEnded(thread, 'turn_owed', 'completed', '', [userItem('wake_owed')]);
      await store.deliverDue();
      expect(store.list()[0]).toMatchObject({ status: 'delivered',
        notice: { status: 'pending', attempts: 1 } });
      for (let index = 0; index < OUTCOME_RETURN_LIMIT - 1; index++) {
        await store.noticeGoal(thread, { unrouted: 'no_assigner' }, { status: 'paused', reason: 'unknown',
          createdAt: 1, updatedAt: index + 2 });
      }
      const returnId = outcomeReturnId(thread, 'turn_owed', 'handoff_owed');
      // Room is made by dropping an unrouted entry, never the return that owes its notice.
      expect(await store.watch(thread, 'turn_next', sender, 'handoff_next', 'wake_next')).toBe(true);
      expect(store.list().find(entry => entry.id === returnId))
        .toMatchObject({ notice: { status: 'pending' } });
    } finally { await f.cleanup(); }
  }, 60_000);
});

describe('one return per sender per turn', () => {
  type Payload = Record<string, unknown>;
  const ofKind = async (received: () => Promise<unknown[]>, kind: string) =>
    (await received() as Payload[]).filter(payload => payload.kind === kind);
  /** The status lookup of the outcome-returns route, by original request ID. */
  const lookup = (store: OutcomeReturns, turnId: string, request: string) =>
    store.list().find(entry => entry.id === outcomeReturnId(thread, turnId, request));

  test('an earlier substantive reply is pushed on its own return; inputs without one share one return', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      for (const input of ['a', 'b', 'c']) await store.watch(thread, 'turn_mixed', sender, `handoff_${input}`, `wake_${input}`);
      // The first input has its own reply; the later two have none.
      await store.turnEnded(thread, 'turn_mixed', 'completed', 'MARKER_A.', [userItem('wake_a'),
        agentItem('MARKER_A.'), userItem('wake_b'), userItem('wake_c')]);
      await store.deliverDue();
      const carrier = outcomeReturnId(thread, 'turn_mixed', 'handoff_c');
      const turns = await ofKind(f.received, 'turn');
      // The substantive reply reaches the sender exactly as before.
      expect(turns[0]).toEqual({ version: 1, kind: 'turn', id: outcomeReturnId(thread, 'turn_mixed', 'handoff_a'),
        to: sender, from: { threadId: thread, turnId: 'turn_mixed' }, clientUserMessageId: 'handoff_a',
        outcome: 'completed', admission: 'started', reply: 'own_reply', summary: 'MARKER_A.' });
      // The two inputs without a reply give one wake, naming the earlier one.
      expect(turns).toHaveLength(2);
      expect(turns[1]).toMatchObject({ id: carrier, clientUserMessageId: 'handoff_c', reply: 'no_separate_reply',
        coalesced: { count: 2, firstClientUserMessageId: 'handoff_b', latestClientUserMessageId: 'handoff_c',
          actionable: [{ id: outcomeReturnId(thread, 'turn_mixed', 'handoff_b'), clientUserMessageId: 'handoff_b',
            outcome: 'completed', result: 'closed_unanswered' }], more: 0 } });
      expect(turns[1]!.summary).toBe('This return covers 2 inputs from you in this turn, first handoff_b, ' +
        `latest handoff_c; earlier inputs needing follow-through: handoff_b (closed_unanswered).\n\n` +
        NO_SEPARATE_REPLY_SUMMARY);
      expect((await ofKind(f.received, 'unanswered')).map(payload => payload.returnId)).toEqual([carrier]);
      expect(lookup(store, 'turn_mixed', 'handoff_a')).toMatchObject({ status: 'delivered', reply: 'own_reply',
        result: 'delivered' });
      expect(lookup(store, 'turn_mixed', 'handoff_a')).not.toHaveProperty('coalescedInto');
      expect(lookup(store, 'turn_mixed', 'handoff_b')).toMatchObject({ clientUserMessageId: 'handoff_b',
        status: 'delivered', admission: 'steered', reply: 'no_separate_reply', result: 'closed_unanswered',
        coalescedInto: carrier });
      // The listing is metadata only: no reply text of any entry, grouped or not.
      expect(store.list().map(entry => 'summary' in entry)).toEqual([false, false, false]);
      expect(JSON.stringify(store.list())).not.toMatch(/MARKER_|no separate reply/);
      // A grouped input's own summary stays in its durable record.
      await store.stop();
      const stored = JSON.parse(await readFile(path.join(f.root, 'outcome-returns-2.json'), 'utf8')) as
        { entries: Array<Record<string, unknown>> };
      expect(stored.entries.map(entry => [entry.clientUserMessageId, entry.summary ?? null])).toEqual([
        ['handoff_a', null], ['handoff_b', NO_SEPARATE_REPLY_SUMMARY], ['handoff_c', null]]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('N inputs each answered separately give N returns, as before', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const inputs = ['a', 'b', 'c', 'd', 'e'];
      for (const input of inputs) await store.watch(thread, 'turn_plain', sender, `handoff_${input}`, `wake_${input}`);
      await store.turnEnded(thread, 'turn_plain', 'completed', 'Done e.',
        inputs.flatMap(input => [userItem(`wake_${input}`), agentItem(`Done ${input}.`)]));
      await store.deliverDue();
      expect(await f.received()).toEqual(inputs.map((input, index) => ({ version: 1, kind: 'turn',
        id: outcomeReturnId(thread, 'turn_plain', `handoff_${input}`), to: sender,
        from: { threadId: thread, turnId: 'turn_plain' }, clientUserMessageId: `handoff_${input}`,
        outcome: 'completed', admission: index ? 'steered' : 'started', reply: 'own_reply',
        summary: `Done ${input}.` })));
      for (const input of inputs) {
        expect(lookup(store, 'turn_plain', `handoff_${input}`)).toMatchObject({
          clientUserMessageId: `handoff_${input}`, status: 'delivered', result: 'delivered' });
      }
    } finally { await f.cleanup(); }
  }, 30_000);

  test('32 inputs without a reply of their own give exactly one wake', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const inputs = Array.from({ length: 32 }, (_, index) => `r${index}`);
      for (const input of inputs) await store.watch(thread, 'turn_burst', sender, `handoff_${input}`, `wake_${input}`);
      await store.turnEnded(thread, 'turn_burst', 'completed', '', inputs.map(input => userItem(`wake_${input}`)));
      await store.deliverDue();
      const turns = await ofKind(f.received, 'turn');
      expect(turns.map(payload => payload.clientUserMessageId)).toEqual(['handoff_r31']);
      expect(turns[0]).toMatchObject({ coalesced: { count: 32, firstClientUserMessageId: 'handoff_r0',
        latestClientUserMessageId: 'handoff_r31', more: 0 } });
      expect((turns[0]!.coalesced as { actionable: unknown[] }).actionable).toHaveLength(31);
      expect(await ofKind(f.received, 'unanswered')).toHaveLength(1);
      expect(store.list().filter(entry => entry.status === 'delivered')).toHaveLength(32);
    } finally { await f.cleanup(); }
  }, 60_000);

  test('N unanswered steered inputs give one return and one notice, naming the earlier ones', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const inputs = ['a', 'b', 'c', 'd'];
      for (const input of inputs) await store.watch(thread, 'turn_quiet', sender, `handoff_${input}`, `wake_${input}`);
      await store.turnEnded(thread, 'turn_quiet', 'completed', '', inputs.map(input => userItem(`wake_${input}`)));
      await store.deliverDue();
      const carrier = outcomeReturnId(thread, 'turn_quiet', 'handoff_d');
      const all = await f.received() as Payload[];
      expect(all.map(payload => [payload.kind, payload.clientUserMessageId]))
        .toEqual([['turn', 'handoff_d'], ['unanswered', 'handoff_d']]);
      expect((all[0]!.coalesced as { actionable: Payload[] }).actionable.map(item => item.clientUserMessageId))
        .toEqual(['handoff_a', 'handoff_b', 'handoff_c']);
      for (const input of ['a', 'b', 'c']) {
        const entry = lookup(store, 'turn_quiet', `handoff_${input}`);
        expect(entry).toMatchObject({ status: 'delivered', result: 'closed_unanswered', coalescedInto: carrier });
        expect(entry).not.toHaveProperty('notice');
      }
    } finally { await f.cleanup(); }
  }, 30_000);

  test('the enumeration is bounded and counts the rest', async () => {
    const f = await fixture();
    try {
      const store = await f.make(null);
      const inputs = Array.from({ length: COALESCED_ACTIONABLE_LIMIT + 4 }, (_, index) => `n${index}`);
      for (const input of inputs) await store.watch(thread, 'turn_large', sender, `handoff_${input}`, `wake_${input}`);
      await store.turnEnded(thread, 'turn_large', 'completed', '', inputs.map(input => userItem(`wake_${input}`)));
      const carrier = lookup(store, 'turn_large', `handoff_${inputs.at(-1)}`);
      // Fifty are named and grouped; the other three keep their own return and notice.
      expect(carrier).toMatchObject({ status: 'pending', coalesced: { count: COALESCED_ACTIONABLE_LIMIT + 1, more: 0 } });
      expect((carrier as { coalesced: { actionable: unknown[] } }).coalesced.actionable)
        .toHaveLength(COALESCED_ACTIONABLE_LIMIT);
      for (const input of inputs.slice(COALESCED_ACTIONABLE_LIMIT, -1)) {
        const entry = lookup(store, 'turn_large', `handoff_${input}`);
        expect(entry).toMatchObject({ status: 'pending', notice: { status: 'pending' } });
        expect(entry).not.toHaveProperty('coalescedInto');
      }
      // The bounded record reloads.
      await store.stop();
      expect((await f.make(null)).list()).toHaveLength(inputs.length);
    } finally { await f.cleanup(); }
  }, 60_000);

  test('a restart or a replayed turn end neither loses nor repeats the one return, and keeps the records', async () => {
    const f = await fixture();
    try {
      const first = await f.make(null);
      for (const input of ['a', 'b', 'c']) await first.watch(thread, 'turn_restart', sender, `handoff_${input}`, `wake_${input}`);
      const items = ['a', 'b', 'c'].map(input => userItem(`wake_${input}`));
      await first.turnEnded(thread, 'turn_restart', 'completed', '', items);
      await first.stop();
      const carrier = outcomeReturnId(thread, 'turn_restart', 'handoff_c');
      const stored = JSON.parse(await readFile(path.join(f.root, 'outcome-returns-2.json'), 'utf8')) as
        { entries: Array<Record<string, unknown>> };
      expect(stored.entries.map(entry => [entry.status, entry.coalescedInto ?? null, entry.result])).toEqual([
        ['coalesced', carrier, 'closed_unanswered'], ['coalesced', carrier, 'closed_unanswered'],
        ['pending', null, 'closed_unanswered']]);
      const second = await f.make(0);
      await second.turnEnded(thread, 'turn_restart', 'completed', '', items);
      await second.deliverDue();
      await second.turnEnded(thread, 'turn_restart', 'completed', '', items);
      await second.watch(thread, 'turn_restart', sender, 'handoff_b', 'wake_b');
      await second.deliverDue();
      await second.stop();
      const third = await f.make(0);
      await third.deliverDue();
      expect((await f.received()).map(payload => [(payload as Payload).kind, (payload as Payload).clientUserMessageId]))
        .toEqual([['turn', 'handoff_c'], ['unanswered', 'handoff_c']]);
      expect(third.list().map(entry => 'result' in entry ? entry.result : undefined))
        .toEqual(['closed_unanswered', 'closed_unanswered', 'closed_unanswered']);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a later input watched after the turn ended is carried by one unsent return', async () => {
    const f = await fixture();
    try {
      const store = await f.make(null);
      await store.watch(thread, 'turn_late', sender, 'handoff_a', 'wake_a');
      await store.watch(thread, 'turn_late', sender, 'handoff_b', 'wake_b');
      await store.turnEnded(thread, 'turn_late', 'completed', '', ['a', 'b', 'c'].map(input => userItem(`wake_${input}`)));
      await store.watch(thread, 'turn_late', sender, 'handoff_c', 'wake_c');
      const carrier = outcomeReturnId(thread, 'turn_late', 'handoff_c');
      expect(store.list().map(entry => [entry.status, 'coalescedInto' in entry ? entry.coalescedInto : undefined]))
        .toEqual([['pending', carrier], ['pending', carrier], ['pending', undefined]]);
      expect(lookup(store, 'turn_late', 'handoff_c')).toMatchObject({ coalesced: { count: 3,
        firstClientUserMessageId: 'handoff_a' } });
    } finally { await f.cleanup(); }
  }, 30_000);

  test('two senders in one turn each get one coalesced return', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_two', sender, 'handoff_a1', 'wake_a1');
      await store.watch(thread, 'turn_two', secondSender, 'handoff_b1', 'wake_b1');
      await store.watch(thread, 'turn_two', sender, 'handoff_a2', 'wake_a2');
      await store.watch(thread, 'turn_two', secondSender, 'handoff_b2', 'wake_b2');
      // The same computer from another thread is another sender.
      const sameComputer = { computer: sender.computer, thread: 'other_thread' };
      await store.watch(thread, 'turn_two', sameComputer, 'handoff_c1', 'wake_c1');
      await store.turnEnded(thread, 'turn_two', 'completed', '', ['a1', 'b1', 'a2', 'b2', 'c1']
        .map(input => userItem(`wake_${input}`)));
      await store.deliverDue();
      expect((await ofKind(f.received, 'turn')).map(payload => [payload.to, payload.clientUserMessageId,
        (payload.coalesced as { count?: number } | undefined)?.count])).toEqual([
        [sender, 'handoff_a2', 2], [secondSender, 'handoff_b2', 2], [sameComputer, 'handoff_c1', undefined]]);
      expect((await ofKind(f.received, 'unanswered')).map(payload => payload.clientUserMessageId))
        .toEqual(['handoff_a2', 'handoff_b2', 'handoff_c1']);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a single input is unchanged', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_single', sender, 'handoff_single', 'wake_single');
      await store.turnEnded(thread, 'turn_single', 'completed', '', [userItem('wake_single')]);
      await store.deliverDue();
      const returnId = outcomeReturnId(thread, 'turn_single', 'handoff_single');
      expect(await f.received()).toEqual([
        { version: 1, kind: 'turn', id: returnId, to: sender, from: { threadId: thread, turnId: 'turn_single' },
          clientUserMessageId: 'handoff_single', outcome: 'completed', admission: 'started',
          reply: 'no_separate_reply', summary: NO_SEPARATE_REPLY_SUMMARY },
        expect.objectContaining({ kind: 'unanswered', returnId })]);
      expect(store.list()[0]).not.toHaveProperty('coalesced');
      expect(store.list()[0]).not.toHaveProperty('coalescedInto');
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a coalesced entry reads pending until its carrier is sent, then delivered, across a restart', async () => {
    const f = await fixture();
    try {
      // No command yet: the turn ends and is grouped, nothing is sent.
      const first = await f.make(null);
      for (const input of ['a', 'b', 'c']) await first.watch(thread, 'turn_dep', sender, `handoff_${input}`, `wake_${input}`);
      await first.turnEnded(thread, 'turn_dep', 'failed', '', ['a', 'b', 'c'].map(input => userItem(`wake_${input}`)));
      const carrier = outcomeReturnId(thread, 'turn_dep', 'handoff_c');
      const statuses = (store: OutcomeReturns) => ['a', 'b', 'c'].map(input => lookup(store, 'turn_dep', `handoff_${input}`)?.status);
      expect(statuses(first)).toEqual(['pending', 'pending', 'pending']);
      expect(lookup(first, 'turn_dep', 'handoff_a')).toMatchObject({ coalescedInto: carrier, result: 'failed' });
      await first.stop();
      // Restarted between grouping and dispatch: the dependency holds and only the carrier is sent, once.
      const second = await f.make(0);
      expect(statuses(second)).toEqual(['pending', 'pending', 'pending']);
      await second.deliverDue();
      await second.deliverDue();
      expect(statuses(second)).toEqual(['delivered', 'delivered', 'delivered']);
      await second.stop();
      const third = await f.make(0);
      await third.turnEnded(thread, 'turn_dep', 'failed', '', ['a', 'b', 'c'].map(input => userItem(`wake_${input}`)));
      await third.deliverDue();
      expect((await f.received()).map(payload => (payload as Payload).id)).toEqual([carrier]);
      expect(statuses(third)).toEqual(['delivered', 'delivered', 'delivered']);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a carrier that gives up makes its coalesced entries failed, never delivered or sent', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0, { command: JSON.stringify([path.join(f.root, 'missing-command')]) });
      for (const input of ['a', 'b']) await store.watch(thread, 'turn_gives_up', sender, `handoff_${input}`, `wake_${input}`);
      // A failed turn: the inputs have no reply and owe no unanswered notice.
      await store.turnEnded(thread, 'turn_gives_up', 'failed', '', [userItem('wake_a'), userItem('wake_b')]);
      const status = (input: string) => lookup(store, 'turn_gives_up', `handoff_${input}`)?.status;
      for (let attempt = 0; attempt < OUTCOME_MAX_ATTEMPTS; attempt++) {
        await store.deliverDue();
        expect(status('a')).toBe(attempt + 1 < OUTCOME_MAX_ATTEMPTS ? 'pending' : 'failed');
        f.advance(16 * 60_000);
      }
      expect([status('a'), status('b')]).toEqual(['failed', 'failed']);
      expect(lookup(store, 'turn_gives_up', 'handoff_a')).toMatchObject({ attempts: 0,
        coalescedInto: outcomeReturnId(thread, 'turn_gives_up', 'handoff_b') });
      await store.stop();
      const restarted = await f.make(0);
      await restarted.deliverDue();
      expect(await f.received()).toEqual([]);
      expect(lookup(restarted, 'turn_gives_up', 'handoff_a')?.status).toBe('failed');
    } finally { await f.cleanup(); }
  }, 60_000);

  test('a late watch whose write fails leaves the earlier entries on their persisted carrier', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const save = (store as any).save.bind(store);
      let failing = false;
      (store as any).save = async () => { if (failing) throw new Error('disk full'); return save(); };
      for (const input of ['a', 'b']) await store.watch(thread, 'turn_fail', sender, `handoff_${input}`, `wake_${input}`);
      await store.turnEnded(thread, 'turn_fail', 'completed', '', ['a', 'b', 'c'].map(input => userItem(`wake_${input}`)));
      const carrier = outcomeReturnId(thread, 'turn_fail', 'handoff_b');
      const before = structuredClone((store as any).entries);
      expect(lookup(store, 'turn_fail', 'handoff_a')).toMatchObject({ status: 'pending', coalescedInto: carrier });
      failing = true;
      await expect(store.watch(thread, 'turn_fail', sender, 'handoff_c', 'wake_c')).rejects.toThrow('disk full');
      // Every earlier entry, the carrier's notice included, is as it was on disk.
      expect((store as any).entries).toEqual(before);
      failing = false;
      await store.stop();
      const restarted = await f.make(0);
      expect(lookup(restarted, 'turn_fail', 'handoff_a')).toMatchObject({ status: 'pending', coalescedInto: carrier });
      await restarted.deliverDue();
      expect((await ofKind(f.received, 'turn')).map(payload => [payload.clientUserMessageId,
        (payload.coalesced as { count?: number } | undefined)?.count])).toEqual([['handoff_b', 2]]);
      expect(['a', 'b'].map(input => lookup(restarted, 'turn_fail', `handoff_${input}`)?.status))
        .toEqual(['delivered', 'delivered']);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a late watch while a return is being sent never regroups it, so it is sent once', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const sent: Payload[] = [];
      let release!: (ok: boolean) => void;
      let started!: () => void;
      const sending = new Promise<void>(resolve => { started = resolve; });
      // The first send is held until released; later sends succeed at once.
      (store as any).run = (_argv: string[], payload: Payload) => {
        sent.push(payload);
        if (sent.length > 1) return Promise.resolve(true);
        started();
        return new Promise<boolean>(resolve => { release = resolve; });
      };
      for (const input of ['a', 'b']) await store.watch(thread, 'turn_flight', sender, `handoff_${input}`, `wake_${input}`);
      await store.turnEnded(thread, 'turn_flight', 'completed', '', ['a', 'b', 'c'].map(input => userItem(`wake_${input}`)));
      const pass = store.deliverDue();
      await sending;
      expect(sent.map(payload => payload.clientUserMessageId)).toEqual(['handoff_b']);
      // The late input arrives while the carrier is in flight.
      await store.watch(thread, 'turn_flight', sender, 'handoff_c', 'wake_c');
      release(true);
      await pass;
      await store.deliverDue();
      const turns = sent.filter(payload => payload.kind === 'turn');
      expect(turns.map(payload => [payload.clientUserMessageId,
        (payload.coalesced as { count?: number } | undefined)?.count])).toEqual([['handoff_b', 2], ['handoff_c', undefined]]);
      // The earlier requests are named by exactly one return.
      expect(turns.filter(payload => payload.clientUserMessageId === 'handoff_b' ||
        (payload.coalesced as { firstClientUserMessageId?: string } | undefined)?.firstClientUserMessageId === 'handoff_a'))
        .toHaveLength(1);
      expect(['a', 'b', 'c'].map(input => lookup(store, 'turn_flight', `handoff_${input}`)?.status))
        .toEqual(['delivered', 'delivered', 'delivered']);
    } finally { await f.cleanup(); }
  }, 30_000);

  const flight = (store: OutcomeReturns) => {
    const sent: Payload[] = [];
    let result = false;
    (store as any).run = async (_argv: string[], payload: Payload) => { sent.push(payload); return result; };
    return { sent, succeed: () => { result = true; }, turns: () => sent.filter(payload => payload.kind === 'turn') };
  };

  test('a return whose send timed out keeps its ID; a late input gets its own return', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const run = flight(store);
      for (const input of ['a', 'b']) await store.watch(thread, 'turn_timeout', sender, `handoff_${input}`, `wake_${input}`);
      await store.turnEnded(thread, 'turn_timeout', 'completed', '', ['a', 'b', 'c'].map(input => userItem(`wake_${input}`)));
      // The receiver may hold it: the command timed out after submitting.
      await store.deliverDue();
      const earlier = outcomeReturnId(thread, 'turn_timeout', 'handoff_b');
      expect(lookup(store, 'turn_timeout', 'handoff_b')).toMatchObject({ status: 'pending', attempts: 1 });
      await store.watch(thread, 'turn_timeout', sender, 'handoff_c', 'wake_c');
      expect(lookup(store, 'turn_timeout', 'handoff_b')).not.toHaveProperty('coalescedInto');
      expect(lookup(store, 'turn_timeout', 'handoff_a')).toMatchObject({ coalescedInto: earlier });
      expect(lookup(store, 'turn_timeout', 'handoff_c')).not.toHaveProperty('coalesced');
      run.succeed();
      f.advance(16 * 60_000);
      await store.deliverDue();
      expect(run.turns().map(payload => [payload.id, payload.clientUserMessageId,
        (payload.coalesced as { count?: number } | undefined)?.count])).toEqual([
        [earlier, 'handoff_b', 2], [earlier, 'handoff_b', 2],
        [outcomeReturnId(thread, 'turn_timeout', 'handoff_c'), 'handoff_c', undefined]]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a return whose send was cut by a stop keeps its ID after a reopen', async () => {
    const f = await fixture();
    let release: ((ok: boolean) => void) | undefined;
    try {
      const first = await f.make(0);
      let started!: () => void;
      const sending = new Promise<void>(resolve => { started = resolve; });
      let calls = 0;
      // Only the first send is held; the old process's later sends fail.
      (first as any).run = () => {
        if (calls++) return Promise.resolve(false);
        started();
        return new Promise<boolean>(resolve => { release = resolve; });
      };
      for (const input of ['a', 'b']) await first.watch(thread, 'turn_stop', sender, `handoff_${input}`, `wake_${input}`);
      await first.turnEnded(thread, 'turn_stop', 'completed', '', ['a', 'b', 'c'].map(input => userItem(`wake_${input}`)));
      const pass = first.deliverDue();
      await sending;
      // The process ends during the send; the next one opens the same state file.
      const second = await f.make(0);
      const run = flight(second);
      run.succeed();
      const earlier = outcomeReturnId(thread, 'turn_stop', 'handoff_b');
      expect(lookup(second, 'turn_stop', 'handoff_b')).toMatchObject({ status: 'pending', attempts: 0 });
      await second.watch(thread, 'turn_stop', sender, 'handoff_c', 'wake_c');
      // The new process learns the turn's end again (its read of the saved turn).
      await second.turnEnded(thread, 'turn_stop', 'completed', '', ['a', 'b', 'c'].map(input => userItem(`wake_${input}`)));
      expect(lookup(second, 'turn_stop', 'handoff_b')).not.toHaveProperty('coalescedInto');
      expect(lookup(second, 'turn_stop', 'handoff_c')).toMatchObject({ status: 'pending' });
      await second.deliverDue();
      expect(run.turns().map(payload => [payload.id,
        (payload.coalesced as { count?: number } | undefined)?.count])).toEqual([
        [earlier, 2], [outcomeReturnId(thread, 'turn_stop', 'handoff_c'), undefined]]);
      release(false);
      await pass;
    } finally { release?.(false); await f.cleanup(); }
  }, 30_000);

  test('a return is not sent when its send could not be recorded first', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const save = (store as any).save.bind(store);
      let failing = false;
      (store as any).save = async () => { if (failing) throw new Error('disk full'); return save(); };
      const run = flight(store);
      run.succeed();
      for (const input of ['a', 'b']) await store.watch(thread, 'turn_nosave', sender, `handoff_${input}`, `wake_${input}`);
      await store.turnEnded(thread, 'turn_nosave', 'completed', '', [userItem('wake_a'), userItem('wake_b')]);
      failing = true;
      await store.deliverDue().catch(() => undefined);
      expect(run.turns()).toEqual([]);
      const entry = () => (store as any).entries.find((item: { clientUserMessageId: string }) =>
        item.clientUserMessageId === 'handoff_b');
      expect(entry()).toMatchObject({ status: 'pending', attempts: 0 });
      expect(entry()).not.toHaveProperty('sendStartedAt');
      failing = false;
      await store.deliverDue();
      expect(run.turns().map(payload => payload.clientUserMessageId)).toEqual(['handoff_b']);
      expect(entry()).toMatchObject({ status: 'delivered', sendStartedAt: expect.any(String) });
    } finally { await f.cleanup(); }
  }, 30_000);

  test('a stored return with a failed attempt and no send record is never regrouped', async () => {
    const f = await fixture();
    try {
      const store = await f.make(null);
      for (const input of ['a', 'b']) await store.watch(thread, 'turn_legacy', sender, `handoff_${input}`, `wake_${input}`);
      await store.turnEnded(thread, 'turn_legacy', 'completed', '', ['a', 'b', 'c'].map(input => userItem(`wake_${input}`)));
      // As an earlier release stored it after one failed attempt.
      const carrier = (store as any).entries.find((item: { clientUserMessageId: string }) =>
        item.clientUserMessageId === 'handoff_b');
      carrier.attempts = 1;
      expect(carrier).not.toHaveProperty('sendStartedAt');
      await (store as any).save();
      await store.stop();
      const reopened = await f.make(null);
      await reopened.watch(thread, 'turn_legacy', sender, 'handoff_c', 'wake_c');
      await reopened.turnEnded(thread, 'turn_legacy', 'completed', '', ['a', 'b', 'c'].map(input => userItem(`wake_${input}`)));
      expect(lookup(reopened, 'turn_legacy', 'handoff_c')).toMatchObject({ status: 'pending' });
      expect(lookup(reopened, 'turn_legacy', 'handoff_b')).not.toHaveProperty('coalescedInto');
      expect(lookup(reopened, 'turn_legacy', 'handoff_a')).toMatchObject({
        coalescedInto: outcomeReturnId(thread, 'turn_legacy', 'handoff_b') });
      expect(lookup(reopened, 'turn_legacy', 'handoff_c')).not.toHaveProperty('coalesced');
    } finally { await f.cleanup(); }
  }, 30_000);

  test('the receiver limits mirror Blue and the budgets stay inside them', () => {
    // Blue fe494f92: src/peer-client.ts:391 and src/agent-control.ts:1577 reject a
    // document over 16384 characters; src/peer-client.ts:441 cuts the delivered
    // text (head, blank line, summary) to 4000. Change these with Blue.
    expect(returnsModule.OUTCOME_RECEIVER_DOCUMENT_LIMIT).toBe(16_384);
    expect(returnsModule.OUTCOME_RECEIVER_MESSAGE_LIMIT).toBe(4000);
    // '[Outcome return: usageLimited] thread ' (38) + 160 + ' finished the turn started by your message ' (43)
    // + 160 + '.' + '\n\n'.
    expect(returnsModule.OUTCOME_RECEIVER_HEAD_MAX).toBe(404);
    expect(returnsModule.OUTCOME_DOCUMENT_BUDGET).toBe(12_000);
    expect(returnsModule.OUTCOME_TURN_TEXT_BUDGET + returnsModule.OUTCOME_RECEIVER_HEAD_MAX)
      .toBeLessThanOrEqual(returnsModule.OUTCOME_RECEIVER_MESSAGE_LIMIT);
    expect(OUTCOME_SUMMARY_LIMIT).toBeLessThanOrEqual(returnsModule.OUTCOME_TURN_TEXT_BUDGET);
  });

  const longest = (prefix: string) => prefix.padEnd(160, 'x');
  const maxBase = () => ({ version: 1 as const, kind: 'turn' as const, id: 'f'.repeat(64),
    to: { computer: 'c'.padEnd(63, 'x'), thread: longest('t') },
    from: { threadId: longest('th'), turnId: longest('tu') }, clientUserMessageId: longest('latest'),
    outcome: 'usageLimited' as const, admission: 'steered' as const, reply: 'no_separate_reply' as const });
  const maxItem = (index: number) => ({ id: index.toString(16).padStart(64, '0'),
    clientUserMessageId: longest(`h${index}`), outcome: 'usageLimited' as const, result: 'closed_unanswered' as const });

  test('the smallest grouped return is far inside the budget, whatever the counts', () => {
    // Every field at its longest: IDs of 160 characters, a 63-character computer,
    // and the largest store's counts. About 1.4k characters against 12k: a group
    // can always be formed, and one listed item (about 330) is what the budget limits.
    const minimal = returnsModule.fitTurnPayload(maxBase(), '', { count: OUTCOME_RETURN_LIMIT,
      firstClientUserMessageId: longest('first'), latestClientUserMessageId: longest('latest'),
      actionable: [], more: OUTCOME_RETURN_LIMIT - 1 });
    expect(minimal).not.toBeNull();
    expect(JSON.stringify(minimal).length).toBeLessThan(2000);
    expect(JSON.stringify(maxItem(1)).length).toBeLessThan(400);
    expect(JSON.stringify(maxItem(1)).length * COALESCED_ACTIONABLE_LIMIT)
      .toBeGreaterThan(returnsModule.OUTCOME_DOCUMENT_BUDGET);
  });

  /** What Blue fe494f92 shows the sender for a turn return (src/peer-client.ts:391, 436-443). */
  const receiverText = (payload: Payload) => {
    if (JSON.stringify(payload).length > 16_384) throw new Error('invalid outcome return');
    const head = `[Outcome return: ${payload.outcome}] thread ${(payload.from as { threadId: string }).threadId} ` +
      `finished the turn started by your message ${payload.clientUserMessageId}.`;
    const summary = (payload.summary as string).trim();
    return summary ? `${head}\n\n${summary}`.slice(0, 4000) : head;
  };

  test('every grouped input needing follow-through is named in the text the sender sees; the rest keep their own return', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const run = flight(store);
      run.succeed();
      const longThread = longest('thread');
      const longTurn = longest('turn');
      const longSender = { computer: 'c'.padEnd(63, 'x'), thread: longest('sender') };
      const inputs = Array.from({ length: 30 }, (_, index) => String(index).padStart(2, '0'));
      for (const input of inputs) {
        await store.watch(longThread, longTurn, longSender, longest(`h${input}`), longest(`w${input}`));
      }
      await store.turnEnded(longThread, longTurn, 'completed', '', inputs.map(input => userItem(longest(`w${input}`))));
      const carrierId = outcomeReturnId(longThread, longTurn, longest('h29'));
      // The longest free-form text, every character escaped in JSON.
      (store as any).entries.find((entry: { id: string }) => entry.id === carrierId).summary =
        '"\\\n'.repeat(OUTCOME_SUMMARY_LIMIT / 3);
      const grouped = store.list().filter(entry => 'coalescedInto' in entry && entry.coalescedInto === carrierId)
        .map(entry => entry.clientUserMessageId);
      // 2500 characters of sentence: about 430 fixed and 182 per named 160-character ID.
      expect(grouped).toEqual(inputs.slice(0, 11).map(input => longest(`h${input}`)));
      await store.deliverDue();
      const turns = run.turns();
      const carrier = turns.find(payload => payload.id === carrierId)!;
      expect(JSON.stringify(carrier).length).toBeLessThanOrEqual(returnsModule.OUTCOME_DOCUMENT_BUDGET);
      const text = receiverText(carrier);
      expect(text.length).toBeLessThan(4000);
      for (const id of grouped) expect(text).toContain(`${id} (closed_unanswered)`);
      // The list is whole: it ends with its full stop before the free-form text.
      expect(text).toContain(`${grouped.at(-1)} (closed_unanswered).\n\n"`);
      expect(carrier.coalesced).toMatchObject({ count: 12, more: 0 });
      expect((carrier.coalesced as { actionable: Payload[] }).actionable.map(item => item.clientUserMessageId))
        .toEqual(grouped);
      // Each input that did not fit is sent on its own, with its own notice, as without grouping.
      const alone = inputs.slice(11, -1).map(input => longest(`h${input}`));
      expect(turns.filter(payload => payload.id !== carrierId).map(payload => payload.clientUserMessageId)).toEqual(alone);
      expect(run.sent.filter(payload => payload.kind === 'unanswered').map(payload => payload.clientUserMessageId))
        .toEqual(inputs.slice(11).map(input => longest(`h${input}`)));
      for (const payload of turns) expect(() => receiverText(payload)).not.toThrow();
      expect(store.list()).toHaveLength(30);
      expect(store.list().every(entry => entry.status === 'delivered')).toBe(true);
    } finally { await f.cleanup(); }
  }, 120_000);

  test('a middle input needing follow-through is named in the text the sender sees', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const run = flight(store);
      run.succeed();
      for (const input of ['a', 'b', 'c', 'd']) await store.watch(thread, 'turn_middle', sender, `handoff_${input}`, `wake_${input}`);
      await store.turnEnded(thread, 'turn_middle', 'completed', '', ['a', 'b', 'c', 'd'].map(input => userItem(`wake_${input}`)));
      await store.deliverDue();
      const [carrier] = run.turns();
      const text = receiverText(carrier!);
      for (const input of ['a', 'b', 'c']) expect(text).toContain(`handoff_${input} (closed_unanswered)`);
      expect(text).toContain('first handoff_a, latest handoff_d');
    } finally { await f.cleanup(); }
  }, 30_000);

  test('the sentence budget holds at its exact boundary', async () => {
    const result = ' (closed_unanswered)';
    // k inputs with 160-character IDs and one tuned input, so the sentence is exactly the budget.
    const sentence = (k: number, tuned: number) => returnsModule.coalescedSummary({ count: k + 2,
      firstClientUserMessageId: longest('h0'), latestClientUserMessageId: longest('last'),
      actionable: [...Array.from({ length: k }, (_, index) => longest(`h${index}`)), 'u'.repeat(tuned)]
        .map(clientUserMessageId => ({ id: 'f'.repeat(64), clientUserMessageId, outcome: 'completed' as const,
          result: 'closed_unanswered' as const })), more: 0 }).length;
    // Each named 160-character ID adds 182 characters: the ID, its result and the separator.
    expect(160 + result.length + ', '.length).toBe(182);
    const k = Math.floor((returnsModule.OUTCOME_COALESCED_SENTENCE_BUDGET - sentence(0, 1)) / 182);
    const tuned = returnsModule.OUTCOME_COALESCED_SENTENCE_BUDGET - sentence(k, 1) + 1;
    expect(tuned).toBeGreaterThanOrEqual(1);
    expect(tuned).toBeLessThan(160);
    expect(sentence(k, tuned)).toBe(returnsModule.OUTCOME_COALESCED_SENTENCE_BUDGET);
    for (const [length, fits] of [[tuned, true], [tuned + 1, false]] as const) {
      const f = await fixture();
      try {
        const store = await f.make(null);
        const ids = [...Array.from({ length: k }, (_, index) => longest(`h${index}`)), 'u'.repeat(length), longest('last')];
        for (const [index, id] of ids.entries()) await store.watch(thread, 'turn_edge', sender, id, `wake_${index}`);
        await store.turnEnded(thread, 'turn_edge', 'completed', '', ids.map((_, index) => userItem(`wake_${index}`)));
        const carrierId = outcomeReturnId(thread, 'turn_edge', longest('last'));
        const tunedEntry = store.list().find(entry => entry.clientUserMessageId === 'u'.repeat(length))!;
        expect('coalescedInto' in tunedEntry && tunedEntry.coalescedInto === carrierId).toBe(fits);
        expect(store.list().filter(entry => 'coalescedInto' in entry && entry.coalescedInto === carrierId))
          .toHaveLength(fits ? k + 1 : k);
        if (fits) {
          const carrier = (store as any).entries.find((entry: { id: string }) => entry.id === carrierId);
          expect(returnsModule.coalescedSummary(carrier.coalesced).length)
            .toBe(returnsModule.OUTCOME_COALESCED_SENTENCE_BUDGET);
        }
      } finally { await f.cleanup(); }
    }
  }, 120_000);

  test('a return that cannot fit the receiver is marked failed once and never sent or retried', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      const run = flight(store);
      run.succeed();
      await store.watch(thread, 'turn_huge', sender, 'handoff_huge', 'wake_huge');
      await store.turnEnded(thread, 'turn_huge', 'completed', '', [userItem('wake_huge')]);
      // A field no accepted input can have, so that no form of the return fits.
      (store as any).entries[0].sender = { ...sender, thread: 'x'.repeat(20_000) };
      await store.deliverDue();
      expect(run.turns()).toEqual([]);
      expect((store as any).entries[0]).toMatchObject({ status: 'failed', attempts: 0 });
      f.advance(60 * 60_000);
      await store.deliverDue();
      expect(run.turns()).toEqual([]);
    } finally { await f.cleanup(); }
  }, 30_000);

  test('the delivery of an outcome is still never watched', async () => {
    const f = await fixture();
    try {
      const store = await f.make(0);
      await store.watch(thread, 'turn_guard', sender, 'handoff_a', 'wake_a');
      expect(await store.watch(thread, 'turn_guard', sender, `outcome-${outcomeReturnId(thread, 'turn_x', 'handoff_x')}`,
        'wake_delivery')).toBe(true);
      await store.turnEnded(thread, 'turn_guard', 'completed', '', [userItem('wake_a'), userItem('wake_delivery')]);
      await store.deliverDue();
      expect(store.list()).toHaveLength(1);
      expect(await ofKind(f.received, 'turn')).toEqual([expect.not.objectContaining({ coalesced: expect.anything() })]);
    } finally { await f.cleanup(); }
  }, 30_000);
});
