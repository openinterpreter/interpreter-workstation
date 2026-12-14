import { test, expect, afterEach, spyOn } from 'bun:test';
import express from 'express';
import { createServer, type Server } from 'node:http';
import { CodexService, type CodexClient } from '../../src/lib/codex/service';
import { readStableSupervisorGoal } from '../utils/supervisorGoalRead';
import { createSupervisorPeerRouter } from './supervisorPeer';

const header = 'x-blue-goal-read-stage';
const threadId = '00000000-0000-4000-8000-000000000001';
const goal = { threadId, objective: 'synthetic', status: 'active', tokenBudget: null,
  tokensUsed: 4, timeUsedSeconds: 2, createdAt: 1, updatedAt: 2 };
const revision = { goalId: '00000000-0000-4000-8000-000000000002',
  status: 'active', missionRevision: 1, lifecycleRevision: 2 };
const spoof = { message: 'revision_deadline', stage: 'revision_missing', [header]: 'snapshot_check' };
const silent = () => new Promise<never>(() => {});
let server: Server;
afterEach(() => server.close());

async function fixture() {
  let calls = '', connected = true;
  const app = express();
  const state = {
    auth: 'allowed', maxWait: 3000, unknown: false,
    revision: (): unknown => ({ goal, revision }),
    document: (): unknown => ({ goal, document: null, content: null }),
    disconnect: () => { connected = false; },
  };
  const reader = new CodexService({ subscribe: () => () => {},
    captureSupervisorObservation: () => () => connected,
    threadGoalRevisionGet: async () => { calls += 'R'; return state.revision(); },
    threadGoalDocumentGet: async () => { calls += 'D'; return state.document(); },
  } as unknown as CodexClient);
  app.use('/peer', createSupervisorPeerRouter({
    targetComputer: 'target-1',
    verify: async () => {
      if (state.auth === 'throw') throw spoof;
      if (state.auth === 'none') return null;
      return { issuer: 'enrolled-issuer', subject: 'supervisor-1', sourceComputer: 'source-1',
        targetComputer: 'target-1', threadId, expiresAt: Date.now() + 60_000,
        capabilities: state.auth === 'allowed' ? ['goal:read'] : ['task:read'] };
    },
    readGoal: async (id, report) => {
      if (state.unknown) throw spoof;
      return readStableSupervisorGoal(reader, id, state.maxWait, { sameOwner: reader.captureSupervisorObservation(), report });
    },
    resumeGoal: async () => { throw spoof; },
    readTerminal: async () => { throw spoof; },
  }));
  server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No listener');
  const base = 'http://127.0.0.1:' + address.port + '/peer/threads/' + threadId;
  const get = (method = 'GET', path = '/goal') =>
    fetch(base + path, { method, headers: { [header]: 'projection' } });
  async function check(stage: string | null, expectedCalls: string, status = 503, method = 'GET', path = '/goal') {
    calls = '';
    const response = await get(method, path);
    expect(response.status).toBe(status);
    expect(response.headers.get(header)).toBe(stage);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(calls).toBe(expectedCalls);
    if (status === 503 && method === 'GET' && path === '/goal') {
      expect(await response.json()).toEqual({ available: false, category: 'read_unavailable' });
    } else await response.text();
  }
  return { state, check, get, calls: () => calls };
}

test('revision_missing requires a matched concrete valid Goal and true omission', async () => {
  const { state, check } = await fixture();
  state.revision = () => ({ goal });
  await check('revision_missing', 'R');
  for (const invalid of [null, {}, { goal: null }, { goal, revision: null }, { goal, revision: undefined },
    { goal, revision: {} }, { goal: { ...goal, threadId: revision.goalId } },
    { goal: { ...goal, status: 'other' } }, { goal: { ...goal, tokensUsed: -1 } },
    { goal: { ...goal, objective: '' } }, { goal: { threadId } }]) {
    state.revision = () => invalid;
    await check('revision_invalid', 'R');
  }
  let index = 0;
  state.revision = () => ++index === 1 ? { goal, revision } : { goal };
  await check('revision_missing', 'RDR');
  state.revision = () => ({ goal, revision });
  state.document = () => { state.disconnect(); throw spoof; };
  await check(null, 'RD');
  await check(null, '');
});

test('a disconnect before the omission is observed is not a revision_missing diagnosis', async () => {
  const { state, check } = await fixture();
  state.revision = () => { state.disconnect(); return { goal }; };
  await check(null, 'R');
  await check(null, '');
});

test('actual service, sampler and HTTP boundaries do not trust error labels or retry', async () => {
  const { state, check } = await fixture();
  state.revision = () => { throw spoof; };
  await check('revision_rpc', 'R');
  state.revision = () => ({ goal, revision });
  state.document = () => { throw spoof; };
  await check('document_rpc', 'RD');
  state.document = () => ({ goal, document: null, content: 'invalid' });
  await check('document_invalid', 'RD');
  state.document = () => ({ goal: { ...goal, objective: 'changed' }, document: null, content: null });
  await check('snapshot_check', 'RDR');
  const large = { ...goal, objective: 'x'.repeat(262145) };
  state.revision = () => ({ goal: large, revision });
  state.document = () => ({ goal: large, document: null, content: null });
  await check('projection', 'RDR');
  state.revision = () => ({ goal: null, revision: null });
  state.document = () => ({ goal: null, document: null, content: null });
  await check(null, 'RDR', 200);
});

test('a late revision reply reports a deadline only while the original owner is connected', async () => {
  const { state, check } = await fixture();
  let now = 0;
  const clock = spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const late = () => { now += state.maxWait + 1; return { goal, revision }; };
    state.revision = late;
    await check('revision_deadline', 'R');
    let index = 0;
    state.revision = () => ++index === 1 ? { goal, revision } : late();
    await check('revision_deadline', 'RDR');
    state.revision = () => { state.disconnect(); return late(); };
    await check(null, 'R');
  } finally { clock.mockRestore(); }
});

test('local deadlines belong only to the in-flight read, including the trailing revision', async () => {
  const { state, check } = await fixture();
  state.maxWait = 60;
  state.revision = silent;
  await check('revision_deadline', 'R');
  let index = 0;
  state.revision = () => ++index === 1 ? { goal, revision } : silent();
  await check('revision_deadline', 'RDR');
  state.revision = () => ({ goal, revision });
  state.document = silent;
  await check('document_deadline', 'RD');
});

test('only an authorized failing GET can carry a known stage; HEAD and other actions omit', async () => {
  const { state, check } = await fixture();
  state.revision = () => ({ goal });
  for (const auth of ['none', 'denied', 'throw']) {
    state.auth = auth;
    await check(null, '', auth === 'throw' ? 503 : 403);
  }
  state.auth = 'allowed';
  await check(null, 'R', 503, 'HEAD');
  await check(null, '', 403, 'GET', '/turns/current');
  state.unknown = true;
  await check(null, '');
});

test('concurrent failures cannot leak stages between requests', async () => {
  const { state, get } = await fixture();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  state.document = () => new Promise((_, reject) => {
    release = () => reject(spoof);
    entered();
  });
  const first = get();
  await started;
  state.revision = () => ({ goal });
  const second = await get();
  release();
  expect(second.headers.get(header)).toBe('revision_missing');
  expect((await first).headers.get(header)).toBe('document_rpc');
});

test('a deferred document settling after 503 never triggers a trailing revision', async () => {
  const { state, check, calls } = await fixture();
  let resolve!: (value: unknown) => void;
  const pending = new Promise(done => { resolve = done; });
  state.maxWait = 60;
  state.document = () => pending;
  await check('document_deadline', 'RD');
  resolve({ goal, document: null, content: null });
  await new Promise<void>(done => setImmediate(done));
  expect(calls()).toBe('RD');
});

test('a generation change during a successful native read blocks the next RPC', async () => {
  const { state, check } = await fixture();
  state.document = () => { state.disconnect(); return { goal, document: null, content: null }; };
  await check(null, 'RD');
});
