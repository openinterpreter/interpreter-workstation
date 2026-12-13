import { afterEach, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { agentTabManager } from '../../../agentTabManager';
import { recoverNativeCallerBinding } from '../../../utils/persistedCallerBinding';
import { getProfile as getCodexProfile } from '../../../../src/lib/codex/profiles';
import type { AgentModelConfig } from '../../../../shared/types/model';
import type { v2 } from '../../../handlers/codex-generated-types';
import type { CodexSubagentSession } from './codexSubagentRunner';
import { SubagentDirectInputError } from '../../../../src/lib/codex/subagent-input';
import {
  closeCodexSubagentSession,
  createCodexSubagentSession,
  runCodexSubagent,
} from './codexSubagentRunner';

const ORIGINAL_INTERPRETER_HOME = process.env.INTERPRETER_HOME;

async function removeTemporaryHome(tempHome: string): Promise<void> {
  const retryableWindowsErrors = new Set(['EBUSY', 'ENOTEMPTY', 'EPERM']);

  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(tempHome, { recursive: true, force: true });
      return;
    } catch (error: any) {
      const shouldRetry = process.platform === 'win32'
        && retryableWindowsErrors.has(error?.code);
      if (!shouldRetry) {
        throw error;
      }
      await delay(100);
    }
  }

  // Windows can retain a transient handle to Bun-created files until process
  // exit. The runner's temporary directory is disposable and cleaned with it.
}

afterEach(() => {
  agentTabManager.clearAll();
  if (ORIGINAL_INTERPRETER_HOME) {
    process.env.INTERPRETER_HOME = ORIGINAL_INTERPRETER_HOME;
  } else {
    delete process.env.INTERPRETER_HOME;
  }
});

describe('runCodexSubagent', () => {
  test('top-level headless thread keeps one caller across independently owned sessions', async () => {
    const threadId = 'thr_retained_headless';
    const workspace = '/tmp/retained-headless';
    const tokens: string[] = [];
    let disposals = 0;
    const service = {
      async ensureProvider() {},
      async getAccount() { return { account: { type: 'chatgpt' } }; },
      async runTurn(options: any) {
        tokens.push(options.config.shell_environment_policy.set.INTERPRETER_CALLER_TOKEN);
        options.onEvent({ kind: 'thread', threadId });
        options.onEvent({ kind: 'turn', threadId, turnId: `turn-${tokens.length}`, status: 'inProgress' });
        return { threadId, turnId: `turn-${tokens.length}`, status: 'completed' };
      },
      async readThread() { return { turns: [{ id: `turn-${tokens.length}`, items: [{ type: 'agentMessage', text: 'Done.' }] }] }; },
    } as any;
    const modelConfig: AgentModelConfig = { provider: 'openai-oauth', modelId: 'gpt-6-sol' };
    let created = 0;
    const createSession = async (): Promise<CodexSubagentSession> => ({
      service,
      profile: getCodexProfile('default'),
      agentId: `headless-${++created}`,
      callerToken: `agtok_fresh_${created}`,
      modelConfig,
      dispose() { disposals++; agentTabManager.disposeBinding(this.callerToken); },
    });
    const first = await runCodexSubagent({ message: 'First', modelConfig, workspace,
      retainThreadCaller: true, createSession });
    expect(first.completed).toBe(true);
    expect(agentTabManager.getBindingForThread(threadId)?.callerToken).toBe(tokens[0]);
    expect(disposals).toBe(0);
    const next = await runCodexSubagent({ message: 'Second', modelConfig, workspace,
      threadId, retainThreadCaller: true, createSession });
    expect(next.completed).toBe(true);
    expect(tokens).toEqual(['agtok_fresh_1', 'agtok_fresh_1']);
    expect(disposals).toBe(0);
    expect(agentTabManager.getBindingForThread(threadId)?.agentId).toBe('headless-1');
    await expect(runCodexSubagent({ message: 'Wrong workspace', modelConfig,
      workspace: '/tmp/other-headless', threadId, retainThreadCaller: true, createSession }))
      .rejects.toThrow('Persistent thread app-tool scope changed.');
    expect(tokens).toHaveLength(2);
  });

  test('failed native first turn retains its admitted thread caller for the next turn', async () => {
    const tempHome = await mkdtemp(path.join(tmpdir(), 'codex-failed-thread-caller-'));
    process.env.INTERPRETER_HOME = tempHome;
    try {
      const threadId = 'thr_failed_headless';
      const workspace = '/tmp/failed-headless';
      const tokens: string[] = [];
      let disposals = 0;
      const service = {
        async ensureProvider() {},
        async getAccount() { return { account: { type: 'chatgpt' } }; },
        async runTurn(options: any) {
          const turnId = `turn-${tokens.length + 1}`;
          tokens.push(options.config.shell_environment_policy.set.INTERPRETER_CALLER_TOKEN);
          options.onEvent({ kind: 'thread', threadId });
          options.onEvent({ kind: 'turn', threadId, turnId, status: 'inProgress' });
          return { threadId, turnId, status: tokens.length === 1 ? 'failed' : 'completed' };
        },
        async readThread() { return { turns: [{ id: `turn-${tokens.length}`,
          items: tokens.length === 1 ? [] : [{ type: 'agentMessage', text: 'Recovered.' }] }] }; },
      } as any;
      const modelConfig: AgentModelConfig = { provider: 'openai-oauth', modelId: 'gpt-6-sol' };
      let created = 0;
      const createSession = async (): Promise<CodexSubagentSession> => ({
        service, profile: getCodexProfile('default'), agentId: `headless-${++created}`,
        callerToken: `agtok_failure_${created}`, modelConfig,
        dispose() { disposals++; agentTabManager.disposeBinding(this.callerToken); },
      });
      const failed = await runCodexSubagent({ message: 'First', modelConfig, workspace,
        retainThreadCaller: true, createSession });
      expect(failed.completed).toBe(false);
      expect(failed.threadId).toBe(threadId);
      expect(disposals).toBe(0);
      expect(agentTabManager.getBindingForThread(threadId)?.callerToken).toBe(tokens[0]);
      if (process.platform === 'linux') {
        const persisted = recoverNativeCallerBinding(tokens[0]);
        expect(persisted?.threadId).toBe(threadId);
        expect(persisted?.workspacePath).toBe(workspace);
      }
      await expect(runCodexSubagent({ message: 'Wrong tool scope', modelConfig,
        workspace, threadId, allowedToolNames: ['different-tool'],
        retainThreadCaller: true, createSession }))
        .rejects.toThrow('Persistent thread app-tool scope changed.');
      expect(tokens).toHaveLength(1);
      const recovered = await runCodexSubagent({ message: 'Distinct next input', modelConfig,
        workspace, threadId, retainThreadCaller: true, createSession });
      expect(recovered.completed).toBe(true);
      expect(tokens).toEqual(['agtok_failure_1', 'agtok_failure_1']);
      expect(agentTabManager.getBindingForThread(threadId)?.callerToken).toBe(tokens[0]);
    } finally { await removeTemporaryHome(tempHome); }
  });

  test('pre-admission failure does not retain a caller without a native thread', async () => {
    const modelConfig: AgentModelConfig = { provider: 'openai-oauth', modelId: 'gpt-6-sol' };
    let disposals = 0;
    const createSession = async (): Promise<CodexSubagentSession> => ({
      service: { async ensureProvider() {}, async getAccount() {
        throw new Error('pre-admission failure');
      } } as any,
      profile: getCodexProfile('default'), agentId: 'pre-admission',
      callerToken: 'agtok_no_native_thread', modelConfig,
      dispose() { disposals++; agentTabManager.disposeBinding(this.callerToken); },
    });
    const result = await runCodexSubagent({ message: 'No native turn', modelConfig,
      workspace: '/tmp/no-native-thread', retainThreadCaller: true, createSession });
    expect(result.completed).toBe(false);
    expect(disposals).toBe(1);
    expect(agentTabManager.getBindingForCallerToken('agtok_no_native_thread')).toBeUndefined();
  });

  test('a sub-agent input refusal is returned with its code and parent thread', async () => {
    const modelConfig: AgentModelConfig = { provider: 'openai-oauth', modelId: 'gpt-6-sol' };
    const createSession = async (): Promise<CodexSubagentSession> => ({
      service: { async ensureProvider() {}, async getAccount() { return { account: { type: 'chatgpt' } }; },
        async runTurn() { throw new SubagentDirectInputError('thr_child', 'thr_parent'); } } as any,
      profile: getCodexProfile('default'), agentId: 'refused-agent',
      callerToken: 'agtok_refused', modelConfig, dispose() {},
    });
    const result = await runCodexSubagent({ message: 'Direct input', modelConfig,
      workspace: '/tmp/refused', threadId: 'thr_child', createSession });
    expect(result.completed).toBe(false);
    expect(result.refusal).toEqual({ code: 'subagent_direct_input_unsupported',
      threadId: 'thr_child', parentThreadId: 'thr_parent' });
    const ordinary = await runCodexSubagent({ message: 'Direct input', modelConfig,
      workspace: '/tmp/refused', threadId: 'thr_child', createSession: async () => ({
        ...(await createSession()),
        service: { async ensureProvider() {}, async getAccount() { throw new Error('pre-admission failure'); } } as any,
      }) });
    expect(ordinary.refusal).toBeUndefined();
  });

  test('a failed post-turn observer cannot revoke an observed native thread caller', async () => {
    const tempHome = await mkdtemp(path.join(tmpdir(), 'codex-unconfirmed-thread-caller-'));
    process.env.INTERPRETER_HOME = tempHome;
    try {
      const threadId = 'thr_observed_unconfirmed';
      const token = 'agtok_observed_unconfirmed';
      let disposals = 0;
      const modelConfig: AgentModelConfig = { provider: 'openai-oauth', modelId: 'gpt-6-sol' };
      const createSession = async (): Promise<CodexSubagentSession> => ({
        service: {
          async ensureProvider() {},
          async getAccount() { return { account: { type: 'chatgpt' } }; },
          async runTurn(options: any) {
            options.onEvent({ kind: 'thread', threadId });
            options.onEvent({ kind: 'turn', threadId, turnId: 'turn-observed', status: 'inProgress' });
            return { threadId, turnId: 'turn-observed', status: 'completed' };
          },
          async readThread() { throw new Error('observer unavailable after native turn'); },
        } as any,
        profile: getCodexProfile('default'), agentId: 'observed-agent',
        callerToken: token, modelConfig,
        dispose() { disposals++; agentTabManager.disposeBinding(this.callerToken); },
      });
      const result = await runCodexSubagent({ message: 'One identified input', modelConfig,
        workspace: '/tmp/observed-unconfirmed', retainThreadCaller: true, createSession });
      expect(result.completed).toBe(false);
      expect(result.threadId).toBeUndefined(); // This receipt cannot claim successful observation.
      expect(disposals).toBe(0);
      expect(agentTabManager.getBindingForThread(threadId)?.callerToken).toBe(token);
    } finally { await removeTemporaryHome(tempHome); }
  });

  test('uses the shared runtime shell CLI contract instead of attaching interpreter MCP config', async () => {
    const tempHome = await mkdtemp(path.join(tmpdir(), 'codex-subagent-cli-runtime-'));
    process.env.INTERPRETER_HOME = tempHome;

    const runTurnCalls: any[] = [];
    const accountRefreshCalls: boolean[] = [];
    const sandboxPolicy = {
      type: 'workspaceWrite',
      writableRoots: ['/tmp/workspace'],
      networkAccess: false,
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: true,
    } satisfies v2.SandboxPolicy;
    const service = {
      async ensureProvider() {},
      async getAccount(refreshToken: boolean) {
        accountRefreshCalls.push(refreshToken);
        return { account: { type: 'chatgpt' } };
      },
      async runTurn(options: any) {
        runTurnCalls.push(options);
        options.onEvent({ kind: 'thread', threadId: 'thr_subagent' });
        options.onEvent({
          kind: 'turn',
          threadId: 'thr_subagent',
          turnId: 'turn_subagent',
          status: 'inProgress',
        });
        return {
          threadId: 'thr_subagent',
          turnId: 'turn_subagent',
          status: 'completed',
        };
      },
      async readThread() {
        return {
          turns: [
            {
              id: 'turn_subagent',
              items: [
                { type: 'agentMessage', text: 'Patched the document.' },
              ],
            },
          ],
        };
      },
    } as any;

    const modelConfig: AgentModelConfig = {
      provider: 'openai-oauth',
      modelId: 'gpt-6-sol',
      reasoningEffort: 'medium',
      profileId: 'profile-main',
    };

    const session: CodexSubagentSession = {
      service,
      profile: getCodexProfile('default'),
      agentId: 'codex-agent-test',
      callerToken: 'agtok_subagent',
      allowedToolNames: ['builtin-docx__add_docx_relationship'],
      modelConfig,
      threadId: undefined,
      dispose: () => {},
    };

    try {
      const result = await runCodexSubagent({
        message: 'Edit the DOCX XML',
        modelConfig,
        workspace: '/tmp/workspace',
        session,
        sandboxPolicy,
        threadConfig: { reasoning_summary: 'none' },
      });

      expect(result.completed).toBe(true);
      expect(result.threadId).toBe('thr_subagent');
      expect(result.agentId).toBe('codex-agent-test');
      expect(accountRefreshCalls).toEqual([false]);
      expect(runTurnCalls).toHaveLength(1);
      expect(runTurnCalls[0].config.reasoning_summary).toBe('none');
      expect(runTurnCalls[0].effort).toBe('medium');
      expect(runTurnCalls[0].config.model_reasoning_effort).toBe('medium');
      await runCodexSubagent({
        message: 'Continue at maximum reasoning',
        modelConfig,
        workspace: '/tmp/workspace',
        session,
        reasoningEffort: 'max',
      });
      expect(runTurnCalls[1].effort).toBe('max');
      expect(runTurnCalls[1].config.model_reasoning_effort).toBe('max');
      expect(runTurnCalls[0].config.forced_login_method).toBe('chatgpt');
      expect(runTurnCalls[0].config.shell_environment_policy).toBeDefined();
      expect(runTurnCalls[0].config['mcp_servers.interpreter']).toBeUndefined();
      expect(runTurnCalls[0].sandboxPolicy).toEqual(sandboxPolicy);
      expect(runTurnCalls[0].config.shell_environment_policy.set.INTERPRETER_CALLER_TOKEN).toBe('agtok_subagent');
    } finally {
      await removeTemporaryHome(tempHome);
    }
  });

  test('tears down caller-token bindings when a subagent session closes', async () => {
    const modelConfig: AgentModelConfig = {
      provider: 'openai-oauth',
      modelId: 'gpt-5.3-codex',
      profileId: 'profile-main',
    };

    const session = await createCodexSubagentSession({
      modelConfig,
      allowedToolNames: ['builtin-docx__add_docx_relationship'],
    });

    agentTabManager.bindThread({
      agentId: session.agentId,
      threadId: 'thr_subagent',
      callerToken: session.callerToken,
      allowedToolNames: session.allowedToolNames,
      modelConfig: session.modelConfig,
      toolProfileId: session.modelConfig.profileId,
    });

    expect(agentTabManager.getBindingForCallerToken(session.callerToken)).toBeDefined();

    closeCodexSubagentSession(session);

    expect(agentTabManager.getBindingForCallerToken(session.callerToken)).toBeUndefined();
    expect(agentTabManager.getBindingForThread('thr_subagent')).toBeUndefined();
  });
});
