import { describe, test } from 'bun:test';
import assert from 'node:assert/strict';
import { CodexService, type CodexClient } from './service';
import type { CallerPolicyReadResponse } from './protocol';

const threadId = '00000000-0000-4000-8000-000000000011';
const presence = { interpreterCliPath: true, interpreterCliServerConnection: false,
  interpreterCallerToken: true, path: true };
const available: CallerPolicyReadResponse = { contractVersion: 1, threadId,
  availability: 'available', keyPresence: presence, ownerIdentity: threadId,
  policyGeneration: `sha256:${'a'.repeat(64)}`, unavailableReason: null };

function service(read?: (request: { threadId: string }) => Promise<CallerPolicyReadResponse>) {
  return new CodexService({ subscribe: () => () => {}, agentCallerPolicyRead: read } as unknown as CodexClient);
}

describe('owner-bound native caller policy attestation', () => {
  test('returns only exact-thread key presence and opaque CAS identity', async () => {
    const result = await service(async request => {
      assert.deepEqual(request, { threadId });
      return available;
    }).readThreadCallerPolicy(threadId);
    assert.deepEqual(result, available);
    assert.doesNotMatch(JSON.stringify(result), /private-value|connection-secret/);
    const extra = await service(async () => ({ ...available,
      privateDiagnostic: 'connection-secret' } as CallerPolicyReadResponse))
      .readThreadCallerPolicy(threadId);
    assert.deepEqual(extra, available);
    assert.doesNotMatch(JSON.stringify(extra), /connection-secret/);
  });

  test('refuses foreign owner, unbound thread and contradictory key shape', async () => {
    await assert.rejects(service(async () => available).readThreadCallerPolicy('thread_other'), /unavailable/);
    await assert.rejects(service(async () => ({ ...available, ownerIdentity: 'other' }))
      .readThreadCallerPolicy(threadId), /unavailable/);
    await assert.rejects(service(async () => ({ ...available,
      policyGeneration: 'PRIVATE policy value' }))
      .readThreadCallerPolicy(threadId), /unavailable/);
    await assert.rejects(service(async () => ({ ...available,
      keyPresence: { ...presence, unexpected: true } as typeof presence }))
      .readThreadCallerPolicy(threadId), /unavailable/);
    await assert.rejects(service(async () => ({ ...available,
      keyPresence: { interpreterCliPath: true, interpreterCliServerConnection: true,
        interpreterCallerToken: true, unexpected: true } as unknown as typeof presence }))
      .readThreadCallerPolicy(threadId), /unavailable/);
    const denied = { ...available, availability: 'unavailable' as const,
      keyPresence: null, ownerIdentity: null, policyGeneration: null,
      unavailableReason: 'thread_active' as const };
    assert.deepEqual(await service(async () => denied).readThreadCallerPolicy(threadId), denied);
    const extraDenied = await service(async () => ({ ...denied,
      privateDiagnostic: 'connection-secret' } as CallerPolicyReadResponse))
      .readThreadCallerPolicy(threadId);
    assert.deepEqual(extraDenied, denied);
  });

  test('deadline is unavailable and late completion cannot become a positive receipt', async () => {
    let resolve!: (result: CallerPolicyReadResponse) => void;
    const reading = service(() => new Promise(response => { resolve = response; }))
      .readThreadCallerPolicy(threadId, 5);
    await assert.rejects(reading, /unavailable/);
    resolve(available);
    await Promise.resolve();
  });
});
