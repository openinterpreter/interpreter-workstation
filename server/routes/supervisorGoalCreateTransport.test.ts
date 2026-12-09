import { expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import express, { type ErrorRequestHandler } from 'express';
import { createSupervisorPeerRouter } from './supervisorPeer';
import { createSupervisorGoal } from '../utils/supervisorGoalCreate';
import { mountSupervisorGoalCreateParser } from '../utils/supervisorGoalCreateTransport';
import type { ThreadGoalDocumentCreateParams } from '../../src/lib/codex/goal-document';

it.each(['headless', 'desktop'] as const)(
  'enforces the scoped create boundary ahead of the %s default parser', async entrypoint => {
  const threadId = '00000000-0000-4000-8000-000000000001';
  const predecessor = {
    goalId: '00000000-0000-4000-8000-000000000002', status: 'complete' as const,
    missionRevision: Number.MAX_SAFE_INTEGER, lifecycleRevision: Number.MAX_SAFE_INTEGER,
  };
  const input = {
    creationId: 'c'.repeat(160), document: '\0'.repeat(1_048_575) + 'x',
    objective: '\0'.repeat(3_999) + 'x',
    precondition: { kind: 'completed' as const, expectedGoalId: predecessor.goalId,
      expectedStatus: predecessor.status, expectedMissionRevision: predecessor.missionRevision,
      expectedLifecycleRevision: predecessor.lifecycleRevision },
  };
  const goal = { threadId, status: 'active' as const, objective: input.objective,
    tokenBudget: null, tokensUsed: 3, timeUsedSeconds: 1, createdAt: 10, updatedAt: 11 };
  const revision = { goalId: '00000000-0000-4000-8000-000000000003',
    status: goal.status, missionRevision: 1, lifecycleRevision: 1 };
  const sha256 = createHash('sha256').update(input.document).digest('hex');
  const document = { path: `managed-goals/${threadId}/mission-1-${sha256}.md`,
    sha256, byteLength: 1_048_576, missionRevision: 1 };
  const writes: ThreadGoalDocumentCreateParams[] = [];
  const native = {
    createThreadGoalDocument: async (params: ThreadGoalDocumentCreateParams) => {
      writes.push(params);
      return { goal, revision, document, previousRevision: predecessor,
        creationId: input.creationId, replayed: false };
    },
    getThreadGoalWithRevision: async () => ({ goal, revision }),
    getThreadGoalDocument: async () => ({ goal, document, content: input.document }),
  } as Parameters<typeof createSupervisorGoal>[0];
  const app = express();
  mountSupervisorGoalCreateParser(app);
  app.use('/api/interpreter-peer/threads/:threadId/goal/document',
    express.json({ limit: '6292000b' }));
  app.use(express.json(entrypoint === 'headless' ? undefined : { limit: '50mb' }));
  app.all('/api/interpreter-peer/threads/:threadId/goal/parser-control',
    (_req, res) => { res.sendStatus(204); });
  app.use('/api/interpreter-peer', createSupervisorPeerRouter({ targetComputer: 'target-1',
    verify: async () => ({ issuer: 'enrolled-issuer', subject: 'supervisor-1',
      sourceComputer: 'source-1', targetComputer: 'target-1', threadId,
      capabilities: ['goal:create'], expiresAt: Date.now() + 60_000 }),
    readGoal: async () => ({ goal: null, revision: null, document: null }),
    createGoal: (id, request) => createSupervisorGoal(native, id, request),
    resumeGoal: async () => { throw Error('unused'); },
    readTerminal: async () => { throw Error('unused'); },
  }));
  const handleTooLarge: ErrorRequestHandler = (err, _req, res, next) => {
    if (err.status === 413) res.sendStatus(413);
    else next(err);
  };
  app.use(handleTooLarge);
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No listener');
    const prefix = `http://127.0.0.1:${address.port}/api/interpreter-peer/threads/${threadId}/goal/`;
    const post = (action: string, body: string, method = 'POST') => fetch(prefix + action,
      { method, headers: { 'content-type': 'application/json' }, body });
    const body = JSON.stringify(input);
    expect(Buffer.byteLength(body)).toBe(6_315_860);
    const exactCap = body.padEnd(6_320_000, ' ');
    const created = await post('create', exactCap);
    expect(created.status).toBe(200);
    const receipt = await created.json();
    expect(receipt).toMatchObject({ available: true, creationId: input.creationId,
      replayed: false, previousRevision: predecessor, revision,
      document: { byteLength: 1_048_576, sha256, missionRevision: 1 } });
    expect(receipt.document.content === input.document).toBe(true);
    expect(writes[0]?.document === input.document).toBe(true);
    expect(writes[0]?.objective === input.objective).toBe(true);
    expect(writes[0]).toMatchObject({ precondition: input.precondition,
      creationId: input.creationId, status: 'active', threadId });
    const overflow = await post('create', exactCap + ' ');
    const update = await post('document', body, 'PATCH');
    const wrongMethod = await post('create', body, 'PATCH');
    const unrelated = await post('parser-control', body);
    expect([overflow.status, update.status, wrongMethod.status, unrelated.status])
      .toEqual(entrypoint === 'headless' ? [413, 413, 413, 413] : [413, 413, 404, 204]);
    await Promise.all([overflow, update, wrongMethod, unrelated].map(response => response.text()));
    expect(writes).toHaveLength(1);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close(err => err ? reject(err) : resolve());
      server.closeAllConnections();
    });
  }
});
