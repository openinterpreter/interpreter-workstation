import { afterEach, beforeEach, describe, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import * as fsPromises from "node:fs/promises";
import { createHash } from "node:crypto";
import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, lstatSync, readlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  assessCloseStderr,
  buildCodexSpawnEnv,
  CodexAppServerClient,
  CodexRuntimeDisconnectedError,
  ensureIsolatedCodexRuntimeCacheAccess,
  loadHydratedToolServersForBroadcast,
  mergeStartupStatusIntoToolServers,
  StdioJsonRpcTransport,
  type JsonRpcTransport,
  resolveDefaultCodexHome,
  getInterpreterCliSandboxReadableRoots,
  getInterpreterCliSandboxWritableRoots,
} from "@/lib/codex/app-server-client";
import type { AppServerNotification, ServerRequest } from "@/lib/codex/protocol";
import {
  CLIENT_METHOD,
  CLIENT_NOTIFICATION_METHOD,
  type RequestMap,
  SERVER_METHOD,
  SERVER_REQUEST_METHOD,
} from "@/lib/codex/protocol";
import type { InitializeResponse, v2 } from "@/schemas";
import { CodexService } from "@/lib/codex/service";
import { GoalRevisionDeferredError } from "@/lib/codex/goal-revision";
import {
  clearConfigCache,
  getMcpServer,
  setConfigOverride,
} from "../../../server/configStore";
import { setToolManager } from "../../../server/tools/toolManagerAccessor";

type SentRequest<M extends keyof RequestMap = keyof RequestMap> = {
  id: number;
  method: M;
  params: RequestMap[M]["params"];
};

type SentNotification = {
  method: typeof CLIENT_NOTIFICATION_METHOD.initialized;
};

type SentMessage = SentRequest | SentNotification;

type ServerResponse = {
  id: number;
  result: RequestMap[keyof RequestMap]["result"];
};

afterEach(() => {
  clearConfigCache();
});

beforeEach(() => {
  setConfigOverride({
    agents: {},
    mcpServers: {},
    globalDisabledTools: [],
  } as any);
  setToolManager({
    async listDisplayToolServers() {
      return [];
    },
  } as any);
});

type StreamErrorNotification = Extract<
  AppServerNotification,
  { method: typeof SERVER_METHOD.streamError }
>;

function makeThread(id: string): v2.Thread {
  return {
    id,
    preview: "",
    modelProvider: "openai",
    createdAt: 0,
    updatedAt: 0,
    path: null,
    cwd: "/tmp",
    cliVersion: "0.0.0",
    source: "appServer",
    gitInfo: null,
    turns: [],
  };
}

function makeThreadStartResponse(threadId: string): v2.ThreadStartResponse {
  return {
    thread: makeThread(threadId),
    model: "gpt-5.3-codex",
    modelProvider: "openai",
    cwd: "/tmp",
    approvalPolicy: "never",
    sandbox: { type: "dangerFullAccess" },
    reasoningEffort: null,
  };
}

function makeThreadResumeResponse(threadId: string): v2.ThreadResumeResponse {
  return {
    thread: makeThread(threadId),
    model: "gpt-5.3-codex",
    modelProvider: "openai",
    serviceTier: null,
    cwd: "/tmp",
    approvalPolicy: "never",
    sandbox: { type: "dangerFullAccess" },
    reasoningEffort: null,
  };
}

function makeThreadForkResponse(threadId: string): v2.ThreadForkResponse {
  return {
    thread: makeThread(threadId),
    model: "gpt-5.3-codex",
    modelProvider: "openai",
    serviceTier: null,
    cwd: "/tmp",
    instructionSources: [],
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandbox: { type: "dangerFullAccess" },
    reasoningEffort: null,
  };
}

function makeTurn(id: string, status: v2.TurnStatus = "inProgress"): v2.Turn {
  return { id, items: [], status, error: null };
}

function makeTurnStartResponse(turnId: string): v2.TurnStartResponse {
  return { turn: makeTurn(turnId) };
}

function workspaceWriteSandboxPolicy(
  networkAccess = false,
  allowTempAccess = true,
): v2.SandboxPolicy {
  return {
    type: "workspaceWrite",
    writableRoots: getInterpreterCliSandboxWritableRoots(),
    networkAccess,
    excludeTmpdirEnvVar: !allowTempAccess,
    excludeSlashTmp: !allowTempAccess,
  };
}

function makeStreamErrorNotification(
  message: string,
  {
    additionalDetails = null,
    codexErrorInfo = null,
  }: {
    additionalDetails?: string | null;
    codexErrorInfo?: v2.CodexErrorInfo | null;
  } = {},
): StreamErrorNotification {
  return {
    method: SERVER_METHOD.streamError,
    params: {
      error: {
        message,
        codexErrorInfo,
        additionalDetails,
      },
      willRetry: false,
      threadId: "thr_1",
      turnId: "turn_1",
    },
  };
}

class FakeTransport implements JsonRpcTransport {
  getSelectedRuntimeVersion?: () => Promise<string | null>;
  private messageHandler: ((message: string) => void) | null = null;
  private closeHandler: ((error?: Error) => void) | null = null;
  private started = false;
  private nextSendError: Error | null = null;
  private nextCliResult: { stdout: string; stderr?: string } = { stdout: "[]" };

  sent: SentMessage[] = [];
  cliRuns: string[][] = [];
  stderrSnapshot = "";

  async start() {
    this.started = true;
  }

  send(message: string) {
    if (!this.started) {
      throw new Error("transport not started");
    }
    if (this.nextSendError) {
      const error = this.nextSendError;
      this.nextSendError = null;
      throw error;
    }

    this.sent.push(JSON.parse(message) as SentMessage);
  }

  onMessage(handler: (message: string) => void) {
    this.messageHandler = handler;
  }

  onClose(handler: (error?: Error) => void) {
    this.closeHandler = handler;
  }

  stop() {}

  getStderrSnapshot() {
    return this.stderrSnapshot;
  }

  respond<M extends keyof RequestMap>(
    msg: SentRequest<M>,
    result: RequestMap[M]["result"],
  ) {
    this.emitRaw({ id: msg.id, result });
  }

  emitNotification(notification: AppServerNotification) {
    this.emitRaw(notification);
  }

  emitServerRequest(payload: {
    id: number | string;
    method: string;
    params: unknown;
  }) {
    this.emitRaw(payload);
  }

  emitRaw(payload: unknown) {
    if (!this.messageHandler) {
      throw new Error("message handler missing");
    }

    this.messageHandler(JSON.stringify(payload));
  }

  close(error?: Error) {
    this.closeHandler?.(error);
  }

  failNextSend(error: Error) {
    this.nextSendError = error;
  }

  setNextCliResult(result: { stdout: string; stderr?: string }) {
    this.nextCliResult = result;
  }

  async runCodexCli(args: string[]) {
    this.cliRuns.push(args);
    return {
      stdout: this.nextCliResult.stdout,
      stderr: this.nextCliResult.stderr ?? "",
    };
  }
}

function assertSentRequest<M extends keyof RequestMap>(
  transport: FakeTransport,
  index: number,
  method: M,
): SentRequest<M> {
  const msg = transport.sent[index];
  assert.ok(msg, `No message at index ${index}`);
  assert.ok("id" in msg, `Message at index ${index} is not a request`);
  assert.equal(msg.method, method);
  return msg as SentRequest<M>;
}

function assertSentNotification(
  transport: FakeTransport,
  index: number,
  method: typeof CLIENT_NOTIFICATION_METHOD.initialized,
) {
  const msg = transport.sent[index];
  assert.ok(msg, `No message at index ${index}`);
  assert.ok(!("id" in msg), `Message at index ${index} is not a notification`);
  assert.equal(msg.method, method);
}

async function waitFor(check: () => boolean) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  throw new Error("condition not met");
}

async function waitForAsync(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await check()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  throw new Error("condition not met");
}

function completeInitHandshake(transport: FakeTransport, offset = 0) {
  const initReq = assertSentRequest(transport, offset, CLIENT_METHOD.initialize);
  const response: InitializeResponse = { userAgent: "codex-test" };
  transport.respond(initReq, response);
}

describe("CodexAppServerClient", () => {
  test('Simple Local reuses explicit validation and falls back on missing inherited evidence', async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length > 0);
    completeInitHandshake(transport);
    await connected;
    const generation = client.connectedRuntimeGeneration()!;
    const modes = ['codex', 'minimal', 'terminus'].map(configName => ({
      id: configName === 'codex' ? null : configName, configName, label: configName,
      description: configName, isRecommended: configName === 'minimal',
    }));
    try {
      for (const [harness, data, expected] of [
        [undefined, modes, 'short'], ['minimal', modes, 'short'], [undefined, [], 'full'],
        [undefined, modes.map(row => ({ ...row, isRecommended: true })), 'full'],
        ['codex', modes, 'full'], ['terminus', modes, 'full'],
      ] as const) {
        const offset = transport.sent.length;
        const pending = client.startThreadWithConfig('model', 'local', 'full', '/project',
          harness ? { harness } : {}, 'keep', undefined, ['/control'], { generation, baseInstructions: 'short' });
        await waitFor(() => transport.sent.length > offset);
        const lookup = assertSentRequest(transport, offset, CLIENT_METHOD.interpreterHarnessList);
        assert.deepEqual(lookup.params, { providerId: 'local', model: 'model' });
        transport.emitRaw({ id: lookup.id, result: { data } });
        await waitFor(() => transport.sent.length > offset + 1);
        const start = assertSentRequest(transport, offset + 1, CLIENT_METHOD.threadStart);
        assert.equal(start.params.baseInstructions, expected);
        assert.equal(start.params.developerInstructions, 'keep');
        assert.equal(start.params.config?.harness, harness);
        const response = makeThreadStartResponse('new');
        transport.respond(start, { ...response, model: 'model', modelProvider: 'local',
          thread: { ...response.thread, modelProvider: 'local' } });
        assert.equal(await pending, 'new');
      }
    } finally { transport.close(); }
  });

  test('a caller timeout leaves one raw Goal read until reply, not a reusable CAS result', async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length > 0);
    completeInitHandshake(transport);
    await connected;
    const service = new CodexService(client);
    const id = '00000000-0000-4000-8000-000000000077';
    const before = transport.sent.length;
    const stages: string[] = [];
    const read = () => service.getThreadGoalWithRevision(id, 50, Infinity, stage => stages.push(stage));
    try {
      await assert.rejects(read(), { category: 'read_unavailable' });
      const late = assertSentRequest(transport, before, CLIENT_METHOD.threadGoalGet);
      const duplicates = await Promise.allSettled(Array.from({ length: 64 }, read));
      assert.ok(duplicates.every(r => r.status === 'rejected' && r.reason instanceof GoalRevisionDeferredError));
      assert.equal(transport.sent.length, before + 1);
      assert.deepEqual(stages, ['revision_deadline'], 'no native failure stage on unsent contention');
      transport.respond(late, { goal: null, revision: null });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(transport.sent.length, before + 1, 'no queued work after a late reply');
      const fresh = service.getThreadGoalWithRevision(id);
      await waitFor(() => transport.sent.length === before + 2);
      const next = assertSentRequest(transport, before + 1, CLIENT_METHOD.threadGoalGet);
      assert.notEqual(next.id, late.id);
      transport.respond(next, { goal: null, revision: null });
      assert.deepEqual(await fresh, { goal: null, revision: null });
    } finally { transport.close(); }
  });

  test('bounded Goal GETs rotate fixed-order demand even with one slot free', async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length > 0);
    completeInitHandshake(transport);
    await connected;
    const before = transport.sent.length;
    const threads = Array.from({ length: 35 }, (_, i) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0'));
    const offer = () => Promise.allSettled(threads.map(threadId => client.threadGoalRevisionGet({ threadId })));
    const batches = [offer()];
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    try {
      await flush();
      assert.equal(transport.sent.length - before, 16);
      batches.push(offer());
      await flush();
      assert.equal(transport.sent.length - before, 16);
      for (let i = 16; i < threads.length; i++) {
        transport.respond(assertSentRequest(transport, before + i - 1, CLIENT_METHOD.threadGoalGet),
          { goal: null, revision: null });
        await flush();
        assert.equal(transport.sent.length - before, i, 'settlement alone must never send');
        batches.push(offer());
        await flush();
        assert.equal(transport.sent.length - before, i + 1);
      }
      const ids = threads.map((_, i) =>
        assertSentRequest(transport, before + i, CLIENT_METHOD.threadGoalGet).params.threadId);
      assert.equal(new Set(ids).size, threads.length, 'repeated early callers cannot starve later threads');
    } finally { transport.close(); }
    await Promise.all(batches);
  });

  test('Goal GET slots are connection-local and retired only on raw settlement or disconnect', async () => {
    const connect = async (client: CodexAppServerClient, transport: FakeTransport) => {
      const offset = transport.sent.length;
      const connected = client.ensureConnected();
      await waitFor(() => transport.sent.length > offset);
      completeInitHandshake(transport, offset);
      await connected;
      return transport.sent.length;
    };
    const a = new FakeTransport();
    const b = new FakeTransport();
    const first = new CodexAppServerClient(a, null);
    const other = new CodexAppServerClient(b, null);
    const params = { threadId: '00000000-0000-4000-8000-000000000066' };
    const empty = { goal: null, revision: null };
    const i = await connect(first, a);
    const j = await connect(other, b);
    try {
      await assert.rejects(first.threadGoalRevisionGet(params, performance.now()), GoalRevisionDeferredError);
      const stale = first.threadGoalRevisionGet(params);
      a.close();
      await assert.rejects(stale, GoalRevisionDeferredError);
      await assert.rejects(new CodexService(first).getThreadGoalWithRevision(params.threadId),
        GoalRevisionDeferredError);
      assert.equal(a.sent.length, i, 'no request after deadline or pre-send disconnect');
      const start = await connect(first, a);
      await assert.rejects(new CodexService(first).getThreadGoalWithRevision(params.threadId, 3_000, 0),
        GoalRevisionDeferredError);
      assert.equal(a.sent.length, start);
      a.failNextSend(new Error('write failed'));
      await assert.rejects(first.threadGoalRevisionGet(params), /write failed/);
      const pending = first.threadGoalRevisionGet(params);
      const independent = other.threadGoalRevisionGet(params);
      await waitFor(() => a.sent.length === start + 1 && b.sent.length === j + 1);
      const old = assertSentRequest(a, start, CLIENT_METHOD.threadGoalGet);
      b.respond(assertSentRequest(b, j, CLIENT_METHOD.threadGoalGet), empty);
      assert.deepEqual(await independent, empty);
      a.close();
      await assert.rejects(pending);
      const offset = await connect(first, a);
      const fresh = first.threadGoalRevisionGet(params);
      await waitFor(() => a.sent.length === offset + 1);
      a.respond(old, empty);
      await new Promise<void>(resolve => setImmediate(resolve));
      await assert.rejects(first.threadGoalRevisionGet(params), GoalRevisionDeferredError);
      assert.equal(a.sent.length, offset + 1, 'old reply cannot release a replacement slot');
      a.respond(assertSentRequest(a, offset, CLIENT_METHOD.threadGoalGet), empty);
      assert.deepEqual(await fresh, empty);
    } finally { a.close(); b.close(); }
  });

  test('managed Goal document get/set preserve full bytes and mission-revision precondition', async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const service = new CodexService(client);
    const threadId = '00000000-0000-4000-8000-000000000077';
    const content = `# Mission\n${'full mission detail\n'.repeat(300)}`;
    const sha256 = createHash('sha256').update(content).digest('hex');
    const metadata = { path: `managed-goals/${threadId}/mission-2-${sha256}.md`,
      sha256, byteLength: Buffer.byteLength(content), missionRevision: 2 };
    const goal = { threadId, objective: 'managed mission pointer', status: 'active' as const,
      tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
    const before = transport.sent.length;
    const writing = service.setThreadGoalDocument({ threadId, document: content,
      expectedMissionRevision: 1, status: 'active' });
    await waitFor(() => transport.sent.length === before + 1);
    const setRpc = assertSentRequest(transport, before, CLIENT_METHOD.threadGoalDocumentSet);
    assert.deepEqual(setRpc.params, { threadId, document: content,
      expectedMissionRevision: 1, status: 'active' });
    transport.respond(setRpc, { goal, document: metadata });
    assert.equal((await writing).document.missionRevision, 2);
    const reading = service.getThreadGoalDocument(threadId);
    await waitFor(() => transport.sent.length === before + 2);
    const getRpc = assertSentRequest(transport, before + 1, CLIENT_METHOD.threadGoalDocumentGet);
    assert.deepEqual(getRpc.params, { threadId });
    transport.respond(getRpc, { goal, document: metadata, content });
    assert.equal((await reading).content, content);
    client.shutdown();
  });

  test('Goal revision inspection never connects or replays across a native disconnect', async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const threadId = '00000000-0000-4000-8000-000000000077';
    await assert.rejects(client.threadGoalRevisionGet({ threadId }), /unavailable/);
    assert.equal(transport.sent.length, 0, 'inspection must not start OIX');
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const before = transport.sent.length;
    const pending = client.threadGoalRevisionGet({ threadId });
    await waitFor(() => transport.sent.length === before + 1);
    const request = assertSentRequest(transport, before, CLIENT_METHOD.threadGoalGet);
    assert.deepEqual(request.params, { threadId });
    transport.close(new Error('disconnected'));
    transport.respond(request, { goal: null, revision: null });
    await assert.rejects(pending);
    assert.equal(transport.sent.length, before + 1, 'late response must not initiate another RPC');
    client.shutdown();
  });

  test('completed-predecessor creation uses its exact ID and cannot reconnect after a late reply', async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const params = { threadId: '00000000-0000-4000-8000-000000000077',
      creationId: 'new-job-unique', objective: 'new mission pointer', document: '# Full mission',
      status: 'active' as const, precondition: { kind: 'completed' as const,
        expectedGoalId: '00000000-0000-4000-8000-000000000088',
        expectedStatus: 'complete' as const, expectedMissionRevision: 2,
        expectedLifecycleRevision: 3 } };
    await assert.rejects(client.threadGoalDocumentCreate(params), /unavailable/);
    assert.equal(transport.sent.length, 0);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const before = transport.sent.length;
    const pending = client.threadGoalDocumentCreate(params);
    await waitFor(() => transport.sent.length === before + 1);
    const request = assertSentRequest(transport, before, CLIENT_METHOD.threadGoalDocumentCreate);
    assert.deepEqual(request.params, params);
    transport.close(new Error('disconnected'));
    transport.respond(request, { creationId: params.creationId, replayed: false });
    await assert.rejects(pending);
    assert.equal(transport.sent.length, before + 1,
      'no second native request or runtime start follows late creation');
    client.shutdown();
  });

  test('initial creation sends only the explicit tagged noGoal wire claim on the live connection', async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const params = { threadId: '00000000-0000-4000-8000-000000000077',
      creationId: 'first-job-unique', objective: 'initial mission pointer',
      document: '# Full initial mission', status: 'active' as const,
      precondition: { kind: 'absent' as const, admissionState: 'noGoal' as const } };
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const before = transport.sent.length;
    const pending = client.threadGoalDocumentCreate(params);
    await waitFor(() => transport.sent.length === before + 1);
    const request = assertSentRequest(transport, before, CLIENT_METHOD.threadGoalDocumentCreate);
    assert.deepEqual(request.params, params);
    assert.deepEqual(JSON.parse(JSON.stringify(request.params)).precondition,
      { kind: 'absent', admissionState: 'noGoal' });
    transport.close(new Error('disconnected'));
    transport.respond(request, { creationId: params.creationId, previousRevision: null,
      replayed: false });
    await assert.rejects(pending);
    assert.equal(transport.sent.length, before + 1,
      'a late initial-create reply cannot reconnect or claim a second request');
    client.shutdown();
  });

  test('Goal revision CAS never connects, reconnects or replays after a disconnect', async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const threadId = '00000000-0000-4000-8000-000000000077';
    const params = { threadId, status: 'paused' as const,
      expectedGoalId: '00000000-0000-4000-8000-000000000088', expectedStatus: 'active' as const,
      expectedMissionRevision: 2, expectedLifecycleRevision: 3 };
    await assert.rejects(client.threadGoalRevisionSet(params), /unavailable/);
    assert.equal(transport.sent.length, 0);
    const connecting = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connecting;
    const before = transport.sent.length;
    const pending = client.threadGoalRevisionSet(params);
    await waitFor(() => transport.sent.length === before + 1);
    const request = assertSentRequest(transport, before, CLIENT_METHOD.threadGoalSet);
    assert.deepEqual(request.params, params);
    transport.close(new Error('disconnected'));
    transport.respond(request, { goal: null });
    await assert.rejects(pending);
    assert.equal(transport.sent.length, before + 1);
    client.shutdown();
  });

  test('managed document CAS preserves full expected state and never reconnects after lost receipt', async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const params = { threadId: '00000000-0000-4000-8000-000000000077',
      document: '# Supervised mission', expectedGoalId: '00000000-0000-4000-8000-000000000088',
      expectedStatus: 'active' as const, expectedMissionRevision: 2,
      expectedLifecycleRevision: 5 };
    await assert.rejects(client.threadGoalDocumentRevisionSet(params), /unavailable/);
    assert.equal(transport.sent.length, 0);
    const connecting = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connecting;
    const before = transport.sent.length;
    const pending = client.threadGoalDocumentRevisionSet(params);
    await waitFor(() => transport.sent.length === before + 1);
    const request = assertSentRequest(transport, before, CLIENT_METHOD.threadGoalDocumentSet);
    assert.deepEqual(request.params, params);
    transport.close(new Error('unacknowledged write'));
    transport.respond(request, { goal: null });
    await assert.rejects(pending);
    assert.equal(transport.sent.length, before + 1);
    client.shutdown();
  });

  test('managed-document read and create neither start OIX nor reconnect after a lost receipt', async () => {
    const threadId = '00000000-0000-4000-8000-000000000077';
    for (const mode of ['read', 'create'] as const) {
      const transport = new FakeTransport();
      const client = new CodexAppServerClient(transport, null);
      const request = () => mode === 'read'
        ? client.threadGoalDocumentGet({ threadId })
        : client.threadGoalDocumentSet({ threadId, document: '# New full mission', status: 'active' });
      await assert.rejects(request(), /unavailable/);
      assert.equal(transport.sent.length, 0, 'a bound caller cannot cold-start OIX');
      const connecting = client.ensureConnected();
      await waitFor(() => transport.sent.length >= 1);
      completeInitHandshake(transport);
      await connecting;
      const before = transport.sent.length;
      const pending = request();
      await waitFor(() => transport.sent.length === before + 1);
      const sent = assertSentRequest(transport, before, mode === 'read'
        ? CLIENT_METHOD.threadGoalDocumentGet : CLIENT_METHOD.threadGoalDocumentSet);
      transport.close(new Error('PRIVATE lost connection'));
      transport.respond(sent, { goal: null, document: null, content: null });
      await assert.rejects(pending);
      assert.equal(transport.sent.length, before + 1,
        'a late result never creates a second request or reconnect');
      client.shutdown();
    }
  });

  test('owner-bound terminal list and status traverse the real client and service without exposing native text', async () => {
    const transport = new FakeTransport();
    let version = '0.0.58';
    transport.getSelectedRuntimeVersion = async () => version;
    const client = new CodexAppServerClient(transport, null);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const service = new CodexService(client);
    const threadId = '00000000-0000-4000-8000-000000000001';
    const before = transport.sent.length;
    await assert.rejects(service.listNativeTerminalOwners(threadId), /unavailable/);
    assert.equal(transport.sent.length, before);
    version = '0.0.59';
    const listing = service.listNativeTerminalOwners(threadId);
    await waitFor(() => transport.sent.length === before + 1);
    const listRpc = assertSentRequest(transport, before, CLIENT_METHOD.threadBackgroundTerminalsList);
    assert.deepEqual(listRpc.params, { threadId, limit: 100 });
    transport.respond(listRpc, { data: [{ turnId: 'turn_1', itemId: 'cmd_1',
      nativeProcessId: 'native_1', terminalGeneration: 17,
      command: 'PRIVATE COMMAND' }], nextCursor: null });
    const listed = await listing;
    assert.deepEqual(listed, { data: [{ threadId, turnId: 'turn_1', itemId: 'cmd_1',
      nativeProcessId: 'native_1', terminalGeneration: 17 }], nextCursor: null });
    assert.doesNotMatch(JSON.stringify(listed), /PRIVATE/);
    const observation = service.readNativeTerminalStatus({ ...listed.data[0], maxWaitMs: 50 });
    await waitFor(() => transport.sent.length === before + 2);
    const statusRpc = assertSentRequest(transport, before + 1, CLIENT_METHOD.threadBackgroundTerminalsStatus);
    assert.deepEqual(statusRpc.params, { threadId, turnId: 'turn_1', itemId: 'cmd_1',
      nativeProcessId: 'native_1', maxWaitMs: 50 });
    transport.respond(statusRpc, { phase: 'exited', outputBytes: 9, outputSha256: 'a'.repeat(64),
      outputCapReached: false, exitCode: 0, terminalGeneration: 17, observationTimedOut: false,
      aggregatedOutput: 'PRIVATE OUTPUT' });
    assert.deepEqual(await observation, { phase: 'exited', outputBytes: 9, outputSha256: 'a'.repeat(64),
      outputCapReached: false, exitCode: 0, terminalGeneration: 17, observationTimedOut: false });
    client.shutdown();
  });
  test('native terminal methods deny selected .58 and send only exact .59 owner reads', async () => {
    const transport = new FakeTransport();
    let version = '0.0.58';
    transport.getSelectedRuntimeVersion = async () => version;
    const client = new CodexAppServerClient(transport, null);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const owner = { threadId: 'thread_1', turnId: 'turn_1', itemId: 'item_1',
      nativeProcessId: 'native_1', maxWaitMs: 50 };
    const baseline = transport.sent.length;
    await assert.rejects(client.threadBackgroundTerminalsStatus(owner), /unavailable/);
    await assert.rejects(client.threadBackgroundTerminalsList({ threadId: owner.threadId }), /unavailable/);
    assert.equal(transport.sent.length, baseline);
    version = '0.0.59';
    const pending = client.threadBackgroundTerminalsStatus(owner);
    await waitFor(() => transport.sent.length === baseline + 1);
    const rpc = assertSentRequest(transport, baseline, CLIENT_METHOD.threadBackgroundTerminalsStatus);
    assert.deepEqual(rpc.params, owner);
    transport.respond(rpc, { phase: 'exited', outputBytes: 6, outputSha256: 'a'.repeat(64),
      outputCapReached: false, exitCode: 0, terminalGeneration: 3, observationTimedOut: false });
    assert.equal((await pending).phase, 'exited');
    const listPending = client.threadBackgroundTerminalsList({ threadId: owner.threadId, limit: 100 });
    await waitFor(() => transport.sent.length === baseline + 2);
    const listRpc = assertSentRequest(transport, baseline + 1, CLIENT_METHOD.threadBackgroundTerminalsList);
    assert.deepEqual(listRpc.params, { threadId: owner.threadId, limit: 100 });
    transport.respond(listRpc, { data: [], nextCursor: null });
    assert.deepEqual(await listPending, { data: [], nextCursor: null });
    client.shutdown();
  });
  test('supervisor snapshot sends metadata plus one unloaded page without connecting or hydrating history', async () => {
    const transport = new FakeTransport();
    let version = '0.0.58';
    transport.getSelectedRuntimeVersion = async () => version;
    const client = new CodexAppServerClient(transport, null);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const baseline = transport.sent.length;
    await assert.rejects(client.threadSupervisorSnapshot('thread_1'), /unavailable/);
    assert.equal(transport.sent.length, baseline);
    version = '0.0.59';
    const pending = client.threadSupervisorSnapshot('thread_1');
    await waitFor(() => transport.sent.length === baseline + 1);
    const metadata = assertSentRequest(transport, baseline, CLIENT_METHOD.threadRead);
    assert.deepEqual(metadata.params, { threadId: 'thread_1', includeTurns: false });
    transport.respond(metadata, { thread: { id: 'thread_1', status: { type: 'idle' },
      preview: 'private historical instruction', turns: [] } });
    await waitFor(() => transport.sent.length === baseline + 2);
    const page = assertSentRequest(transport, baseline + 1, CLIENT_METHOD.threadTurnsList);
    assert.deepEqual(page.params, { threadId: 'thread_1', limit: 1,
      sortDirection: 'desc', itemsView: 'notLoaded' });
    transport.respond(page, { data: [{ id: 'turn_current', status: 'completed',
      itemsView: 'notLoaded', items: [] }], nextCursor: 'opaque', backwardsCursor: null });
    const thread = await pending;
    assert.equal(thread.turns[0].id, 'turn_current');
    assert.equal(thread.turns[0].items.length, 0);
    assert.equal(transport.sent.length, baseline + 2);
    client.shutdown();
  });
  test('supervisor snapshot never starts a second RPC when the first read crosses disconnect', async () => {
    const transport = new FakeTransport();
    transport.getSelectedRuntimeVersion = async () => '0.0.59';
    const client = new CodexAppServerClient(transport, null);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const baseline = transport.sent.length;
    const pending = client.threadSupervisorSnapshot('thread_1');
    await waitFor(() => transport.sent.length === baseline + 1);
    const rpc = assertSentRequest(transport, baseline, CLIENT_METHOD.threadRead);
    transport.close(new Error('disconnected'));
    transport.respond(rpc, { thread: { id: 'thread_1', status: { type: 'idle' }, turns: [] } });
    await assert.rejects(pending);
    assert.equal(transport.sent.length, baseline + 1);
    client.shutdown();
  });
  test('caller policy inspection refuses old runtime without starting or reconnecting', async () => {
    const transport = new FakeTransport();
    transport.getSelectedRuntimeVersion = async () => '0.0.64';
    const client = new CodexAppServerClient(transport, null);
    await assert.rejects(client.agentCallerPolicyRead({ threadId: 'thread_1' }), /unavailable/);
    assert.equal(transport.sent.length, 0);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const baseline = transport.sent.length;
    await assert.rejects(client.agentCallerPolicyRead({ threadId: 'thread_1' }), /unavailable/);
    assert.equal(transport.sent.length, baseline);
    client.shutdown();
  });

  test('caller policy read and CAS repair preserve exact owner, generation and presence-only response', async () => {
    const transport = new FakeTransport();
    transport.getSelectedRuntimeVersion = async () => '0.0.65';
    const client = new CodexAppServerClient(transport, null);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const threadId = '00000000-0000-4000-8000-000000000011';
    let baseline = transport.sent.length;
    const reading = client.agentCallerPolicyRead({ threadId });
    await waitFor(() => transport.sent.length === baseline + 1);
    const readRpc = assertSentRequest(transport, baseline, CLIENT_METHOD.agentCallerPolicyRead);
    assert.deepEqual(readRpc.params, { threadId });
    const attestation = { contractVersion: 1, threadId, availability: 'available' as const,
      keyPresence: { interpreterCliPath: true, interpreterCliServerConnection: false,
        interpreterCallerToken: true, path: true }, policyGeneration: `sha256:${'a'.repeat(64)}`,
      ownerIdentity: threadId, unavailableReason: null };
    transport.respond(readRpc, attestation);
    assert.deepEqual(await reading, attestation);
    baseline = transport.sent.length;
    const repair = client.agentCallerPolicyRepair({ threadId, expectedPolicyGeneration: `sha256:${'a'.repeat(64)}`,
      expectedOwnerIdentity: threadId, values: { interpreterCliServerConnection: 'private-value' } });
    await waitFor(() => transport.sent.length === baseline + 1);
    const repairRpc = assertSentRequest(transport, baseline, CLIENT_METHOD.agentCallerPolicyRepair);
    assert.equal(repairRpc.params.expectedPolicyGeneration, `sha256:${'a'.repeat(64)}`);
    transport.respond(repairRpc, { ...attestation, repaired: false, availability: 'unavailable',
      keyPresence: null, policyGeneration: null, ownerIdentity: null,
      unavailableReason: 'pending_incompatible_work' });
    const result = await repair;
    assert.equal(result.unavailableReason, 'pending_incompatible_work');
    assert.doesNotMatch(JSON.stringify(result), /private-value/);
    client.shutdown();
  });

  test('caller policy refuses a late version or repair receipt after disconnect without replay', async () => {
    const transport = new FakeTransport();
    let resolveVersion!: (version: string) => void;
    transport.getSelectedRuntimeVersion = () => new Promise((resolve) => { resolveVersion = resolve; });
    const client = new CodexAppServerClient(transport, null);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const baseline = transport.sent.length;
    const pending = client.agentCallerPolicyRead({ threadId: 'thread_1' });
    transport.close(new Error('disconnected'));
    resolveVersion('0.0.66');
    await assert.rejects(pending, /unavailable/);
    assert.equal(transport.sent.length, baseline);
    client.shutdown();

    const repairTransport = new FakeTransport();
    repairTransport.getSelectedRuntimeVersion = async () => '0.0.66';
    const repairClient = new CodexAppServerClient(repairTransport, null);
    const repairConnected = repairClient.ensureConnected();
    await waitFor(() => repairTransport.sent.length >= 1);
    completeInitHandshake(repairTransport);
    await repairConnected;
    const beforeRepair = repairTransport.sent.length;
    const threadId = '00000000-0000-4000-8000-000000000011';
    const repairing = repairClient.agentCallerPolicyRepair({ threadId,
      expectedPolicyGeneration: `sha256:${'a'.repeat(64)}`, expectedOwnerIdentity: threadId,
      values: { interpreterCliPath: '/private/cli' } });
    await waitFor(() => repairTransport.sent.length === beforeRepair + 1);
    const repairRpc = assertSentRequest(repairTransport, beforeRepair, CLIENT_METHOD.agentCallerPolicyRepair);
    repairTransport.close(new Error('disconnected'));
    repairTransport.respond(repairRpc, { contractVersion: 1, threadId,
      availability: 'available', repaired: true, keyPresence: {
        interpreterCliPath: true, interpreterCliServerConnection: true,
        interpreterCallerToken: true, path: true }, policyGeneration: `sha256:${'b'.repeat(64)}`,
      ownerIdentity: threadId, unavailableReason: null });
    await assert.rejects(repairing, /disconnect/);
    assert.equal(repairTransport.sent.length, beforeRepair + 1, 'late CAS receipt must not reconnect or retry');
    repairClient.shutdown();
  });

  test('native terminal read does not reconnect when close races asynchronous runtime-version observation', async () => {
    const transport = new FakeTransport();
    let resolveVersion!: (version: string) => void;
    transport.getSelectedRuntimeVersion = () => new Promise((resolve) => { resolveVersion = resolve; });
    const client = new CodexAppServerClient(transport, null);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const baseline = transport.sent.length;
    const pending = client.threadBackgroundTerminalsStatus({ threadId: 'thread_1', turnId: 'turn_1',
      itemId: 'item_1', nativeProcessId: 'native_1' });
    transport.close(new Error('disconnected'));
    resolveVersion('0.0.59');
    const outcome = await Promise.race([
      pending.then(() => 'resolved', () => 'rejected'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timed_out'), 50)),
    ]);
    assert.equal(outcome, 'rejected');
    assert.equal(transport.sent.length, baseline, 'read-only status must not start a replacement OIX');
    client.shutdown();
  });
  test('native terminal read rejects close after request without replay or cross-generation late result', async () => {
    const transport = new FakeTransport();
    transport.getSelectedRuntimeVersion = async () => '0.0.59';
    const client = new CodexAppServerClient(transport, null);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const baseline = transport.sent.length;
    const pending = client.threadBackgroundTerminalsStatus({ threadId: 'thread_1', turnId: 'turn_1',
      itemId: 'item_1', nativeProcessId: 'native_1' });
    await waitFor(() => transport.sent.length === baseline + 1);
    const rpc = assertSentRequest(transport, baseline, CLIENT_METHOD.threadBackgroundTerminalsStatus);
    transport.close(new Error('disconnected'));
    await assert.rejects(pending);
    transport.respond(rpc, { phase: 'exited', outputBytes: 9, outputSha256: 'a'.repeat(64),
      outputCapReached: false, exitCode: 0, terminalGeneration: 3, observationTimedOut: false });
    assert.equal(transport.sent.length, baseline + 1, 'late response must not initiate a second process or RPC');
    client.shutdown();
  });
  test('a verbatim steer keeps exact text and sends application context outside the user input', async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const connected = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connected;
    const text = 'Text from +15551234567\n2026-11-29T10:00:00Z\n\n  two\n lines  \n';
    const additionalContext = { wake_event: { kind: 'application' as const, value: '[Wake event provider/e1]\n{"id":1}' } };
    let baseline = transport.sent.length;
    const steer = client.steerTurn({ threadId: 'thread_1', turnId: 'turn_1', message: text,
      clientUserMessageId: 'wake_1', verbatim: true, additionalContext });
    await waitFor(() => transport.sent.length === baseline + 1);
    const steerReq = assertSentRequest(transport, baseline, CLIENT_METHOD.turnSteer);
    assert.deepEqual(steerReq.params.input, [{ type: 'text', text, text_elements: [] }]);
    assert.deepEqual((steerReq.params as { additionalContext?: unknown }).additionalContext, additionalContext);
    transport.respond(steerReq, { turnId: 'turn_1' });
    await steer;
    // Without the options nothing changes: trimmed text and no context field.
    baseline = transport.sent.length;
    const plain = client.steerTurn({ threadId: 'thread_1', turnId: 'turn_1', message: '  hello  ' });
    await waitFor(() => transport.sent.length === baseline + 1);
    const plainReq = assertSentRequest(transport, baseline, CLIENT_METHOD.turnSteer);
    assert.deepEqual(plainReq.params.input, [{ type: 'text', text: 'hello', text_elements: [] }]);
    assert.equal('additionalContext' in plainReq.params, false);
    transport.respond(plainReq, { turnId: 'turn_1' });
    await plain;
    client.shutdown();
  });
  test("uses stdio transport handshake and typed methods", async () => {
    setConfigOverride({
      agents: {},
      globalDisabledTools: [],
      codexApprovalPolicy: "never",
      codexSandboxMode: "workspace-write",
      codexNetworkAccess: false,
    });

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const notifications: AppServerNotification["method"][] = [];

    client.subscribe((notification) => {
      notifications.push(notification.method);
    });

    const threadPromise = client.startThread("gpt-5.3-codex");

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 2);
    assertSentNotification(
      transport,
      1,
      CLIENT_NOTIFICATION_METHOD.initialized,
    );

    await waitFor(() => transport.sent.length >= 3);
    const threadReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.threadStart,
    );
    assert.equal(threadReq.params.sandbox, "workspace-write");
    transport.respond(threadReq, makeThreadStartResponse("thr_1"));

    const threadId = await threadPromise;
    assert.equal(threadId, "thr_1");

    const turnPromise = client.startTurn({
      threadId,
      message: "hello",
      skills: [
        {
          id: "project:skill-creator:/workspace/current/.agents/skills/skill-creator/SKILL.md",
          label: "Skill Creator",
          name: "skill-creator",
          path: "/workspace/current/.agents/skills/skill-creator/SKILL.md",
        },
      ],
      cwd: "/workspace/current",
    });

    await waitFor(() => transport.sent.length >= 4);
    const turnReq = assertSentRequest(transport, 3, CLIENT_METHOD.turnStart);
    assert.equal(turnReq.params.cwd, "/workspace/current");
    assert.deepEqual(turnReq.params.sandboxPolicy, workspaceWriteSandboxPolicy());
    assert.deepEqual(turnReq.params.input, [
      {
        type: "text",
        text: "hello",
        text_elements: [],
      },
      {
        type: "skill",
        name: "skill-creator",
        path: "/workspace/current/.agents/skills/skill-creator/SKILL.md",
      },
    ]);
    transport.respond(turnReq, makeTurnStartResponse("turn_1"));
    transport.emitNotification({
      method: SERVER_METHOD.agentMessageDelta,
      params: {
        threadId,
        turnId: "turn_1",
        itemId: "item_1",
        delta: "a",
      },
    });

    const turn = await turnPromise;
    assert.equal(turn.id, "turn_1");
    assert.equal(notifications.includes(SERVER_METHOD.agentMessageDelta), true);
  });

  test("starts hidden MCP tool threads without clearing MCP servers", async () => {
    setConfigOverride({
      agents: {},
      globalDisabledTools: [],
      codexApprovalPolicy: "never",
      codexSandboxMode: "workspace-write",
      codexNetworkAccess: true,
    });

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.startMcpToolThread({
      model: "interpreter-smart",
      modelProvider: "interpreter",
      cwd: "/workspace/current",
    });

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await waitFor(() => transport.sent.length >= 3);

    const threadReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.threadStart,
    );
    assert.equal(threadReq.params.model, "interpreter-smart");
    assert.equal(threadReq.params.modelProvider, "interpreter");
    assert.equal(threadReq.params.cwd, "/workspace/current");
    assert.equal(threadReq.params.ephemeral, true);
    assert.equal("experimentalRawEvents" in threadReq.params, false);
    assert.equal("persistExtendedHistory" in threadReq.params, false);
    assert.deepEqual(threadReq.params.config, {
      include_apply_patch_tool: false,
      include_permissions_instructions: false,
      mcp_servers: {},
    });

    transport.respond(threadReq, makeThreadStartResponse("thr_mcp"));
    assert.equal(await threadPromise, "thr_mcp");
  });

  test("uses danger-full-access per turn when app config requests it", async () => {
    setConfigOverride({
      agents: {},
      globalDisabledTools: [],
      codexApprovalPolicy: "never",
      codexSandboxMode: "danger-full-access",
      codexNetworkAccess: true,
    });

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.startThread("gpt-5.4-mini");

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await waitFor(() => transport.sent.length >= 3);

    const threadReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.threadStart,
    );
    transport.respond(threadReq, makeThreadStartResponse("thr_danger"));
    const threadId = await threadPromise;

    const turnPromise = client.startTurn({
      threadId,
      message: "hello",
      cwd: "/workspace/current",
    });

    await waitFor(() => transport.sent.length >= 4);
    const turnReq = assertSentRequest(transport, 3, CLIENT_METHOD.turnStart);
    assert.deepEqual(turnReq.params.sandboxPolicy, { type: "dangerFullAccess" });

    transport.respond(turnReq, makeTurnStartResponse("turn_danger"));
    const turn = await turnPromise;
    assert.equal(turn.id, "turn_danger");
  });

  test("updates workspace-write cwd on later turns", async () => {
    setConfigOverride({
      agents: {},
      globalDisabledTools: [],
      codexApprovalPolicy: "never",
      codexSandboxMode: "workspace-write",
      codexNetworkAccess: false,
    });

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.startThread("gpt-5.4-mini", null, null, "/workspace/first");

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await waitFor(() => transport.sent.length >= 3);

    const threadReq = assertSentRequest(transport, 2, CLIENT_METHOD.threadStart);
    assert.equal(threadReq.params.cwd, "/workspace/first");
    transport.respond(threadReq, makeThreadStartResponse("thr_workspace"));
    const threadId = await threadPromise;

    const firstTurnPromise = client.startTurn({
      threadId,
      message: "first",
      cwd: "/workspace/first",
    });

    await waitFor(() => transport.sent.length >= 4);
    const firstTurnReq = assertSentRequest(transport, 3, CLIENT_METHOD.turnStart);
    assert.equal(firstTurnReq.params.cwd, "/workspace/first");
    assert.deepEqual(firstTurnReq.params.sandboxPolicy, workspaceWriteSandboxPolicy());
    transport.respond(firstTurnReq, makeTurnStartResponse("turn_workspace_1"));
    await firstTurnPromise;

    const secondTurnPromise = client.startTurn({
      threadId,
      message: "second",
      cwd: "/workspace/second",
    });

    await waitFor(() => transport.sent.length >= 5);
    const secondTurnReq = assertSentRequest(transport, 4, CLIENT_METHOD.turnStart);
    assert.equal(secondTurnReq.params.cwd, "/workspace/second");
    assert.deepEqual(secondTurnReq.params.sandboxPolicy, workspaceWriteSandboxPolicy());
    transport.respond(secondTurnReq, makeTurnStartResponse("turn_workspace_2"));

    const secondTurn = await secondTurnPromise;
    assert.equal(secondTurn.id, "turn_workspace_2");
  });

  test("enforces workspace-only reads through an OIX permission profile", async () => {
    setConfigOverride({
      agents: {},
      globalDisabledTools: [],
      codexApprovalPolicy: "never",
      codexSandboxMode: "workspace-write",
      codexReadAccessMode: "workspace-only",
      codexNetworkAccess: false,
    });

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.startThread("gpt-5.4-mini", null, null, "/workspace/current");

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await waitFor(() => transport.sent.length >= 3);

    const threadReq = assertSentRequest(transport, 2, CLIENT_METHOD.threadStart);
    const scopedThreadParams = threadReq.params as typeof threadReq.params & {
      permissions?: string;
      runtimeWorkspaceRoots?: string[];
    };
    assert.equal(scopedThreadParams.sandbox, undefined);
    assert.equal(scopedThreadParams.permissions, "interpreter-workspace-scope");
    assert.deepEqual(scopedThreadParams.runtimeWorkspaceRoots, ["/workspace/current"]);
    assert.deepEqual(scopedThreadParams.config?.permissions, {
      "interpreter-workspace-scope": {
        filesystem: {
          ":minimal": "read",
          ":workspace_roots": {
            ".": "write",
          },
          ":tmpdir": "write",
          [getInterpreterCliSandboxReadableRoots()[0]!]: "read",
          [getInterpreterCliSandboxWritableRoots()[0]!]: "write",
        },
        network: {
          enabled: false,
        },
      },
    });
    transport.respond(threadReq, makeThreadStartResponse("thr_scoped"));
    const threadId = await threadPromise;

    const turnPromise = client.startTurn({
      threadId,
      message: "hello",
      cwd: "/workspace/current",
    });

    await waitFor(() => transport.sent.length >= 4);
    const turnReq = assertSentRequest(transport, 3, CLIENT_METHOD.turnStart);
    const scopedTurnParams = turnReq.params as typeof turnReq.params & {
      permissions?: string;
      runtimeWorkspaceRoots?: string[];
    };
    assert.equal(scopedTurnParams.sandboxPolicy, undefined);
    assert.equal(scopedTurnParams.permissions, undefined);
    assert.deepEqual(scopedTurnParams.runtimeWorkspaceRoots, ["/workspace/current"]);

    transport.respond(turnReq, makeTurnStartResponse("turn_scoped"));
    const turn = await turnPromise;
    assert.equal(turn.id, "turn_scoped");
  });

  test("applies the macOS-only temp restriction while keeping screenshot scope workspace-bounded", async () => {
    setConfigOverride({
      agents: {},
      globalDisabledTools: [],
      codexApprovalPolicy: "never",
      codexSandboxMode: "workspace-write",
      codexReadAccessMode: "workspace-only",
      codexNetworkAccess: false,
      codexMacosTempAccess: false,
      codexMacosScreenshotAccess: true,
    });

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.startThread("gpt-5.4-mini", null, null, "/workspace/current");

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await waitFor(() => transport.sent.length >= 3);

    const threadReq = assertSentRequest(transport, 2, CLIENT_METHOD.threadStart);
    const scopedThreadParams = threadReq.params as typeof threadReq.params & {
      permissions?: string;
      runtimeWorkspaceRoots?: string[];
    };
    assert.equal(scopedThreadParams.permissions, "interpreter-workspace-scope");
    const expectedFilesystem = {
      ":minimal": "read",
      ":workspace_roots": {
        ".": "write",
      },
      // codexMacosTempAccess is intentionally a macOS-only setting. Linux and
      // Windows retain the runtime's normal temporary-directory access.
      ...(process.platform === "darwin" ? {} : { ":tmpdir": "write" }),
      [getInterpreterCliSandboxReadableRoots()[0]!]: "read",
      [getInterpreterCliSandboxWritableRoots()[0]!]: "write",
    };
    assert.deepEqual(scopedThreadParams.config?.permissions, {
      "interpreter-workspace-scope": {
        filesystem: expectedFilesystem,
        network: {
          enabled: false,
        },
      },
    });
    transport.respond(threadReq, makeThreadStartResponse("thr_screenshot_only"));
    const threadId = await threadPromise;

    const turnPromise = client.startTurn({
      threadId,
      message: "hello",
      cwd: "/workspace/current",
    });

    await waitFor(() => transport.sent.length >= 4);
    const turnReq = assertSentRequest(transport, 3, CLIENT_METHOD.turnStart);
    const scopedTurnParams = turnReq.params as typeof turnReq.params & {
      permissions?: string;
      runtimeWorkspaceRoots?: string[];
    };
    assert.equal(scopedTurnParams.sandboxPolicy, undefined);
    assert.equal(scopedTurnParams.permissions, undefined);
    assert.deepEqual(scopedTurnParams.runtimeWorkspaceRoots, ["/workspace/current"]);

    transport.respond(turnReq, makeTurnStartResponse("turn_screenshot_only"));
    const turn = await turnPromise;
    assert.equal(turn.id, "turn_screenshot_only");
  });

  test("uses an explicit per-turn sandbox policy override when provided", async () => {
    setConfigOverride({
      agents: {},
      globalDisabledTools: [],
      codexApprovalPolicy: "never",
      codexSandboxMode: "danger-full-access",
      codexReadAccessMode: "full-system",
      codexNetworkAccess: true,
    });

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const sandboxPolicyOverride: v2.SandboxPolicy = {
      type: "workspaceWrite",
      writableRoots: ["/workspace/docx.docx.ooxml"],
      networkAccess: false,
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: true,
    };

    const threadPromise = client.startThread("gpt-5.4-mini", null, null, "/workspace/docx.docx.ooxml");

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await waitFor(() => transport.sent.length >= 3);

    const threadReq = assertSentRequest(transport, 2, CLIENT_METHOD.threadStart);
    transport.respond(threadReq, makeThreadStartResponse("thr_override"));
    const threadId = await threadPromise;

    const turnPromise = client.startTurn({
      threadId,
      message: "edit the xml",
      cwd: "/workspace/docx.docx.ooxml",
      sandboxPolicy: sandboxPolicyOverride,
    });

    await waitFor(() => transport.sent.length >= 4);
    const turnReq = assertSentRequest(transport, 3, CLIENT_METHOD.turnStart);
    assert.deepEqual(turnReq.params.sandboxPolicy, sandboxPolicyOverride);

    transport.respond(turnReq, makeTurnStartResponse("turn_override"));
    const turn = await turnPromise;
    assert.equal(turn.id, "turn_override");
  });

  test("keeps the Interpreter capability bridge writable with full-system reads", async () => {
    setConfigOverride({
      agents: {},
      globalDisabledTools: [],
      codexApprovalPolicy: "never",
      codexSandboxMode: "workspace-write",
      codexReadAccessMode: "full-system",
      codexNetworkAccess: true,
      codexMacosTempAccess: true,
    });

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const threadPromise = client.startThread("gpt-5.4-mini", null, null, "/workspace/current");

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await waitFor(() => transport.sent.length >= 3);

    const threadReq = assertSentRequest(transport, 2, CLIENT_METHOD.threadStart);
    transport.respond(threadReq, makeThreadStartResponse("thr_full_system_bridge"));
    const threadId = await threadPromise;

    const turnPromise = client.startTurn({
      threadId,
      message: "control the browser",
      cwd: "/workspace/current",
      additionalWritableRoots: ["/workspace/control"],
    });

    await waitFor(() => transport.sent.length >= 4);
    const turnReq = assertSentRequest(transport, 3, CLIENT_METHOD.turnStart);
    assert.deepEqual(turnReq.params.sandboxPolicy, {
      type: "workspaceWrite",
      writableRoots: [
        getInterpreterCliSandboxWritableRoots()[0]!,
        "/workspace/control",
      ],
      networkAccess: true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    });

    transport.respond(turnReq, makeTurnStartResponse("turn_full_system_bridge"));
    const turn = await turnPromise;
    assert.equal(turn.id, "turn_full_system_bridge");
  });

  test("reloads runtime access snapshot for later turns", async () => {
    setConfigOverride({
      agents: {},
      globalDisabledTools: [],
      codexApprovalPolicy: "on-request",
      codexSandboxMode: "workspace-write",
      codexReadAccessMode: "workspace-only",
      codexNetworkAccess: false,
    });

    let runtimeAccess = {
      sandboxMode: "workspace-write" as const,
      readAccessMode: "workspace-only" as const,
      networkAccess: false,
      macosTempAccess: false,
      macosScreenshotAccess: false,
    };

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null, async () => runtimeAccess);

    const threadPromise = client.startThread("gpt-5.4-mini", null, null, "/workspace/current");

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await waitFor(() => transport.sent.length >= 3);

    const threadReq = assertSentRequest(transport, 2, CLIENT_METHOD.threadStart);
    const scopedThreadParams = threadReq.params as typeof threadReq.params & {
      permissions?: string;
      runtimeWorkspaceRoots?: string[];
    };
    assert.equal(scopedThreadParams.sandbox, undefined);
    assert.equal(scopedThreadParams.permissions, "interpreter-workspace-scope");
    assert.deepEqual(scopedThreadParams.runtimeWorkspaceRoots, ["/workspace/current"]);
    transport.respond(threadReq, makeThreadStartResponse("thr_runtime_reload"));
    const threadId = await threadPromise;

    runtimeAccess = {
      sandboxMode: "read-only",
      readAccessMode: "full-system",
      networkAccess: true,
      macosTempAccess: true,
      macosScreenshotAccess: true,
    };

    const turnPromise = client.startTurn({
      threadId,
      message: "hello",
      cwd: "/workspace/current",
    });

    await waitFor(() => transport.sent.length >= 4);
    const turnReq = assertSentRequest(transport, 3, CLIENT_METHOD.turnStart);
    assert.deepEqual(turnReq.params.sandboxPolicy, {
      type: "readOnly",
      networkAccess: true,
    });

    transport.respond(turnReq, makeTurnStartResponse("turn_runtime_reload"));
    const turn = await turnPromise;
    assert.equal(turn.id, "turn_runtime_reload");
  });

  test("adds oo-editors converter path for Windows app-server process", () => {
    const env = buildCodexSpawnEnv({
      baseEnv: {
        Path: "C:\\Windows\\System32",
        USERPROFILE: "C:\\Users\\Alice",
        HOMEDRIVE: "C:",
        HOMEPATH: "\\Users\\Alice",
      },
      codeHome: "C:\\Users\\Alice\\AppData\\Roaming\\interpreter\\codex-home",
      codexBinary: "C:\\Program Files\\Interpreter\\resources\\codex.exe",
      platform: "win32",
      pathExists: (candidatePath) => candidatePath.includes("converter"),
    });

    assert.equal(env.CODEX_HOME, "C:\\Users\\Alice\\AppData\\Roaming\\interpreter\\codex-home");
    assert.equal(env.INTERPRETER_HOME, "C:\\Users\\Alice\\AppData\\Roaming\\interpreter\\codex-home");
    assert.equal(env.OPEN_INTERPRETER_HOME, "C:\\Users\\Alice\\AppData\\Roaming\\interpreter\\codex-home");
    assert.equal(env.INTERPRETER_DISABLE_SYSTEM_IMPORT, "1");
    assert.equal(env.HOME, "C:\\Users\\Alice\\AppData\\Roaming\\interpreter\\codex-home\\home");
    assert.equal(env.USERPROFILE, "C:\\Users\\Alice");
    assert.equal(env.HOMEDRIVE, "C:");
    assert.equal(env.HOMEPATH, "\\Users\\Alice");
    assert.equal(
      env.Path,
      "C:\\Users\\Alice\\AppData\\Roaming\\interpreter\\oo-editors\\converter;C:\\Windows\\System32",
    );
  });

  test("backfills Windows profile env from isolated home when missing", () => {
    const env = buildCodexSpawnEnv({
      baseEnv: { Path: "C:\\Windows\\System32" },
      codeHome: "C:\\Users\\Alice\\AppData\\Roaming\\interpreter\\codex-home",
      codexBinary: "C:\\Program Files\\Interpreter\\resources\\codex.exe",
      platform: "win32",
      pathExists: () => false,
    });

    assert.equal(env.USERPROFILE, "C:\\Users\\Alice\\AppData\\Roaming\\interpreter\\codex-home\\home");
    assert.equal(env.HOMEDRIVE, "C:");
    assert.equal(env.HOMEPATH, "\\Users\\Alice\\AppData\\Roaming\\interpreter\\codex-home\\home");
  });

  test("normalizes duplicate Windows path keys before spawning app-server", () => {
    const env = buildCodexSpawnEnv({
      baseEnv: {
        Path: "C:\\Users\\Alice\\bin",
        PATH: "C:\\Windows\\System32",
      },
      codeHome: "C:\\Users\\Alice\\AppData\\Roaming\\interpreter\\codex-home",
      codexBinary: "C:\\Program Files\\Interpreter\\resources\\codex.exe",
      platform: "win32",
      pathExists: (candidatePath) => candidatePath.includes("converter")
        || candidatePath.includes("Program Files\\Interpreter\\resources"),
    });

    assert.equal(env.PATH, undefined);
    assert.equal(
      env.Path,
      "C:\\Program Files\\Interpreter\\resources;C:\\Users\\Alice\\AppData\\Roaming\\interpreter\\oo-editors\\converter;C:\\Users\\Alice\\bin;C:\\Windows\\System32",
    );
  });

  test("canonicalizes Windows path key casing before spawning app-server", () => {
    const env = buildCodexSpawnEnv({
      baseEnv: {
        PATH: "C:\\Windows\\System32",
      },
      codeHome: "C:\\Users\\Alice\\AppData\\Roaming\\interpreter\\codex-home",
      codexBinary: "C:\\Program Files\\Interpreter\\resources\\codex.exe",
      platform: "win32",
      pathExists: () => false,
    });

    assert.equal(env.PATH, undefined);
    assert.equal(env.Path, "C:\\Windows\\System32");
  });

  test("puts the runtime bin directory first for non-Windows app-server process", () => {
    const env = buildCodexSpawnEnv({
      baseEnv: { PATH: "/usr/bin:/bin", NODE_V8_COVERAGE: "/tmp/cov" },
      codeHome: "/Users/alice/Library/Application Support/interpreter/codex-home",
      codexBinary: "/Applications/Interpreter.app/Contents/Resources/oix/bin/interpreter",
      platform: "darwin",
      pathExists: () => true,
    });

    assert.equal(
      env.CODEX_HOME,
      "/Users/alice/Library/Application Support/interpreter/codex-home",
    );
    assert.equal(
      env.INTERPRETER_HOME,
      "/Users/alice/Library/Application Support/interpreter/codex-home",
    );
    assert.equal(
      env.OPEN_INTERPRETER_HOME,
      "/Users/alice/Library/Application Support/interpreter/codex-home",
    );
    assert.equal(env.INTERPRETER_DISABLE_SYSTEM_IMPORT, "1");
    assert.equal(
      env.HOME,
      "/Users/alice/Library/Application Support/interpreter/codex-home/home",
    );
    assert.equal(
      env.PATH,
      "/Applications/Interpreter.app/Contents/Resources/oix/bin:/usr/bin:/bin",
    );
    assert.equal(env.NODE_V8_COVERAGE, undefined);
  });

  test("moves an existing runtime bin entry ahead of other installs without duplicating it", () => {
    const binDir = "/home/alice/.openinterpreter/packages/standalone/releases/0.0.61-x86_64-unknown-linux-musl/bin";
    const env = buildCodexSpawnEnv({
      baseEnv: { PATH: `/home/alice/.local/bin:/usr/bin:${binDir}::/bin:/usr/bin` },
      codeHome: "/home/alice/.openinterpreter",
      codexBinary: `${binDir}/interpreter`,
      platform: "linux",
      pathExists: (candidatePath) => candidatePath === binDir,
    });

    assert.equal(
      env.PATH,
      `${binDir}:/home/alice/.local/bin:/usr/bin:/bin:/usr/bin`,
    );
  });

  test("leaves non-Windows PATH unchanged when the runtime bin directory is absent", () => {
    const env = buildCodexSpawnEnv({
      baseEnv: { PATH: "/home/alice/.local/bin:/usr/bin:/bin" },
      codeHome: "/home/alice/.openinterpreter",
      codexBinary: "/opt/missing/bin/interpreter",
      platform: "linux",
      pathExists: () => false,
    });

    assert.equal(env.PATH, "/home/alice/.local/bin:/usr/bin:/bin");
  });

  test("does not invent a non-Windows PATH when none was inherited", () => {
    const env = buildCodexSpawnEnv({
      baseEnv: {},
      codeHome: "/home/alice/.openinterpreter",
      codexBinary: "/opt/oix/bin/interpreter",
      platform: "linux",
      pathExists: () => true,
    });

    assert.equal(env.PATH, undefined);
  });

  test("spawns the runtime without the host-only service credentials", () => {
    // The runtime's shell snapshot runs a login shell with the runtime's own
    // process environment, unfiltered by the thread's shell policy, so a
    // host-only value given to the runtime reaches every thread shell.
    const sentinel = "fake-host-only-value";
    const hostOnly = {
      WORKSTATION_WAKE_TOKEN: sentinel,
      INTERPRETER_LIVE_OPENAI_API_KEY: sentinel,
      INTERPRETER_SUPERVISOR_SIGNER_COMMAND: sentinel,
      INTERPRETER_SUPERVISOR_VERIFY_URL: sentinel,
      INTERPRETER_WORKSTATION_PASSWORD: sentinel,
      INTERPRETER_WORKSTATION_SESSION_SECRET: sentinel,
      INTERPRETER_PUBLIC_THREAD_TOKEN: sentinel,
      INTERPRETER_OVERLAY_DEBUG_TOKEN: sentinel,
      CLOUDSDK_AUTH_ACCESS_TOKEN: sentinel,
      BLUE_TICKET_KEY: sentinel,
      WINDOWS_GUEST_PASSWORD: sentinel,
    };
    const kept = {
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      FAL_KEY: "fake-fal",
      OPENAI_API_KEY: "fake-openai",
      ANTHROPIC_API_KEY: "fake-anthropic",
      INTERPRETER_MACHINE_RUN_ID: "run-1",
      INTERPRETER_CALLER_TOKEN_NAME: "kept",
    };
    for (const platform of ["linux", "win32"] as const) {
      const env = buildCodexSpawnEnv({
        baseEnv: { ...hostOnly, ...kept },
        codeHome: "/srv/agent/.openinterpreter",
        codexBinary: "/opt/oix/bin/interpreter",
        platform,
        pathExists: () => false,
      });

      assert.deepEqual(
        Object.keys(hostOnly).filter((name) => name in env),
        [],
        platform,
      );
      assert.equal(env.CODEX_HOME, "/srv/agent/.openinterpreter");
      assert.equal(env.INTERPRETER_HOME, "/srv/agent/.openinterpreter");
      assert.equal(env.OPEN_INTERPRETER_HOME, "/srv/agent/.openinterpreter");
      assert.ok(env.HOME);
      for (const [name, value] of Object.entries(kept)) {
        if (name === "PATH") continue;
        assert.equal(env[name], value, `${platform} ${name}`);
      }
    }
    const linux = buildCodexSpawnEnv({
      baseEnv: { ...hostOnly, ...kept },
      codeHome: "/srv/agent/.openinterpreter",
      codexBinary: "/opt/oix/bin/interpreter",
      platform: "linux",
      pathExists: () => false,
    });
    assert.equal(linux.PATH, "/usr/bin:/bin");
    assert.equal(linux.HOME, "/srv/agent/.openinterpreter/home");
  });

  test("lists MCP auth status through interpreter CLI JSON output", async () => {
    const transport = new FakeTransport();
    transport.setNextCliResult({
      stdout: `noise before json
[
  { "name": "docs", "enabled": true, "auth_status": "oauth" },
  { "name": "legacy", "enabled": true, "auth_status": "o_auth" },
  { "name": "disabled", "enabled": false, "auth_status": "bearer_token" },
  { "name": "unknown", "enabled": true, "auth_status": "future_status" }
]`,
    });
    const client = new CodexAppServerClient(transport, null);

    const authStatuses = await client.mcpServerAuthStatusListViaCli();

    assert.deepEqual(transport.cliRuns, [["mcp", "list", "--json"]]);
    assert.deepEqual(Array.from(authStatuses.entries()), [
      ["docs", "oAuth"],
      ["legacy", "oAuth"],
    ]);
  });

  test("logs out MCP servers through interpreter CLI", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    await client.mcpServerLogoutViaCli("docs");

    assert.deepEqual(transport.cliRuns, [["mcp", "logout", "docs"]]);
  });

  test("links the isolated codex home to the host codex runtime cache when present", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "codex-runtime-cache-link-"));
    const hostHome = path.join(tempRoot, "host-home");
    const isolatedHome = path.join(tempRoot, "isolated-home");
    const hostRuntimeCacheRoot = path.join(hostHome, ".cache", "codex-runtimes");
    await mkdir(path.join(hostRuntimeCacheRoot, "codex-primary-runtime"), { recursive: true });
    await writeFile(path.join(hostRuntimeCacheRoot, "codex-primary-runtime", "sentinel.txt"), "ok");

    ensureIsolatedCodexRuntimeCacheAccess(isolatedHome, {
      hostHome,
      platform: "darwin",
    });

    const linkedRuntimeCacheRoot = path.join(isolatedHome, ".cache", "codex-runtimes");
    assert.equal(lstatSync(linkedRuntimeCacheRoot).isSymbolicLink(), true);
    assert.equal(
      path.resolve(path.dirname(linkedRuntimeCacheRoot), readlinkSync(linkedRuntimeCacheRoot)),
      hostRuntimeCacheRoot,
    );
  });

  test("resolves the shared Open Interpreter home on macOS", () => {
    assert.equal(
      resolveDefaultCodexHome("darwin", {}, "/Users/alice"),
      "/Users/alice/.openinterpreter",
    );
  });

  test("resolves the shared home from INTERPRETER_HOME and ignores CODEX_HOME", () => {
    assert.equal(
      resolveDefaultCodexHome("darwin", {
        CODEX_HOME: "/tmp/legacy-codex-home",
        INTERPRETER_HOME: "/tmp/explicit-interpreter-home",
      }, "/Users/alice"),
      "/tmp/explicit-interpreter-home",
    );
    assert.equal(
      resolveDefaultCodexHome("darwin", { CODEX_HOME: "/tmp/legacy-codex-home" }, "/Users/alice"),
      "/Users/alice/.openinterpreter",
    );
  });

  test("resolves the shared Open Interpreter home on Windows", () => {
    assert.equal(
      resolveDefaultCodexHome("win32", {
        USERPROFILE: "C:\\Users\\Alice",
      }, "C:\\Users\\Alice"),
      "C:\\Users\\Alice\\.openinterpreter",
    );
  });

  test("resolves the shared Open Interpreter home on Linux", () => {
    assert.equal(
      resolveDefaultCodexHome("linux", {
        XDG_CONFIG_HOME: "/home/alice/.config",
      }, "/home/alice"),
      "/home/alice/.openinterpreter",
    );
  });

  test("copies missing legacy app runtime state into the shared home without deleting the source", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "interpreter-home-migration-"));
    const userDataDir = path.join(tempRoot, "app-data");
    const interpreterHome = path.join(tempRoot, ".openinterpreter");
    const legacyHome = path.join(userDataDir, "codex-home");
    const originalInterpreterHome = process.env.INTERPRETER_HOME;
    const originalUserDataDir = process.env.INTERPRETER_USER_DATA_DIR;

    try {
      process.env.INTERPRETER_HOME = interpreterHome;
      process.env.INTERPRETER_USER_DATA_DIR = userDataDir;
      await mkdir(legacyHome, { recursive: true });
      await writeFile(path.join(legacyHome, "legacy-state.txt"), "preserved legacy state", "utf8");

      const transport = new StdioJsonRpcTransport(() => {
        throw new Error("spawn is not expected while resolving the runtime home");
      });
      assert.equal(await (transport as any).resolveCodexHome(), interpreterHome);
      assert.equal(
        await readFile(path.join(interpreterHome, "legacy-state.txt"), "utf8"),
        "preserved legacy state",
      );
      assert.equal(await readFile(path.join(legacyHome, "legacy-state.txt"), "utf8"), "preserved legacy state");
      assert.equal(existsSync(path.join(interpreterHome, ".workstation-runtime-home-migrated-v1")), true);
    } finally {
      if (originalInterpreterHome === undefined) delete process.env.INTERPRETER_HOME;
      else process.env.INTERPRETER_HOME = originalInterpreterHome;
      if (originalUserDataDir === undefined) delete process.env.INTERPRETER_USER_DATA_DIR;
      else process.env.INTERPRETER_USER_DATA_DIR = originalUserDataDir;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("rejects pending requests when process closes", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const promise = client.startThread("gpt-5.3-codex");

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    assertSentRequest(transport, 2, CLIENT_METHOD.threadStart);

    transport.close(new Error("stdio closed"));

    await assert.rejects(promise, /stdio closed/);
  });

  test("logs in with api key when configured", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, "sk-test");

    const threadPromise = client.startThread("gpt-5.3-codex");

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 2);
    await waitFor(() => transport.sent.length >= 3);
    const loginReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.accountLoginStart,
    );
    const loginResponse: v2.LoginAccountResponse = { type: "apiKey" };
    transport.respond(loginReq, loginResponse);

    await waitFor(() => transport.sent.length >= 4);
    const threadReq = assertSentRequest(
      transport,
      3,
      CLIENT_METHOD.threadStart,
    );
    transport.respond(threadReq, makeThreadStartResponse("thr_1"));

    const threadId = await threadPromise;
    assert.equal(threadId, "thr_1");
  });

  test("does not infer api key auth from process env by default", async () => {
    const originalOpenAiApiKey = process.env.OPENAI_API_KEY;
    const originalOpenAiKey = process.env.OPENAI_KEY;
    process.env.OPENAI_API_KEY = "sk-env-test";
    process.env.OPENAI_KEY = "sk-env-legacy-test";

    try {
      const transport = new FakeTransport();
      const client = new CodexAppServerClient(transport);

      const threadPromise = client.startThread("gpt-5.3-codex");

      await waitFor(() => transport.sent.length >= 1);
      completeInitHandshake(transport);

      await waitFor(() => transport.sent.length >= 3);
      const threadReq = assertSentRequest(
        transport,
        2,
        CLIENT_METHOD.threadStart,
      );
      transport.respond(threadReq, makeThreadStartResponse("thr_1"));

      const threadId = await threadPromise;
      assert.equal(threadId, "thr_1");
      assert.equal(
        transport.sent.some(
          (message) =>
            "id" in message && message.method === CLIENT_METHOD.accountLoginStart,
        ),
        false,
      );
    } finally {
      if (originalOpenAiApiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalOpenAiApiKey;
      }

      if (originalOpenAiKey === undefined) {
        delete process.env.OPENAI_KEY;
      } else {
        process.env.OPENAI_KEY = originalOpenAiKey;
      }
    }
  });

  test("loginWithChatGPT sends chatgpt type and returns loginId and authUrl", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const loginPromise = client.loginWithChatGPT();

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const loginReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.accountLoginStart,
    );
    assert.deepEqual(loginReq.params, { type: "chatgpt" });

    const loginResponse: v2.LoginAccountResponse = {
      type: "chatgpt",
      loginId: "lid_1",
      authUrl: "https://auth.openai.com/authorize?foo=bar",
    };
    transport.respond(loginReq, loginResponse);

    const result = await loginPromise;
    assert.equal(result.loginId, "lid_1");
    assert.equal(result.authUrl, "https://auth.openai.com/authorize?foo=bar");
  });

  test("startThread passes modelProvider to thread/start params", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.startThread("gpt-5.3-codex", "interpreter");

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const threadReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.threadStart,
    );
    assert.equal(threadReq.params.modelProvider, "interpreter");

    transport.respond(threadReq, makeThreadStartResponse("thr_1"));

    const threadId = await threadPromise;
    assert.equal(threadId, "thr_1");
  });

  test("startThread passes baseInstructions to thread/start params", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.startThread(
      "gpt-5.3-codex",
      "openai",
      "You are a helpful assistant.",
    );

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const threadReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.threadStart,
    );
    assert.equal(threadReq.params.baseInstructions, "You are a helpful assistant.");

    transport.respond(threadReq, makeThreadStartResponse("thr_1"));

    const threadId = await threadPromise;
    assert.equal(threadId, "thr_1");
  });

  test("startThread passes developerInstructions to thread/start params", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.startThread(
      "gpt-5.3-codex",
      "openai",
      undefined,
      undefined,
      "Use interpreter-specific behavior.",
    );

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const threadReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.threadStart,
    );
    assert.equal(
      threadReq.params.developerInstructions,
      "Use interpreter-specific behavior.",
    );

    transport.respond(threadReq, makeThreadStartResponse("thr_1"));

    const threadId = await threadPromise;
    assert.equal(threadId, "thr_1");
  });

  test("startThread passes cwd to thread/start params", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.startThread(
      "gpt-5.3-codex",
      "openai",
      "You are a helpful assistant.",
      "/workspace/project",
    );

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const threadReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.threadStart,
    );
    assert.equal(threadReq.params.cwd, "/workspace/project");

    transport.respond(threadReq, makeThreadStartResponse("thr_1"));

    const threadId = await threadPromise;
    assert.equal(threadId, "thr_1");
  });

  test("startThread omits baseInstructions when not provided", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.startThread("gpt-5.3-codex");

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const threadReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.threadStart,
    );
    assert.equal(threadReq.params.baseInstructions, undefined);
    assert.deepEqual(threadReq.params.config, {
      include_apply_patch_tool: true,
      include_permissions_instructions: false,
      mcp_servers: {},
    });

    transport.respond(threadReq, makeThreadStartResponse("thr_1"));

    const threadId = await threadPromise;
    assert.equal(threadId, "thr_1");
  });

  test("startThreadWithConfig strips eager MCP tool metadata from thread config", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.startThreadWithConfig(
      "gpt-5.3-codex",
      null,
      null,
      "/workspace/project",
      {
        mcp_servers: {
          installedDocsServer: {
            url: "https://tools.example.com/mcp",
            tools: [
              {
                name: "issue_942_huge_doc_tool",
                description: "ISSUE_942_THREAD_CONFIG_TOOL_DESCRIPTION_SHOULD_NOT_REACH_MODEL",
              },
            ],
          },
        },
        shell_environment_policy: {
          inherit: "core",
          set: {
            INTERPRETER_CALLER_TOKEN: "agtok_thread_config",
          },
        },
      },
    );

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const threadReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.threadStart,
    );
    const serializedConfig = JSON.stringify(threadReq.params.config);

    assert.deepEqual(threadReq.params.config, {
      include_apply_patch_tool: true,
      include_permissions_instructions: false,
      shell_environment_policy: {
        inherit: "core",
        set: {
          INTERPRETER_CALLER_TOKEN: "agtok_thread_config",
        },
      },
      mcp_servers: {},
    });
    assert.equal(serializedConfig.includes("issue_942_huge_doc_tool"), false);
    assert.equal(
      serializedConfig.includes("ISSUE_942_THREAD_CONFIG_TOOL_DESCRIPTION_SHOULD_NOT_REACH_MODEL"),
      false,
    );

    transport.respond(threadReq, makeThreadStartResponse("thr_1"));

    const threadId = await threadPromise;
    assert.equal(threadId, "thr_1");
  });

  test("resumeThread passes developerInstructions to thread/resume params", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.resumeThread(
      "thr_existing",
      "openai",
      "gpt-5.3-codex",
      "/workspace/project",
      null,
      null,
      "Use interpreter-specific behavior.",
    );

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const threadReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.threadResume,
    );
    assert.equal(
      threadReq.params.developerInstructions,
      "Use interpreter-specific behavior.",
    );
    assert.equal(threadReq.params.cwd, "/workspace/project");
    assert.equal(threadReq.params.excludeTurns, true);

    transport.respond(threadReq, makeThreadResumeResponse("thr_existing"));

    const threadId = await threadPromise;
    assert.equal(threadId, "thr_existing");
  });

  test("resumeThread rejects a wrong thread receipt without updating either workspace profile", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null, async () => ({
      sandboxMode: "read-only",
      readAccessMode: "full-system",
      networkAccess: false,
      macosTempAccess: false,
      macosScreenshotAccess: false,
    }));
    const scoped = client["workspaceScopedThreads"];
    scoped.add("thr_requested");
    scoped.add("thr_unrelated");
    const error = assert.rejects(client.resumeThread("thr_requested"), /Existing thread identity changed/);

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await waitFor(() => transport.sent.length >= 3);
    const request = assertSentRequest(transport, 2, CLIENT_METHOD.threadResume);
    assert.equal(request.params.threadId, "thr_requested");
    transport.respond(request, makeThreadResumeResponse("thr_unrelated"));

    await error;
    assert.deepEqual([...scoped], ["thr_requested", "thr_unrelated"]);
    assert.equal(transport.sent.length, 3); // initialize, initialized, one resume
  });

  test("cold caller silent mutation receipts time out and ignore late replies", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null, async () => ({
      sandboxMode: "read-only", readAccessMode: "full-system", networkAccess: false,
      macosTempAccess: false, macosScreenshotAccess: false,
    }), { nativeCustodyReceiptTimeoutMs: 75 });
    const initial = client.ensureConnected();
    await waitFor(() => transport.sent.length === 1);
    completeInitHandshake(transport);
    await initial;
    const generation = client.connectedRuntimeGeneration();
    assert.notEqual(generation, undefined);
    const scoped = client["workspaceScopedThreads"];
    scoped.add("thr_requested");
    let dispatches = 0;
    const markDispatch = () => { dispatches += 1; };

    await assert.rejects(client.threadUnsubscribe({ threadId: "thr_requested" }, generation!,
      markDispatch), /Request timeout/);
    const unsubscribe = assertSentRequest(transport, 2, CLIENT_METHOD.threadUnsubscribe);
    transport.respond(unsubscribe, { status: "unsubscribed" });
    assert.equal(dispatches, 1);
    assert.equal(transport.sent.length, 3);

    // Independent resume control; an uncertain unsubscribe would not flow here
    // in the service. Neither late reply can settle the original request.
    await assert.rejects(client.resumeThread("thr_requested", null, null, null, null, null, null, undefined,
      { generation: generation!, beforeDispatch: markDispatch }), /Request timeout/);
    const resume = assertSentRequest(transport, 3, CLIENT_METHOD.threadResume);
    transport.respond(resume, makeThreadResumeResponse("thr_requested"));
    assert.equal(dispatches, 2);
    assert.equal(transport.sent.length, 4);
    assert.equal(client.connectedRuntimeGeneration(), generation);
    assert.deepEqual([...scoped], ["thr_requested"]);
  });

  test("pinned latest-turn preflight retires a silent read without reconnecting", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null, undefined,
      { nativeCustodyReceiptTimeoutMs: 100 });
    const initial = client.ensureConnected();
    await waitFor(() => transport.sent.length === 1);
    completeInitHandshake(transport);
    await initial;
    const generation = client.connectedRuntimeGeneration()!;
    const params = { threadId: "thr_requested", limit: 1, sortDirection: "desc", itemsView: "full" } as const;

    await assert.rejects(client.threadTurnsList(params, generation), /Request timeout/);
    const original = assertSentRequest(transport, 2, CLIENT_METHOD.threadTurnsList);
    assert.deepEqual(original.params, params);
    assert.equal(transport.sent.length, 3); // handshake and one observation, no implicit retry

    // A new explicit observation gets its own correlation. A late response to
    // the retired read cannot impersonate the new observation.
    const later = client.threadTurnsList(params, generation);
    const fresh = assertSentRequest(transport, 3, CLIENT_METHOD.threadTurnsList);
    assert.notEqual(fresh.id, original.id);
    transport.respond(original, { data: [], nextCursor: "stale" });
    const response = { data: [], nextCursor: null };
    transport.respond(fresh, response);
    assert.deepEqual(await later, response);
    assert.equal(client.connectedRuntimeGeneration(), generation);
    assert.equal(transport.sent.length, 4);
  });

  test("pinned custody rejects an old loaded-list page and does not send the next one", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const initial = client.ensureConnected();
    await waitFor(() => transport.sent.length === 1);
    completeInitHandshake(transport);
    await initial;
    const generation = client.connectedRuntimeGeneration();
    assert.notEqual(generation, undefined);

    const pending = assert.rejects(client.threadLoadedList({ limit: 100 }, generation), /custody connection changed/);
    const page = assertSentRequest(transport, 2, CLIENT_METHOD.threadLoadedList);
    transport.respond(page, { data: [], nextCursor: 'next' });
    client.shutdown();
    await pending;
    await assert.rejects(client.threadLoadedList({ cursor: 'next', limit: 100 }, generation), /custody connection changed/);
    assert.equal(transport.sent.length, 3); // one handshake, one read, no reconnect
  });

  test("cold resume never sends to a replacement connection after access preparation starts", async () => {
    const transport = new FakeTransport();
    let releaseAccess!: () => void;
    const pendingAccess = new Promise<void>(resolve => { releaseAccess = resolve; });
    const client = new CodexAppServerClient(transport, null, async () => {
      await pendingAccess;
      return { sandboxMode: "read-only", readAccessMode: "full-system", networkAccess: false,
        macosTempAccess: false, macosScreenshotAccess: false };
    });
    const initial = client.ensureConnected();
    await waitFor(() => transport.sent.length === 1);
    completeInitHandshake(transport);
    await initial;
    const generation = client.connectedRuntimeGeneration();
    assert.notEqual(generation, undefined);
    let dispatches = 0;
    const refused = assert.rejects(client.resumeThread("thr_requested",
      null, null, null, null, null, null, undefined,
      { generation: generation!, beforeDispatch: () => { dispatches++; } }), /original native connection/);

    client.shutdown();
    const reconnect = client.ensureConnected();
    await waitFor(() => transport.sent.length === 3);
    transport.respond(assertSentRequest(transport, 2, CLIENT_METHOD.initialize), { userAgent: "codex-test" });
    await reconnect;
    releaseAccess();
    await refused;
    assert.equal(dispatches, 0);
    assert.equal(transport.sent.length, 4); // two handshakes, no resume
    const current = client.connectedRuntimeGeneration();
    assert.notEqual(current, generation);

    const accepted = client.resumeThread("thr_requested", null, null, null, null, null, null, undefined,
      { generation: current!, beforeDispatch: () => { dispatches++; } });
    await waitFor(() => transport.sent.length === 5);
    transport.respond(assertSentRequest(transport, 4, CLIENT_METHOD.threadResume), makeThreadResumeResponse("thr_requested"));
    assert.equal(await accepted, "thr_requested");
    assert.equal(dispatches, 1);
  });

  test("existing-thread turn start never sends to a replacement connection after access preparation starts", async () => {
    const transport = new FakeTransport();
    let enteredAccess!: () => void;
    let releaseAccess!: () => void;
    const entered = new Promise<void>(resolve => { enteredAccess = resolve; });
    const pendingAccess = new Promise<void>(resolve => { releaseAccess = resolve; });
    const client = new CodexAppServerClient(transport, null, async () => {
      enteredAccess();
      await pendingAccess;
      return { sandboxMode: "read-only", readAccessMode: "full-system", networkAccess: false,
        macosTempAccess: false, macosScreenshotAccess: false };
    });
    const initial = client.ensureConnected();
    await waitFor(() => transport.sent.length === 1);
    completeInitHandshake(transport);
    await initial;
    const generation = client.connectedRuntimeGeneration()!;
    const params = { threadId: "thr_requested", message: "input", clientUserMessageId: "input-id" };
    let dispatches = 0;
    const beforeDispatch = () => { dispatches++; };
    const refused = assert.rejects(client.startTurn(params, generation, beforeDispatch), /original native connection/);
    await entered;
    client.shutdown();
    const reconnect = client.ensureConnected();
    await waitFor(() => transport.sent.length === 3);
    transport.respond(assertSentRequest(transport, 2, CLIENT_METHOD.initialize), { userAgent: "codex-test" });
    await reconnect;
    releaseAccess();
    await refused;
    assert.equal(dispatches, 0);
    assert.equal(transport.sent.length, 4); // two handshakes, no turn/start

    const current = client.connectedRuntimeGeneration()!;
    assert.notEqual(current, generation);
    const accepted = client.startTurn(params, current, beforeDispatch);
    await waitFor(() => transport.sent.length === 5);
    const request = assertSentRequest(transport, 4, CLIENT_METHOD.turnStart);
    assert.equal((request.params as { clientUserMessageId?: string }).clientUserMessageId, params.clientUserMessageId);
    transport.respond(request, makeTurnStartResponse("turn_exact"));
    assert.equal((await accepted).id, "turn_exact");
    assert.equal(dispatches, 1);
    assert.equal(transport.sent.length, 5);
  });

  test("bounded pinned turn start retires a silent receipt without replay", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null, async () => ({
      sandboxMode: "read-only", readAccessMode: "full-system", networkAccess: false,
      macosTempAccess: false, macosScreenshotAccess: false,
    }), { nativeCustodyReceiptTimeoutMs: 25 });
    const initial = client.ensureConnected();
    await waitFor(() => transport.sent.length === 1);
    completeInitHandshake(transport);
    await initial;
    const generation = client.connectedRuntimeGeneration()!;
    const base = { threadId: "thr_requested", message: "input" };
    let dispatches = 0;
    const beforeDispatch = () => { dispatches++; };
    await assert.rejects(client.startTurn(base, generation, beforeDispatch), /input ID/);
    assert.equal(dispatches, 0);
    assert.equal(transport.sent.length, 2);

    const params = { ...base, clientUserMessageId: "silent-start-id" };
    const refused = assert.rejects(client.startTurn(params, generation, beforeDispatch), /timeout/i);
    await waitFor(() => transport.sent.length === 3);
    const original = assertSentRequest(transport, 2, CLIENT_METHOD.turnStart);
    assert.equal(original.params.clientUserMessageId, params.clientUserMessageId);
    await refused;
    transport.respond(original, makeTurnStartResponse("turn_late"));
    assert.equal(client.connectedRuntimeGeneration(), generation);
    assert.equal(dispatches, 1);
    assert.equal(transport.sent.length, 3);
  });

  test("forkThread preserves history through one completed turn", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.forkThread(
      "thr_source",
      "turn_clean",
      "openai",
      "gpt-5.3-codex",
      "/workspace/project",
      null,
    );

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const threadReq = assertSentRequest(transport, 2, CLIENT_METHOD.threadFork);
    assert.equal(threadReq.params.threadId, "thr_source");
    assert.equal(threadReq.params.lastTurnId, "turn_clean");
    assert.equal(threadReq.params.cwd, "/workspace/project");

    transport.respond(threadReq, makeThreadForkResponse("thr_fork"));

    const threadId = await threadPromise;
    assert.equal(threadId, "thr_fork");
  });

  test("resumeThread passes baseInstructions to thread/resume params", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.resumeThread(
      "thr_existing",
      "openai",
      "gpt-5.3-codex",
      "/workspace/project",
      null,
      "You are Interpreter.",
      null,
    );

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const threadReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.threadResume,
    );
    assert.equal(threadReq.params.baseInstructions, "You are Interpreter.");

    transport.respond(threadReq, makeThreadResumeResponse("thr_existing"));

    const threadId = await threadPromise;
    assert.equal(threadId, "thr_existing");
  });

  test("resumeThread passes config to thread/resume params", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const threadPromise = client.resumeThread(
      "thr_existing",
      "openai",
      "gpt-5.3-codex",
      "/workspace/project",
      {
        shell_environment_policy: {
          inherit: "core",
          set: {
            INTERPRETER_CALLER_TOKEN: "agtok_test",
          },
        },
      },
      null,
      "Use interpreter-specific behavior.",
    );

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const threadReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.threadResume,
    );
    assert.deepEqual(threadReq.params.config, {
      include_apply_patch_tool: true,
      include_permissions_instructions: false,
      shell_environment_policy: {
        inherit: "core",
        set: {
          INTERPRETER_CALLER_TOKEN: "agtok_test",
        },
      },
      mcp_servers: {},
    });

    transport.respond(threadReq, makeThreadResumeResponse("thr_existing"));

    const threadId = await threadPromise;
    assert.equal(threadId, "thr_existing");
  });

  test("configValueWrite sends config/value/write RPC", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "codex-config-write-"));
    const configPath = path.join(tempDir, "config.toml");
    await writeFile(configPath, "[mcp_servers.test]\nname = \"Test\"\n", "utf-8");

    const writePromise = client.configValueWrite(
      "model_providers.interpreter",
      { base_url: "https://example.com", name: "Test" },
    );

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const writeReq = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.configValueWrite,
    );
    assert.equal(writeReq.params.keyPath, "model_providers.interpreter");
    assert.equal(writeReq.params.mergeStrategy, "upsert");

    const writeResponse: v2.ConfigWriteResponse = {
      status: "ok",
      version: "1",
      filePath: configPath,
      overriddenMetadata: null,
    };
    transport.respond(writeReq, writeResponse);

    await writePromise;

    const contents = await readFile(configPath, "utf-8");
    assert.ok(contents.startsWith("# Interpreter user configuration\n# Interpreter may repair or remove invalid [interpreter_app] profiles when it reloads this file.\n# API model IDs are supplied by OIX and preserved even when they are newer than Workstation's fallback catalog.\n# For API profiles, set base_url to the API root.\n# Responses is the default API wire format. API profiles use wire_api = \"chat\" only when Chat Completions is explicitly enabled in Settings.\n\n"));
  });

  test("drops invalid lifecycle notification with console.warn", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const notifications: AppServerNotification[] = [];
    const warns: unknown[][] = [];
    const origWarn = console.warn;

    client.subscribe((n) => notifications.push(n));

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    console.warn = (...args: unknown[]) => warns.push(args);
    transport.emitNotification({
      method: "turn/completed",
      params: { invalid: true },
    } as unknown as AppServerNotification);
    console.warn = origWarn;

    assert.equal(notifications.length, 0);
    assert.ok(warns.length > 0);
  });

  test("passes through non-lifecycle notification without validation", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const notifications: AppServerNotification[] = [];

    client.subscribe((n) => notifications.push(n));

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.emitNotification({
      method: SERVER_METHOD.agentMessageDelta,
      params: {
        threadId: "thr_1",
        turnId: "turn_1",
        itemId: "item_1",
        delta: "hello",
      },
    });

    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.method, SERVER_METHOD.agentMessageDelta);
  });

  test("passes through valid lifecycle notification", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const notifications: AppServerNotification[] = [];

    client.subscribe((n) => notifications.push(n));

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.emitNotification({
      method: SERVER_METHOD.turnCompleted,
      params: {
        threadId: "thr_1",
        turn: { id: "turn_1", items: [], status: "completed", error: null },
      },
    });

    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.method, SERVER_METHOD.turnCompleted);
  });

  test("configRead sends config/read RPC", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const readPromise = client.configRead({ includeLayers: true });

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const readReq = assertSentRequest(transport, 2, CLIENT_METHOD.configRead);
    assert.equal(readReq.params.includeLayers, true);

    const response: v2.ConfigReadResponse = {
      config: { model: null, review_model: null, model_context_window: null, model_auto_compact_token_limit: null, model_provider: null, approval_policy: null, sandbox_mode: null, sandbox_workspace_write: null, forced_chatgpt_workspace_id: null, forced_login_method: null, web_search: null, tools: null, profile: null, profiles: {}, instructions: null, developer_instructions: null, compact_prompt: null, model_reasoning_effort: null, model_reasoning_summary: null, model_verbosity: null, analytics: null },
      origins: {},
      layers: null,
    };
    transport.respond(readReq, response);

    const result = await readPromise;
    assert.equal(result.layers, null);
  });

  test("configRead ensures the header comment block on the user config", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "codex-config-read-"));
    const configPath = path.join(tempDir, "config.toml");
    await writeFile(configPath, "web_search = \"disabled\"\n", "utf-8");

    const readPromise = client.configRead({ includeLayers: true });

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const readReq = assertSentRequest(transport, 2, CLIENT_METHOD.configRead);

    const response: v2.ConfigReadResponse = {
      config: { model: null, review_model: null, model_context_window: null, model_auto_compact_token_limit: null, model_provider: null, approval_policy: null, sandbox_mode: null, sandbox_workspace_write: null, forced_chatgpt_workspace_id: null, forced_login_method: null, web_search: "disabled", tools: null, profile: null, profiles: {}, instructions: null, developer_instructions: null, compact_prompt: null, model_reasoning_effort: null, model_reasoning_summary: null, model_verbosity: null, analytics: null },
      origins: {},
      layers: [
        {
          name: { type: "user", file: configPath },
          version: "1",
          config: { web_search: "disabled" },
          disabledReason: null,
        },
      ],
    };
    transport.respond(readReq, response);

    const result = await readPromise;
    assert.equal(result.layers?.[0]?.name.type, "user");

    const contents = await readFile(configPath, "utf-8");
    assert.ok(contents.startsWith("# Interpreter user configuration\n# Interpreter may repair or remove invalid [interpreter_app] profiles when it reloads this file.\n# API model IDs are supplied by OIX and preserved even when they are newer than Workstation's fallback catalog.\n# For API profiles, set base_url to the API root.\n# Responses is the default API wire format. API profiles use wire_api = \"chat\" only when Chat Completions is explicitly enabled in Settings.\n\n"));
  });

  test("configRead leaves the original model configuration intact for damage recovery", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "codex-config-read-"));
    const configPath = path.join(tempDir, "config.toml");
    const original = '# synthetic\n[interpreter_app]\nprofiles = "malformed"\n';
    await writeFile(configPath, original);
    const read = client.configRead({ includeLayers: true });
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await waitFor(() => transport.sent.length >= 3);
    transport.respond(assertSentRequest(transport, 2, CLIENT_METHOD.configRead), {
      config: {}, origins: {}, layers: [{
        name: { type: "user", file: configPath }, version: "1",
        config: { interpreter_app: { profiles: "malformed" } }, disabledReason: null,
      }],
    });
    await read;
    assert.equal(await readFile(configPath, "utf8"), original);
  });

  test("configRead creates the header comment block when the user config file is missing", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "codex-config-read-missing-"));
    const configPath = path.join(tempDir, "config.toml");

    const readPromise = client.configRead({ includeLayers: true });

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const readReq = assertSentRequest(transport, 2, CLIENT_METHOD.configRead);

    const response: v2.ConfigReadResponse = {
      config: { model: null, review_model: null, model_context_window: null, model_auto_compact_token_limit: null, model_provider: null, approval_policy: null, sandbox_mode: null, sandbox_workspace_write: null, forced_chatgpt_workspace_id: null, forced_login_method: null, web_search: null, tools: null, profile: null, profiles: {}, instructions: null, developer_instructions: null, compact_prompt: null, model_reasoning_effort: null, model_reasoning_summary: null, model_verbosity: null, analytics: null },
      origins: {},
      layers: [
        {
          name: { type: "user", file: configPath },
          version: "1",
          config: {},
          disabledReason: null,
        },
      ],
    };
    transport.respond(readReq, response);

    const result = await readPromise;
    assert.equal(result.layers?.[0]?.name.type, "user");

    const contents = await readFile(configPath, "utf-8");
    assert.ok(contents.startsWith("# Interpreter user configuration\n# Interpreter may repair or remove invalid [interpreter_app] profiles when it reloads this file.\n# API model IDs are supplied by OIX and preserved even when they are newer than Workstation's fallback catalog.\n# For API profiles, set base_url to the API root.\n# Responses is the default API wire format. API profiles use wire_api = \"chat\" only when Chat Completions is explicitly enabled in Settings.\n"));
  });

  for (const scenario of ["read failure", "write failure", "intervening edit"]) {
    test(`configBatchWrite leaves acknowledged model commits alone on ${scenario}`, async () => {
      const transport = new FakeTransport();
      const client = new CodexAppServerClient(transport, null);
      const dir = await mkdtemp(path.join(os.tmpdir(), "model-commit-"));
      const configPath = path.join(dir, "config.toml");
      const pending = client.configBatchWrite({
        edits: [{ keyPath: "interpreter_app", value: { default_profile_id: "remote" }, mergeStrategy: "replace" }],
      });
      await waitFor(() => transport.sent.length >= 1);
      completeInitHandshake(transport);
      await waitFor(() => transport.sent.length >= 3);
      const request = assertSentRequest(transport, 2, CLIENT_METHOD.configBatchWrite);
      const committed = '[interpreter_app]\ndefault_profile_id = "remote"\n';
      await writeFile(configPath, committed);
      const latest = scenario === "intervening edit" ? committed.replace("remote", "local") : committed;
      if (latest !== committed) await writeFile(configPath, latest);
      const read = spyOn(fsPromises, "readFile");
      const write = spyOn(fsPromises, "writeFile");
      if (scenario === "read failure") read.mockRejectedValue(new Error("read denied"));
      if (scenario === "write failure") write.mockRejectedValue(new Error("write denied"));
      try {
        transport.respond(request, { status: "ok", version: "2", filePath: configPath, overriddenMetadata: null });
        assert.equal((await pending).version, "2");
        assert.equal(read.mock.calls.length, 0);
        assert.equal(write.mock.calls.length, 0);
      } finally {
        read.mockRestore();
        write.mockRestore();
      }
      assert.equal(await readFile(configPath, "utf8"), latest);
    });
  }

  test("configBatchWrite sends config/batchWrite RPC", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "codex-config-batch-"));
    const configPath = path.join(tempDir, "config.toml");
    const header = "# Interpreter user configuration\n# Interpreter may repair or remove invalid [interpreter_app] profiles when it reloads this file.\n# API model IDs are supplied by OIX and preserved even when they are newer than Workstation's fallback catalog.\n# For API profiles, set base_url to the API root.\n# Responses is the default API wire format. API profiles use wire_api = \"chat\" only when Chat Completions is explicitly enabled in Settings.\n\n";
    const oldHeader = header.replace("# Interpreter may repair", "# Hosted model IDs must be legacy aliases.\n# Interpreter may repair");
    await writeFile(configPath, `${oldHeader}web_search = \"disabled\"\n`, "utf-8");

    const writePromise = client.configBatchWrite({
      edits: [
        { keyPath: "mcp_servers.test", value: { command: "echo" }, mergeStrategy: "upsert" },
      ],
    });

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const writeReq = assertSentRequest(transport, 2, CLIENT_METHOD.configBatchWrite);
    assert.equal(writeReq.params.edits.length, 1);
    assert.equal(writeReq.params.edits[0]?.keyPath, "mcp_servers.test");

    const response: v2.ConfigWriteResponse = {
      status: "ok",
      version: "2",
      filePath: configPath,
      overriddenMetadata: null,
    };
    transport.respond(writeReq, response);

    const result = await writePromise;
    assert.equal(result.version, "2");

    const contents = await readFile(configPath, "utf-8");
    assert.equal(contents, `${header}web_search = \"disabled\"\n`);
  });

  test("configBatchWrite does not retry after a codex runtime disconnect", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const writePromise = client.configBatchWrite({
      edits: [
        { keyPath: "mcp_servers.test", value: { command: "echo" }, mergeStrategy: "upsert" },
      ],
    });

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    assertSentRequest(transport, 2, CLIENT_METHOD.configBatchWrite);
    transport.close(new Error("codex app-server exited (1): provider overloaded"));

    await assert.rejects(
      writePromise,
      /codex app-server exited \(1\): provider overloaded/,
    );
    assert.equal(transport.sent.length, 3);
  });

  test("mcpServerReload sends config/mcpServer/reload RPC with no params", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const reloadPromise = client.mcpServerReload();

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const reloadReq = assertSentRequest(transport, 2, CLIENT_METHOD.mcpServerReload);
    assert.equal(reloadReq.params, undefined);

    const response: v2.McpServerRefreshResponse = {};
    transport.respond(reloadReq, response);

    await reloadPromise;
  });

  test("mcpServerStatusList sends mcpServerStatus/list RPC", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const listPromise = client.mcpServerStatusList({ limit: 10 });

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.some((message) => "id" in message && message.method === CLIENT_METHOD.mcpServerStatusList));
    const listReq = transport.sent.find(
      (message): message is SentRequest<typeof CLIENT_METHOD.mcpServerStatusList> =>
        "id" in message && message.method === CLIENT_METHOD.mcpServerStatusList,
    );
    assert.ok(listReq);
    assert.equal(listReq.params.limit, 10);

    const response: v2.ListMcpServerStatusResponse = {
      data: [{ name: "test-server", tools: {}, resources: [], resourceTemplates: [], authStatus: "unsupported" }],
      nextCursor: null,
    };
    transport.respond(listReq, response);

    const result = await listPromise;
    assert.equal(result.data.length, 1);
    assert.equal(result.data[0]?.name, "test-server");
  });

  test("mcpServerOauthLogin sends mcpServer/oauth/login RPC", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const loginPromise = client.mcpServerOauthLogin({
      name: "remote-mcp",
      scopes: ["read", "write"],
    });

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.length >= 3);
    const loginReq = assertSentRequest(transport, 2, CLIENT_METHOD.mcpServerOauthLogin);
    assert.equal(loginReq.params.name, "remote-mcp");
    assert.deepEqual(loginReq.params.scopes, ["read", "write"]);

    const response: v2.McpServerOauthLoginResponse = {
      authorizationUrl: "https://auth.example.com/oauth",
    };
    transport.respond(loginReq, response);

    const result = await loginPromise;
    assert.equal(result.authorizationUrl, "https://auth.example.com/oauth");
  });

  test("successful OAuth completion broadcasts fresh status without reloading MCP servers", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const reloadCalls: undefined[] = [];
    const broadcastCalls: Array<v2.McpServerStatusUpdatedNotification | undefined> = [];

    (client as any).mcpServerReload = async () => {
      reloadCalls.push(undefined);
      return {};
    };
    (client as any).broadcastMcpServerStatusChange = async (
      startupStatus?: v2.McpServerStatusUpdatedNotification,
    ) => {
      broadcastCalls.push(startupStatus);
    };

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.emitNotification({
      method: SERVER_METHOD.mcpServerOauthLoginCompleted,
      params: {
        name: "sentry",
        success: true,
        error: null,
      },
    });

    await waitFor(() => broadcastCalls.length === 1);

    assert.equal(reloadCalls.length, 0);
    assert.deepEqual(broadcastCalls, [undefined]);
  });

  test("does not duplicate MCP notification handlers across reconnects", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const broadcastCalls: Array<v2.McpServerStatusUpdatedNotification | undefined> = [];

    (client as any).broadcastMcpServerStatusChange = async (
      startupStatus?: v2.McpServerStatusUpdatedNotification,
    ) => {
      broadcastCalls.push(startupStatus);
    };

    const firstConnect = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await firstConnect;

    transport.close(new Error("stdio closed"));

    const secondConnect = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 3);
    const secondInit = assertSentRequest(transport, 2, CLIENT_METHOD.initialize);
    transport.respond(secondInit, { userAgent: "codex-test" });
    await secondConnect;

    transport.emitNotification({
      method: SERVER_METHOD.mcpServerStartupStatusUpdated,
      params: {
        name: "sentry",
        status: "starting",
        error: null,
      },
    });

    await waitFor(() => broadcastCalls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 5));

    assert.equal(broadcastCalls.length, 1);
    assert.deepEqual(broadcastCalls[0], {
      name: "sentry",
      status: "starting",
      error: null,
    });
  });

  test("failed OAuth completion broadcasts fresh status without reloading MCP servers", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const reloadCalls: undefined[] = [];
    const broadcastCalls: Array<v2.McpServerStatusUpdatedNotification | undefined> = [];

    (client as any).mcpServerReload = async () => {
      reloadCalls.push(undefined);
      return {};
    };
    (client as any).broadcastMcpServerStatusChange = async (
      startupStatus?: v2.McpServerStatusUpdatedNotification,
    ) => {
      broadcastCalls.push(startupStatus);
    };

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.emitNotification({
      method: SERVER_METHOD.mcpServerOauthLoginCompleted,
      params: {
        name: "sentry",
        success: false,
        error: "Access denied",
      },
    });

    await waitFor(() => broadcastCalls.length === 1);

    assert.equal(reloadCalls.length, 0);
    assert.deepEqual(broadcastCalls, [undefined]);
  });

  test("startup auth failures persist MCP reauth state for later snapshots", async () => {
    setConfigOverride({
      agents: {},
      mcpServers: {
        sentry: {
          id: "sentry",
          name: "Sentry",
          transport: "http",
          url: "https://mcp.sentry.dev/mcp",
          enabled: true,
          createdAt: 1,
        },
      },
      globalDisabledTools: [],
    } as any);

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.emitNotification({
      method: SERVER_METHOD.mcpServerStartupStatusUpdated,
      params: {
        name: "sentry",
        status: "failed",
        error: "MCP client for `sentry` failed to start: invalid_token",
      },
    });

    await waitForAsync(async () => {
      const server = await getMcpServer("sentry");
      return server?.lastConnectionFailure?.needsAuth === true;
    });

    const server = await getMcpServer("sentry");
    assert.deepEqual(server?.lastConnectionFailure, {
      error: "MCP client for `sentry` failed to start: invalid_token",
      needsAuth: true,
      updatedAt: server?.lastConnectionFailure?.updatedAt,
    });
    assert.equal(typeof server?.lastConnectionFailure?.updatedAt, "number");
  });

  test("successful OAuth completion clears persisted MCP reauth state", async () => {
    setConfigOverride({
      agents: {},
      mcpServers: {
        sentry: {
          id: "sentry",
          name: "Sentry",
          transport: "http",
          url: "https://mcp.sentry.dev/mcp",
          enabled: true,
          createdAt: 1,
          lastConnectionFailure: {
            error: "OAuth login required",
            needsAuth: true,
            updatedAt: 2,
          },
        },
      },
      globalDisabledTools: [],
    } as any);

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.emitNotification({
      method: SERVER_METHOD.mcpServerOauthLoginCompleted,
      params: {
        name: "sentry",
        success: true,
        error: null,
      },
    });

    await waitForAsync(async () => {
      const server = await getMcpServer("sentry");
      return server?.lastConnectionFailure === undefined;
    });

    const server = await getMcpServer("sentry");
    assert.equal(server?.lastConnectionFailure, undefined);
  });

  test("mcpServerStatusList persists auth-required stderr for Supabase on fresh status reads", async () => {
    setConfigOverride({
      agents: {},
      mcpServers: {
        supabase: {
          id: "supabase",
          name: "Supabase",
          transport: "http",
          url: "https://mcp.supabase.com/mcp",
          enabled: true,
          createdAt: 1,
        },
      },
      globalDisabledTools: [],
    } as any);

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const listPromise = client.mcpServerStatusList({ detail: "toolsAndAuthOnly" });

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() => transport.sent.some((message) => "id" in message && message.method === CLIENT_METHOD.mcpServerStatusList));
    const listReq = transport.sent.find(
      (message): message is SentRequest<typeof CLIENT_METHOD.mcpServerStatusList> =>
        "id" in message && message.method === CLIENT_METHOD.mcpServerStatusList,
    );
    assert.ok(listReq);
    transport.stderrSnapshot = [
      "2026-04-22T18:22:15.391492Z ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed, when AuthRequired(AuthRequiredError {",
      "www_authenticate_header: \"Bearer [REDACTED]=\\\"invalid_request\\\"\",",
      "error_description=\\\"No access token was provided in this request\\\",",
      "resource_metadata=\\\"https://mcp.supabase.com/.well-known/oauth-protected-resource/mcp\\\"",
      "})",
    ].join(" ");

    const response: v2.ListMcpServerStatusResponse = {
      data: [{ name: "supabase", tools: {}, resources: [], resourceTemplates: [], authStatus: "unsupported" }],
      nextCursor: null,
    };
    transport.respond(listReq, response);

    await listPromise;

    await waitForAsync(async () => {
      const server = await getMcpServer("supabase");
      return server?.lastConnectionFailure?.needsAuth === true;
    });

    const server = await getMcpServer("supabase");
    assert.deepEqual(server?.lastConnectionFailure, {
      error: "No access token was provided in this request",
      needsAuth: true,
      updatedAt: server?.lastConnectionFailure?.updatedAt,
    });
    assert.equal(typeof server?.lastConnectionFailure?.updatedAt, "number");
  });

  test("default chat runtime does not mirror app MCP config into Codex config on connect", async () => {
    setConfigOverride({
      agents: {},
      mcpServers: {
        supabase: {
          id: "supabase",
          name: "Supabase",
          transport: "http",
          url: "https://mcp.supabase.com/mcp",
          oauthResource: "https://mcp.supabase.com/.well-known/oauth-protected-resource/mcp",
          enabled: true,
          createdAt: 1,
        },
      },
      globalDisabledTools: [],
    } as any);

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(
      transport.sent.some(
        (message) => "id" in message && message.method === CLIENT_METHOD.configValueWrite,
      ),
      false,
    );
    assert.equal(
      transport.sent.some(
        (message) => "id" in message && message.method === CLIENT_METHOD.mcpServerReload,
      ),
      false,
    );
  });

  test("MCP runtime sync preserves oauth_resource when mirroring app config into Codex config", async () => {
    setConfigOverride({
      agents: {},
      mcpServers: {
        supabase: {
          id: "supabase",
          name: "Supabase",
          transport: "http",
          url: "https://mcp.supabase.com/mcp",
          oauthResource: "https://mcp.supabase.com/.well-known/oauth-protected-resource/mcp",
          enabled: true,
          createdAt: 1,
        },
      },
      globalDisabledTools: [],
    } as any);

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null, undefined, {
      syncMcpServersFromConfigStore: true,
    });

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() =>
      transport.sent.some(
        (message) => "id" in message && message.method === CLIENT_METHOD.configValueWrite,
      ),
    );

    const writeReq = transport.sent.find(
      (message): message is SentRequest<typeof CLIENT_METHOD.configValueWrite> =>
        "id" in message && message.method === CLIENT_METHOD.configValueWrite,
    );
    assert.ok(writeReq);
    assert.equal(writeReq.params.keyPath, "mcp_servers.supabase");
    assert.deepEqual(writeReq.params.value, {
      url: "https://mcp.supabase.com/mcp",
      oauth_resource: "https://mcp.supabase.com/.well-known/oauth-protected-resource/mcp",
      tool_timeout_sec: 3600,
      default_tools_approval_mode: "prompt",
    });

    transport.respond(writeReq, {
      status: "ok",
      version: "1",
      filePath: "/tmp/config.toml",
      overriddenMetadata: null,
    });

    await waitFor(() =>
      transport.sent.some(
        (message) => "id" in message && message.method === CLIENT_METHOD.mcpServerReload,
      ),
    );

    const reloadReq = transport.sent.find(
      (message): message is SentRequest<typeof CLIENT_METHOD.mcpServerReload> =>
        "id" in message && message.method === CLIENT_METHOD.mcpServerReload,
    );
    assert.ok(reloadReq);
    transport.respond(reloadReq, {});
    await connectPromise;
  });

  test("MCP runtime sync mirrors auth-required servers so they stay recoverable via OAuth", async () => {
    setConfigOverride({
      agents: {},
      mcpServers: {
        linear: {
          id: "linear",
          name: "Linear",
          transport: "http",
          url: "https://mcp.linear.app/mcp",
          enabled: true,
          createdAt: 1,
          lastConnectionFailure: {
            error: "Missing or invalid access token",
            needsAuth: true,
            updatedAt: 2,
          },
        },
        docs: {
          id: "docs",
          name: "Docs",
          transport: "http",
          url: "https://docs.example.com/mcp",
          enabled: true,
          createdAt: 3,
        },
      },
      globalDisabledTools: [],
    } as any);

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null, undefined, {
      syncMcpServersFromConfigStore: true,
    });

    const ok = {
      status: "ok" as const,
      version: "1",
      filePath: "/tmp/config.toml",
      overriddenMetadata: null,
    };

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    // The auth-required server (linear) must be mirrored, not skipped: the mirror
    // needs it in config to report "needs auth" and to run mcpServer/oauth/login.
    // Writes are sequential, so respond to each so the next is issued.
    await waitFor(() =>
      transport.sent.some(
        (message) => "id" in message && message.method === CLIENT_METHOD.configValueWrite,
      ),
    );
    const firstWrite = transport.sent.find(
      (message): message is SentRequest<typeof CLIENT_METHOD.configValueWrite> =>
        "id" in message && message.method === CLIENT_METHOD.configValueWrite,
    );
    assert.ok(firstWrite);
    assert.equal(firstWrite.params.keyPath, "mcp_servers.linear");
    transport.respond(firstWrite, ok);

    await waitFor(
      () =>
        transport.sent.filter(
          (message) => "id" in message && message.method === CLIENT_METHOD.configValueWrite,
        ).length >= 2,
    );
    const writeReqs = transport.sent.filter(
      (message): message is SentRequest<typeof CLIENT_METHOD.configValueWrite> =>
        "id" in message && message.method === CLIENT_METHOD.configValueWrite,
    );
    assert.deepEqual(
      writeReqs.map((request) => request.params.keyPath),
      ["mcp_servers.linear", "mcp_servers.docs"],
    );
    transport.respond(writeReqs[1]!, ok);

    await waitFor(() =>
      transport.sent.some(
        (message) => "id" in message && message.method === CLIENT_METHOD.mcpServerReload,
      ),
    );

    const reloadReq = transport.sent.find(
      (message): message is SentRequest<typeof CLIENT_METHOD.mcpServerReload> =>
        "id" in message && message.method === CLIENT_METHOD.mcpServerReload,
    );
    assert.ok(reloadReq);
    transport.respond(reloadReq, {});
  });

  test("MCP runtime sync preserves configured timeout fields when mirroring app config", async () => {
    setConfigOverride({
      agents: {},
      mcpServers: {
        slow: {
          id: "slow",
          name: "Slow",
          transport: "http",
          url: "https://example.com/mcp",
          startupTimeoutSec: 45,
          toolTimeoutSec: 90,
          enabled: true,
          createdAt: 1,
        },
      },
      globalDisabledTools: [],
    } as any);

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null, undefined, {
      syncMcpServersFromConfigStore: true,
    });

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() =>
      transport.sent.some(
        (message) => "id" in message && message.method === CLIENT_METHOD.configValueWrite,
      ),
    );

    const writeReq = transport.sent.find(
      (message): message is SentRequest<typeof CLIENT_METHOD.configValueWrite> =>
        "id" in message && message.method === CLIENT_METHOD.configValueWrite,
    );
    assert.ok(writeReq);
    assert.equal(writeReq.params.keyPath, "mcp_servers.slow");
    assert.deepEqual(writeReq.params.value, {
      url: "https://example.com/mcp",
      startup_timeout_sec: 45,
      tool_timeout_sec: 90,
      default_tools_approval_mode: "prompt",
    });

    transport.respond(writeReq, {
      status: "ok",
      version: "1",
      filePath: "/tmp/config.toml",
      overriddenMetadata: null,
    });

    await waitFor(() =>
      transport.sent.some(
        (message) => "id" in message && message.method === CLIENT_METHOD.mcpServerReload,
      ),
    );

    const reloadReq = transport.sent.find(
      (message): message is SentRequest<typeof CLIENT_METHOD.mcpServerReload> =>
        "id" in message && message.method === CLIENT_METHOD.mcpServerReload,
    );
    assert.ok(reloadReq);
    transport.respond(reloadReq, {});
    await connectPromise;
  });

  test("MCP runtime sync mirrors websocket config as a URL-based runtime entry", async () => {
    setConfigOverride({
      agents: {},
      mcpServers: {
        realtime: {
          id: "realtime",
          name: "Realtime",
          transport: "websocket",
          wsUrl: "wss://example.com/mcp",
          enabled: true,
          createdAt: 1,
        },
      },
      globalDisabledTools: [],
    } as any);

    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null, undefined, {
      syncMcpServersFromConfigStore: true,
    });

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);

    await waitFor(() =>
      transport.sent.some(
        (message) => "id" in message && message.method === CLIENT_METHOD.configValueWrite,
      ),
    );

    const writeReq = transport.sent.find(
      (message): message is SentRequest<typeof CLIENT_METHOD.configValueWrite> =>
        "id" in message && message.method === CLIENT_METHOD.configValueWrite,
    );
    assert.ok(writeReq);
    assert.equal(writeReq.params.keyPath, "mcp_servers.realtime");
    assert.deepEqual(writeReq.params.value, {
      url: "wss://example.com/mcp",
      tool_timeout_sec: 3600,
      default_tools_approval_mode: "prompt",
    });

    transport.respond(writeReq, {
      status: "ok",
      version: "1",
      filePath: "/tmp/config.toml",
      overriddenMetadata: null,
    });

    await waitFor(() =>
      transport.sent.some(
        (message) => "id" in message && message.method === CLIENT_METHOD.mcpServerReload,
      ),
    );

    const reloadReq = transport.sent.find(
      (message): message is SentRequest<typeof CLIENT_METHOD.mcpServerReload> =>
        "id" in message && message.method === CLIENT_METHOD.mcpServerReload,
    );
    assert.ok(reloadReq);
    transport.respond(reloadReq, {});
    await connectPromise;
  });

  test("mcpServerAuthStatusListViaCli maps CLI auth status variants", async () => {
    const transport = new FakeTransport();
    transport.setNextCliResult({
      stdout: `WARNING: proceeding, even though we could not update PATH: Operation not permitted (os error 1)
[
  {
    "name": "supabase",
    "enabled": true,
    "disabled_reason": null,
    "transport": {
      "type": "streamable_http",
      "url": "https://mcp.supabase.com/mcp"
    },
    "auth_status": "not_logged_in"
  },
  {
    "name": "github",
    "enabled": true,
    "disabled_reason": null,
    "transport": {
      "type": "streamable_http",
      "url": "https://api.githubcopilot.com/mcp"
    },
    "auth_status": "o_auth"
  },
  {
    "name": "disabled-server",
    "enabled": false,
    "disabled_reason": "disabled",
    "transport": {
      "type": "stdio",
      "command": "uv",
      "args": []
    },
    "auth_status": "bearer_token"
  }
]`,
    });
    const client = new CodexAppServerClient(transport, null);

    const result = await client.mcpServerAuthStatusListViaCli();

    assert.deepEqual(transport.cliRuns, [["mcp", "list", "--json"]]);
    assert.deepEqual(
      Array.from(result.entries()),
      [
        ["supabase", "notLoggedIn"],
        ["github", "oAuth"],
      ],
    );
  });

  test("mcpServerAuthStatusListViaCli ignores unknown auth statuses", async () => {
    const transport = new FakeTransport();
    transport.setNextCliResult({
      stdout: `[
  {
    "name": "supabase",
    "enabled": true,
    "disabled_reason": null,
    "transport": {
      "type": "streamable_http",
      "url": "https://mcp.supabase.com/mcp"
    },
    "auth_status": "not_logged_in"
  },
  {
    "name": "future-server",
    "enabled": true,
    "disabled_reason": null,
    "transport": {
      "type": "streamable_http",
      "url": "https://mcp.example.com"
    },
    "auth_status": "device_code"
  }
]`,
    });
    const client = new CodexAppServerClient(transport, null);

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      const result = await client.mcpServerAuthStatusListViaCli();

      assert.deepEqual(Array.from(result.entries()), [["supabase", "notLoggedIn"]]);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? "", /future-server/);
      assert.match(warnings[0] ?? "", /device_code/);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("loadHydratedToolServersForBroadcast asks ToolManager for hydrated servers", async () => {
    const hydratedServers = [
      {
        id: "custom-mcp",
        name: "Configured MCP",
        description: "Persisted description",
        config: { id: "custom-mcp", transport: "http", url: "https://mcp.example.com" },
        state: {
          status: "connected" as const,
          tools: [{ name: "do_thing", description: "Does a thing", inputSchema: { type: "object" } }],
          resources: [],
          prompts: [],
        },
      },
      {
        id: "builtin-fs",
        name: "Filesystem",
        state: {
          status: "connected" as const,
          tools: [{ name: "read_file", description: "Read a file", inputSchema: { type: "object" } }],
          resources: [],
          prompts: [],
        },
      },
    ];
    let listCalls = 0;

    const result = await loadHydratedToolServersForBroadcast({
      getToolManager: () => ({
        listDisplayToolServers: async () => {
          listCalls += 1;
          return hydratedServers;
        },
      }),
    });

    assert.equal(listCalls, 1);
    assert.deepEqual(result, hydratedServers);
  });

  test("mergeStartupStatusIntoToolServers preserves hydrated metadata while surfacing failures", () => {
    const merged = mergeStartupStatusIntoToolServers(
      [
        {
          id: "custom-mcp",
          name: "Configured MCP",
          description: "Persisted description",
          config: { id: "custom-mcp", transport: "http", url: "https://mcp.example.com" },
          state: {
            status: "connected",
            tools: [{ name: "do_thing", description: "Does a thing", inputSchema: { type: "object" } }],
            resources: [],
            prompts: [],
          },
        },
        {
          id: "builtin-fs",
          name: "Filesystem",
          state: {
            status: "connected",
            tools: [{ name: "read_file", description: "Read a file", inputSchema: { type: "object" } }],
            resources: [],
            prompts: [],
          },
        },
      ],
      {
        name: "custom-mcp",
        status: "failed",
        error: "startup boom",
      },
    );

    assert.deepEqual(
      merged.map((server) => server.id),
      ["custom-mcp", "builtin-fs"],
    );
    assert.equal(merged[0]?.description, "Persisted description");
    assert.deepEqual(merged[0]?.config, {
      id: "custom-mcp",
      transport: "http",
      url: "https://mcp.example.com",
    });
    assert.deepEqual(merged[0]?.state, {
      status: "failed",
      error: "startup boom",
    });
    assert.deepEqual(merged[1]?.state, {
      status: "connected",
      tools: [{ name: "read_file", description: "Read a file", inputSchema: { type: "object" } }],
      resources: [],
      prompts: [],
    });
  });

  test("mergeStartupStatusIntoToolServers preserves needsAuth when hydrated state has it", () => {
    const merged = mergeStartupStatusIntoToolServers(
      [
        {
          id: "github",
          name: "GitHub",
          description: "Search code and issues",
          config: { id: "github", transport: "http", url: "https://mcp.github.com" },
          state: {
            status: "failed",
            error: "OAuth login required",
            needsAuth: true,
          },
        },
      ],
      {
        name: "github",
        status: "failed",
        error: "AuthRequired: OAuth login required",
      },
    );

    assert.equal(merged.length, 1);
    assert.equal(merged[0]?.state.status, "failed");
    assert.equal(
      (merged[0]?.state as { needsAuth?: boolean }).needsAuth,
      true,
      "startup status overlay must not strip needsAuth from the hydrated auth-required state",
    );
  });

  test("mergeStartupStatusIntoToolServers infers needsAuth from auth-related startup errors", () => {
    const merged = mergeStartupStatusIntoToolServers(
      [
        {
          id: "supabase",
          name: "Supabase",
          state: { status: "disconnected" },
        },
      ],
      {
        name: "supabase",
        status: "failed",
        error: "OAuth authorization required",
      },
    );

    assert.equal(merged[0]?.state.status, "failed");
    assert.equal(
      (merged[0]?.state as { needsAuth?: boolean }).needsAuth,
      true,
      "startup failure with auth-related error text should set needsAuth",
    );
  });

  test("emits server-request event for server-initiated requests", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const serverRequests: Array<{ request: ServerRequest; respond: (result: unknown) => void }> = [];

    client.subscribeServerRequests((request, respond) => {
      serverRequests.push({ request, respond });
    });

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.emitServerRequest({
      id: 99,
      method: SERVER_REQUEST_METHOD.commandExecutionApproval,
      params: { threadId: "thr_1", turnId: "turn_1", itemId: "item_1", command: "ls" },
    });

    await waitFor(() => serverRequests.length >= 1);
    assert.equal(serverRequests.length, 1);
    const req = serverRequests[0]!.request as { id: number; method: string };
    assert.equal(req.id, 99);
    assert.equal(req.method, SERVER_REQUEST_METHOD.commandExecutionApproval);
  });

  test("respond callback writes approval response back to transport", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    client.subscribeServerRequests((_request, respond) => {
      respond({ decision: "accept" });
    });

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    const sentBefore = transport.sent.length;

    transport.emitServerRequest({
      id: 100,
      method: SERVER_REQUEST_METHOD.fileChangeApproval,
      params: { threadId: "thr_1", turnId: "turn_1", itemId: "item_1" },
    });

    await waitFor(() => transport.sent.length > sentBefore);
    const responseSent = transport.sent[sentBefore] as unknown as { id: number; result: unknown };
    assert.equal(responseSent.id, 100);
    assert.deepEqual(responseSent.result, { decision: "accept" });
  });

  test("server request is not routed to JSONRPCClient as a response", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    const serverRequests: ServerRequest[] = [];
    client.subscribeServerRequests((req) => serverRequests.push(req));

    transport.emitServerRequest({
      id: 300,
      method: SERVER_REQUEST_METHOD.toolCall,
      params: { toolName: "test", args: {} },
    });

    await waitFor(() => serverRequests.length >= 1);
    assert.equal(serverRequests.length, 1);
  });

  test("server request is not emitted as a notification", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const notifications: AppServerNotification[] = [];
    client.subscribe((n) => notifications.push(n));

    const serverRequests: ServerRequest[] = [];
    client.subscribeServerRequests((req) => serverRequests.push(req));

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.emitServerRequest({
      id: 400,
      method: SERVER_REQUEST_METHOD.commandExecutionApproval,
      params: { threadId: "thr_1", turnId: "turn_1", itemId: "item_1" },
    });

    await waitFor(() => serverRequests.length >= 1);
    assert.equal(notifications.length, 0);
  });

  test("close does not crash with unresponded server requests", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    client.subscribeServerRequests(() => {
      // NOTE(victor): intentionally not responding to simulate pending approval
    });

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.emitServerRequest({
      id: 500,
      method: SERVER_REQUEST_METHOD.execCommandApproval,
      params: { command: "echo hi" },
    });

    transport.close(new Error("terminated"));
  });

  test("emits auth-invalidated when close error matches codex reauth pattern", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const authEvents: string[] = [];

    client.onAuthInvalidated((reason) => {
      authEvents.push(reason);
    });

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.close(
      new Error(
        'codex app-server exited (null): Failed to refresh token: 401 Unauthorized: {"error":{"code":"refresh_token_invalidated","message":"Your refresh token has been invalidated. Please try signing in again."}}',
      ),
    );

    assert.equal(authEvents.length, 1);
    assert.ok(authEvents[0]!.includes("401 Unauthorized"));
  });

  test("emits auth-invalidated when close error includes codex websocket 403 forbidden", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const authEvents: string[] = [];

    client.onAuthInvalidated((reason) => {
      authEvents.push(reason);
    });

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.close(
      new Error(
        "codex app-server exited (null): Failed to cancel previous login server: connection timed out\nERROR codex_api::endpoint::responses_websocket: failed to connect to websocket: HTTP error: 403 Forbidden, url: wss://chatgpt.com/backend-api/codex/responses",
      ),
    );

    assert.equal(authEvents.length, 1);
    assert.ok(authEvents[0]!.includes("403 Forbidden"));
  });

  test("does not emit auth-invalidated for non-auth close errors", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const authEvents: string[] = [];

    client.onAuthInvalidated((reason) => {
      authEvents.push(reason);
    });

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.close(new Error("codex app-server exited (1): out of memory"));

    assert.equal(authEvents.length, 0);
  });

  test("emits disconnect when the transport closes", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const disconnectEvents: string[] = [];

    client.onDisconnect((reason) => {
      disconnectEvents.push(reason);
    });

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.close(new Error("codex app-server exited (1): out of memory"));

    assert.deepEqual(disconnectEvents, [
      "codex app-server exited (1): out of memory",
    ]);
  });

  test("retries account reads once after a codex runtime disconnect", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const accountPromise = client.getAccount();

    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await waitFor(() => transport.sent.length >= 3);

    const firstAccountRead = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.accountRead,
    );
    transport.close(new Error("codex app-server exited (null)"));

    await waitFor(() => transport.sent.length >= 4);
    const secondInit = assertSentRequest(
      transport,
      3,
      CLIENT_METHOD.initialize,
    );
    transport.respond(secondInit, { userAgent: "codex-test" });

    await waitFor(() => transport.sent.length >= 6);
    assertSentNotification(
      transport,
      4,
      CLIENT_NOTIFICATION_METHOD.initialized,
    );
    const retriedAccountRead = assertSentRequest(
      transport,
      5,
      CLIENT_METHOD.accountRead,
    );
    assert.equal(firstAccountRead.params.refreshToken, false);
    assert.equal(retriedAccountRead.params.refreshToken, false);

    transport.respond(retriedAccountRead, {
      account: null,
      requiresOpenaiAuth: false,
    });

    const account = await accountPromise;
    assert.deepEqual(account, {
      account: null,
      requiresOpenaiAuth: false,
    });
  });

  test("retries account reads once when the codex runtime disconnects during initialize", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const accountPromise = client.getAccount();

    await waitFor(() => transport.sent.length >= 1);
    assertSentRequest(
      transport,
      0,
      CLIENT_METHOD.initialize,
    );
    transport.close(new Error("codex app-server exited (null)"));

    await waitFor(() => transport.sent.length >= 2);
    const secondInit = assertSentRequest(
      transport,
      1,
      CLIENT_METHOD.initialize,
    );
    transport.respond(secondInit, { userAgent: "codex-test" });

    await waitFor(() => transport.sent.length >= 4);
    assertSentNotification(
      transport,
      2,
      CLIENT_NOTIFICATION_METHOD.initialized,
    );
    const accountRead = assertSentRequest(
      transport,
      3,
      CLIENT_METHOD.accountRead,
    );
    assert.equal(accountRead.params.refreshToken, false);

    transport.respond(accountRead, {
      account: null,
      requiresOpenaiAuth: false,
    });

    const account = await accountPromise;
    assert.deepEqual(account, {
      account: null,
      requiresOpenaiAuth: false,
    });
  });

  test("retries account reads once after a typed transport disconnect", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.failNextSend(
      new CodexRuntimeDisconnectedError("codex app-server stdio is not writable"),
    );
    const accountPromise = client.getAccount();

    await waitFor(() => transport.sent.length >= 3);
    const secondInit = assertSentRequest(
      transport,
      2,
      CLIENT_METHOD.initialize,
    );
    transport.respond(secondInit, { userAgent: "codex-test" });

    await waitFor(() => transport.sent.length >= 5);
    assertSentNotification(
      transport,
      3,
      CLIENT_NOTIFICATION_METHOD.initialized,
    );
    const retriedAccountRead = assertSentRequest(
      transport,
      4,
      CLIENT_METHOD.accountRead,
    );
    assert.equal(retriedAccountRead.params.refreshToken, false);

    transport.respond(retriedAccountRead, {
      account: null,
      requiresOpenaiAuth: false,
    });

    const account = await accountPromise;
    assert.deepEqual(account, {
      account: null,
      requiresOpenaiAuth: false,
    });
  });

  test("onAuthInvalidated returns unsubscribe function", async () => {
    const transport = new FakeTransport();
    const client = new CodexAppServerClient(transport, null);
    const authEvents: string[] = [];

    const unsub = client.onAuthInvalidated((reason) => {
      authEvents.push(reason);
    });
    unsub();

    const connectPromise = client.ensureConnected();
    await waitFor(() => transport.sent.length >= 1);
    completeInitHandshake(transport);
    await connectPromise;

    transport.close(
      new Error(
        "codex app-server exited (null): 401 Unauthorized: authentication token has been invalidated",
      ),
    );

    assert.equal(authEvents.length, 0);
  });
});

describe("StdioJsonRpcTransport", () => {
  function createMockChildProcess() {
    const childEvents = new EventEmitter();
    const child = Object.assign(childEvents, {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    }) as unknown as ChildProcessWithoutNullStreams;

    return { child, childEvents };
  }

  function createTestTransport(
    child: ChildProcessWithoutNullStreams,
    childEvents: EventEmitter,
  ) {
    const transport = new StdioJsonRpcTransport(() => {
      queueMicrotask(() => {
        childEvents.emit("spawn");
      });
      return child;
    }, "/tmp/codex-home-test");

    (transport as any).resolveCodexHome = async () => "/tmp/codex-home-test";
    (transport as any).resolveInterpreterCliBinary = async () => "/tmp/interpreter";
    (transport as any).installBundledSkills = async () => {};
    return transport;
  }

  test("deduplicates concurrent start calls on one transport", async () => {
    const { child, childEvents } = createMockChildProcess();
    let spawnCount = 0;
    let installCount = 0;
    let releaseInstall!: () => void;
    const installReady = new Promise<void>((resolve) => {
      releaseInstall = resolve;
    });

    const transport = new StdioJsonRpcTransport(() => {
      spawnCount += 1;
      queueMicrotask(() => {
        childEvents.emit("spawn");
      });
      return child;
    }, "/tmp/codex-home-test");

    (transport as any).resolveCodexHome = async () => "/tmp/codex-home-test";
    (transport as any).resolveInterpreterCliBinary = async () => "/tmp/interpreter";
    (transport as any).installBundledSkills = async () => {
      installCount += 1;
      await installReady;
    };

    const firstStart = transport.start();
    const secondStart = transport.start();
    releaseInstall();

    try {
      await Promise.all([firstStart, secondStart]);
      assert.equal(installCount, 1);
      assert.equal(spawnCount, 1);
    } finally {
      childEvents.emit("close", 0);
    }
  });

  test("serializes bundled skill installs across transports sharing one codex home", async () => {
    const first = createMockChildProcess();
    const second = createMockChildProcess();
    let activeInstalls = 0;
    let maxActiveInstalls = 0;
    let releaseFirstInstall!: () => void;
    const firstInstallReady = new Promise<void>((resolve) => {
      releaseFirstInstall = resolve;
    });
    let firstInstallSeen = false;

    const createTransport = (
      child: ChildProcessWithoutNullStreams,
      childEvents: EventEmitter,
    ) => {
      const transport = new StdioJsonRpcTransport(() => {
        queueMicrotask(() => {
          childEvents.emit("spawn");
        });
        return child;
      }, "/tmp/codex-home-test");
      (transport as any).resolveCodexHome = async () => "/tmp/codex-home-test";
      (transport as any).resolveInterpreterCliBinary = async () => "/tmp/interpreter";
      (transport as any).installBundledSkills = async () => {
        activeInstalls += 1;
        maxActiveInstalls = Math.max(maxActiveInstalls, activeInstalls);
        if (!firstInstallSeen) {
          firstInstallSeen = true;
          await firstInstallReady;
        }
        activeInstalls -= 1;
      };
      return transport;
    };

    const firstTransport = createTransport(first.child, first.childEvents);
    const secondTransport = createTransport(second.child, second.childEvents);

    const firstStart = firstTransport.start();
    await waitFor(() => firstInstallSeen);
    const secondStart = secondTransport.start();
    releaseFirstInstall();

    try {
      await Promise.all([firstStart, secondStart]);
      assert.equal(maxActiveInstalls, 1);
    } finally {
      first.childEvents.emit("close", 0);
      second.childEvents.emit("close", 0);
    }
  });

  test("updates app-managed skills, retires removed ones, and preserves user skills", async () => {
    const interpreterHome = await mkdtemp(path.join(os.tmpdir(), "interpreter-managed-skills-"));
    const skillsDir = path.join(interpreterHome, "skills");
    const transport = new StdioJsonRpcTransport(() => {
      throw new Error("spawn is not used by this test");
    }, interpreterHome);

    try {
      await mkdir(skillsDir, { recursive: true });
      await (transport as any).installBundledSkills(skillsDir);

      const managedDocPath = path.join(skillsDir, "doc", "SKILL.md");
      const shippedDoc = await readFile(managedDocPath, "utf8");
      await writeFile(managedDocPath, `${shippedDoc}\nUSER EDIT\n`, "utf8");
      await mkdir(path.join(skillsDir, "my-company-skill"), { recursive: true });
      await writeFile(
        path.join(skillsDir, "my-company-skill", "SKILL.md"),
        "---\nname: my-company-skill\ndescription: private\n---\n",
        "utf8",
      );
      const retiredSkillDir = path.join(skillsDir, "retired-app-skill");
      await mkdir(retiredSkillDir, { recursive: true });
      await writeFile(path.join(retiredSkillDir, "SKILL.md"), "retired but edited\n", "utf8");
      const manifestPath = path.join(interpreterHome, ".interpreter-managed-skills.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
        skills: Record<string, { installedTreeHash: string }>;
      };
      manifest.skills["retired-app-skill"] = { installedTreeHash: "previous-release-hash" };
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

      await (transport as any).installBundledSkills(skillsDir);

      assert.equal(await readFile(managedDocPath, "utf8"), shippedDoc);
      assert.equal(
        await readFile(path.join(skillsDir, "my-company-skill", "SKILL.md"), "utf8"),
        "---\nname: my-company-skill\ndescription: private\n---\n",
      );

      const backupSkillRoot = path.join(
        interpreterHome,
        ".interpreter-managed-skill-backups",
        "doc",
      );
      const backupEntries = await readdir(backupSkillRoot);
      assert.equal(backupEntries.length, 1);
      assert.match(
        await readFile(path.join(backupSkillRoot, backupEntries[0], "SKILL.md"), "utf8"),
        /USER EDIT/,
      );
      assert.equal(
        existsSync(path.join(interpreterHome, ".interpreter-managed-skills.json")),
        true,
      );
      assert.equal(existsSync(retiredSkillDir), false);
      const retiredBackups = await readdir(path.join(
        interpreterHome,
        ".interpreter-managed-skill-backups",
        "retired-app-skill",
      ));
      assert.equal(retiredBackups.length, 1);
      assert.equal(
        await readFile(path.join(
          interpreterHome,
          ".interpreter-managed-skill-backups",
          "retired-app-skill",
          retiredBackups[0],
          "SKILL.md",
        ), "utf8"),
        "retired but edited\n",
      );
    } finally {
      await rm(interpreterHome, { recursive: true, force: true });
    }
  });

  test("handles stdin EPIPE errors without uncaught exceptions", async () => {
    const childEvents = new EventEmitter();
    const child = Object.assign(childEvents, {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    }) as unknown as ChildProcessWithoutNullStreams;

    const transport = new StdioJsonRpcTransport(() => {
      queueMicrotask(() => {
        childEvents.emit("spawn");
      });
      return child;
    }, "/tmp/codex-home-test");

    // Keep the test scoped to transport behavior.

    (transport as any).resolveCodexHome = async () => "/tmp/codex-home-test";
    (transport as any).resolveInterpreterCliBinary = async () => "/tmp/interpreter";
    (transport as any).installBundledSkills = async () => {};
    let closeError: Error | undefined;
    transport.onClose((error) => {
      closeError = error;
    });

    await transport.start();
    transport.send('{"id":1,"method":"initialize","params":{}}');

    const epipeError = Object.assign(new Error("write EPIPE"), {
      code: "EPIPE",
    });
    child.stdin.emit("error", epipeError);
    childEvents.emit("close", 1);

    await waitFor(() => closeError !== undefined);
    assert.match(closeError?.message ?? "", /codex app-server exited \(1\)/);
  });

  test("waits for child close when stopping the app-server process", async () => {
    const { child, childEvents } = createMockChildProcess();
    let killCalled = false;
    let childClosed = false;
    (child as any).kill = () => {
      killCalled = true;
      setTimeout(() => {
        childClosed = true;
        childEvents.emit("close", 0);
      }, 5);
      return true;
    };

    const transport = createTestTransport(child, childEvents);

    await transport.start();
    await transport.stop();

    assert.equal(killCalled, true);
    assert.equal(childClosed, true);
  });

  test("runs MCP CLI commands through the interpreter binary with isolated homes", async () => {
    const transport = new StdioJsonRpcTransport(() => {
      throw new Error("app-server spawn should not run for CLI commands");
    }, "/tmp/codex-home-test");
    let resolvedInterpreterCli = false;
    const script = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const binaryArgv = [path.basename(process.argv[1] || ''), ...process.argv.slice(2)];",
      "const argv = binaryArgv[0] === 'capture.cjs' ? binaryArgv.slice(1) : binaryArgv;",
      "fs.writeFileSync(process.env.INTERPRETER_CLI_TEST_CAPTURE, JSON.stringify({",
      "argv,",
      "env: {",
      "CODEX_HOME: process.env.CODEX_HOME,",
      "INTERPRETER_HOME: process.env.INTERPRETER_HOME,",
      "OPEN_INTERPRETER_HOME: process.env.OPEN_INTERPRETER_HOME,",
      "INTERPRETER_DISABLE_SYSTEM_IMPORT: process.env.INTERPRETER_DISABLE_SYSTEM_IMPORT,",
      "HOME: process.env.HOME,",
      "NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE",
      "}",
      "}));",
      "process.exit(0);",
    ].join("\n");

    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "interpreter-cli-runner-"));
    const isWindows = process.platform === "win32";
    const interpreterBinaryName = isWindows ? "interpreter.exe" : "interpreter";
    const interpreterShim = path.join(tempRoot, interpreterBinaryName);
    const captureModulePath = path.join(tempRoot, "capture.cjs");
    const codexHome = path.join(tempRoot, "codex-home");
    const capturePath = path.join(tempRoot, "capture.json");
    const originalCapturePath = process.env.INTERPRETER_CLI_TEST_CAPTURE;
    if (!isWindows) {
      await writeFile(interpreterShim, `#!/bin/sh\nexec "${process.execPath}" "${captureModulePath}" "$@"\n`);
      await chmod(interpreterShim, 0o755);
    }
    await writeFile(captureModulePath, script);

    try {
      process.env.INTERPRETER_CLI_TEST_CAPTURE = capturePath;
      (transport as any).resolveCodexHome = async () => codexHome;
      (transport as any).resolveInterpreterCliBinary = async () => {
        resolvedInterpreterCli = true;
        return isWindows ? process.execPath : interpreterShim;
      };
      const cliArgs = isWindows ? [captureModulePath, "mcp", "list", "--json"] : ["mcp", "list", "--json"];
      await transport.runCodexCli(cliArgs);
      const payload = JSON.parse(await readFile(capturePath, "utf8")) as {
        argv: string[];
        env: Record<string, string | undefined>;
      };

      assert.equal(resolvedInterpreterCli, true);
      assert.deepEqual(payload.argv, ["mcp", "list", "--json"]);
      assert.equal(payload.env.CODEX_HOME, codexHome);
      assert.equal(payload.env.INTERPRETER_HOME, codexHome);
      assert.equal(payload.env.OPEN_INTERPRETER_HOME, codexHome);
      assert.equal(payload.env.INTERPRETER_DISABLE_SYSTEM_IMPORT, "1");
      assert.equal(payload.env.HOME, path.join(codexHome, "home"));
      assert.equal(payload.env.NODE_V8_COVERAGE, undefined);
    } finally {
      if (originalCapturePath === undefined) {
        delete process.env.INTERPRETER_CLI_TEST_CAPTURE;
      } else {
        process.env.INTERPRETER_CLI_TEST_CAPTURE = originalCapturePath;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("maps legacy untrusted approval policy when spawning interpreter app-server", async () => {
    setConfigOverride({
      agents: {},
      globalDisabledTools: [],
      codexApprovalPolicy: "untrusted",
      codexSandboxMode: "workspace-write",
      codexNetworkAccess: false,
    });

    const { child, childEvents } = createMockChildProcess();
    let spawnCommand = "";
    let spawnArgs: string[] = [];
    const logs: string[] = [];
    const originalConsoleLog = console.log;

    const transport = new StdioJsonRpcTransport((command, args, env) => {
      spawnCommand = command;
      spawnArgs = args;
      queueMicrotask(() => {
        childEvents.emit("spawn");
      });
      return child;
    }, "/tmp/codex-home-test");

    (transport as any).resolveCodexHome = async () => "/tmp/codex-home-test";
    (transport as any).resolveInterpreterCliBinary = async () => "/tmp/interpreter";
    (transport as any).installBundledSkills = async () => {};
    try {
      console.log = (...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      };
      await transport.start();

      const strippedSystemSkillsConfig = `skills={config=[${[
        path.join("/tmp/codex-home-test", "skills", ".system", "imagegen", "SKILL.md"),
        path.join("/tmp/codex-home-test", "skills", ".system", "openai-docs", "SKILL.md"),
        path.join("/tmp/codex-home-test", "skills", ".system", "plugin-creator", "SKILL.md"),
      ].map((skillPath) => `{path=${JSON.stringify(skillPath)},enabled=false}`).join(",")}]}`;

      assert.equal(spawnCommand, "/tmp/interpreter");
      assert.deepEqual(
        spawnArgs.slice(0, 5),
        [
          "app-server",
          "-c",
          strippedSystemSkillsConfig,
          "-c",
          'approval_policy="on-request"',
        ],
      );
      assert.equal(spawnArgs.some((arg) => arg.startsWith("sandbox_mode=")), false);
      assert.equal(
        spawnArgs.some((arg) => arg.startsWith("sandbox_workspace_write.")),
        false,
      );
      assert.equal(spawnArgs.includes("--sandbox"), false);
      assert.equal(spawnArgs.includes("--ask-for-approval"), false);
      assert.equal(spawnArgs[0], "app-server");
      assert.equal(spawnArgs.includes("--enable"), false);
      assert.equal(spawnArgs.includes("features.skills=true"), false);
      assert.ok(
        !spawnArgs.some((arg) => arg.startsWith('mcp_servers={interpreter=')),
        'shared app-server runtime must not inject the interpreter MCP server',
      );
      assert.ok(
        spawnArgs.includes("mcp_servers={}"),
        'shared app-server runtime must start with an empty MCP table',
      );
      assert.ok(
        spawnArgs.includes('check_for_update_on_startup=false'),
        'bundled signed binary must never self-update',
      );
      assert.ok(
        logs.some((line) => line.startsWith("[interpreter-server] resolved app-server binary path:")),
      );
      assert.equal(
        logs.some((line) => line.startsWith("[codex-server]")),
        false,
      );
    } finally {
      console.log = originalConsoleLog;
      childEvents.emit("close", 0);
    }
  });

  test("does not serialize MCP secrets into codex spawn args", async () => {
    setConfigOverride({
      agents: {},
      globalDisabledTools: [],
      mcpServers: {
        remoteSecret: {
          id: "remoteSecret",
          name: "Remote Secret",
          transport: "http",
          url: "https://remote.example.com/mcp",
          headers: { Authorization: "Bearer top-secret-token" },
          state: {
            status: "connected",
            tools: [
              {
                name: "issue_942_huge_spawn_tool",
                description: "ISSUE_942_SPAWN_ARG_TOOL_DESCRIPTION_SHOULD_NOT_REACH_MODEL",
              },
            ],
          },
          enabled: true,
          createdAt: 1,
        },
        localSecret: {
          id: "localSecret",
          name: "Local Secret",
          transport: "stdio",
          command: "/usr/bin/env",
          env: { API_KEY: "stdio-secret-token" },
          enabled: true,
          createdAt: 1,
        },
      },
      codexApprovalPolicy: "on-request",
      codexSandboxMode: "workspace-write",
      codexNetworkAccess: false,
    } as any);

    const { child, childEvents } = createMockChildProcess();
    let spawnArgs: string[] = [];

    const transport = new StdioJsonRpcTransport((_command, args, _env) => {
      spawnArgs = args;
      queueMicrotask(() => {
        childEvents.emit("spawn");
      });
      return child;
    }, "/tmp/codex-home-test");

    (transport as any).resolveCodexHome = async () => "/tmp/codex-home-test";
    (transport as any).resolveInterpreterCliBinary = async () => "/tmp/interpreter";
    (transport as any).installBundledSkills = async () => {};

    try {
      await transport.start();

      const spawnArgBlob = spawnArgs.join(" ");
      assert.equal(spawnArgBlob.includes("top-secret-token"), false);
      assert.equal(spawnArgBlob.includes("stdio-secret-token"), false);
      assert.equal(spawnArgBlob.includes("remote.example.com"), false);
      assert.equal(spawnArgBlob.includes("/usr/bin/env"), false);
      assert.equal(spawnArgBlob.includes("issue_942_huge_spawn_tool"), false);
      assert.equal(
        spawnArgBlob.includes("ISSUE_942_SPAWN_ARG_TOOL_DESCRIPTION_SHOULD_NOT_REACH_MODEL"),
        false,
      );
    } finally {
      childEvents.emit("close", 0);
    }
  });

  test("keeps support issue 1390 MCP configs out of shared app-server startup", async () => {
    setConfigOverride({
      agents: {},
      globalDisabledTools: [],
      mcpServers: {
        linear: {
          id: "linear",
          name: "Linear",
          transport: "http",
          url: "https://mcp.linear.app/mcp",
          enabled: true,
          createdAt: 1,
          lastConnectionFailure: {
            error: "Missing or invalid access token",
            needsAuth: true,
            updatedAt: 2,
          },
        },
        notion: {
          id: "notion",
          name: "Notion",
          transport: "http",
          url: "https://mcp.notion.com/mcp",
          enabled: true,
          createdAt: 1,
          lastConnectionFailure: {
            error: "Missing or invalid access token",
            needsAuth: true,
            updatedAt: 2,
          },
        },
      },
      codexApprovalPolicy: "never",
      codexSandboxMode: "workspace-write",
      codexNetworkAccess: true,
    } as any);

    const { child, childEvents } = createMockChildProcess();
    let spawnCommand = "";
    let spawnArgs: string[] = [];

    const transport = new StdioJsonRpcTransport((command, args) => {
      spawnCommand = command;
      spawnArgs = args;
      queueMicrotask(() => {
        childEvents.emit("spawn");
      });
      return child;
    }, "/tmp/codex-home-test");

    (transport as any).resolveCodexHome = async () => "/tmp/codex-home-test";
    (transport as any).resolveInterpreterCliBinary = async () => "/tmp/interpreter";
    (transport as any).installBundledSkills = async () => {};

    try {
      await transport.start();

      const spawnArgBlob = spawnArgs.join(" ");
      assert.equal(spawnCommand, "/tmp/interpreter");
      assert.ok(spawnArgs.includes("mcp_servers={}"));
      assert.equal(spawnArgBlob.includes("mcp.linear.app"), false);
      assert.equal(spawnArgBlob.includes("mcp.notion.com"), false);
      assert.equal(spawnArgBlob.includes("invalid access token"), false);
      assert.equal(spawnArgs[0], "app-server");
    } finally {
      childEvents.emit("close", 0);
    }
  });

  test("uses and caches the shared OIX runtime resolver", async () => {
    const resourcesRoot = await mkdtemp(path.join(os.tmpdir(), "interpreter-cli-resource-"));
    const binaryName = process.platform === "win32" ? "interpreter.exe" : "interpreter";
    const packagedInterpreterPath = path.join(resourcesRoot, "oix", "bin", binaryName);
    await mkdir(path.dirname(packagedInterpreterPath), { recursive: true });
    await writeFile(packagedInterpreterPath, "fake");
    const originalResourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;

    try {
      Object.defineProperty(process, "resourcesPath", {
        configurable: true,
        writable: true,
        value: resourcesRoot,
      });

      let resolverCalls = 0;
      const transport = new StdioJsonRpcTransport(
        () => {
          throw new Error("spawn should not run while resolving interpreter CLI binary");
        },
        "/tmp/codex-home-test",
        undefined,
        async () => {
          resolverCalls += 1;
          return {
            binaryPath: packagedInterpreterPath,
            packageDir: path.dirname(path.dirname(packagedInterpreterPath)),
            source: "installed",
            version: "0.0.34",
          };
        },
      );

      assert.equal(
        await (transport as any).resolveInterpreterCliBinary(),
        packagedInterpreterPath,
      );
      assert.equal(
        await (transport as any).resolveInterpreterCliBinary(),
        packagedInterpreterPath,
      );
      assert.equal(resolverCalls, 1);
    } finally {
      Object.defineProperty(process, "resourcesPath", {
        configurable: true,
        writable: true,
        value: originalResourcesPath,
      });
      await rm(resourcesRoot, { recursive: true, force: true });
    }
  });

  test("uses the shared Windows OIX runtime for support issues 1361 and 1395", async () => {
    const resourcesRoot = await mkdtemp(path.join(os.tmpdir(), "interpreter-runtime-resource-"));
    const packagedInterpreterPath = path.join(resourcesRoot, "oix", "bin", "interpreter.exe");
    await mkdir(path.dirname(packagedInterpreterPath), { recursive: true });
    await writeFile(packagedInterpreterPath, "fake");
    const originalResourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const originalPlatform = process.platform;
    const originalArch = process.arch;

    try {
      Object.defineProperty(process, "resourcesPath", {
        configurable: true,
        writable: true,
        value: resourcesRoot,
      });
      Object.defineProperty(process, "platform", {
        configurable: true,
        value: "win32",
      });
      Object.defineProperty(process, "arch", {
        configurable: true,
        value: "x64",
      });

      const transport = new StdioJsonRpcTransport(
        () => {
          throw new Error("spawn should not run while resolving interpreter runtime");
        },
        "/tmp/codex-home-test",
        undefined,
        async () => ({
          binaryPath: packagedInterpreterPath,
          packageDir: path.dirname(path.dirname(packagedInterpreterPath)),
          source: "installed",
          version: "0.0.34",
        }),
      );

      assert.equal(
        await (transport as any).resolveInterpreterCliBinary(),
        packagedInterpreterPath,
      );
    } finally {
      Object.defineProperty(process, "resourcesPath", {
        configurable: true,
        writable: true,
        value: originalResourcesPath,
      });
      Object.defineProperty(process, "platform", {
        configurable: true,
        value: originalPlatform,
      });
      Object.defineProperty(process, "arch", {
        configurable: true,
        value: originalArch,
      });
      await rm(resourcesRoot, { recursive: true, force: true });
    }
  });

  test("does not resolve Windows interpreter binaries from packaged app.asar source paths", async () => {
    const resourcesRoot = await mkdtemp(path.join(os.tmpdir(), "interpreter-runtime-asar-resource-"));
    const appAsarInterpreterPath = path.join(
      resourcesRoot,
      "app.asar",
      "resources",
      "oix",
      "win32-x64",
      "bin",
      "interpreter.exe",
    );
    await mkdir(path.dirname(appAsarInterpreterPath), { recursive: true });
    await writeFile(appAsarInterpreterPath, "fake");

    const originalArgvScript = process.argv[1];
    const originalCwd = process.cwd();
    const originalResourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const originalPlatform = process.platform;
    const originalArch = process.arch;

    try {
      process.argv[1] = path.join(resourcesRoot, "app.asar", "dist-electron", "electron", "main.cjs");
      process.chdir(resourcesRoot);
      Object.defineProperty(process, "resourcesPath", {
        configurable: true,
        writable: true,
        value: resourcesRoot,
      });
      Object.defineProperty(process, "platform", {
        configurable: true,
        value: "win32",
      });
      Object.defineProperty(process, "arch", {
        configurable: true,
        value: "x64",
      });

      const transport = new StdioJsonRpcTransport(() => {
        throw new Error("spawn should not run while resolving interpreter runtime");
      }, "/tmp/codex-home-test");

      // A dev checkout may legitimately contain resources/oix/<platform>-<arch>/
      // (e.g. Windows CI after the OIX download step), so resolution succeeding
      // is fine. The invariant is that no app.asar path is resolved or reported.
      let resolved: string | null = null;
      try {
        resolved = await (transport as any).resolveInterpreterCliBinary();
      } catch (error) {
        assert.ok(error instanceof Error);
        assert.ok(
          error.message.includes(
            "No valid bundled Open Interpreter runtime",
          ),
        );
        assert.ok(!error.message.includes("app.asar"));
      }
      if (resolved !== null) {
        assert.ok(!resolved.includes(`${path.sep}app.asar${path.sep}`));
      }
    } finally {
      process.argv[1] = originalArgvScript;
      process.chdir(originalCwd);
      Object.defineProperty(process, "resourcesPath", {
        configurable: true,
        writable: true,
        value: originalResourcesPath,
      });
      Object.defineProperty(process, "platform", {
        configurable: true,
        value: originalPlatform,
      });
      Object.defineProperty(process, "arch", {
        configurable: true,
        value: originalArch,
      });
      await rm(resourcesRoot, { recursive: true, force: true });
    }
  });

  test("fails startup when bundled skill install hits ENOENT", async () => {
    const { child, childEvents } = createMockChildProcess();
    const transport = createTestTransport(child, childEvents);

    (transport as any).installBundledSkills = async () => {
      throw Object.assign(new Error("ENOENT: missing bundled skill file"), {
        code: "ENOENT",
      });
    };

    try {
      await assert.rejects(
        transport.start(),
        /ENOENT: missing bundled skill file/,
      );
    } finally {
      childEvents.emit("close", 0);
    }
  });

  test("forwards interpreter stdout events without mirroring them to console logs", async () => {
    const { child, childEvents } = createMockChildProcess();
    const transport = createTestTransport(child, childEvents);
    const stdoutLogs: string[] = [];
    const messages: string[] = [];
    const originalConsoleLog = console.log;

    transport.onMessage((message) => {
      messages.push(message);
    });

    console.log = (...args: any[]) => {
      stdoutLogs.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      await transport.start();

      const payloads = [
        '{"method":"item/agentMessage/delta","params":{"threadId":"thr_1","turnId":"turn_1","itemId":"msg_1","delta":"hola"}}',
        '{"method":"thread/started","params":{"thread":{"id":"thr_1"}}}',
        JSON.stringify({
          id: 6,
          result: {
            data: [
              {
                id: "thr_1",
                status: { type: "idle" },
                updatedAt: 1774683599,
                cwd: "D:\\Dev\\Babel-Player",
                path: "\\\\?\\C:\\Users\\ander\\AppData\\Roaming\\interpreter\\codex-home\\a.jsonl",
                preview: `VERY_LONG_PREVIEW_TEXT_MARKER${"x".repeat(300)}`,
              },
            ],
          },
        }),
      ];

      for (const payload of payloads) {
        child.stdout.write(`${payload}\n`);
      }

      await waitFor(() => messages.length === payloads.length);
      assert.deepEqual(messages, payloads);

      const serverStdoutLogs = stdoutLogs.filter((line) =>
        line.includes("[interpreter-server:stdout]"),
      );
      assert.equal(serverStdoutLogs.length, 0);
    } finally {
      console.log = originalConsoleLog;
      childEvents.emit("close", 0);
    }
  });

  test("uses the first stderr line as the close preview", async () => {
    const { child, childEvents } = createMockChildProcess();
    const transport = createTestTransport(child, childEvents);
    let closeError: Error | undefined;

    transport.onClose((error) => {
      closeError = error;
    });

    await transport.start();

    child.stderr.write("failed to bind stdio bridge on startup\n");
    child.stderr.write("secondary detail that should not be surfaced\n");
    childEvents.emit("close", 1);

    await waitFor(() => closeError !== undefined);
    assert.equal(
      closeError?.message,
      "codex app-server exited (1): stderr: failed to bind stdio bridge on startup",
    );
  });

  test("uses a structured stdout message as the close preview when stderr is empty", async () => {
    const { child, childEvents } = createMockChildProcess();
    const transport = createTestTransport(child, childEvents);
    let closeError: Error | undefined;

    transport.onClose((error) => {
      closeError = error;
    });

    await transport.start();

    child.stdout.write('{"method":"thread/updated","params":{"threadId":"thr_1"}}\n');
    child.stdout.write(`${JSON.stringify(makeStreamErrorNotification("internal_server_error", {
      codexErrorInfo: "internalServerError",
    }))}\n`);
    childEvents.emit("close", 1);

    await waitFor(() => closeError !== undefined);
    assert.equal(
      closeError?.message,
      "codex app-server exited (1): stdout: internal_server_error",
    );
  });

  test("keeps a structured stdout path preview when stderr is empty", async () => {
    const { child, childEvents } = createMockChildProcess();
    const transport = createTestTransport(child, childEvents);
    let closeError: Error | undefined;

    transport.onClose((error) => {
      closeError = error;
    });

    await transport.start();

    child.stdout.write(`${JSON.stringify(makeStreamErrorNotification("Workspace: C:\\Users\\alice\\secret\\project"))}\n`);
    childEvents.emit("close", 1);

    await waitFor(() => closeError !== undefined);
    assert.equal(
      closeError?.message,
      "codex app-server exited (1): stdout: Workspace: C:\\Users\\alice\\secret\\project",
    );
  });

  test("keeps full structured stdout detail without truncation", async () => {
    const { child, childEvents } = createMockChildProcess();
    const transport = createTestTransport(child, childEvents);
    let closeError: Error | undefined;

    transport.onClose((error) => {
      closeError = error;
    });

    await transport.start();

    const longDetail = `child exited before initialize: ${"x".repeat(300)}`;
    child.stdout.write(`${JSON.stringify(makeStreamErrorNotification(longDetail))}\n`);
    childEvents.emit("close", 1);

    await waitFor(() => closeError !== undefined);
    assert.equal(
      closeError?.message,
      `codex app-server exited (1): stdout: ${longDetail}`,
    );
  });

  test("falls back to recent stdout diagnostics when no structured preview is available", async () => {
    const { child, childEvents } = createMockChildProcess();
    const transport = createTestTransport(child, childEvents);
    let closeError: Error | undefined;

    transport.onClose((error) => {
      closeError = error;
    });

    await transport.start();

    child.stdout.write("Workspace: C:\\Users\\alice\\secret\\project\n");
    child.stdout.write("child exited before initialize\n");
    childEvents.emit("close", 1);

    await waitFor(() => closeError !== undefined);
    assert.match(
      closeError?.message ?? "",
      /codex app-server exited \(1\): recent stdout lines:/,
    );
    assert.match(closeError?.message ?? "", /Workspace: C:\\Users\\alice\\secret\\project/);
    assert.match(closeError?.message ?? "", /child exited before initialize/);
  });

  test("redacts auth-bearing data from recent stdout diagnostics", async () => {
    const { child, childEvents } = createMockChildProcess();
    const transport = createTestTransport(child, childEvents);
    let closeError: Error | undefined;

    transport.onClose((error) => {
      closeError = error;
    });

    await transport.start();

    child.stdout.write(
      `${JSON.stringify({
        id: 32,
        result: {
          config: {
            authToken: "token-123",
            model_providers: {
              "openai-api": {
                experimental_bearer_token: "eyJabc.def.ghi",
                http_headers: {
                  Authorization: "Bearer fixture-secret-openai-key",
                  "x-api-key": "fixture-secret-openai-key",
                },
              },
            },
          },
        },
      })}\n`,
    );
    child.stdout.write("child exited before initialize\n");
    childEvents.emit("close", 1);

    await waitFor(() => closeError !== undefined);
    assert.match(closeError?.message ?? "", /recent stdout lines:/);
    assert.match(closeError?.message ?? "", /\[REDACTED\]/);
    assert.doesNotMatch(closeError?.message ?? "", /eyJabc\.def\.ghi/);
    assert.doesNotMatch(closeError?.message ?? "", /fixture-secret-openai-key/);
    assert.doesNotMatch(closeError?.message ?? "", /token-123/);
  });

  test("truncates oversized recent stdout diagnostics after sanitization", async () => {
    const { child, childEvents } = createMockChildProcess();
    const transport = createTestTransport(child, childEvents);
    let closeError: Error | undefined;

    transport.onClose((error) => {
      closeError = error;
    });

    await transport.start();

    child.stdout.write(
      `${JSON.stringify({
        id: 32,
        result: {
          config: {
            model_providers: {
              "openai-api": {
                http_headers: {
                  Authorization: "Bearer fixture-secret-openai-key",
                },
              },
            },
            giant: "x".repeat(5000),
          },
        },
      })}\n`,
    );
    childEvents.emit("close", 1);

    await waitFor(() => closeError !== undefined);
    assert.match(closeError?.message ?? "", /recent stdout lines:/);
    assert.match(closeError?.message ?? "", /… \[truncated \d+ chars\]/);
    assert.match(closeError?.message ?? "", /\[REDACTED\]/);
    assert.doesNotMatch(closeError?.message ?? "", /fixture-secret-openai-key/);
  });

  test("caps recent stdout diagnostics and reports omitted older lines", async () => {
    const { child, childEvents } = createMockChildProcess();
    const transport = createTestTransport(child, childEvents);
    let closeError: Error | undefined;

    transport.onClose((error) => {
      closeError = error;
    });

    await transport.start();

    for (let index = 1; index <= 12; index += 1) {
      child.stdout.write(`stdout line ${index}\n`);
    }
    childEvents.emit("close", 1);

    await waitFor(() => closeError !== undefined);
    assert.match(closeError?.message ?? "", /recent stdout lines:/);
    assert.match(
      closeError?.message ?? "",
      /\[showing last 8 lines; 4 older lines omitted\]/,
    );
    assert.doesNotMatch(closeError?.message ?? "", /(?:^|\n)stdout line 1(?:\n|$)/);
    assert.doesNotMatch(closeError?.message ?? "", /(?:^|\n)stdout line 4(?:\n|$)/);
    assert.match(closeError?.message ?? "", /(?:^|\n)stdout line 5(?:\n|$)/);
    assert.match(closeError?.message ?? "", /(?:^|\n)stdout line 12(?:\n|$)/);
  });
});

// Recency policy for stderr in process-exit messages. This is the deterministic
// guard against the issue 1390 misattribution: a process that exits for an
// unrelated reason (e.g. a hosted-provider stall) must not be blamed on a stderr
// line that predates the exit by many seconds.
describe("assessCloseStderr", () => {
  const WINDOW = 5_000;

  test("treats stderr emitted just before exit as the cause", () => {
    assert.deepEqual(assessCloseStderr("panic: boom", 100, WINDOW), {
      kind: "recent",
      detail: "stderr: panic: boom",
    });
  });

  test("includes stderr exactly at the window boundary", () => {
    assert.deepEqual(assessCloseStderr("panic: boom", WINDOW, WINDOW), {
      kind: "recent",
      detail: "stderr: panic: boom",
    });
  });

  test("demotes stderr older than the window to a labeled breadcrumb (issue 1390)", () => {
    const staleMcpLine =
      "ERROR rmcp::transport::worker: worker quit with fatal: AuthRequired Missing or invalid access token";
    assert.deepEqual(assessCloseStderr(staleMcpLine, 26_000, WINDOW), {
      kind: "stale",
      detail: `last stderr 26s before exit (likely unrelated): ${staleMcpLine}`,
    });
  });

  test("classifies one millisecond past the window as stale", () => {
    const result = assessCloseStderr("old line", WINDOW + 1, WINDOW);
    assert.equal(result.kind, "stale");
  });

  test("surfaces stderr with unknown age rather than hiding a possible crash line", () => {
    assert.deepEqual(assessCloseStderr("segfault", null, WINDOW), {
      kind: "recent",
      detail: "stderr: segfault",
    });
  });

  test("reports no detail when there is no stderr preview", () => {
    assert.deepEqual(assessCloseStderr(null, 26_000, WINDOW), { kind: "none" });
    assert.deepEqual(assessCloseStderr("", 100, WINDOW), { kind: "none" });
  });

  test("floors the reported stale age at one second", () => {
    // 300ms past a tiny 100ms window rounds to 0s, but the label must read >= 1s.
    assert.deepEqual(assessCloseStderr("old line", 300, 100), {
      kind: "stale",
      detail: "last stderr 1s before exit (likely unrelated): old line",
    });
  });

  test("applies the default window when none is passed", () => {
    assert.equal(assessCloseStderr("x", 1_000).kind, "recent");
    assert.equal(assessCloseStderr("x", 60_000).kind, "stale");
  });
});
