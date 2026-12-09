import { describe, test } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JSONRPCErrorException } from 'json-rpc-2.0';
import { CodexService, type CodexClient } from './service';
import { ManagedGoalDocumentError, validateGoalDocumentInput, verifyGoalDocument } from './goal-document';

const threadId = '00000000-0000-4000-8000-000000000077';
const documentText = `# Mission\n${'bounded task detail\n'.repeat(300)}`;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const metadata = (text = documentText, missionRevision = 1) => ({
  path: `managed-goals/${threadId}/mission-${missionRevision}-${sha256(text)}.md`,
  sha256: sha256(text), byteLength: Buffer.byteLength(text), missionRevision,
});
const goal = { threadId, objective: 'Read managed mission document', status: 'active' as const,
  tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };

describe('Workstation consumer for OIX-owned managed Goal documents', () => {
  test('a reconstructed service reads complete native-owned mission bytes after an edit', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'goal-consumer-reconstruction-'));
    const fixture = path.join(root, 'native-managed-mission.md');
    let missionRevision = 0;
    let lifecycleRevision = 0;
    const goalId = '00000000-0000-4000-8000-000000000088';
    const native = { subscribe: () => () => {},
      threadGoalDocumentSet: async ({ document }: { document: string }) => {
        await writeFile(fixture, document, 'utf8');
        missionRevision = 1;
        lifecycleRevision = 1;
        return { goal, document: metadata(document, missionRevision) };
      },
      threadGoalDocumentRevisionSet: async ({ document, expectedGoalId,
        expectedMissionRevision, expectedLifecycleRevision }: {
        document: string; expectedGoalId: string; expectedMissionRevision: number;
        expectedLifecycleRevision: number;
      }) => {
        assert.equal(expectedGoalId, goalId);
        assert.equal(expectedMissionRevision, missionRevision);
        assert.equal(expectedLifecycleRevision, lifecycleRevision);
        await writeFile(fixture, document, 'utf8');
        missionRevision++;
        lifecycleRevision++;
        return { goal, document: metadata(document, missionRevision),
          revision: { goalId, status: 'active', missionRevision, lifecycleRevision } };
      },
      threadGoalDocumentGet: async () => {
        if (missionRevision === 0) return { goal: null, document: null, content: null };
        const content = await readFile(fixture, 'utf8');
        return { goal, document: metadata(content, missionRevision), content };
      },
    } as unknown as CodexClient;
    try {
      await new CodexService(native).setThreadGoalDocument({ threadId,
        document: documentText, status: 'active' });
      const restartedReader = new CodexService(native);
      assert.equal((await restartedReader.getThreadGoalDocument(threadId)).content, documentText);
      const edited = `${documentText}\n# Revision after reconstruction`;
      const expected = { goalId, status: 'active' as const, missionRevision: 1,
        lifecycleRevision: 1 };
      const receipt = await restartedReader.setThreadGoalDocumentWithRevision({ threadId,
        document: edited }, expected);
      assert.equal(receipt.revision.missionRevision, 2);
      const anotherReader = new CodexService(native);
      assert.equal((await anotherReader.getThreadGoalDocument(threadId)).content, edited);
      assert.ok(edited.length > 4_000);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test('accepts a >4,000-character mission and verifies the native write receipt', async () => {
    assert.ok(documentText.length > 4_000);
    let calls = 0;
    const client = { subscribe: () => () => {}, threadGoalDocumentSet: async (input: unknown) => {
      calls += 1;
      assert.deepEqual(input, { threadId, document: documentText, status: 'active' });
      return { goal, document: metadata() };
    } } as unknown as CodexClient;
    const result = await new CodexService(client).setThreadGoalDocument({ threadId,
      document: documentText, status: 'active' });
    assert.equal(result.document.missionRevision, 1);
    assert.equal(calls, 1);
  });

  test('passes the existing-file mission revision CAS and validates readback bytes', async () => {
    const edited = `${documentText}\n# An edit retained across continuation`;
    let revision: number | null | undefined;
    const client = { subscribe: () => () => {},
      threadGoalDocumentSet: async (input: { expectedMissionRevision?: number | null }) => {
        revision = input.expectedMissionRevision;
        return { goal, document: metadata(edited, 2) };
      },
      threadGoalDocumentGet: async () => ({ goal, document: metadata(edited, 2), content: edited }),
    } as unknown as CodexClient;
    const service = new CodexService(client);
    assert.equal((await service.setThreadGoalDocument({ threadId, document: edited,
      expectedMissionRevision: 1 })).document.missionRevision, 2);
    assert.equal(revision, 1);
    assert.equal((await service.getThreadGoalDocument(threadId)).content, edited);
  });

  test('full native CAS binds existing file, Goal status and both revisions in one write', async () => {
    const edited = `${documentText}\n# New supervised instructions`;
    const expected = { goalId: '00000000-0000-4000-8000-000000000088',
      status: 'active' as const, missionRevision: 1, lifecycleRevision: 4 };
    let writes = 0;
    const client = { subscribe: () => () => {}, threadGoalDocumentRevisionSet: async (params: unknown) => {
      writes++;
      assert.deepEqual(params, { threadId, document: edited, status: 'paused',
        expectedGoalId: expected.goalId, expectedStatus: 'active',
        expectedMissionRevision: 1, expectedLifecycleRevision: 4 });
      return { goal: { ...goal, status: 'paused' }, document: metadata(edited, 2),
        revision: { ...expected, status: 'paused', missionRevision: 2, lifecycleRevision: 5 } };
    } } as unknown as CodexClient;
    const result = await new CodexService(client).setThreadGoalDocumentWithRevision({
      threadId, document: edited, status: 'paused',
    }, expected);
    assert.equal(result.document.sha256, sha256(edited));
    assert.equal(result.revision.lifecycleRevision, 5);
    assert.equal(writes, 1);
  });

  test('an omitted or null edit status preserves the last-read paused status on the wire', async () => {
    const expected = { goalId: '00000000-0000-4000-8000-000000000088',
      status: 'paused' as const, missionRevision: 1, lifecycleRevision: 4 };
    let writes = 0;
    const client = { subscribe: () => () => {}, threadGoalDocumentRevisionSet: async (params: unknown) => {
      writes++;
      assert.deepEqual(params, { threadId, document: documentText, status: 'paused',
        expectedGoalId: expected.goalId, expectedStatus: 'paused',
        expectedMissionRevision: 1, expectedLifecycleRevision: 4 });
      return { goal: { ...goal, status: 'paused' }, document: metadata(documentText, 2),
        revision: { ...expected, missionRevision: 2, lifecycleRevision: 5 } };
    } } as unknown as CodexClient;
    const service = new CodexService(client);
    for (const input of [{ threadId, document: documentText }, { threadId, document: documentText, status: null }]) {
      const result = await service.setThreadGoalDocumentWithRevision(input, expected);
      assert.equal(result.revision.status, 'paused');
    }
    assert.equal(writes, 2);
  });

  test('stale status and ambiguous document CAS never retry or manufacture a successful readback', async () => {
    const expected = { goalId: '00000000-0000-4000-8000-000000000088',
      status: 'active' as const, missionRevision: 1, lifecycleRevision: 4 };
    let writes = 0;
    const client = { subscribe: () => () => {}, threadGoalDocumentRevisionSet: async () => {
      writes++;
      throw new Error('PRIVATE stale status or transport failure');
    } } as unknown as CodexClient;
    const service = new CodexService(client);
    await assert.rejects(service.setThreadGoalDocumentWithRevision({
      threadId, document: documentText, status: 'active',
    }, expected), { category: 'update_unconfirmed' });
    assert.equal(writes, 1);
    client.threadGoalDocumentRevisionSet = async () => {
      writes++;
      return { goal, document: metadata(documentText, 2),
        revision: { ...expected, missionRevision: 2, lifecycleRevision: 4 } };
    };
    await assert.rejects(service.setThreadGoalDocumentWithRevision({
      threadId, document: documentText,
    }, expected), { category: 'update_unconfirmed' });
    assert.equal(writes, 2);
    client.threadGoalDocumentRevisionSet = async () => {
      writes++;
      return { goal: { ...goal, status: 'paused' }, document: metadata(documentText, 2),
        revision: { ...expected, status: 'paused', missionRevision: 2, lifecycleRevision: 5 } };
    };
    await assert.rejects(service.setThreadGoalDocumentWithRevision({
      threadId, document: documentText,
    }, expected), { category: 'update_unconfirmed' });
    assert.equal(writes, 3);
  });

  test('only the fixed native document CAS conflict is stale; transport errors remain uncertain', async () => {
    const expected = { goalId: '00000000-0000-4000-8000-000000000088',
      status: 'active' as const, missionRevision: 1, lifecycleRevision: 4 };
    let writes = 0;
    const client = { subscribe: () => () => {}, threadGoalDocumentRevisionSet: async () => {
      writes++;
      throw { code: -32009, message: 'PRIVATE predecessor text' };
    } } as unknown as CodexClient;
    const service = new CodexService(client);
    await assert.rejects(service.setThreadGoalDocumentWithRevision({ threadId,
      document: documentText }, expected), error =>
      error instanceof ManagedGoalDocumentError && error.category === 'stale_revision' &&
      !error.message.includes('PRIVATE'));
    assert.equal(writes, 1);
    client.threadGoalDocumentRevisionSet = async () => { writes++;
      throw { code: -32010, message: 'PRIVATE unknown outcome' }; };
    await assert.rejects(service.setThreadGoalDocumentWithRevision({ threadId,
      document: documentText }, expected), { category: 'update_unconfirmed' });
    assert.equal(writes, 2);
  });

  test('bounded document CAS timeout does not cancel native or replay a late receipt', async () => {
    const expected = { goalId: '00000000-0000-4000-8000-000000000088',
      status: 'active' as const, missionRevision: 1, lifecycleRevision: 4 };
    let finish!: (result: { goal: typeof goal; document: ReturnType<typeof metadata> }) => void;
    let writes = 0;
    const client = { subscribe: () => () => {}, threadGoalDocumentRevisionSet: () => {
      writes++;
      return new Promise<{ goal: typeof goal; document: ReturnType<typeof metadata> }>(resolve => {
        finish = resolve;
      });
    } } as unknown as CodexClient;
    const service = new CodexService(client);
    await assert.rejects(service.setThreadGoalDocumentWithRevision({
      threadId, document: documentText,
    }, expected, 10), { category: 'update_unconfirmed' });
    finish({ goal, document: metadata(documentText, 2) });
    await Promise.resolve();
    assert.equal(writes, 1);
    await assert.rejects(service.setThreadGoalDocumentWithRevision({
      threadId, document: documentText,
    }, expected, 0), { category: 'update_unconfirmed' });
    assert.equal(writes, 1);
  });

  test('denies invalid input before native mutation and unsupported native capability', async () => {
    let calls = 0;
    const service = new CodexService({ subscribe: () => () => {},
      threadGoalDocumentSet: async () => { calls++; throw new Error('should not be called'); },
    } as unknown as CodexClient);
    for (const input of [
      { threadId: 'wrong', document: documentText },
      { threadId, document: ' ' },
      { threadId, document: 'x'.repeat(1_048_577) },
      { threadId, document: documentText, expectedMissionRevision: 0 },
    ]) {
      await assert.rejects(service.setThreadGoalDocument(input));
    }
    assert.equal(calls, 0);
    assert.throws(() => validateGoalDocumentInput({ threadId, document: documentText,
      expectedMissionRevision: Number.MAX_SAFE_INTEGER + 1 }));
    await assert.rejects(new CodexService({ subscribe: () => () => {} } as unknown as CodexClient)
      .getThreadGoalDocument(threadId), { category: 'read_unavailable' });
  });

  test('denies forged path, cross-thread owner, digest, bytes and missing content', async () => {
    const windowsPath = metadata().path.replaceAll('/', '\\');
    assert.doesNotThrow(() => verifyGoalDocument(threadId,
      { ...metadata(), path: windowsPath }, documentText));
    for (const forged of [
      { ...metadata(), path: `managed-goals/${threadId}/../secrets.md` },
      { ...metadata(), path: metadata().path.replace('/mission-', '\\mission-') },
      { ...metadata(), path: metadata().path.replace(threadId, '00000000-0000-4000-8000-000000000078') },
      { ...metadata(), sha256: 'f'.repeat(64) },
      { ...metadata(), byteLength: metadata().byteLength + 1 },
      { ...metadata(), missionRevision: 2 },
    ]) assert.throws(() => verifyGoalDocument(threadId, forged, documentText));
    assert.throws(() => verifyGoalDocument(threadId, metadata(), null));
    const client = { subscribe: () => () => {}, threadGoalDocumentGet: async () => ({
      goal: { ...goal, threadId: '00000000-0000-4000-8000-000000000078' },
      document: metadata(), content: documentText,
    }) } as unknown as CodexClient;
    await assert.rejects(new CodexService(client).getThreadGoalDocument(threadId),
      { category: 'read_unavailable' });
    // A Goal that has never had a managed mission reads back with no document.
    client.threadGoalDocumentGet = async () => ({ goal, document: null, content: null });
    assert.deepEqual(await new CodexService(client).getThreadGoalDocument(threadId),
      { goal, document: null, content: null });
    // A document without a Goal is never valid.
    client.threadGoalDocumentGet = async () => ({ goal: null, document: metadata(), content: documentText });
    await assert.rejects(new CodexService(client).getThreadGoalDocument(threadId),
      { category: 'read_unavailable' });
    client.threadGoalDocumentGet = async () => ({ goal: null, document: null, content: null });
    assert.deepEqual(await new CodexService(client).getThreadGoalDocument(threadId),
      { goal: null, document: null, content: null });
  });

  test('failed native revision update cannot be represented as a successful or emptied mission', async () => {
    let reads = 0;
    const client = { subscribe: () => () => {},
      threadGoalDocumentGet: async () => { reads++; return { goal,
        document: metadata(), content: documentText }; },
      threadGoalDocumentSet: async () => { throw new Error('revision conflict'); },
    } as unknown as CodexClient;
    const service = new CodexService(client);
    assert.equal((await service.getThreadGoalDocument(threadId)).content, documentText);
    await assert.rejects(service.setThreadGoalDocument({ threadId,
      document: `${documentText}\nnew section`, expectedMissionRevision: 1 }),
    (error: unknown) => error instanceof ManagedGoalDocumentError &&
      error.category === 'update_unconfirmed' && !error.message.includes('revision conflict'));
    assert.equal((await service.getThreadGoalDocument(threadId)).content, documentText);
    assert.equal(reads, 2);
  });

  test('lost write response never converts an ambiguous native mutation into a retry', async () => {
    const edited = `${documentText}\nActually stored before transport failure`;
    let current = documentText;
    let writes = 0;
    const client = { subscribe: () => () => {},
      threadGoalDocumentGet: async () => ({ goal, document: metadata(current, current === edited ? 2 : 1),
        content: current }),
      threadGoalDocumentSet: async () => { writes++; current = edited;
        throw new Error('PRIVATE native transport failure'); },
    } as unknown as CodexClient;
    const service = new CodexService(client);
    await assert.rejects(service.setThreadGoalDocument({ threadId, document: edited,
      expectedMissionRevision: 1 }), { category: 'update_unconfirmed' });
    const readback = await service.getThreadGoalDocument(threadId);
    assert.equal(readback.document?.missionRevision, 2);
    assert.equal(readback.content, edited);
    assert.equal(writes, 1);
  });

  test('denies a contradictory revision or requested status in an acknowledged write receipt', async () => {
    let writes = 0;
    const client = { subscribe: () => () => {}, threadGoalDocumentSet: async () => {
      writes++;
      return { goal, document: metadata(documentText, 9) };
    } } as unknown as CodexClient;
    const service = new CodexService(client);
    await assert.rejects(service.setThreadGoalDocument({ threadId, document: documentText,
      expectedMissionRevision: 1 }), { category: 'update_unconfirmed' });
    client.threadGoalDocumentSet = async () => {
      writes++;
      return { goal: { ...goal, status: 'active' }, document: metadata(documentText, 2) };
    };
    await assert.rejects(service.setThreadGoalDocument({ threadId, document: documentText,
      expectedMissionRevision: 1, status: 'paused' }), { category: 'update_unconfirmed' });
    assert.equal(writes, 2);
  });

  test('create-after-complete fails closed when the pinned native method is unavailable', async () => {
    const params = { threadId, creationId: 'new-job-unique', objective: 'new mission pointer',
      document: documentText, status: 'active' as const,
      precondition: { kind: 'completed' as const,
        expectedGoalId: '00000000-0000-4000-8000-000000000088',
        expectedStatus: 'complete' as const, expectedMissionRevision: 2,
        expectedLifecycleRevision: 3 } };
    const unavailable = new CodexService({ subscribe: () => () => {} } as unknown as CodexClient);
    await assert.rejects(unavailable.createThreadGoalDocument(params),
      { category: 'create_unavailable' });
    let calls = 0;
    const client = { subscribe: () => () => {}, threadGoalDocumentCreate: async () => {
      calls++;
      throw new JSONRPCErrorException('private stale predecessor', -32009);
    } } as unknown as CodexClient;
    const service = new CodexService(client);
    await assert.rejects(service.createThreadGoalDocument(params),
      { category: 'stale_predecessor' });
    await assert.rejects(service.createThreadGoalDocument({ ...params,
      precondition: { kind: 'absent', admissionState: 'noGoal' } }),
    { category: 'stale_predecessor',
      message: 'Goal creation precondition changed; reread before a distinct creation.' });
    client.threadGoalDocumentCreate = async () => {
      calls++;
      throw new JSONRPCErrorException('private unsupported native method', -32601);
    };
    await assert.rejects(service.createThreadGoalDocument(params),
      { category: 'create_unavailable' });
    assert.equal(calls, 3);
  });

  test('a late native create reply cannot trigger another CAS or become an acknowledged mutation', async () => {
    const params = { threadId, creationId: 'new-job-unique', objective: 'new mission pointer',
      document: documentText, status: 'active' as const,
      precondition: { kind: 'completed' as const,
        expectedGoalId: '00000000-0000-4000-8000-000000000088',
        expectedStatus: 'complete' as const, expectedMissionRevision: 2,
        expectedLifecycleRevision: 3 } };
    let resolve!: (receipt: unknown) => void;
    let calls = 0;
    const client = { subscribe: () => () => {}, threadGoalDocumentCreate: () => {
      calls++;
      return new Promise(done => { resolve = done; });
    } } as unknown as CodexClient;
    await assert.rejects(new CodexService(client).createThreadGoalDocument(params, 10),
      { category: 'update_unconfirmed' });
    resolve({ creationId: params.creationId });
    await Promise.resolve();
    assert.equal(calls, 1);
  });
});
