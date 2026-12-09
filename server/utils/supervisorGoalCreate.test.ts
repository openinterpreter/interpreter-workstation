import { createHash } from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import { ManagedGoalDocumentError } from '../../src/lib/codex/goal-document';
import { createSupervisorGoal, type SupervisorGoalCreateInput } from './supervisorGoalCreate';

const threadId = '00000000-0000-4000-8000-000000000001';
const oldId = '00000000-0000-4000-8000-000000000002';
const newId = '00000000-0000-4000-8000-000000000003';
const old = { threadId, objective: 'completed unrelated mission', status: 'complete' };
const previousRevision = { goalId: oldId, status: 'complete', missionRevision: 6, lifecycleRevision: 9 };
const mission = '# New complete mission\n' + 'A retained requirement.\n'.repeat(300);
const sha256 = createHash('sha256').update(mission).digest('hex');
const goal = { threadId, objective: 'new mission pointer', status: 'active',
  tokenBudget: null, tokensUsed: 3, timeUsedSeconds: 1, createdAt: 10, updatedAt: 11 };
const revision = { goalId: newId, status: 'active', missionRevision: 1, lifecycleRevision: 1 };
const document = { path: `managed-goals/${threadId}/mission-1-${sha256}.md`,
  sha256, byteLength: Buffer.byteLength(mission), missionRevision: 1 };
const request: SupervisorGoalCreateInput = {
  creationId: 'new-job-20261108-unique', objective: goal.objective,
  document: mission, precondition: { kind: 'completed', expectedGoalId: oldId,
    expectedStatus: 'complete', expectedMissionRevision: 6, expectedLifecycleRevision: 9 },
};
const initialRequest: SupervisorGoalCreateInput = {
  creationId: 'first-job-20261108-unique', objective: goal.objective,
  document: mission, precondition: { kind: 'absent', admissionState: 'noGoal' },
};

describe('native completed-predecessor managed Goal creation', () => {
  it('submits exactly one CAS, verifies the full >4000-character persisted mission and distinct new Goal', async () => {
    const readbackGoal = { ...goal, tokensUsed: 4, updatedAt: 12, privateExtra: 'not exposed' };
    let state = { goal: { ...readbackGoal, ...old }, revision: previousRevision,
      document: null as null | typeof document };
    const requests: unknown[] = [];
    const service = {
      createThreadGoalDocument: async (params: unknown) => {
        requests.push(params);
        state = { goal: readbackGoal, revision, document };
        return { goal, document, previousRevision, revision, creationId: request.creationId,
          replayed: false };
      },
      getThreadGoalWithRevision: async () => ({ goal: state.goal, revision: state.revision }),
      getThreadGoalDocument: async () => ({ goal: state.goal, document: state.document,
        content: state.document ? mission : null }),
    } as never;
    expect(mission.length).toBeGreaterThan(4_000);
    const created = await createSupervisorGoal(service, threadId, request);
    expect(requests).toEqual([{ threadId, ...request, status: 'active' }]);
    expect(created.document?.content).toBe(mission);
    expect(created.revision).toEqual(revision);
    expect(created.previousRevision).toEqual(previousRevision);
    expect(created.creationId).toBe(request.creationId);
    expect(created.replayed).toBe(false);
    expect(created.goal).toEqual({ ...goal, tokensUsed: 4, updatedAt: 12 });
  });

  it('refuses a malformed or unbound readback after one create without retrying', async () => {
    let writes = 0;
    for (const readback of [{ ...goal, timeUsedSeconds: -1 },
      { ...goal, objective: 'another objective' }]) {
      const service = {
        createThreadGoalDocument: async () => {
          writes++;
          return { goal, document, previousRevision, revision, creationId: request.creationId,
            replayed: false };
        },
        getThreadGoalWithRevision: async () => ({ goal: readback, revision }),
        getThreadGoalDocument: async () => ({ goal: readback, document, content: mission }),
      } as never;
      await expect(createSupervisorGoal(service, threadId, request))
        .rejects.toMatchObject({ category: 'mutation_unconfirmed' });
    }
    expect(writes).toBe(2);
  });

  it('does not acknowledge creation from an older same-byte mission document', async () => {
    const createdRevision = { ...revision, missionRevision: 2 };
    const createdDocument = { ...document, missionRevision: 2,
      path: document.path.replace('/mission-1-', '/mission-2-') };
    let writes = 0;
    const service = {
      createThreadGoalDocument: async () => {
        writes++;
        return { goal, document: createdDocument, previousRevision, revision: createdRevision,
          creationId: request.creationId, replayed: false };
      },
      getThreadGoalWithRevision: async () => ({ goal, revision: createdRevision }),
      getThreadGoalDocument: async () => ({ goal, document, content: mission }),
    } as never;
    await expect(createSupervisorGoal(service, threadId, request))
      .rejects.toMatchObject({ category: 'mutation_unconfirmed' });
    expect(writes).toBe(1);
  });

  it('creates an explicit initial noGoal mission with null predecessor and durable replay', async () => {
    let effects = 0;
    let calls = 0;
    const service = {
      createThreadGoalDocument: async (params: unknown) => {
        calls++;
        expect(params).toEqual({ threadId, ...initialRequest, status: 'active' });
        if (calls === 1) effects++;
        return { goal, document, previousRevision: null, revision,
          creationId: initialRequest.creationId, replayed: calls > 1 };
      },
      getThreadGoalWithRevision: async () => ({ goal, revision }),
      getThreadGoalDocument: async () => ({ goal, document, content: mission }),
    } as never;
    const first = await createSupervisorGoal(service, threadId, initialRequest);
    expect(first.previousRevision).toBeNull();
    expect(first.document?.content).toBe(mission);
    // A separately constructed consumer after restart must use the SAME
    // creation ID. Native owns the replay; no read-then-write Goal fallback.
    const again = await createSupervisorGoal(service, threadId, { ...initialRequest });
    expect(again.replayed).toBe(true);
    expect(effects).toBe(1);
  });

  it('matches the native 4000 Unicode-scalar objective bound after trimming', async () => {
    const objective = '😀'.repeat(4_000);
    const trimmed = ` ${objective} `;
    let calls = 0;
    const newGoal = { ...goal, objective };
    const service = {
      createThreadGoalDocument: async (params: { objective: string }) => {
        calls++;
        expect(params.objective).toBe(objective);
        return { goal: newGoal, document, previousRevision, revision,
          creationId: request.creationId, replayed: false };
      },
      getThreadGoalWithRevision: async () => ({ goal: newGoal, revision }),
      getThreadGoalDocument: async () => ({ goal: newGoal, document, content: mission }),
    } as never;
    expect((await createSupervisorGoal(service, threadId,
      { ...request, objective: trimmed })).goal?.objective).toBe(objective);
    await expect(createSupervisorGoal(service, threadId,
      { ...request, objective: `${objective}😀` }))
      .rejects.toMatchObject({ category: 'invalid_request' });
    expect(calls).toBe(1);
  });

  it('allows an explicit identical creation-ID reconciliation without a second native effect', async () => {
    let effects = 0;
    let calls = 0;
    const native = async (params: { document: string }) => {
        calls++;
        if (params.document !== mission) throw new ManagedGoalDocumentError('stale_predecessor');
        if (calls === 1) effects++;
        return { goal, document, previousRevision, revision, creationId: request.creationId,
          replayed: calls !== 1 };
      };
    const openConsumer = () => ({
      createThreadGoalDocument: native,
      getThreadGoalWithRevision: async () => ({ goal, revision }),
      getThreadGoalDocument: async () => ({ goal, document, content: mission }),
    } as never);
    expect((await createSupervisorGoal(openConsumer(), threadId, request)).replayed).toBe(false);
    // A new consumer instance after restart uses the same durable native receipt.
    expect((await createSupervisorGoal(openConsumer(), threadId, request)).replayed).toBe(true);
    await expect(createSupervisorGoal(openConsumer(), threadId,
      { ...request, document: `${mission}\nChanged bytes` }))
      .rejects.toMatchObject({ category: 'stale_predecessor' });
    expect(effects).toBe(1);
  });

  it('refuses incomplete predecessor, malformed creation ID and empty or oversized mission before native call', async () => {
    let calls = 0;
    const service = { createThreadGoalDocument: async () => { calls++; throw Error('unexpected'); } } as never;
    for (const invalid of [
      { ...request, precondition: { ...request.precondition, expectedStatus: 'active' } },
      { ...request, creationId: '../other' },
      { ...request, document: '' }, { ...request, document: 'x'.repeat(1_048_577) },
      { ...request, precondition: { ...request.precondition, expectedGoalId: 'wrong' } },
      { ...initialRequest, precondition: { kind: 'absent', admissionState: 'noGoal',
        expectedGoalId: oldId } },
      { ...initialRequest, precondition: { kind: 'absent', admissionState: 'unknown' } },
    ]) {
      await expect(createSupervisorGoal(service, threadId, invalid as SupervisorGoalCreateInput))
        .rejects.toMatchObject({ category: 'invalid_request' });
    }
    expect(calls).toBe(0);
  });

  it('keeps native conflict distinct from unavailable and unknown transport without exposing private prose', async () => {
    for (const [error, category] of [
      [new ManagedGoalDocumentError('stale_predecessor'), 'stale_predecessor'],
      [new ManagedGoalDocumentError('create_unavailable'), 'create_unavailable'],
      [Error('private native body'), 'mutation_unconfirmed'],
    ] as const) {
      const service = { createThreadGoalDocument: async () => { throw error; } } as never;
      await expect(createSupervisorGoal(service, threadId, request))
        .rejects.toMatchObject({ category });
    }
  });

  it('does not reissue a timed-out creation when the native response arrives late', async () => {
    let resolve!: (value: unknown) => void;
    let calls = 0;
    const service = { createThreadGoalDocument: () => {
      calls++;
      return new Promise(done => { resolve = done; });
    } } as never;
    await expect(createSupervisorGoal(service, threadId, request, 10))
      .rejects.toMatchObject({ category: 'mutation_unconfirmed' });
    resolve({ goal, document, previousRevision, revision, creationId: request.creationId,
      replayed: false });
    await Promise.resolve();
    expect(calls).toBe(1);
  });

  it('reconciles an uncertain initial creation only by an explicit same-ID replay after restart', async () => {
    let finish!: (value: unknown) => void;
    let effects = 0;
    let calls = 0;
    const native = (params: { creationId: string; precondition: unknown; document: string }) => {
      calls++;
      expect(params.creationId).toBe(initialRequest.creationId);
      expect(params.precondition).toEqual(initialRequest.precondition);
      if (params.document !== mission) {
        throw new ManagedGoalDocumentError('stale_predecessor');
      }
      if (calls === 1) {
        effects++;
        return new Promise(resolve => { finish = resolve; });
      }
      return Promise.resolve({ goal, document, previousRevision: null, revision,
        creationId: initialRequest.creationId, replayed: true });
    };
    const service = () => ({
      createThreadGoalDocument: native,
      getThreadGoalWithRevision: async () => ({ goal, revision }),
      getThreadGoalDocument: async () => ({ goal, document, content: mission }),
    } as never);

    await expect(createSupervisorGoal(service(), threadId, initialRequest, 10))
      .rejects.toMatchObject({ category: 'mutation_unconfirmed' });
    expect(calls).toBe(1);
    finish({ goal, document, previousRevision: null, revision,
      creationId: initialRequest.creationId, replayed: false });
    await Promise.resolve();
    expect(calls).toBe(1);
    const recovered = await createSupervisorGoal(service(), threadId, initialRequest);
    expect(recovered.replayed).toBe(true);
    expect(recovered.previousRevision).toBeNull();
    expect(recovered.document?.content).toBe(mission);
    expect(effects).toBe(1);
    expect(calls).toBe(2);
    await expect(createSupervisorGoal(service(), threadId,
      { ...initialRequest, document: `${mission}\nDifferent bytes` }))
      .rejects.toMatchObject({ category: 'stale_predecessor' });
    expect(effects).toBe(1);
    expect(calls).toBe(3);
  });

  it('never acknowledges a wrong owner, predecessor, document, or post-create readback', async () => {
    for (const override of [
      { creationId: 'another-id' }, { previousRevision: { ...previousRevision, goalId: newId } },
      { goal: { ...goal, threadId: newId } }, { document: { ...document, sha256: '0'.repeat(64) } },
      { document: { ...document, missionRevision: revision.missionRevision + 1,
        path: document.path.replace(`mission-${document.missionRevision}-`,
          `mission-${revision.missionRevision + 1}-`) } },
    ]) {
      const service = { createThreadGoalDocument: async () => ({ goal, document,
        previousRevision, revision, creationId: request.creationId, replayed: false, ...override }),
      } as never;
      await expect(createSupervisorGoal(service, threadId, request))
        .rejects.toMatchObject({ category: 'mutation_unconfirmed' });
    }
    const service = {
      createThreadGoalDocument: async () => ({ goal, document, previousRevision, revision,
        creationId: request.creationId, replayed: false }),
      getThreadGoalWithRevision: async () => ({ goal: old, revision: previousRevision }),
      getThreadGoalDocument: async () => ({ goal: old, document: null, content: null }),
    } as never;
    await expect(createSupervisorGoal(service, threadId, request))
      .rejects.toMatchObject({ category: 'mutation_unconfirmed' });
  });

  it('matches native readback by the four identity fields, independent of JSON key order', async () => {
    const reordered = { lifecycleRevision: revision.lifecycleRevision,
      missionRevision: revision.missionRevision, status: revision.status,
      goalId: revision.goalId };
    const service = {
      createThreadGoalDocument: async () => ({ goal, document, previousRevision, revision,
        creationId: request.creationId, replayed: false }),
      getThreadGoalWithRevision: async () => ({ goal, revision: reordered }),
      getThreadGoalDocument: async () => ({ goal, document, content: mission }),
    } as never;
    const created = await createSupervisorGoal(service, threadId, request);
    expect(created.revision).toEqual(revision);
  });
});
