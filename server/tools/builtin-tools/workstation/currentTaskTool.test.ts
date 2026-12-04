import { describe, expect, test } from 'bun:test';
import type { BuiltinToolContext } from '../../builtinTools';
import type { v2 } from '../../../handlers/codex-generated-types/index';
import { currentTaskTool, readCurrentTaskForCaller } from './currentTaskTool';

const threadId = '00000000-0000-4000-8000-000000000077';
const otherThread = '00000000-0000-4000-8000-000000000078';
const owner = { threadId, verifiedCallerThreadId: threadId };
const saved = {
  id: threadId, turns: [
    { id: 'older-turn', status: 'completed', itemsView: 'full', items: [
      { type: 'agentMessage', id: 'old-message', text: 'PRIVATE response' } ] },
    { id: 'current-turn', status: 'inProgress', startedAt: 100, completedAt: null,
      itemsView: 'full', items: [
        { type: 'commandExecution', id: 'command-item', status: 'completed', exitCode: 0,
          processId: 'opaque-process', command: 'PRIVATE command', aggregatedOutput: 'PRIVATE output' } ] },
  ],
} as unknown as v2.Thread;

const parse = (result: Awaited<ReturnType<typeof readCurrentTaskForCaller>>) =>
  JSON.parse(result.content[0]!.text);
const terminalOwner = { threadId, turnId: 'current-turn', itemId: 'exec-item',
  nativeProcessId: 'native-process', terminalGeneration: 7 };
const exited = { phase: 'exited' as const, outputBytes: 32, outputSha256: 'a'.repeat(64),
  outputCapReached: false, exitCode: 0, terminalGeneration: 7, observationTimedOut: false };

describe('same-thread bounded current task tool', () => {
  test('uses a verified original main-agent thread and labels historical messages and saved commands', async () => {
    const calls: string[] = [];
    const result = await readCurrentTaskForCaller(owner, async id => { calls.push(id); return saved; });
    expect(calls).toEqual([threadId]);
    expect(result.isError).toBeUndefined();
    const body = parse(result);
    expect(body.available).toBe(true);
    expect(body.threadId).toBe(threadId);
    expect(body.turn).toEqual({ id: 'current-turn', status: 'inProgress',
      startedAt: 100, completedAt: null });
    expect(body.latestMessage).toEqual({ turnId: 'older-turn', relation: 'historical' });
    expect(body.preview.relation).toBe('initial-thread-historical-non-authoritative');
    expect(body.modelPhase).toEqual({ available: false,
      category: 'native_model_phase_unavailable' });
    expect(body.command).toEqual({ itemId: 'command-item', status: 'completed',
      exitCode: 0, processId: 'opaque-process',
      observation: 'saved-command-item-not-os-process-custody' });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(currentTaskTool.mainAgentOnly).toBe(true);
    expect(currentTaskTool.mode).toBe('read');
  });

  test('unbound, cross-thread and delegated callers cannot read another saved turn', async () => {
    let reads = 0;
    for (const context of [undefined, { threadId },
      { threadId, verifiedCallerThreadId: otherThread },
      { threadId: otherThread, verifiedCallerThreadId: threadId },
      { threadId, verifiedCallerThreadId: threadId, isSubagent: true },
      { threadId, verifiedCallerThreadId: threadId, toolCallPath: ['delegated'] },
    ] as Array<BuiltinToolContext | undefined>) {
      const result = await readCurrentTaskForCaller(context, async () => { reads++; return saved; });
      expect(parse(result)).toEqual({ available: false, category: 'caller_unavailable' });
    }
    expect(reads).toBe(0);
  });

  test('wrong-thread snapshot, unavailable native view and deadline never imply no work', async () => {
    const wrong = await readCurrentTaskForCaller(owner, async () => ({ ...saved, id: otherThread }));
    expect(parse(wrong)).toEqual({ available: false, category: 'observation_unavailable' });
    const privateError = await readCurrentTaskForCaller(owner,
      async () => { throw new Error('PRIVATE native text'); });
    expect(parse(privateError)).toEqual({ available: false, category: 'observation_unavailable' });
    expect(JSON.stringify(privateError)).not.toContain('PRIVATE');
    let complete!: (value: v2.Thread) => void;
    let reads = 0;
    const timeout = await readCurrentTaskForCaller(owner, () => {
      reads++;
      return new Promise(resolve => { complete = resolve; });
    }, 5);
    expect(parse(timeout)).toEqual({ available: false, category: 'observation_unavailable' });
    complete(saved);
    await Promise.resolve();
    expect(reads).toBe(1);
    expect(parse(timeout).available).toBe(false);
  });

  test('active metadata with only a completed saved turn cannot join an old owner as current', async () => {
    let terminalReads = 0;
    const priorPage = { ...saved, status: { type: 'active' }, turns: [
      { id: 'older-turn', status: 'completed', itemsView: 'notLoaded', items: [] },
    ] } as unknown as v2.Thread;
    const result = await readCurrentTaskForCaller(owner, async () => priorPage, 3_000, {
      list: async () => { terminalReads++; return { data: [
        { ...terminalOwner, turnId: 'older-turn' } ], nextCursor: null }; },
      status: async () => { terminalReads++; return exited; },
    });
    expect(parse(result)).toEqual({ available: false, category: 'observation_unavailable' });
    expect(terminalReads).toBe(0);
  });

  test('idle metadata with an in-progress saved turn cannot join a stale owner as current', async () => {
    let terminalReads = 0;
    const inconsistent = { ...saved, status: { type: 'idle' } } as unknown as v2.Thread;
    const result = await readCurrentTaskForCaller(owner, async () => inconsistent, 3_000, {
      list: async () => { terminalReads++; return { data: [terminalOwner], nextCursor: null }; },
      status: async () => { terminalReads++; return exited; },
    });
    expect(parse(result)).toEqual({ available: false, category: 'observation_unavailable' });
    expect(terminalReads).toBe(0);
  });

  test('invalid deadline refuses native work; a new verified caller can read after restart', async () => {
    let reads = 0;
    const read = async () => { reads++; return saved; };
    expect(parse(await readCurrentTaskForCaller(owner, read, 3_001)).category)
      .toBe('observation_unavailable');
    expect(reads).toBe(0);
    expect(parse(await readCurrentTaskForCaller({ ...owner }, read)).turn.id).toBe('current-turn');
    expect(reads).toBe(1);
  });

  test('joins only one exact current-turn native owner and bounded output receipt', async () => {
    const statusCalls: unknown[] = [];
    const result = await readCurrentTaskForCaller(owner, async () => saved, 3_000, {
      list: async id => {
        expect(id).toBe(threadId);
        return { data: [{ ...terminalOwner, turnId: 'older-turn' }, terminalOwner], nextCursor: null };
      },
      status: async request => { statusCalls.push(request); return exited; },
    });
    expect(statusCalls).toEqual([{ ...terminalOwner, maxWaitMs: 0 }]);
    expect(parse(result).terminal).toEqual({ available: true, owner: {
      turnId: terminalOwner.turnId, itemId: terminalOwner.itemId,
      nativeProcessId: terminalOwner.nativeProcessId, terminalGeneration: 7 }, ...exited });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });

  test('a newly admitted turn during terminal status never leaves a stale current-turn receipt', async () => {
    let reads = 0;
    const result = await readCurrentTaskForCaller(owner, async () => {
      reads++;
      return reads === 1 ? saved : { ...saved, turns: [
        ...saved.turns, { ...saved.turns[saved.turns.length - 1], id: 'successor-turn' },
      ] };
    }, 3_000, {
      list: async () => ({ data: [terminalOwner], nextCursor: null }),
      status: async () => exited,
    });
    expect(reads).toBe(2);
    expect(parse(result)).toEqual({ available: false, category: 'observation_unavailable' });
  });

  test('a changed turn status or missing readback stays unavailable after a positive terminal status', async () => {
    let reads = 0;
    const changed = await readCurrentTaskForCaller(owner, async () => {
      reads++;
      return reads === 1 ? saved : { ...saved, turns: [
        ...saved.turns.slice(0, -1),
        { ...saved.turns[saved.turns.length - 1], status: 'completed' },
      ] } as v2.Thread;
    }, 3_000, {
      list: async () => ({ data: [terminalOwner], nextCursor: null }),
      status: async () => exited,
    });
    expect(parse(changed)).toEqual({ available: false, category: 'observation_unavailable' });
    let late!: (value: v2.Thread) => void;
    reads = 0;
    const timeout = await readCurrentTaskForCaller(owner, async () => {
      reads++;
      return reads === 1 ? saved : new Promise<v2.Thread>(resolve => { late = resolve; });
    }, 5, {
      list: async () => ({ data: [terminalOwner], nextCursor: null }),
      status: async () => exited,
    });
    expect(parse(timeout)).toEqual({ available: false, category: 'observation_unavailable' });
    late(saved);
    await Promise.resolve();
    expect(parse(timeout).available).toBe(false);
  });

  test('a newer saved command in the same turn cannot retain the older terminal as current', async () => {
    let reads = 0;
    const result = await readCurrentTaskForCaller(owner, async () => {
      reads++;
      if (reads === 1) return saved;
      return { ...saved, turns: [...saved.turns.slice(0, -1), {
        ...saved.turns[saved.turns.length - 1], items: [
          ...saved.turns[saved.turns.length - 1].items,
          { type: 'commandExecution', id: 'new-command', status: 'inProgress' },
        ],
      }] } as v2.Thread;
    }, 3_000, {
      list: async () => ({ data: [terminalOwner], nextCursor: null }),
      status: async () => exited,
    });
    expect(parse(result)).toEqual({ available: false, category: 'observation_unavailable' });
  });

  test('production-style not-loaded items still join the exact native owner without saved command text', async () => {
    const bounded = { ...saved, turns: [
      { id: 'current-turn', status: 'inProgress', startedAt: 100, completedAt: null,
        itemsView: 'notLoaded', items: [] },
    ] } as unknown as v2.Thread;
    const result = await readCurrentTaskForCaller(owner, async () => bounded, 3_000, {
      list: async () => ({ data: [terminalOwner], nextCursor: null }),
      status: async () => exited,
    });
    const body = parse(result);
    expect(body.available).toBe(true);
    expect(body.command).toEqual({ observation: 'saved-items-unavailable' });
    expect(body.latestMessage).toEqual({ relation: 'unavailable' });
    expect(body.terminal).toEqual({ available: true, owner: {
      turnId: 'current-turn', itemId: 'exec-item', nativeProcessId: 'native-process',
      terminalGeneration: 7 }, ...exited });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });

  test('incomplete, absent, ambiguous and cross-thread owners never prove current terminal absence', async () => {
    let statuses = 0;
    for (const [data, nextCursor, category] of [
      [[terminalOwner], 'opaque', 'owner_page_incomplete'],
      [[{ ...terminalOwner, turnId: 'older-turn' }], null, 'not_observed'],
      [[terminalOwner, { ...terminalOwner, itemId: 'other-item' }], null, 'ambiguous_owner'],
      [[{ ...terminalOwner, threadId: otherThread }], null, 'observation_unavailable'],
    ] as const) {
      const result = await readCurrentTaskForCaller(owner, async () => saved, 3_000, {
        list: async () => ({ data: [...data], nextCursor }),
        status: async () => { statuses++; return exited; },
      });
      expect(parse(result).terminal).toEqual({ available: false, category });
    }
    expect(statuses).toBe(0);
  });

  test('stale generation and late native status stay typed unavailable without consuming a result', async () => {
    const stale = await readCurrentTaskForCaller(owner, async () => saved, 3_000, {
      list: async () => ({ data: [terminalOwner], nextCursor: null }),
      status: async () => ({ ...exited, terminalGeneration: 8 }),
    });
    expect(parse(stale).terminal).toEqual({ available: true, owner: {
      turnId: terminalOwner.turnId, itemId: terminalOwner.itemId,
      nativeProcessId: terminalOwner.nativeProcessId, terminalGeneration: 7 },
    phase: 'unknown', outputBytes: 0, outputSha256: null, outputCapReached: false,
    exitCode: null, terminalGeneration: null, observationTimedOut: false });
    let finish!: (value: typeof exited) => void;
    const late = await readCurrentTaskForCaller(owner, async () => saved, 5, {
      list: async () => ({ data: [terminalOwner], nextCursor: null }),
      status: async () => new Promise(resolve => { finish = resolve; }),
    });
    expect(parse(late).terminal).toEqual({ available: false, category: 'observation_unavailable' });
    finish(exited);
    await Promise.resolve();
    expect(parse(late).terminal.available).toBe(false);
  });

  test('a list settling after the deadline cannot dispatch a late status request', async () => {
    let finishList!: (page: { data: typeof terminalOwner[]; nextCursor: null }) => void;
    let statusCalls = 0;
    const result = await readCurrentTaskForCaller(owner, async () => saved, 5, {
      list: async () => new Promise(resolve => { finishList = resolve; }),
      status: async () => { statusCalls++; return exited; },
    });
    expect(parse(result).terminal).toEqual({ available: false, category: 'observation_unavailable' });
    finishList({ data: [terminalOwner], nextCursor: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(statusCalls).toBe(0);
    expect(parse(result).terminal.available).toBe(false);
  });

  test('native list or status refusal cannot erase the saved turn or disclose private errors', async () => {
    for (const readers of [
      { list: async () => { throw new Error('PRIVATE list refusal'); },
        status: async () => exited },
      { list: async () => ({ data: [terminalOwner], nextCursor: null }),
        status: async () => { throw new Error('PRIVATE status refusal'); } },
    ]) {
      const result = await readCurrentTaskForCaller(owner, async () => saved, 3_000, readers);
      expect(parse(result).available).toBe(true);
      expect(parse(result).turn.id).toBe('current-turn');
      expect(parse(result).terminal).toEqual({ available: false,
        category: 'observation_unavailable' });
      expect(JSON.stringify(result)).not.toContain('PRIVATE');
    }
  });

  test('oversized owner pages and malformed terminal receipts cannot establish a current command', async () => {
    let statusReads = 0;
    const oversized = await readCurrentTaskForCaller(owner, async () => saved, 3_000, {
      list: async () => ({ data: Array.from({ length: 101 }, (_, index) => ({
        ...terminalOwner, itemId: `item-${index}` })), nextCursor: null }),
      status: async () => { statusReads++; return exited; },
    });
    expect(parse(oversized).terminal).toEqual({ available: false, category: 'owner_page_incomplete' });
    expect(statusReads).toBe(0);
    const malformed = await readCurrentTaskForCaller(owner, async () => saved, 3_000, {
      list: async () => ({ data: [terminalOwner], nextCursor: null }),
      status: async () => ({ ...exited, outputSha256: 'PRIVATE invalid digest' }),
    });
    expect(parse(malformed).terminal).toEqual({ available: false, category: 'observation_unavailable' });
    expect(JSON.stringify(malformed)).not.toContain('PRIVATE');
  });

  test('unverified caller cannot invoke native snapshot or terminal readers', async () => {
    let reads = 0;
    const result = await readCurrentTaskForCaller({ threadId, verifiedCallerThreadId: otherThread },
      async () => { reads++; return saved; }, 3_000, {
        list: async () => { reads++; return { data: [terminalOwner], nextCursor: null }; },
        status: async () => { reads++; return exited; },
      });
    expect(parse(result)).toEqual({ available: false, category: 'caller_unavailable' });
    expect(reads).toBe(0);
  });
});
