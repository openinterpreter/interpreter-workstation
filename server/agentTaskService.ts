import { nanoid } from 'nanoid';
import { loadConfigWithModelState } from './configStore';
import { isRetiredModel, RETIRED_MODEL_MESSAGE } from '../shared/retiredModels';
import { agentTabManager } from './agentTabManager';
import { broadcastEvent } from './handlers/broadcast';
import { runCodexSubagent } from './tools/builtin-tools/agents/codexSubagentRunnerBridge';
import {
  ColdCallerResumeUnconfirmed,
  getCodexService,
  setScopedShellPolicyProvider,
  setUnloadedThreadCarrierProvider,
  type CodexService,
  type ScopedShellPolicyProvider,
  type UnloadedThreadCarrier,
  type UnloadedThreadCarrierProvider,
} from '../src/lib/codex/service';
import type { JsonValue } from './handlers/codex-generated-types/serde_json/JsonValue';
import type { SubagentInputRefusal } from '../src/lib/codex/subagent-input';
import {
  ensureOpenAIOAuthAccountReady,
  resolveAgentInterpreterCliTransport,
  resolveCodexProfileFromModelConfig,
} from './utils/codexRuntime';
import {
  buildInterpreterCliServerConnection,
  buildInterpreterCliShellEnvironmentPolicy,
  buildScopedShellEnvironmentPolicy,
  INTERPRETER_CALLER_TOKEN_ENV,
  INTERPRETER_CLI_PATH_ENV,
  INTERPRETER_CLI_SERVER_CONNECTION_ENV,
} from './utils/interpreterCliRuntime';
import { buildGroqProxyBaseUrl, routeGroqProfileThroughProxy } from './utils/groqResponsesProxy';
import { getServerPort } from './utils/serverPort';
import { messageQueueStore } from './utils/messageQueueStore';
import {
  listNativeCallerScopesForThread,
  revokeOtherNativeCallerBindingsForThread,
  sameNativeCallerScope,
  type NativeCallerScope,
  type PersistedNativeCallerScope,
} from './utils/persistedCallerBinding';
import { IPC_CHANNELS } from '../electron/ipc/registry';
import type { AgentModelConfig } from '../shared/types/model';
import type { AgentPermissionOwnerReference } from '../shared/types/approval';
import type { StreamImageAttachment, StreamSkillReference } from '../src/lib/codex/api-types';
import { mapNotificationToUiEvents, type UiStreamEvent } from '../src/lib/codex/event-mapper';
import { getDefaultModelConfig, profileToModelConfig } from '../shared/types/profile';
import type { AgentCompletionDisposition, AgentThreadBinding } from './agentTabManager';
import {
  HEADLESS_TASK_WORKSPACE_ERROR,
  normalizeHeadlessTaskWorkspace,
} from './utils/headlessTaskWorkspace';

export type AgentTaskMode = 'headed' | 'headless';

export interface StartAgentTaskOptions {
  agentId?: string;
  callerToken?: string;
  message?: string;
  system?: string;
  timeoutMs?: number;
  idleTimeoutMs?: number | null;
  mode?: AgentTaskMode;
  modelConfig?: AgentModelConfig;
  workspace?: string;
  threadId?: string;
  clientUserMessageId?: string;
  activate?: boolean;
  targetWindowSessionKey?: string;
  allowedToolNames?: string[];
  toolProfileId?: string;
  parentOwner?: AgentPermissionOwnerReference;
  startupAttachments?: StreamImageAttachment[];
  skills?: StreamSkillReference[];
  completionDisposition?: AgentCompletionDisposition;
  broadcastCreateRequestToAllWindows?: boolean;
  notifyStarted?: boolean;
  onProgress?: (event: AgentTaskProgressEvent) => void;
  createHeadedTask?: typeof agentTabManager.createAgentTask;
}

export interface ResumeAgentTaskThreadOptions {
  threadId: string;
  workspace?: string;
  modelConfig?: AgentModelConfig;
}

export interface ForkAgentTaskThreadOptions extends ResumeAgentTaskThreadOptions {
  lastTurnId: string;
}

export interface AgentTaskResult {
  mode: AgentTaskMode;
  completed: boolean;
  timestamp: string;
  messageCount: number;
  messages: any[];
  error?: string;
  /** Set when the target thread refused the input before any native turn. */
  refusal?: SubagentInputRefusal;
  agentId?: string;
  requestId?: string;
  threadId?: string;
  threadPath?: string;
  hitMaxSteps?: boolean;
}

export type AgentTaskProgressEvent =
  | { kind: 'thread'; threadId: string }
  | { kind: 'turn'; threadId: string; turnId: string; status: string }
  | { kind: 'ui'; event: UiStreamEvent };

function buildMessagePreview(message: string | undefined): string {
  if (!message) {
    return '';
  }
  const normalized = message.replace(/\s+/g, ' ').trim();
  if (normalized.length <= 140) {
    return normalized;
  }
  return `${normalized.slice(0, 137)}...`;
}

export function notifyProgrammaticTaskStarted(options: StartAgentTaskOptions, mode: AgentTaskMode): void {
  const timestamp = new Date().toISOString();
  broadcastEvent(IPC_CHANNELS.PROGRAMMATIC_TASK_STARTED, {
    mode,
    message: options.message,
    messagePreview: buildMessagePreview(options.message),
    timestamp,
  });
}

export async function resolveAgentModelConfig(
  explicitModelConfig?: AgentModelConfig,
  overrides?: { modelId?: string; reasoningEffort?: AgentModelConfig['reasoningEffort'] },
): Promise<AgentModelConfig> {
  let resolved: AgentModelConfig;
  if (explicitModelConfig) {
    resolved = explicitModelConfig;
  } else {
    const config = await loadConfigWithModelState();
    const selectedProfile = config.profiles?.find(profile => profile.id === config.defaultProfileId);
    if (!selectedProfile && config.retiredSelections?.default) throw new Error(RETIRED_MODEL_MESSAGE);
    resolved = selectedProfile ? profileToModelConfig(selectedProfile, {
      reasoningEffort: selectedProfile.reasoningEffort,
    }) : getDefaultModelConfig();
  }

  if (isRetiredModel(resolved) || isRetiredModel({ modelId: overrides?.modelId })) {
    throw new Error(RETIRED_MODEL_MESSAGE);
  }
  return {
    ...resolved,
    ...(overrides?.modelId ? { modelId: overrides.modelId } : {}),
    ...(overrides?.reasoningEffort ? { reasoningEffort: overrides.reasoningEffort } : {}),
  };
}

/** Restore a persisted OIX thread without manufacturing a model turn. */
export async function resumeAgentTaskThread(
  options: ResumeAgentTaskThreadOptions,
): Promise<{ threadId: string }> {
  const workspace = normalizeHeadlessTaskWorkspace(options.workspace);
  if (!workspace) {
    throw new Error(HEADLESS_TASK_WORKSPACE_ERROR);
  }

  const modelConfig = await resolveAgentModelConfig(options.modelConfig);
  const profile = routeGroqProfileThroughProxy(
    resolveCodexProfileFromModelConfig(modelConfig),
    buildGroqProxyBaseUrl(getServerPort()),
  );
  // A loaded native thread keeps its original shell environment. A newly
  // minted caller here would be registered in Workstation but absent from the
  // native shell; a failed resume would also leave that false binding behind.
  const service = getCodexService();
  let binding = agentTabManager.getBindingForThread(options.threadId);
  let recovered: ReturnType<typeof prepareColdCallerCarrier> | undefined;
  if (!binding) {
    // Following an app restart the old native thread can be saved but its
    // in-memory caller binding is gone. Never rotate a loaded shell: only the
    // exact unloaded thread in its original workspace gets a scoped carrier.
    const thread = await service.readThreadShell(options.threadId).catch(() => {
      throw new Error('Existing thread caller is unavailable or its owner scope differs; use guarded cold bind only when eligible');
    });
    if (thread.id !== options.threadId || thread.cwd !== workspace ||
        thread.status !== 'notLoaded' || thread.archived || thread.ephemeral) {
      throw new Error('Existing thread caller is unavailable or its owner scope differs; use guarded cold bind only when eligible');
    }
    recovered = prepareColdCallerCarrier(options.threadId, workspace);
    binding = agentTabManager.getBindingForThread(options.threadId);
  }
  if (!binding || binding.workspacePath !== workspace ||
      (binding.modelConfig && (binding.modelConfig.provider !== modelConfig.provider ||
        binding.modelConfig.modelId !== modelConfig.modelId))) {
    recovered?.rollback();
    throw new Error('Existing thread caller is unavailable or its owner scope differs; use guarded cold bind only when eligible');
  }
  try {
    // A retained loaded owner may have a shell from before the CLI carrier
    // existed. This is opportunistic: native custody/refusal never consumes or
    // blocks an already-admitted input, and no repair is claimed on failure.
    if (!recovered && !binding.parentOwner && !binding.windowSessionKey) {
      try {
        await repairBoundAgentCallerPolicy(options.threadId, workspace);
      } catch (error) {
        console.info('[caller-policy repair unavailable]', JSON.stringify({
          threadId: options.threadId,
          category: error instanceof CallerPolicyRepairRefusal ? error.category : 'native_unavailable',
        }));
      }
    }
    await ensureOpenAIOAuthAccountReady(service, modelConfig.provider === 'openai-oauth');
    // A resumed thread can outlive this request through native OIX features
    // such as Goal. Provision its provider before resuming it.
    await service.ensureProvider(profile, true);
    // A saved unloaded thread fixes this policy for all later turns. A loaded
    // thread retains its existing shell; delegated callers retain their owner.
    const shellPolicy = recovered?.shellPolicy ?? (binding.parentOwner
      ? undefined
      : buildCallerShellPolicy(binding.callerToken, workspace));
    const threadId = await service.resumeThread({
      threadId: options.threadId,
      model: modelConfig.modelId,
      modelProvider: profile.modelProvider,
      providerConfig: profile.providerConfig,
      cwd: workspace,
      config: {
        ...(profile.harness !== undefined ? { harness: profile.harness } : {}),
        ...(modelConfig.reasoningEffort
          ? { model_reasoning_effort: modelConfig.reasoningEffort }
          : {}),
        mcp_servers: {},
        ...(shellPolicy ? { shell_environment_policy: shellPolicy as unknown as JsonValue } : {}),
      },
      ...(shellPolicy ? { callerBoundShellPolicy: true } : {}),
      ...(recovered ? { requireUnloadedShellPolicy: true } : {}),
    });
    recovered?.commit();
    return { threadId };
  } catch (error) {
    recovered?.rollback();
    throw error;
  }
}

const COLD_BIND_CUSTODY_ERROR =
  'Cold caller bind requires the exact unloaded idle thread, workspace and empty target native queue';

/** App CLI shell policy for `callerToken` with the current server connection. */
function buildCallerShellPolicy(callerToken: string, workspace: string) {
  return buildInterpreterCliShellEnvironmentPolicy(
    callerToken, process.env, process.platform, workspace,
    buildInterpreterCliServerConnection(getServerPort(), {
      transport: resolveAgentInterpreterCliTransport(process.platform),
    }),
  );
}

export class CallerPolicyRepairRefusal extends Error {
  constructor(readonly category: 'owner_changed' | 'active_or_pending' | 'stale_generation' |
    'native_unavailable' | 'repair_uncertain') {
    super(`Caller policy repair ${category}.`);
  }
}

/** Repair only the missing CLI keys of an already-bound, exact native owner.
 * This never mints a caller, resumes a thread, or treats a timed-out native
 * CAS as cancelled. A later inspection may observe the same retained token. */
export async function repairBoundAgentCallerPolicy(threadId: string, workspacePath: string,
  expectedGeneration?: string) {
  const workspace = normalizeHeadlessTaskWorkspace(workspacePath);
  const binding = agentTabManager.getBindingForThread(threadId);
  if (!workspace || !binding || binding.threadId !== threadId ||
      binding.workspacePath !== workspace || binding.parentOwner || binding.windowSessionKey) {
    throw new CallerPolicyRepairRefusal('owner_changed');
  }
  const service = getCodexService();
  // The exact target only: neither a global idle gate nor another thread's
  // ongoing compiler or pending input can veto this owner-bound repair.
  if (messageQueueStore.hasQueue(binding.agentId) ||
      agentTabManager.hasPendingInputForThread(threadId, binding.agentId)) {
    throw new CallerPolicyRepairRefusal('active_or_pending');
  }
  const observed = await service.readThreadCallerPolicy(threadId).catch(() => {
    throw new CallerPolicyRepairRefusal('native_unavailable');
  });
  if (observed.availability !== 'available' || observed.ownerIdentity !== threadId ||
      !observed.policyGeneration || !observed.keyPresence ||
      agentTabManager.getBindingForThread(threadId) !== binding) {
    throw new CallerPolicyRepairRefusal(observed.unavailableReason === 'thread_active' ||
      observed.unavailableReason === 'pending_incompatible_work' ? 'active_or_pending'
        : observed.unavailableReason === 'stale_generation' ? 'stale_generation'
        : observed.unavailableReason === 'thread_not_loaded' ||
          observed.unavailableReason === 'runtime_unsupported' ||
          observed.unavailableReason === 'state_unavailable' ? 'native_unavailable'
        : 'owner_changed');
  }
  if (expectedGeneration && observed.policyGeneration !== expectedGeneration) {
    throw new CallerPolicyRepairRefusal('stale_generation');
  }
  const missing = Object.entries(observed.keyPresence)
    .filter(([, present]) => !present).map(([key]) => key);
  const readBefore = { policyGeneration: observed.policyGeneration,
    keyPresence: observed.keyPresence };
  if (missing.length === 0) return { threadId, repaired: false, keyPresence: observed.keyPresence,
    policyGeneration: observed.policyGeneration, readBefore,
    readAfter: readBefore };

  const custody = await service.readNativeCustody(threadId).catch(() => {
    throw new CallerPolicyRepairRefusal('native_unavailable');
  });
  if (custody.status !== 'idle' || custody.queuedSubmissionCount !== 0 ||
      messageQueueStore.hasQueue(binding.agentId) ||
      agentTabManager.hasPendingInputForThread(threadId, binding.agentId) ||
      agentTabManager.getBindingForThread(threadId) !== binding) {
    throw new CallerPolicyRepairRefusal(custody.status !== 'idle' ||
      custody.queuedSubmissionCount !== 0 || messageQueueStore.hasQueue(binding.agentId) ||
      agentTabManager.hasPendingInputForThread(threadId, binding.agentId)
      ? 'active_or_pending' : 'owner_changed');
  }

  const set = buildCallerShellPolicy(binding.callerToken, workspace).set;
  const pathKey = Object.keys(set).find(key => key.toUpperCase() === 'PATH');
  const values = {
    ...(missing.includes('interpreterCliPath') ? { interpreterCliPath: set[INTERPRETER_CLI_PATH_ENV] } : {}),
    ...(missing.includes('interpreterCliServerConnection')
      ? { interpreterCliServerConnection: set[INTERPRETER_CLI_SERVER_CONNECTION_ENV] } : {}),
    ...(missing.includes('interpreterCallerToken')
      ? { interpreterCallerToken: set[INTERPRETER_CALLER_TOKEN_ENV] } : {}),
    ...(missing.includes('path') ? { path: pathKey ? set[pathKey] : undefined } : {}),
  };
  if (Object.values(values).some(value => !value) ||
      messageQueueStore.hasQueue(binding.agentId) ||
      agentTabManager.hasPendingInputForThread(threadId, binding.agentId) ||
      agentTabManager.getBindingForThread(threadId) !== binding) {
    throw new CallerPolicyRepairRefusal(messageQueueStore.hasQueue(binding.agentId) ||
      agentTabManager.hasPendingInputForThread(threadId, binding.agentId)
      ? 'active_or_pending' : 'owner_changed');
  }
  const repaired = await service.repairThreadCallerPolicy(threadId, observed.policyGeneration, values)
    .catch(() => { throw new CallerPolicyRepairRefusal('repair_uncertain'); });
  if (!repaired.repaired || agentTabManager.getBindingForThread(threadId) !== binding) {
    throw new CallerPolicyRepairRefusal(repaired.unavailableReason === 'stale_generation'
      ? 'stale_generation' : repaired.unavailableReason === 'thread_active' ||
        repaired.unavailableReason === 'pending_incompatible_work'
        ? 'active_or_pending' : 'owner_changed');
  }
  const readback = await service.readThreadCallerPolicy(threadId).catch(() => {
    throw new CallerPolicyRepairRefusal('repair_uncertain');
  });
  if (readback.availability !== 'available' || readback.ownerIdentity !== threadId ||
      !readback.keyPresence || Object.values(readback.keyPresence).some(present => !present) ||
      readback.policyGeneration !== repaired.policyGeneration ||
      agentTabManager.getBindingForThread(threadId) !== binding) {
    throw new CallerPolicyRepairRefusal('repair_uncertain');
  }
  return { threadId, repaired: true, keyPresence: readback.keyPresence,
    policyGeneration: readback.policyGeneration, readBefore,
    readAfter: { policyGeneration: readback.policyGeneration, keyPresence: readback.keyPresence } };
}

/** A thread may only receive an open fresh caller when no prior caller of it
 * is narrower. Covers the live binding and private on-disk scopes, so a
 * process restart cannot turn a restricted caller into an open one. */
function assertOpenCallerScope(threadId: string, workspace: string, callerToken: string) {
  const oldBinding = agentTabManager.getBindingForThread(threadId);
  if (oldBinding && (oldBinding.workspacePath !== workspace || oldBinding.windowSessionKey ||
      oldBinding.parentOwner || oldBinding.allowedToolNames?.length || oldBinding.toolProfileId)) {
    throw new Error('Existing caller owner or tool scope differs');
  }
  revokeOtherNativeCallerBindingsForThread(threadId, callerToken, undefined, true);
  return oldBinding;
}

/** Register a fresh app CLI caller for an exact unloaded idle thread. The
 * caller must resume the thread with `shellPolicy` as its cold shell policy,
 * then `commit` on success or `rollback` on failure. */
async function assertColdBindCustody(service: CodexService, threadId: string, generation: number | undefined) {
  const custody = await service.readNativeCustody(threadId, undefined, undefined, generation);
  // The subsequent coldShellPolicy resume checks this same target's loaded
  // identity twice. Reading every other thread's queue here would let an
  // unrelated pending input block this owner-bound, exact-thread transition.
  if (!['idle', 'notLoaded'].includes(custody.status) || custody.queuedSubmissionCount !== 0) {
    throw new Error(COLD_BIND_CUSTODY_ERROR);
  }
}

type PriorCallerScope = NativeCallerScope & { modelConfig?: AgentModelConfig };

const PRIOR_SCOPE_ERROR = 'Existing caller owner or tool scope differs';

/** The scope a fresh caller of `threadId` must carry, so a restart never turns
 * a restricted caller into an open one. A live binding is authoritative; it
 * must be an undelegated, unwindowed caller of the same workspace. Otherwise
 * every persisted caller of the thread in this workspace must share one tool
 * scope and one stored model; with none, the scope is open. Every other
 * persisted caller of the thread, in any workspace, must have that same tool
 * scope. Callers of another workspace are checked but never revoked here. */
function resolvePriorCallerScope(
  threadId: string, workspace: string, callerToken: string,
): { scope: PriorCallerScope & { workspacePath: string }; oldBinding?: AgentThreadBinding } {
  const oldBinding = agentTabManager.getBindingForThread(threadId);
  let scope: PriorCallerScope;
  if (oldBinding) {
    if (oldBinding.workspacePath !== workspace || oldBinding.windowSessionKey || oldBinding.parentOwner) {
      throw new Error(PRIOR_SCOPE_ERROR);
    }
    scope = {
      ...(oldBinding.allowedToolNames?.length ? { allowedToolNames: [...oldBinding.allowedToolNames] } : {}),
      ...(oldBinding.toolProfileId ? { toolProfileId: oldBinding.toolProfileId } : {}),
      ...(oldBinding.modelConfig ? { modelConfig: oldBinding.modelConfig } : {}),
    };
  } else {
    const current = listNativeCallerScopesForThread(threadId).filter(record => record.workspacePath === workspace);
    const first = current[0];
    // Ambiguous prior scopes are refused; the wider one is never chosen.
    if (first && current.some(record => !sameNativeCallerScope(record, first))) {
      throw new Error(PRIOR_SCOPE_ERROR);
    }
    // A caller with no model resolves one from its tool profile, or from the
    // default profile when it has none, so omitting a disputed model could
    // give it a model or provider that no saved caller had. Refuse instead.
    const modelKey = (record: PersistedNativeCallerScope) => JSON.stringify(record.model ?? null);
    if (first && current.some(record => modelKey(record) !== modelKey(first))) {
      throw new Error('Existing callers disagree on model');
    }
    const model = first?.model;
    scope = {
      ...(first?.allowedToolNames?.length ? { allowedToolNames: [...first.allowedToolNames] } : {}),
      ...(first?.toolProfileId ? { toolProfileId: first.toolProfileId } : {}),
      // Recovered callers carry this same stored model subset.
      ...(model ? { modelConfig: model as AgentModelConfig } : {}),
    };
  }
  // Older callers in any workspace must not differ from the chosen scope; the
  // commit passes this same scope and workspace, so it revokes exactly what
  // this dry run approved.
  const replacement = { ...scope, workspacePath: workspace };
  revokeOtherNativeCallerBindingsForThread(threadId, callerToken, undefined, true, replacement);
  return { scope: replacement, oldBinding };
}

function prepareColdCallerCarrier(
  threadId: string, workspace: string,
): UnloadedThreadCarrier & { callerToken: string; commit(): number } {
  const callerToken = `agtok_${nanoid()}`;
  const { scope, oldBinding } = resolvePriorCallerScope(threadId, workspace, callerToken);
  const shellPolicy = buildCallerShellPolicy(callerToken, workspace);
  const restorePrior = () => {
    const stillOwnsThread = agentTabManager.getBindingForThread(threadId)?.callerToken === callerToken;
    agentTabManager.disposeBinding(callerToken);
    if (oldBinding && stillOwnsThread) agentTabManager.bindThread({ ...oldBinding, threadId });
  };
  // Register before native resume so autonomous native turns cannot race the
  // caller binding. The fresh caller carries exactly the prior scope.
  const binding = agentTabManager.bindThread({
    agentId: `cold-${nanoid()}`, callerToken, threadId, workspacePath: workspace,
    ...(scope.allowedToolNames ? { allowedToolNames: scope.allowedToolNames } : {}),
    ...(scope.toolProfileId ? { toolProfileId: scope.toolProfileId } : {}),
    ...(scope.modelConfig ? { modelConfig: scope.modelConfig } : {}),
  });
  if (!sameNativeCallerScope(binding, scope)) {
    restorePrior();
    throw new Error('Fresh caller scope differs from the prior caller');
  }
  return {
    callerToken,
    shellPolicy: shellPolicy as unknown as JsonValue,
    rollback: restorePrior,
    commit() {
      if (oldBinding) agentTabManager.disposeBinding(oldBinding.callerToken);
      return revokeOtherNativeCallerBindingsForThread(threadId, callerToken, undefined, false, scope);
    },
  };
}

/** Input to a saved thread that is not loaded resumes it with a fresh caller
 * under the caller scope rules of an operator cold bind. The service checks
 * that the exact thread is not loaded before it uses the carrier. */
export const prepareUnloadedThreadCarrier: UnloadedThreadCarrierProvider = async ({ threadId, cwd }) => {
  const workspace = normalizeHeadlessTaskWorkspace(cwd);
  if (!workspace || workspace !== cwd) throw new Error(COLD_BIND_CUSTODY_ERROR);
  return prepareColdCallerCarrier(threadId, workspace);
};

/** The scoped policy of a thread loaded without its caller: the carrier's
 * base environment without the caller variables. */
export const scopedThreadShellPolicy: ScopedShellPolicyProvider = ({ cwd }) =>
  buildScopedShellEnvironmentPolicy(process.env, process.platform, cwd ?? undefined) as unknown as JsonValue;

export function installUnloadedThreadCarrier(): () => void {
  const restoreCarrier = setUnloadedThreadCarrierProvider(prepareUnloadedThreadCarrier);
  const restoreScoped = setScopedShellPolicyProvider(scopedThreadShellPolicy);
  return () => { restoreScoped(); restoreCarrier(); };
}

export class LoadedCallerBindRefusal extends Error {
  constructor(readonly category: 'owner_changed' | 'active_or_pending' | 'stale_generation' |
    'native_unavailable' | 'repair_uncertain' | 'reload_required') {
    super(`Loaded caller bind ${category}.`);
  }
}

/** Give a loaded thread that has no caller its app CLI at its next turn,
 * without a restart and without submitting input. Only a thread this runtime
 * loaded with the scoped policy qualifies: the runtime can add the carrier's
 * keys to a loaded thread's policy but never narrow what it inherits, so a
 * thread loaded with the inherited environment is refused `reload_required`
 * (it gets its carrier when it is next loaded). The fresh caller carries
 * exactly the prior caller scope. */
export async function bindLoadedThreadCaller(threadId: string, workspacePath: string,
  expectedGeneration: string) {
  const workspace = normalizeHeadlessTaskWorkspace(workspacePath);
  if (!workspace || workspace !== workspacePath || agentTabManager.getBindingForThread(threadId)) {
    throw new LoadedCallerBindRefusal('owner_changed');
  }
  const service = getCodexService();
  if (!service.isLoadedScopedWithoutCarrier(threadId)) throw new LoadedCallerBindRefusal('reload_required');
  const thread = await service.readThreadShell(threadId).catch(() => {
    throw new LoadedCallerBindRefusal('native_unavailable');
  });
  if (thread.id !== threadId || thread.cwd !== workspace || thread.archived || thread.ephemeral) {
    throw new LoadedCallerBindRefusal('owner_changed');
  }
  if (thread.status !== 'idle') {
    throw new LoadedCallerBindRefusal(thread.status === 'notLoaded' ? 'reload_required' : 'active_or_pending');
  }
  const observed = await service.readThreadCallerPolicy(threadId).catch(() => {
    throw new LoadedCallerBindRefusal('native_unavailable');
  });
  if (observed.availability !== 'available' || observed.ownerIdentity !== threadId ||
      !observed.policyGeneration || !observed.keyPresence) {
    throw new LoadedCallerBindRefusal(observed.unavailableReason === 'thread_active' ||
      observed.unavailableReason === 'pending_incompatible_work' ? 'active_or_pending'
      : observed.unavailableReason === 'thread_not_loaded' ? 'reload_required' : 'native_unavailable');
  }
  if (observed.policyGeneration !== expectedGeneration) throw new LoadedCallerBindRefusal('stale_generation');
  // A scoped policy has no caller key; any present caller key is an owner
  // this server did not record, and is never replaced here.
  if (observed.keyPresence.interpreterCallerToken || observed.keyPresence.interpreterCliPath ||
      observed.keyPresence.interpreterCliServerConnection || !observed.keyPresence.path) {
    throw new LoadedCallerBindRefusal('owner_changed');
  }
  const custody = await service.readNativeCustody(threadId).catch(() => {
    throw new LoadedCallerBindRefusal('native_unavailable');
  });
  if (custody.status !== 'idle' || custody.queuedSubmissionCount !== 0) {
    throw new LoadedCallerBindRefusal('active_or_pending');
  }
  let carrier: ReturnType<typeof prepareColdCallerCarrier>;
  try { carrier = prepareColdCallerCarrier(threadId, workspace); }
  catch { throw new LoadedCallerBindRefusal('owner_changed'); }
  const set = (carrier.shellPolicy as { set: Record<string, string> }).set;
  const pathKey = Object.keys(set).find(key => key.toUpperCase() === 'PATH');
  const values = {
    interpreterCliPath: set[INTERPRETER_CLI_PATH_ENV],
    interpreterCliServerConnection: set[INTERPRETER_CLI_SERVER_CONNECTION_ENV],
    interpreterCallerToken: set[INTERPRETER_CALLER_TOKEN_ENV],
    path: pathKey ? set[pathKey] : undefined,
  };
  if (Object.values(values).some(value => !value)) {
    carrier.rollback();
    throw new LoadedCallerBindRefusal('native_unavailable');
  }
  let repaired: Awaited<ReturnType<CodexService['repairThreadCallerPolicy']>>;
  try {
    repaired = await service.repairThreadCallerPolicy(threadId, observed.policyGeneration, values);
  } catch {
    // A timed-out CAS may still commit: keep the caller registered so a
    // committed token stays served, and report the outcome as uncertain.
    throw new LoadedCallerBindRefusal('repair_uncertain');
  }
  if (!repaired.repaired) {
    carrier.rollback();
    throw new LoadedCallerBindRefusal(repaired.unavailableReason === 'stale_generation' ? 'stale_generation'
      : repaired.unavailableReason === 'thread_active' || repaired.unavailableReason === 'pending_incompatible_work'
        ? 'active_or_pending' : 'native_unavailable');
  }
  const readback = await service.readThreadCallerPolicy(threadId).catch(() => {
    throw new LoadedCallerBindRefusal('repair_uncertain');
  });
  if (readback.availability !== 'available' || !readback.keyPresence ||
      Object.values(readback.keyPresence).some(present => !present) ||
      readback.policyGeneration !== repaired.policyGeneration) {
    throw new LoadedCallerBindRefusal('repair_uncertain');
  }
  carrier.commit();
  service.markCallerInstalled(threadId);
  return { threadId, bound: true, keyPresence: readback.keyPresence,
    policyGeneration: readback.policyGeneration };
}

export class ColdCallerInputPending extends Error {
  constructor() { super('The target thread has pending input or approval custody'); }
}

/** Operator-only cold rebind: no input, model change, token export or loaded-shell mutation. */
export async function coldBindAgentTaskThread(options: {
  threadId: string; workspace: string; hasPendingCustody?: () => boolean;
}) {
  const workspace = normalizeHeadlessTaskWorkspace(options.workspace);
  if (!workspace) throw new Error(HEADLESS_TASK_WORKSPACE_ERROR);
  const service = getCodexService();
  return service.withColdCallerTransition(options.threadId, async (resume, generation) => {
    const prior = agentTabManager.getBindingForThread(options.threadId);
    let expected = prior;
    const assertInputIdle = () => {
      const current = agentTabManager.getBindingForThread(options.threadId);
      if (current !== expected) throw new Error(COLD_BIND_CUSTODY_ERROR);
      const keys = new Set([options.threadId, prior?.agentId, current?.agentId]);
      if (Array.from(keys).some(key => key !== undefined && messageQueueStore.hasQueue(key)) ||
          agentTabManager.hasPendingInputForThread(options.threadId, prior?.agentId) ||
          (current !== prior && agentTabManager.hasPendingInputForThread(options.threadId, current?.agentId)) ||
          options.hasPendingCustody?.()) throw new ColdCallerInputPending();
    };
    assertInputIdle();
    const thread = await service.readColdCallerThread(options.threadId, generation);
    if (thread.id !== options.threadId || thread.cwd !== workspace) throw new Error(COLD_BIND_CUSTODY_ERROR);
    await assertColdBindCustody(service, options.threadId, generation);
    assertInputIdle();
    const carrier = prepareColdCallerCarrier(options.threadId, workspace);
    expected = agentTabManager.getBindingForThread(options.threadId);
    try {
      await resume({ model: null, cwd: workspace,
        config: { mcp_servers: {}, shell_environment_policy: carrier.shellPolicy } }, assertInputIdle);
    } catch (error) {
      // The new carrier must remain available if the native policy may have
      // changed. A lost receipt does not authorize restoration or revocation.
      if (!(error instanceof ColdCallerResumeUnconfirmed)) carrier.rollback();
      throw error;
    }
    const revokedPriorBindings = carrier.commit();
    return { threadId: options.threadId, carrier: 'cold-bound' as const, revokedPriorBindings };
  });
}

/** Preserve the source thread and continue its native OIX state from a completed turn. */
export async function forkAgentTaskThread(
  options: ForkAgentTaskThreadOptions,
): Promise<{ threadId: string }> {
  const workspace = normalizeHeadlessTaskWorkspace(options.workspace);
  if (!workspace) {
    throw new Error(HEADLESS_TASK_WORKSPACE_ERROR);
  }

  const modelConfig = await resolveAgentModelConfig(options.modelConfig);
  const profile = routeGroqProfileThroughProxy(
    resolveCodexProfileFromModelConfig(modelConfig),
    buildGroqProxyBaseUrl(getServerPort()),
  );
  const service = getCodexService();
  await ensureOpenAIOAuthAccountReady(
    service,
    modelConfig.provider === 'openai-oauth',
  );
  // The fork is a new native thread with its own shell environment; give it
  // a fresh app CLI caller when the source thread's caller scope is open.
  // A narrower source forks as before, without a new caller.
  const callerToken = `agtok_${nanoid()}`;
  let openScope = true;
  try { assertOpenCallerScope(options.threadId, workspace, callerToken); }
  catch { openScope = false; }
  await service.ensureProvider(profile, true);
  const threadId = await service.forkThread({
    threadId: options.threadId,
    lastTurnId: options.lastTurnId,
    model: modelConfig.modelId,
    modelProvider: profile.modelProvider,
    providerConfig: profile.providerConfig,
    cwd: workspace,
    config: {
      ...(profile.harness !== undefined ? { harness: profile.harness } : {}),
      ...(modelConfig.reasoningEffort
        ? { model_reasoning_effort: modelConfig.reasoningEffort }
        : {}),
      ...(openScope
        ? { shell_environment_policy: buildCallerShellPolicy(callerToken, workspace) as unknown as JsonValue }
        : {}),
    },
  });
  if (openScope) {
    agentTabManager.bindThread({
      agentId: `fork-${nanoid()}`, callerToken, threadId, workspacePath: workspace, modelConfig,
    });
  }

  return { threadId };
}

async function startHeadedAgentTask(
  options: StartAgentTaskOptions,
): Promise<AgentTaskResult> {
  const modelConfig = await resolveAgentModelConfig(options.modelConfig);
  const createHeadedTask = options.createHeadedTask ?? agentTabManager.createAgentTask.bind(agentTabManager);
  const result = await createHeadedTask({
    ...(options.agentId ? { agentId: options.agentId } : {}),
    ...(options.callerToken ? { callerToken: options.callerToken } : {}),
    initialMessage: options.message,
    systemPrompt: options.system,
    timeout: options.timeoutMs,
    threadId: options.threadId,
    workspacePath: options.workspace,
    modelConfig,
    activate: options.activate,
    ...(options.targetWindowSessionKey ? { targetWindowSessionKey: options.targetWindowSessionKey } : {}),
    ...(options.allowedToolNames ? { allowedToolNames: options.allowedToolNames } : {}),
    ...(options.toolProfileId ? { toolProfileId: options.toolProfileId } : {}),
    ...(options.parentOwner ? { parentOwner: options.parentOwner } : {}),
    ...(options.startupAttachments ? { startupAttachments: options.startupAttachments } : {}),
    completionDisposition: options.completionDisposition,
    ...(options.broadcastCreateRequestToAllWindows !== undefined
      ? { broadcastCreateRequestToAllWindows: options.broadcastCreateRequestToAllWindows }
      : {}),
  });

  return {
    mode: 'headed',
    agentId: result.agentId,
    requestId: result.requestId,
    threadId: result.threadId,
    completed: true,
    timestamp: new Date().toISOString(),
    messageCount: result.messages.length,
    messages: result.messages,
  };
}

async function startHeadlessAgentTask(
  options: StartAgentTaskOptions,
): Promise<AgentTaskResult> {
  const modelConfig = await resolveAgentModelConfig(options.modelConfig);
  const result = await runCodexSubagent({
    message: options.message ?? '',
    system: options.system,
    skills: options.skills,
    modelConfig,
    timeoutMs: options.timeoutMs,
    idleTimeoutMs: options.idleTimeoutMs,
    workspace: options.workspace,
    allowedToolNames: options.allowedToolNames,
    parentOwner: options.parentOwner,
    threadId: options.threadId,
    clientUserMessageId: options.clientUserMessageId,
    retainThreadCaller: true,
    onEvent: (event) => {
      if (event.kind === 'thread') {
        options.onProgress?.({
          kind: 'thread',
          threadId: event.threadId,
        });
        return;
      }

      if (event.kind === 'turn') {
        options.onProgress?.({
          kind: 'turn',
          threadId: event.threadId,
          turnId: event.turnId,
          status: event.status,
        });
        return;
      }

      for (const uiEvent of mapNotificationToUiEvents(event.notification)) {
        options.onProgress?.({
          kind: 'ui',
          event: uiEvent,
        });
      }
    },
  });

  return {
    mode: 'headless',
    agentId: result.agentId,
    threadId: result.threadId,
    completed: result.completed,
    timestamp: result.timestamp ?? new Date().toISOString(),
    messageCount: Array.isArray(result.messages) ? result.messages.length : 0,
    messages: Array.isArray(result.messages) ? result.messages : [],
    error: result.error,
    ...(result.refusal && { refusal: result.refusal }),
    hitMaxSteps: result.hitMaxSteps,
    threadPath: result.threadPath,
  };
}

export async function startAgentTask(
  options: StartAgentTaskOptions,
): Promise<AgentTaskResult> {
  const mode = options.mode ?? 'headless';
  const normalizedMessage = typeof options.message === 'string' ? options.message.trim() : '';
  const normalizedWorkspace = normalizeHeadlessTaskWorkspace(options.workspace);

  if (mode === 'headless' && !normalizedWorkspace) {
    throw new Error(HEADLESS_TASK_WORKSPACE_ERROR);
  }

  if (options.notifyStarted === true) {
    notifyProgrammaticTaskStarted(options, mode);
  }

  if (mode === 'headless' && !normalizedMessage) {
    throw new Error('message is required for headless tasks');
  }

  if (mode === 'headed' && !normalizedMessage && !options.threadId) {
    throw new Error('message or threadId is required for headed tasks');
  }

  if (mode === 'headed') {
    return startHeadedAgentTask({
      ...options,
      message: normalizedMessage || undefined,
      workspace: normalizedWorkspace,
    });
  }

  return startHeadlessAgentTask({
    ...options,
    message: normalizedMessage,
    workspace: normalizedWorkspace,
  });
}
