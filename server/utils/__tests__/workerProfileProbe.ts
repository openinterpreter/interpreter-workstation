import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import agentRouter from '../../routes/agent';
import { getCodexClient, shutdownCodexRuntime } from '../../../src/lib/codex/service';
import { installWorkerProfile, workerProfileMetadata } from '../workerProfile';
import { WakeSources } from '../wakeSources';
import { stopWakeSources, useWakeSourcesForTest } from '../wakeSourcesRuntime';

const file = process.argv[2]!;
const app = express();
app.use('/api/agent', agentRouter);
const endpoint = '/api/agent/runtime/version';
const read = (url = endpoint) => request(app).get(url).set('Authorization', 'Bearer test-only');
const empty = await read().expect(200);
assert.equal(empty.body.initializedOwnerGeneration, null);
assert.equal(empty.body.wakeReceiptFormat, null);
assert(!('profileId' in empty.body));
assert.throws(() => installWorkerProfile(file, '0'.repeat(64)), /^Error: Invalid worker profile$/);
assert.deepEqual(workerProfileMetadata(), {});
installWorkerProfile(file);
writeFileSync(file, '{}');
assert.throws(() => installWorkerProfile(file));
await request(app).get(endpoint).expect(401);
await request(app).get(endpoint).set('Authorization', 'test-only').expect(401);
await read().set('Host', 'remote.invalid').expect(401);
for (const [header, value] of [
  ['Forwarded', 'for=127.0.0.1'], ['X-Forwarded-For', '127.0.0.1'],
  ['X-Forwarded-Host', 'localhost'], ['X-Forwarded-Proto', 'https'],
  ['X-Forwarded-Port', '443'], ['Via', '1.1 localhost'], ['X-Real-IP', '127.0.0.1'],
  ['Forwarded', ''], ['X-Forwarded-For', ''],
] as const) {
  await read().set(header, value).expect(401).expect('Cache-Control', 'no-store');
}
const metadata = { profileId: 'worker-1', profileVersion: '1.0.0', profileSha256: process.env.AGENT_HOST_WORKER_PROFILE_SHA256 };
const expected = { ...empty.body, ...metadata };
const initial = await read().expect(200).expect('Cache-Control', 'no-store');
assert.deepEqual(initial.body, expected);
const custody = await read('/api/agent/custody/global').expect(200);
for (const [key, value] of Object.entries(metadata)) assert.equal(custody.body[key], value);
assert(!custody.text.includes('fixtures'));
const client = getCodexClient();
const calls: Array<[string, string]> = [];
Object.assign(client, {
  rpcRequest: async (method: string, params: { developerInstructions: string }) => {
    calls.push([method, params.developerInstructions]);
    return { thread: { id: 'existing' } };
  },
  connectedRuntimeGeneration: () => 0,
});
assert.deepEqual((await read()).body, { ...expected, initializedOwnerGeneration: 0 });
await client.startThread('fake', null, null, null, 'base');
await client.resumeThread('existing');
await client.forkThread('existing', 'turn');
await client.startMcpToolThread({});
const contract = 'Worker profile worker-1@1.0.0 sha256:' + metadata.profileSha256 + '\nUse "fixtures": only ✓';
assert.deepEqual(calls, [['thread/start', 'base\n\n' + contract], ['thread/resume', contract],
  ['thread/fork', contract], ['thread/start', contract]]);
shutdownCodexRuntime();
const retired = await read().expect(200);
assert.notEqual(retired.body.runtimeInstanceId, initial.body.runtimeInstanceId);
assert.equal(retired.body.initializedOwnerGeneration, null);
const unexpected = async (): Promise<never> => { throw Error('Unexpected wake operation'); };
const ledger = new WakeSources({ inspect: unexpected, start: unexpected, steer: unexpected },
  path.join(path.dirname(file), 'ledger'), 30_000, { intervalMs: 0, followUpMs: 0 });
await ledger.initialize();
useWakeSourcesForTest(ledger);
try {
  const ready = await read().expect(200);
  assert.equal(ready.body.wakeReceiptFormat, 1);
  assert.equal(ready.body.initializedOwnerGeneration, null);
  const draining = stopWakeSources();
  assert.equal((await read().expect(200)).body.wakeReceiptFormat, null);
  await draining;
} finally {
  await ledger.stop();
  useWakeSourcesForTest();
}
console.log('profile checks passed');
