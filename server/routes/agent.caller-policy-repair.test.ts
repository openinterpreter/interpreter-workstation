import { afterEach, describe, expect, test } from 'bun:test';
import express from 'express';
import request from 'supertest';
import { agentTabManager } from '../agentTabManager';
import { getCodexService } from '../../src/lib/codex/service';
import router from './agent';

const app = express();
app.use(express.json());
app.use('/api/agent', router);
const threadId = '00000000-0000-4000-8000-0000000000f0';
const generation = `sha256:${'a'.repeat(64)}`;
const nextGeneration = `sha256:${'b'.repeat(64)}`;
const url = `/api/agent/threads/${threadId}/caller-policy/repair`;
const presence = { interpreterCliPath: true, interpreterCliServerConnection: false,
  interpreterCallerToken: true, path: true };

afterEach(() => {
  delete process.env.WORKSTATION_WAKE_TOKEN;
  agentTabManager.clearAll();
});

describe('operator-only native caller policy repair', () => {
  test('rejects task:read, peer assertion, foreign origin, and malformed generation before native access', async () => {
    process.env.WORKSTATION_WAKE_TOKEN = 'test-operator-token';
    const service = getCodexService();
    const original = service.readNativeCustody;
    let reads = 0;
    service.readNativeCustody = async () => { reads++; throw Error('unexpected'); };
    try {
      expect((await request(app).post(url).send({ expectedGeneration: generation })).status).toBe(401);
      expect((await request(app).post(url).set('X-Interpreter-Supervisor-Assertion', 'task:read')
        .send({ expectedGeneration: generation })).status).toBe(401);
      expect((await request(app).post(url).set('Authorization', 'Bearer test-operator-token')
        .set('Origin', 'https://foreign.example').send({ expectedGeneration: generation })).status).toBe(401);
      expect((await request(app).post(url).set('Authorization', 'Bearer test-operator-token')
        .send({ expectedGeneration: 'not-a-generation' })).status).toBe(400);
      expect(reads).toBe(0);
    } finally { service.readNativeCustody = original; }
  });

  test('reads exact owner and generation, changes only missing values, and reports native readback', async () => {
    process.env.WORKSTATION_WAKE_TOKEN = 'test-operator-token';
    agentTabManager.bindThread({ agentId: 'owner', callerToken: 'agtok_test',
      threadId, workspacePath: '/tmp/owned-workspace' });
    const service = getCodexService();
    const original = { custody: service.readNativeCustody, read: service.readThreadCallerPolicy,
      repair: service.repairThreadCallerPolicy };
    let reads = 0;
    let repairCount = 0;
    service.readNativeCustody = async id => ({ threadId: id,
      status: 'idle', queuedSubmissionCount: 0 }) as any;
    service.readThreadCallerPolicy = async id => ({ contractVersion: 1, threadId: id,
      availability: 'available', ownerIdentity: id, unavailableReason: null,
      policyGeneration: reads++ ? nextGeneration : generation,
      keyPresence: reads === 1 ? presence : { ...presence, interpreterCliServerConnection: true } });
    service.repairThreadCallerPolicy = async (id, expected, values) => {
      repairCount++;
      expect(id).toBe(threadId);
      expect(expected).toBe(generation);
      expect(Object.keys(values)).toEqual(['interpreterCliServerConnection']);
      return { contractVersion: 1, threadId: id, availability: 'available',
        ownerIdentity: id, unavailableReason: null, policyGeneration: nextGeneration,
        keyPresence: { ...presence, interpreterCliServerConnection: true }, repaired: true };
    };
    try {
      const response = await request(app).post(url)
        .set('Authorization', 'Bearer test-operator-token').send({ expectedGeneration: generation });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ repaired: true, policyGeneration: nextGeneration,
        observation: 'native_readback_verified',
        readBefore: { policyGeneration: generation, keyPresence: presence },
        readAfter: { policyGeneration: nextGeneration,
          keyPresence: { ...presence, interpreterCliServerConnection: true } } });
      expect(response.text).not.toContain('agtok_test');
      expect(reads).toBe(2);
      expect(repairCount).toBe(1);
      const stale = await request(app).post(url)
        .set('Authorization', 'Bearer test-operator-token').send({ expectedGeneration: generation });
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ category: 'stale_generation', repaired: false });
      expect(repairCount).toBe(1);
      service.readThreadCallerPolicy = async id => ({ contractVersion: 1, threadId: id,
        availability: 'unavailable', ownerIdentity: null, unavailableReason: 'thread_not_loaded',
        policyGeneration: null, keyPresence: null });
      const unloaded = await request(app).post(url)
        .set('Authorization', 'Bearer test-operator-token').send({ expectedGeneration: generation });
      expect(unloaded.status).toBe(503);
      expect(unloaded.body).toMatchObject({ category: 'native_unavailable', repaired: false });
      expect(repairCount).toBe(1);
    } finally { Object.assign(service, { readNativeCustody: original.custody,
      readThreadCallerPolicy: original.read, repairThreadCallerPolicy: original.repair }); }
  });
});
