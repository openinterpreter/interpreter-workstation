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

function repairService(repair: NonNullable<CodexClient['agentCallerPolicyRepair']>) {
  return new CodexService({ subscribe: () => () => {}, agentCallerPolicyRepair: repair } as unknown as CodexClient);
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

  test('trusted native CAS repair binds exact owner and suppresses private response fields', async () => {
    const secret = 'private-connection-value';
    const values = { interpreterCliServerConnection: secret };
    const repaired = await repairService(async request => {
      assert.deepEqual(request, { threadId, expectedOwnerIdentity: threadId,
        expectedPolicyGeneration: available.policyGeneration, values });
      return { ...available, keyPresence: { ...presence, interpreterCliServerConnection: true },
        repaired: true, privateDiagnostic: secret } as CallerPolicyReadResponse & {
        repaired: boolean };
    }).repairThreadCallerPolicy(threadId, available.policyGeneration!, values);
    assert.deepEqual(repaired, { ...available,
      keyPresence: { ...presence, interpreterCliServerConnection: true }, repaired: true });
    assert.doesNotMatch(JSON.stringify(repaired), /private-connection-value/);
  });

  test('repair rejects missing identity, foreign owner, contradictory native success and private errors', async () => {
    let calls = 0;
    const native = repairService(async () => { calls++;
      return { ...available, repaired: true };
    });
    await assert.rejects(native.repairThreadCallerPolicy('foreign', available.policyGeneration!,
      { interpreterCliPath: '/private' }), /unavailable/);
    await assert.rejects(native.repairThreadCallerPolicy(threadId, 'stale',
      { interpreterCliPath: '/private' }), /unavailable/);
    await assert.rejects(native.repairThreadCallerPolicy(threadId, available.policyGeneration!,
      { interpreterCliPath: '' }), /unavailable/);
    await assert.rejects(native.repairThreadCallerPolicy(threadId, available.policyGeneration!,
      { unexpected: '/private' } as never), /unavailable/);
    assert.equal(calls, 0);
    await assert.rejects(repairService(async () => ({ ...available, ownerIdentity: 'foreign', repaired: true }))
      .repairThreadCallerPolicy(threadId, available.policyGeneration!, { path: '/private' }), /unavailable/);
    await assert.rejects(repairService(async () => ({ ...available, repaired: false }))
      .repairThreadCallerPolicy(threadId, available.policyGeneration!, { path: '/private' }), /unavailable/);
    await assert.rejects(repairService(async () => ({ ...available, repaired: true,
      keyPresence: { ...presence, interpreterCliServerConnection: false } }))
      .repairThreadCallerPolicy(threadId, available.policyGeneration!,
        { interpreterCliServerConnection: '/private' }), /unavailable/);
    const refused = { ...available, availability: 'unavailable' as const, repaired: false,
      keyPresence: null, ownerIdentity: null, policyGeneration: null,
      unavailableReason: 'thread_active' as const };
    assert.deepEqual(await repairService(async () => refused).repairThreadCallerPolicy(
      threadId, available.policyGeneration!, { path: '/private' }), refused);
    const privateError = await repairService(async () => { throw new Error('private-connection-value'); })
      .repairThreadCallerPolicy(threadId, available.policyGeneration!, { path: '/private' })
      .catch(error => error as Error);
    assert.doesNotMatch(privateError.message, /private-connection-value/);
  });

  test('repair deadline is uncertain and a late native success is never reported as confirmed', async () => {
    let resolve!: (value: CallerPolicyReadResponse & { repaired: boolean }) => void;
    const pending = repairService(() => new Promise(response => { resolve = response; }))
      .repairThreadCallerPolicy(threadId, available.policyGeneration!, { path: '/private' }, 5);
    await assert.rejects(pending, /uncertain/);
    resolve({ ...available, repaired: true });
    await Promise.resolve();
  });
});
