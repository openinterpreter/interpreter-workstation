import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { inspectNativeCustodyTurn, nativeCommandSessionSnapshot, nativeTurnReceipt } from './native-turn-receipt';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

describe('current native command observation', () => {
  const turn = { id: 'turn_1', status: 'inProgress', items: [
    { type: 'commandExecution', id: 'item_1', processId: 'process_1', status: 'inProgress',
      aggregatedOutput: 'private incremental output', exitCode: null, command: 'private shell' },
  ] };
  test('reports native in-progress session and output digest without disclosing private text or claiming OS liveness', () => {
    const observation = nativeCommandSessionSnapshot(turn, true);
    expect(observation).toEqual({ scope: 'native-thread-read-not-os-process-custody',
      observation: 'last-native-turn-only', observationTurnId: 'turn_1', observationTurnStatus: 'inProgress', sessions: [
      { itemId: 'item_1', processId: 'process_1', status: 'inProgress', nativeTurnActiveAtRead: true,
        exitCode: null, outputBytes: 26, outputSha256: sha('private incremental output') },
    ] });
    expect(JSON.stringify(observation)).not.toMatch(/private|shell/);
  });
  test('never upgrades a saved or racy completed native turn to live process custody', () => {
    expect(nativeCommandSessionSnapshot(turn, false).sessions[0].nativeTurnActiveAtRead).toBe(false);
    expect(nativeCommandSessionSnapshot({ ...turn, status: 'completed', items: [
      { ...turn.items[0], status: 'completed', exitCode: 0 },
    ] }, true).sessions[0]).toMatchObject({ nativeTurnActiveAtRead: false, exitCode: 0 });
    expect(nativeCommandSessionSnapshot(null, true)).toMatchObject({
      observation: 'unavailable-no-native-turn', observationTurnId: null,
      observationTurnStatus: null, sessions: [],
    });
  });
  test('operator session bounds are inclusive; overflow validates the tail and never returns a prefix', () => {
    const commands = Array.from({ length: 32 }, (_, i) => ({ ...turn.items[0], id: 'cmd_' + i }));
    const messages = Array.from({ length: 168 }, (_, i) => ({ type: 'agentMessage', id: 'msg_' + i }));
    const items = [...messages, ...commands];
    const project = (items: unknown[]) => inspectNativeCustodyTurn({ ...turn, items }, true, true);
    expect(project(items)?.sessions).toHaveLength(32);
    expect(project([...items, { type: 'agentMessage', id: 'last' }])).toMatchObject({
      observation: 'unavailable-over-limit', sessions: null, commandCount: 32, inProgressCommandCount: 32,
    });
    const tooMany = [...commands, { ...commands[0], id: 'last' }];
    expect(project(tooMany)).toMatchObject({
      observation: 'unavailable-over-limit', sessions: null, commandCount: 33, inProgressCommandCount: 33,
    });
    for (const tail of [null, {}, commands[0], { ...commands[0], id: 'tail', aggregatedOutput: 0 },
      { ...commands[0], id: 'tail', exitCode: '0' }, { ...commands[0], id: 'tail', status: 'unknown' }]) {
      expect(() => project([...tooMany, tail])).toThrow();
    }
  });
  test('fails closed on malformed identifiers, excessive output and unbounded items', () => {
    expect(() => nativeCommandSessionSnapshot({ ...turn, items: [{ ...turn.items[0], processId: 'private process' }] }, true)).toThrow();
    expect(() => nativeCommandSessionSnapshot({ ...turn, items: [{ ...turn.items[0], aggregatedOutput: 'x'.repeat(16_777_217) }] }, true)).toThrow();
    expect(() => nativeCommandSessionSnapshot({ ...turn, items: Array(201).fill(turn.items[0]) }, true)).toThrow();
    expect(() => nativeCommandSessionSnapshot({ ...turn, id: 'private turn' }, true)).toThrow();
    expect(() => nativeCommandSessionSnapshot({ ...turn, items: [turn.items[0],
      { ...turn.items[0], processId: 'process_2', status: 'completed', exitCode: 0 },
    ] }, true)).toThrow('Ambiguous native command item identifier');
  });
});

describe('exact native turn receipt', () => {
  test('enforces one aggregate UTF-8 command-output bound for saved and current receipts', () => {
    const output = 'é'.repeat(4_194_304);
    const items = ['cmd_1', 'cmd_2'].map(id => ({
      type: 'commandExecution', id, status: 'completed', aggregatedOutput: output, exitCode: 0,
    }));
    const turn = { id: 'turn_1', status: 'completed', items };
    expect(nativeTurnReceipt(turn).commandSessions.map(item => item.outputBytes)).toEqual([8_388_608, 8_388_608]);
    expect(nativeCommandSessionSnapshot(turn, false).sessions[1]?.outputSha256).toBe(sha(output));
    const overBound = { ...turn, items: [...items, { ...items[0], id: 'cmd_3', aggregatedOutput: 'x' }] };
    expect(() => nativeTurnReceipt(overBound)).toThrow('Native command output bound exceeded');
    expect(() => nativeCommandSessionSnapshot(overBound, false)).toThrow('Native command output bound exceeded');
    expect(inspectNativeCustodyTurn(turn, false, true)?.sessions).toHaveLength(2);
    expect(inspectNativeCustodyTurn(overBound, false, true)).toMatchObject({
      observation: 'unavailable-over-limit', sessions: null, commandCount: 3, inProgressCommandCount: 0,
    });
    expect(() => inspectNativeCustodyTurn({ ...overBound, items: [...overBound.items, items[0]] }, false, true))
      .toThrow('Ambiguous native command item identifier');
  });

  test('rejects corrupt native process and exit fields in both receipt projections', () => {
    const command = { type: 'commandExecution', id: 'cmd_1', status: 'completed' };
    for (const invalid of [{ processId: 17 }, { exitCode: '0' }, { exitCode: 0.5 },
      { exitCode: NaN }, { exitCode: Number.MAX_SAFE_INTEGER + 1 }]) {
      const input = { id: 'turn_1', status: 'completed', items: [{ ...command, ...invalid }] };
      expect(() => nativeCommandSessionSnapshot(input, false)).toThrow();
      expect(() => nativeTurnReceipt(input)).toThrow();
    }
    for (const optional of [{}, { processId: null, exitCode: null }, { processId: 'proc_1', exitCode: 0 }]) {
      const input = { id: 'turn_1', status: 'completed', items: [{ ...command, ...optional }] };
      expect(nativeTurnReceipt(input).commandSessions[0]).toMatchObject({
        processId: optional.processId ?? null, exitCode: optional.exitCode ?? null,
      });
    }
  });

  test('returns bounded user and supervised-command hashes, never message, output or error prose', () => {
    const input = { id: 'turn_1', status: 'failed', items: [
      { type: 'userMessage', id: 'item_1', content: [{ type: 'text', text: 'private task' }] },
      { type: 'commandExecution', id: 'item_2', processId: 'process_1',
        status: 'completed', aggregatedOutput: 'private stdout', exitCode: 7, command: 'secret command' },
      { type: 'agentMessage', id: 'agent_1', text: 'private helpful response' },
      { type: 'mcpToolCall', id: 'tool_1', status: 'completed', server: 'private-server',
        tool: 'private-outbound', arguments: { body: 'private payload' } },
      { type: 'functionCallOutput', id: 'output_1', output: 'private provider receipt' },
    ], error: { message: 'private error', codexErrorInfo: 'serverOverloaded' } };
    const result = nativeTurnReceipt(input);
    expect(result.userItems).toEqual([{ itemId: 'item_1',
      contentSha256: sha(JSON.stringify(input.items[0].content)),
      contentBytes: Buffer.byteLength(JSON.stringify(input.items[0].content)), clientUserMessageId: null }]);
    expect(result.commandSessions).toEqual([{ itemId: 'item_2', processId: 'process_1',
      status: 'completed', exitCode: 7, outputSha256: sha('private stdout'), outputBytes: 14 }]);
    expect(result.agentMessages).toEqual([{ itemId: 'agent_1', contentSha256: sha('private helpful response'), contentBytes: 24 }]);
    expect(result.toolObservations).toEqual([
      { itemId: 'tool_1', kind: 'mcpToolCall', status: 'completed' },
      { itemId: 'output_1', kind: 'functionCallOutput', status: 'recorded' },
    ]);
    expect(result.externalDeliveryScope).toBe('not-established-by-native-turn');
    expect(result.error).toEqual({ category: 'serverOverloaded', sha256: sha('private error'), bytes: 13 });
    expect(result.clientIdLinkage).toBe('unavailable-from-native-turn');
    expect(result.commandSessionScope).toBe('saved-native-turn-only-not-live-process-custody');
    expect(JSON.stringify(result)).not.toMatch(/private|secret/);
  });

  test('does not infer admission from a failed turn without user item or from a processId', () => {
    const result = nativeTurnReceipt({ id: 'turn_2', status: 'failed', items: [
      { type: 'commandExecution', id: 'item_9', processId: null, status: 'inProgress', aggregatedOutput: null },
    ], error: { message: 'unknown', codexErrorInfo: { newUnknownCategory: {} } } });
    expect(result.userItems).toEqual([]);
    expect(result.commandSessions[0]?.processId).toBeNull();
    expect(result.commandSessions[0]?.exitCode).toBeNull();
    expect(result.error?.category).toBe('unclassified');
  });

  test('rejects ambiguous saved command item IDs without picking an exit or a process', () => {
    const command = { type: 'commandExecution', id: 'cmd_1', processId: 'process_1',
      status: 'completed', exitCode: 0, aggregatedOutput: 'synthetic output' };
    const turn = { id: 'turn_1', status: 'completed' };
    for (const duplicate of [command, { ...command, exitCode: 7 }, { ...command, processId: 'process_2' }]) {
      expect(() => nativeTurnReceipt({ ...turn, items: [command, duplicate] }))
        .toThrow('Ambiguous native command item identifier');
    }
    const receipt = nativeTurnReceipt({
      ...turn, items: [command, { ...command, id: 'cmd_2', exitCode: 7 }],
    });
    expect(receipt.commandSessions.map(({ itemId, exitCode }) => ({ itemId, exitCode })))
      .toEqual([{ itemId: 'cmd_1', exitCode: 0 }, { itemId: 'cmd_2', exitCode: 7 }]);
  });

  test('rejects malformed or unbounded native items instead of claiming complete custody', () => {
    expect(() => nativeTurnReceipt({ id: 'turn_3', status: 'completed', items: [{}] })).toThrow();
    expect(() => nativeTurnReceipt({ id: 'turn_3', status: 'completed', items: Array(2001).fill({ type: 'userMessage', id: 'x' }) })).toThrow();
    expect(() => nativeTurnReceipt({ id: 'turn_3', status: 'completed', items: [
      { type: 'commandExecution', id: 'cmd', aggregatedOutput: 'x'.repeat(16_777_217) },
    ] })).toThrow();
  });

  test('rejects oversized saved turns before reading command output', () => {
    let outputRead = false;
    const command = { type: 'commandExecution', id: 'cmd', status: 'completed',
      get aggregatedOutput() { outputRead = true; return 'synthetic output'; } };
    const items = [command, ...Array.from({ length: 200 }, (_, index) => ({
      type: 'agentMessage', id: `item_${index}`, text: 'fixture',
    }))];
    expect(() => nativeTurnReceipt({ id: 'turn_3', status: 'completed', items }))
      .toThrow('Native turn item bound exceeded');
    expect(outputRead).toBe(false);
  });
  test('rejects excessive model output and malformed tool item rather than disclosing it', () => {
    expect(() => nativeTurnReceipt({ id: 'turn_3', status: 'completed', items: [
      { type: 'agentMessage', id: 'item_1', text: 'x'.repeat(1_048_577) },
    ] })).toThrow();
    expect(() => nativeTurnReceipt({ id: 'turn_3', status: 'completed', items: [
      { type: 'mcpToolCall', id: 'invalid tool id', status: 'completed' },
    ] })).toThrow();
  });
});
