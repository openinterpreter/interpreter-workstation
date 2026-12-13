import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import express from 'express';
import request from 'supertest';
import agentRouter from './agent';
import { CodexService } from '../../src/lib/codex/service';

const remoteApp = express();
remoteApp.use((req, _res, next) => {
  Object.defineProperty(req.socket, 'remoteAddress', { value: '10.0.0.5', configurable: true });
  next();
});
remoteApp.use(express.json());
remoteApp.use('/api/agent', agentRouter);
const app = express();
app.use(express.json());
app.use('/api/agent', agentRouter);

const threadId = '01a10d83-0ca6-75e4-843e-2d03aa5f41cd';
const url = `/api/agent/threads/${threadId}/model`;
const token = 'private-test-token';
const luna = { model: 'gpt-5.6-luna', reasoningEffort: 'max' };
const previousToken = process.env.WORKSTATION_WAKE_TOKEN;
const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  if (previousToken === undefined) delete process.env.WORKSTATION_WAKE_TOKEN;
  else process.env.WORKSTATION_WAKE_TOKEN = previousToken;
  while (spies.length) spies.pop()!.mockRestore();
});

function fakeService(state = { ...luna }) {
  const read = spyOn(CodexService.prototype, 'readThreadMetadata').mockImplementation(async () => ({
    id: threadId, cwd: '/work', modelProvider: 'openai', ephemeral: false, ...state,
    status: { type: 'active', activeFlags: [] } }) as never);
  const archived = spyOn(CodexService.prototype, 'listArchivedThreads')
    .mockResolvedValue({ data: [], nextCursor: null } as never);
  const models = spyOn(CodexService.prototype, 'listModels').mockResolvedValue({ nextCursor: null, data: [
    { model: 'gpt-6.1-sol', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }] },
  ] } as never);
  const update = spyOn(CodexService.prototype, 'updateThreadModelSettings').mockImplementation(async params => {
    state.model = params.model; state.reasoningEffort = params.effort;
  });
  const startTurn = spyOn(CodexService.prototype, 'startTurn');
  spies.push(read, archived, models, update, startTurn);
  return { update, startTurn, read };
}

describe('thread model routes', () => {
  test('refuse a missing or wrong token, a non-loopback caller and a relayed request', async () => {
    process.env.WORKSTATION_WAKE_TOKEN = token;
    const { update, read } = fakeService();
    const body = { model: 'gpt-6.1-sol', reasoningEffort: 'medium', expected: luna };
    expect((await request(app).post(url).send(body)).status).toBe(401);
    expect((await request(app).get(url)).status).toBe(401);
    expect((await request(app).post(url).set('Authorization', 'Bearer wrong').send(body)).status).toBe(401);
    expect((await request(remoteApp).post(url).set('Authorization', `Bearer ${token}`).send(body)).status).toBe(401);
    expect((await request(remoteApp).get(url).set('Authorization', `Bearer ${token}`)).status).toBe(401);
    expect((await request(app).post(url).set('Authorization', `Bearer ${token}`)
      .set('X-Forwarded-Host', 'relay.example').send(body)).status).toBe(401);
    expect((await request(app).get(url).set('Authorization', `Bearer ${token}`)
      .set('Origin', 'https://elsewhere.example')).status).toBe(401);
    delete process.env.WORKSTATION_WAKE_TOKEN;
    expect((await request(app).post(url).set('Authorization', `Bearer ${token}`).send(body)).status).toBe(401);
    expect(update).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  test('missing effort is 400 and a below-floor model is 422 model_below_floor', async () => {
    process.env.WORKSTATION_WAKE_TOKEN = token;
    const { update } = fakeService();
    const missing = await request(app).post(url).set('Authorization', `Bearer ${token}`)
      .send({ model: 'gpt-6.1-sol', expected: luna });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('reasoning_effort_required');
    for (const model of ['gpt-6-sol', 'gpt-5.6-luna', 'gpt-6-astra', 'gpt-reserve']) {
      const response = await request(app).post(url).set('Authorization', `Bearer ${token}`)
        .send({ model, reasoningEffort: 'medium', expected: luna });
      expect(response.status).toBe(422);
      expect(response.body.code).toBe('model_below_floor');
    }
    expect(update).not.toHaveBeenCalled();
  });

  test('stale expected is 409 with the current values', async () => {
    process.env.WORKSTATION_WAKE_TOKEN = token;
    const { update } = fakeService();
    const response = await request(app).post(url).set('Authorization', `Bearer ${token}`)
      .send({ model: 'gpt-6.1-sol', reasoningEffort: 'medium', expected: { model: 'gpt-6-sol', reasoningEffort: 'high' } });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'expected_mismatch', current: luna });
    expect(update).not.toHaveBeenCalled();
  });

  test('success updates once, starts no turn, and a repeat makes no runtime update', async () => {
    process.env.WORKSTATION_WAKE_TOKEN = token;
    const { update, startTurn } = fakeService();
    const target = { model: 'gpt-6.1-sol', reasoningEffort: 'medium' };
    const response = await request(app).post(url).set('Authorization', `Bearer ${token}`)
      .send({ ...target, expected: luna });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ threadId, previous: luna, current: target, appliesFrom: 'next_turn' });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[0]).toEqual({ threadId, model: 'gpt-6.1-sol', effort: 'medium' });
    const repeat = await request(app).post(url).set('Authorization', `Bearer ${token}`)
      .send({ ...target, expected: target });
    expect(repeat.status).toBe(200);
    expect(repeat.body).toEqual({ threadId, previous: target, current: target, appliesFrom: 'next_turn' });
    expect(update).toHaveBeenCalledTimes(1);
    expect(startTurn).not.toHaveBeenCalled();
  });

  test('GET returns the stored values, the target and the offered models', async () => {
    process.env.WORKSTATION_WAKE_TOKEN = token;
    fakeService();
    const response = await request(app).get(url).set('Authorization', `Bearer ${token}`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ threadId, ...luna, modelProvider: 'openai', status: 'active',
      target: 'gpt-6.3-astra', offered: ['gpt-6.1-sol'] });
  });
});
