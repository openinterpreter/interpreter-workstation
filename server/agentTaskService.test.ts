import { afterEach, beforeEach, describe, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { clearConfigCache, setConfigOverride } from './configStore';
import {
  coldBindAgentTaskThread,
  ColdCallerInputPending,
  forkAgentTaskThread,
  prepareUnloadedThreadCarrier,
  repairBoundAgentCallerPolicy,
  resumeAgentTaskThread,
  resolveAgentModelConfig,
  startAgentTask,
} from './agentTaskService';

describe('already-bound native caller policy repair', () => {
  const threadId = '00000000-0000-4000-8000-0000000000e9';
  const workspace = '/tmp/owned-workspace';
  const generation = `sha256:${'a'.repeat(64)}`;
  const allPresent = { interpreterCliPath: true, interpreterCliServerConnection: true,
    interpreterCallerToken: true, path: true };
  const service = getCodexService();
  const realCustody = service.readNativeCustody;
  beforeEach(() => { service.readNativeCustody = async id => ({ threadId: id,
    status: 'idle', queuedSubmissionCount: 0 }) as any; });
  afterEach(() => { service.readNativeCustody = realCustody; });

  test('repairs missing keys with the same retained owner and verifies native readback', async () => {
    const service = getCodexService();
    const read = service.readThreadCallerPolicy;
    const repair = service.repairThreadCallerPolicy;
    const binding = agentTabManager.bindThread({ agentId: 'owner', callerToken: 'agtok_retained',
      threadId, workspacePath: workspace });
    let reads = 0;
    let repairedValues: Record<string, string | null | undefined> | undefined;
    service.readThreadCallerPolicy = async () => ({ contractVersion: 1, threadId,
      availability: 'available', ownerIdentity: threadId, unavailableReason: null,
      policyGeneration: reads++ ? `sha256:${'b'.repeat(64)}` : generation,
      keyPresence: reads === 1 ? { ...allPresent, interpreterCliServerConnection: false } : allPresent });
    service.repairThreadCallerPolicy = async (id, expected, values) => {
      assert.equal(id, threadId);
      assert.equal(expected, generation);
      repairedValues = values;
      return { contractVersion: 1, threadId, availability: 'available', ownerIdentity: threadId,
        unavailableReason: null, policyGeneration: `sha256:${'b'.repeat(64)}`,
        keyPresence: allPresent, repaired: true };
    };
    try {
      const result = await repairBoundAgentCallerPolicy(threadId, workspace);
      assert.equal(result.repaired, true);
      assert.deepEqual(Object.keys(repairedValues ?? {}), ['interpreterCliServerConnection']);
      assert.ok(repairedValues?.interpreterCliServerConnection);
      assert.equal(agentTabManager.getBindingForThread(threadId), binding);
      assert.equal(reads, 2);
    } finally { service.readThreadCallerPolicy = read; service.repairThreadCallerPolicy = repair; }
  });

  test('refuses an unbound or changed owner and retains the binding on uncertain native CAS', async () => {
    const service = getCodexService();
    const read = service.readThreadCallerPolicy;
    const repair = service.repairThreadCallerPolicy;
    await assert.rejects(repairBoundAgentCallerPolicy(threadId, workspace), /owner_changed/);
    const binding = agentTabManager.bindThread({ agentId: 'owner', callerToken: 'agtok_retained',
      threadId, workspacePath: workspace });
    service.readThreadCallerPolicy = async () => ({ contractVersion: 1, threadId,
      availability: 'available', ownerIdentity: threadId, unavailableReason: null,
      policyGeneration: generation,
      keyPresence: { ...allPresent, interpreterCliServerConnection: false } });
    service.repairThreadCallerPolicy = async () => { throw new Error('Native CAS uncertain'); };
    try {
      await assert.rejects(repairBoundAgentCallerPolicy(threadId, workspace), /repair_uncertain/);
      assert.equal(agentTabManager.getBindingForThread(threadId), binding);
      await assert.rejects(repairBoundAgentCallerPolicy(threadId, '/tmp/foreign'), /owner_changed/);
    } finally { service.readThreadCallerPolicy = read; service.repairThreadCallerPolicy = repair; }
  });

  test('never submits native repair after the exact binding changes during inspection', async () => {
    const service = getCodexService();
    const read = service.readThreadCallerPolicy;
    const repair = service.repairThreadCallerPolicy;
    agentTabManager.bindThread({ agentId: 'owner', callerToken: 'agtok_original',
      threadId, workspacePath: workspace });
    let submitted = false;
    service.readThreadCallerPolicy = async () => {
      agentTabManager.bindThread({ agentId: 'replacement', callerToken: 'agtok_replacement',
        threadId, workspacePath: workspace });
      return { contractVersion: 1, threadId, availability: 'available',
        ownerIdentity: threadId, unavailableReason: null, policyGeneration: generation,
        keyPresence: { ...allPresent, interpreterCliServerConnection: false } };
    };
    service.repairThreadCallerPolicy = async () => { submitted = true; throw new Error('unexpected'); };
    try {
      await assert.rejects(repairBoundAgentCallerPolicy(threadId, workspace), /owner_changed/);
      assert.equal(submitted, false);
      assert.equal(agentTabManager.getBindingForThread(threadId)?.callerToken, 'agtok_replacement');
    } finally { service.readThreadCallerPolicy = read; service.repairThreadCallerPolicy = repair; }
  });

  test('does not confirm a native CAS when the app caller is replaced while it is pending', async () => {
    const service = getCodexService();
    const read = service.readThreadCallerPolicy;
    const repair = service.repairThreadCallerPolicy;
    const original = agentTabManager.bindThread({ agentId: 'owner', callerToken: 'agtok_original',
      threadId, workspacePath: workspace });
    let resolveRepair!: (value: Awaited<ReturnType<typeof repair>>) => void;
    let reads = 0;
    service.readThreadCallerPolicy = async () => {
      reads++;
      return { contractVersion: 1, threadId, availability: 'available', ownerIdentity: threadId,
        unavailableReason: null, policyGeneration: generation,
        keyPresence: { ...allPresent, interpreterCliServerConnection: false } };
    };
    service.repairThreadCallerPolicy = async () => new Promise(resolve => { resolveRepair = resolve; });
    try {
      const pending = repairBoundAgentCallerPolicy(threadId, workspace);
      // The pending native request may still complete. Replacing its app owner
      // cannot turn that late result into authorization for the new caller.
      await new Promise(resolve => setImmediate(resolve));
      const replacement = agentTabManager.bindThread({ agentId: 'replacement',
        callerToken: 'agtok_replacement', threadId, workspacePath: workspace });
      resolveRepair({ contractVersion: 1, threadId, availability: 'available',
        ownerIdentity: threadId, unavailableReason: null, policyGeneration: generation,
        keyPresence: allPresent, repaired: true });
      await assert.rejects(pending, /owner_changed/);
      assert.notEqual(original, replacement);
      assert.equal(agentTabManager.getBindingForThread(threadId), replacement);
      assert.equal(reads, 1, 'no positive readback is attributed to the replacement caller');
    } finally { service.readThreadCallerPolicy = read; service.repairThreadCallerPolicy = repair; }
  });

  test('active, queued and stale exact targets never submit repair', async () => {
    const read = service.readThreadCallerPolicy;
    const repair = service.repairThreadCallerPolicy;
    const binding = agentTabManager.bindThread({ agentId: 'pending-owner',
      callerToken: 'agtok_original', threadId, workspacePath: workspace });
    let repairs = 0;
    service.readThreadCallerPolicy = async () => ({ contractVersion: 1, threadId,
      availability: 'available', ownerIdentity: threadId, unavailableReason: null,
      policyGeneration: generation,
      keyPresence: { ...allPresent, interpreterCliServerConnection: false } });
    service.repairThreadCallerPolicy = async () => { repairs++; throw Error('unexpected'); };
    try {
      service.readNativeCustody = async id => ({ threadId: id,
        status: 'active', queuedSubmissionCount: 0 }) as any;
      await assert.rejects(repairBoundAgentCallerPolicy(threadId, workspace), /active_or_pending/);
      service.readNativeCustody = async id => ({ threadId: id,
        status: 'idle', queuedSubmissionCount: 1 }) as any;
      await assert.rejects(repairBoundAgentCallerPolicy(threadId, workspace), /active_or_pending/);
      service.readNativeCustody = async id => ({ threadId: id,
        status: 'idle', queuedSubmissionCount: 0 }) as any;
      messageQueueStore.add(binding.agentId, 'private pending text');
      await assert.rejects(repairBoundAgentCallerPolicy(threadId, workspace), /active_or_pending/);
      messageQueueStore.clear(binding.agentId);
      const pending = (agentTabManager as unknown as { pendingRequests: Map<string,
        { threadId: string; agentId: string }> }).pendingRequests;
      pending.set('synthetic-target-input', { threadId, agentId: binding.agentId });
      await assert.rejects(repairBoundAgentCallerPolicy(threadId, workspace), /active_or_pending/);
      pending.delete('synthetic-target-input');
      await assert.rejects(repairBoundAgentCallerPolicy(threadId, workspace,
        `sha256:${'b'.repeat(64)}`), /stale_generation/);
      assert.equal(repairs, 0);
    } finally {
      messageQueueStore.clear(binding.agentId);
      (agentTabManager as unknown as { pendingRequests: Map<string, unknown> }).pendingRequests
        .delete('synthetic-target-input');
      service.readThreadCallerPolicy = read;
      service.repairThreadCallerPolicy = repair;
    }
  });

  test('a complete policy is read without CAS or unrelated-thread custody', async () => {
    const read = service.readThreadCallerPolicy;
    const repair = service.repairThreadCallerPolicy;
    agentTabManager.bindThread({ agentId: 'owner', callerToken: 'agtok_original',
      threadId, workspacePath: workspace });
    let custodyReads = 0;
    service.readNativeCustody = async () => { custodyReads++; throw Error('not needed'); };
    service.readThreadCallerPolicy = async () => ({ contractVersion: 1, threadId,
      availability: 'available', ownerIdentity: threadId, unavailableReason: null,
      policyGeneration: generation, keyPresence: allPresent });
    service.repairThreadCallerPolicy = async () => { throw Error('no repair needed'); };
    try {
      const result = await repairBoundAgentCallerPolicy(threadId, workspace);
      assert.equal(result.repaired, false);
      assert.deepEqual(result.readBefore, result.readAfter);
      assert.equal(custodyReads, 0);
    } finally { service.readThreadCallerPolicy = read; service.repairThreadCallerPolicy = repair; }
  });
});
import { listNativeCallerScopesForThread, persistNativeCallerBinding } from './utils/persistedCallerBinding';
import { agentTabManager } from './agentTabManager';
import { ColdCallerResumeUnconfirmed, getCodexClient, getCodexService, type CodexService } from '../src/lib/codex/service';
import { resolveAgentInterpreterCliTransport } from './utils/codexRuntime';
import {
  buildInterpreterCliServerConnection,
  INTERPRETER_CALLER_TOKEN_ENV,
  INTERPRETER_CLI_PATH_ENV,
  INTERPRETER_CLI_SERVER_CONNECTION_ENV,
} from './utils/interpreterCliRuntime';
import { setServerPort } from './utils/serverPort';
import { messageQueueStore } from './utils/messageQueueStore';

type CreateHeadedTask = NonNullable<Parameters<typeof startAgentTask>[0]['createHeadedTask']>;

afterEach(() => {
  setConfigOverride(null);
  clearConfigCache();
  agentTabManager.clearAll();
});

test('a retired default blocks implicit programmatic and scheduled tasks, but explicit local choices work', async () => {
  setConfigOverride({ agents: {}, retiredSelections: { default: true }, profiles: [
    { id: 'paid', name: 'Remote', provider: 'openai-oauth', modelId: 'remote', isBuiltin: false },
  ] });
  await assert.rejects(resolveAgentModelConfig(), /Choose a provider/);
  const local = { provider: 'local' as const, modelId: 'mine', baseURL: 'http://localhost:11434/v1' };
  assert.deepEqual(await resolveAgentModelConfig(local), local);
  await assert.rejects(resolveAgentModelConfig({ provider: 'hosted', modelId: 'interpreter-smart' }), /Choose a provider/);
});

describe('resumeAgentTaskThread caller ownership', () => {
  const modelConfig = { provider: 'api' as const, modelId: 'test-model',
    apiFormat: 'openai' as const, baseURL: 'https://example.test/v1' };

  test('does not manufacture a binding for an existing native thread with no retained caller', async () => {
    const service = getCodexService();
    const original = service.readThreadShell;
    service.readThreadShell = async () => { throw new Error('native thread absent'); };
    try {
      await assert.rejects(resumeAgentTaskThread({ threadId: 'thr_unbound',
        workspace: '/tmp/owned-workspace', modelConfig }), /caller is unavailable/);
      assert.equal(agentTabManager.getBindingForThread('thr_unbound'), undefined);
    } finally { service.readThreadShell = original; }
  });

  test('preserves the original binding when workspace or model scope differs', async () => {
    agentTabManager.bindThread({ agentId: 'original-agent', callerToken: 'agtok_original',
      threadId: 'thr_bound', workspacePath: '/tmp/owned-workspace', modelConfig,
      allowedToolNames: ['builtin-interpreter.interpreter_goal_revision_get'] });
    const original = agentTabManager.getBindingForThread('thr_bound');
    await assert.rejects(resumeAgentTaskThread({ threadId: 'thr_bound',
      workspace: '/tmp/other-workspace', modelConfig }), /owner scope differs/);
    await assert.rejects(resumeAgentTaskThread({ threadId: 'thr_bound',
      workspace: '/tmp/owned-workspace', modelConfig: { ...modelConfig, modelId: 'other-model' } }),
    /owner scope differs/);
    assert.equal(agentTabManager.getBindingForThread('thr_bound'), original);
  });
});

describe('resumeAgentTaskThread shell environment', () => {
  const modelConfig = { provider: 'api' as const, modelId: 'test-model',
    apiFormat: 'openai' as const, baseURL: 'https://example.test/v1' };
  const threadId = '00000000-0000-4000-8000-0000000000e1';
  const workspace = '/tmp/owned-workspace';

  async function withStubbedResume<T>(
    run: (resumes: Array<Parameters<CodexService['resumeThread']>[0]>) => Promise<T>,
  ): Promise<T> {
    const service = getCodexService();
    const original = { ensureProvider: service.ensureProvider, resumeThread: service.resumeThread,
      readThreadShell: service.readThreadShell };
    const resumes: Array<Parameters<CodexService['resumeThread']>[0]> = [];
    service.ensureProvider = async () => {};
    service.readThreadShell = async () => { throw new Error('native thread absent'); };
    service.resumeThread = async (options) => {
      resumes.push(options);
      return options.threadId;
    };
    try { return await run(resumes); }
    finally { Object.assign(service, original); }
  }

  afterEach(() => setServerPort(0));

  test('recovers an older unloaded thread with a scoped, executable CLI on the same identity', async () => {
    setServerPort(43_212);
    const olderThreadId = '00000000-0000-4000-8000-0000000000e8';
    const service = getCodexService();
    const original = { ensureProvider: service.ensureProvider, resumeThread: service.resumeThread,
      readThreadShell: service.readThreadShell };
    let resumed: Parameters<CodexService['resumeThread']>[0] | undefined;
    service.ensureProvider = async () => {};
    service.readThreadShell = async () => ({ id: olderThreadId, cwd: workspace,
      status: 'notLoaded' } as Awaited<ReturnType<CodexService['readThreadShell']>>);
    service.resumeThread = async options => { resumed = options; return options.threadId; };
    try {
      assert.deepEqual(await resumeAgentTaskThread({ threadId: olderThreadId,
        workspace, modelConfig }), { threadId: olderThreadId });
      assert.equal(resumed?.threadId, olderThreadId);
      assert.equal(resumed?.requireUnloadedShellPolicy, true);
      const binding = agentTabManager.getBindingForThread(olderThreadId);
      const policy = resumed?.config?.shell_environment_policy as { set: Record<string, string> };
      assert.equal(policy.set[INTERPRETER_CALLER_TOKEN_ENV], binding?.callerToken);
      assert.equal(policy.set[INTERPRETER_CLI_SERVER_CONNECTION_ENV],
        buildInterpreterCliServerConnection(43_212, {
          transport: resolveAgentInterpreterCliTransport(process.platform),
        }));
      if (process.platform !== 'win32') {
        const result = spawnSync('/bin/sh', ['-c', 'interpreter-app --help'], {
          env: { ...process.env, ...policy.set }, encoding: 'utf8', timeout: 5_000,
        });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stderr, /interpreter-app tools/);
      }
    } finally { Object.assign(service, original); }
  });

  test('does not leave a caller behind when an unloaded resume refuses its CLI policy', async () => {
    const olderThreadId = '00000000-0000-4000-8000-0000000000e9';
    const service = getCodexService();
    const original = { ensureProvider: service.ensureProvider, resumeThread: service.resumeThread,
      readThreadShell: service.readThreadShell };
    service.ensureProvider = async () => {};
    service.readThreadShell = async () => ({ id: olderThreadId, cwd: workspace,
      status: 'notLoaded' } as Awaited<ReturnType<CodexService['readThreadShell']>>);
    service.resumeThread = async () => { throw new Error('native policy refused'); };
    try {
      await assert.rejects(resumeAgentTaskThread({ threadId: olderThreadId,
        workspace, modelConfig }), /native policy refused/);
      assert.equal(agentTabManager.getBindingForThread(olderThreadId), undefined);
    } finally { Object.assign(service, original); }
  });

  test('does not rotate the caller or resume an older loaded thread', async () => {
    const olderThreadId = '00000000-0000-4000-8000-0000000000ea';
    const service = getCodexService();
    const original = { readThreadShell: service.readThreadShell, resumeThread: service.resumeThread };
    let resumed = false;
    service.readThreadShell = async () => ({ id: olderThreadId, cwd: workspace,
      status: 'active' } as Awaited<ReturnType<CodexService['readThreadShell']>>);
    service.resumeThread = async () => { resumed = true; return olderThreadId; };
    try {
      await assert.rejects(resumeAgentTaskThread({ threadId: olderThreadId,
        workspace, modelConfig }), /caller is unavailable/);
      assert.equal(agentTabManager.getBindingForThread(olderThreadId), undefined);
      assert.equal(resumed, false);
    } finally { Object.assign(service, original); }
  });

  test('carries the thread\'s existing caller and the current app CLI connection', async () => {
    setServerPort(43_211);
    agentTabManager.bindThread({ agentId: 'original-agent', callerToken: 'agtok_existing_caller',
      threadId, workspacePath: workspace, modelConfig });
    const original = agentTabManager.getBindingForThread(threadId);
    await withStubbedResume(async (resumes) => {
      assert.deepEqual(await resumeAgentTaskThread({ threadId, workspace, modelConfig }), { threadId });
      assert.equal(resumes.length, 1);
      assert.equal(resumes[0]?.callerBoundShellPolicy, true);
      assert.equal(resumes[0]?.coldShellPolicy, undefined);
      const config = resumes[0]?.config as {
        mcp_servers: unknown; shell_environment_policy: { set: Record<string, string> } };
      assert.deepEqual(config.mcp_servers, {});
      const set = config.shell_environment_policy.set;
      assert.equal(set[INTERPRETER_CALLER_TOKEN_ENV], 'agtok_existing_caller');
      assert.equal(set[INTERPRETER_CLI_SERVER_CONNECTION_ENV], buildInterpreterCliServerConnection(43_211, {
        transport: resolveAgentInterpreterCliTransport(process.platform),
      }));
      const launcherDir = path.dirname(set[INTERPRETER_CLI_PATH_ENV]);
      const pathKey = Object.keys(set).find(key => key.toUpperCase() === 'PATH')!;
      assert.equal(set[pathKey].split(path.delimiter)[0], launcherDir);
    });
    // The caller identity and binding are unchanged.
    assert.equal(agentTabManager.getBindingForThread(threadId), original);
    assert.equal(agentTabManager.getBindingForCallerToken('agtok_existing_caller')?.threadId, threadId);
  });

  test('a bound idle resume verifies sparse native repair before resuming without replacing its owner', async () => {
    const service = getCodexService();
    const original = { readNativeCustody: service.readNativeCustody,
      readThreadCallerPolicy: service.readThreadCallerPolicy,
      repairThreadCallerPolicy: service.repairThreadCallerPolicy };
    const generation = `sha256:${'a'.repeat(64)}`;
    const nextGeneration = `sha256:${'b'.repeat(64)}`;
    const binding = agentTabManager.bindThread({ agentId: 'original-agent',
      callerToken: 'agtok_existing_caller', threadId, workspacePath: workspace, modelConfig });
    const steps: string[] = [];
    let reads = 0;
    service.readNativeCustody = async () => ({ status: 'idle', queuedSubmissionCount: 0 }) as any;
    service.readThreadCallerPolicy = async () => {
      steps.push('read');
      return { contractVersion: 1, threadId, availability: 'available', ownerIdentity: threadId,
        unavailableReason: null, policyGeneration: reads++ ? nextGeneration : generation,
        keyPresence: { interpreterCliPath: true, interpreterCliServerConnection: reads > 1,
          interpreterCallerToken: true, path: true } };
    };
    service.repairThreadCallerPolicy = async (_id, expected, values) => {
      steps.push('repair');
      assert.equal(expected, generation);
      assert.deepEqual(Object.keys(values), ['interpreterCliServerConnection']);
      return { contractVersion: 1, threadId, availability: 'available', ownerIdentity: threadId,
        unavailableReason: null, policyGeneration: nextGeneration,
        keyPresence: { interpreterCliPath: true, interpreterCliServerConnection: true,
          interpreterCallerToken: true, path: true }, repaired: true };
    };
    try {
      await withStubbedResume(async resumes => {
        await resumeAgentTaskThread({ threadId, workspace, modelConfig });
        steps.push('resumed');
        assert.equal(resumes.length, 1);
      });
      assert.deepEqual(steps, ['read', 'repair', 'read', 'resumed']);
      assert.equal(agentTabManager.getBindingForThread(threadId), binding);
    } finally { Object.assign(service, original); }
  });

  test('native active refusal does not prevent the ordinary admitted resume', async () => {
    const service = getCodexService();
    const original = { readNativeCustody: service.readNativeCustody,
      readThreadCallerPolicy: service.readThreadCallerPolicy,
      repairThreadCallerPolicy: service.repairThreadCallerPolicy };
    agentTabManager.bindThread({ agentId: 'original-agent',
      callerToken: 'agtok_existing_caller', threadId, workspacePath: workspace, modelConfig });
    let repairs = 0;
    service.readNativeCustody = async () => ({ status: 'active', queuedSubmissionCount: 0 }) as any;
    service.readThreadCallerPolicy = async () => ({ contractVersion: 1, threadId,
      availability: 'available', ownerIdentity: threadId, unavailableReason: null,
      policyGeneration: `sha256:${'a'.repeat(64)}`,
      keyPresence: { interpreterCliPath: true, interpreterCliServerConnection: false,
        interpreterCallerToken: true, path: true } });
    service.repairThreadCallerPolicy = async () => { repairs++; throw Error('unexpected'); };
    try {
      await withStubbedResume(async resumes => {
        await resumeAgentTaskThread({ threadId, workspace, modelConfig });
        assert.equal(resumes.length, 1);
      });
      assert.equal(repairs, 0);
    } finally { Object.assign(service, original); }
  });

  test('keeps a delegated caller on its ordinary resume without a shell policy', async () => {
    agentTabManager.bindThread({ agentId: 'delegated-agent', callerToken: 'agtok_delegated_caller',
      threadId, workspacePath: workspace, modelConfig,
      parentOwner: { approvalOwnerKind: 'normal-agent', agentId: 'parent-agent', windowSessionKey: null,
        workspacePath: workspace } });
    await withStubbedResume(async (resumes) => {
      await resumeAgentTaskThread({ threadId, workspace, modelConfig });
      assert.equal(resumes.length, 1);
      assert.equal('callerBoundShellPolicy' in (resumes[0] ?? {}), false);
      assert.equal('shell_environment_policy' in (resumes[0]?.config ?? {}), false);
    });
  });

  test('does not resume when the binding cannot be verified', async () => {
    await withStubbedResume(async (resumes) => {
      await assert.rejects(resumeAgentTaskThread({ threadId, workspace, modelConfig }),
        /caller is unavailable/);
      agentTabManager.bindThread({ agentId: 'original-agent', callerToken: 'agtok_existing_caller',
        threadId, workspacePath: workspace, modelConfig });
      await assert.rejects(resumeAgentTaskThread({ threadId, workspace: '/tmp/other-workspace', modelConfig }),
        /owner scope differs/);
      await assert.rejects(resumeAgentTaskThread({ threadId, workspace,
        modelConfig: { ...modelConfig, modelId: 'other-model' } }), /owner scope differs/);
      assert.equal(resumes.length, 0);
    });
  });
});

const coldBindGeneration = 7;

function stubConnectedUnloadedThread() {
  const client = getCodexClient();
  const generation = spyOn(client, 'connectedRuntimeGeneration').mockReturnValue(coldBindGeneration);
  const loaded = spyOn(client, 'threadLoadedList').mockImplementation(async (params, expectedGeneration) => {
    assert.equal(expectedGeneration, coldBindGeneration);
    assert.equal(params?.cursor, null);
    return { data: [], nextCursor: null };
  });
  return () => {
    loaded.mockRestore();
    generation.mockRestore();
  };
}

function coldResumeBoundary(service: CodexService) {
  return service as unknown as { resumeAdmittedThread(
    options: Parameters<CodexService['resumeThread']>[0], beforeDispatch?: () => void, generation?: number,
  ): Promise<string> };
}

describe('coldBindAgentTaskThread caller carrier', () => {
  for (const prior of [{}, { toolProfileId: 'profile-narrow' }]) test(
    `still binds a fresh caller through the guarded cold shell policy (${prior.toolProfileId ?? 'open'})`,
    async () => {
    const threadId = prior.toolProfileId
      ? '00000000-0000-4000-8000-0000000000e3' : '00000000-0000-4000-8000-0000000000e2';
    const workspace = '/tmp/owned-workspace';
    agentTabManager.bindThread({ agentId: 'original-agent', callerToken: 'agtok_prior_caller',
      threadId, workspacePath: workspace, ...prior });
    const service = getCodexService();
    const boundary = coldResumeBoundary(service);
    const originalResume = boundary.resumeAdmittedThread;
    const original = {
      readColdCallerThread: service.readColdCallerThread, readNativeCustody: service.readNativeCustody,
      readGlobalNativeCustody: service.readGlobalNativeCustody,
    };
    const resumes: Array<Parameters<CodexService['resumeThread']>[0]> = [];
    service.readColdCallerThread = (async () => ({ id: threadId, cwd: workspace })) as never;
    service.readNativeCustody = (async () => ({ status: 'notLoaded', queuedSubmissionCount: 0 })) as never;
    service.readGlobalNativeCustody = (async () => {
      throw new Error('Unrelated native queues must not be inspected');
    }) as never;
    const restoreConnection = stubConnectedUnloadedThread();
    boundary.resumeAdmittedThread = async (options, beforeDispatch, generation) => {
      assert.equal(generation, coldBindGeneration);
      beforeDispatch?.();
      resumes.push(options);
      return options.threadId;
    };
    try {
      await coldBindAgentTaskThread({ threadId, workspace });
    } finally {
      restoreConnection();
      boundary.resumeAdmittedThread = originalResume;
      Object.assign(service, original);
    }
    assert.equal(resumes.length, 1);
    assert.equal(resumes[0]?.coldShellPolicy, true);
    assert.equal(resumes[0]?.callerBoundShellPolicy, undefined);
    const token = (resumes[0]?.config as { shell_environment_policy: { set: Record<string, string> } })
      .shell_environment_policy.set[INTERPRETER_CALLER_TOKEN_ENV];
    assert.notEqual(token, 'agtok_prior_caller');
    assert.equal(agentTabManager.getBindingForThread(threadId)?.callerToken, token);
    // The operator cold bind carries the prior caller's scope, never a wider one.
    assert.equal(agentTabManager.getBindingForThread(threadId)?.toolProfileId, prior.toolProfileId);
  });

  test('target queue and pre-dispatch failure preserve prior scope; lost reply keeps the new carrier fenced', async () => {
    const threadId = '00000000-0000-4000-8000-0000000000e4';
    const workspace = '/tmp/owned-workspace';
    const priorToken = 'agtok_prior_target_queue';
    agentTabManager.bindThread({ agentId: 'original-agent', callerToken: priorToken,
      threadId, workspacePath: workspace, toolProfileId: 'profile-narrow' });
    const service = getCodexService();
    const boundary = coldResumeBoundary(service);
    const originalResume = boundary.resumeAdmittedThread;
    const original = {
      readColdCallerThread: service.readColdCallerThread, readNativeCustody: service.readNativeCustody,
      readGlobalNativeCustody: service.readGlobalNativeCustody,
    };
    let pending = true;
    let resumed = 0;
    service.readColdCallerThread = (async () => ({ id: threadId, cwd: workspace })) as never;
    service.readNativeCustody = (async () => ({ status: 'notLoaded',
      queuedSubmissionCount: pending ? 1 : 0 })) as never;
    service.readGlobalNativeCustody = (async () => {
      throw new Error('Unrelated native queues must not be inspected');
    }) as never;
    let dispatched = 0;
    let loseReply = false;
    let arrivingAgent: string | undefined;
    const unrelatedAgent = 'cold-bind-unrelated-agent';
    const restoreConnection = stubConnectedUnloadedThread();
    boundary.resumeAdmittedThread = async (_options, beforeDispatch, generation) => {
      assert.equal(generation, coldBindGeneration);
      resumed++;
      if (!messageQueueStore.hasQueue(unrelatedAgent)) messageQueueStore.add(unrelatedAgent, 'unrelated input');
      if (arrivingAgent) {
        messageQueueStore.add(arrivingAgent, 'synthetic queued input');
        beforeDispatch?.();
        dispatched++;
        return threadId;
      }
      if (loseReply) {
        beforeDispatch?.();
        dispatched++;
        throw new Error('synthetic lost reply');
      }
      throw new Error('Native loaded identity changed before resume');
    };
    try {
      await assert.rejects(coldBindAgentTaskThread({ threadId, workspace }),
        /Cold caller bind requires/);
      assert.equal(resumed, 0);
      assert.equal(agentTabManager.getBindingForThread(threadId)?.callerToken, priorToken);
      pending = false;
      await assert.rejects(coldBindAgentTaskThread({ threadId, workspace }),
        /Native loaded identity changed before resume/);
      assert.equal(resumed, 1);
      assert.equal(agentTabManager.getBindingForThread(threadId)?.callerToken, priorToken);
      assert.equal(agentTabManager.getBindingForThread(threadId)?.toolProfileId, 'profile-narrow');
      assert.equal(dispatched, 0);
      arrivingAgent = 'original-agent';
      await assert.rejects(coldBindAgentTaskThread({ threadId, workspace }), ColdCallerInputPending);
      assert.equal(dispatched, 0);
      assert.equal(agentTabManager.getBindingForThread(threadId)?.callerToken, priorToken);
      assert.equal(messageQueueStore.peek(arrivingAgent), 'synthetic queued input');
      messageQueueStore.clear(arrivingAgent);
      loseReply = true;
      arrivingAgent = undefined;
      await assert.rejects(coldBindAgentTaskThread({ threadId, workspace }), ColdCallerResumeUnconfirmed);
      const retained = agentTabManager.getBindingForThread(threadId);
      assert.ok(retained);
      assert.notEqual(retained.callerToken, priorToken);
      assert.equal(retained.toolProfileId, 'profile-narrow');
      await assert.rejects(coldBindAgentTaskThread({ threadId, workspace }), /transition_in_progress/);
      assert.equal(dispatched, 1);
      assert.equal(messageQueueStore.peek(unrelatedAgent), 'unrelated input');
      assert.equal(agentTabManager.getBindingForThread(threadId)?.callerToken, retained.callerToken);
    } finally {
      restoreConnection();
      messageQueueStore.clear('original-agent');
      messageQueueStore.clear(unrelatedAgent);
      boundary.resumeAdmittedThread = originalResume;
      Object.assign(service, original);
    }
  });
});

describe('unloaded thread carrier keeps the prior caller scope', () => {
  // Persisted caller scopes exist on Linux hosts only.
  const linuxTest = process.platform === 'linux' ? test : test.skip;
  const workspace = '/tmp/carrier-workspace/project';
  const olderWorkspace = '/tmp/carrier-workspace';
  const modelConfig = { provider: 'api' as const, modelId: 'test-model',
    apiFormat: 'openai' as const, baseURL: 'https://example.test/v1' };
  const narrowTools = ['builtin-interpreter__interpreter_goal_revision_get'];
  let dataDir = '';
  let priorDataDir: string | undefined;
  let sequence = 0;

  beforeEach(() => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'carrier-scope-'));
    priorDataDir = process.env.INTERPRETER_USER_DATA_DIR;
    process.env.INTERPRETER_USER_DATA_DIR = dataDir;
  });

  afterEach(() => {
    agentTabManager.clearAll();
    if (priorDataDir === undefined) delete process.env.INTERPRETER_USER_DATA_DIR;
    else process.env.INTERPRETER_USER_DATA_DIR = priorDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  const newThreadId = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;

  function persistPrior(threadId: string, scope: {
    workspacePath?: string; allowedToolNames?: string[]; toolProfileId?: string;
    modelConfig?: typeof modelConfig;
  } = {}): string {
    const callerToken = `agtok_prior_${++sequence}_abcdefgh`;
    persistNativeCallerBinding({ agentId: `prior-${sequence}`, callerToken, threadId,
      workspacePath: scope.workspacePath ?? workspace,
      ...(scope.allowedToolNames ? { allowedToolNames: scope.allowedToolNames } : {}),
      ...(scope.toolProfileId ? { toolProfileId: scope.toolProfileId } : {}),
      ...(scope.modelConfig ? { modelConfig: scope.modelConfig } : {}) }, dataDir);
    return callerToken;
  }

  const prepare = (threadId: string) =>
    prepareUnloadedThreadCarrier({ service: {} as CodexService, threadId, cwd: workspace });

  function policyToken(carrier: { shellPolicy: unknown }): string {
    const policy = carrier.shellPolicy as { set: Record<string, string> };
    assert.ok(policy.set[INTERPRETER_CLI_SERVER_CONNECTION_ENV]);
    assert.ok(policy.set[INTERPRETER_CLI_PATH_ENV]);
    return policy.set[INTERPRETER_CALLER_TOKEN_ENV];
  }

  test('a restricted live caller is replaced by a fresh caller with the same scope', async () => {
    const threadId = newThreadId();
    agentTabManager.bindThread({ agentId: 'prior-live', callerToken: 'agtok_prior_live_caller', threadId,
      workspacePath: workspace, toolProfileId: 'profile-narrow', modelConfig });
    const carrier = await prepare(threadId);
    const token = policyToken(carrier);
    assert.notEqual(token, 'agtok_prior_live_caller');
    const binding = agentTabManager.getBindingForThread(threadId);
    assert.equal(binding?.callerToken, token);
    assert.equal(binding?.toolProfileId, 'profile-narrow');
    assert.equal(binding?.allowedToolNames, undefined);
    assert.deepEqual(binding?.modelConfig, modelConfig);
    carrier.commit();
    assert.equal(agentTabManager.getBindingForCallerToken('agtok_prior_live_caller'), undefined);
    assert.equal(agentTabManager.getBindingForCallerToken(token)?.toolProfileId, 'profile-narrow');
  });

  test('rollback restores the restricted live caller', async () => {
    const threadId = newThreadId();
    agentTabManager.bindThread({ agentId: 'prior-live', callerToken: 'agtok_prior_live_caller', threadId,
      workspacePath: workspace, allowedToolNames: narrowTools });
    const carrier = await prepare(threadId);
    const token = policyToken(carrier);
    carrier.rollback();
    assert.equal(agentTabManager.getBindingForThread(threadId)?.callerToken, 'agtok_prior_live_caller');
    assert.deepEqual(agentTabManager.getBindingForThread(threadId)?.allowedToolNames, narrowTools);
    assert.equal(agentTabManager.getBindingForCallerToken(token), undefined);
  });

  linuxTest('persisted callers with one scope give a fresh caller of that scope and leave one record', async () => {
    const threadId = newThreadId();
    for (let i = 0; i < 3; i++) persistPrior(threadId, { toolProfileId: 'profile-narrow', modelConfig });
    const carrier = await prepare(threadId);
    const token = policyToken(carrier);
    const binding = agentTabManager.getBindingForThread(threadId);
    assert.equal(binding?.callerToken, token);
    assert.equal(binding?.toolProfileId, 'profile-narrow');
    assert.equal(binding?.allowedToolNames, undefined);
    assert.deepEqual(binding?.modelConfig, { provider: modelConfig.provider, modelId: modelConfig.modelId });
    carrier.commit();
    assert.deepEqual(listNativeCallerScopesForThread(threadId, dataDir), [{ workspacePath: workspace,
      toolProfileId: 'profile-narrow', model: { provider: modelConfig.provider, modelId: modelConfig.modelId } }]);
  });

  const recordBytes = (token: string) => readFileSync(path.join(dataDir, 'native-caller-bindings',
    `${createHash('sha256').update(token).digest('hex')}.json`), 'utf8');

  linuxTest('older same-scope callers in a parent workspace do not block the fresh caller and are kept', async () => {
    const threadId = newThreadId();
    for (let i = 0; i < 15; i++) persistPrior(threadId, { toolProfileId: 'profile-narrow' });
    for (let i = 0; i < 9; i++) persistPrior(threadId, { toolProfileId: 'profile-narrow', workspacePath: olderWorkspace });
    const carrier = await prepare(threadId);
    const token = policyToken(carrier);
    assert.equal(agentTabManager.getBindingForThread(threadId)?.toolProfileId, 'profile-narrow');
    assert.equal(carrier.commit(), 15);
    const remaining = listNativeCallerScopesForThread(threadId, dataDir);
    assert.deepEqual(remaining.filter(record => record.workspacePath === workspace), [{ workspacePath: workspace,
      toolProfileId: 'profile-narrow' }]);
    assert.equal(remaining.filter(record => record.workspacePath === olderWorkspace).length, 9);
    assert.equal(remaining.length, 10);
    assert.ok(recordBytes(token));
  });

  linuxTest('a same-scope caller in another workspace is left byte for byte after commit', async () => {
    for (const scope of [{ toolProfileId: 'profile-narrow', modelConfig }, {}]) {
      const threadId = newThreadId();
      const current = [persistPrior(threadId, scope), persistPrior(threadId, scope)];
      const other = persistPrior(threadId, { ...scope, workspacePath: olderWorkspace });
      const otherBytes = recordBytes(other);
      const carrier = await prepare(threadId);
      const token = policyToken(carrier);
      assert.equal(agentTabManager.getBindingForThread(threadId)?.toolProfileId, scope.toolProfileId);
      assert.equal(carrier.commit(), 2);
      // Only this workspace's older callers were replaced by the fresh one.
      assert.equal(recordBytes(other), otherBytes);
      for (const prior of current) assert.throws(() => recordBytes(prior), /ENOENT/);
      assert.ok(recordBytes(token));
      const remaining = listNativeCallerScopesForThread(threadId, dataDir);
      assert.equal(remaining.length, 2);
      assert.equal(remaining.filter(record => record.workspacePath === workspace).length, 1);
      assert.equal(remaining.filter(record => record.workspacePath === olderWorkspace).length, 1);
    }
  });

  linuxTest('the operator cold bind keeps a same-scope caller of another workspace', async () => {
    const threadId = newThreadId();
    persistPrior(threadId, { toolProfileId: 'profile-narrow' });
    const other = persistPrior(threadId, { toolProfileId: 'profile-narrow', workspacePath: olderWorkspace });
    const otherBytes = recordBytes(other);
    const service = getCodexService();
    const boundary = coldResumeBoundary(service);
    const originalResume = boundary.resumeAdmittedThread;
    const original = {
      readColdCallerThread: service.readColdCallerThread, readNativeCustody: service.readNativeCustody,
      readGlobalNativeCustody: service.readGlobalNativeCustody,
    };
    service.readColdCallerThread = (async () => ({ id: threadId, cwd: workspace })) as never;
    service.readNativeCustody = (async () => ({ status: 'notLoaded', queuedSubmissionCount: 0 })) as never;
    service.readGlobalNativeCustody = (async () => ({ queuedSubmissionCount: 0, loadedThreadIds: [],
      threads: [{ threadId }] })) as never;
    const restoreConnection = stubConnectedUnloadedThread();
    boundary.resumeAdmittedThread = async (options, beforeDispatch, generation) => {
      assert.equal(generation, coldBindGeneration);
      beforeDispatch?.();
      return options.threadId;
    };
    try {
      const result = await coldBindAgentTaskThread({ threadId, workspace });
      assert.equal(result.revokedPriorBindings, 1);
    } finally {
      restoreConnection();
      boundary.resumeAdmittedThread = originalResume;
      Object.assign(service, original);
    }
    assert.equal(recordBytes(other), otherBytes);
    assert.equal(agentTabManager.getBindingForThread(threadId)?.toolProfileId, 'profile-narrow');
    assert.equal(listNativeCallerScopesForThread(threadId, dataDir).length, 2);
  });

  linuxTest('persisted callers of one scope but different models are refused and nothing is revoked', async () => {
    for (const models of [
      [modelConfig, { ...modelConfig, modelId: 'other-model' }],
      [modelConfig, undefined],
    ]) {
      const threadId = newThreadId();
      for (const model of models) persistPrior(threadId, { allowedToolNames: narrowTools, modelConfig: model });
      await assert.rejects(prepare(threadId), /disagree on model/);
      assert.equal(agentTabManager.getBindingForThread(threadId), undefined);
      assert.equal(listNativeCallerScopesForThread(threadId, dataDir).length, 2);
    }
  });

  linuxTest('persisted callers that disagree on scope are refused and nothing is revoked', async () => {
    for (const scopes of [
      [{ toolProfileId: 'profile-a' }, { toolProfileId: 'profile-b' }],
      [{}, { toolProfileId: 'profile-a' }],
      [{ allowedToolNames: narrowTools }, {}],
    ]) {
      const threadId = newThreadId();
      for (const scope of scopes) persistPrior(threadId, scope);
      await assert.rejects(prepare(threadId), /scope differs/);
      assert.equal(agentTabManager.getBindingForThread(threadId), undefined);
      assert.equal(listNativeCallerScopesForThread(threadId, dataDir).length, 2);
    }
  });

  linuxTest('an older caller in another workspace with a different scope is refused', async () => {
    const consistent = newThreadId();
    persistPrior(consistent, { toolProfileId: 'profile-a' });
    persistPrior(consistent, { toolProfileId: 'profile-b', workspacePath: olderWorkspace });
    await assert.rejects(prepare(consistent), /different tool scope/);
    // With no caller in this workspace the chosen scope is open, which a
    // restricted older caller must not be widened to.
    const onlyOlder = newThreadId();
    persistPrior(onlyOlder, { toolProfileId: 'profile-a', workspacePath: olderWorkspace });
    await assert.rejects(prepare(onlyOlder), /different tool scope/);
    for (const threadId of [consistent, onlyOlder]) {
      assert.equal(agentTabManager.getBindingForThread(threadId), undefined);
    }
    assert.equal(listNativeCallerScopesForThread(consistent, dataDir).length, 2);
    assert.equal(listNativeCallerScopesForThread(onlyOlder, dataDir).length, 1);
  });

  test('a thread with no prior caller still gets an open fresh caller', async () => {
    const threadId = newThreadId();
    const carrier = await prepare(threadId);
    const binding = agentTabManager.getBindingForThread(threadId);
    assert.equal(binding?.callerToken, policyToken(carrier));
    assert.equal(binding?.allowedToolNames, undefined);
    assert.equal(binding?.toolProfileId, undefined);
    assert.equal(binding?.modelConfig, undefined);
    carrier.commit();
  });

  test('a delegated, window-scoped or other-workspace live caller is still refused', async () => {
    const parentOwner = { approvalOwnerKind: 'normal-agent' as const, agentId: 'parent-agent',
      windowSessionKey: null, workspacePath: workspace };
    for (const extra of [{ parentOwner }, { windowSessionKey: 'window-a' }, { workspacePath: olderWorkspace }]) {
      const threadId = newThreadId();
      agentTabManager.bindThread({ agentId: `prior-${threadId}`, callerToken: `agtok_live_${sequence}_abcdefgh`,
        threadId, workspacePath: workspace, ...extra });
      const original = agentTabManager.getBindingForThread(threadId);
      await assert.rejects(prepare(threadId), /owner or tool scope differs/);
      assert.equal(agentTabManager.getBindingForThread(threadId), original);
    }
  });

  linuxTest('a restricted prior caller never yields an open or different fresh caller', async () => {
    const priors = [
      { toolProfileId: 'profile-narrow' },
      { allowedToolNames: narrowTools },
      { allowedToolNames: [...narrowTools, 'builtin-interpreter__interpreter_browser_page_inspect'].reverse(),
        toolProfileId: 'profile-narrow' },
    ];
    for (const prior of priors) {
      for (const live of [true, false]) {
        const threadId = newThreadId();
        if (live) {
          agentTabManager.bindThread({ agentId: `prior-${threadId}`, callerToken: `agtok_live_${sequence}_abcdefgh`,
            threadId, workspacePath: workspace, ...prior });
        } else {
          persistPrior(threadId, prior);
          persistPrior(threadId, prior);
        }
        const carrier = await prepare(threadId);
        const binding = agentTabManager.getBindingForThread(threadId);
        assert.equal(binding?.callerToken, policyToken(carrier));
        assert.ok(binding?.toolProfileId || binding?.allowedToolNames?.length, 'fresh caller must not be open');
        assert.equal(binding?.toolProfileId, prior.toolProfileId);
        assert.deepEqual([...(binding?.allowedToolNames ?? [])].sort(), [...(prior.allowedToolNames ?? [])].sort());
        carrier.commit();
        const remaining = listNativeCallerScopesForThread(threadId, dataDir);
        assert.equal(remaining.length, 1);
        assert.equal(remaining[0]?.toolProfileId, prior.toolProfileId);
      }
    }
  });
});

describe('forkAgentTaskThread caller carrier', () => {
  const modelConfig = { provider: 'api' as const, modelId: 'test-model',
    apiFormat: 'openai' as const, baseURL: 'https://example.test/v1' };

  async function withStubbedFork<T>(run: (forks: Array<Record<string, unknown>>) => Promise<T>): Promise<T> {
    const service = getCodexService();
    const original = { ensureProvider: service.ensureProvider, forkThread: service.forkThread };
    const forks: Array<Record<string, unknown>> = [];
    service.ensureProvider = async () => {};
    service.forkThread = async (options) => {
      forks.push(options as unknown as Record<string, unknown>);
      return '00000000-0000-4000-8000-0000000000f2';
    };
    try { return await run(forks); }
    finally { Object.assign(service, original); }
  }

  test('gives the new forked thread a fresh app CLI shell policy and registers its caller', async () => {
    await withStubbedFork(async (forks) => {
      const result = await forkAgentTaskThread({ threadId: '00000000-0000-4000-8000-0000000000f1',
        lastTurnId: 'turn_source', workspace: '/tmp/owned-workspace', modelConfig });
      assert.equal(result.threadId, '00000000-0000-4000-8000-0000000000f2');
      const binding = agentTabManager.getBindingForThread(result.threadId);
      assert.ok(binding);
      try {
        assert.equal(binding.workspacePath, '/tmp/owned-workspace');
        const policy = (forks[0]?.config as { shell_environment_policy: { set: Record<string, string> } })
          .shell_environment_policy;
        assert.equal(policy.set[INTERPRETER_CALLER_TOKEN_ENV], binding.callerToken);
        assert.ok(policy.set[INTERPRETER_CLI_SERVER_CONNECTION_ENV]);
        const launcherDir = path.dirname(policy.set[INTERPRETER_CLI_PATH_ENV]);
        const pathKey = Object.keys(policy.set).find(key => key.toUpperCase() === 'PATH')!;
        assert.equal(policy.set[pathKey].split(path.delimiter)[0], launcherDir);
      } finally {
        agentTabManager.disposeBinding(binding.callerToken);
      }
    });
  });

  test('forks a source whose caller has a narrower tool scope without a new caller', async () => {
    const sourceThreadId = '00000000-0000-4000-8000-0000000000f3';
    const callerToken = 'agtok_restricted_source_caller';
    agentTabManager.bindThread({ agentId: 'restricted-agent', callerToken, threadId: sourceThreadId,
      workspacePath: '/tmp/owned-workspace', allowedToolNames: ['builtin-interpreter.interpreter_goal_revision_get'] });
    try {
      await withStubbedFork(async (forks) => {
        const forked = await forkAgentTaskThread({ threadId: sourceThreadId, lastTurnId: 'turn_source',
          workspace: '/tmp/owned-workspace', modelConfig });
        assert.equal(forks.length, 1);
        const config = (forks[0]?.config ?? {}) as Record<string, unknown>;
        assert.equal('shell_environment_policy' in config, false);
        assert.equal(agentTabManager.getBindingForThread(forked.threadId), undefined);
      });
    } finally {
      agentTabManager.disposeBinding(callerToken);
    }
  });
});

describe('startAgentTask', () => {
  const modelConfig = {
    provider: 'local',
    modelId: 'test-headed-model',
    baseURL: 'http://localhost:11434/v1',
  } as const;

  test('rejects a retired headed destination before dispatching to the renderer', async () => {
    let calls = 0;
    await assert.rejects(() => startAgentTask({
      mode: 'headed',
      threadId: 'thr_resume',
      modelConfig: { provider: 'hosted', modelId: 'test-headed-model' },
      createHeadedTask: async () => {
        calls++;
        throw new Error('Unexpected renderer dispatch');
      },
    }), /Choose a provider/);
    assert.equal(calls, 0);
  });

  test('forwards workspace to headed tasks and waits for renderer acknowledgement', async () => {
    let receivedArgs: unknown[] = [];
    const createHeadedTask = (async (...args) => {
      receivedArgs = args;
      return {
        agentId: 'agent-headed',
        callerToken: 'agtok-headed',
        requestId: 'req-headed',
        threadId: 'thr_resume',
        messages: [],
      };
    }) as CreateHeadedTask;

    const result = await startAgentTask({
      mode: 'headed',
      threadId: 'thr_resume',
      workspace: '/tmp/headed-workspace',
      modelConfig,
      createHeadedTask,
    });

    assert.deepEqual(receivedArgs, [{
      initialMessage: undefined,
      systemPrompt: undefined,
      timeout: undefined,
      threadId: 'thr_resume',
      workspacePath: '/tmp/headed-workspace',
      modelConfig,
      activate: undefined,
      completionDisposition: undefined,
    }]);
    assert.equal(result.mode, 'headed');
    assert.equal(result.completed, true);
    assert.equal(result.agentId, 'agent-headed');
    assert.equal(result.threadId, 'thr_resume');
    assert.equal(result.messageCount, 0);
    assert.deepEqual(result.messages, []);
  });

  test('surfaces headed task failures when the renderer never acknowledges the tab', async () => {
    let calls = 0;
    const createHeadedTask: CreateHeadedTask = async options => {
      calls++;
      assert.deepEqual(options.modelConfig, modelConfig);
      assert.equal(options.timeout, 1000);
      throw new Error('Agent tab creation timed out after 1000ms');
    };

    await assert.rejects(
      () => startAgentTask({
        mode: 'headed',
        message: 'Open a headed task',
        timeoutMs: 1000,
        modelConfig,
        createHeadedTask,
      }),
      /Agent tab creation timed out after 1000ms/,
    );
    assert.equal(calls, 1);
  });

  test('preserves default-profile reasoning effort when deriving the model config', async () => {
    let receivedArgs: unknown[] = [];
    setConfigOverride({
      agents: {},
      profiles: [
        {
          id: 'profile-default',
          destinationRevision: 'test-default-revision',
          name: 'Programmatic Default',
          provider: 'api',
          modelId: 'gpt-5.4',
          apiFormat: 'openai',
          baseURL: 'https://api.openai.com/v1',
          isBuiltin: false,
          reasoningEffort: 'high',
        },
      ],
      defaultProfileId: 'profile-default',
    } as any);

    const createHeadedTask = (async (...args) => {
      receivedArgs = args;
      return {
        agentId: 'agent-reasoning',
        callerToken: 'agtok-reasoning',
        requestId: 'req-reasoning',
        threadId: 'thr_reasoning',
        messages: [],
      };
    }) as CreateHeadedTask;

    await startAgentTask({
      mode: 'headed',
      message: 'Use the default profile',
      workspace: '/tmp/programmatic-workspace',
      createHeadedTask,
    });

    assert.deepEqual(receivedArgs, [{
      initialMessage: 'Use the default profile',
      systemPrompt: undefined,
      timeout: undefined,
      threadId: undefined,
      workspacePath: '/tmp/programmatic-workspace',
      modelConfig: {
        profileId: 'profile-default',
        destinationRevision: 'test-default-revision',
        providerId: undefined,
        provider: 'api',
        modelId: 'gpt-5.4',
        harness: undefined,
        apiKey: undefined,
        baseURL: 'https://api.openai.com/v1',
        apiFormat: 'openai',
        codexProfileId: undefined,
        wireApi: 'responses',
        providerConfig: undefined,
        useResponsesApi: true,
        reasoningEffort: 'high',
        visionModel: undefined,
        fastModel: undefined,
      },
      activate: undefined,
      completionDisposition: undefined,
    }]);
  });
});
