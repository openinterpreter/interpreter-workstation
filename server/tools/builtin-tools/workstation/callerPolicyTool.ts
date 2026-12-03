import type { BuiltinToolContext, BuiltinToolDefinition } from '../../builtinTools';
import { getCodexService } from '../../../../src/lib/codex/service';
import type { CallerPolicyReadResponse } from '../../../../src/lib/codex/protocol';

const THREAD = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PRESENCE_KEYS = ['interpreterCliPath', 'interpreterCliServerConnection',
  'interpreterCallerToken', 'path'] as const;
const UNAVAILABLE_REASONS = new Set(['caller_not_owner', 'thread_not_loaded',
  'thread_active', 'pending_incompatible_work', 'stale_generation',
  'runtime_unsupported', 'state_unavailable']);

/** The native connection owner supplies the attestation. An app/CLI caller
 * cannot choose another thread, supply a policy value, or infer key contents. */
export async function readCallerPolicyForCaller(
  context: BuiltinToolContext | undefined,
  read: (threadId: string) => Promise<CallerPolicyReadResponse>,
) {
  const threadId = context?.verifiedCallerThreadId;
  if (!threadId || !THREAD.test(threadId) || context?.threadId !== threadId ||
      context?.isSubagent || (context?.toolCallPath?.length ?? 0) > 0) {
    return { content: [{ type: 'text', text: JSON.stringify({ available: false,
      category: 'caller_unavailable' }) }], isError: true };
  }
  try {
    const result = await read(threadId);
    if (result.threadId !== threadId || result.contractVersion !== 1) throw new Error('Invalid owner');
    if (result.availability !== 'available') {
      return { content: [{ type: 'text', text: JSON.stringify({ available: false,
        category: result.unavailableReason && UNAVAILABLE_REASONS.has(result.unavailableReason)
          ? result.unavailableReason : 'observation_unavailable' }) }], isError: true };
    }
    const presence = result.keyPresence;
    if (!presence || result.ownerIdentity !== threadId ||
        !/^sha256:[0-9a-f]{64}$/.test(result.policyGeneration ?? '') ||
        Object.keys(presence).length !== PRESENCE_KEYS.length ||
        PRESENCE_KEYS.some(key => typeof presence[key] !== 'boolean')) {
      throw new Error('Invalid presence');
    }
    return { content: [{ type: 'text', text: JSON.stringify({ available: true,
      threadId, keyPresence: presence, policyGeneration: result.policyGeneration }) }] };
  } catch {
    return { content: [{ type: 'text', text: JSON.stringify({ available: false,
      category: 'observation_unavailable' }) }], isError: true };
  }
}

export const callerPolicyReadTool: BuiltinToolDefinition = {
  name: 'interpreter_caller_policy_read',
  description: 'Read only this conversation native caller-policy key presence and opaque policy generation, never key values.',
  inputSchema: { type: 'object', properties: {}, required: [] },
  mode: 'read', mainAgentOnly: true, annotations: { readOnlyHint: true },
  handler: (_args, context) => readCallerPolicyForCaller(context,
    threadId => getCodexService().readThreadCallerPolicy(threadId)),
};
