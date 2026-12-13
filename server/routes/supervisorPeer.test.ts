import { afterEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import express from 'express';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSupervisorPeerRouter } from './supervisorPeer';
import { createSupervisorGoal, SupervisorGoalCreateError } from '../utils/supervisorGoalCreate';
import { readStableSupervisorGoal } from '../utils/supervisorGoalRead';
import { GoalRevisionConflictError } from '../../src/lib/codex/goal-revision';
import { ManagedGoalDocumentError } from '../../src/lib/codex/goal-document';
import type { VerifiedSupervisorGrant } from '../utils/supervisorPeerScope';
import type { NativeTerminalStatusRequest, NativeTerminalStatusResponse } from '../../src/lib/codex/native-terminal-status';
import { nativeTurnReceipt } from '../../src/lib/codex/native-turn-receipt';
import { MAX_THREAD_ARTIFACT_BYTES, ThreadArtifactReceipts } from '../utils/threadArtifactReceipts';
import { NativeSubmissionJournal } from '../utils/nativeSubmissionJournal';
import { CodexService } from '../../src/lib/codex/service';

const threadId = '00000000-0000-4000-8000-000000000001';
const createBody = { creationId: 'unique-supervisor-job', objective: 'managed',
  document: 'mission', precondition: { kind: 'completed' as const,
    expectedGoalId: '00000000-0000-4000-8000-000000000004',
    expectedStatus: 'complete' as const, expectedMissionRevision: 4,
    expectedLifecycleRevision: 7 } };
const grant: VerifiedSupervisorGrant = {
  issuer: 'enrolled-issuer', subject: 'supervisor-1', sourceComputer: 'source-1',
  targetComputer: 'target-1', threadId,
  capabilities: ['goal:read', 'goal:create', 'goal:resume', 'task:read', 'command:read', 'artifact:read'],
  expiresAt: Date.now() + 60_000,
};
let server: Server | undefined;
afterEach(() => server?.close());

async function fixture(verified: VerifiedSupervisorGrant | null = grant, alteredDocument = false,
  resumeError?: Error, continuation: 'loaded' | 'already_loaded' | 'already_running' |
    'not_started' = 'loaded', readArtifact?: ThreadArtifactReceipts['get'],
    readTerminal?: (input: NativeTerminalStatusRequest) => Promise<NativeTerminalStatusResponse>,
    readSubmission?: NonNullable<Parameters<typeof createSupervisorPeerRouter>[0]['readSubmission']>,
    readJournal?: NativeSubmissionJournal['lookup']) {
  const calls = { goal: 0, create: 0, resume: 0, update: 0, objective: 0, document: 0,
    terminal: 0, terminalList: 0,
    artifact: 0, journal: 0, submission: 0 };
  const app = express();
  app.use(express.json({ limit: '2kb' }));
  app.use('/peer', createSupervisorPeerRouter({
    targetComputer: 'target-1', verify: async () => verified,
    readGoal: async () => { calls.goal++; return { goal: {
      threadId, status: 'blocked', objective: 'retained',
    } as never, revision: { goalId: '00000000-0000-4000-8000-000000000004',
      status: 'blocked', missionRevision: 4, lifecycleRevision: 7 }, document: {
        content: '# retained mission', byteLength: Buffer.byteLength('# retained mission'),
        sha256: createHash('sha256').update(alteredDocument ? '# other mission' : '# retained mission').digest('hex'),
        missionRevision: 4,
      } }; },
    createGoal: async () => { calls.create++; throw new Error('creation outcome unknown'); },
    resumeGoal: async (_thread, expected) => { calls.resume++;
      if (resumeError) throw resumeError;
      return { revision: { ...expected, status: 'active' }, continuation }; },
    updateGoalStatus: async (_thread, expected, status) => { calls.update++;
      if (resumeError) throw resumeError;
      return { ...expected, status, lifecycleRevision: expected.lifecycleRevision + 1 }; },
    updateGoalObjective: async (_thread, expected) => { calls.objective++;
      if (resumeError) throw resumeError;
      return { ...expected, missionRevision: expected.missionRevision + 1,
        lifecycleRevision: expected.lifecycleRevision + 1 }; },
    updateGoalDocument: async (_thread, expected, document) => { calls.document++;
      if (resumeError) throw resumeError;
      return { revision: { ...expected, missionRevision: expected.missionRevision + 1,
        lifecycleRevision: expected.lifecycleRevision + 1 }, document: {
        path: 'opaque-native-path', sha256: createHash('sha256').update(document).digest('hex'),
        byteLength: Buffer.byteLength(document), missionRevision: expected.missionRevision + 1 } }; },
    readTerminal: async input => {
      calls.terminal++;
      if (readTerminal) return readTerminal(input);
      throw new Error('private command text');
    },
    listTerminalOwners: async () => { calls.terminalList++; return { data: [{ threadId,
      turnId: '00000000-0000-4000-8000-000000000003', itemId: 'item-1',
      nativeProcessId: 'process-1', terminalGeneration: 1 }], nextCursor: null }; },
    readJournal: async (id, clientId) => { calls.journal++;
      if (readJournal) return readJournal(id, clientId);
      return { requestId: 'request-1', threadId,
      clientUserMessageId: 'client-1', phase: 'turn_started', turnId: 'turn-1', at: 'now' }; },
    readSubmission: async (...args) => { calls.submission++;
      if (readSubmission) return readSubmission(...args);
      const [, clientUserMessageId] = args;
      return { threadId, clientUserMessageId, linkage: 'native_user_item',
        nativeMatch: { turnId: 'turn-1', userItemId: 'item-1', status: 'completed', commandSessions: [] },
        queuedSubmissionIds: [], custodyVerified: true,
        commandSessionScope: 'saved-native-turn-only-not-live-process-custody' as const };
    },
    readArtifact: async (_thread, receipt, content) => { calls.artifact++;
      if (readArtifact) return readArtifact(_thread, receipt, content);
      return { threadId, receiptId: receipt, sha256: createHash('sha256').update('owned').digest('hex'), size: 5,
        path: '/private/storage/never-return-this',
        ...(content ? { contentBase64: Buffer.from('owned').toString('base64') } : {}) };
    },
  }));
  server = createServer(app);
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No listener');
  return { base: `http://127.0.0.1:${address.port}/peer/threads/${threadId}`, calls };
}

describe('enrolled supervisor peer route seam', () => {
  it('attests only exact-generation native terminal observations on the peer wire', async () => {
    const owner = { threadId, turnId: 'turn-1', itemId: 'item-1',
      nativeProcessId: 'process-1', terminalGeneration: 3 };
    const running = { phase: 'running' as const, outputBytes: 4,
      outputSha256: createHash('sha256').update('test').digest('hex'), outputCapReached: false,
      exitCode: null, terminalGeneration: 3, observationTimedOut: false };
    let native: NativeTerminalStatusResponse = running;
    const { base, calls } = await fixture(grant, false, undefined, 'loaded', undefined, async input => {
      expect(input).toEqual(owner);
      return { ...native, stdout: 'not on the wire' };
    });
    const request = (url = base) => fetch(`${url}/terminals/status`, { method: 'POST',
      headers: { Authorization: 'Bearer enrolled', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...owner, threadId: 'ignored-body-thread' }) });
    const wrongThread = await request(base.replace(threadId, '00000000-0000-4000-8000-000000000002'));
    expect(wrongThread.status).toBe(403);
    expect((await wrongThread.json()).available).toBe(false);
    expect(calls.terminal).toBe(0);
    const exited = { ...running, phase: 'exited' as const, exitCode: 7 };
    for (const observation of [running, exited]) {
      native = observation;
      const response = await request();
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ available: true, ...observation, custodyVerified: true });
    }
    for (const observation of [
      { ...running, terminalGeneration: 4 },
      { ...running, phase: 'unknown' as const },
    ]) {
      native = observation;
      const response = await request();
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ available: false, category: 'observation_unavailable' });
    }
    expect(calls.terminal).toBe(4);
  });
  it('reads a Goal without a document at any mission revision', async () => {
    const read = async (missionRevision: number) => {
      const app = express();
      const revision = { goalId: '00000000-0000-4000-8000-000000000004', status: 'active' as const,
        missionRevision, lifecycleRevision: 7 };
      app.use('/peer', createSupervisorPeerRouter({
        targetComputer: 'target-1', verify: async () => grant,
        readGoal: async () => ({ goal: { threadId, status: 'active', objective: 'retained' } as never,
          revision, document: null }),
        resumeGoal: async () => { throw new Error('unused'); },
        readTerminal: async () => { throw new Error('unused'); },
      }));
      server = createServer(app);
      await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No listener');
      const response = await fetch(`http://127.0.0.1:${address.port}/peer/threads/${threadId}/goal`);
      server.close();
      return { status: response.status, body: await response.json(), revision };
    };
    const initial = await read(0);
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual({ available: true,
      goal: { threadId, status: 'active', objective: 'retained' }, revision: initial.revision, document: null });
    const later = await read(4);
    // An objective change advances the mission revision without a document.
    expect(later.status).toBe(200);
    expect(later.body).toEqual({ available: true,
      goal: { threadId, status: 'active', objective: 'retained' }, revision: later.revision, document: null });
  });
  it('status update requires exact enrolled grant, active CAS, and a paused/blocked-only change', async () => {
    const expected = { goalId: '00000000-0000-4000-8000-000000000004',
      status: 'active', missionRevision: 4, lifecycleRevision: 7 };
    const own = { ...grant,
      capabilities: [...grant.capabilities, 'goal:status-update' as const] };
    const post = (url: string, body: unknown) => fetch(`${url}/goal/status`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const absent = await fixture({ ...own, capabilities: grant.capabilities });
    expect((await post(absent.base, { expected, status: 'paused' })).status).toBe(403);
    expect(absent.calls.update).toBe(0);
    server?.close();
    const wrongTarget = await fixture({ ...own, targetComputer: 'foreign-host' });
    expect((await post(wrongTarget.base, { expected, status: 'paused' })).status).toBe(403);
    expect(wrongTarget.calls.update).toBe(0);
    server?.close();
    const { base, calls } = await fixture(own);
    expect((await post(base.replace(threadId, '00000000-0000-4000-8000-000000000002'),
      { expected, status: 'paused' })).status).toBe(403);
    for (const body of [
      { expected: { ...expected, status: 'blocked' }, status: 'paused' },
      { expected, status: 'active' }, { expected, status: 'complete' },
      { expected, status: 'paused', objective: 'overreach' },
      { expected: { ...expected, lifecycleRevision: -1 }, status: 'paused' },
    ]) expect((await post(base, body)).status).toBe(400);
    expect(calls.update).toBe(0);
    const result = await post(base, { expected, status: 'paused' });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ available: true, revision: {
      ...expected, status: 'paused', lifecycleRevision: 8 } });
    expect(calls.update).toBe(1);
  });
  it('classifies native CAS conflict and unknown mutation without retry or content leak', async () => {
    const own = { ...grant,
      capabilities: [...grant.capabilities, 'goal:status-update' as const] };
    const body = JSON.stringify({ status: 'blocked', expected: {
      goalId: '00000000-0000-4000-8000-000000000004',
      status: 'active', missionRevision: 4, lifecycleRevision: 7 } });
    const request = (base: string) => fetch(`${base}/goal/status`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body });
    const conflict = await fixture(own, false, new GoalRevisionConflictError());
    const rejected = await request(conflict.base);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual({ available: false, category: 'stale_revision' });
    expect(conflict.calls.update).toBe(1);
    server?.close();
    const unknown = await fixture(own, false, Error('secret native content'));
    const unconfirmed = await request(unknown.base);
    expect(unconfirmed.status).toBe(503);
    expect(await unconfirmed.json()).toEqual({ available: false, category: 'mutation_unconfirmed' });
    expect(unknown.calls.update).toBe(1);
  });
  it('amends an exact cross-host assigned Goal objective or document through independent native CAS', async () => {
    const exact = { ...grant, capabilities: [...grant.capabilities,
      'goal:objective-update' as const, 'goal:document-update' as const] };
    const expected = { goalId: '00000000-0000-4000-8000-000000000004',
      status: 'active', missionRevision: 4, lifecycleRevision: 7 };
    const post = (base: string, path: string, body: unknown) => fetch(`${base}/goal/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const { base, calls } = await fixture(exact);
    expect((await post(base.replace(threadId, '00000000-0000-4000-8000-000000000002'),
      'objective', { expected, objective: 'assigned' })).status).toBe(403);
    expect((await post(base, 'objective', { expected, objective: '' })).status).toBe(400);
    expect((await post(base, 'objective', { expected, objective: 'assigned', tokenBudget: 1 })).status).toBe(400);
    const objective = await post(base, 'objective', { expected, objective: 'New bounded objective' });
    expect(objective.status).toBe(200);
    expect(await objective.json()).toEqual({ available: true, revision: {
      ...expected, missionRevision: 5, lifecycleRevision: 8 } });
    const document = 'Preserve the full mission.\n';
    expect((await post(base, 'document', { expected, document: ' ' })).status).toBe(400);
    const updated = await post(base, 'document', { expected, document });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toEqual({ available: true, revision: {
      ...expected, missionRevision: 5, lifecycleRevision: 8 }, document: {
      sha256: createHash('sha256').update(document).digest('hex'),
      byteLength: Buffer.byteLength(document), missionRevision: 5 } });
    expect(calls.objective).toBe(1);
    expect(calls.document).toBe(1);
    server?.close();
    const denied = await fixture({ ...grant, capabilities: ['goal:read'] });
    expect((await post(denied.base, 'objective', { expected, objective: 'no' })).status).toBe(403);
    expect((await post(denied.base, 'document', { expected, document })).status).toBe(403);
    expect(denied.calls.objective).toBe(0);
    expect(denied.calls.document).toBe(0);
  });
  it('does not misclassify an uncertain document write as stale, and only fixed native CAS conflict is stale', async () => {
    const exact = { ...grant, capabilities: ['goal:document-update' as const] };
    const expected = { goalId: '00000000-0000-4000-8000-000000000004',
      status: 'active', missionRevision: 4, lifecycleRevision: 7 };
    const post = (base: string) => fetch(`${base}/goal/document`, { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expected, document: '# bounded mission' }) });
    const conflict = await fixture(exact, false, new ManagedGoalDocumentError('stale_revision'));
    expect((await post(conflict.base)).status).toBe(409);
    expect(conflict.calls.document).toBe(1);
    server?.close();
    const unknown = await fixture(exact, false, Error('private native diagnostics'));
    const response = await post(unknown.base);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ available: false, category: 'mutation_unconfirmed' });
    expect(unknown.calls.document).toBe(1);
  });
  it('permits only exact verified scope and retains a full Goal plus revision', async () => {
    const { base, calls } = await fixture();
    const allowed = await fetch(`${base}/goal`);
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ available: true, goal: { threadId,
      status: 'blocked', objective: 'retained' }, revision: {
      goalId: '00000000-0000-4000-8000-000000000004', status: 'blocked',
      missionRevision: 4, lifecycleRevision: 7 }, document: {
      content: '# retained mission', byteLength: Buffer.byteLength('# retained mission'),
      sha256: createHash('sha256').update('# retained mission').digest('hex'),
      missionRevision: 4,
    } });
    const denied = await fetch(`${base.replace(threadId, '00000000-0000-4000-8000-000000000002')}/goal`);
    expect(denied.status).toBe(403);
    expect(calls.goal).toBe(1);
  });
  it('denies missing identity without invoking any dependency', async () => {
    const { base, calls } = await fixture(null);
    expect((await fetch(`${base}/goal`)).status).toBe(403);
    expect((await fetch(`${base}/artifacts/receipt-1?content=true`)).status).toBe(403);
    expect(calls).toEqual({ goal: 0, create: 0, resume: 0, update: 0, objective: 0, document: 0, terminal: 0,
      terminalList: 0, artifact: 0, journal: 0, submission: 0 });
  });
  it('denies cross-thread creation before a native call and keeps uncertain creation typed', async () => {
    const { base, calls } = await fixture();
    const create = (url: string) => fetch(`${url}/goal/create`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(createBody) });
    const denied = await create(base.replace(threadId, '00000000-0000-4000-8000-000000000002'));
    expect(denied.status).toBe(403);
    expect(calls.create).toBe(0);
    const uncertain = await create(base);
    expect(uncertain.status).toBe(503);
    expect(await uncertain.json()).toEqual({ available: false, category: 'mutation_unconfirmed' });
    expect(calls.create).toBe(1);
  });
  it('creates an initial native-managed Goal only for the exact enrolled thread', async () => {
    const full = '# First full mission\n' + 'Retain this task.\n'.repeat(300);
    const sha = createHash('sha256').update(full).digest('hex');
    const first = { creationId: 'peer-first-mission', objective: 'first mission pointer',
      document: full, precondition: { kind: 'absent' as const,
        admissionState: 'noGoal' as const } };
    const expectedGoal = { threadId, status: 'active', objective: first.objective,
      tokenBudget: 100, tokensUsed: 3, timeUsedSeconds: 1, createdAt: 10, updatedAt: 11 };
    let goal = { ...expectedGoal, nativeExtra: 'not in receipt' };
    const revision = { goalId: '00000000-0000-4000-8000-000000000005',
      status: 'active', missionRevision: 1, lifecycleRevision: 1 };
    const document = { path: `managed-goals/${threadId}/mission-1-${sha}.md`,
      sha256: sha, byteLength: Buffer.byteLength(full), missionRevision: 1 };
    let writes = 0;
    let effects = 0;
    const native = {
      createThreadGoalDocument: async () => { writes++;
        if (writes === 1) effects++;
        return { goal, revision, document, previousRevision: null,
          creationId: first.creationId, replayed: writes > 1 }; },
      getThreadGoalWithRevision: async () => ({ goal, revision }),
      getThreadGoalDocument: async () => ({ goal, document, content: full }),
    } as never;
    const app = express();
    app.use(express.json());
    app.use('/peer', createSupervisorPeerRouter({ targetComputer: 'target-1',
      verify: async () => grant,
      readGoal: id => readStableSupervisorGoal(native, id),
      createGoal: (id, input) => createSupervisorGoal(native, id, input),
      resumeGoal: async () => { throw Error('unused'); },
      readTerminal: async () => { throw Error('unused'); },
    }));
    server = createServer(app);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No listener');
    const base = `http://127.0.0.1:${address.port}/peer/threads/${threadId}/goal/create`;
    const post = (url: string, body: unknown) => fetch(url, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await post(base.replace(threadId, '00000000-0000-4000-8000-000000000002'),
      first)).status).toBe(403);
    expect(writes).toBe(0);
    const created = await post(base, first);
    expect(created.status).toBe(200);
    const receipt = await created.json();
    expect(receipt.goal).toEqual(expectedGoal);
    expect(receipt).toMatchObject({ available: true, creationId: first.creationId,
      previousRevision: null, replayed: false, document: { content: full } });
    const replay = await post(base, first);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ replayed: true, previousRevision: null });
    expect(writes).toBe(2); // Two explicit requests, one native effect under its creation ID.
    expect(effects).toBe(1);
    const readUrl = base.replace(/\/create$/, '');
    goal = { ...goal, tokensUsed: 4 };
    const read = await fetch(readUrl);
    expect(read.status).toBe(200);
    expect((await read.json()).goal).toEqual({ ...expectedGoal, tokensUsed: 4 });
    goal = { ...goal, timeUsedSeconds: -1 };
    const malformed = await fetch(readUrl);
    expect(malformed.status).toBe(503);
    expect(await malformed.json()).toEqual({ available: false, category: 'read_unavailable' });
    expect(writes).toBe(2);
  });
  it('accepts a large managed mission only on the scoped peer JSON transport', async () => {
    const app = express();
    app.use('/peer/threads/:threadId/goal/create', express.json({ limit: '6292000b' }));
    app.use(express.json());
    const mission = '# Mission\n' + 'A retained requirement.\n'.repeat(7_000) + '\n'.repeat(600_000);
    const digest = createHash('sha256').update(mission).digest('hex');
    let received = '';
    let receivedCreationId = '';
    app.use('/peer', createSupervisorPeerRouter({ targetComputer: 'target-1',
      verify: async () => grant,
      readGoal: async () => ({ goal: null, revision: null, document: null }),
      createGoal: async (_id, input) => { received = input.document;
        receivedCreationId = input.creationId;
        return {
        goal: { threadId, status: 'active', objective: 'managed' } as never,
        revision: { goalId: '00000000-0000-4000-8000-000000000004',
          status: 'active', missionRevision: 1, lifecycleRevision: 1 },
        document: { content: input.document, sha256: digest,
          byteLength: Buffer.byteLength(input.document),
          missionRevision: 1 },
        creationId: input.creationId, replayed: false,
        previousRevision: input.precondition.kind === 'completed' ? {
          goalId: input.precondition.expectedGoalId, status: 'complete',
          missionRevision: input.precondition.expectedMissionRevision,
          lifecycleRevision: input.precondition.expectedLifecycleRevision } : null,
      }; },
      resumeGoal: async () => { throw Error('unused'); },
      readTerminal: async () => { throw Error('unused'); },
    }));
    server = createServer(app);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No listener');
    const response = await fetch(`http://127.0.0.1:${address.port}/peer/threads/${threadId}/goal/create`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...createBody, document: mission }),
    });
    expect(mission.length).toBeGreaterThan(100_000);
    expect(Buffer.byteLength(mission)).toBeLessThan(1_048_576);
    expect(Buffer.byteLength(JSON.stringify({ document: mission }))).toBeGreaterThan(1_050_000);
    expect(response.status).toBe(200);
    expect(received).toBe(mission);
    expect(receivedCreationId).toBe(createBody.creationId);
    const oversized = await fetch(`http://127.0.0.1:${address.port}/peer/threads/${threadId}/goal/create`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ document: '\n'.repeat(3_200_000) }),
    });
    expect(oversized.status).toBe(413);
    expect(received).toBe(mission);
    const unrelated = await fetch(`http://127.0.0.1:${address.port}/peer/threads/${threadId}/goal/resume`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expected: '\n'.repeat(60_000) }),
    });
    expect(unrelated.status).toBe(413);
  });
  it('returns a typed predecessor conflict without leaking native text or changing source scope', async () => {
    const app = express();
    app.use(express.json());
    let calls = 0;
    app.use('/peer', createSupervisorPeerRouter({ targetComputer: 'target-1',
      verify: async () => grant,
      readGoal: async () => ({ goal: null, revision: null, document: null }),
      createGoal: async () => { calls++;
        throw new SupervisorGoalCreateError('stale_predecessor'); },
      resumeGoal: async () => { throw Error('unused'); },
      readTerminal: async () => { throw Error('unused'); },
    }));
    server = createServer(app);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No listener');
    const response = await fetch(`http://127.0.0.1:${address.port}/peer/threads/${threadId}/goal/create`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(createBody),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ available: false, category: 'stale_predecessor' });
    expect(calls).toBe(1);
  });
  it('requires exact task scope and a coherent bounded saved current turn', async () => {
    const app = express();
    let calls = 0;
    let shell: 'active' | 'idle' | 'notLoaded' = 'active';
    let latest: 'inProgress' | 'completed' = 'inProgress';
    app.use('/peer', createSupervisorPeerRouter({ targetComputer: 'target-1', verify: async () => grant,
      readGoal: async () => ({ goal: null, revision: null, document: null }),
      resumeGoal: async () => { throw Error('unused'); },
      readTerminal: async () => { throw Error('unused'); },
      readThread: async () => { calls++; return { id: threadId, preview: 'private obsolete wait',
        status: { type: shell },
        turns: [{ id: 'current', status: latest, itemsView: 'full', items: [],
          startedAt: 1, completedAt: latest === 'completed' ? 2 : null }] } as never; },
    }));
    server = createServer(app);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No listener');
    const base = `http://127.0.0.1:${address.port}/peer/threads/${threadId}/turns/current`;
    expect((await fetch(base.replace(threadId, '00000000-0000-4000-8000-000000000002'))).status).toBe(403);
    const response = await fetch(base);
    expect(response.status).toBe(200);
    const result = await response.json() as Record<string, unknown>;
    expect(result.preview).toEqual({ relation: 'initial-thread-historical-non-authoritative' });
    expect(result.turn).toEqual({ id: 'current', status: 'inProgress', startedAt: 1, completedAt: null });
    expect(JSON.stringify(result)).not.toContain('private obsolete wait');
    expect(calls).toBe(1);
    for (const [threadStatus, turnStatus, expected] of [
      ['active', 'completed', 503],
      ['idle', 'inProgress', 503],
      ['idle', 'completed', 200],
      ['notLoaded', 'inProgress', 200],
    ] as const) {
      shell = threadStatus;
      latest = turnStatus;
      const before = calls;
      const observed = await fetch(base);
      expect(observed.status).toBe(expected);
      const body = await observed.json();
      if (expected === 503) {
        expect(body).toEqual({ available: false, category: 'observation_unavailable' });
      } else {
        expect(body.turn?.status).toBe(turnStatus);
        expect(body.observation).toBe('saved-native-thread-only');
        expect(body.modelPhase).toEqual({ available: false, category: 'native_model_phase_unavailable' });
      }
      expect(calls).toBe(before + 1);
    }
  });
  it('rejects a mismatched managed mission rather than returning partial Goal custody', async () => {
    const { base } = await fixture(grant, true);
    const result = await fetch(`${base}/goal`);
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ available: false, category: 'read_unavailable' });
  });
  it('keeps uncertain native terminal failures content-free and artifact export scoped', async () => {
    const { base, calls } = await fixture();
    const terminal = await fetch(`${base}/terminals/status`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        turnId: '00000000-0000-4000-8000-000000000003',
        itemId: 'item-1', nativeProcessId: 'process-1', terminalGeneration: 1,
      }) });
    expect(terminal.status).toBe(503);
    expect(JSON.stringify(await terminal.json())).not.toContain('private command text');
    const metadata = await (await fetch(`${base}/artifacts/receipt-1`)).json() as Record<string, unknown>;
    expect(metadata).toEqual({ available: true, threadId, receiptId: 'receipt-1',
      sha256: createHash('sha256').update('owned').digest('hex'), size: 5 });
    const content = await (await fetch(`${base}/artifacts/receipt-1?content=true`)).json() as Record<string, unknown>;
    expect(content).toEqual({ ...metadata, encoding: 'base64', contentBase64: 'b3duZWQ=' });
    expect(calls.artifact).toBe(2);
  });
  it('preserves exact UTF-8 artifact bytes in a bounded peer response', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'peer-artifact-'));
    try {
      const store = new ThreadArtifactReceipts(path.join(root, 'receipts'));
      const { base, calls } = await fixture(grant, false, undefined, 'loaded', store.get.bind(store));
      for (const [receiptId, bytes] of [
        ['bom', Buffer.from([0xef, 0xbb, 0xbf, 0x41])],
        ['r'.repeat(128), Buffer.alloc(MAX_THREAD_ARTIFACT_BYTES)],
      ] as const) {
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        await store.create(threadId, receiptId, bytes, sha256);
        const response = await fetch(`${base}/artifacts/${receiptId}?content=true`);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        const raw = await response.text();
        const parsed = JSON.parse(raw);
        const contentBase64 = bytes.toString('base64');
        expect(parsed).toEqual({ available: true, threadId, receiptId, size: bytes.length,
          sha256, encoding: 'base64', contentBase64 });
        expect(parsed.contentBase64.length).toBeLessThanOrEqual(1_398_104);
        const decoded = Buffer.from(parsed.contentBase64, 'base64');
        expect(decoded.equals(bytes)).toBe(true);
        expect(createHash('sha256').update(decoded).digest('hex')).toBe(sha256);
        // Leave room for the full envelope of a forwarding client.
        expect(Buffer.byteLength(raw) + 1024).toBeLessThan(1_500_000);
      }
      const wrongThread = base.replace(threadId, '00000000-0000-4000-8000-000000000002');
      expect((await fetch(`${wrongThread}/artifacts/bom?content=true`)).status).toBe(403);
      expect(calls.artifact).toBe(2);
      const invalidUtf8 = Buffer.from([0xff]);
      await store.create(threadId, 'invalid-utf8', invalidUtf8,
        createHash('sha256').update(invalidUtf8).digest('hex'));
      expect((await fetch(`${base}/artifacts/invalid-utf8`)).status).toBe(200);
      const denied = await fetch(`${base}/artifacts/invalid-utf8?content=true`);
      expect(denied.status).toBe(503);
      expect(await denied.json()).toEqual({ available: false, category: 'artifact_unavailable' });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('does not expose a receipt returned for the wrong binding', async () => {
    const { base } = await fixture(grant, false, undefined, 'loaded', async () => ({
      threadId, receiptId: 'another-receipt', size: 1, sha256: 'a'.repeat(64),
      path: '/private', contentBase64: 'QQ==',
    }));
    const response = await fetch(`${base}/artifacts/receipt-1?content=true`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ available: false, category: 'artifact_unavailable' });
  });
  it('lists only scoped native terminal owner IDs, not process status or private output', async () => {
    const { base, calls } = await fixture();
    const denied = await fetch(`${base.replace(threadId,
      '00000000-0000-4000-8000-000000000002')}/terminals`);
    expect(denied.status).toBe(403);
    expect(calls.terminalList).toBe(0);
    const malformed = await fetch(`${base}/terminals?cursor=../other`);
    expect(malformed.status).toBe(400);
    expect(calls.terminalList).toBe(0);
    const response = await fetch(`${base}/terminals`);
    expect(response.status).toBe(200);
    const value = await response.json() as Record<string, unknown>;
    expect(value).toMatchObject({ available: true, threadId,
      observation: 'native-terminal-owners-only-not-process-status',
      data: [{ threadId, turnId: '00000000-0000-4000-8000-000000000003',
        itemId: 'item-1', nativeProcessId: 'process-1', terminalGeneration: 1 }] });
    expect(JSON.stringify(value)).not.toMatch(/private|output|running|exited/);
    expect(calls.terminalList).toBe(1);
  });
  it('uses the exact native Goal revision for a conditional resume, never a read-then-write', async () => {
    const { base, calls } = await fixture();
    const expected = { goalId: '00000000-0000-4000-8000-000000000004',
      status: 'blocked', missionRevision: 4, lifecycleRevision: 7 };
    const request = (value: unknown) => fetch(`${base}/goal/resume`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expected: value }) });
    expect((await request({ ...expected, lifecycleRevision: -1 })).status).toBe(503);
    expect(calls.resume).toBe(0);
    const accepted = await request(expected);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ available: true,
      revision: { ...expected, status: 'active' }, continuation: 'loaded' });
    expect(calls.resume).toBe(1);
    // A usage-limited Goal resumes the same way; active and complete do not.
    const limited = await request({ ...expected, status: 'usageLimited' });
    expect(limited.status).toBe(200);
    expect(calls.resume).toBe(2);
    for (const status of ['active', 'complete', 'budgetLimited']) {
      expect((await request({ ...expected, status })).status).toBe(400);
    }
    expect(calls.resume).toBe(2);
  });
  it('reports a Goal that no live thread owns as resumed, with its continuation not started', async () => {
    const { base, calls } = await fixture(grant, false, undefined, 'not_started');
    const expected = { goalId: '00000000-0000-4000-8000-000000000004',
      status: 'blocked', missionRevision: 4, lifecycleRevision: 7 };
    const response = await fetch(`${base}/goal/resume`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expected }) });
    // The native Goal did change; a failed thread load is not a failed resume.
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ available: true,
      revision: { ...expected, status: 'active' }, continuation: 'not_started' });
    expect(calls.resume).toBe(1);
  });
  it('reports only an authoritative native CAS conflict as stale, never private text or a successful resume', async () => {
    const expected = { goalId: '00000000-0000-4000-8000-000000000004',
      status: 'blocked', missionRevision: 4, lifecycleRevision: 7 };
    const send = async (error: Error) => {
      const { base, calls } = await fixture(grant, false, error);
      const result = await fetch(`${base}/goal/resume`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expected }) });
      expect(calls.resume).toBe(1);
      return result;
    };
    const conflict = await send(new GoalRevisionConflictError());
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ available: false, category: 'stale_revision' });
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
    const unknown = await send(Error('PRIVATE transport outcome'));
    expect(unknown.status).toBe(503);
    expect(await unknown.json()).toEqual({ available: false, category: 'mutation_unconfirmed' });
  });
  it('bounds complete saved submission sessions and denies before looking up custody', async () => {
    let count = 32;
    const { base, calls } = await fixture(grant, false, undefined, 'loaded', undefined, undefined,
      async (requestedThread, clientUserMessageId) => ({
        threadId: requestedThread, clientUserMessageId, linkage: 'native_user_item',
        nativeMatch: { turnId: 'turn-1', userItemId: 'item-1', status: 'completed',
          commandSessions: nativeTurnReceipt({ id: 'turn-1', status: 'completed',
            items: Array.from({ length: count }, (_, index) => ({
              id: `command-${index}`, type: 'commandExecution', status: 'completed',
              processId: `process-${index}`, exitCode: 0, aggregatedOutput: 'private fixture output',
            })) }).commandSessions },
        queuedSubmissionIds: [], custodyVerified: true,
        commandSessionScope: 'saved-native-turn-only-not-live-process-custody',
      }));
    const otherThread = base.replace(threadId, '00000000-0000-4000-8000-000000000002');
    expect((await fetch(`${otherThread}/submissions/client-1`)).status).toBe(403);
    expect((await fetch(`${base}/submissions/bad.id`)).status).toBe(400);
    expect([calls.journal, calls.submission]).toEqual([0, 0]);
    const complete = await fetch(`${base}/submissions/client-1`);
    expect(complete.status).toBe(200);
    expect(complete.headers.get('cache-control')).toBe('no-store');
    const wire = await complete.text();
    const body = JSON.parse(wire);
    expect(body.native.clientUserMessageId).toBe('client-1');
    expect(body.native.nativeMatch.commandSessions.map((session: { itemId: string }) => session.itemId))
      .toEqual(Array.from({ length: count }, (_, index) => `command-${index}`));
    expect(wire).not.toContain('private fixture output');
    count++;
    const overflow = await fetch(`${base}/submissions/client-1`);
    expect(overflow.status).toBe(503);
    expect(overflow.headers.get('cache-control')).toBe('no-store');
    expect(await overflow.json()).toEqual({ available: false, category: 'observation_unavailable' });
    expect([calls.journal, calls.submission]).toEqual([2, 2]);
  });
  it('refuses an oversized queued ID list without truncating saved submission custody', async () => {
    const ids = Array.from({ length: 33 }, (_, index) => `queued-${index}`);
    let count = 32;
    const { base, calls } = await fixture(grant, false, undefined, 'loaded', undefined, undefined,
      async (requestedThread, clientUserMessageId) => ({
        threadId: requestedThread, clientUserMessageId, linkage: 'native_user_item',
        nativeMatch: { turnId: 'turn-1', userItemId: 'item-1', status: 'completed', commandSessions: [] },
        queuedSubmissionIds: ids.slice(0, count), custodyVerified: true,
        commandSessionScope: 'saved-native-turn-only-not-live-process-custody',
      }));
    const complete = await fetch(`${base}/submissions/client-1`);
    expect(complete.status).toBe(200);
    expect(complete.headers.get('cache-control')).toBe('no-store');
    expect((await complete.json()).native).toMatchObject({
      threadId, clientUserMessageId: 'client-1', queuedSubmissionIds: ids.slice(0, 32),
    });
    count = 33;
    const overflow = await fetch(`${base}/submissions/client-1`);
    expect(overflow.status).toBe(503);
    expect(overflow.headers.get('cache-control')).toBe('no-store');
    expect(await overflow.json()).toEqual({ available: false, category: 'observation_unavailable' });
    expect([calls.journal, calls.submission]).toEqual([2, 2]);
  });
  it('measures and sends the same UTF-8 bytes for the entire saved submission receipt', async () => {
    // Inject padding at the wire seam to isolate the byte cap from native identifier limits.
    const native = { threadId, clientUserMessageId: 'client-1', linkage: 'native_user_item' as const,
      nativeMatch: { turnId: 'turn-1', userItemId: 'é', status: 'completed', commandSessions: [] },
      queuedSubmissionIds: [], custodyVerified: true,
      commandSessionScope: 'saved-native-turn-only-not-live-process-custody' as const };
    const encoded = () => JSON.stringify({ available: true,
      journal: { requestId: 'request-1', phase: 'turn_started', turnId: 'turn-1' },
      native, observation: 'native-thread-read-not-live-process-custody' });
    native.nativeMatch.userItemId += 'x'.repeat(24_576 - Buffer.byteLength(encoded(), 'utf8'));
    const { base } = await fixture(grant, false, undefined, 'loaded', undefined, undefined, async () => native);
    const exact = await fetch(`${base}/submissions/client-1`);
    expect(exact.status).toBe(200);
    expect(exact.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(exact.headers.get('cache-control')).toBe('no-store');
    const exactBytes = Buffer.from(await exact.arrayBuffer());
    expect(exactBytes.byteLength).toBe(24_576);
    expect(exactBytes.equals(Buffer.from(encoded(), 'utf8'))).toBe(true);
    native.nativeMatch.userItemId += 'x';
    expect(Buffer.byteLength(encoded(), 'utf8')).toBe(24_577);
    const overflow = await fetch(`${base}/submissions/client-1`);
    expect(overflow.status).toBe(503);
    expect(overflow.headers.get('cache-control')).toBe('no-store');
    expect(await overflow.json()).toEqual({ available: false, category: 'observation_unavailable' });
  });
  it('joins an exact client ID to content-free saved native custody, not live OS status', async () => {
    const { base, calls } = await fixture();
    const response = await fetch(`${base}/submissions/client-1`);
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body.observation).toBe('native-thread-read-not-live-process-custody');
    expect((body.journal as Record<string, unknown>).phase).toBe('turn_started');
    expect(JSON.stringify(body)).not.toContain('private command text');
    expect(calls.submission).toBe(1);
  });
  it('reconciles a reopened uncertain claim with only connected exact saved evidence and no replay', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'supervisor-submission-reopen-'));
    try {
      const clientId = 'uncertain_steer_1';
      const initial = await new NativeSubmissionJournal(root).begin(threadId, clientId);
      expect(initial).not.toBeNull();
      const journal = new NativeSubmissionJournal(root);
      let generation: number | undefined;
      let driftOnQueue = false;
      let savedTurnId = 'saved-turn';
      const reads: Array<[string, number | undefined]> = [];
      // This stand-in exposes only the native reads. No start, steer or reconnect
      // implementation is available to make an observation succeed.
      const client = {
        subscribe: () => () => {},
        connectedRuntimeGeneration: () => generation,
        threadRead: async (params: { threadId: string; includeTurns: boolean }, expected?: number) => {
          expect(params).toEqual({ threadId, includeTurns: false });
          reads.push(['shell', expected]);
          return { thread: { id: threadId, turns: [], status: { type: 'idle' } } };
        },
        threadTurnsList: async (_params: unknown, expected?: number) => {
          reads.push(['turns', expected]);
          return { data: [{ id: savedTurnId, status: 'completed', itemsView: 'full', items: [
            { type: 'userMessage', id: 'saved-user', clientId, content: [{ type: 'text', text: 'private input' }] },
            { type: 'commandExecution', id: 'saved-exec', processId: 'saved-process',
              status: 'failed', aggregatedOutput: 'private output', exitCode: 7 },
          ] }], nextCursor: null, backwardsCursor: null };
        },
        threadQueueList: async (_params: unknown, expected?: number) => {
          reads.push(['queue', expected]);
          if (driftOnQueue) generation = 5;
          return { data: [], nextCursor: null };
        },
      } as unknown as ConstructorParameters<typeof CodexService>[0];
      const runtime = new CodexService(client);
      const { base, calls } = await fixture(grant, false, undefined, 'loaded', undefined, undefined,
        runtime.readNativeSubmissionCustody.bind(runtime), journal.lookup.bind(journal));
      const read = () => fetch(`${base}/submissions/${clientId}`);
      const denied = await fetch(`${base.replace(threadId, '00000000-0000-4000-8000-000000000002')}/submissions/${clientId}`);
      expect(denied.status).toBe(403);
      expect([calls.journal, calls.submission]).toEqual([0, 0]);
      const unavailable = await read();
      expect(unavailable.status).toBe(503);
      expect(unavailable.headers.get('cache-control')).toBe('no-store');
      expect(await unavailable.json()).toEqual({ available: false, category: 'observation_unavailable' });
      expect(reads).toEqual([]);
      generation = 4;
      const saved = await read();
      expect(saved.status).toBe(200);
      expect(saved.headers.get('cache-control')).toBe('no-store');
      const body = await saved.json();
      expect(body).toMatchObject({ available: true,
        journal: { requestId: initial!.requestId, phase: 'received', turnId: null },
        native: { threadId, clientUserMessageId: clientId, linkage: 'native_user_item',
          nativeMatch: { turnId: 'saved-turn', userItemId: 'saved-user', status: 'completed',
            commandSessions: [{ itemId: 'saved-exec', processId: 'saved-process', exitCode: 7 }] } } });
      expect(JSON.stringify(body)).not.toMatch(/private (input|output)/);
      expect(reads.splice(0)).toEqual([['shell', 4], ['turns', 4], ['queue', 4]]);
      driftOnQueue = true;
      expect((await read()).status).toBe(503);
      expect(reads).toEqual([['shell', 4], ['turns', 4], ['queue', 4]]);
      expect(await journal.lookup(threadId, clientId)).toMatchObject({ phase: 'received', turnId: null });
      expect(await journal.begin(threadId, clientId)).toBeNull();
      driftOnQueue = false;
      await journal.advance(initial!, 'turn_started', 'different-turn');
      const fence = (runtime as unknown as { threadAdmissions:
        import('../../src/lib/codex/thread-admission-fence').ThreadAdmissionFence }).threadAdmissions;
      await fence.transition(threadId, async lease => lease.requireReconciliation(clientId));
      const admit = () => fence.admit(threadId, async () => 'admitted');
      expect((await read()).status).toBe(503);
      await expect(admit()).rejects.toThrow('transition_in_progress');
      savedTurnId = 'different-turn';
      const matched = await read();
      expect(matched.status).toBe(200);
      expect(await matched.json()).toMatchObject({ native: { nativeMatch: { turnId: savedTurnId } } });
      expect(await admit()).toBe('admitted');
      expect([calls.create, calls.resume, calls.update, calls.document]).toEqual([0, 0, 0, 0]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('answers a queued thread input from its own record by the caller ID, and falls back for other IDs', async () => {
    const reads: string[] = [];
    let nativeReads = 0;
    const app = express();
    app.use('/peer', createSupervisorPeerRouter({
      targetComputer: 'target-1', verify: async () => grant,
      readGoal: async () => { throw new Error('unused'); },
      resumeGoal: async () => { throw new Error('unused'); },
      readTerminal: async () => { throw new Error('unused'); },
      readThreadInput: async (_thread, clientId) => {
        reads.push(clientId);
        return clientId === 'queued-1' ? { status: 'admitted', turnId: 'turn-7' }
          : clientId === 'unknown-1' ? { status: 'admitted', outcomeReturn: 'turn_unknown' }
          : clientId === 'offered-1' ? { status: 'offered', outcomeReturn: 'turn_unknown' }
          : clientId === 'contradictory-1' ? { status: 'admitted', turnId: 'turn-7', outcomeReturn: 'turn_unknown' }
          : clientId === 'refused-1' ? { status: 'refused', code: 'subagent_direct_input_unsupported',
            parentThreadId: '00000000-0000-4000-8000-000000000009' } : null;
      },
      readJournal: async () => null,
      readSubmission: async (_thread, clientUserMessageId) => { nativeReads++;
        return { threadId, clientUserMessageId, linkage: 'not_observed', nativeMatch: null,
          queuedSubmissionIds: [], custodyVerified: true,
          commandSessionScope: 'saved-native-turn-only-not-live-process-custody' as const };
      },
    }));
    server = createServer(app);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/peer/threads/${threadId}`;
    const queued = await fetch(`${base}/submissions/queued-1`);
    expect(queued.status).toBe(200);
    expect(await queued.json()).toEqual({ available: true, threadId, clientUserMessageId: 'queued-1',
      input: { status: 'admitted', turnId: 'turn-7' }, observation: 'thread-input-queue-record' });
    const unknown = await fetch(`${base}/submissions/unknown-1`);
    expect(unknown.status).toBe(200);
    expect(unknown.headers.get('cache-control')).toBe('no-store');
    expect(await unknown.json()).toEqual({ available: true, threadId, clientUserMessageId: 'unknown-1',
      input: { status: 'admitted', outcomeReturn: 'turn_unknown' }, observation: 'thread-input-queue-record' });
    for (const [id, input] of [
      ['offered-1', { status: 'offered' }],
      ['contradictory-1', { status: 'admitted', turnId: 'turn-7' }],
    ] as const) {
      expect(await (await fetch(`${base}/submissions/${id}`)).json()).toEqual({
        available: true, threadId, clientUserMessageId: id, input, observation: 'thread-input-queue-record',
      });
    }
    expect(await (await fetch(`${base}/submissions/refused-1`)).json()).toMatchObject({ input: {
      status: 'refused', code: 'subagent_direct_input_unsupported',
      parentThreadId: '00000000-0000-4000-8000-000000000009' } });
    expect(nativeReads).toBe(0);
    const other = await fetch(`${base}/submissions/steer-1`);
    expect(other.status).toBe(200);
    expect(await other.json()).toMatchObject({ available: true, journal: null,
      native: { linkage: 'not_observed' } });
    expect(nativeReads).toBe(1);
    expect(reads).toEqual(['queued-1', 'unknown-1', 'offered-1', 'contradictory-1', 'refused-1', 'steer-1']);
    // Authorization is unchanged: without the task:read grant nothing is read.
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
    const denied = express();
    denied.use('/peer', createSupervisorPeerRouter({ targetComputer: 'target-1',
      verify: async () => ({ ...grant, capabilities: ['goal:read'] }),
      readGoal: async () => { throw new Error('unused'); }, resumeGoal: async () => { throw new Error('unused'); },
      readTerminal: async () => { throw new Error('unused'); },
      readThreadInput: async (_thread, clientId) => { reads.push(clientId); return { status: 'admitted' }; } }));
    server = createServer(denied);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const deniedBase = `http://127.0.0.1:${(server.address() as { port: number }).port}/peer/threads/${threadId}`;
    expect((await fetch(`${deniedBase}/submissions/unknown-1`)).status).toBe(403);
    expect(reads).toHaveLength(6);
  });

  it('reads and updates thread models only with exact thread-model capabilities', async () => {
    const readCalls: string[] = [];
    const updateCalls: Array<{ threadId: string; body: unknown }> = [];
    let currentCapabilities: VerifiedSupervisorGrant['capabilities'] = ['thread-model:read'];
    const app = express();
    app.use(express.json({ limit: '2kb' }));
    app.use('/peer', createSupervisorPeerRouter({
      targetComputer: 'target-1',
      verify: async () => ({ ...grant, capabilities: currentCapabilities }),
      readGoal: async () => { throw new Error('unused'); },
      resumeGoal: async () => { throw new Error('unused'); },
      readTerminal: async () => { throw new Error('unused'); },
      readThreadModel: async id => {
        readCalls.push(id);
        return { ok: true, changed: false, body: {
          threadId: id, model: 'gpt-6.2-sol', reasoningEffort: 'high',
          modelProvider: 'openai', status: 'idle', target: 'gpt-6.3-astra', offered: ['gpt-6.3-astra'],
        } };
      },
      setThreadModel: async (id, body) => {
        updateCalls.push({ threadId: id, body });
        return { ok: true, changed: true, body: {
          threadId: id,
          previous: { model: 'gpt-6.2-sol', reasoningEffort: 'high' },
          current: { model: 'gpt-6.3-astra', reasoningEffort: 'max' },
          appliesFrom: 'next_turn',
        } };
      },
    }));
    server = createServer(app);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/peer/threads/${threadId}`;

    const readRes = await fetch(`${base}/model`);
    expect(readRes.status).toBe(200);
    expect(readRes.headers.get('cache-control')).toBe('no-store');
    expect(await readRes.json()).toMatchObject({ available: true, threadId, model: 'gpt-6.2-sol', target: 'gpt-6.3-astra' });
    expect(readCalls).toEqual([threadId]);

    const deniedUpdate = await fetch(`${base}/model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.3-astra', reasoningEffort: 'max',
        expected: { model: 'gpt-6.2-sol', reasoningEffort: 'high' } }),
    });
    expect(deniedUpdate.status).toBe(403);
    expect(updateCalls).toHaveLength(0);

    currentCapabilities = ['thread-model:update'];
    const deniedRead = await fetch(`${base}/model`);
    expect(deniedRead.status).toBe(403);
    expect(readCalls).toHaveLength(1);

    const payload = { model: 'gpt-6.3-astra', reasoningEffort: 'max',
      expected: { model: 'gpt-6.2-sol', reasoningEffort: 'high' } };
    const okUpdate = await fetch(`${base}/model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(okUpdate.status).toBe(200);
    expect(await okUpdate.json()).toMatchObject({
      available: true,
      threadId,
      previous: { model: 'gpt-6.2-sol', reasoningEffort: 'high' },
      current: { model: 'gpt-6.3-astra', reasoningEffort: 'max' },
      appliesFrom: 'next_turn',
    });
    expect(updateCalls).toEqual([{ threadId, body: payload }]);
  });
});
