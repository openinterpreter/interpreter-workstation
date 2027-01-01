import { mapLiveChatNotification, mapNotificationToUiEvents } from "./event-mapper";
import { RETIRED_PROXY_HOST } from '../../../shared/retiredModels';
import { describe, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { JSONRPCErrorCode, JSONRPCErrorException } from "json-rpc-2.0";
import {
  buildProfileFromPreset,
  getCustomPreset,
  type Profile,
} from "@/lib/codex/profiles";
import {
  type AppServerNotification,
  SERVER_METHOD,
} from "@/lib/codex/protocol";
import {
  type CodexClient,
  checkModelRoute,
  CodexService,
  extractNotificationTurnId,
  NativeCustodyPhaseError,
  NativeStartAdmissionUnconfirmed,
  onTurnEnded,
  setUnloadedThreadCarrierProvider,
  type StreamEvent,
  THREAD_LIST_DEFAULTS,
  type TurnEndedEvent,
} from "@/lib/codex/service";
import { isSubagentDirectInputRefusal, SubagentDirectInputError } from "@/lib/codex/subagent-input";
import type { v2 } from "@/schemas";
import type { JsonValue } from "@/schemas/serde_json/JsonValue";

function createTurn(id: string, status: v2.TurnStatus = "inProgress"): v2.Turn {
  return {
    id,
    status,
    items: [],
    error: null,
  };
}

function terminalPage(turns: v2.Turn[]) {
  return async (params: v2.ThreadTurnsListParams): Promise<v2.ThreadTurnsListResponse> => {
    const offset = Number(params.cursor ?? 0);
    const ordered = [...turns].reverse();
    const data = ordered.slice(offset, offset + (params.limit ?? 32)).map(turn => ({
      ...turn, itemsView: 'notLoaded' as const, items: [],
    }));
    return { data, nextCursor: offset + data.length < ordered.length ? String(offset + data.length) : null,
      backwardsCursor: null };
  };
}

describe('bounded thread page', () => {
  test('reads metadata plus one newest-first page and returns it oldest first', async () => {
    const reads: Array<v2.ThreadReadParams | v2.ThreadTurnsListParams> = [];
    const client = createFakeClient({
      threadRead: async (params) => {
        reads.push(params);
        return { thread: { id: 'thr_new', preview: 'p', createdAt: 1, updatedAt: 2, path: '/saved.jsonl',
          cwd: '/workspace', name: 'Named', status: { type: 'active', activeFlags: [] }, turns: [] } as unknown as v2.Thread };
      },
      threadTurnsList: async (params) => {
        reads.push(params);
        return { data: [
          { ...createTurn('turn_3', 'inProgress'), itemsView: 'full' },
          { ...createTurn('turn_2', 'completed'), itemsView: 'full' },
        ] as v2.Turn[], nextCursor: 'opaque-older', backwardsCursor: 'opaque-newer' };
      },
    }).client;

    const page = await new CodexService(client).readThreadPage('thr_new', { limit: 2, cursor: 'opaque-before' });

    assert.deepEqual(page.thread.turns.map(turn => turn.id), ['turn_2', 'turn_3']);
    assert.equal(page.nextCursor, 'opaque-older');
    assert.equal(page.thread.status.type, 'active');
    assert.equal(page.thread.path, '/saved.jsonl');
    assert.equal(page.thread.name, 'Named');
    assert.deepEqual(reads, [
      { threadId: 'thr_new', includeTurns: false },
      { threadId: 'thr_new', limit: 2, sortDirection: 'desc', itemsView: 'full', cursor: 'opaque-before' },
    ]);
  });

  test('reports the last page with a null cursor and omits an absent cursor', async () => {
    let listed: v2.ThreadTurnsListParams | undefined;
    const client = createFakeClient({
      threadTurnsList: async (params) => {
        listed = params;
        return { data: [{ ...createTurn('only', 'completed'), itemsView: 'full' } as v2.Turn],
          nextCursor: null, backwardsCursor: null };
      },
    }).client;
    const page = await new CodexService(client).readThreadPage('thr_new', { limit: 24 });
    assert.equal(page.nextCursor, null);
    assert.equal(listed && 'cursor' in listed, false);
  });

  test('rejects a page whose next cursor is omitted rather than reporting the end', async () => {
    for (const cursor of [{}, { nextCursor: undefined }, { nextCursor: 7 }]) {
      const client = createFakeClient({
        threadTurnsList: async () => ({ data: [{ ...createTurn('only', 'completed'), itemsView: 'full' } as v2.Turn],
          backwardsCursor: null, ...cursor } as unknown as v2.ThreadTurnsListResponse),
      }).client;
      await assert.rejects(new CodexService(client).readThreadPage('thr_new', { limit: 24 }),
        /Invalid native turn page/);
    }
  });

  test('rejects a next cursor that the history route would refuse as input', async () => {
    for (const nextCursor of ['', 'a'.repeat(1025), 'bad\ncursor', 7, { page: 'x' }, ['x']]) {
      const client = createFakeClient({
        threadTurnsList: async () => ({ data: [{ ...createTurn('only', 'completed'), itemsView: 'full' } as v2.Turn],
          backwardsCursor: null, nextCursor } as unknown as v2.ThreadTurnsListResponse),
      }).client;
      await assert.rejects(new CodexService(client).readThreadPage('thr_new', { limit: 24 }),
        /Invalid native turn page/, `nextCursor ${JSON.stringify(nextCursor)}`);
    }
  });

  test('rejects an oversized or summary page and a mismatched thread', async () => {
    const oversized = createFakeClient({
      threadTurnsList: async () => ({ data: [
        { ...createTurn('a', 'completed'), itemsView: 'full' },
        { ...createTurn('b', 'completed'), itemsView: 'full' },
      ] as v2.Turn[], nextCursor: null, backwardsCursor: null }),
    }).client;
    await assert.rejects(new CodexService(oversized).readThreadPage('thr_new', { limit: 1 }),
      /Invalid native turn page/);
    const summary = createFakeClient({
      threadTurnsList: async () => ({ data: [{ ...createTurn('a', 'completed'), itemsView: 'summary' } as v2.Turn],
        nextCursor: null, backwardsCursor: null }),
    }).client;
    await assert.rejects(new CodexService(summary).readThreadPage('thr_new', { limit: 1 }),
      /Invalid native turn page/);
    const base = createFakeClient().client;
    const mismatched = createFakeClient({ threadRead: params => base.threadRead({ ...params, threadId: 'thr_new' }) });
    await assert.rejects(new CodexService(mismatched.client).readThreadPage('thr_other', { limit: 1 }),
      /identity mismatch/);
  });
});

describe('stream admission preflight', () => {
  test('bounds a silent connected preflight without a second read', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const client = createFakeClient({}).client;
    client.connectedRuntimeGeneration = () => 7;
    let calls = 0;
    let reply!: (value: v2.ThreadTurnsListResponse) => void;
    client.threadTurnsList = () => {
      calls++;
      return new Promise(resolve => { reply = resolve; });
    };
    client.threadRead = async () => assert.fail('must not hydrate thread history');
    await assert.rejects(new CodexService(client).readLatestTurnForAdmission(id, 15),
      { phase: 'thread_read', category: 'deadline' });
    reply({ data: [], nextCursor: null, backwardsCursor: null });
    await Promise.resolve();
    assert.equal(calls, 1);
  });

  test('uses one pinned latest-turn read and refuses a late or replacement-generation response', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const client = createFakeClient({}).client;
    let generation: number | undefined;
    let calls = 0;
    let now = 0;
    let mode: 'deadline' | 'replaced' | 'healthy' = 'deadline';
    const turn = { ...createTurn('turn_latest', 'completed'), itemsView: 'full' } as v2.Turn;
    client.connectedRuntimeGeneration = () => generation;
    client.threadRead = async () => assert.fail('must not hydrate thread history');
    client.startTurn = async () => assert.fail('preflight must not dispatch');
    client.threadTurnsList = async (params, expected) => {
      calls++;
      assert.deepEqual(params, { threadId: id, limit: 1, sortDirection: 'desc', itemsView: 'full' });
      assert.equal(expected, 7);
      if (mode === 'deadline') now += 10;
      if (mode === 'replaced') generation = 8;
      return { data: [turn], nextCursor: 'older_1', backwardsCursor: null };
    };
    const service = new CodexService(client);
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const read = () => service.readLatestTurnForAdmission(id, 10);
      await assert.rejects(read(), { phase: 'thread_read', category: 'native_unavailable' });
      assert.equal(calls, 0);
      generation = 7;
      await assert.rejects(read(), { phase: 'thread_read', category: 'deadline' });
      assert.equal(calls, 1);
      mode = 'replaced';
      await assert.rejects(read(), { phase: 'thread_read', category: 'native_unavailable' });
      assert.equal(calls, 2);
      generation = 7;
      mode = 'healthy';
      assert.equal(await read(), turn);
      assert.equal(calls, 3);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('native custody metadata', () => {
  for (const [count, commands] of [[221, 88], [73, 39]] as const) {
    test(`terminal custody with ${count} items and ${commands} commands does not require a command snapshot`, async () => {
      const client = createFakeClient({}).client;
      const items = Array.from({ length: count }, (_, i) => i < count - commands
        ? { type: 'agentMessage', id: 'msg_' + i, text: 'PRIVATE MESSAGE' }
        : { type: 'commandExecution', id: 'cmd_' + i, status: 'completed', exitCode: 0,
          aggregatedOutput: 'PRIVATE OUTPUT' });
      const turn = { ...createTurn('latest', 'completed'), itemsView: 'full', items } as v2.Turn;
      client.threadTurnsList = async () => ({ data: [turn], nextCursor: null, backwardsCursor: null });
      const service = new CodexService(client);
      const result = await service.readNativeCustody('thr_new');
      assert.equal(result.lastTurnId, 'latest');
      assert.equal(result.lastTurnStatus, 'completed');
      assert.equal(result.queuedSubmissionCount, 0);
      assert.equal('commandSessionSnapshot' in result, false);
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE|cmd_/);
      assert.equal((await service.readNativeCustody('thr_new', undefined, undefined, undefined, true)).lastTurnId, 'latest');
      const inspect = () => service.readNativeCustody('thr_new', undefined, undefined, undefined, false, 'command-sessions');
      const diagnostic = await inspect();
      assert.deepEqual(diagnostic.commandSessionSnapshot, {
        scope: 'native-thread-read-not-os-process-custody', observation: 'unavailable-over-limit',
        observationTurnId: 'latest', observationTurnStatus: 'completed', sessions: null,
        commandCount: commands, inProgressCommandCount: 0,
      });
      assert.doesNotMatch(JSON.stringify(diagnostic), /PRIVATE|cmd_/);
      const tail = items[count - 1]!;
      tail.status = 'inProgress';
      for (const quiescent of [true, false]) {
        await assert.rejects(service.readNativeCustody('thr_new', undefined, undefined, undefined, quiescent),
          { phase: 'thread_read', category: 'native_unavailable' });
      }
      tail.status = 'completed';
      tail.id = 'malformed id';
      await assert.rejects(service.readNativeCustody('thr_new'), { phase: 'thread_read', category: 'native_unavailable' });
      await assert.rejects(inspect(), { phase: 'thread_read', category: 'native_unavailable' });
    });
  }

  test('reports active custody and a queued submission with an active command beyond the snapshot bound', async () => {
    const client = createFakeClient({}).client;
    client.threadRead = async () => ({ thread: {
      id: 'thr_new', status: { type: 'active', activeFlags: [] }, turns: [],
    } as v2.Thread });
    const items = Array.from({ length: 39 }, (_, i) => ({
      type: 'commandExecution', id: 'cmd_' + i, status: i === 38 ? 'inProgress' : 'completed',
    }));
    const turn = { ...createTurn('active'), itemsView: 'full', items } as v2.Turn;
    client.threadTurnsList = async () => ({ data: [turn], nextCursor: null, backwardsCursor: null });
    client.threadQueueList = async () => ({ data: [
      { id: 'pending', clientUserMessageId: 'original', input: [] },
    ], nextCursor: null });
    const service = new CodexService(client);
    const result = await service.readNativeCustody('thr_new');
    assert.equal(result.status, 'active');
    assert.equal(result.lastTurnStatus, 'inProgress');
    assert.deepEqual(result.queuedSubmissions, [{ id: 'pending', clientUserMessageId: 'original' }]);
    assert.equal('commandSessionSnapshot' in result, false);
    await assert.rejects(service.readNativeCustody('thr_new', undefined, undefined, undefined, true),
      { phase: 'thread_read', category: 'native_unavailable' });
    items[38]!.id = items[0]!.id;
    await assert.rejects(service.readNativeCustody('thr_new'), { phase: 'thread_read', category: 'native_unavailable' });
  });

  for (const projection of [undefined, 'command-sessions'] as const) {
    test(`a late oversized verification page cannot authorize another queue read (${projection ?? 'metadata'})`, async () => {
      const client = createFakeClient({}).client;
      const items = Array.from({ length: 221 }, (_, i) => ({ type: 'agentMessage', id: 'item_' + i, text: '' }));
      const turn = { ...createTurn('latest', 'completed'), itemsView: 'full', items } as v2.Turn;
      let pages = 0;
      let queues = 0;
      let release!: () => void;
      client.threadTurnsList = async () => {
        if (++pages === 2) await new Promise<void>(resolve => { release = resolve; });
        return { data: [turn], nextCursor: null, backwardsCursor: null };
      };
      client.threadQueueList = async () => { queues++; return { data: [], nextCursor: null }; };
      const phases: string[] = [];
      await assert.rejects(new CodexService(client).readNativeCustody('thr_new', 30,
        (phase, status) => phases.push(phase + ':' + status), undefined, false, projection),
        { phase: 'thread_read', category: 'deadline' });
      release();
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(phases.at(-1), 'thread_read:late_completed');
      assert.equal(queues, 1);
    });
  }

  test('inspects only metadata and the latest full turn, never hydrated history', async () => {
    const client = createFakeClient({}).client;
    const reads: Array<{ includeTurns?: boolean; itemsView?: string; limit?: number }> = [];
    const original = client.threadRead.bind(client);
    client.threadRead = async (params) => {
      reads.push({ includeTurns: params.includeTurns });
      return original(params);
    };
    client.threadTurnsList = async (params) => {
      reads.push({ itemsView: params.itemsView, limit: params.limit });
      return { data: [{ ...createTurn('latest', 'completed'), itemsView: 'full' } as v2.Turn],
        nextCursor: 'older', backwardsCursor: null };
    };
    const result = await new CodexService(client).readNativeCustody('thr_new');
    assert.equal(result.lastTurnId, 'latest');
    assert.deepEqual(reads, [
      { includeTurns: false }, { itemsView: 'full', limit: 1 },
      { includeTurns: false }, { itemsView: 'full', limit: 1 },
    ]);
  });
  test('fails closed when latest native turn advances during queue observation', async () => {
    const client = createFakeClient({}).client;
    let pageNumber = 0;
    client.threadTurnsList = async () => ({ data: [
      { ...createTurn(++pageNumber === 1 ? 'prior' : 'advanced', 'completed'), itemsView: 'full' } as v2.Turn,
    ], nextCursor: null, backwardsCursor: null });
    await assert.rejects(new CodexService(client).readNativeCustody('thr_new'),
      { phase: 'thread_read', category: 'native_unavailable' });
  });
  test('fails closed when the native queue changes after latest-turn verification', async () => {
    const client = createFakeClient({}).client;
    let queueReads = 0;
    client.threadQueueList = async () => ({ data: [
      { id: ++queueReads === 1 ? 'pending' : 'new_pending', clientUserMessageId: 'stable', input: [] },
    ], nextCursor: null });
    await assert.rejects(new CodexService(client).readNativeCustody('thr_new'),
      { phase: 'queue_read', category: 'native_unavailable' });
  });
  test('exact historical turn receipt times out without claiming failure or cancelling late native read', async () => {
    const id = '00000000-0000-4000-8000-000000000042';
    const client = createFakeClient({}).client;
    let resolveRead: ((value: Awaited<ReturnType<typeof client.threadRead>>) => void) | undefined;
    client.threadRead = () => new Promise((resolve) => { resolveRead = resolve; });
    const phases: string[] = [];
    await assert.rejects(new CodexService(client).readNativeTurnReceipt(id, 'turn_one', 5,
      (phase, status) => phases.push(`${phase}:${status}`)),
    { phase: 'thread_read', category: 'deadline' });
    assert.deepEqual(phases, ['thread_read:started']);
    resolveRead!({ thread: { id, status: { type: 'idle' }, turns: [createTurn('turn_one', 'completed')] } as v2.Thread });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(phases, ['thread_read:started', 'thread_read:late_completed']);
  });
  test('binds active command observation to the exact current native thread read, never an OS PID assertion', async () => {
    const id = '00000000-0000-4000-8000-000000000042';
    const client = createFakeClient({}).client;
    client.threadRead = async () => ({ thread: {
      id, status: { type: 'active', activeFlags: [] }, turns: [],
    } as v2.Thread });
    client.threadTurnsList = async () => ({ data: [{ ...createTurn('turn_active'), itemsView: 'full', items: [
      { type: 'commandExecution', id: 'cmd_1', processId: 'native_process_1',
        status: 'inProgress', aggregatedOutput: 'PRIVATE OUTPUT', exitCode: null },
    ] } as v2.Turn], nextCursor: null, backwardsCursor: null });
    client.threadQueueList = async () => ({ data: [], nextCursor: null });
    const result = await new CodexService(client).readNativeCustody(id, undefined, undefined, undefined,
      false, 'command-sessions');
    assert.ok(result.commandSessionSnapshot?.sessions);
    assert.deepEqual(result.commandSessionSnapshot.sessions.map(({ itemId, processId, nativeTurnActiveAtRead }) =>
      ({ itemId, processId, nativeTurnActiveAtRead })),
    [{ itemId: 'cmd_1', processId: 'native_process_1', nativeTurnActiveAtRead: true }]);
    assert.equal(result.commandSessionSnapshot.scope, 'native-thread-read-not-os-process-custody');
    assert.equal(result.commandSessionSnapshot.observationTurnId, 'turn_active');
    assert.equal(result.commandSessionSnapshot.observationTurnStatus, 'inProgress');
    assert.equal(result.commandSessionSnapshot.observation, 'last-native-turn-only');
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE OUTPUT/);
  });
  test('links one exact persisted client ID to its native user item and saved command, not another turn', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const client = createFakeClient({ threadRead: async ({ includeTurns }) => {
      assert.equal(includeTurns, false);
      return { thread: { id, status: { type: 'idle' }, turns: [] } as v2.Thread };
    } }).client;
    client.threadTurnsList = async () => ({ data: [
      { ...createTurn('turn_other', 'completed'), itemsView: 'full', items: [
        { type: 'userMessage', id: 'user_other', clientId: 'other_2', content: [{ type: 'text', text: 'OTHER PRIVATE' }] },
      ] },
      { ...createTurn('turn_one', 'completed'), itemsView: 'full', items: [
        { type: 'userMessage', id: 'user_one', clientId: 'owned_1', content: [{ type: 'text', text: 'PRIVATE INPUT' }] },
        { type: 'commandExecution', id: 'cmd_one', processId: 'process_1', status: 'completed',
          aggregatedOutput: 'PRIVATE OUTPUT', exitCode: 0 },
      ] },
    ] as v2.Turn[], nextCursor: null, backwardsCursor: null });
    client.threadQueueList = async () => ({ data: [], nextCursor: null });
    const receipt = await new CodexService(client).readNativeSubmissionCustody(id, 'owned_1');
    assert.equal(receipt.linkage, 'native_user_item');
    assert.equal(receipt.nativeMatch?.turnId, 'turn_one');
    assert.equal(receipt.nativeMatch?.userItemId, 'user_one');
    assert.equal(receipt.nativeMatch?.commandSessions[0]?.processId, 'process_1');
    assert.equal(receipt.nativeMatch?.commandSessions[0]?.exitCode, 0);
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE|OTHER/);
  });
  test('exact saved submission readback releases only the original terminal start fence', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const readGenerations: Array<number | undefined> = [];
    const client = createFakeClient({}).client;
    client.threadRead = async (_params, expected) => {
      readGenerations.push(expected);
      return { thread: { id, turns: [], status: { type: 'idle' } } as v2.Thread };
    };
    const service = new CodexService(client);
    const fence = (service as unknown as { threadAdmissions:
      import('./thread-admission-fence').ThreadAdmissionFence }).threadAdmissions;
    let generation = 1;
    let connected = true;
    client.connectedRuntimeGeneration = () => connected ? generation : undefined;
    let sends = 0;
    let loseReceipt = false;
    client.startTurn = async (params, expectedGeneration, beforeDispatch) => {
      assert.equal(params.threadId, id);
      assert.equal(params.clientUserMessageId, 'owned_1');
      assert.equal(expectedGeneration, generation);
      if (!loseReceipt) throw new Error('pre-send preparation failed');
      assert.ok(beforeDispatch);
      beforeDispatch();
      sends++;
      throw new Error('native start receipt deadline');
    };
    const run = () => service.runTurn({ threadId: id, clientUserMessageId: 'owned_1',
      message: 'owned input', model: 'test-model', onEvent: () => {} });
    await assert.rejects(run(), /pre-send preparation failed/);
    assert.equal(sends, 0);
    loseReceipt = true;
    await assert.rejects(run(), error => error instanceof NativeStartAdmissionUnconfirmed &&
      error.threadId === id && error.clientUserMessageId === 'owned_1');
    assert.equal(sends, 1);
    await assert.rejects(run(), /transition_in_progress/);
    assert.equal(sends, 1);
    let status: v2.TurnStatus = 'inProgress';
    client.threadTurnsList = async (_params, expected) => {
      readGenerations.push(expected);
      return { data: [{ ...createTurn('turn_exact', status), itemsView: 'full', items: [
      { type: 'userMessage', id: 'user_exact', clientId: 'owned_1', content: [] },
      ] }] as v2.Turn[], nextCursor: null, backwardsCursor: null };
    };
    let reconnectDuringRead = false;
    let queuedClientId = 'owned_1';
    client.threadQueueList = async (_params, expected) => {
      readGenerations.push(expected);
      if (reconnectDuringRead) generation++;
      return { data: [{ id: 'queue_1', clientUserMessageId: queuedClientId }], nextCursor: null };
    };
    assert.equal((await service.readNativeSubmissionCustody(id, 'owned_1')).nativeMatch?.status, 'inProgress');
    const admit = () => fence.admit(id, async () => 'admitted');
    await assert.rejects(admit(), /transition_in_progress/);
    status = 'completed';
    assert.equal((await service.readNativeSubmissionCustody(id, 'another')).linkage, 'not_observed');
    await assert.rejects(admit(), /transition_in_progress/);
    const contradictory = await service.readNativeSubmissionCustody(id, 'owned_1');
    assert.equal(contradictory.nativeMatch?.status, 'completed');
    assert.deepEqual(contradictory.queuedSubmissionIds, ['queue_1']);
    await assert.rejects(admit(), /transition_in_progress/);
    queuedClientId = 'unrelated';
    readGenerations.length = 0;
    connected = false;
    await assert.rejects(service.readNativeSubmissionCustody(id, 'owned_1'),
      { phase: 'thread_read', category: 'native_unavailable' });
    assert.deepEqual(readGenerations, []);
    await assert.rejects(admit(), /transition_in_progress/);
    connected = true;
    reconnectDuringRead = true;
    await assert.rejects(service.readNativeSubmissionCustody(id, 'owned_1'),
      { phase: 'queue_read', category: 'native_unavailable' });
    assert.deepEqual(readGenerations, [1, 1, 1]);
    await assert.rejects(admit(), /transition_in_progress/);
    reconnectDuringRead = false;
    assert.equal((await service.readNativeSubmissionCustody(id, 'owned_1')).nativeMatch?.turnId, 'turn_exact');
    assert.deepEqual(readGenerations, [1, 1, 1, 2, 2, 2]);
    assert.equal(await admit(), 'admitted');
    assert.equal(sends, 1);
  });
  test('an empty nonterminal queue page cannot release an exact admission fence', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const client = createFakeClient({ threadRead: async () => ({ thread:
      { id, turns: [], status: { type: 'idle' } } as v2.Thread }) }).client;
    client.connectedRuntimeGeneration = () => 7;
    const service = new CodexService(client);
    const fence = (service as unknown as { threadAdmissions:
      import('./thread-admission-fence').ThreadAdmissionFence }).threadAdmissions;
    await fence.transition(id, async lease => { lease.requireReconciliation('owned_1'); });
    client.threadTurnsList = async () => ({ data: [{ ...createTurn('turn_exact', 'completed'),
      itemsView: 'full', items: [{ type: 'userMessage', id: 'user_exact', clientId: 'owned_1', content: [] }],
    }] as v2.Turn[], nextCursor: null, backwardsCursor: null });
    const cursors: Array<string | null | undefined> = [];
    let invalidPage = true;
    client.threadQueueList = async ({ cursor }) => {
      cursors.push(cursor);
      return { data: [], nextCursor: invalidPage && cursor === null ? '1' : null };
    };
    await assert.rejects(service.readBoundedStartReceipt(id, 'owned_1'),
      { phase: 'queue_read', category: 'native_unavailable' });
    assert.deepEqual(cursors, [null]);
    const admit = () => fence.admit(id, async () => 'admitted');
    await assert.rejects(admit(), /transition_in_progress/);
    invalidPage = false;
    assert.equal(await service.readBoundedStartReceipt(id, 'owned_1'), 'turn_exact');
    assert.deepEqual(cursors, [null, null]);
    assert.equal(await admit(), 'admitted');
  });

  test('an elapsed custody phase cannot release an exact admission fence before the timer runs', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const client = createFakeClient({ threadRead: async () => ({ thread:
      { id, turns: [], status: { type: 'idle' } } as v2.Thread }) }).client;
    client.connectedRuntimeGeneration = () => 7;
    const service = new CodexService(client);
    const fence = (service as unknown as { threadAdmissions:
      import('./thread-admission-fence').ThreadAdmissionFence }).threadAdmissions;
    await fence.transition(id, async lease => { lease.requireReconciliation('owned_1'); });
    let now = 0;
    let expireAt: 'thread_read' | 'queue_read' | null = 'thread_read';
    let queueReads = 0;
    client.threadTurnsList = async () => {
      if (expireAt === 'thread_read') now += 100;
      return { data: [{ ...createTurn('turn_exact', 'completed'), itemsView: 'full', items: [
        { type: 'userMessage', id: 'user_exact', clientId: 'owned_1', content: [] },
      ] }] as v2.Turn[], nextCursor: null, backwardsCursor: null };
    };
    client.threadQueueList = async () => {
      queueReads++;
      if (expireAt === 'queue_read') now += 100;
      return { data: [], nextCursor: null };
    };
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const phases: string[] = [];
      const read = () => service.readNativeSubmissionCustody(id, 'owned_1', 100,
        (phase, status) => phases.push(`${phase}:${status}`));
      const admit = () => fence.admit(id, async () => 'admitted');
      await assert.rejects(read(), { phase: 'thread_read', category: 'deadline' });
      assert.deepEqual(phases.splice(0), ['thread_read:started', 'thread_read:late_completed']);
      assert.equal(queueReads, 0);
      await assert.rejects(admit(), /transition_in_progress/);

      expireAt = 'queue_read';
      await assert.rejects(read(), { phase: 'queue_read', category: 'deadline' });
      assert.deepEqual(phases, ['thread_read:started', 'thread_read:completed',
        'queue_read:started', 'queue_read:late_completed']);
      assert.equal(queueReads, 1);
      await assert.rejects(admit(), /transition_in_progress/);

      expireAt = null;
      assert.equal((await read()).nativeMatch?.turnId, 'turn_exact');
      assert.equal(await admit(), 'admitted');
    } finally {
      clock.mockRestore();
    }
  });
  test('reads a reopened start offer without a process-local fence, reconnect or false terminal receipt', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const client = createFakeClient({}).client;
    const calls: Array<[string, number | undefined]> = [];
    let generation: number | undefined;
    let status: v2.TurnStatus = 'completed';
    let savedClientId = 'wake_1';
    let queued = false;
    let partial = false;
    let dropGeneration = false;
    client.connectedRuntimeGeneration = () => generation;
    client.threadRead = async (_params, expected) => {
      calls.push(['shell', expected]);
      return { thread: { id, turns: [], status: { type: 'idle' } } as v2.Thread };
    };
    client.threadTurnsList = async (_params, expected) => {
      calls.push(['turns', expected]);
      return { data: [{ ...createTurn('turn_exact', status), itemsView: partial ? 'notLoaded' : 'full', items: [
        { type: 'userMessage', id: 'user_exact', clientId: savedClientId, content: [] },
      ] }] as v2.Turn[], nextCursor: null, backwardsCursor: null };
    };
    client.threadQueueList = async (_params, expected) => {
      calls.push(['queue', expected]);
      if (dropGeneration) generation = 8;
      return { data: queued ? [{ id: 'queue_1', clientUserMessageId: 'wake_1' }] : [], nextCursor: null };
    };
    client.startTurn = async () => assert.fail('receipt read must not start a turn');
    client.resumeThread = async () => assert.fail('receipt read must not resume a thread');
    const service = new CodexService(client);
    const read = () => service.readBoundedStartReceipt(id, 'wake_1');
    await assert.rejects(read(), { phase: 'thread_read', category: 'native_unavailable' });
    assert.deepEqual(calls, []);
    generation = 7;
    assert.equal(await read(), 'turn_exact');
    assert.deepEqual(calls, [['shell', 7], ['turns', 7], ['queue', 7]]);
    status = 'inProgress';
    assert.equal(await read(), null);
    status = 'failed';
    queued = true;
    assert.equal(await read(), null);
    queued = false;
    savedClientId = 'different_input';
    assert.equal(await read(), null);
    savedClientId = 'wake_1';
    partial = true;
    await assert.rejects(read(), { phase: 'thread_read', category: 'native_unavailable' });
    partial = false;
    dropGeneration = true;
    await assert.rejects(read(), { phase: 'queue_read', category: 'native_unavailable' });
    assert.deepEqual(calls.slice(-3), [['shell', 7], ['turns', 7], ['queue', 7]]);
  });
  test('pages an exact submission without hydrating the thread and rejects duplicates across pages', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const reads: Array<{ includeTurns?: boolean; cursor?: string | null; itemsView?: string }> = [];
    const client = createFakeClient({ threadRead: async params => {
      reads.push({ includeTurns: params.includeTurns });
      assert.equal(params.includeTurns, false);
      return { thread: { id, status: { type: 'idle' }, turns: [] } as v2.Thread };
    } }).client;
    const makePage = (turnId: string) => ({ ...createTurn(turnId, 'completed'), itemsView: 'full' as const,
      items: [{ type: 'userMessage', id: `user_${turnId}`, clientId: 'owned_1',
        content: [{ type: 'text', text: 'PRIVATE INPUT' }] }] }) as v2.Turn;
    let duplicate = false;
    client.threadTurnsList = async params => {
      reads.push({ cursor: params.cursor, itemsView: params.itemsView });
      return params.cursor === 'older'
        ? { data: duplicate ? [makePage('older')] : [], nextCursor: null, backwardsCursor: null }
        : { data: [makePage('newer')], nextCursor: 'older', backwardsCursor: null };
    };
    const service = new CodexService(client);
    const first = await service.readNativeSubmissionCustody(id, 'owned_1');
    assert.equal(first.linkage, 'native_user_item');
    assert.equal(first.nativeMatch?.turnId, 'newer');
    assert.equal(first.custodyVerified, true);
    assert.deepEqual(reads, [
      { includeTurns: false }, { cursor: undefined, itemsView: 'full' },
      { cursor: 'older', itemsView: 'full' },
    ]);
    duplicate = true;
    const second = await service.readNativeSubmissionCustody(id, 'owned_1');
    assert.equal(second.linkage, 'ambiguous');
    assert.equal(second.nativeMatch, null);
    assert.equal(second.custodyVerified, false);
    assert.doesNotMatch(JSON.stringify(second), /PRIVATE/);
  });
  test('an incomplete or cyclic native turn page cannot become a negative admission result', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const client = createFakeClient({ threadRead: async () => ({ thread:
      { id, turns: [], status: { type: 'idle' } } as v2.Thread }) }).client;
    client.threadTurnsList = async () => ({ data: [{ ...createTurn('turn_1', 'completed'), itemsView: 'full' } as v2.Turn],
      nextCursor: 'loop', backwardsCursor: null });
    await assert.rejects(new CodexService(client).readNativeSubmissionCustody(id, 'missing_1'),
      { phase: 'thread_read', category: 'native_unavailable' });
  });
  test('a saved history beyond the bounded paginated scan remains unknown, not empty', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const client = createFakeClient({ threadRead: async () => ({ thread:
      { id, turns: [], status: { type: 'idle' } } as v2.Thread }) }).client;
    client.threadTurnsList = async params => {
      const offset = Number(params.cursor ?? '0');
      const data = Array.from({ length: 20 }, (_, index) => ({
        ...createTurn(`turn_${offset + index}`, 'completed'), itemsView: 'full' as const,
      })) as v2.Turn[];
      return { data, nextCursor: String(offset + 20), backwardsCursor: null };
    };
    await assert.rejects(new CodexService(client).readNativeSubmissionCustody(id, 'missing_1'),
      { phase: 'thread_read', category: 'native_unavailable' });
  });
  test('reopened start custody requires an explicit complete, acyclic history', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    for (const cursors of [[undefined], [''], [0], ['older_a', 'older_b', 'older_a', null]]) {
      const client = createFakeClient({ threadRead: async () => ({ thread:
        { id, turns: [], status: { type: 'idle' } } as v2.Thread }) }).client;
      client.connectedRuntimeGeneration = () => 7;
      let pages = 0;
      let queueReads = 0;
      client.threadTurnsList = async (_params, generation) => {
        assert.equal(generation, 7);
        const index = pages++;
        const turn = { ...createTurn(`turn_${index}`, 'completed'), itemsView: 'full',
          items: index === 0 ? [
            { type: 'userMessage', id: 'user_exact', clientId: 'wake_1', content: [] },
          ] : [] } as v2.Turn;
        return { data: [turn], nextCursor: cursors[index], backwardsCursor: null } as v2.ThreadTurnsListResponse;
      };
      client.threadQueueList = async () => {
        queueReads++;
        return { data: [], nextCursor: null };
      };
      await assert.rejects(new CodexService(client).readBoundedStartReceipt(id, 'wake_1'),
        { phase: 'thread_read', category: 'native_unavailable' });
      assert.equal(pages, cursors.length === 4 ? 3 : 1);
      assert.equal(queueReads, 0);
    }
  });
  test('a repeated native turn across advancing pages cannot settle an uncertain admission', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const client = createFakeClient({ threadRead: async () => ({ thread:
      { id, turns: [], status: { type: 'idle' } } as v2.Thread }) }).client;
    client.connectedRuntimeGeneration = () => 7;
    let repeatTurn = true;
    let queueReads = 0;
    client.threadTurnsList = async ({ cursor }, generation) => {
      assert.equal(generation, 7);
      const turn = cursor
        ? { ...createTurn(repeatTurn ? 'turn_exact' : 'turn_older', 'inProgress'), itemsView: 'full', items: [] }
        : { ...createTurn('turn_exact', 'completed'), itemsView: 'full', items: [
          { type: 'userMessage', id: 'user_exact', clientId: 'wake_1', content: [] },
        ] };
      return { data: [turn as v2.Turn], nextCursor: cursor ? null : 'older_1', backwardsCursor: null };
    };
    client.threadQueueList = async () => {
      queueReads++;
      return { data: [], nextCursor: null };
    };
    client.startTurn = async () => assert.fail('receipt read must not start a turn');
    client.resumeThread = async () => assert.fail('receipt read must not resume a thread');
    const service = new CodexService(client);
    const fence = (service as unknown as { threadAdmissions:
      import('./thread-admission-fence').ThreadAdmissionFence }).threadAdmissions;
    await fence.transition(id, async lease => { lease.requireReconciliation('wake_1'); });
    const read = () => service.readBoundedStartReceipt(id, 'wake_1');
    const admit = () => fence.admit(id, async () => 'admitted');
    await assert.rejects(read(), { phase: 'thread_read', category: 'native_unavailable' });
    assert.equal(queueReads, 0);
    await assert.rejects(admit(), /transition_in_progress/);
    repeatTurn = false;
    assert.equal(await read(), 'turn_exact');
    assert.equal(queueReads, 1);
    assert.equal(await admit(), 'admitted');
  });
  test('a late thread shell cannot start a history scan or turn a deadline into empty custody', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    let complete!: (value: { thread: v2.Thread }) => void;
    let calls = 0;
    const client = createFakeClient({ threadRead: () => ++calls === 1
      ? new Promise(resolve => { complete = resolve; })
      : Promise.resolve({ thread: { id, turns: [], status: { type: 'idle' } } as v2.Thread }) }).client;
    client.threadQueueList = async () => ({ data: [], nextCursor: null });
    let turnPages = 0;
    client.threadTurnsList = async () => {
      turnPages++;
      return { data: [], nextCursor: null, backwardsCursor: null };
    };
    const service = new CodexService(client);
    const phases: string[] = [];
    await assert.rejects(service.readNativeSubmissionCustody(id, 'known_1', 1,
      (phase, status) => { phases.push(`${phase}:${status}`); }),
      (error: unknown) => error instanceof NativeCustodyPhaseError && error.phase === 'thread_read' && error.category === 'deadline');
    complete({ thread: { id, turns: [], status: { type: 'idle' } } as v2.Thread });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(phases, ['thread_read:started', 'thread_read:late_failed']);
    assert.equal(turnPages, 0);
    const receipt = await service.readNativeSubmissionCustody(id, 'known_1', 100);
    assert.equal(receipt.linkage, 'not_observed');
    assert.equal(turnPages, 1);
    assert.equal(receipt.commandSessionScope, 'saved-native-turn-only-not-live-process-custody');
  });
  test('an unresolved queue read is unknown, and late native queue completion stays separate', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const client = createFakeClient({ threadRead: async () => ({ thread:
      { id, turns: [], status: { type: 'idle' } } as v2.Thread }) }).client;
    let complete!: (value: { data: []; nextCursor: null }) => void;
    client.threadQueueList = () => new Promise(resolve => { complete = resolve; });
    const phases: string[] = [];
    await assert.rejects(new CodexService(client).readNativeSubmissionCustody(id, 'owned_2', 30,
      (phase, status) => { phases.push(`${phase}:${status}`); }),
      (error: unknown) => error instanceof NativeCustodyPhaseError && error.phase === 'queue_read' && error.category === 'deadline');
    complete({ data: [], nextCursor: null });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(phases, ['thread_read:started', 'thread_read:completed',
      'queue_read:started', 'queue_read:late_completed']);
  });
  test('late exact submission pages never issue another native request', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    for (const delayed of ['thread_read', 'queue_read'] as const) {
      const client = createFakeClient({ threadRead: async () => ({ thread:
        { id, turns: [], status: { type: 'idle' } } as v2.Thread }) }).client;
      let release!: () => void;
      let sawLate!: (status: string) => void;
      const late = new Promise<string>(resolve => { sawLate = resolve; });
      let turnPages = 0;
      let queuePages = 0;
      client.threadTurnsList = async () => {
        turnPages++;
        if (delayed !== 'thread_read' || turnPages > 1) {
          return { data: [], nextCursor: null, backwardsCursor: null };
        }
        await new Promise<void>(resolve => { release = resolve; });
        return { data: [{ ...createTurn('turn_one', 'completed'), itemsView: 'full' } as v2.Turn],
          nextCursor: 'older', backwardsCursor: null };
      };
      client.threadQueueList = async () => {
        queuePages++;
        if (queuePages > 1) return { data: [], nextCursor: null };
        await new Promise<void>(resolve => { release = resolve; });
        return { data: [{ id: 'queued_1', clientUserMessageId: 'exact_1', input: [] }], nextCursor: '1' };
      };
      await assert.rejects(new CodexService(client).readNativeSubmissionCustody(id, 'exact_1', 30,
        (phase, status) => { if (phase === delayed && status.startsWith('late_')) sawLate(status); }),
      { phase: delayed, category: 'deadline' });
      release();
      assert.equal(await late, 'late_failed');
      assert.equal(turnPages, 1);
      assert.equal(queuePages, delayed === 'thread_read' ? 0 : 1);
    }
  });
  test('reads only the exact saved native turn and returns no transcript or process output', async () => {
    const fake = createFakeClient({ threadRead: async () => ({ thread: {
      id: 'thr_new', turns: [createTurn('older'), {
        ...createTurn('target', 'failed'),
        items: [{ type: 'userMessage', id: 'user_1', content: [{ type: 'text', text: 'private input', text_elements: [] }] }],
        error: { message: 'private failure', codexErrorInfo: 'serverOverloaded', additionalDetails: null },
      }],
    } as v2.Thread }) });
    const service = new CodexService(fake.client);
    const result = await service.readNativeTurnReceipt('thr_new', 'target');
    assert.equal(result?.turnId, 'target');
    assert.equal(result?.userItems.length, 1);
    assert.equal(result?.clientIdLinkage, 'unavailable-from-native-turn');
    assert.doesNotMatch(JSON.stringify(result), /private input|private failure/);
    assert.equal(await service.readNativeTurnReceipt('thr_new', 'absent'), null);
    await assert.rejects(service.readNativeTurnReceipt('wrong', 'target'), /mismatch/);
  });
  test('enumerates loaded and persisted native queues without input, then verifies stable IDs', async () => {
    const id = '00000000-0000-4000-8000-000000000123';
    const client = createFakeClient({}).client;
    client.threadLoadedList = async () => ({ data: [id], nextCursor: null });
    client.threadList = async () => ({ data: [{ id } as v2.Thread], nextCursor: null, backwardsCursor: null,
      completeStateDbList: true });
    let calls = 0;
    client.threadQueueList = async () => {
      calls++;
      return { data: [{ id: 'queue_1', clientUserMessageId: 'opaque_1', input: [{ text: 'PRIVATE' }] }], nextCursor: null };
    };
    const result = await new CodexService(client).readGlobalNativeCustody();
    assert.equal(result.scope, 'all-enumerated-unarchived-native-threads');
    assert.equal(result.atomic, false);
    assert.equal(result.queuedSubmissionCount, 1);
    assert.deepEqual(result.loadedThreadIds, [id]);
    assert.equal(calls, 2);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  });

  test('global custody enumerates durable DB-only threads rather than omitting unindexed rollouts', async () => {
    const loadedId = '00000000-0000-4000-8000-000000000123';
    const unindexedId = '00000000-0000-4000-8000-000000000124';
    const client = createFakeClient({}).client;
    client.threadLoadedList = async () => ({ data: [loadedId], nextCursor: null });
    let listCalls = 0;
    client.threadList = async (params) => {
      listCalls++;
      // Both the initial and verification passes must request exactly the
      // unarchived census attested by the paired native runtime.
      assert.equal(params.archived, false);
      assert.equal(params.useStateDbOnly, true);
      assert.equal((params as v2.ThreadListParams & { includeAttachedThreads?: boolean }).includeAttachedThreads, true);
      assert.equal((params as v2.ThreadListParams & { includeEmptyPreview?: boolean }).includeEmptyPreview, true);
      assert.deepEqual(params.modelProviders, []);
      assert.equal(params.sourceKinds?.length, 10);
      // The non-DB list omits a durable row, as an incomplete rollout index can.
      const ids = params.useStateDbOnly ? [loadedId, unindexedId] : [loadedId];
      return { data: ids.map((id) => ({ id }) as v2.Thread), nextCursor: null, backwardsCursor: null,
        completeStateDbList: true };
    };
    const queueReads: string[] = [];
    client.threadQueueList = async ({ threadId }) => {
      queueReads.push(threadId);
      return { data: [], nextCursor: null };
    };
    const custody = await new CodexService(client).readGlobalNativeCustody();
    assert.equal(listCalls, 2); // initial and stable verification pass
    assert.equal(custody.threadCount, 2);
    assert.deepEqual(custody.threads.map((thread) => thread.threadId), [loadedId, unindexedId]);
    assert.deepEqual(queueReads, [loadedId, unindexedId, loadedId, unindexedId]);
    assert.equal(custody.atomic, false);
  });

  test('refuses an old native runtime that silently ignores the complete-list option', async () => {
    const id = '00000000-0000-4000-8000-000000000123';
    const client = createFakeClient({}).client;
    client.threadLoadedList = async () => ({ data: [id], nextCursor: null });
    let queuesRead = 0;
    client.threadQueueList = async () => { queuesRead++; return { data: [], nextCursor: null }; };
    client.threadList = async (params) => {
      assert.equal((params as v2.ThreadListParams & { includeEmptyPreview?: boolean }).includeEmptyPreview, true);
      assert.equal(params.useStateDbOnly, true);
      assert.equal((params as v2.ThreadListParams & { includeAttachedThreads?: boolean }).includeAttachedThreads, true);
      // The old runtime returns a plausible page but no completeness attestation.
      return { data: [{ id } as v2.Thread], nextCursor: null, backwardsCursor: null };
    };
    await assert.rejects(new CodexService(client).readGlobalNativeCustody(),
      { name: 'NativeGlobalInventoryError', category: 'incomplete_list' });
    assert.equal(queuesRead, 0);
  });

  test('requires the native completeness attestation on every page, not only the first', async () => {
    const id = '00000000-0000-4000-8000-000000000123';
    const client = createFakeClient({}).client;
    client.threadLoadedList = async () => ({ data: [], nextCursor: null });
    client.threadList = async ({ cursor }) => cursor
      ? { data: [], nextCursor: null, backwardsCursor: null }
      : { data: [{ id } as v2.Thread], nextCursor: 'next', backwardsCursor: null,
        completeStateDbList: true };
    let queuesRead = 0;
    client.threadQueueList = async () => { queuesRead++; return { data: [], nextCursor: null }; };
    await assert.rejects(new CodexService(client).readGlobalNativeCustody(),
      { name: 'NativeGlobalInventoryError', category: 'incomplete_list' });
    assert.equal(queuesRead, 0);
  });

  test('rejects a null native completeness attestation without reading a queue', async () => {
    const client = createFakeClient({}).client;
    client.threadLoadedList = async () => ({ data: [], nextCursor: null });
    client.threadList = async () => ({ data: [], nextCursor: null, backwardsCursor: null,
      completeStateDbList: null });
    let queueReads = 0;
    client.threadQueueList = async () => { queueReads++; return { data: [], nextCursor: null }; };
    await assert.rejects(new CodexService(client).readGlobalNativeCustody(),
      { name: 'NativeGlobalInventoryError', category: 'incomplete_list' });
    assert.equal(queueReads, 0);
  });

  test('includes empty-preview durable metadata and its queue without hydrating history', async () => {
    const id = '00000000-0000-4000-8000-000000000123';
    const client = createFakeClient({}).client;
    client.threadLoadedList = async () => ({ data: [], nextCursor: null });
    client.threadList = async (params) => {
      assert.equal((params as v2.ThreadListParams & { includeEmptyPreview?: boolean }).includeEmptyPreview, true);
      assert.equal((params as v2.ThreadListParams & { includeAttachedThreads?: boolean }).includeAttachedThreads, true);
      assert.equal(params.archived, false);
      assert.ok(params.sourceKinds?.includes('subAgent'));
      return { data: [{ id, preview: '', turns: undefined } as v2.Thread], nextCursor: null,
        backwardsCursor: null, completeStateDbList: true };
    };
    let queueReads = 0;
    client.threadQueueList = async () => { queueReads++; return { data: [], nextCursor: null }; };
    const result = await new CodexService(client).readGlobalNativeCustody();
    assert.deepEqual(result.threads.map((row) => row.threadId), [id]);
    assert.equal(queueReads, 2);
    assert.doesNotMatch(JSON.stringify(result), /preview|turns/);
  });

  test('rejects a changing native queue rather than claiming safe custody', async () => {
    const id = '00000000-0000-4000-8000-000000000123';
    const client = createFakeClient({}).client;
    client.threadLoadedList = async () => ({ data: [id], nextCursor: null });
    client.threadList = async () => ({ data: [{ id } as v2.Thread], nextCursor: null, backwardsCursor: null,
      completeStateDbList: true });
    let calls = 0;
    client.threadQueueList = async () => ({ data: calls++ === 0
      ? [] : [{ id: 'queue_2', clientUserMessageId: 'opaque_2', input: [] }], nextCursor: null });
    await assert.rejects(new CodexService(client).readGlobalNativeCustody(),
      { name: 'NativeGlobalInventoryError', category: 'queue_changed' });
  });

  test('rejects a loaded native thread omitted by persisted inventory', async () => {
    const client = createFakeClient({}).client;
    client.threadLoadedList = async () => ({ data: ['00000000-0000-4000-8000-000000000123'], nextCursor: null });
    client.threadList = async () => ({ data: [], nextCursor: null, backwardsCursor: null,
      completeStateDbList: true });
    await assert.rejects(new CodexService(client).readGlobalNativeCustody(),
      { name: 'NativeGlobalInventoryError', category: 'loaded_missing',
        missingLoadedThreadDigests: ['50ea506360bd4eb049e21ee01d052f182dbcc20a89e6661cf74142f83233902d'] });
  });

  test('classifies a changed loaded inventory without returning a partial snapshot', async () => {
    const id = '00000000-0000-4000-8000-000000000123';
    const client = createFakeClient({}).client;
    let calls = 0;
    client.threadLoadedList = async () => ({ data: calls++ ? [id] : [], nextCursor: null });
    client.threadList = async () => ({ data: [{ id } as v2.Thread], nextCursor: null, backwardsCursor: null,
      completeStateDbList: true });
    client.threadQueueList = async () => ({ data: [], nextCursor: null });
    await assert.rejects(new CodexService(client).readGlobalNativeCustody(),
      { name: 'NativeGlobalInventoryError', category: 'inventory_changed' });
  });

  test('does not report an empty global queue when native listing is unsupported', async () => {
    const client = createFakeClient({}).client;
    client.threadLoadedList = async () => { throw new Error('native method unavailable'); };
    await assert.rejects(new CodexService(client).readGlobalNativeCustody(), /unavailable/);
  });
  test('bounds the first global native leg and records late completion without reading a queue', async () => {
    const client = createFakeClient({}).client;
    let finish: ((value: Awaited<ReturnType<typeof client.threadLoadedList>>) => void) | undefined;
    const phases: string[] = [];
    client.threadLoadedList = () => new Promise((resolve) => { finish = resolve; });
    let listed = 0;
    client.threadList = async () => { listed++; throw new Error('must not list after timeout'); };
    // Exercise the timer after an RPC starts, not the separate pre-dispatch
    // deadline branch if a loaded test host stalls before calling the fake.
    const clock = spyOn(performance, 'now').mockReturnValue(0);
    try {
      const read = new CodexService(client).readGlobalNativeCustody(5,
        (phase, status) => phases.push(`${phase}:${status}`));
      await assert.rejects(read, { phase: 'loaded_list', category: 'deadline' });
      assert.ok(finish, 'expected one outstanding loaded-list request');
      finish({ data: [], nextCursor: null });
      await Promise.resolve();
      assert.equal(listed, 0);
      assert.deepEqual(phases, ['loaded_list:started', 'loaded_list:late_completed']);
    } finally {
      clock.mockRestore();
    }
  });

  test('does not dispatch the first global native leg after a pre-dispatch deadline', async () => {
    const client = createFakeClient({}).client;
    const phases: string[] = [];
    client.threadLoadedList = async () => assert.fail('must not dispatch after timeout');
    client.threadList = async () => assert.fail('must not read the next inventory leg');
    let now = 0;
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    try {
      await assert.rejects(new CodexService(client).readGlobalNativeCustody(5, (phase, status) => {
        phases.push(`${phase}:${status}`);
        now = 5;
      }), { phase: 'loaded_list', category: 'deadline' });
      assert.deepEqual(phases, ['loaded_list:started']);
    } finally {
      clock.mockRestore();
    }
  });

  test('bounds global queue read after exact inventory and preserves late failure category', async () => {
    const id = '00000000-0000-4000-8000-000000000123';
    const client = createFakeClient({}).client;
    client.threadLoadedList = async () => ({ data: [id], nextCursor: null });
    client.threadList = async () => ({ data: [{ id } as v2.Thread], nextCursor: null, backwardsCursor: null,
      completeStateDbList: true });
    let failQueue: ((error: Error) => void) | undefined;
    client.threadQueueList = () => new Promise((_resolve, reject) => { failQueue = reject; });
    const phases: string[] = [];
    // Allow slow CI hosts to complete the two synchronous inventory phases;
    // the deliberately unresolved queue still exercises the deadline path.
    await assert.rejects(new CodexService(client).readGlobalNativeCustody(2_000,
      (phase, status) => phases.push(`${phase}:${status}`)),
      { phase: 'global_queue_read', category: 'deadline' });
    failQueue?.(new Error('private native queue failure'));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(phases, ['loaded_list:started', 'loaded_list:completed',
      'thread_list:started', 'thread_list:completed', 'global_queue_read:started',
      'global_queue_read:late_failed']);
    assert.doesNotMatch(JSON.stringify(phases), /private native queue failure/);
  });
  test('inspects hundreds of threads inside one budget by reading queues a bounded number at a time', async () => {
    const ids = Array.from({ length: 300 }, (_, index) =>
      `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
    const client = createFakeClient({}).client;
    client.threadLoadedList = async () => ({ data: [], nextCursor: null });
    client.threadList = async ({ cursor }) => {
      const start = cursor ? Number(cursor) : 0;
      const next = start + 100;
      return { data: ids.slice(start, next).map((id) => ({ id } as v2.Thread)),
        nextCursor: next < ids.length ? String(next) : null, backwardsCursor: null,
        completeStateDbList: true };
    };
    let inFlight = 0;
    let peak = 0;
    let reads = 0;
    client.threadQueueList = async () => {
      reads++;
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight--;
      return { data: [], nextCursor: null };
    };
    // One at a time, 600 reads of 20 ms each would take 12 s; the budget is 6 s.
    const result = await new CodexService(client).readGlobalNativeCustody(6_000);
    assert.equal(result.threadCount, 300);
    assert.deepEqual(result.threads.map((row) => row.threadId), [...ids].sort());
    assert.equal(result.queuedSubmissionCount, 0);
    assert.equal(reads, 600);
    assert.ok(peak > 1 && peak <= 16, `peak concurrency ${peak}`);
  });

  test('a queue that changes between the two passes still fails the whole inspection', async () => {
    const ids = Array.from({ length: 40 }, (_, index) =>
      `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
    const client = createFakeClient({}).client;
    client.threadLoadedList = async () => ({ data: [], nextCursor: null });
    client.threadList = async () => ({ data: ids.map((id) => ({ id } as v2.Thread)),
      nextCursor: null, backwardsCursor: null, completeStateDbList: true });
    const seen = new Map<string, number>();
    client.threadQueueList = async ({ threadId }) => {
      const count = (seen.get(threadId) ?? 0) + 1;
      seen.set(threadId, count);
      // The 30th thread gains a queued item between the read and verify passes.
      return { data: threadId === ids[29] && count === 2
        ? [{ id: 'queue_1', clientUserMessageId: 'message_1', input: [{ text: 'new' }] } as never]
        : [], nextCursor: null };
    };
    await assert.rejects(new CodexService(client).readGlobalNativeCustody(6_000),
      { name: 'NativeGlobalInventoryError', category: 'queue_changed' });
  });

  test('pages native queue through the existing client without returning input', async () => {
    const fake = createFakeClient({});
    const client = fake.client;
    const requested: Array<string | null | undefined> = [];
    client.threadQueueList = async ({ cursor }) => {
      requested.push(cursor);
      return cursor
        ? { data: [{ id: 'queue_2', clientUserMessageId: 'message_2', input: [{ text: 'private-two' }] }], nextCursor: null }
        : { data: [{ id: 'queue_1', clientUserMessageId: 'message_1', input: [{ text: 'private-one' }] }], nextCursor: '1' };
    };
    const result = await new CodexService(client).readNativeCustody('thr_new');
    assert.deepEqual(requested, [null, '1', null, '1']);
    assert.equal(result.queuedSubmissionCount, 2);
    assert.deepEqual(result.queuedSubmissions, [
      { id: 'queue_1', clientUserMessageId: 'message_1' },
      { id: 'queue_2', clientUserMessageId: 'message_2' },
    ]);
    assert.doesNotMatch(JSON.stringify(result), /private-one|private-two/);
  });

  test('emits only fixed, ordered native inspection phases on a complete read', async () => {
    const client = createFakeClient({}).client;
    const phases: string[] = [];
    const result = await new CodexService(client).readNativeCustody('thr_new', 20,
      (phase, status) => phases.push(`${phase}:${status}`));
    assert.equal(result.threadId, 'thr_new');
    assert.deepEqual(phases, ['thread_read:started', 'thread_read:completed',
      'queue_read:started', 'queue_read:completed']);
  });

  test('fails closed on malformed or cyclic pagination', async () => {
    const client = createFakeClient({}).client;
    client.threadQueueList = async () => ({ data: [], nextCursor: '1' });
    await assert.rejects(new CodexService(client).readNativeCustody('thr_new'),
      { phase: 'queue_read', category: 'native_unavailable' });
  });

  test('fails closed when native queue inspection is unsupported', async () => {
    const client = createFakeClient({}).client;
    client.threadQueueList = async () => { throw new Error('experimental method unavailable'); };
    await assert.rejects(new CodexService(client).readNativeCustody('thr_new'),
      { phase: 'queue_read', category: 'native_unavailable' });
  });
  test('bounds an unresolved native thread read without inspecting the queue', async () => {
    const client = createFakeClient({}).client;
    let resolveRead: ((value: Awaited<ReturnType<typeof client.threadRead>>) => void) | undefined;
    client.threadRead = () => new Promise((resolve) => { resolveRead = resolve; });
    let queueCalls = 0;
    let turnCalls = 0;
    client.threadTurnsList = async () => {
      turnCalls++;
      return { data: [], nextCursor: null, backwardsCursor: null };
    };
    const phases: string[] = [];
    client.threadQueueList = async () => { queueCalls++; throw new Error('must not inspect queue'); };
    const service = new CodexService(client);
    await assert.rejects(service.readNativeCustody('thr_new', 5,
      (phase, status) => phases.push(`${phase}:${status}`)),
      { phase: 'thread_read', category: 'deadline' });
    assert.equal(queueCalls, 0);
    assert.deepEqual(phases, ['thread_read:started']);
    resolveRead?.({ thread: { id: 'thr_new', status: { type: 'idle' }, turns: [] } as v2.Thread });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(queueCalls, 0);
    assert.equal(turnCalls, 0);
    assert.deepEqual(phases, ['thread_read:started', 'thread_read:late_failed']);
  });

  test('late verification queue page cannot issue another native custody request', async () => {
    const client = createFakeClient({}).client;
    let release!: () => void;
    let reportLate!: (status: string) => void;
    const late = new Promise<string>(resolve => { reportLate = resolve; });
    const firstCursors: Array<string | null | undefined> = [];
    client.threadQueueList = async ({ cursor }) => {
      firstCursors.push(cursor);
      if (firstCursors.length !== 2) return { data: [], nextCursor: null };
      await new Promise<void>(resolve => { release = resolve; });
      return { data: [{ id: 'late', clientUserMessageId: 'late', input: [] }], nextCursor: '1' };
    };
    await assert.rejects(new CodexService(client).readNativeCustody('thr_new', 30,
      (phase, status) => { if (phase === 'queue_read' && status.startsWith('late_')) reportLate(status); }),
    { phase: 'queue_read', category: 'deadline' });
    release();
    assert.equal(await late, 'late_failed');
    assert.deepEqual(firstCursors, [null, null]);
  });

  test('bounds unresolved queue pagination without claiming empty custody', async () => {
    const client = createFakeClient({}).client;
    let resolveQueue: ((value: Awaited<ReturnType<typeof client.threadQueueList>>) => void) | undefined;
    const phases: string[] = [];
    client.threadQueueList = () => new Promise((resolve) => { resolveQueue = resolve; });
    await assert.rejects(new CodexService(client).readNativeCustody('thr_new', 5,
      (phase, status) => phases.push(`${phase}:${status}`)),
      { phase: 'queue_read', category: 'deadline' });
    resolveQueue?.({ data: [{ id: 'late', clientUserMessageId: 'late', input: [] }], nextCursor: null });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(phases, ['thread_read:started', 'thread_read:completed',
      'queue_read:started', 'queue_read:late_completed']);
  });

  test('classifies native failures without exposing the original exception text', async () => {
    const client = createFakeClient({}).client;
    client.threadRead = async () => { throw new Error('private native transport response'); };
    await assert.rejects(new CodexService(client).readNativeCustody('thr_new'), (error: unknown) => {
      assert.equal((error as { phase: string }).phase, 'thread_read');
      assert.equal((error as { category: string }).category, 'native_unavailable');
      assert.doesNotMatch(String(error), /private native transport response/);
      return true;
    });
  });
  test('reports native pending approval flags without transcript content', async () => {
    const client = createFakeClient({}).client;
    const read = client.threadRead.bind(client);
    client.threadRead = async (params) => {
      const result = await read(params);
      return { thread: {
        ...result.thread,
        status: { type: 'active', activeFlags: ['waitingOnApproval'] },
        turns: [],
      } };
    };
    client.threadTurnsList = async () => ({ data: [{ ...createTurn('turn_1'),
      itemsView: 'full', items: [] } as v2.Turn], nextCursor: null, backwardsCursor: null });
    const result = await new CodexService(client).readNativeCustody('thr_new');
    assert.equal(result.status, 'active');
    assert.deepEqual(result.activeFlags, ['waitingOnApproval']);
    assert.equal(result.lastTurnStatus, 'inProgress');
  });
});

function createFakeClient(overrides: {
  startTurn?: (params: Parameters<CodexClient["startTurn"]>[0]) => Promise<v2.Turn>;
  steerTurn?: (params: Parameters<CodexClient["steerTurn"]>[0]) => Promise<v2.TurnSteerResponse>;
  resumeThread?: (...args: Parameters<CodexClient["resumeThread"]>) => Promise<string>;
  beforeResumeDispatch?: () => void;
  forkThread?: (...args: Parameters<CodexClient["forkThread"]>) => Promise<string>;
  threadRead?: (params: Parameters<CodexClient["threadRead"]>[0]) => Promise<v2.ThreadReadResponse>;
  threadTurnsList?: (params: v2.ThreadTurnsListParams) => Promise<v2.ThreadTurnsListResponse>;
  threadList?: (params: v2.ThreadListParams) => Promise<v2.ThreadListResponse>;
  configValueWrite?: (keyPath: string, value: JsonValue) => Promise<void>;
  configRead?: () => Promise<v2.ConfigReadResponse>;
} = {}) {
  let handler: ((notification: AppServerNotification) => void) | null = null;
  let disconnectHandler: ((reason: string) => void) | null = null;

  const calls = {
    startThread: 0,
    startThreadWithConfig: 0,
    resumeThread: 0,
    forkThread: 0,
    startTurn: 0,
    steerTurn: [] as Array<Parameters<CodexClient["steerTurn"]>[0]>,
    ensureConnected: 0,
    interruptTurn: [] as Array<{ threadId: string; turnId: string }>,
    cleanBackgroundTerminals: [] as string[],
    configValueWrite: [] as Array<{ keyPath: string; value: JsonValue }>,
    startThreadWithConfigConfig: [] as Array<Record<string, JsonValue> | null | undefined>,
    startThreadModelProvider: [] as Array<string | null | undefined>,
    startThreadCwd: [] as Array<string | null | undefined>,
    startThreadBaseInstructions: [] as Array<string | null | undefined>,
    startThreadDeveloperInstructions: [] as Array<string | null | undefined>,
    resumeThreadModelProvider: [] as Array<string | null | undefined>,
    resumeThreadModel: [] as Array<string | null | undefined>,
    resumeThreadCwd: [] as Array<string | null | undefined>,
    resumeThreadConfig: [] as Array<Record<string, JsonValue> | null | undefined>,
    resumeThreadBaseInstructions: [] as Array<string | null | undefined>,
    resumeThreadDeveloperInstructions: [] as Array<string | null | undefined>,
    forkThreadArgs: [] as Array<Parameters<CodexClient["forkThread"]>>,
    startTurnCwd: [] as Array<string | null | undefined>,
    skillsListParams: [] as Array<v2.SkillsListParams>,
    threadListParams: [] as Array<v2.ThreadListParams>,
    threadReadParams: [] as Array<v2.ThreadReadParams>,
    threadSetNameParams: [] as Array<v2.ThreadSetNameParams>,
    threadArchiveParams: [] as Array<v2.ThreadArchiveParams>,
    threadUnarchiveParams: [] as Array<v2.ThreadUnarchiveParams>,
  };

  const client: CodexClient = {
    connectedRuntimeGeneration: () => 1,
    async ensureConnected() { calls.ensureConnected += 1; },
    subscribe(next) {
      handler = next;
      return () => {
        handler = null;
      };
    },
    onDisconnect(next) {
      disconnectHandler = next;
      return () => {
        disconnectHandler = null;
      };
    },
    async startThread(
      _model: string,
      modelProvider?: string | null,
      _baseInstructions?: string | null,
      cwd?: string | null,
      developerInstructions?: string | null,
    ) {
      calls.startThread += 1;
      calls.startThreadModelProvider.push(modelProvider);
      calls.startThreadCwd.push(cwd);
      calls.startThreadBaseInstructions.push(_baseInstructions);
      calls.startThreadDeveloperInstructions.push(developerInstructions);
      return "thr_new";
    },
    async startThreadWithConfig(
      model: string,
      modelProvider?: string | null,
      baseInstructions?: string | null,
      cwd?: string | null,
      config?: Record<string, JsonValue> | null,
      developerInstructions?: string | null,
    ) {
      calls.startThreadWithConfig += 1;
      calls.startThreadWithConfigConfig.push(config);
      return client.startThread(
        model,
        modelProvider,
        baseInstructions,
        cwd,
        developerInstructions,
      );
    },
    async startMcpToolThread() {
      return "thr_mcp";
    },
    async resumeThread(
      threadId: string,
      modelProvider?: string | null,
      model?: string | null,
      cwd?: string | null,
      config?: Record<string, JsonValue> | null,
      baseInstructions?: string | null,
      developerInstructions?: string | null,
      additionalWritableRoots?: Parameters<CodexClient["resumeThread"]>[7],
      dispatch?: Parameters<CodexClient["resumeThread"]>[8],
    ) {
      overrides.beforeResumeDispatch?.();
      if (dispatch) {
        assert.equal(dispatch.generation, client.connectedRuntimeGeneration?.());
        dispatch.beforeDispatch();
      }
      calls.resumeThread += 1;
      calls.resumeThreadModelProvider.push(modelProvider);
      calls.resumeThreadModel.push(model);
      calls.resumeThreadCwd.push(cwd);
      calls.resumeThreadConfig.push(config);
      calls.resumeThreadBaseInstructions.push(baseInstructions);
      calls.resumeThreadDeveloperInstructions.push(developerInstructions);
      if (overrides.resumeThread) {
        return overrides.resumeThread(
          threadId,
          modelProvider,
          model,
          cwd,
          config,
          baseInstructions,
          developerInstructions,
          additionalWritableRoots,
        );
      }
      if (threadId === "missing") {
        throw new Error("missing thread");
      }
      return threadId;
    },
    async forkThread(...args) {
      calls.forkThread += 1;
      calls.forkThreadArgs.push(args);
      if (overrides.forkThread) {
        return overrides.forkThread(...args);
      }
      return "thr_fork";
    },
    async startTurn(params) {
      calls.startTurn += 1;
      calls.startTurnCwd.push(params.cwd);
      if (overrides.startTurn) {
        return overrides.startTurn(params);
      }
      return createTurn("turn_1");
    },
    async steerTurn(params) {
      calls.steerTurn.push(params);
      if (overrides.steerTurn) {
        return overrides.steerTurn(params);
      }
      return { turnId: params.turnId };
    },
    async interruptTurn(threadId: string, turnId: string) {
      calls.interruptTurn.push({ threadId, turnId });
    },
    async threadBackgroundTerminalsClean(threadId: string) {
      calls.cleanBackgroundTerminals.push(threadId);
      return {};
    },
    async configValueWrite(keyPath: string, value: JsonValue) {
      calls.configValueWrite.push({ keyPath, value });
      if (overrides.configValueWrite) {
        await overrides.configValueWrite(keyPath, value);
      }
    },
    async configRead() {
      if (overrides.configRead) {
        return overrides.configRead();
      }
      return { config: {} as never, origins: {}, layers: null };
    },
    async configBatchWrite() {
      return {
        status: "ok" as const,
        version: "1",
        filePath: "/tmp/config.toml",
        overriddenMetadata: null,
      };
    },
    async mcpServerReload() {
      return {};
    },
    async mcpServerStatusList() {
      return { data: [], nextCursor: null };
    },
    async mcpServerAuthStatusListViaCli() {
      return new Map();
    },
    async mcpServerOauthLogin() {
      return { authorizationUrl: "https://auth.example.com" };
    },
    async mcpServerToolCall() {
      return { content: [], structuredContent: null, isError: false };
    },
    async mcpResourceRead() {
      return { contents: [] };
    },
    async loginWithChatGPT() { return { loginId: 'test-login', authUrl: 'https://auth.openai.com/test' }; },
    async getAccount() { return { account: null, requiresOpenaiAuth: false }; },
    async cancelLogin() {},
    async logout() {},
    async skillsList(params) {
      calls.skillsListParams.push(params ?? {});
      return { data: [] };
    },
    async windowsSandboxSetupStart() {
      return { started: true };
    },
    async threadList(params) {
      calls.threadListParams.push(params ?? {});
      if (overrides.threadList) return overrides.threadList(params ?? {});
      return { data: [], nextCursor: null };
    },
    async threadLoadedList() {
      return { data: [], nextCursor: null };
    },
    async threadRead(params) {
      calls.threadReadParams.push(params);
      if (overrides.threadRead) {
        return overrides.threadRead(params);
      }
      return {
        thread: {
          // The thread that was asked for: a resume reads its load state.
          id: params.threadId,
          preview: '',
          modelProvider: 'openai',
          createdAt: 0,
          updatedAt: 0,
          status: { type: 'idle' },
          path: null,
          cwd: '/tmp',
          cliVersion: '0.0.0',
          source: 'appServer',
          agentNickname: null,
          agentRole: null,
          gitInfo: null,
          name: null,
          turns: [],
        },
      };
    },
    async threadTurnsList(params) {
      return overrides.threadTurnsList?.(params) ?? { data: [], nextCursor: null, backwardsCursor: null };
    },
    async threadQueueList() {
      return { data: [], nextCursor: null };
    },
    async threadSetName(params) {
      calls.threadSetNameParams.push(params);
      return {};
    },
    async threadArchive(params) {
      calls.threadArchiveParams.push(params);
      return {};
    },
    async threadUnarchive(params) {
      calls.threadUnarchiveParams.push(params);
      return {
        thread: {
          id: params.threadId,
          preview: '',
          modelProvider: 'openai',
          createdAt: 0,
          updatedAt: 0,
          status: { type: 'idle' },
          path: null,
          cwd: '/tmp',
          cliVersion: '0.0.0',
          source: 'appServer',
          agentNickname: null,
          agentRole: null,
          gitInfo: null,
          name: null,
          turns: [],
        },
      };
    },
  };

  return {
    client,
    calls,
    emit(notification: AppServerNotification) {
      if (!handler) {
        throw new Error("no subscriber attached");
      }

      handler(notification);
    },
    emitDisconnect(reason: string) {
      disconnectHandler?.(reason);
    },
  };
}

async function waitFor(check: () => boolean) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  throw new Error("condition not met");
}

async function flushUnhandledRejectionCheck(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createConfigReadResponseWithUserLayer(
  config: Record<string, unknown>,
): v2.ConfigReadResponse {
  return {
    config: {} as never,
    origins: {},
    layers: [
      {
        name: { type: "user", file: "/tmp/config.toml" },
        config,
        version: "1",
      } as any,
    ],
  };
}

describe("CodexService", () => {
  test("reports every native turn ending with its last agent message", () => {
    const fake = createFakeClient({});
    new CodexService(fake.client);
    const ended: TurnEndedEvent[] = [];
    const stop = onTurnEnded((event) => ended.push(event));
    try {
      fake.emit({ method: SERVER_METHOD.itemCompleted, params: { threadId: "thr_1", turnId: "turn_1",
        item: { type: "agentMessage", id: "msg_1", text: "Draft.", phase: null } } } as AppServerNotification);
      fake.emit({ method: SERVER_METHOD.itemCompleted, params: { threadId: "thr_1", turnId: "turn_1",
        item: { type: "agentMessage", id: "msg_2", text: "Final answer.", phase: "final_answer" } } } as AppServerNotification);
      fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
        threadId: "thr_1", turn: createTurn("turn_1", "completed") } } as AppServerNotification);
      fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
        threadId: "thr_1", turn: { ...createTurn("turn_2", "interrupted"),
          items: [{ type: "agentMessage", id: "msg_3", text: "From items.", phase: null }] } } } as AppServerNotification);
      fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
        threadId: "thr_1", turn: createTurn("turn_3", "inProgress") } } as AppServerNotification);
      fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
        threadId: "thr_1", turn: { ...createTurn("turn_5", "failed"),
          error: { message: "limit", codexErrorInfo: "usageLimitExceeded" } } } } as AppServerNotification);
    } finally { stop(); }
    fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
      threadId: "thr_1", turn: createTurn("turn_4", "failed") } } as AppServerNotification);
    assert.deepEqual(ended, [
      { threadId: "thr_1", turnId: "turn_1", outcome: "completed", summary: "Final answer." },
      { threadId: "thr_1", turnId: "turn_2", outcome: "interrupted", summary: "From items." },
      { threadId: "thr_1", turnId: "turn_5", outcome: "failed", summary: "",
        error: { message: "limit", codexErrorInfo: "usageLimitExceeded" } },
    ]);
  });

  for (const order of ['before ack', 'after ack', 'disconnected', 'terminal receipt', 'old server']) {
    test('live Windows advisory matches the exact active turn only: ' + order, async () => {
      let fake!: ReturnType<typeof createFakeClient>;
      const route = { threadId: 'thr_new', turnId: 'turn_new' };
      const notice = { method: SERVER_METHOD.windowsSandboxBackendInactive, params: route } as const;
      const finish = () => fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
        threadId: route.threadId, turn: createTurn(route.turnId, 'completed'),
      } });
      fake = createFakeClient({ startTurn: async () => {
        fake.emit({ ...notice, params: { ...route, threadId: 'other' } });
        fake.emit({ ...notice, params: { ...route, turnId: 'old' } });
        fake.emit({ ...notice, params: { ...route, extra: true } } as AppServerNotification);
        if (order === 'disconnected') fake.emitDisconnect('closed');
        if (order !== 'after ack' && order !== 'old server') fake.emit(notice);
        return createTurn(route.turnId, order === 'terminal receipt' ? 'completed' : 'inProgress');
      } });
      const events: string[] = [];
      const result = await new CodexService(fake.client).runTurn({
        message: 'synthetic task', model: 'test-model',
        onEvent(event) {
          if (event.kind === 'turn') queueMicrotask(() => {
            if (order === 'after ack') fake.emit(notice);
            if (order === 'before ack') fake.emit(notice);
            finish();
            if (order !== 'old server') fake.emit(notice);
          });
          if (event.kind !== 'notification') return;
          for (const mapped of mapLiveChatNotification(event.notification, {}, 'win32')) events.push(mapped.event);
        },
      });
      assert.equal(result.status, 'completed');
      assert.deepEqual(events, order === 'before ack' || order === 'after ack'
        ? ['windowsSandboxInactive', 'completed'] : ['completed']);
      assert.deepEqual(mapNotificationToUiEvents(notice), []);
      assert.deepEqual(mapLiveChatNotification(notice, {}, 'linux'), []);
      assert.equal(fake.calls.startTurn, 1);
      assert.deepEqual(fake.calls.interruptTurn, []);
    });
  }

  test('does not confuse an old pre-ack completion with the newly acknowledged native turn', async () => {
    let fake!: ReturnType<typeof createFakeClient>;
    fake = createFakeClient({ startTurn: async () => {
      fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
        threadId: 'thr_new', turn: createTurn('turn_old', 'failed'),
      } });
      fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
        threadId: 'thr_new', turn: createTurn('turn_new', 'inProgress'),
      } });
      fake.emit({ method: SERVER_METHOD.itemCompleted, params: {
        threadId: 'thr_new', turnId: 'turn_new',
        item: { type: 'commandExecution', id: 'cmd_1', processId: 'process_1',
          status: 'completed', exitCode: 0, aggregatedOutput: 'private completed output' },
      } });
      fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
        threadId: 'thr_new', turn: createTurn('turn_new', 'completed'),
      } });
      return createTurn('turn_new');
    } });
    const observed: string[] = [];
    const result = await new CodexService(fake.client).runTurn({
      message: 'owned input', model: 'test-model',
      onEvent: (event) => observed.push(event.kind === 'notification'
        ? `${event.notification.method}:${extractNotificationTurnId(event.notification)}` : event.kind),
    });
    assert.deepEqual(result, { threadId: 'thr_new', turnId: 'turn_new', status: 'completed' });
    assert.deepEqual(observed, ['thread', 'turn',
      `${SERVER_METHOD.itemCompleted}:turn_new`, `${SERVER_METHOD.turnCompleted}:turn_new`]);
    assert.equal(fake.calls.startTurn, 1);
  });

  test('finishes an exact terminal start receipt after draining buffered output without a second completion event', async () => {
    let fake!: ReturnType<typeof createFakeClient>;
    fake = createFakeClient({ startTurn: async () => {
      fake.emit({ method: SERVER_METHOD.itemCompleted, params: {
        threadId: 'thr_existing', turnId: 'turn_owned',
        item: { type: 'commandExecution', id: 'cmd_1', processId: 'process_1',
          status: 'completed', exitCode: 0, aggregatedOutput: 'buffered output' },
      } });
      return createTurn('turn_owned', 'completed');
    } });
    const observed: StreamEvent[] = [];
    const result = await new CodexService(fake.client).runTurn({
      threadId: 'thr_existing', clientUserMessageId: 'input-owned',
      message: 'owned input', model: 'test-model', idleTimeoutMs: 5,
      onEvent: (event) => observed.push(event),
    });
    assert.deepEqual(result, { threadId: 'thr_existing', turnId: 'turn_owned', status: 'completed' });
    assert.deepEqual(observed.map(event => event.kind), ['thread', 'turn', 'notification']);
    assert.equal(fake.calls.startTurn, 1);
    assert.deepEqual(fake.calls.interruptTurn, []);
  });

  test('bounds pre-ack native notifications without cancelling an uncertain admitted turn', async () => {
    let fake!: ReturnType<typeof createFakeClient>;
    fake = createFakeClient({ startTurn: async () => {
      for (let index = 0; index < 257; index++) fake.emit({
        method: SERVER_METHOD.itemStarted,
        params: { threadId: 'thr_new', turnId: 'turn_new',
          item: { type: 'agentMessage', id: `item_${index}`, text: 'private model text' } },
      });
      return createTurn('turn_new');
    } });
    const observed: string[] = [];
    await assert.rejects(new CodexService(fake.client).runTurn({
      message: 'owned input', model: 'test-model',
      onEvent: (event) => observed.push(event.kind),
    }), /pre-ack bound; reconcile the exact submission before retrying/);
    assert.deepEqual(observed, ['thread', 'turn']);
    assert.equal(fake.calls.startTurn, 1);
    assert.equal(fake.calls.interruptTurn.length, 0);
    assert.throws(() => fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
      threadId: 'thr_new', turn: createTurn('turn_new', 'completed'),
    } }), /no subscriber attached/);
    assert.deepEqual(observed, ['thread', 'turn']);
    assert.equal(fake.calls.startTurn, 1);
  });

  test('bounds pre-ack output bytes without disclosing content or cancelling native admission', async () => {
    let fake!: ReturnType<typeof createFakeClient>;
    fake = createFakeClient({ startTurn: async () => {
      fake.emit({ method: SERVER_METHOD.itemCompleted, params: {
        threadId: 'thr_new', turnId: 'turn_new',
        item: { type: 'commandExecution', id: 'cmd_1', processId: 'process_1',
          status: 'completed', exitCode: 0, aggregatedOutput: 'PRIVATE'.repeat(1_200_000) },
      } });
      return createTurn('turn_new');
    } });
    await assert.rejects(new CodexService(fake.client).runTurn({
      message: 'owned input', model: 'test-model', onEvent: () => {},
    }), (error: unknown) => {
      assert.match(String(error), /pre-ack bound/);
      assert.doesNotMatch(String(error), /PRIVATE/);
      return true;
    });
    assert.equal(fake.calls.startTurn, 1);
    assert.equal(fake.calls.interruptTurn.length, 0);
  });

  test('a failed progress observer before admission does not strand the thread or skip native completion', async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);
    const run = service.runTurn({ message: 'owned input', model: 'test-model',
      clientUserMessageId: 'owned_1', onEvent: () => { throw new Error('private stream transport'); } });
    await waitFor(() => fake.calls.startTurn === 1);
    fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
      threadId: 'thr_new', turn: createTurn('turn_1', 'completed'),
    } });
    assert.deepEqual(await run, { threadId: 'thr_new', turnId: 'turn_1', status: 'completed' });
    assert.equal(fake.calls.startTurn, 1);
  });

  test('a failed progress observer after admission cannot interrupt the native turn', async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);
    const observed: string[] = [];
    const run = service.runTurn({ message: 'owned input', model: 'test-model', onEvent: (event) => {
      observed.push(event.kind);
      if (event.kind === 'notification') throw new Error('private disconnected stream');
    } });
    await waitFor(() => fake.calls.startTurn === 1);
    fake.emit({ method: SERVER_METHOD.itemStarted, params: {
      threadId: 'thr_new', turnId: 'turn_1',
      item: { type: 'commandExecution', id: 'cmd_1', processId: 'process_1', status: 'inProgress' },
    } });
    fake.emit({ method: SERVER_METHOD.itemCompleted, params: {
      threadId: 'thr_new', turnId: 'turn_1',
      item: { type: 'commandExecution', id: 'cmd_1', processId: 'process_1', status: 'completed', exitCode: 0 },
    } });
    fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
      threadId: 'thr_new', turn: createTurn('turn_1', 'completed'),
    } });
    assert.equal((await run).status, 'completed');
    assert.deepEqual(observed, ['thread', 'turn', 'notification']);
    assert.equal(fake.calls.startTurn, 1);
  });

  test("starts a turn and resolves on turn/completed", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);
    const observed: StreamEvent["kind"][] = [];

    const run = service.runTurn({
      message: "hello",
      model: "test-model",
      onEvent: (event) => observed.push(event.kind),
    });

    await waitFor(() => fake.calls.startTurn === 1);

    fake.emit({
      method: SERVER_METHOD.itemStarted,
      params: {
        threadId: "thr_new",
        turnId: "turn_1",
        item: { type: "userMessage", id: "item_1", content: [] },
      },
    });

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_new",
        turn: createTurn("turn_1", "completed"),
      },
    });

    const result = await run;
    assert.equal(result.threadId, "thr_new");
    assert.equal(result.turnId, "turn_1");
    assert.equal(result.status, "completed");
    assert.deepEqual(observed, [
      "thread",
      "turn",
      "notification",
      "notification",
    ]);
    assert.equal(fake.calls.startThread, 1);
    assert.deepEqual(fake.calls.startThreadWithConfigConfig[0], {
      shell_environment_policy: {
        set: {
          ELECTRON_RUN_AS_NODE: "1",
        },
      },
    });
  });

  test("absorbs same-task out-of-order blocking item completion after turn/completed", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);
    const observed: string[] = [];

    const run = service.runTurn({
      message: "hello",
      model: "test-model",
      onEvent: (event) => {
        if (event.kind === "notification") {
          observed.push(event.notification.method);
        }
      },
    });

    await waitFor(() => fake.calls.startTurn === 1);

    const commandItem = {
      type: "commandExecution" as const,
      id: "cmd_1",
      command: "interpreter-app tools builtin-media-ai run_media_model",
      cwd: "/tmp",
      processId: null,
      status: "inProgress" as const,
      commandActions: [],
      aggregatedOutput: null,
      exitCode: null,
      durationMs: null,
    };

    fake.emit({
      method: SERVER_METHOD.itemStarted,
      params: {
        threadId: "thr_new",
        turnId: "turn_1",
        item: commandItem,
      },
    });

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_new",
        turn: createTurn("turn_1", "completed"),
      },
    });

    const completedCommandItem = {
      ...commandItem,
      status: "completed" as const,
      exitCode: 0,
      durationMs: 12,
      aggregatedOutput: "",
    };

    fake.emit({
      method: SERVER_METHOD.itemCompleted,
      params: {
        threadId: "thr_new",
        turnId: "turn_1",
        item: completedCommandItem,
      },
    });

    const result = await run;
    assert.equal(result.threadId, "thr_new");
    assert.equal(result.turnId, "turn_1");
    assert.equal(result.status, "completed");
    assert.deepEqual(observed, [
      SERVER_METHOD.itemStarted,
      SERVER_METHOD.turnCompleted,
      SERVER_METHOD.itemCompleted,
    ]);
  });

  test("does not keep the thread blocked indefinitely after turn/completed when a blocking item never settles", async () => {
    let startTurnCount = 0;
    const fake = createFakeClient({
      async startTurn() {
        startTurnCount += 1;
        return createTurn(`turn_${startTurnCount}`);
      },
    });
    const service = new CodexService(fake.client);

    const firstRun = service.runTurn({
      threadId: "thr_existing",
      message: "first",
      model: "test-model",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);

    fake.emit({
      method: SERVER_METHOD.itemStarted,
      params: {
        threadId: "thr_existing",
        turnId: "turn_1",
        item: {
          type: "commandExecution",
          id: "cmd_1",
          command: "interpreter-app tools builtin-media-ai run_media_model",
          cwd: "/tmp",
          processId: null,
          status: "inProgress",
          commandActions: [],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      },
    });

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_1", "completed"),
      },
    });

    const firstResult = await firstRun;
    assert.equal(firstResult.status, "completed");
    assert.equal(firstResult.turnId, "turn_1");

    const secondRun = service.runTurn({
      threadId: "thr_existing",
      message: "second",
      model: "test-model",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 2);

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_2", "completed"),
      },
    });

    const secondResult = await secondRun;
    assert.equal(secondResult.status, "completed");
    assert.equal(secondResult.turnId, "turn_2");
  });

  test("resolves with turn/completed if the runtime disconnects before a blocking command execution item settles", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const run = service.runTurn({
      message: "hello",
      model: "test-model",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);

    fake.emit({
      method: SERVER_METHOD.itemStarted,
      params: {
        threadId: "thr_new",
        turnId: "turn_1",
        item: {
          type: "commandExecution",
          id: "cmd_1",
          command: "interpreter-app tools builtin-media-ai run_media_model",
          cwd: "/tmp",
          processId: null,
          status: "inProgress",
          commandActions: [],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      },
    });

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_new",
        turn: createTurn("turn_1", "completed"),
      },
    });

    fake.emitDisconnect("transport lost");

    const result = await run;
    assert.equal(result.threadId, "thr_new");
    assert.equal(result.turnId, "turn_1");
    assert.equal(result.status, "completed");
  });

  test("preserves a failed turn/completed status if the runtime disconnects before a blocking command execution item settles", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const run = service.runTurn({
      message: "hello",
      model: "test-model",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);

    fake.emit({
      method: SERVER_METHOD.itemStarted,
      params: {
        threadId: "thr_new",
        turnId: "turn_1",
        item: {
          type: "commandExecution",
          id: "cmd_1",
          command: "interpreter-app tools builtin-media-ai run_media_model",
          cwd: "/tmp",
          processId: null,
          status: "inProgress",
          commandActions: [],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      },
    });

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_new",
        turn: createTurn("turn_1", "failed"),
      },
    });

    fake.emitDisconnect("transport lost");

    const result = await run;
    assert.equal(result.threadId, "thr_new");
    assert.equal(result.turnId, "turn_1");
    assert.equal(result.status, "failed");
  });

  test("allows turn/completed after a blocking command execution item completes", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const run = service.runTurn({
      message: "hello",
      model: "test-model",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);

    const commandItem = {
      type: "commandExecution" as const,
      id: "cmd_1",
      command: "interpreter-app tools builtin-media-ai run_media_model",
      cwd: "/tmp",
      processId: null,
      status: "inProgress" as const,
      commandActions: [],
      aggregatedOutput: null,
      exitCode: null,
      durationMs: null,
    };

    fake.emit({
      method: SERVER_METHOD.itemStarted,
      params: {
        threadId: "thr_new",
        turnId: "turn_1",
        item: commandItem,
      },
    });

    fake.emit({
      method: SERVER_METHOD.itemCompleted,
      params: {
        threadId: "thr_new",
        turnId: "turn_1",
        item: {
          ...commandItem,
          status: "completed",
          exitCode: 0,
          durationMs: 120,
        },
      },
    });

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_new",
        turn: createTurn("turn_1", "completed"),
      },
    });

    const result = await run;
    assert.equal(result.status, "completed");
  });

  test("forwards raw response item notifications for the active turn", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);
    const observed: string[] = [];

    const run = service.runTurn({
      message: "hello",
      model: "test-model",
      onEvent: (event) => {
        if (event.kind === "notification") {
          observed.push(event.notification.method);
        }
      },
    });

    await waitFor(() => fake.calls.startTurn === 1);

    fake.emit({
      method: SERVER_METHOD.rawResponseItemCompleted,
      params: {
        threadId: "thr_new",
        turnId: "turn_1",
        item: {
          type: "custom_tool_call",
          call_id: "call_1",
          name: "js_repl",
          input: 'await page.goto("https://example.com");',
        },
      },
    });

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_new",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await run;
    assert.deepEqual(observed, [
      SERVER_METHOD.rawResponseItemCompleted,
      SERVER_METHOD.turnCompleted,
    ]);
  });

  test("interrupts active turn on abort", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);
    const abortController = new AbortController();

    const runPromise = service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "test-model",
      signal: abortController.signal,
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);

    abortController.abort();

    await waitFor(() => fake.calls.interruptTurn.length === 1);
    assert.deepEqual(fake.calls.interruptTurn, [
      { threadId: "thr_existing", turnId: "turn_1" },
    ]);

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_1", "interrupted"),
      },
    });

    const result = await runPromise;
    assert.equal(result.status, "interrupted");
  });

  for (const completedBeforeAck of [false, true]) {
    test(`pre-ack stream abort waits for exact native identity (already terminal: ${completedBeforeAck})`, async () => {
      const start = deferred<ReturnType<typeof createTurn>>();
      const fake = createFakeClient({ startTurn: () => start.promise });
      const controller = new AbortController();
      const observed: string[] = [];
      const run = new CodexService(fake.client).runTurn({
        threadId: "thr_existing",
        message: "owned input",
        model: "test-model",
        signal: controller.signal,
        onEvent: (event) => {
          if (event.kind === "notification") observed.push(event.notification.method);
        },
      });
      await waitFor(() => fake.calls.startTurn === 1);
      controller.abort();
      assert.deepEqual(fake.calls.interruptTurn, []);

      const complete = (turnId: string, status: "completed" | "interrupted") =>
        fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
          threadId: "thr_existing", turn: createTurn(turnId, status),
        } });
      complete("turn_unrelated", "completed");
      if (completedBeforeAck) complete("turn_owned", "completed");
      start.resolve(createTurn("turn_owned"));
      if (!completedBeforeAck) {
        await waitFor(() => fake.calls.interruptTurn.length === 1);
        complete("turn_owned", "interrupted");
      }
      assert.deepEqual(await run, {
        threadId: "thr_existing", turnId: "turn_owned",
        status: completedBeforeAck ? "completed" : "interrupted",
      });
      assert.deepEqual(fake.calls.interruptTurn, completedBeforeAck ? [] : [
        { threadId: "thr_existing", turnId: "turn_owned" },
      ]);
      assert.deepEqual(observed, [SERVER_METHOD.turnCompleted]);
      assert.equal(fake.calls.startTurn, 1);
    });
  }

  test("rejects an overlapping turn on the same thread before starting another runtime turn", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const firstRun = service.runTurn({
      threadId: "thr_existing",
      message: "first",
      model: "test-model",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);

    await assert.rejects(
      service.runTurn({
        threadId: "thr_existing",
        message: "second",
        model: "test-model",
        idleTimeoutMs: 5,
        onEvent: () => {},
      }),
      /Interpreter is already responding in this thread\. Wait for turn turn_1 to finish before sending another message\./,
    );
    assert.equal(fake.calls.resumeThread, 1);
    assert.equal(fake.calls.startTurn, 1);

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_1", "completed"),
      },
    });

    const result = await firstRun;
    assert.equal(result.status, "completed");
  });

  test("reconciles only an exact terminal persisted turn before resuming", async () => {
    let startCount = 0;
    const fake = createFakeClient({
      startTurn: async () => createTurn(`turn_${++startCount}`),
      threadRead: async () => ({ thread: { id: "thr_existing", status: { type: "idle" },
        turns: [] } } as v2.ThreadReadResponse),
      threadTurnsList: terminalPage([createTurn("turn_1", "completed")]),
    });
    const service = new CodexService(fake.client);
    void service.runTurn({ threadId: "thr_existing", message: "first", model: "test-model", onEvent: () => {} });
    await waitFor(() => fake.calls.startTurn === 1);

    const second = service.runTurn({ threadId: "thr_existing", message: "second", model: "test-model", onEvent: () => {} });
    await waitFor(() => fake.calls.startTurn === 2);
    fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
      threadId: "thr_existing", turn: createTurn("turn_2", "completed"),
    } });
    assert.equal((await second).status, "completed");
    assert.equal(fake.calls.startTurn, 2);
  });

  test("clears an older exact terminal owner when a later autonomous turn also completed", async () => {
    const fake = createFakeClient({ threadRead: async () => ({ thread: {
      id: "thr_existing", status: { type: "idle" }, turns: [],
    } } as v2.ThreadReadResponse), threadTurnsList: terminalPage([
      createTurn("turn_1", "completed"), createTurn("turn_goal", "completed")]) });
    const service = new CodexService(fake.client);
    void service.runTurn({ threadId: "thr_existing", message: "first", model: "test-model", onEvent: () => {} });
    await waitFor(() => fake.calls.startTurn === 1);

    const resumed = await service.resumeThread({ threadId: "thr_existing", model: null });
    assert.equal(resumed, "thr_existing");
    assert.equal(fake.calls.resumeThread, 2);
    assert.equal(fake.calls.startTurn, 1); // Resume never creates a user turn.
  });

  test("starts an ordinary turn on the same thread after an older retained owner and newer turn are terminal", async () => {
    let startCount = 0;
    const fake = createFakeClient({
      startTurn: async () => createTurn(`turn_${++startCount}`),
      threadRead: async () => ({ thread: { id: "thr_existing", status: { type: "idle" },
        turns: [] } } as v2.ThreadReadResponse),
      threadTurnsList: terminalPage([createTurn("turn_1", "completed"),
        createTurn("turn_goal", "completed")]),
    });
    const service = new CodexService(fake.client);
    void service.runTurn({ threadId: "thr_existing", message: "first",
      model: "test-model", onEvent: () => {} });
    await waitFor(() => fake.calls.startTurn === 1);

    const received: StreamEvent[] = [];
    const next = service.runTurn({ threadId: "thr_existing", message: "ordinary input",
      model: "test-model", onEvent: event => received.push(event) });
    await waitFor(() => fake.calls.startTurn === 2);
    assert.equal(fake.calls.startTurn, 2);
    assert.equal(fake.calls.steerTurn.length, 0);
    assert.ok(received.some(event => event.kind === "turn" && event.turnId === "turn_2"));
    fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
      threadId: "thr_existing", turn: createTurn("turn_2", "completed"),
    } });
    assert.equal((await next).turnId, "turn_2");
  });

  test("does not release an older owner if its exact native turn is missing or still active", async () => {
    for (const turns of [
      [createTurn("other_turn", "completed")],
      [createTurn("turn_1", "inProgress"), createTurn("later_turn", "completed")],
      [createTurn("turn_1", "completed"), createTurn("later_turn", "inProgress")],
    ]) {
      const fake = createFakeClient({ threadRead: async () => ({ thread: {
        id: "thr_existing", status: { type: turns.at(-1)?.status === "inProgress" ? "active" : "idle" },
        turns: [],
      } } as v2.ThreadReadResponse), threadTurnsList: terminalPage(turns) });
      const service = new CodexService(fake.client);
      void service.runTurn({ threadId: "thr_existing", message: "first", model: "test-model", onEvent: () => {} });
      await waitFor(() => fake.calls.startTurn === 1);
      await assert.rejects(service.resumeThread({ threadId: "thr_existing", model: null }),
        /already responding in this thread/);
      assert.equal(fake.calls.resumeThread, 1);
    }
  });

  test("retains the active guard when persisted turn identity does not match", async () => {
    const fake = createFakeClient({
      threadRead: async () => ({ thread: {
        id: "thr_existing", status: { type: "idle" }, turns: [],
      } } as v2.ThreadReadResponse),
      threadTurnsList: terminalPage([createTurn("different_turn", "completed")]),
    });
    const service = new CodexService(fake.client);
    void service.runTurn({ threadId: "thr_existing", message: "first", model: "test-model", onEvent: () => {} });
    await waitFor(() => fake.calls.startTurn === 1);
    await assert.rejects(
      service.runTurn({ threadId: "thr_existing", message: "second", model: "test-model", onEvent: () => {} }),
      /already responding in this thread/,
    );
    assert.equal(fake.calls.startTurn, 1);
  });

  test("rejects an overlapping turn while the first runtime turn is still starting", async () => {
    const pendingStart = deferred<v2.Turn>();
    const fake = createFakeClient({
      startTurn: () => pendingStart.promise,
    });
    const service = new CodexService(fake.client);
    const observed: StreamEvent["kind"][] = [];

    const firstRun = service.runTurn({
      threadId: "thr_existing",
      message: "first",
      model: "test-model",
      onEvent: (event) => observed.push(event.kind),
    });

    await waitFor(() => fake.calls.startTurn === 1);

    await assert.rejects(
      service.runTurn({
        threadId: "thr_existing",
        message: "second",
        model: "test-model",
        idleTimeoutMs: 5,
        onEvent: () => {},
      }),
      /Interpreter is already responding in this thread\. Wait for the current response to finish before sending another message\./,
    );
    assert.equal(fake.calls.startTurn, 1);

    pendingStart.resolve(createTurn("turn_1"));

    await waitFor(() => observed.includes("turn"));
    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_1", "completed"),
      },
    });

    const result = await firstRun;
    assert.equal(result.status, "completed");
  });

  test("steers an active turn with the current turn id", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const turnId = await service.steer("thr_existing", {
      message: "follow up",
      turnId: "turn_1",
    });

    assert.equal(turnId, "turn_1");
    assert.deepEqual(fake.calls.steerTurn, [
      {
        threadId: "thr_existing",
        turnId: "turn_1",
        message: "follow up",
        attachments: undefined,
        skills: undefined,
      },
    ]);
  });

  test("passes an explicit stable input ID to native steer without starting another turn", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);
    const id = await service.steer("thr_existing", {
      message: "follow up", turnId: "turn_1", clientUserMessageId: "peer_event-1",
    });
    assert.equal(id, "turn_1");
    assert.equal(fake.calls.steerTurn.length, 1);
    assert.equal(fake.calls.steerTurn[0]?.clientUserMessageId, "peer_event-1");
    assert.equal(fake.calls.startTurnCwd.length, 0);
  });

  test("does not retarget a reserved steer after a stale-turn refusal", async () => {
    const fake = createFakeClient({
      async steerTurn(params) {
        if (params.turnId === "turn_old") {
          throw new JSONRPCErrorException(
            "expected active turn id `turn_old` but found `turn_new`",
            JSONRPCErrorCode.InvalidRequest,
          );
        }

        return { turnId: params.turnId };
      },
    });
    const service = new CodexService(fake.client);

    await assert.rejects(service.steer("thr_existing", {
      message: "follow up",
      turnId: "turn_old",
      clientUserMessageId: "steer_exact",
    }), /expected active turn id/);

    assert.equal(fake.calls.steerTurn.length, 1);
    assert.equal(fake.calls.steerTurn[0]?.turnId, "turn_old");
    assert.equal(fake.calls.steerTurn[0]?.clientUserMessageId, "steer_exact");
  });

  test("rejects a wrong-turn steer receipt without inferring active turn custody", async () => {
    const fake = createFakeClient({ async steerTurn() { return { turnId: "wrong_turn" }; } });
    const service = new CodexService(fake.client);
    await assert.rejects(service.steer("thr_existing", {
      message: "follow up", turnId: "expected_turn", clientUserMessageId: "steer_wrong",
    }), /Exact native steer receipt could not be verified/);
    await assert.rejects(service.steer("thr_existing", { message: "second" }), /no active turn/);
    assert.equal(fake.calls.steerTurn.length, 1);
  });

  test("a delayed exact steer receipt does not establish active turn custody", async () => {
    const receipt = deferred<{ turnId: string }>();
    const fake = createFakeClient({ async steerTurn() { return receipt.promise; } });
    const service = new CodexService(fake.client);
    const pending = service.steer("thr_existing", {
      message: "follow up", turnId: "ended_turn", clientUserMessageId: "steer_late",
    });
    await waitFor(() => fake.calls.steerTurn.length === 1);
    receipt.resolve({ turnId: "ended_turn" });
    assert.equal(await pending, "ended_turn");
    await assert.rejects(service.steer("thr_existing", { message: "second" }), /no active turn/);
    assert.equal(fake.calls.steerTurn.length, 1);
  });

  test("does not interrupt a settled turn when the abort signal fires later", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);
    const abortController = new AbortController();

    const runPromise = service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "test-model",
      signal: abortController.signal,
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await runPromise;
    abortController.abort();
    await flushUnhandledRejectionCheck();

    assert.deepEqual(fake.calls.interruptTurn, []);
  });

  test("consumes abort interrupt failures instead of surfacing an unhandled rejection", async () => {
    const fake = createFakeClient();
    fake.client.interruptTurn = async (threadId: string, turnId: string) => {
      fake.calls.interruptTurn.push({ threadId, turnId });
      throw new Error("codex app-server exited (null): generic_exit");
    };

    const service = new CodexService(fake.client);
    const abortController = new AbortController();
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const runPromise = service.runTurn({
        threadId: "thr_existing",
        message: "hello",
        model: "test-model",
        signal: abortController.signal,
        onEvent: () => {},
      });

      await waitFor(() => fake.calls.startTurn === 1);

      abortController.abort();

      await waitFor(() => fake.calls.interruptTurn.length === 1);
      await flushUnhandledRejectionCheck();

      assert.deepEqual(unhandledRejections, []);

      fake.emit({
        method: SERVER_METHOD.turnCompleted,
        params: {
          threadId: "thr_existing",
          turn: createTurn("turn_1", "interrupted"),
        },
      });

      const result = await runPromise;
      assert.equal(result.status, "interrupted");
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  test("rejects an active turn when the codex runtime disconnects", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const runPromise = service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "test-model",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);

    fake.emitDisconnect("codex app-server exited (1073807364): provider overloaded");

    await assert.rejects(
      runPromise,
      /codex app-server exited \(1073807364\): provider overloaded/,
    );
  });

  test("does not treat a disconnect before turn start as a second failure path", async () => {
    let rejectStartTurn: ((error: Error) => void) | null = null;
    const fake = createFakeClient({
      startTurn: async () => {
        await new Promise<never>((_, reject) => {
          rejectStartTurn = (error) => reject(error);
        });
      },
    });
    const service = new CodexService(fake.client);

    const runPromise = service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "test-model",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);
    fake.emitDisconnect("codex app-server exited (1): provider overloaded");
    rejectStartTurn?.(new Error("codex app-server exited (1): provider overloaded"));

    await assert.rejects(
      runPromise,
      /codex app-server exited \(1\): provider overloaded/,
    );
  });

  test("Local waits through cold prefill, then uses the usual stream watchdog", async () => {
    const fake = createFakeClient();
    const timers = spyOn(globalThis, "setTimeout");
    try {
      const run = new CodexService(fake.client).runTurn({
        modelProvider: "local", model: "test-model", message: "hello", onEvent: () => {},
      });
      await waitFor(() => fake.calls.startTurn === 1);
      const ids = { threadId: "thr_new", turnId: "turn_1" };
      fake.emit({ method: SERVER_METHOD.itemCompleted, params: {
        ...ids, completedAtMs: 1, item: { id: "input", type: "userMessage", clientId: null, content: [] },
      } });
      fake.emit({ method: SERVER_METHOD.agentMessageDelta, params: {
        ...ids, turnId: "old", itemId: "stale", delta: "x",
      } });
      const deadlines = () => timers.mock.calls.flatMap(([, ms]: readonly unknown[]) =>
        typeof ms === "number" && ms >= 180_000 ? [ms] : []);
      const beforeOutput = deadlines();
      fake.emit({ method: SERVER_METHOD.reasoningTextDelta, params: {
        ...ids, itemId: "item", contentIndex: 0, delta: "x",
      } });
      fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
        threadId: ids.threadId, turn: createTurn(ids.turnId, "completed"),
      } });
      assert.equal((await run).status, "completed");
      assert.deepEqual(beforeOutput, [420_000]);
      assert.equal(deadlines()[1], 180_000);
      assert.deepEqual(fake.calls.interruptTurn, []);
      assert.equal(fake.calls.startTurn, 1);
    } finally {
      timers.mockRestore();
    }
  });

  test("Local preserves caller deadlines and other providers retain the default", async () => {
    for (const [modelProvider, idleTimeoutMs, expected] of [
      ["local", 12_345, 12_345], ["external", undefined, 180_000],
    ] as const) {
      const fake = createFakeClient();
      const timers = spyOn(globalThis, "setTimeout");
      try {
        const run = new CodexService(fake.client).runTurn({
          modelProvider, idleTimeoutMs, model: "test-model", message: "hello", onEvent: () => {},
        });
        await waitFor(() => fake.calls.startTurn === 1);
        const delays = timers.mock.calls.map(([, ms]: readonly unknown[]) => ms);
        fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
          threadId: "thr_new", turn: createTurn("turn_1", "completed"),
        } });
        await run;
        assert.ok(delays.includes(expected));
        assert.ok(!delays.includes(420_000));
      } finally {
        timers.mockRestore();
      }
    }
  });

  test("silent Local startup remains bounded and interrupts only its own turn", async () => {
    const fake = createFakeClient();
    const timers = spyOn(globalThis, "setTimeout");
    try {
      const run = new CodexService(fake.client).runTurn({
        modelProvider: "local", model: "test-model", message: "hello", onEvent: () => {},
      });
      await waitFor(() => fake.calls.startTurn === 1);
      const expiry = timers.mock.calls.find(([, ms]: readonly unknown[]) => ms === 420_000)?.[0];
      assert.ok(expiry);
      const rejected = assert.rejects(run, /went idle for 420000ms/);
      expiry();
      await rejected;
      assert.deepEqual(fake.calls.interruptTurn, [{ threadId: "thr_new", turnId: "turn_1" }]);
      assert.equal(fake.calls.startTurn, 1);
    } finally {
      timers.mockRestore();
    }
  });

  test("Local cold startup forwards cancellation and native failure without retry", async () => {
    for (const status of ["interrupted", "failed"] as const) {
      const fake = createFakeClient();
      const controller = new AbortController();
      const run = new CodexService(fake.client).runTurn({
        modelProvider: "local", model: "test-model", message: "hello",
        signal: controller.signal, onEvent: () => {},
      });
      await waitFor(() => fake.calls.startTurn === 1);
      if (status === "interrupted") {
        controller.abort();
        await waitFor(() => fake.calls.interruptTurn.length === 1);
      }
      fake.emit({ method: SERVER_METHOD.turnCompleted, params: {
        threadId: "thr_new", turn: createTurn("turn_1", status),
      } });
      assert.equal((await run).status, status);
      assert.equal(fake.calls.interruptTurn.length, status === "interrupted" ? 1 : 0);
      assert.equal(fake.calls.startTurn, 1);
    }
  });

  test("rejects and interrupts when an active turn goes idle without completion", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const runPromise = service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "test-model",
      idleTimeoutMs: 50,
      onEvent: () => {},
    });

    const rejection = assert.rejects(
      runPromise,
      /Codex turn turn_1 went idle for 50ms after turn started without reaching turn\/completed\./,
    );

    await waitFor(() => fake.calls.startTurn === 1);
    await waitFor(() => fake.calls.interruptTurn.length === 1);
    await rejection;
    assert.deepEqual(fake.calls.interruptTurn, [
      { threadId: "thr_existing", turnId: "turn_1" },
    ]);
  });

  test("allows callers to disable the idle watchdog for native Goal turns", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const runPromise = service.runTurn({
      threadId: "thr_existing",
      message: "continue the active Goal",
      model: "test-model",
      idleTimeoutMs: 0,
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(fake.calls.interruptTurn, []);

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_1", "completed"),
      },
    });

    const result = await runPromise;
    assert.equal(result.status, "completed");
  });

  test("does not interrupt while a blocking MCP tool call is still in flight", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const runPromise = service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "test-model",
      idleTimeoutMs: 5,
      onEvent: () => {},
    });
    const rejection = assert.rejects(
      runPromise,
      /Codex turn turn_1 went idle for 5ms after item\/completed:mcpToolCall without reaching turn\/completed\./,
    );

    await waitFor(() => fake.calls.startTurn === 1);

    fake.emit({
      method: SERVER_METHOD.itemStarted,
      params: {
        threadId: "thr_existing",
        turnId: "turn_1",
        item: {
          type: "mcpToolCall",
          id: "mcp_1",
          server: "builtin-media-ai",
          tool: "run_media_model",
          status: "inProgress",
          arguments: {},
          result: null,
          error: null,
          durationMs: null,
        },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(fake.calls.interruptTurn, []);

    fake.emit({
      method: SERVER_METHOD.itemCompleted,
      params: {
        threadId: "thr_existing",
        turnId: "turn_1",
        item: {
          type: "mcpToolCall",
          id: "mcp_1",
          server: "builtin-media-ai",
          tool: "run_media_model",
          status: "completed",
          arguments: {},
          result: null,
          error: null,
          durationMs: 20,
        },
      },
    });

    await waitFor(() => fake.calls.interruptTurn.length === 1);
    await rejection;
  });

  test("never redirects an existing-thread input into a new conversation on stale resume", async () => {
    const fake = createFakeClient({
      async resumeThread() {
        throw new JSONRPCErrorException(
          "thread not found: 019d4faa-cc16-7c12-b5b2-97d3c7df8b8b",
          JSONRPCErrorCode.InvalidRequest,
        );
      },
    });
    const service = new CodexService(fake.client);

    await assert.rejects(service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "test-model",
      onEvent: () => {},
    }), { name: 'ColdCallerResumeUnconfirmed' });
    assert.equal(fake.calls.resumeThread, 1);
    assert.equal(fake.calls.startThread, 0);
    assert.equal(fake.calls.startTurn, 0);
  });

  test("a human-message wake passes verbatim text and application context to start and steer", async () => {
    const started: Array<Parameters<CodexClient["startTurn"]>[0]> = [];
    const fake = createFakeClient({ startTurn: async (params) => { started.push(params);
      return { id: "turn_1", items: [], status: "inProgress", error: null } as unknown as v2.Turn; } });
    const service = new CodexService(fake.client);
    const options = { verbatim: true, additionalContext: { wake_event: { kind: "application" as const, value: "ctx" } } };
    assert.equal(await service.startExistingThreadTurn("thr_existing", " body ", "/workspace", { mcp_servers: {} },
      "wake_1", undefined, options), "turn_1");
    assert.equal(started[0]?.message, " body ");
    assert.equal(started[0]?.verbatim, true);
    assert.deepEqual(started[0]?.additionalContext, options.additionalContext);
    await service.steer("thr_existing", { turnId: "turn_1", message: " next ", clientUserMessageId: "wake_2", ...options });
    assert.deepEqual(fake.calls.steerTurn.at(-1), { threadId: "thr_existing", turnId: "turn_1", message: " next ",
      clientUserMessageId: "wake_2", attachments: undefined, skills: undefined, ...options });
  });

  test("wake admission starts only the exact existing thread and keeps its active-turn guard", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);
    const bridgePolicy = {
      inherit: "core",
      set: { INTERPRETER_CLI_SERVER_CONNECTION: "file:/tmp/bridge", INTERPRETER_CALLER_TOKEN: "agtok_test" },
    };
    assert.equal(await service.startExistingThreadTurn("thr_existing", "wake input", "/workspace", {
      mcp_servers: {}, shell_environment_policy: bridgePolicy,
    }), "turn_1");
    assert.equal(fake.calls.resumeThread, 1);
    assert.equal(fake.calls.startThread, 0);
    assert.equal(fake.calls.startTurn, 1);
    assert.equal(fake.calls.resumeThreadModel[0], null);
    assert.equal(fake.calls.resumeThreadModelProvider[0], null);
    // Never the caller's policy; the scoped one, in case this resume loads the thread.
    assert.deepEqual(fake.calls.resumeThreadConfig[0], { mcp_servers: {}, shell_environment_policy: { inherit: 'core', set: {} } });
    await assert.rejects(service.startExistingThreadTurn("thr_existing", "duplicate"), /already responding/);
    assert.equal(fake.calls.startTurn, 1);
  });

  test('unloaded existing-thread input rolls back its fresh carrier on known pre-send failure', async () => {
    const id = '00000000-0000-4000-8000-000000000124';
    const fake = createFakeClient({
      async threadRead() { return { thread: { id, cwd: '/workspace', status: { type: 'notLoaded' },
        turns: [] } as v2.Thread }; },
      beforeResumeDispatch() { throw new Error('locally refused before send'); },
    });
    fake.client.threadList = async () => ({ data: [{ id } as v2.Thread], nextCursor: null,
      completeStateDbList: true });
    const carrierEvents: string[] = [];
    const restore = setUnloadedThreadCarrierProvider(async () => ({
      shellPolicy: { set: { INTERPRETER_CALLER_TOKEN: 'agtok_fresh_caller' } },
      commit: () => carrierEvents.push('commit'), rollback: () => carrierEvents.push('rollback'),
    }));
    const service = new CodexService(fake.client);
    try {
      // Refused, never replaced by an unscoped resume.
      await assert.rejects(service.startExistingThreadTurn(id, 'wake input', '/workspace', { mcp_servers: {} }),
        { code: 'CARRIER_CUSTODY_RESUME_REJECTED' });
    } finally {
      restore();
    }
    assert.deepEqual(carrierEvents, ['rollback']);
    assert.equal(fake.calls.resumeThread, 0);
    assert.equal(fake.calls.startTurn, 0);
  });

  test('a spawned thread the runtime accepts takes direct input as before', async () => {
    const id = '00000000-0000-4000-8000-000000000127';
    const parent = '00000000-0000-4000-8000-000000000128';
    const fake = createFakeClient({
      async threadRead() { return { thread: { id, cwd: '/workspace', status: { type: 'idle' },
        parentThreadId: parent,
        source: { subAgent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_path: null,
          agent_nickname: null, agent_role: null } } },
        turns: [] } as unknown as v2.Thread }; },
    });
    const service = new CodexService(fake.client);
    assert.equal(typeof await service.startExistingThreadTurn(id, 'wake input', '/workspace',
      { mcp_servers: {} }), 'string');
    assert.equal(fake.calls.startTurn, 1);
  });

  test('the runtime resume refusal maps to the refusal code with its parent and no second resume', async () => {
    const id = '00000000-0000-4000-8000-000000000129';
    const parent = '00000000-0000-4000-8000-000000000130';
    const resumeRefusal = 'cannot resume an unloaded multi-agent v2 sub-agent through its parent; ' +
      'resume the parent first, or use thread/read to inspect it';
    const fake = createFakeClient({
      async threadRead() { return { thread: { id, cwd: '/workspace', status: { type: 'notLoaded' },
        parentThreadId: parent, turns: [] } as unknown as v2.Thread }; },
      async resumeThread() { throw new JSONRPCErrorException(resumeRefusal, JSONRPCErrorCode.InvalidRequest); },
    });
    fake.client.threadList = async () => ({ data: [{ id } as v2.Thread], nextCursor: null });
    const carrierEvents: string[] = [];
    const restore = setUnloadedThreadCarrierProvider(async () => ({
      shellPolicy: { set: { INTERPRETER_CALLER_TOKEN: 'agtok_fresh_caller' } },
      commit: () => carrierEvents.push('commit'), rollback: () => carrierEvents.push('rollback'),
    }));
    const service = new CodexService(fake.client);
    const refused = (error: unknown) => {
      assert.ok(error instanceof SubagentDirectInputError);
      assert.equal(error.code, 'subagent_direct_input_unsupported');
      assert.equal(error.threadId, id);
      assert.equal(error.parentThreadId, parent);
      assert.equal(error.message, `Thread ${id} is a sub-agent that only takes work through its parent ` +
        `thread ${parent}; send the message to the parent thread instead.`);
      return true;
    };
    try {
      await assert.rejects(service.startExistingThreadTurn(id, 'wake input', '/workspace', { mcp_servers: {} }),
        refused);
      assert.deepEqual(carrierEvents, ['rollback']);
      assert.equal(fake.calls.resumeThread, 1);
      // The ordinary path's three reads, plus one for the parent after the refusal.
      assert.equal(fake.calls.threadReadParams.length, 4);
    } finally {
      restore();
    }
    assert.equal(fake.calls.startTurn, 0);
  });

  test('the runtime turn-start refusal maps to the refusal code with its parent, or null when unreadable', async () => {
    const id = '00000000-0000-4000-8000-000000000132';
    const parent = '00000000-0000-4000-8000-000000000133';
    let readable = true;
    let unreadableAfterStart = false;
    const loaded = createFakeClient({
      async threadRead() {
        if (!readable) throw new Error('thread read unavailable');
        return { thread: { id, cwd: '/workspace', status: { type: 'idle' },
          parentThreadId: parent, turns: [] } as unknown as v2.Thread };
      },
      async startTurn() {
        // Unreadable only after admission: an unreadable load state refuses the resume.
        if (unreadableAfterStart) readable = false;
        throw new JSONRPCErrorException('direct app-server input is not allowed for multi-agent v2 sub-agents',
          JSONRPCErrorCode.InvalidRequest);
      },
    });
    const service = new CodexService(loaded.client);
    await assert.rejects(service.startExistingThreadTurn(id, 'wake input', '/workspace', { mcp_servers: {} }),
      (error: unknown) =>
        error instanceof SubagentDirectInputError && error.code === 'subagent_direct_input_unsupported' &&
        error.threadId === id && error.parentThreadId === parent);
    assert.equal(loaded.calls.resumeThread, 1);
    unreadableAfterStart = true;
    await assert.rejects(service.startExistingThreadTurn(id, 'wake input', '/workspace', { mcp_servers: {} }),
      (error: unknown) => error instanceof SubagentDirectInputError && error.parentThreadId === null);
    assert.equal(isSubagentDirectInputRefusal(new Error('multi-agent v2 something else')), false);
    assert.equal(isSubagentDirectInputRefusal(
      new Error('cannot resume an unloaded multi-agent v2 sub-agent through its parent')), false);
  });

  for (const producer of ['stream', 'wake'] as const) {
    test(`bounded ${producer} settles only the exact same-generation native sub-agent start refusal`, async () => {
      const threadId = '00000000-0000-4000-8000-000000000132';
      const parentThreadId = '00000000-0000-4000-8000-000000000133';
      const nativeMessage = 'direct app-server input is not allowed for multi-agent v2 sub-agents';
      for (const receipt of ['exact', 'wrong-code', 'message-only', 'replacement'] as const) {
        let generation = 1;
        const sent: (string | undefined)[] = [];
        const fake = createFakeClient({
          async threadRead() {
            return { thread: { id: threadId, cwd: '/workspace', parentThreadId,
              status: { type: 'idle' }, turns: [] } as unknown as v2.Thread };
          },
        });
        fake.client.connectedRuntimeGeneration = () => generation;
        fake.client.startTurn = async (params, expectedGeneration, dispatch) => {
          assert.equal(expectedGeneration, generation);
          assert.ok(dispatch);
          dispatch();
          sent.push(params.clientUserMessageId);
          if (sent.length > 1) return createTurn('later-turn');
          if (receipt === 'replacement') generation++;
          if (receipt === 'message-only') throw new Error(nativeMessage);
          throw new JSONRPCErrorException(nativeMessage, receipt === 'wrong-code'
            ? JSONRPCErrorCode.InternalError : JSONRPCErrorCode.InvalidRequest);
        };
        const service = new CodexService(fake.client);
        const first = producer === 'stream'
          ? service.runTurn({ threadId, message: 'first', clientUserMessageId: 'first_exact',
            model: 'test-model', onEvent: () => {} })
          : service.startBoundedExistingThreadTurn(threadId, 'first', {}, 'first_exact', () => {});
        const later = () => service.startBoundedExistingThreadTurn(threadId, 'later', {}, 'later_exact', () => {});
        await assert.rejects(first, error => receipt === 'exact'
          ? error instanceof SubagentDirectInputError && error.threadId === threadId &&
            error.parentThreadId === parentThreadId
          : error instanceof NativeStartAdmissionUnconfirmed);
        assert.deepEqual(sent, ['first_exact']);
        if (receipt === 'exact') {
          assert.equal(await later(), 'later-turn');
          assert.deepEqual(sent, ['first_exact', 'later_exact']);
        } else {
          await assert.rejects(later(), { name: 'ThreadAdmissionConflict', reason: 'transition_in_progress' });
          assert.deepEqual(sent, ['first_exact']);
        }
        assert.equal(fake.calls.ensureConnected, 0);
      }
    });
  }

  test('sub-agent input refusal does not reconnect or use a replacement generation for parent lookup', async () => {
    const id = '00000000-0000-4000-8000-000000000132';
    const parent = '00000000-0000-4000-8000-000000000133';
    for (const timing of ['disconnected-before-lookup', 'replaced-during-lookup'] as const) {
      let generation: number | undefined = 1;
      let refused = false;
      const lookupGenerations: (number | undefined)[] = [];
      const fake = createFakeClient({
        async threadRead() { return { thread: { id, cwd: '/workspace', status: { type: 'idle' },
          parentThreadId: parent, turns: [] } as unknown as v2.Thread }; },
        async startTurn() {
          refused = true;
          if (timing === 'disconnected-before-lookup') generation = undefined;
          throw new JSONRPCErrorException('direct app-server input is not allowed for multi-agent v2 sub-agents',
            JSONRPCErrorCode.InvalidRequest);
        },
      });
      fake.client.connectedRuntimeGeneration = () => generation;
      const read = fake.client.threadRead.bind(fake.client);
      fake.client.threadRead = async (params, expectedGeneration) => {
        if (refused) {
          lookupGenerations.push(expectedGeneration);
          generation = 2;
        }
        return read(params, expectedGeneration);
      };
      const service = new CodexService(fake.client);
      await assert.rejects(service.startExistingThreadTurn(id, 'wake input', '/workspace', { mcp_servers: {} }),
        (error: unknown) => error instanceof SubagentDirectInputError &&
          error.threadId === id && error.parentThreadId === null);
      assert.deepEqual(lookupGenerations, timing === 'disconnected-before-lookup' ? [] : [1]);
      assert.equal(fake.calls.resumeThread, 1);
      assert.equal(fake.calls.startTurn, 1);
    }
  });

  test('an ordinary unloaded thread retains the carrier fence after an ambiguous resume reply', async () => {
    const id = '00000000-0000-4000-8000-000000000131';
    const fake = createFakeClient({
      async threadRead() { return { thread: { id, cwd: '/workspace', status: { type: 'notLoaded' },
        parentThreadId: null, source: 'appServer', turns: [] } as unknown as v2.Thread }; },
      async resumeThread() { throw new Error('response lost'); },
    });
    fake.client.threadList = async () => ({ data: [{ id } as v2.Thread], nextCursor: null });
    const carrierEvents: string[] = [];
    const restore = setUnloadedThreadCarrierProvider(async () => ({
      shellPolicy: { set: { INTERPRETER_CALLER_TOKEN: 'agtok_fresh_caller' } },
      commit: () => carrierEvents.push('commit'), rollback: () => carrierEvents.push('rollback'),
    }));
    const service = new CodexService(fake.client);
    try {
      await assert.rejects(service.startExistingThreadTurn(id, 'wake input', '/workspace', { mcp_servers: {} }),
        { name: 'ColdCallerResumeUnconfirmed' });
      await assert.rejects(service.startExistingThreadTurn(id, 'second input', '/workspace', { mcp_servers: {} }),
        { name: 'ThreadAdmissionConflict', reason: 'transition_in_progress' });
    } finally {
      restore();
    }
    assert.deepEqual(carrierEvents, []);
    assert.equal(fake.calls.resumeThread, 1);
    assert.equal(fake.calls.startTurn, 0);
    // Only the load-state read and the carrier resume's custody check; nothing
    // is read for the refusal mapping unless the runtime refuses.
    assert.equal(fake.calls.threadReadParams.length, 3);
  });

  test('unloaded existing-thread turn resumes with the caller-bound policy, loaded keeps it stripped', async () => {
    const id = '00000000-0000-4000-8000-000000000125';
    let status = 'notLoaded';
    const fake = createFakeClient({
      async threadRead() { return { thread: { id, cwd: '/workspace', status: { type: status },
        turns: [] } as v2.Thread }; },
    });
    fake.client.threadList = async () => ({ data: [{ id } as v2.Thread], nextCursor: null });
    let prepared = 0;
    const restore = setUnloadedThreadCarrierProvider(async () => {
      prepared++;
      throw new Error('a bound caller policy needs no new carrier');
    });
    const service = new CodexService(fake.client);
    const policy = { set: { INTERPRETER_CALLER_TOKEN: 'agtok_bound_caller' } };
    const runOnce = async (expectedStarts: number) => {
      const run = service.runTurn({ threadId: id, message: 'input', model: 'test-model', cwd: '/workspace',
        config: { mcp_servers: {}, shell_environment_policy: policy }, onEvent: () => {} });
      await waitFor(() => fake.calls.startTurn === expectedStarts);
      fake.emit({ method: SERVER_METHOD.turnCompleted,
        params: { threadId: id, turn: createTurn('turn_1', 'completed') } });
      return run;
    };
    try {
      assert.equal((await runOnce(1)).turnId, 'turn_1');
      status = 'idle';
      assert.equal((await runOnce(2)).turnId, 'turn_1');
    } finally {
      restore();
    }
    assert.equal(prepared, 0);
    assert.deepEqual(fake.calls.resumeThreadConfig[0]?.shell_environment_policy, policy);
    assert.deepEqual(fake.calls.resumeThreadConfig[1]?.shell_environment_policy, { inherit: 'core', set: {} });
  });

  test('resume without input applies the existing caller policy only while the thread is not loaded', async () => {
    const id = '00000000-0000-4000-8000-000000000134';
    let status = 'notLoaded';
    let rejectPolicy = false;
    const fake = createFakeClient({
      async threadRead() { return { thread: { id, cwd: '/workspace', status: { type: status },
        turns: [] } as v2.Thread }; },
      async resumeThread(threadId, _provider, _model, _cwd, config) {
        if (rejectPolicy && config?.shell_environment_policy) throw new Error('native resume rejected');
        return threadId;
      },
    });
    fake.client.threadList = async () => ({ data: [{ id } as v2.Thread], nextCursor: null });
    let prepared = 0;
    const restore = setUnloadedThreadCarrierProvider(async () => {
      prepared++;
      throw new Error('resume of an existing caller needs no new carrier');
    });
    const service = new CodexService(fake.client);
    const policy = { set: { INTERPRETER_CALLER_TOKEN: 'agtok_existing_caller' } };
    const resume = (callerBoundShellPolicy?: boolean) => service.resumeThread({ threadId: id, model: null,
      cwd: '/workspace', config: { mcp_servers: {}, shell_environment_policy: policy },
      ...(callerBoundShellPolicy ? { callerBoundShellPolicy } : {}) });
    try {
      assert.equal(await resume(true), id);
      assert.deepEqual(fake.calls.resumeThreadConfig[0]?.shell_environment_policy, policy);
      // Without the caller-bound marker the caller's policy is not used; the
      // unloaded thread gets the scoped policy instead.
      assert.equal(await resume(), id);
      assert.deepEqual(fake.calls.resumeThreadConfig[1]?.shell_environment_policy, { inherit: 'core', set: {} });
      // A loaded thread is never sent the caller's policy, only the scoped one.
      status = 'idle';
      assert.equal(await resume(true), id);
      assert.deepEqual(fake.calls.resumeThreadConfig[2]?.shell_environment_policy, { inherit: 'core', set: {} });
      // A rejected policy-bearing resume is refused, never retried unscoped.
      status = 'notLoaded';
      rejectPolicy = true;
      await assert.rejects(resume(true), { name: 'ColdCallerResumeUnconfirmed' });
      assert.deepEqual(fake.calls.resumeThreadConfig[3]?.shell_environment_policy, policy);
    } finally {
      restore();
    }
    assert.equal(prepared, 0);
    assert.equal(fake.calls.resumeThread, 4);
    assert.equal(fake.calls.startTurn, 0);
  });

  test('strict unloaded resume refuses a loaded thread without replacing its shell', async () => {
    const id = '00000000-0000-4000-8000-000000000135';
    const fake = createFakeClient({
      async threadRead() { return { thread: { id, cwd: '/workspace', status: { type: 'idle' },
        turns: [] } as v2.Thread }; },
    });
    const service = new CodexService(fake.client);
    await assert.rejects(service.resumeThread({ threadId: id, model: null, cwd: '/workspace',
      config: { shell_environment_policy: { set: { INTERPRETER_CALLER_TOKEN: 'agtok_prior' } } },
      requireUnloadedShellPolicy: true }), { code: 'CARRIER_CUSTODY_LOADED' });
    assert.equal(fake.calls.resumeThread, 0);
  });

  test('unloaded existing-thread input without a registered carrier resumes with the scoped policy', async () => {
    const id = '00000000-0000-4000-8000-000000000126';
    const fake = createFakeClient({
      async threadRead() { return { thread: { id, cwd: '/workspace', status: { type: 'notLoaded' },
        turns: [] } as v2.Thread }; },
    });
    const restore = setUnloadedThreadCarrierProvider(null);
    const service = new CodexService(fake.client);
    try {
      assert.equal(await service.startExistingThreadTurn(id, 'wake input', '/workspace', { mcp_servers: {} }), 'turn_1');
    } finally {
      restore();
    }
    assert.deepEqual(fake.calls.resumeThreadConfig[0], { mcp_servers: {},
      shell_environment_policy: { inherit: 'core', set: {} } });
  });

  test("loaded native wake preserves its original shell keys and stable client ID", async () => {
    let nativeClientId: string | undefined;
    const fake = createFakeClient({
      async resumeThread(threadId, _provider, _model, _cwd, config) {
        if (config?.shell_environment_policy) {
          throw new JSONRPCErrorException('loaded thread may only rotate existing shell environment values',
            JSONRPCErrorCode.InvalidRequest);
        }
        return threadId;
      },
      async startTurn(params) {
        nativeClientId = params.clientUserMessageId;
        return createTurn('turn_1');
      },
    });
    const service = new CodexService(fake.client);
    assert.equal(await service.startExistingThreadTurn('thr_existing', 'timer input', '/workspace', {
      mcp_servers: {},
      shell_environment_policy: { set: { INTERPRETER_CALLER_TOKEN: 'agtok_unrelated' } },
    }, 'wake_stable'), 'turn_1');
    // The loaded thread refuses the scoped policy; the resume is not repeated bare.
    assert.deepEqual(fake.calls.resumeThreadConfig, [{ mcp_servers: {}, shell_environment_policy: { inherit: 'core', set: {} } }]);
    assert.equal(fake.calls.startTurn, 1);
    assert.equal(nativeClientId, 'wake_stable');
  });

  test('cold carrier requires target queue zero, not unrelated queued work', async () => {
    const id = '00000000-0000-4000-8000-000000000123';
    const fake = createFakeClient({});
    Object.assign(fake.client, { connectedRuntimeGeneration: () => 1 });
    fake.client.threadRead = async () => ({ thread: {
      id, cwd: '/workspace', status: { type: 'notLoaded' }, turns: [],
    } as v2.Thread });
    fake.client.threadList = async () => ({ data: [{ id } as v2.Thread], nextCursor: null,
      completeStateDbList: true });
    const service = new CodexService(fake.client);
    const policy = { set: { INTERPRETER_CLI_PATH: '/tmp/launcher/interpreter-app' } };
    assert.equal(await service.resumeThread({ threadId: id, model: null, cwd: '/workspace',
      config: { mcp_servers: {}, shell_environment_policy: policy }, coldShellPolicy: true }), id);
    assert.deepEqual(fake.calls.resumeThreadConfig[0]?.shell_environment_policy, policy);
    fake.client.threadRead = async () => ({ thread: {
      id, cwd: '/workspace', status: { type: 'notLoaded' }, turns: [],
    } as v2.Thread });
    assert.equal(await service.resumeThread({ threadId: id, model: null, cwd: '/workspace',
      config: { mcp_servers: {}, shell_environment_policy: policy }, coldShellPolicy: true }), id);
    assert.equal(fake.calls.resumeThread, 2);
    const otherId = '00000000-0000-4000-8000-000000000124';
    fake.client.threadList = async () => ({ data: [id, otherId].map(other => ({ id: other }) as v2.Thread),
      nextCursor: null });
    const queueReads: string[] = [];
    fake.client.threadQueueList = async ({ threadId }) => {
      queueReads.push(threadId);
      return { data: threadId === otherId
        ? [{ id: 'other_queue', clientUserMessageId: 'other_pending', input: [] }]
        : [], nextCursor: null };
    };
    assert.equal(await service.resumeThread({ threadId: id, model: null, cwd: '/workspace',
      config: { shell_environment_policy: policy }, coldShellPolicy: true }), id);
    assert.equal(fake.calls.resumeThread, 3);
    assert.ok(queueReads.length > 0);
    assert.deepEqual([...new Set(queueReads)], [id]);
    let loadedReads = 0;
    fake.client.threadLoadedList = async () => ({ data: ++loadedReads === 2 ? [id] : [],
      nextCursor: null });
    await assert.rejects(service.resumeThread({ threadId: id, model: null, cwd: '/workspace',
      config: { shell_environment_policy: policy }, coldShellPolicy: true }), /Cold caller bind requires/);
    assert.equal(fake.calls.resumeThread, 3);
    fake.client.threadLoadedList = async () => ({ data: [id], nextCursor: null });
    await assert.rejects(service.resumeThread({ threadId: id, model: null, cwd: '/workspace',
      config: { shell_environment_policy: policy }, coldShellPolicy: true }), /unsubscribe requires an idle loaded thread/);
    assert.equal(fake.calls.resumeThread, 3);
    fake.client.threadRead = async () => ({ thread: {
      id, cwd: '/workspace', status: { type: 'idle' }, turns: [],
    } as v2.Thread });
    fake.client.threadLoadedList = async () => ({ data: [], nextCursor: 'cycle' });
    await assert.rejects(service.resumeThread({ threadId: id, model: null, cwd: '/workspace',
      config: { shell_environment_policy: policy }, coldShellPolicy: true }),
    /Native loaded-thread inspection unavailable/);
    assert.equal(fake.calls.resumeThread, 3);
    fake.client.threadLoadedList = async () => ({ data: [], nextCursor: null });
    fake.client.threadQueueList = async () => ({ data: [{ id: 'queue_1', clientUserMessageId: 'pending_1', input: [] }], nextCursor: null });
    await assert.rejects(service.resumeThread({ threadId: id, model: null, cwd: '/workspace',
      config: { shell_environment_policy: policy }, coldShellPolicy: true }), /Cold caller bind requires/);
    assert.equal(fake.calls.resumeThread, 3);
    fake.client.threadQueueList = async () => ({ data: [], nextCursor: null });
    fake.client.threadRead = async () => ({ thread: {
      id, cwd: '/workspace', status: { type: 'systemError' }, turns: [],
    } as v2.Thread });
    await assert.rejects(service.resumeThread({ threadId: id, model: null, cwd: '/workspace',
      config: { shell_environment_policy: policy }, coldShellPolicy: true }), /Cold caller bind requires/);
    assert.equal(fake.calls.resumeThread, 3);
  });

  test("ordinary stream, idle durable wake and active input share native scope and input IDs", async () => {
    const ids: Array<string | undefined> = [];
    const fake = createFakeClient({
      async resumeThread(id, _provider, _model, _cwd, config) {
        if (config?.shell_environment_policy) {
          throw new JSONRPCErrorException('loaded thread may only rotate existing shell environment values',
            JSONRPCErrorCode.InvalidRequest);
        }
        return id;
      },
      async startTurn(params) {
        ids.push(params.clientUserMessageId);
        return createTurn(`turn_${ids.length}`);
      },
    });
    const service = new CodexService(fake.client);
    const run = service.runTurn({ threadId: 'thr_existing', message: 'UI input',
      clientUserMessageId: 'ui_stable', model: 'test-model',
      config: { mcp_servers: {}, shell_environment_policy: { set: { INTERPRETER_CALLER_TOKEN: 'original' } } },
      onEvent: () => {},
    });
    await waitFor(() => fake.calls.startTurn === 1);
    fake.emit({ method: SERVER_METHOD.turnCompleted,
      params: { threadId: 'thr_existing', turn: createTurn('turn_1', 'completed') } });
    assert.equal((await run).turnId, 'turn_1');

    assert.equal(await service.startExistingThreadTurn('thr_existing', 'timer input', '/workspace',
      { mcp_servers: {}, shell_environment_policy: { set: { INTERPRETER_CALLER_TOKEN: 'unrelated' } } },
      'wake_stable'), 'turn_2');
    assert.equal(await service.steer('thr_existing', { turnId: 'turn_2', message: 'peer input',
      clientUserMessageId: 'peer_stable' }), 'turn_2');
    assert.deepEqual(ids, ['ui_stable', 'wake_stable']);
    assert.equal(fake.calls.steerTurn[0]?.clientUserMessageId, 'peer_stable');
    assert.deepEqual(fake.calls.resumeThreadConfig, [{ mcp_servers: {}, shell_environment_policy: { inherit: 'core', set: {} } },
      { mcp_servers: {}, shell_environment_policy: { inherit: 'core', set: {} } }]);
    assert.equal(fake.calls.startThread, 0);
  });

  test('ordinary and wake inputs cannot double-admit while shared existing-thread resume is unresolved', async () => {
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>(resolve => { releaseResume = resolve; });
    let firstResume = true;
    const admitted: Array<string | undefined> = [];
    const fake = createFakeClient({
      async resumeThread(id) {
        if (firstResume) {
          firstResume = false;
          await resumeGate;
        }
        return id;
      },
      async startTurn(params) {
        admitted.push(params.clientUserMessageId);
        return createTurn(`turn_${admitted.length}`);
      },
    });
    const service = new CodexService(fake.client);
    const ordinary = service.runTurn({ threadId: 'thr_existing', message: 'user input',
      clientUserMessageId: 'user_once', model: 'test-model', onEvent: () => {} });
    await waitFor(() => fake.calls.resumeThread === 1);
    try {
      await assert.rejects(service.startExistingThreadTurn('thr_existing', 'timer input',
        '/workspace', { mcp_servers: {} }, 'timer_once'),
      { name: 'ThreadAdmissionConflict', reason: 'transition_in_progress' });
      assert.equal(fake.calls.resumeThread, 1);
      assert.equal(fake.calls.startTurn, 0);
    } finally {
      releaseResume();
    }
    await waitFor(() => fake.calls.startTurn === 1);
    fake.emit({ method: SERVER_METHOD.turnCompleted,
      params: { threadId: 'thr_existing', turn: createTurn('turn_1', 'completed') } });
    assert.equal((await ordinary).turnId, 'turn_1');
    assert.equal(await service.startExistingThreadTurn('thr_existing', 'timer input',
      '/workspace', { mcp_servers: {} }, 'timer_once'), 'turn_2');
    assert.deepEqual(admitted, ['user_once', 'timer_once']);
    assert.equal(fake.calls.startThread, 0);
  });

  test("wake admission never replaces a missing thread", async () => {
    const fake = createFakeClient({
      async threadRead() {
        throw new Error("missing thread");
      },
    });
    const service = new CodexService(fake.client);
    await assert.rejects(service.startExistingThreadTurn("missing", "wake input"),
      { code: 'CARRIER_CUSTODY_READ_FAILED' });
    assert.equal(fake.calls.resumeThread, 0);
    assert.equal(fake.calls.startThread, 0);
    assert.equal(fake.calls.startTurn, 0);
  });

  test("classifies an untyped post-dispatch resume error without starting a fresh thread", async () => {
    const fake = createFakeClient({
      async resumeThread() {
        throw new Error("codex app-server exited (1): generic_exit");
      },
    });
    const service = new CodexService(fake.client);

    await assert.rejects(
      service.runTurn({
        threadId: "thr_existing",
        message: "hello",
        model: "test-model",
        onEvent: () => {},
      }),
      { name: 'ColdCallerResumeUnconfirmed' },
    );
    assert.equal(fake.calls.resumeThread, 1);
    assert.equal(fake.calls.startThread, 0);
    assert.equal(fake.calls.startTurn, 0);
  });

  test("passes modelProvider through to startThread", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const run = service.runTurn({
      message: "hello",
      model: "test-model",
      modelProvider: "external",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);
    assert.equal(fake.calls.startThreadModelProvider[0], "external");

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_new",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await run;
  });

  test("passes cwd through to startThread", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const run = service.runTurn({
      message: "hello",
      model: "test-model",
      cwd: "/workspace/demo",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);
    assert.equal(fake.calls.startThreadCwd[0], "/workspace/demo");
    assert.equal(fake.calls.startTurnCwd[0], "/workspace/demo");

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_new",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await run;
  });

  test("passes developerInstructions through to startThread", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const run = service.runTurn({
      message: "hello",
      model: "test-model",
      baseInstructions: "You are Interpreter.",
      developerInstructions: "Use interpreter-specific behavior.",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);
    assert.equal(fake.calls.startThreadBaseInstructions[0], "You are Interpreter.");
    assert.equal(
      fake.calls.startThreadDeveloperInstructions[0],
      "Use interpreter-specific behavior.",
    );

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_new",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await run;
  });

  test("restores a thread without manufacturing a turn", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const threadId = await service.resumeThread({
      threadId: "thr_existing",
      model: "test-model",
      modelProvider: "custom",
      providerConfig: {
        base_url: "https://example.test/v1",
        name: "Custom",
        requires_openai_auth: false,
        wire_api: "responses",
        env_key: "CUSTOM_API_KEY",
      },
      cwd: "/workspace/science",
      config: { model_reasoning_effort: "max" },
    });

    assert.equal(threadId, "thr_existing");
    assert.equal(fake.calls.resumeThread, 1);
    assert.equal(fake.calls.startTurn, 0);
    assert.equal(fake.calls.resumeThreadModelProvider[0], "custom");
    assert.equal(fake.calls.resumeThreadModel[0], "test-model");
    assert.equal(fake.calls.resumeThreadCwd[0], "/workspace/science");
    assert.deepEqual(fake.calls.resumeThreadConfig[0], {
      model_reasoning_effort: "max",
      model_providers: {
        custom: {
          base_url: "https://example.test/v1",
          name: "Custom",
          requires_openai_auth: false,
          wire_api: "responses",
          env_key: "CUSTOM_API_KEY",
        },
      },
      shell_environment_policy: { inherit: "core", set: {} },
    });
  });

  test("forks through a completed turn without manufacturing a turn", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const threadId = await service.forkThread({
      threadId: "thr_source",
      lastTurnId: "turn_clean",
      model: "test-model",
      modelProvider: "custom",
      providerConfig: {
        base_url: "https://example.test/v1",
        name: "Custom",
        requires_openai_auth: false,
        wire_api: "responses",
        env_key: "CUSTOM_API_KEY",
      },
      cwd: "/workspace/science",
      config: { model_reasoning_effort: "max" },
    });

    assert.equal(threadId, "thr_fork");
    assert.equal(fake.calls.forkThread, 1);
    assert.equal(fake.calls.startTurn, 0);
    assert.deepEqual(fake.calls.forkThreadArgs[0], [
      "thr_source",
      "turn_clean",
      "custom",
      "test-model",
      "/workspace/science",
      {
        model_reasoning_effort: "max",
        model_providers: {
          custom: {
            base_url: "https://example.test/v1",
            name: "Custom",
            requires_openai_auth: false,
            wire_api: "responses",
            env_key: "CUSTOM_API_KEY",
          },
        },
        shell_environment_policy: {
          inherit: "core",
          set: {
            ELECTRON_RUN_AS_NODE: "1",
          },
        },
      },
    ]);
  });

  test("passes modelProvider through to resumeThread", async () => {
    const fake = createFakeClient({
      async resumeThread(threadId, _provider, _model, _cwd, config) {
        if (config?.shell_environment_policy) {
          throw new JSONRPCErrorException('loaded thread may only rotate existing shell environment values',
            JSONRPCErrorCode.InvalidRequest);
        }
        return threadId;
      },
      async threadRead() {
        return {
          thread: {
            id: 'thr_existing',
            preview: '',
            modelProvider: 'custom',
            createdAt: 0,
            updatedAt: 0,
            status: { type: 'idle' },
            path: null,
            cwd: '/tmp',
            cliVersion: '0.0.0',
            source: 'appServer',
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: null,
            turns: [],
          },
        };
      },
    });
    const service = new CodexService(fake.client);

    const run = service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "test-model",
      modelProvider: "custom",
      config: {
        shell_environment_policy: { set: { INTERPRETER_CALLER_TOKEN: 'agtok_new' } },
        model_reasoning_effort: 'high',
      },
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);
    assert.equal(fake.calls.resumeThreadModelProvider[0], "custom");
    assert.equal(fake.calls.resumeThread, 1);
    assert.deepEqual(fake.calls.resumeThreadConfig[0], { model_reasoning_effort: 'high', shell_environment_policy: { inherit: 'core', set: {} } });
    assert.equal(fake.calls.startThread, 0);

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await run;
  });

  test("passes model through to resumeThread for mid-thread provider switch", async () => {
    const fake = createFakeClient({
      async threadRead() {
        return {
          thread: {
            id: 'thr_existing',
            preview: '',
            modelProvider: 'external',
            createdAt: 0,
            updatedAt: 0,
            status: { type: 'idle' },
            path: null,
            cwd: '/tmp',
            cliVersion: '0.0.0',
            source: 'appServer',
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: null,
            turns: [],
          },
        };
      },
    });
    const service = new CodexService(fake.client);

    const run = service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "external-model",
      modelProvider: "external",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);
    assert.equal(fake.calls.resumeThread, 1);
    assert.equal(fake.calls.resumeThreadModelProvider[0], "external");
    assert.equal(fake.calls.resumeThreadModel[0], "external-model");

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await run;
  });

  test("resumes the existing OIX thread when the runtime provider changes", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const run = service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "external-model",
      modelProvider: "external",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);
    // Only the metadata load-state probe; saved history is never hydrated.
    assert.deepEqual(fake.calls.threadReadParams, [{ threadId: "thr_existing", includeTurns: false }]);
    assert.equal(fake.calls.resumeThread, 1);
    assert.equal(fake.calls.resumeThreadModelProvider[0], "external");
    assert.equal(fake.calls.resumeThreadModel[0], "external-model");
    assert.equal(fake.calls.startThread, 0);

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await run;
  });

  test("passes developerInstructions through to resumeThread", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const run = service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "test-model",
      baseInstructions: "You are Interpreter.",
      developerInstructions: "Use interpreter-specific behavior.",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);
    assert.equal(fake.calls.resumeThreadBaseInstructions[0], "You are Interpreter.");
    assert.equal(
      fake.calls.resumeThreadDeveloperInstructions[0],
      "Use interpreter-specific behavior.",
    );

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await run;
  });

  test("preserves loaded thread shell environment instead of adding a new caller token", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const run = service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "test-model",
      config: {
        shell_environment_policy: {
          inherit: "core",
          set: {
            INTERPRETER_CALLER_TOKEN: "agtok_test",
          },
        } as JsonValue,
      },
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);
    assert.deepEqual(fake.calls.resumeThreadConfig[0], { shell_environment_policy: { inherit: 'core', set: {} } });

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await run;
  });

  test("injects app-managed provider credentials into thread config without persisting them", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const run = service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "gpt-5.4",
      modelProvider: "interpreter-app-openai-test",
      providerConfig: {
        base_url: "https://api.openai.com/v1",
        name: "OpenAI",
        requires_openai_auth: false,
        wire_api: "responses",
        experimental_bearer_token: "sk-test",
        http_headers: { Authorization: "Bearer sk-test" },
      },
      config: {
        mcp_servers: {},
      },
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);
    assert.deepEqual(fake.calls.resumeThreadConfig[0], {
      mcp_servers: {},
      model_providers: {
        "interpreter-app-openai-test": {
          base_url: "https://api.openai.com/v1",
          name: "OpenAI",
          requires_openai_auth: false,
          wire_api: "responses",
          experimental_bearer_token: "sk-test",
          http_headers: { Authorization: "Bearer sk-test" },
        },
      },
      shell_environment_policy: { inherit: "core", set: {} },
    });
    assert.equal(fake.calls.configValueWrite.length, 0);

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await run;
  });

  test("passes cwd through to resumeThread", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const run = service.runTurn({
      threadId: "thr_existing",
      message: "hello",
      model: "test-model",
      cwd: "/workspace/next",
      onEvent: () => {},
    });

    await waitFor(() => fake.calls.startTurn === 1);
    assert.equal(fake.calls.resumeThreadCwd[0], "/workspace/next");
    assert.equal(fake.calls.startTurnCwd[0], "/workspace/next");

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_existing",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await run;
  });

  test("does not infer a missing thread or retry from post-dispatch resume error text", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    await assert.rejects(
      service.runTurn({
        threadId: "missing",
        message: "hello",
        model: "test-model",
        onEvent: () => {},
      }),
      { name: 'ColdCallerResumeUnconfirmed' },
    );

    assert.equal(fake.calls.resumeThread, 1);
    assert.equal(fake.calls.startThread, 0);
    assert.equal(fake.calls.startThreadWithConfig, 0);
    assert.equal(fake.calls.startTurn, 0);
  });

  test('retired thread refuses resume, scheduled input and a replacement provider without reading history', async () => {
    for (const action of ['resume', 'schedule', 'replacement']) {
      const fake = createFakeClient({ threadRead: async ({ threadId }) => ({ thread: {
        id: threadId, modelProvider: 'interpreter', status: { type: 'idle' }, turns: [],
      } as unknown as v2.Thread }) });
      const service = new CodexService(fake.client);
      const attempt = action === 'schedule'
        ? service.startExistingThreadTurn('saved', 'synthetic')
        : service.resumeThread({ threadId: 'saved', model: null, modelProvider: action === 'replacement' ? 'openai' : null });
      await assert.rejects(attempt, /Choose a provider/);
      assert.equal(fake.calls.resumeThread, 0);
      assert.equal(fake.calls.startTurn, 0);
      assert.ok(fake.calls.threadReadParams.every(read => !read.includeTurns));
    }
  });

  test('fresh runtime checks provider-only history before accepting a replacement', async () => {
    const config = { model_provider: 'gateway', model_providers: {
      gateway: { name: 'Interpreter', base_url: 'https://gateway.example.test/v0/openrouter' },
      renamed: { name: 'Other', base_url: `https://${RETIRED_PROXY_HOST}/v0/openrouter` },
    } };
    for (const modelProvider of ['gateway', 'renamed', 'interpreter', 'builtin:hosted']) {
      const fake = createFakeClient({ configRead: async () => ({ config: config as never, origins: {}, layers: null }) });
      const metadata = { modelProvider, model: null } as v2.Thread;
      const route = checkModelRoute(fake.client, { modelProvider: 'gateway' }, metadata);
      if (modelProvider === 'gateway') await route;
      else await assert.rejects(route, /Choose a provider/);
      assert.equal(fake.calls.resumeThread, 0);
      assert.equal(fake.calls.startTurn, 0);
    }
  });

  test('a replacement cannot inherit an unresolved alias or hide retirement with a different workspace', async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);
    const original = { id: 'saved', modelProvider: 'alias', model: 'custom', cwd: '/original', status: { type: 'idle' }, turns: [] } as unknown as v2.Thread;
    fake.client.threadRead = async () => ({ thread: original });
    for (const base_url of [undefined, 'invalid', `https://${RETIRED_PROXY_HOST}/v1`]) {
      fake.client.configRead = async params => ({
        config: { model_providers: params?.cwd === original.cwd
          ? (base_url ? { alias: { base_url } } : {})
          : { alias: { base_url: 'https://other.example.test/v1' } } } as never,
        origins: {}, layers: null,
      });
      await assert.rejects(service.resumeThread({
        threadId: original.id, model: 'custom', modelProvider: 'openai', cwd: '/replacement',
      }), /Choose a provider|verify/);
      assert.equal(fake.calls.resumeThread, 0);
      assert.equal(fake.calls.startTurn, 0);
    }
    fake.client.configRead = async () => ({
      config: { model_providers: { alias: { base_url: 'https://gateway.example.test/v0/openrouter' } } } as never,
      origins: {}, layers: null,
    });
    await service.resumeThread({ threadId: original.id, model: 'custom', modelProvider: 'openai', cwd: '/replacement' });
    assert.equal(fake.calls.resumeThread, 1);
  });

  test('a stale explicit provider cannot be queried through the thread model list', async () => {
    const fake = createFakeClient();
    let calls = 0;
    fake.client.modelList = async () => { calls++; return { data: [], nextCursor: null }; };
    const service = new CodexService(fake.client);
    await assert.rejects(service.listModels({ modelProvider: 'interpreter' }), /Choose a provider/);
    assert.equal(calls, 0);
    await service.listModels({ modelProvider: 'openai' });
    assert.equal(calls, 1);
  });

  test('checks aliased proxy URLs but permits unrelated custom paths and external sign-in', async () => {
    const proxy = { name: 'Other', base_url: `https://${RETIRED_PROXY_HOST}./v0/openrouter/` };
    const custom = { name: 'Interpreter', base_url: 'https://example.test/v0/openrouter' };
    const config = { model_provider: 'renamed', model_providers: { renamed: proxy, custom } };
    const fake = createFakeClient({ configRead: async () => ({ config: config as never, origins: {}, layers: null }) });
    const service = new CodexService(fake.client);
    await assert.rejects(service.createThread(), /Choose a provider/);
    await assert.rejects(service.createThread({ modelProvider: 'renamed' }), /Choose a provider/);
    await assert.rejects(service.listInterpreterModels(), /Choose a provider/);
    await assert.rejects(service.setInterpreterProvider({ providerId: 'renamed' }), /Choose a provider/);
    await assert.rejects(service.resumeThread({ threadId: 'saved', model: null,
      modelProvider: 'inline', config: { model_providers: { inline: proxy } } }), /Choose a provider/);
    assert.equal(fake.calls.startThreadWithConfig, 0);
    assert.equal(fake.calls.resumeThread, 0);
    assert.equal(fake.calls.configValueWrite.length, 0);
    await service.createThread({ modelProvider: 'custom' });
    assert.equal(fake.calls.startThreadModelProvider[0], 'custom');
    assert.equal((await service.loginWithChatGPT()).loginId, 'test-login');
  });

  test('retired runtime selection refuses implicit and explicit starts before dispatch', async () => {
    const fake = createFakeClient({ configRead: async () => ({
      config: { model_provider: 'interpreter' } as never, layers: null, origins: {},
    }) });
    const service = new CodexService(fake.client);
    await assert.rejects(service.createThread(), /Choose a provider/);
    await assert.rejects(service.createThread({ modelProvider: 'interpreter' }), /Choose a provider/);
    assert.equal(fake.calls.startThreadWithConfig, 0);
    await service.createThread({ modelProvider: 'openai' });
    assert.equal(fake.calls.startThreadWithConfig, 1);
  });

  test("rejects retired providers before provisioning or changing the runtime", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);
    await assert.rejects(service.ensureProvider({
      id: "interpreter", label: "Legacy", modelProvider: "interpreter",
    }), /Choose a provider/);
    await assert.rejects(service.setInterpreterProvider({ providerId: "interpreter" }), /Choose a provider/);
    await assert.rejects(service.setInterpreterModel({ model: "interpreter-fast" }), /Choose a provider/);
    assert.equal(fake.calls.configValueWrite.length, 0);
  });

  test("ensureProvider writes config on first call and skips on second", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const profile: Profile = {
      id: "external",
      label: "External",
      modelProvider: "external",
      providerConfig: {
        base_url: "https://example.com",
        name: "External",
        requires_openai_auth: false,
      },
    };

    await service.ensureProvider(profile);
    assert.equal(fake.calls.configValueWrite.length, 1);
    assert.equal(
      fake.calls.configValueWrite[0]?.keyPath,
      "model_providers.external",
    );

    await service.ensureProvider(profile);
    assert.equal(fake.calls.configValueWrite.length, 1);
  });

  test("ensureProvider clears stale reserved local overrides before provisioning a local provider", async () => {
    const fake = createFakeClient({
      configRead: async () =>
        createConfigReadResponseWithUserLayer({
          model_providers: {
            ollama: { base_url: "http://localhost:11434/v1" },
            lmstudio: { base_url: "http://localhost:1234/v1" },
          },
        }),
    });
    const service = new CodexService(fake.client);

    const profile: Profile = {
      id: "ollama",
      label: "Ollama",
      modelProvider: "ollama-4f9d7d4a",
      providerConfig: {
        base_url: "http://localhost:11434/v1",
        name: "Ollama",
        requires_openai_auth: false,
        wire_api: "responses",
      },
    };

    await service.ensureProvider(profile, true);

    assert.deepEqual(fake.calls.configValueWrite, [
      {
        keyPath: "model_providers.ollama",
        value: null,
      },
      {
        keyPath: "model_providers.lmstudio",
        value: null,
      },
      {
        keyPath: "model_providers.ollama-4f9d7d4a",
        value: {
          base_url: "http://localhost:11434/v1",
          name: "Ollama",
          requires_openai_auth: false,
          wire_api: "responses",
        },
      },
    ]);
  });

  test("ensureProvider skips clearing missing reserved local overrides", async () => {
    const fake = createFakeClient({
      configRead: async () =>
        createConfigReadResponseWithUserLayer({
          model_providers: {
            "ollama-4f9d7d4a": {
              base_url: "http://localhost:11434/v1",
            },
          },
        }),
      configValueWrite: async (keyPath, value) => {
        if (
          value === null
          && (keyPath === "model_providers.ollama" || keyPath === "model_providers.lmstudio")
        ) {
          throw new Error("Path not found");
        }
      },
    });
    const service = new CodexService(fake.client);

    const profile: Profile = {
      id: "ollama",
      label: "Ollama",
      modelProvider: "ollama-4f9d7d4a",
      providerConfig: {
        base_url: "http://localhost:11434/v1",
        name: "Ollama",
        requires_openai_auth: false,
        wire_api: "responses",
      },
    };

    await service.ensureProvider(profile, true);

    assert.deepEqual(fake.calls.configValueWrite, [
      {
        keyPath: "model_providers.ollama-4f9d7d4a",
        value: {
          base_url: "http://localhost:11434/v1",
          name: "Ollama",
          requires_openai_auth: false,
          wire_api: "responses",
        },
      },
    ]);
  });

  test("ensureProvider skips clearing missing reserved local overrides for lmstudio", async () => {
    const fake = createFakeClient({
      configRead: async () =>
        createConfigReadResponseWithUserLayer({
          model_providers: {
            "lmstudio-2f7a8c1b": {
              base_url: "http://localhost:1234/v1",
            },
          },
        }),
      configValueWrite: async (keyPath, value) => {
        if (
          value === null
          && (keyPath === "model_providers.ollama" || keyPath === "model_providers.lmstudio")
        ) {
          throw new Error("Path not found");
        }
      },
    });
    const service = new CodexService(fake.client);

    const profile: Profile = {
      id: "lmstudio",
      label: "LM Studio",
      modelProvider: "lmstudio-2f7a8c1b",
      providerConfig: {
        base_url: "http://localhost:1234/v1",
        name: "LM Studio",
        requires_openai_auth: false,
        wire_api: "chat",
        experimental_bearer_token: "lm-studio",
        http_headers: { Authorization: "Bearer lm-studio" },
      },
    };

    await service.ensureProvider(profile, true);

    assert.deepEqual(fake.calls.configValueWrite, [
      {
        keyPath: "model_providers.lmstudio-2f7a8c1b",
        value: {
          base_url: "http://localhost:1234/v1",
          name: "LM Studio",
          requires_openai_auth: false,
          wire_api: "chat",
          experimental_bearer_token: "lm-studio",
          http_headers: { Authorization: "Bearer lm-studio" },
        },
      },
    ]);
  });

  test("ensureProvider rejects reserved built-in local provider IDs", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const profile: Profile = {
      id: "ollama",
      label: "Ollama",
      modelProvider: "ollama",
      providerConfig: {
        base_url: "http://localhost:11434/v1",
        name: "Ollama",
        requires_openai_auth: false,
        wire_api: "responses",
      },
    };

    await assert.rejects(
      service.ensureProvider(profile, true),
      /reserved built-in local provider id/i,
    );
    assert.equal(fake.calls.configValueWrite.length, 0);
  });

  test("ensureProvider writes default local profiles under non-reserved model_providers keys", async () => {
    const fake = createFakeClient({
      configRead: async () =>
        createConfigReadResponseWithUserLayer({
          model_providers: {
            ollama: { base_url: "http://localhost:11434/v1" },
            lmstudio: { base_url: "http://localhost:1234/v1" },
          },
        }),
    });
    const service = new CodexService(fake.client);
    const profiles: Profile[] = [];

    for (const presetId of ["ollama", "lmstudio"] as const) {
      const preset = getCustomPreset(presetId);
      assert.ok(preset, `${presetId} preset should exist`);

      const profile = buildProfileFromPreset(preset);
      assert.ok(profile.modelProvider);
      assert.notEqual(profile.modelProvider, presetId);
      profiles.push(profile);
      await service.ensureProvider(profile, true);
    }

    assert.equal(fake.calls.configValueWrite.length, 4);
    assert.equal(fake.calls.configValueWrite[0]?.keyPath, "model_providers.ollama");
    assert.equal(fake.calls.configValueWrite[1]?.keyPath, "model_providers.lmstudio");
    assert.equal(fake.calls.configValueWrite[2]?.keyPath, `model_providers.${profiles[0]?.modelProvider}`);
    assert.equal(fake.calls.configValueWrite[3]?.keyPath, `model_providers.${profiles[1]?.modelProvider}`);
  });

  test("forwards streamError notification to subscriber", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);
    const notifications: AppServerNotification[] = [];

    const run = service.runTurn({
      message: "hello",
      model: "test-model",
      onEvent: (event) => {
        if (event.kind === "notification") {
          notifications.push(event.notification);
        }
      },
    });

    await waitFor(() => fake.calls.startTurn === 1);

    fake.emit({
      method: SERVER_METHOD.streamError,
      params: {
        threadId: "thr_new",
        turnId: "turn_1",
        willRetry: true,
        error: {
          message: "transient failure",
          codexErrorInfo: null,
          additionalDetails: null,
        },
      },
    });

    await waitFor(() => notifications.length === 1);
    assert.equal(notifications[0]?.method, SERVER_METHOD.streamError);

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_new",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await run;
  });

  test("forwards tool delta notifications to subscriber", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);
    const methods: AppServerNotification["method"][] = [];

    const run = service.runTurn({
      message: "hello",
      model: "test-model",
      onEvent: (event) => {
        if (event.kind === "notification") {
          methods.push(event.notification.method);
        }
      },
    });

    await waitFor(() => fake.calls.startTurn === 1);

    fake.emit({
      method: SERVER_METHOD.commandExecutionOutputDelta,
      params: {
        threadId: "thr_new",
        turnId: "turn_1",
        itemId: "cmd_1",
        delta: "stdout",
      },
    });

    fake.emit({
      method: SERVER_METHOD.fileChangeOutputDelta,
      params: {
        threadId: "thr_new",
        turnId: "turn_1",
        itemId: "fc_1",
        delta: "applied",
      },
    });

    fake.emit({
      method: SERVER_METHOD.mcpToolCallProgress,
      params: {
        threadId: "thr_new",
        turnId: "turn_1",
        itemId: "mcp_1",
        message: "working",
      },
    });

    await waitFor(() => methods.length === 3);
    assert.deepEqual(methods, [
      SERVER_METHOD.commandExecutionOutputDelta,
      SERVER_METHOD.fileChangeOutputDelta,
      SERVER_METHOD.mcpToolCallProgress,
    ]);

    fake.emit({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_new",
        turn: createTurn("turn_1", "completed"),
      },
    });

    await run;
  });

  test("ensureProvider skips default profile with no provider config", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    const profile: Profile = {
      id: "default",
      label: "OpenAI",
      modelProvider: "openai",
    };

    await service.ensureProvider(profile);
    assert.equal(fake.calls.configValueWrite.length, 0);
  });

  test("THREAD_LIST_DEFAULTS has correct sourceKinds and modelProviders", () => {
    assert.deepEqual(THREAD_LIST_DEFAULTS.sourceKinds, ["vscode", "appServer"]);
    assert.deepEqual(THREAD_LIST_DEFAULTS.modelProviders, []);
    assert.equal(THREAD_LIST_DEFAULTS.sortKey, "updated_at");
    assert.equal(THREAD_LIST_DEFAULTS.archived, false);
  });

  test("should_pass_listThreads_params_to_client", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    await service.listThreads(THREAD_LIST_DEFAULTS);

    assert.equal(fake.calls.threadListParams.length, 1);
    assert.deepEqual(fake.calls.threadListParams[0]?.sourceKinds, ["vscode", "appServer"]);
    assert.deepEqual(fake.calls.threadListParams[0]?.modelProviders, []);
    assert.equal(fake.calls.threadListParams[0]?.sortKey, "updated_at");
    assert.equal(fake.calls.threadListParams[0]?.archived, false);
  });

  test('native thread-list deadline fails closed and does not accept a late page', async () => {
    let finish!: (value: v2.ThreadListResponse) => void;
    const client = createFakeClient({ threadList: () => new Promise((resolve) => { finish = resolve; }) });
    const service = new CodexService(client.client);
    await assert.rejects(service.listThreads({}, 10), (error: unknown) =>
      error instanceof NativeCustodyPhaseError && error.phase === 'thread_list' && error.category === 'deadline');
    finish({ data: [], nextCursor: null });
  });

  test('native thread-list error never becomes an empty success page or exposes native prose', async () => {
    const client = createFakeClient({ threadList: async () => { throw new Error('PRIVATE native failure'); } });
    const service = new CodexService(client.client);
    await assert.rejects(service.listThreads({}, 100), (error: unknown) =>
      error instanceof NativeCustodyPhaseError && error.phase === 'thread_list' &&
      error.category === 'native_unavailable' && !error.message.includes('PRIVATE'));
  });

  test("should_pass_readThread_params_to_client", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    await service.readThread("thr_123");

    assert.equal(fake.calls.threadReadParams.length, 1);
    assert.deepEqual(fake.calls.threadReadParams[0], { threadId: "thr_123", includeTurns: true });
  });

  test('saved-thread identity reads only native metadata and rejects foreign or non-durable shells', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const path = `/workspace/home/sessions/2026/11/13/turn-${id}.jsonl`;
    let native = { id, path, cwd: '/workspace/projects/interpreter',
      ephemeral: false, status: { type: 'active', activeFlags: [] }, turns: [] } as unknown as v2.Thread;
    const fake = createFakeClient({ threadRead: async () => ({ thread: native }) });
    const service = new CodexService(fake.client);
    assert.deepEqual(await service.readSavedThreadIdentity(id), {
      threadId: id, path, cwd: '/workspace/projects/interpreter', archived: false,
    });
    assert.deepEqual(fake.calls.threadReadParams, [{ threadId: id, includeTurns: false }]);
    // A thread whose history was reverted keeps its identity under the revised rollout name.
    const revised = `/workspace/home/sessions/2026/12/01/rollout-x-${id}_01a2323d-ff8d-738f-aaab-d3e9a2f64e50.jsonl`;
    native = { ...native, path: revised } as v2.Thread;
    assert.equal((await service.readSavedThreadIdentity(id)).path, revised);
    native = { ...native, path } as v2.Thread;
    // A thread whose last turn failed still has a durable identity: input must reach it.
    native = { ...native, status: { type: 'systemError' } } as v2.Thread;
    assert.equal((await service.readSavedThreadIdentity(id)).threadId, id);
    native = { ...native, status: { type: 'idle' } } as v2.Thread;
    for (const changed of [
      { id: '00000000-0000-4000-8000-000000000002' },
      { path: `/workspace/home/archived_sessions/turn-${id}.jsonl` },
      { path: `/workspace/home/sessions/2026/12/01/turn-${id}_not-a-uuid.jsonl` },
      { path: `/workspace/home/sessions/2026/12/01/turn-00000000-0000-4000-8000-000000000002_01a2323d-ff8d-738f-aaab-d3e9a2f64e50.jsonl` },
      { archived: true }, { status: { type: 'unrecognized' } },
      { cwd: '/tmp/private' }, { ephemeral: true },
      { turns: [{ id: 'private', items: [{ text: 'PRIVATE TRANSCRIPT' }] }] },
    ]) {
      native = { ...native, ...changed } as v2.Thread;
      await assert.rejects(service.readSavedThreadIdentity(id), /Exact durable saved-thread identity unavailable/);
      native = { id, path, cwd: '/workspace/projects/interpreter', ephemeral: false,
        status: { type: 'idle' }, turns: [] } as unknown as v2.Thread;
    }
  });

  test("should_pass_setThreadName_params_to_client", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    await service.setThreadName("thr_123", "Project Alpha");

    assert.deepEqual(fake.calls.threadSetNameParams, [
      { threadId: "thr_123", name: "Project Alpha" },
    ]);
  });

  test("should_pass_archiveThread_params_to_client", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    await service.archiveThread("thr_123");

    assert.deepEqual(fake.calls.threadArchiveParams, [
      { threadId: "thr_123" },
    ]);
  });

  test("should_pass_unarchiveThread_params_to_client", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    await service.unarchiveThread("thr_123");

    assert.deepEqual(fake.calls.threadUnarchiveParams, [
      { threadId: "thr_123" },
    ]);
  });

  test("does not preconnect before listThreads", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    await service.listThreads({});

    assert.equal(fake.calls.ensureConnected, 0);
  });

  test("does not preconnect before readThread", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    await service.readThread("thr_abc");

    assert.equal(fake.calls.ensureConnected, 0);
  });

  test("should_pass_listSkills_params_to_client", async () => {
    const fake = createFakeClient();
    const service = new CodexService(fake.client);

    await service.listSkills({ cwds: ["/tmp/project"], forceReload: true });

    assert.equal(fake.calls.skillsListParams.length, 1);
    assert.deepEqual(fake.calls.skillsListParams[0], {
      cwds: ["/tmp/project"],
      forceReload: true,
    });
  });
});
