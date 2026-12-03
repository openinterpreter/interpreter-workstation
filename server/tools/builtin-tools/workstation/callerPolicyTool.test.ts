import { describe, test, expect } from 'bun:test';
import type { BuiltinToolContext } from '../../builtinTools';
import { getBuiltinServerIncludingHidden } from '../../builtinTools';
import { callerPolicyReadTool, readCallerPolicyForCaller } from './callerPolicyTool';
import type { CallerPolicyReadResponse } from '../../../../src/lib/codex/protocol';

const threadId = '00000000-0000-4000-8000-000000000011';
const foreign = '00000000-0000-4000-8000-000000000022';
const available: CallerPolicyReadResponse = { contractVersion: 1, threadId,
  availability: 'available', keyPresence: { interpreterCliPath: true,
    interpreterCliServerConnection: false, interpreterCallerToken: true, path: true },
  ownerIdentity: threadId, policyGeneration: `sha256:${'a'.repeat(64)}`, unavailableReason: null };

describe('exact in-thread caller policy tool', () => {
  test('is discoverable in the normal built-in interpreter server', () => {
    const server = getBuiltinServerIncludingHidden('builtin-interpreter');
    expect(server?.tools.find(tool => tool.name === 'interpreter_caller_policy_read'))
      .toBe(callerPolicyReadTool);
  });
  test('exposes only presence, not private carrier values or an input thread selector', async () => {
    expect(callerPolicyReadTool.mainAgentOnly).toBe(true);
    expect(callerPolicyReadTool.mode).toBe('read');
    expect(callerPolicyReadTool.inputSchema.properties).toEqual({});
    const result = await readCallerPolicyForCaller({ threadId, verifiedCallerThreadId: threadId },
      async owner => { expect(owner).toBe(threadId); return available; });
    expect(JSON.parse(result.content[0]!.text)).toEqual({ available: true, threadId,
      keyPresence: available.keyPresence, policyGeneration: `sha256:${'a'.repeat(64)}` });
    expect(JSON.stringify(result)).not.toContain('private-value');
  });

  test('wrong, absent, subagent and delegated identities never reach native', async () => {
    let calls = 0;
    for (const context of [undefined, { threadId },
      { threadId, verifiedCallerThreadId: foreign },
      { threadId: foreign, verifiedCallerThreadId: threadId },
      { threadId, verifiedCallerThreadId: threadId, isSubagent: true },
      { threadId, verifiedCallerThreadId: threadId, toolCallPath: ['child'] }] as Array<BuiltinToolContext | undefined>) {
      const result = await readCallerPolicyForCaller(context, async () => { calls++; return available; });
      expect(JSON.parse(result.content[0]!.text)).toEqual({ available: false,
        category: 'caller_unavailable' });
    }
    expect(calls).toBe(0);
  });

  test('native active refusal stays typed and private errors stay suppressed', async () => {
    const context = { threadId, verifiedCallerThreadId: threadId };
    const denied = await readCallerPolicyForCaller(context, async () => ({ ...available,
      availability: 'unavailable', keyPresence: null, ownerIdentity: null,
      policyGeneration: null, unavailableReason: 'thread_active' }));
    expect(JSON.parse(denied.content[0]!.text)).toEqual({ available: false,
      category: 'thread_active' });
    const failed = await readCallerPolicyForCaller(context,
      async () => { throw new Error('PRIVATE provider detail'); });
    expect(JSON.parse(failed.content[0]!.text)).toEqual({ available: false,
      category: 'observation_unavailable' });
    expect(JSON.stringify(failed)).not.toContain('PRIVATE');
    const foreignReceipt = await readCallerPolicyForCaller(context,
      async () => ({ ...available, threadId: foreign }));
    expect(JSON.parse(foreignReceipt.content[0]!.text).category).toBe('observation_unavailable');
    const privateReason = await readCallerPolicyForCaller(context,
      async () => ({ ...available, availability: 'unavailable',
        unavailableReason: 'PRIVATE provider detail' as 'state_unavailable' }));
    expect(JSON.parse(privateReason.content[0]!.text).category).toBe('observation_unavailable');
    const replacedKey = await readCallerPolicyForCaller(context,
      async () => ({ ...available, keyPresence: { interpreterCliPath: true,
        interpreterCliServerConnection: true, interpreterCallerToken: true,
        other: true } as unknown as typeof available.keyPresence }));
    expect(JSON.parse(replacedKey.content[0]!.text).category).toBe('observation_unavailable');
  });
});
