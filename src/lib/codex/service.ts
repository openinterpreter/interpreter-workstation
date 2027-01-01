import { isRetiredEndpoint, isRetiredModel, isRetiredProvider, RETIRED_MODEL_MESSAGE } from '../../../shared/retiredModels';
import type { HarnessSource } from '../../../shared/interpreterHarness';
import { match } from "ts-pattern";
import { createHash, randomUUID } from 'node:crypto';
import { nativeTerminalOwnerObserved } from '../../../server/utils/nativeTurnOwnership';
import { HOST_ONLY_SHELL_EXCLUDES } from '../../../server/utils/hostOnlyEnvironment';
import { inspectNativeCustodyTurn, nativeTurnReceipt } from './native-turn-receipt';
import { boundNativeTerminalStatus, validateNativeTerminalRequest, type NativeTerminalStatusRequest,
  type NativeTerminalStatusResponse } from './native-terminal-status';
import { ManagedGoalDocumentError, validateGoalDocumentInput, verifyGoalDocument, type ThreadGoalDocumentGetResponse,
  type ThreadGoalDocumentCreateParams, type ThreadGoalDocumentCreateResponse,
  type ThreadGoalDocumentSetParams, type ThreadGoalDocumentSetResponse } from './goal-document';
import type { CallerPolicyReadResponse, CallerPolicyRepairValues } from './protocol';
import { GoalMutationUnconfirmedError, GoalRevisionConflictError, GoalRevisionDeferredError,
  GoalRevisionUnavailableError, goalCasExpectedParams,
  omittedGoalRevision, type GoalReadStage, type ReportGoalRead,
  verifyThreadGoalRevision, type ThreadGoalRevision } from './goal-revision';
import { JSONRPCErrorCode, JSONRPCErrorException } from "json-rpc-2.0";
import { isNativeSubagentTurnStartRefusal, isNativeUnloadedSubagentResumeRefusal, isSubagentDirectInputRefusal, SubagentDirectInputError } from './subagent-input';
import { ThreadAdmissionConflict, ThreadAdmissionFence, type ThreadAdmissionLease } from './thread-admission-fence';
import type { v2 } from "../../../server/handlers/codex-generated-types/index";
import type { JsonValue } from "../../../server/handlers/codex-generated-types/serde_json/JsonValue";
import {
  getLocalModelProviderRuntime,
  LOCAL_MODEL_PROVIDER_RUNTIMES,
  type LocalModelProviderRuntime,
} from "../../../shared/types/provider";
import type {
  StreamImageAttachment,
  StreamSkillReference,
} from "./api-types";
import {
  CodexAppServerClient,
  StdioJsonRpcTransport,
  loadCodexRuntimeAccessSnapshot,
  type NativeInputOptions,
  type SimpleLocalPrefix,
} from "./app-server-client";
import type { Profile } from "./profiles";
import { providerConfigToJsonValue } from "./profiles";
import { attachCodexServerRequestApprovals } from "../../../server/utils/codexServerRequestApprovals";
import { isThreadHistoryCursor } from "../../../server/utils/threadHistoryPagination";

import {
  type AppServerNotification,
  isWindowsSandboxRoute,
  type McpResourceReadParams,
  type McpResourceReadResponse,
  type McpServerStatusListParams,
  type McpServerToolCallParams,
  type McpServerToolCallResponse,
  SERVER_METHOD,
} from "./protocol";

const DEFAULT_RUN_TURN_IDLE_TIMEOUT_MS = 3 * 60 * 1000;
// Native Local can be silent across two sequential OIX phases: packaged
// llama-server readiness (120s) and the first Chat SSE event (300s).
// Bound that wait once, without mistaking input receipts for model output.
const LOCAL_FIRST_OUTPUT_DEADLINE_MS = (120 + 300) * 1000;
const NATIVE_CUSTODY_PHASE_DEADLINE_MS = 12_000;
export const THREAD_LIST_OPERATOR_DEADLINE_MS = 12_000;
// Keep the exact-thread operator HTTP read bounded independently of the native
// RPC's lifetime. Two sequential reads reserve response time for an operator
// with an eight-second HTTP deadline; this cannot diagnose a request that
// never reaches this route. An expired native RPC may still complete later.
export const NATIVE_CUSTODY_OPERATOR_PHASE_DEADLINE_MS = 3_000;
// The global inspection reads every saved thread's queue twice, and the
// runtime answers those reads one after another. One pass over about ninety
// threads takes five seconds, so a budget sized for a handful of threads can
// never finish on a host with many. Callers of this route wait longer than
// this budget.
export const NATIVE_CUSTODY_GLOBAL_OPERATOR_DEADLINE_MS = 40_000;
const NATIVE_CUSTODY_GLOBAL_MAX_DEADLINE_MS = 60_000;
/** Queue reads in flight at once during one global inspection pass. */
const NATIVE_CUSTODY_GLOBAL_QUEUE_CONCURRENCY = 16;

export type NativeCustodyPhase = 'thread_read' | 'queue_read' | 'loaded_list' | 'thread_list'
  | 'terminal_status'
  | 'global_queue_read' | 'verify_loaded_list' | 'verify_thread_list' | 'verify_queue_read';

/** A failed inspection is never evidence that a native queue or command is empty. */
export class NativeCustodyPhaseError extends Error {
  constructor(
    readonly phase: NativeCustodyPhase,
    readonly category: 'deadline' | 'native_unavailable',
  ) {
    super('Native custody inspection unavailable.');
    this.name = 'NativeCustodyPhaseError';
  }
}

/** Fixed, content-free categories for failures after a native RPC returned. */
export class NativeGlobalInventoryError extends Error {
  constructor(
    readonly category: 'incomplete_list' | 'invalid_page' | 'invalid_identifiers' | 'invalid_cursor'
      | 'loaded_missing' | 'inventory_changed' | 'queue_changed',
    message: string,
    readonly missingLoadedThreadDigests?: readonly string[],
  ) {
    super(message);
    this.name = 'NativeGlobalInventoryError';
  }
}

async function nativeCustodyPhase<T>(
  phase: NativeCustodyPhase,
  operation: (beforeNextRequest: () => void) => Promise<T>,
  deadlineMs: number,
  onLate?: (phase: NativeCustodyPhase, status: 'completed' | 'failed') => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const expiresAt = performance.now() + deadlineMs;
  const expired = () => timedOut || performance.now() >= expiresAt;
  const requireTime = () => {
    if (expired()) throw new NativeCustodyPhaseError(phase, 'deadline');
  };
  try {
    const pending = operation(requireTime);
    if (onLate) void pending.then(() => {
      if (expired()) onLate(phase, 'completed');
    }, () => {
      if (expired()) onLate(phase, 'failed');
    });
    const result = await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new NativeCustodyPhaseError(phase, 'deadline'));
        }, Math.max(0, expiresAt - performance.now()));
      }),
    ]);
    // Promise microtasks can run after expiry but before the timeout callback.
    // In that ordering the result is still late, not a usable custody receipt.
    requireTime();
    return result;
  } catch (error) {
    requireTime();
    if (error instanceof NativeCustodyPhaseError) throw error;
    // Neither native exception text nor a late RPC result is an operator receipt.
    throw new NativeCustodyPhaseError(phase, 'native_unavailable');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type SteerErrorCode =
  | "active_turn_not_steerable"
  | "no_active_turn"
  | "other";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractJsonRpcErrorMessage(error: unknown): string | null {
  if (error instanceof JSONRPCErrorException) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  if (!isRecord(error) || typeof error.message !== "string") {
    return null;
  }
  return error.message;
}

function extractJsonRpcErrorData(error: unknown): unknown {
  if (error instanceof JSONRPCErrorException) {
    return error.data;
  }
  if (!isRecord(error) || !("data" in error)) {
    return null;
  }
  return error.data;
}

function extractCodexErrorInfo(error: unknown): v2.CodexErrorInfo | null {
  const data = extractJsonRpcErrorData(error);
  if (!isRecord(data) || !("codexErrorInfo" in data)) {
    return null;
  }
  return (data.codexErrorInfo as v2.CodexErrorInfo | null | undefined) ?? null;
}

function isNoActiveTurnSteerError(error: unknown): boolean {
  return extractJsonRpcErrorMessage(error) === "no active turn to steer";
}

export function getSteerErrorCode(error: unknown): SteerErrorCode {
  const codexErrorInfo = extractCodexErrorInfo(error);
  if (
    codexErrorInfo
    && typeof codexErrorInfo === "object"
    && "activeTurnNotSteerable" in codexErrorInfo
  ) {
    return "active_turn_not_steerable";
  }
  if (isNoActiveTurnSteerError(error)) {
    return "no_active_turn";
  }
  return "other";
}

function isReservedLocalProviderId(modelProvider: string): boolean {
  return LOCAL_MODEL_PROVIDER_RUNTIMES.includes(
    modelProvider as LocalModelProviderRuntime,
  );
}

function isLocalProviderId(modelProvider: string): boolean {
  return getLocalModelProviderRuntime(modelProvider) !== null;
}

// NOTE(victor): Thread listing requires two explicit filter overrides at codex v0.106.0:
// - sourceKinds: codex hardcodes SessionSource::VSCode for all app-server threads
//   (See: openinterpreter/codex codex-rs/app-server/src/message_processor.rs:185),
//   so we must include "vscode". "appServer" is for forward-compat.
// - modelProviders: docs say omitting includes all, but the implementation defaults to
//   config.model_provider_id ("openai"), hiding "interpreter" threads.
//   Passing [] explicitly disables the filter.
//   (See: openinterpreter/codex codex-rs/app-server/src/codex_message_processor.rs:3831)
export const THREAD_LIST_DEFAULTS: v2.ThreadListParams = {
  sortKey: "updated_at",
  sourceKinds: ["vscode", "appServer"],
  modelProviders: [],
  archived: false,
};

/** Every native kind of a thread spawned by another thread. */
export const SUBAGENT_THREAD_SOURCE_KINDS: v2.ThreadSourceKind[] = [
  'subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther',
];

/** `thread/list` with the runtime's experimental `parentThreadId` (granted by
 * the `experimentalApi` capability this client initializes with; absent from
 * the generated types). Only the parent-scoped list returns spawned children:
 * the unparented list requires a user-message preview, which they lack. */
export type NativeThreadListParams = v2.ThreadListParams & { parentThreadId?: string };

export class SavedThreadIdentityError extends Error {
  constructor() { super('Exact durable saved-thread identity unavailable.'); }
}

/** The runtime answered that it has no such thread. */
export class ThreadNotFoundError extends Error {
  constructor(readonly threadId: string) { super('Thread not found'); this.name = 'ThreadNotFoundError'; }
}

/** A thread without its turn history: enough to check it exists and where it works. */
export type ThreadShell = {
  id: string;
  cwd: string;
  status: v2.ThreadStatus['type'];
  parentThreadId: string | null;
  ephemeral: boolean;
  archived?: boolean;
};

const THREAD_SHELL_DEADLINE_MS = 10_000;
const TURN_SCAN_PAGE_SIZE = 20;
const TURN_SCAN_MAX_PAGES = 1_000;

/** A JSON-RPC error answered by the runtime itself (it has a numeric code)
 * saying the thread does not exist or cannot be addressed. */
function isThreadNotFoundError(error: unknown): boolean {
  const code = error instanceof JSONRPCErrorException ? error.code
    : isRecord(error) ? error.code : undefined;
  if (typeof code !== 'number') return false;
  const message = extractJsonRpcErrorMessage(error) ?? '';
  return /thread not found|no rollout found|invalid thread id/i.test(message);
}

export type StreamEvent =
  | { kind: "thread"; threadId: string }
  | { kind: "turn"; threadId: string; turnId: string; status: v2.TurnStatus }
  | { kind: "notification"; notification: AppServerNotification };

type RunTurnOptions = {
  threadId?: string;
  message?: string;
  /** Stable native input identity when the caller has durable custody. */
  clientUserMessageId?: string;
  attachments?: StreamImageAttachment[];
  skills?: StreamSkillReference[];
  sandboxPolicy?: v2.SandboxPolicy;
  model: string;
  modelProvider?: string | null;
  providerConfig?: Profile["providerConfig"];
  cwd?: string;
  baseInstructions?: string;
  /** Alternative fixed prefix for a verified fresh Simple Local request only. */
  simpleLocalBaseInstructions?: string;
  developerInstructions?: string;
  config?: Record<string, JsonValue> | null;
  effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
  summary?: "auto" | "concise" | "detailed" | "none" | null;
  idleTimeoutMs?: number | null;
  onEvent: (event: StreamEvent) => void;
  signal?: AbortSignal;
  beforeFreshDispatch?: () => void;
  dynamicTools?: v2.DynamicToolSpec[] | null;
  additionalWritableRoots?: string[];
};

type ResumeThreadOptions = {
  threadId: string;
  model: string | null;
  modelProvider?: string | null;
  providerConfig?: Profile["providerConfig"];
  cwd?: string;
  config?: Record<string, JsonValue> | null;
  /** Only after bounded native custody proves this saved thread is not loaded. */
  coldShellPolicy?: boolean;
  /** The config's shell policy names the thread's own existing caller. It is
   * applied only when the exact thread is verified not loaded; a loaded thread
   * keeps its live shell environment. */
  callerBoundShellPolicy?: boolean;
  /** A verified unloaded caller carrier must be installed, not silently omitted. */
  requireUnloadedShellPolicy?: boolean;
};

export class NativeStartAdmissionUnconfirmed extends Error {
  constructor(readonly threadId: string, readonly clientUserMessageId: string) {
    super('Native input admission could not be confirmed. Check the exact submission before sending again.');
    this.name = 'NativeStartAdmissionUnconfirmed';
  }
}

export class ColdCallerResumeUnconfirmed extends Error {
  constructor() {
    super('Cold caller resume outcome is unconfirmed');
    this.name = 'ColdCallerResumeUnconfirmed';
  }
}

export class ColdCallerUnloadUnconfirmed extends Error {
  constructor() {
    super('Cold caller unload outcome is unconfirmed');
    this.name = 'ColdCallerUnloadUnconfirmed';
  }
}

/** Whether a live thread owns an active Goal after it was resumed.
 * - `loaded`: the thread was not loaded and has now been loaded; the runtime
 *   starts the Goal's continuation turn once the thread is idle.
 * - `already_loaded`: the thread was loaded and idle; the runtime applies the
 *   status change itself and continues the Goal.
 * - `already_running`: a turn was running; no other turn is started and the
 *   Goal continues after it.
 * - `not_started`: the thread could not be confirmed loaded. The Goal is
 *   active, but nothing runs it until the thread is loaded. */
export type GoalContinuation = 'loaded' | 'already_loaded' | 'already_running' | 'not_started';

type ExistingThreadResumeOptions = {
  threadId: string;
  modelProvider?: string | null;
  model?: string | null;
  cwd?: string | null;
  config?: Record<string, JsonValue> | null;
  baseInstructions?: string | null;
  developerInstructions?: string | null;
  additionalWritableRoots?: string[];
  coldShellPolicy?: boolean;
  coldDispatch?: { generation: number; beforeDispatch(): void };
  /** Keep the shell policy when the exact thread is verified not loaded. */
  unloadedShellPolicy?: boolean;
  /** The caller just read the thread's load state. Not loaded: it gets the
   * scoped policy (a thread loaded since then refuses it). Loaded: it keeps
   * its live shell. */
  observedStatus?: 'notLoaded' | 'loaded';
};

type ForkThreadOptions = ResumeThreadOptions & {
  lastTurnId: string;
};

const TURN_BLOCKING_ITEM_TYPES = new Set<v2.ThreadItem["type"]>([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
]);

function isTurnBlockingItem(item: v2.ThreadItem): boolean {
  return TURN_BLOCKING_ITEM_TYPES.has(item.type);
}

function normalizeRunTurnIdleTimeoutMs(
  idleTimeoutMs: number | null | undefined,
): number | null {
  if (idleTimeoutMs === null || idleTimeoutMs === undefined) {
    return DEFAULT_RUN_TURN_IDLE_TIMEOUT_MS;
  }
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
    return null;
  }
  return idleTimeoutMs;
}

function describeTurnActivity(notification: AppServerNotification): string {
  return match(notification)
    .with(
      { method: SERVER_METHOD.itemStarted },
      (n) => `${n.method}:${n.params.item.type}`,
    )
    .with(
      { method: SERVER_METHOD.itemCompleted },
      (n) => `${n.method}:${n.params.item.type}`,
    )
    .with(
      { method: SERVER_METHOD.rawResponseItemCompleted },
      (n) => `${n.method}:${n.params.item.type}`,
    )
    .otherwise((n) => n.method);
}

export type CodexClient = Partial<Pick<CodexAppServerClient,
  'interpreterLocalList' | 'interpreterLocalAcquire' | 'interpreterLocalCancel' | 'interpreterLocalPrepare' | 'onLocalProgress'>> & {
  ensureConnected(): Promise<void>;
  connectedRuntimeGeneration?(): number | undefined;
  subscribe(handler: (notification: AppServerNotification) => void): () => void;
  onDisconnect(handler: (reason: string) => void): () => void;
  startThread(
    model: string,
    modelProvider?: string | null,
    baseInstructions?: string | null,
    cwd?: string | null,
    developerInstructions?: string | null,
  ): Promise<string>;
  startThreadWithConfig(
    model: string,
    modelProvider?: string | null,
    baseInstructions?: string | null,
    cwd?: string | null,
    config?: Record<string, JsonValue> | null,
    developerInstructions?: string | null,
    dynamicTools?: v2.DynamicToolSpec[] | null,
    additionalWritableRoots?: string[],
    simpleLocal?: SimpleLocalPrefix,
  ): Promise<string>;
  startMcpToolThread(params: {
    model?: string | null;
    modelProvider?: string | null;
    cwd?: string | null;
  }): Promise<string>;
  resumeThread(
    threadId: string,
    modelProvider?: string | null,
    model?: string | null,
    cwd?: string | null,
    config?: Record<string, JsonValue> | null,
    baseInstructions?: string | null,
    developerInstructions?: string | null,
    additionalWritableRoots?: string[],
    coldDispatch?: { generation: number; beforeDispatch(): void },
  ): Promise<string>;
  forkThread(
    threadId: string,
    lastTurnId: string,
    modelProvider?: string | null,
    model?: string | null,
    cwd?: string | null,
    config?: Record<string, JsonValue> | null,
  ): Promise<string>;
  startTurn(params: {
    threadId: string;
    message?: string;
    clientUserMessageId?: string;
    attachments?: StreamImageAttachment[];
    skills?: StreamSkillReference[];
    sandboxPolicy?: v2.SandboxPolicy;
    cwd?: string;
    model?: string;
    effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
    summary?: "auto" | "concise" | "detailed" | "none" | null;
    additionalWritableRoots?: string[];
  }, expectedGeneration?: number, beforeBoundedDispatch?: () => void, checkOffer?: () => void): Promise<v2.Turn>;
  steerTurn(params: {
    threadId: string;
    turnId: string;
    message?: string;
    clientUserMessageId?: string;
    attachments?: StreamImageAttachment[];
    skills?: StreamSkillReference[];
  }, checkOffer?: () => void): Promise<v2.TurnSteerResponse>;
  interruptTurn(threadId: string, turnId: string): Promise<void>;
  threadBackgroundTerminalsClean(
    threadId: string,
  ): Promise<Record<string, never>>;
  configValueWrite(keyPath: string, value: JsonValue): Promise<void>;
  configRead(params: v2.ConfigReadParams, generation?: number): Promise<v2.ConfigReadResponse>;
  configBatchWrite(
    params: v2.ConfigBatchWriteParams,
  ): Promise<v2.ConfigWriteResponse>;
  mcpServerReload(): Promise<v2.McpServerRefreshResponse>;
  mcpServerStatusList(
    params?: McpServerStatusListParams,
  ): Promise<v2.ListMcpServerStatusResponse>;
  mcpServerAuthStatusListViaCli(): Promise<Map<string, v2.McpAuthStatus>>;
  mcpServerLogoutViaCli(name: string): Promise<void>;
  mcpServerOauthLogin(
    params: v2.McpServerOauthLoginParams,
  ): Promise<v2.McpServerOauthLoginResponse>;
  mcpServerToolCall(
    params: McpServerToolCallParams,
  ): Promise<McpServerToolCallResponse>;
  mcpResourceRead(
    params: McpResourceReadParams,
  ): Promise<McpResourceReadResponse>;
  loginWithChatGPT(): Promise<{ loginId: string; authUrl: string }>;
  getAccount(refreshToken?: boolean): Promise<v2.GetAccountResponse>;
  accountRateLimitsRead?(params?: v2.GetAccountRateLimitsParams): Promise<v2.GetAccountRateLimitsResponse>;
  cancelLogin(loginId: string): Promise<void>;
  logout(): Promise<void>;
  modelList(params?: v2.ModelListParams): Promise<v2.ModelListResponse>;
  interpreterProviderList(
    params?: v2.InterpreterProviderListParams,
  ): Promise<v2.InterpreterProviderListResponse>;
  interpreterProviderSet(
    params: v2.InterpreterProviderSetParams,
  ): Promise<v2.InterpreterProviderSetResponse>;
  interpreterModelList(
    params?: v2.InterpreterModelListParams,
  ): Promise<v2.InterpreterModelListResponse>;
  interpreterModelSet(
    params: v2.InterpreterModelSetParams,
  ): Promise<v2.InterpreterModelSetResponse>;
  interpreterHarnessList(
    params: v2.InterpreterHarnessListParams,
  ): Promise<v2.InterpreterHarnessListResponse & { source: HarnessSource }>;
  interpreterHarnessSet(
    params: v2.InterpreterHarnessSetParams,
  ): Promise<v2.InterpreterHarnessSetResponse>;
  skillsList(params?: v2.SkillsListParams): Promise<v2.SkillsListResponse>;
  skillsConfigWrite(
    params: v2.SkillsConfigWriteParams,
  ): Promise<v2.SkillsConfigWriteResponse>;
  pluginList?(params?: v2.PluginListParams): Promise<v2.PluginListResponse>;
  pluginInstalled?(params?: v2.PluginInstalledParams): Promise<v2.PluginInstalledResponse>;
  pluginRead?(params: v2.PluginReadParams): Promise<v2.PluginReadResponse>;
  pluginInstall?(params: v2.PluginInstallParams): Promise<v2.PluginInstallResponse>;
  pluginUninstall?(params: v2.PluginUninstallParams): Promise<v2.PluginUninstallResponse>;
  marketplaceAdd?(params: v2.MarketplaceAddParams): Promise<v2.MarketplaceAddResponse>;
  marketplaceRemove?(params: v2.MarketplaceRemoveParams): Promise<v2.MarketplaceRemoveResponse>;
  marketplaceUpgrade?(params?: v2.MarketplaceUpgradeParams): Promise<v2.MarketplaceUpgradeResponse>;
  windowsSandboxSetupStart(
    params: v2.WindowsSandboxSetupStartParams,
  ): Promise<v2.WindowsSandboxSetupStartResponse>;
  threadList(params?: v2.ThreadListParams): Promise<v2.ThreadListResponse>;
  threadLoadedList(params?: v2.ThreadLoadedListParams, generation?: number): Promise<v2.ThreadLoadedListResponse>;
  threadUnsubscribe?(params: v2.ThreadUnsubscribeParams, generation: number,
    beforeDispatch: () => void): Promise<v2.ThreadUnsubscribeResponse>;
  threadRead(params: v2.ThreadReadParams, generation?: number): Promise<v2.ThreadReadResponse>;
  threadTurnsList(params: v2.ThreadTurnsListParams, generation?: number): Promise<v2.ThreadTurnsListResponse>;
  threadSupervisorSnapshot(threadId: string): Promise<v2.Thread>;
  threadBackgroundTerminalsStatus?(params: Omit<NativeTerminalStatusRequest, 'terminalGeneration'>): Promise<NativeTerminalStatusResponse>;
  threadBackgroundTerminalsList?(params: { threadId: string; cursor?: string | null; limit?: number | null }): Promise<{
    data: Array<{ itemId: string; turnId?: string | null; nativeProcessId?: string | null;
      terminalGeneration?: number | null; [key: string]: unknown }>;
    nextCursor: string | null;
  }>;
  threadQueueList(params: { threadId: string; cursor?: string | null; limit?: number | null }, generation?: number): Promise<{
    data: Array<{ id: string; clientUserMessageId: string; input: unknown[] }>;
    nextCursor: string | null;
  }>;
  threadSetName(params: v2.ThreadSetNameParams): Promise<v2.ThreadSetNameResponse>;
  threadGoalSet(params: v2.ThreadGoalSetParams): Promise<v2.ThreadGoalSetResponse>;
  threadGoalGet(params: v2.ThreadGoalGetParams): Promise<v2.ThreadGoalGetResponse>;
  captureSupervisorObservation?(): () => boolean;
  threadGoalRevisionGet?(params: v2.ThreadGoalGetParams, expiresAt?: number): Promise<v2.ThreadGoalGetResponse>;
  threadGoalRevisionSet?(params: v2.ThreadGoalSetParams): Promise<v2.ThreadGoalSetResponse>;
  agentCallerPolicyRead?(params: { threadId: string }): Promise<CallerPolicyReadResponse>;
  /** Experimental thread/settings/update, model and effort only. */
  threadSettingsUpdate?(params: { threadId: string; model: string; effort: string }): Promise<void>;
  agentCallerPolicyRepair?(params: { threadId: string; expectedPolicyGeneration: string;
    expectedOwnerIdentity: string; values: CallerPolicyRepairValues }): Promise<CallerPolicyReadResponse & { repaired: boolean }>;
  threadGoalDocumentGet?(params: { threadId: string }): Promise<ThreadGoalDocumentGetResponse>;
  threadGoalDocumentCreate?(params: ThreadGoalDocumentCreateParams): Promise<ThreadGoalDocumentCreateResponse>;
  threadGoalDocumentSet?(params: ThreadGoalDocumentSetParams): Promise<ThreadGoalDocumentSetResponse>;
  threadGoalDocumentRevisionSet?(params: ThreadGoalDocumentSetParams): Promise<ThreadGoalDocumentSetResponse>;
  threadArchive(params: v2.ThreadArchiveParams): Promise<v2.ThreadArchiveResponse>;
  threadUnarchive(params: v2.ThreadUnarchiveParams): Promise<v2.ThreadUnarchiveResponse>;
  onAuthInvalidated(handler: (reason: string) => void): () => void;
};

function isJsonObject(value: JsonValue | null | undefined): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withElectronRunAsNodeConfig(
  config?: Record<string, JsonValue> | null,
): Record<string, JsonValue> {
  const nextConfig = { ...(config ?? {}) };
  const shellEnvironmentPolicy = isJsonObject(nextConfig.shell_environment_policy)
    ? nextConfig.shell_environment_policy
    : {};
  const set = isJsonObject(shellEnvironmentPolicy.set)
    ? shellEnvironmentPolicy.set
    : {};

  nextConfig.shell_environment_policy = {
    ...shellEnvironmentPolicy,
    set: {
      ...set,
      ELECTRON_RUN_AS_NODE: "1",
    },
  };

  return nextConfig;
}

/** A loaded OIX thread retains its original shell scope. Replacing that policy
 * on resume can add keys and is rejected before a native turn is admitted.
 * Rotate the existing caller through the dedicated native wake path instead;
 * ordinary continuations keep the persisted caller/shell policy unchanged.
 * A thread that is not loaded never resumes with this config alone: without
 * a policy the runtime would give its shell the whole service environment.
 */
function configForExistingThread(config?: Record<string, JsonValue> | null): Record<string, JsonValue> {
  const { shell_environment_policy: _retainedShellPolicy, ...rest } = config ?? {};
  return rest;
}

/** Which check refused an unloaded thread's carrier resume. Content-free. */
export type CarrierCustodyCheck = 'loaded' | 'active_turn' | 'pending_approval' | 'status_unstable'
  | 'read_failed' | 'resume_rejected';
const TRANSIENT_CARRIER_CHECKS: readonly CarrierCustodyCheck[] = ['status_unstable', 'read_failed'];
/** The runtime's refusals of a shell policy for a thread that is (still)
 * loaded: its live environment is kept. */
const LOADED_POLICY_REFUSALS = ['loaded thread may only rotate existing shell environment values',
  'cannot update shell environment policy of an active thread'];
/** Bounded attempts of the unloaded-thread check within one resume. */
export const CARRIER_CUSTODY_ATTEMPTS = 3;
const CARRIER_CUSTODY_RETRY_MS = 250;

/** A carrier resume was refused. Nothing was resumed: the caller's input is
 * not admitted and is offered again later under its own rules. `code` is
 * recorded with that input's failure. */
export class CarrierCustodyRejection extends Error {
  readonly code: string;
  constructor(readonly check: CarrierCustodyCheck, readonly custodyStatus: string | null) {
    super('Unloaded thread carrier custody rejected; nothing was resumed.');
    this.name = 'CarrierCustodyRejection';
    this.code = `CARRIER_CUSTODY_${check.toUpperCase()}`;
  }
}

/** No scoped shell policy could be built: the thread is not resumed. */
export class ScopedShellPolicyUnavailableError extends Error {
  readonly code = 'SCOPED_SHELL_POLICY_UNAVAILABLE';
  constructor() {
    super('Scoped shell environment policy unavailable; nothing was resumed.');
    this.name = 'ScopedShellPolicyUnavailableError';
  }
}

/** The runtime's own allowlist of ordinary variables (PATH, HOME, LANG and
 * similar), with nothing set. Used when no richer scoped base is registered. */
const MINIMAL_SCOPED_SHELL_POLICY: Record<string, JsonValue> = { inherit: 'core', set: {} };
const CALLER_SHELL_KEYS = ['INTERPRETER_CALLER_TOKEN', 'INTERPRETER_CLI_PATH',
  'INTERPRETER_CLI_SERVER_CONNECTION'];

/** Builds the scoped shell policy of a thread loaded without a carrier: the
 * carrier's base environment without its caller variables. */
export type ScopedShellPolicyProvider = (request: { threadId: string; cwd: string | null }) => JsonValue;
let scopedShellPolicyProvider: ScopedShellPolicyProvider | null = null;

export function setScopedShellPolicyProvider(provider: ScopedShellPolicyProvider | null): () => void {
  const previous = scopedShellPolicyProvider;
  scopedShellPolicyProvider = provider;
  return () => { scopedShellPolicyProvider = previous; };
}

/** The scoped policy, or a refusal. Only the runtime allowlist, or full
 * inheritance with the host-only credentials excluded, and no caller variable
 * is accepted, so a faulty provider cannot widen it. */
function scopedShellPolicyFor(threadId: string, cwd: string | null): Record<string, JsonValue> {
  let policy: JsonValue;
  try {
    policy = scopedShellPolicyProvider ? scopedShellPolicyProvider({ threadId, cwd }) : MINIMAL_SCOPED_SHELL_POLICY;
  } catch {
    throw new ScopedShellPolicyUnavailableError();
  }
  // `inherit: all` (a machine-run host) is accepted only with every host-only
  // credential excluded, exactly as the carrier policy of that host.
  const exclude = isJsonObject(policy) ? policy.exclude : undefined;
  const hostOnlyExcluded = Array.isArray(exclude) &&
    HOST_ONLY_SHELL_EXCLUDES.every(pattern => exclude.includes(pattern));
  if (!isJsonObject(policy) || !isJsonObject(policy.set) ||
      !(policy.inherit === 'core' || (policy.inherit === 'all' && hostOnlyExcluded)) ||
      (exclude !== undefined && !hostOnlyExcluded) ||
      Object.keys(policy).some(key => key !== 'inherit' && key !== 'set' && key !== 'exclude') ||
      Object.keys(policy.set).some(key => CALLER_SHELL_KEYS.includes(key.toUpperCase())) ||
      Object.values(policy.set).some(value => typeof value !== 'string')) {
    throw new ScopedShellPolicyUnavailableError();
  }
  return policy;
}

/** A fresh app CLI shell carrier for a saved thread that is not loaded. The
 * provider registers its caller before returning; `rollback` restores the
 * prior caller if the resume fails and `commit` retires it after success. */
export type UnloadedThreadCarrier = {
  shellPolicy: JsonValue;
  commit(): void;
  rollback(): void;
};

export type UnloadedThreadCarrierProvider = (request: {
  service: CodexService;
  threadId: string;
  /** Working directory reported by the saved native thread. */
  cwd: string;
}) => Promise<UnloadedThreadCarrier>;

let unloadedThreadCarrierProvider: UnloadedThreadCarrierProvider | null = null;

/** Register the carrier used when input resumes an unloaded saved thread.
 * Returns a function that restores the previous registration. */
export function setUnloadedThreadCarrierProvider(
  provider: UnloadedThreadCarrierProvider | null,
): () => void {
  const previous = unloadedThreadCarrierProvider;
  unloadedThreadCarrierProvider = provider;
  return () => { unloadedThreadCarrierProvider = previous; };
}

export function extractNotificationThreadId(notification: AppServerNotification) {
  return match(notification)
    .with({ method: SERVER_METHOD.threadStarted }, (n) => n.params.thread.id)
    .with({ method: SERVER_METHOD.turnStarted }, (n) => n.params.threadId)
    .with({ method: SERVER_METHOD.turnCompleted }, (n) => n.params.threadId)
    .with({ method: SERVER_METHOD.turnPlanUpdated }, (n) => n.params.threadId)
    .with({ method: SERVER_METHOD.threadNameUpdated }, (n) => n.params.threadId)
    .with({ method: SERVER_METHOD.itemStarted }, (n) => n.params.threadId)
    .with({ method: SERVER_METHOD.itemCompleted }, (n) => n.params.threadId)
    .with({ method: SERVER_METHOD.rawResponseItemCompleted }, (n) => n.params.threadId)
    .with({ method: SERVER_METHOD.agentMessageDelta }, (n) => n.params.threadId)
    .with({ method: SERVER_METHOD.planDelta }, (n) => n.params.threadId)
    .with(
      { method: SERVER_METHOD.reasoningSummaryTextDelta },
      (n) => n.params.threadId,
    )
    .with(
      { method: SERVER_METHOD.reasoningSummaryPartAdded },
      (n) => n.params.threadId,
    )
    .with(
      { method: SERVER_METHOD.reasoningTextDelta },
      (n) => n.params.threadId,
    )
    .with(
      { method: SERVER_METHOD.commandExecutionOutputDelta },
      (n) => n.params.threadId,
    )
    .with(
      { method: SERVER_METHOD.commandExecutionTerminalInteraction },
      (n) => n.params.threadId,
    )
    .with(
      { method: SERVER_METHOD.fileChangeOutputDelta },
      (n) => n.params.threadId,
    )
    .with(
      { method: SERVER_METHOD.mcpToolCallProgress },
      (n) => n.params.threadId,
    )
    .with({ method: SERVER_METHOD.streamError }, (n) => n.params.threadId)
    .otherwise(() => null);
}

export function extractNotificationTurnId(notification: AppServerNotification) {
  return match(notification)
    .with({ method: SERVER_METHOD.turnStarted }, (n) => n.params.turn.id)
    .with({ method: SERVER_METHOD.turnCompleted }, (n) => n.params.turn.id)
    .with({ method: SERVER_METHOD.turnPlanUpdated }, (n) => n.params.turnId)
    .with({ method: SERVER_METHOD.itemStarted }, (n) => n.params.turnId)
    .with({ method: SERVER_METHOD.itemCompleted }, (n) => n.params.turnId)
    .with({ method: SERVER_METHOD.rawResponseItemCompleted }, (n) => n.params.turnId)
    .with({ method: SERVER_METHOD.agentMessageDelta }, (n) => n.params.turnId)
    .with({ method: SERVER_METHOD.planDelta }, (n) => n.params.turnId)
    .with(
      { method: SERVER_METHOD.reasoningSummaryTextDelta },
      (n) => n.params.turnId,
    )
    .with(
      { method: SERVER_METHOD.reasoningSummaryPartAdded },
      (n) => n.params.turnId,
    )
    .with(
      { method: SERVER_METHOD.reasoningTextDelta },
      (n) => n.params.turnId,
    )
    .with(
      { method: SERVER_METHOD.commandExecutionOutputDelta },
      (n) => n.params.turnId,
    )
    .with(
      { method: SERVER_METHOD.commandExecutionTerminalInteraction },
      (n) => n.params.turnId,
    )
    .with(
      { method: SERVER_METHOD.fileChangeOutputDelta },
      (n) => n.params.turnId,
    )
    .with({ method: SERVER_METHOD.mcpToolCallProgress }, (n) => n.params.turnId)
    .with({ method: SERVER_METHOD.streamError }, (n) => n.params.turnId)
    .otherwise(() => null);
}

export type TurnEndedOutcome = "completed" | "failed" | "interrupted";
export type TurnEndedEvent = {
  threadId: string;
  turnId: string;
  outcome: TurnEndedOutcome;
  /** Final assistant message text of the turn, or "" when none was seen. */
  summary: string;
  /** The turn's structured error as the runtime reported it, if any. */
  error?: unknown;
};
const turnEndedListeners = new Set<(event: TurnEndedEvent) => void>();

/** Observe every native turn ending, independent of which path started it.
 * Listeners survive a runtime restart because they are process-wide. */
export function onTurnEnded(listener: (event: TurnEndedEvent) => void): () => void {
  turnEndedListeners.add(listener);
  return () => { turnEndedListeners.delete(listener); };
}

export function turnEndedOutcome(status: unknown): TurnEndedOutcome | null {
  return status === "completed" || status === "failed" || status === "interrupted" ? status : null;
}

/** The text of the last agent message among native turn items, read defensively. */
export function lastAgentMessageText(items: unknown): string {
  if (!Array.isArray(items)) return "";
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index] as { type?: unknown; text?: unknown } | null;
    if (item && typeof item === "object" && item.type === "agentMessage" && typeof item.text === "string") {
      return item.text;
    }
  }
  return "";
}

const MAX_TRACKED_AGENT_MESSAGES = 256;

/** The rollout file of a saved thread ends in `-<threadId>.jsonl`; after a
 * native history revert it ends in `-<threadId>_<revisionId>.jsonl`. */
function savedRolloutNameMatches(sessionPath: string, threadId: string): boolean {
  if (sessionPath.endsWith(`-${threadId}.jsonl`)) return true;
  const suffix = `-${threadId}_`;
  const at = sessionPath.lastIndexOf(suffix);
  if (at < 0) return false;
  const rest = sessionPath.slice(at + suffix.length);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/.test(rest);
}

function historyProviderRoute(provider: string, table: unknown): 'eligible' | 'retired' | 'unknown' {
  const entry = isRecord(table) ? table[provider] : undefined;
  if (provider === 'local') return entry === undefined ? 'eligible' : 'unknown';
  if (entry === undefined && (provider === 'openai' || isReservedLocalProviderId(provider))) return 'eligible';
  if (!isRecord(entry) || typeof entry.base_url !== 'string') return 'unknown';
  if (isRetiredEndpoint(entry.base_url)) return 'retired';
  try {
    return /^https?:$/.test(new URL(entry.base_url).protocol) ? 'eligible' : 'unknown';
  } catch {
    return 'unknown';
  }
}

// Native resumes can run queued input without a subsequent turn/start.
// Check both the original thread and the requested route before loading it.
// Read only metadata and keep admission reads on the same runtime generation.
export async function checkModelRoute(client: CodexClient, options: {
  modelProvider?: string | null; model?: string | null; cwd?: string | null;
  config?: Record<string, JsonValue> | null;
}, thread?: v2.Thread, generation?: number): Promise<void> {
  await readCheckedModelRoute(client, options, thread, generation);
}

async function readCheckedModelRoute(
  client: CodexClient,
  options: Parameters<typeof checkModelRoute>[1],
  thread?: v2.Thread,
  generation?: number,
) {
  const inline = options.config;
  const requested = options.modelProvider
    ?? (typeof inline?.model_provider === 'string' ? inline.model_provider : undefined);
  if (isRetiredModel({ provider: requested, model: options.model ?? undefined })
      || (thread && isRetiredModel({ provider: thread.modelProvider, model: thread.model ?? undefined }))) {
    throw new Error(RETIRED_MODEL_MESSAGE);
  }
  const { config } = await client.configRead({ cwd: options.cwd ?? thread?.cwd }, generation);
  const selected = requested ?? config.model_provider;
  if (selected === 'local' || thread?.modelProvider === 'local') {
    // A configured gateway cannot stand in for the native engine, even on
    // resume. Never let an implicit default authorize a new Local thread.
    if (selected !== 'local' || (!thread && requested !== 'local')
      || (thread && (thread.modelProvider !== 'local' || !thread.model
        || (options.model != null && thread.model !== options.model)))
      || [inline?.model_providers, config.model_providers].some(table => isRecord(table) && 'local' in table)) {
      throw new Error('Local route unavailable. Choose a verified model for a new chat.');
    }
  }
  if (isRetiredProvider(selected) || (!requested && !options.model && isRetiredModel({ model: config.model ?? undefined }))) {
    throw new Error(RETIRED_MODEL_MESSAGE);
  }
  if (thread) {
    // A new workspace's provider table cannot vouch for the saved alias.
    const original = thread.cwd && options.cwd && thread.cwd !== options.cwd
      ? (await client.configRead({ cwd: thread.cwd }, generation)).config
      : config;
    const route = historyProviderRoute(thread.modelProvider, original.model_providers);
    if (thread.modelProvider === 'local' && route !== 'eligible') throw new Error('Local route changed.');
    if (route === 'retired') throw new Error(RETIRED_MODEL_MESSAGE);
    if (route === 'unknown' && selected !== thread.modelProvider) {
      throw new Error('Could not verify the original provider. Start a separate chat to change providers.');
    }
  }
  for (const id of [selected, thread?.modelProvider]) {
    if (!id) continue;
    for (const table of [inline?.model_providers, config.model_providers]) {
      const entry = isRecord(table) ? table[id] : undefined;
      if (isRecord(entry) && isRetiredEndpoint(entry.base_url)) throw new Error(RETIRED_MODEL_MESSAGE);
    }
  }
  return config;
}

// A saved Minimal choice overrides the workspace harness. Without a saved
// choice, config/read must positively identify Auto (including null) or Minimal.
function allowsSimpleLocalPrefix(workspace: unknown, saved: unknown): boolean {
  if (!isRecord(workspace) || workspace.profile != null || workspace.model_instructions_file != null
    || workspace.personality != null || workspace.instructions != null || workspace.developer_instructions != null
    || workspace.additional_developer_instructions != null) return false;
  return saved === 'minimal' || (saved === undefined
    && (workspace.harness === null || workspace.harness === 'auto' || workspace.harness === 'minimal'));
}

export class CodexService {
  private readonly activeTurns = new Map<string, string | null>();
  private readonly threadAdmissions = new ThreadAdmissionFence();
  /** Threads this runtime loaded with the scoped policy and no caller. Only
   * these may later gain a caller in place (see `bindLoadedThreadCaller`). */
  private readonly scopedWithoutCarrier = new Map<string, string | null>();
  /** Threads whose resume was skipped because the runtime reported them
   * loaded; their next turn/start must find them still loaded. */
  private readonly loadedWithoutResume = new Set<string>();
  private readonly provisionedProviders = new Set<string>();
  private reservedLocalOverridesCleared = false;
  private reservedLocalOverrideCleanup: Promise<void> | null = null;
  /** Last completed agent message per live turn, for turn-ended listeners. A
   * `turn/completed` notification does not necessarily carry its items. */
  private readonly lastAgentMessages = new Map<string, string>();

  constructor(private readonly client: CodexClient) {
    // Native OIX features can start turns without going through runTurn(), so
    // keep their terminal failures visible in the service journal as well.
    this.client.subscribe((notification) => {
      if (turnEndedListeners.size > 0) this.observeTurnEnding(notification);
      if (
        notification.method === SERVER_METHOD.streamError
        && !notification.params.willRetry
      ) {
        console.error(
          `[codex-native-turn] terminal stream error threadId=${notification.params.threadId} turnId=${notification.params.turnId}`,
        );
        return;
      }
      if (
        notification.method === SERVER_METHOD.turnCompleted
        && notification.params.turn.status === "failed"
      ) {
        console.error(
          `[codex-native-turn] failed threadId=${notification.params.threadId} turnId=${notification.params.turn.id}`,
        );
      }
    });
  }

  private observeTurnEnding(notification: AppServerNotification): void {
    if (notification.method === SERVER_METHOD.itemCompleted) {
      const params = notification.params as { threadId?: unknown; turnId?: unknown; item?: unknown };
      const text = lastAgentMessageText([params.item]);
      if (text && typeof params.threadId === "string" && typeof params.turnId === "string") {
        const key = `${params.threadId}:${params.turnId}`;
        this.lastAgentMessages.delete(key);
        this.lastAgentMessages.set(key, text);
        if (this.lastAgentMessages.size > MAX_TRACKED_AGENT_MESSAGES) {
          const oldest = this.lastAgentMessages.keys().next().value;
          if (oldest !== undefined) this.lastAgentMessages.delete(oldest);
        }
      }
      return;
    }
    if (notification.method !== SERVER_METHOD.turnCompleted) return;
    const { threadId, turn } = notification.params as { threadId?: unknown;
      turn?: { id?: unknown; status?: unknown; items?: unknown; error?: unknown } };
    if (typeof threadId !== "string" || !turn || typeof turn.id !== "string") return;
    const key = `${threadId}:${turn.id}`;
    const tracked = this.lastAgentMessages.get(key) ?? "";
    this.lastAgentMessages.delete(key);
    const outcome = turnEndedOutcome(turn.status);
    if (!outcome) return;
    const event: TurnEndedEvent = { threadId, turnId: turn.id, outcome,
      summary: lastAgentMessageText(turn.items) || tracked,
      ...(turn.error !== undefined && turn.error !== null && { error: turn.error }) };
    for (const listener of turnEndedListeners) {
      try { listener(event); } catch (error) { console.error("[codex-native-turn] turn-ended listener failed", error); }
    }
  }

  /** All ordinary ingress converges on the same native turn/start or
   * turn/steer submission. This is an RPC receipt, not durable admission:
   * durable producers must still reconcile their client ID in native history.
   */
  private submitNativeInput(input: Parameters<CodexService['submitAdmittedNativeInput']>[0]) {
    return this.threadAdmissions.admit(input.params.threadId, lease => this.submitAdmittedNativeInput(input, lease));
  }

  private async submitAdmittedNativeInput(
    input: { checkOffer?: () => void } & ({ kind: 'start'; params: Parameters<CodexClient['startTurn']>[0];
      beforeFreshDispatch?: () => void;
      existingThread?: { config?: Record<string, JsonValue>;
        model?: string | null; modelProvider?: string | null;
        baseInstructions?: string; developerInstructions?: string;
        additionalWritableRoots?: string[];
        /** The config's shell policy names a caller this producer has bound. */
        callerBoundShellPolicy?: boolean;
        /** UI observers already own the null reservation before turn/start. */
        preReserved?: boolean;
        /** An exact input ID with a producer equipped to reconcile uncertainty. */
        boundedStart?: boolean;
        /** A producer already read the target shell on this connection. */
        observedGeneration?: number;
        onPhase?: (phase: 'resume' | 'start') => void } }
      | { kind: 'steer'; params: Parameters<CodexClient['steerTurn']>[0] }),
    admission: ThreadAdmissionLease,
  ): Promise<{ turnId: string; status?: v2.TurnStatus }> {
    // Thread admission may have waited behind another sender.
    input.checkOffer?.();
    if (input.kind === 'start') {
      const { threadId } = input.params;
      const connectedGeneration = input.existingThread ? this.client.connectedRuntimeGeneration?.() : undefined;
      const generation = input.existingThread?.observedGeneration ?? connectedGeneration;
      if (input.existingThread) {
        // No reconnecting read under existing-thread admission custody.
        if (generation === undefined || generation !== connectedGeneration) {
          throw new CarrierCustodyRejection('read_failed', null);
        }
        if (input.existingThread.preReserved) {
          if (!this.activeTurns.has(threadId) || this.activeTurns.get(threadId) !== null) {
            throw new Error('Existing input reservation changed before admission');
          }
        } else {
          await this.reconcileTerminalTurn(threadId, generation);
          this.assertNoActiveTurn(threadId);
          this.activeTurns.set(threadId, null);
        }
      }
      try {
        if (input.existingThread) {
          input.existingThread.onPhase?.('resume');
          await this.resumeExistingThreadForInput({ threadId,
            modelProvider: input.existingThread.modelProvider ?? null,
            model: input.existingThread.model ?? null,
            cwd: input.params.cwd, config: input.existingThread.config,
            baseInstructions: input.existingThread.baseInstructions,
            developerInstructions: input.existingThread.developerInstructions,
            additionalWritableRoots: input.existingThread.additionalWritableRoots },
          admission, generation!, input.existingThread.callerBoundShellPolicy === true);
          if (!input.existingThread.boundedStart) input.existingThread.onPhase?.('start');
        }
        let turn: Awaited<ReturnType<CodexClient['startTurn']>>;
        const skippedResume = this.loadedWithoutResume.delete(threadId);
        try {
          if (input.existingThread?.boundedStart) {
            const clientId = input.params.clientUserMessageId!;
            turn = await admission.protectCallerMutation(async lease => {
              let possiblySent = false;
              try {
                const result = await this.client.startTurn(input.params, generation, () => {
                  input.existingThread?.onPhase?.('start');
                  lease.requireReconciliation(clientId);
                  possiblySent = true;
                });
                lease.settle();
                return result;
              } catch (error) {
                if (possiblySent) {
                  // The same connected turn/start correlation can give an
                  // authoritative refusal. Everything else stays in custody.
                  if (this.client.connectedRuntimeGeneration?.() === generation &&
                      isNativeSubagentTurnStartRefusal(error)) {
                    lease.settle();
                    throw error;
                  }
                  throw new NativeStartAdmissionUnconfirmed(threadId, clientId);
                }
                throw error;
              }
            });
          } else if (!input.existingThread && input.beforeFreshDispatch) {
            // The client calls this guard after its last policy read. Pin the
            // connection so no reconnect can slip between the guard and write.
            const current = this.client.connectedRuntimeGeneration?.();
            if (current === undefined) throw new Error('Local runtime disconnected.');
            turn = await this.client.startTurn(input.params, current, undefined, input.beforeFreshDispatch);
          } else {
            turn = input.checkOffer
              ? await this.client.startTurn(input.params, generation, undefined, input.checkOffer)
              : await this.client.startTurn(input.params, generation);
          }
        } catch (error) {
          if (error instanceof NativeStartAdmissionUnconfirmed) throw error;
          // The thread was unloaded or the runtime restarted after it refused
          // the policy: nothing was admitted or loaded; the input is offered
          // again and its next resume loads the thread scoped.
          if (skippedResume && /thread not found/i.test(error instanceof Error ? error.message : '')) {
            console.warn('[Unloaded thread carrier]', JSON.stringify({ threadId, carrier: 'not_given',
              check: 'status_unstable', custodyStatus: 'notLoaded', next: 'not_resumed' }));
            throw new CarrierCustodyRejection('status_unstable', 'notLoaded');
          }
          throw error;
        }
        this.activeTurns.set(threadId, turn.id);
        return { turnId: turn.id, status: turn.status };
      } catch (error) {
        if (this.activeTurns.get(threadId) === null) this.activeTurns.delete(threadId);
        throw input.existingThread ? await this.subagentInputRefusal(error, threadId, generation) : error;
      }
    }
    await this.checkThreadRoute(input.params.threadId);
    const response = input.checkOffer
      ? await this.client.steerTurn(input.params, input.checkOffer)
      : await this.client.steerTurn(input.params);
    if (response?.turnId !== input.params.turnId) {
      throw new Error('Exact native steer receipt could not be verified');
    }
    // A steer receipt is not a lifecycle observation. Its reply may arrive
    // after completion or after another turn became active.
    return { turnId: response.turnId };
  }

  private async checkThreadRoute(threadId: string, options: Parameters<typeof checkModelRoute>[1] = {},
    generation = this.client.connectedRuntimeGeneration?.()): Promise<v2.Thread> {
    const { thread } = await this.client.threadRead({ threadId, includeTurns: false }, generation);
    if (thread.id !== threadId) throw new Error('Existing thread identity changed');
    await checkModelRoute(this.client, options, thread, generation);
    return thread;
  }

  /** Shared existing-thread preparation for UI, peer, timer and external
   * inputs. Producers choose their own auth and durable custody; none may
   * replace a loaded thread's shell scope or silently change its identity.
   * Every resume carries a shell policy unless the thread is observed loaded:
   * a thread loaded without one would inherit the whole service environment.
   */
  private async resumeExistingInputThread(options: ExistingThreadResumeOptions): Promise<string> {
    if (!options.observedStatus && (options.coldShellPolicy || options.unloadedShellPolicy)) {
      await this.checkThreadRoute(options.threadId, options, options.coldDispatch?.generation);
    }
    if (options.coldShellPolicy) {
      // Cold binding needs only this thread's loaded identity. A full global
      // inventory also reads every other queue twice; unrelated useful work
      // must not become a prerequisite for this exact-thread transition.
      const generation = options.coldDispatch?.generation;
      if (generation === undefined) throw new Error('Cold caller custody requires the original native connection');
      const loadedBefore = await this.threadIsListedLoaded(options.threadId, generation);
      const custody = await this.readNativeCustody(options.threadId, undefined, undefined, generation, true);
      const loadedAfter = await this.threadIsListedLoaded(options.threadId, generation);
      if (custody.status !== 'notLoaded' || custody.queuedSubmissionCount !== 0 ||
          loadedBefore || loadedAfter ||
          !options.config?.shell_environment_policy) {
        throw new Error('Cold caller bind requires an unloaded idle thread and empty native queues');
      }
    }
    if (options.unloadedShellPolicy) {
      // Only a thread with no live shell environment may receive new shell
      // keys. Its own queued input does not matter: it is what resumes it.
      if (!options.config?.shell_environment_policy) {
        throw new Error('Thread is loaded; its shell environment is kept');
      }
      const expectedCwd = options.coldDispatch ? options.cwd : undefined;
      if (options.coldDispatch && !expectedCwd) {
        throw new CarrierCustodyRejection('read_failed', null);
      }
      await this.assertUnloadedForShellPolicy(options.threadId, options.coldDispatch?.generation,
        expectedCwd ?? undefined);
    }
    let config = options.coldShellPolicy || options.unloadedShellPolicy
      ? options.config : configForExistingThread(options.config);
    let scopedWithoutCarrier = false;
    if (!options.coldShellPolicy && !options.unloadedShellPolicy) {
      // A loaded thread keeps its live shell. Any other thread, or one whose
      // state cannot be read, is given the scoped policy or not resumed.
      let status: string = options.observedStatus ?? 'unknown';
      if (!options.observedStatus) {
        let thread: v2.Thread;
        try {
          ({ thread } = await this.client.threadRead({ threadId: options.threadId, includeTurns: false }));
          if (thread.id !== options.threadId) throw new Error('Existing thread identity changed');
        } catch {
          console.warn('[Unloaded thread carrier]', JSON.stringify({ threadId: options.threadId,
            carrier: 'not_given', check: 'read_failed', custodyStatus: null, next: 'not_resumed' }));
          throw new CarrierCustodyRejection('read_failed', null);
        }
        await checkModelRoute(this.client, options, thread);
        status = thread.status.type;
      }
      // Read as loaded or not, the resume carries the scoped policy, because a
      // thread read as loaded can still be loaded by this very resume
      // (runtime rust-v0.0.70, app-server): an idle thread with no
      // subscribers is unloaded on its own (thread_lifecycle.rs:367-384), and
      // any config override tears such a thread down and loads it again with
      // the resume's config, with no delay (thread_processor.rs:4404-4419). A
      // thread that is still loaded refuses the policy and keeps its live
      // environment (thread_processor.rs:4442, 4463). The resume is then NOT
      // repeated without a policy: between the two calls the thread may go
      // idle without subscribers or the runtime may restart, and the repeat
      // would load it unscoped. A loaded thread needs no resume for input:
      // turn/start acts only on a loaded thread and never loads one
      // (turn_processor.rs:373-386, 521-532), so a thread gone by then fails
      // the start with a typed reason and the input stays with its producer.
      config = { ...config, shell_environment_policy:
        scopedShellPolicyFor(options.threadId, options.cwd ?? null) };
      scopedWithoutCarrier = true;
      if (status !== 'notLoaded') {
        let resumedId: string;
        try {
          resumedId = await this.client.resumeThread(
            options.threadId, options.modelProvider, options.model, options.cwd,
            config, options.baseInstructions,
            options.developerInstructions, options.additionalWritableRoots,
            options.coldDispatch,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          const keptLivePolicy = options.coldDispatch
            ? this.client.connectedRuntimeGeneration?.() === options.coldDispatch.generation &&
              error instanceof JSONRPCErrorException && error.code === JSONRPCErrorCode.InvalidRequest &&
              LOADED_POLICY_REFUSALS.includes(message)
            : LOADED_POLICY_REFUSALS.some(refusal => message.includes(refusal));
          if (!keptLivePolicy) throw error;
          console.info('[Unloaded thread carrier]', JSON.stringify({ threadId: options.threadId,
            carrier: 'not_given', check: 'loaded', custodyStatus: status, next: 'live_environment_kept' }));
          this.loadedWithoutResume.add(options.threadId);
          return options.threadId;
        }
        if (resumedId !== options.threadId) throw new Error('Existing thread identity changed');
        this.scopedWithoutCarrier.set(options.threadId, options.cwd ?? null);
        return resumedId;
      }
    }
    const resumedId = await this.client.resumeThread(
      options.threadId, options.modelProvider, options.model, options.cwd,
      config, options.baseInstructions,
      options.developerInstructions, options.additionalWritableRoots, options.coldDispatch,
    );
    if (resumedId !== options.threadId) throw new Error('Existing thread identity changed');
    if (scopedWithoutCarrier) this.scopedWithoutCarrier.set(options.threadId, options.cwd ?? null);
    else if (options.coldShellPolicy || options.unloadedShellPolicy) this.scopedWithoutCarrier.delete(options.threadId);
    return resumedId;
  }

  /** Whether the runtime lists `threadId` as loaded. Bounded; an incomplete
   * or malformed listing throws rather than reporting it absent. */
  private async threadIsListedLoaded(threadId: string, generation?: number): Promise<boolean> {
    let cursor: string | null = null;
    const seen = new Set<string>();
    let count = 0;
    do {
      const page = await nativeCustodyPhase('loaded_list',
        () => this.client.threadLoadedList({ cursor, limit: 100 }, generation),
        NATIVE_CUSTODY_PHASE_DEADLINE_MS);
      if (!Array.isArray(page.data) || page.data.length > 100 ||
          page.data.some(id => typeof id !== 'string' ||
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) ||
          !('nextCursor' in page) ||
          (page.nextCursor !== null && typeof page.nextCursor !== 'string')) {
        throw new Error('Native loaded-thread inspection unavailable');
      }
      count += page.data.length;
      if (count > 500) throw new Error('Native loaded-thread inspection unavailable');
      if (page.data.includes(threadId)) return true;
      cursor = page.nextCursor;
      if (cursor && (seen.has(cursor) || seen.size >= 5)) {
        throw new Error('Native loaded-thread inspection unavailable');
      }
      if (cursor) seen.add(cursor);
    } while (cursor);
    return false;
  }

  /** One observation that the exact thread has no live shell: its status is
   * notLoaded before and after the loaded list, which must not name it. Only
   * the thread's status is read, never its turns: the last turn of a saved
   * thread does not decide whether a shell exists, and a long or interrupted
   * last turn must not keep the thread from its carrier. */
  private async observeUnloadedCustody(threadId: string, generation?: number, cwd?: string):
    Promise<{ check: CarrierCustodyCheck; status: string | null } | null> {
    const classify = (status: v2.ThreadStatus): CarrierCustodyCheck | null =>
      status.type === 'notLoaded' ? null
        : status.type === 'active'
          ? (status.activeFlags.includes('waitingOnApproval') ? 'pending_approval' : 'active_turn')
          : 'loaded';
    const readStatus = async () => {
      const { thread } = await nativeCustodyPhase('thread_read',
        () => this.client.threadRead({ threadId, includeTurns: false }, generation), NATIVE_CUSTODY_PHASE_DEADLINE_MS);
      if (thread.id !== threadId) throw new Error('Native thread identity changed');
      if (cwd !== undefined && thread.cwd !== cwd) throw new Error('Native thread directory changed');
      return thread.status;
    };
    let before: v2.ThreadStatus;
    try { before = await readStatus(); } catch { return { check: 'read_failed', status: null }; }
    const first = classify(before);
    if (first) return { check: first, status: before.type };
    let listed: boolean;
    try { listed = await this.threadIsListedLoaded(threadId, generation); }
    catch { return { check: 'read_failed', status: before.type }; }
    if (listed) return { check: 'status_unstable', status: before.type };
    let after: v2.ThreadStatus;
    try { after = await readStatus(); } catch { return { check: 'read_failed', status: before.type }; }
    if (classify(after)) return { check: 'status_unstable', status: after.type };
    return null;
  }

  /** The typed, bounded check before new shell keys reach a thread. Each
   * refusal is logged with the custody status and the check that failed;
   * transient read failures are retried within this resume, never past it. */
  private async assertUnloadedForShellPolicy(threadId: string, generation?: number, cwd?: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      if (generation !== undefined && this.client.connectedRuntimeGeneration?.() !== generation) {
        throw new CarrierCustodyRejection('read_failed', null);
      }
      const refusal = await this.observeUnloadedCustody(threadId, generation, cwd);
      if (!refusal) return;
      const retry = TRANSIENT_CARRIER_CHECKS.includes(refusal.check) && attempt < CARRIER_CUSTODY_ATTEMPTS;
      console.warn('[Unloaded thread carrier]', JSON.stringify({ threadId, carrier: 'custody_rejected',
        check: refusal.check, custodyStatus: refusal.status, attempt, next: retry ? 'retry' : 'not_resumed' }));
      if (!retry) throw new CarrierCustodyRejection(refusal.check, refusal.status);
      await new Promise(resolve => setTimeout(resolve, CARRIER_CUSTODY_RETRY_MS * attempt));
    }
  }

  /** Resume an existing thread before admitting input to it. A loaded thread
   * keeps its original shell scope. A saved thread that is not loaded has no
   * live shell environment, so it is resumed with a fresh app CLI carrier:
   * the producer's own bound policy, or one from the registered provider.
   * When no carrier can be given for the thread's scope, it resumes with the
   * scoped policy and no app CLI. A refused custody check resumes nothing:
   * the input stays with its producer and is offered again later.
   */
  private async resumeExistingThreadForInput(
    options: ExistingThreadResumeOptions,
    admission: ThreadAdmissionLease,
    generation: number,
    callerBoundShellPolicy = false,
    unloaded?: v2.Thread,
  ): Promise<string> {
    if (this.client.connectedRuntimeGeneration?.() !== generation) {
      throw new CarrierCustodyRejection('read_failed', null);
    }
    const thread = unloaded ?? await this.observeUnloadedThread(options.threadId, generation);
    if (!thread || this.client.connectedRuntimeGeneration?.() !== generation) {
      throw new CarrierCustodyRejection('read_failed', null);
    }
    await checkModelRoute(this.client, options, thread, generation);
    const observed = thread.status.type === 'notLoaded' ? thread : 'loaded';
    const resumeWithoutCarrier = (observedStatus: 'loaded' | 'notLoaded') =>
      admission.protectCallerMutation(async lease => {
        let dispatched = false;
        try {
          const id = await this.resumeExistingInputThread({ ...options, observedStatus,
            coldDispatch: { generation, beforeDispatch: () => {
              lease.requireReconciliation();
              dispatched = true;
            } } });
          lease.settle();
          return id;
        } catch (error) {
          if (dispatched && (this.client.connectedRuntimeGeneration?.() !== generation ||
              !isNativeUnloadedSubagentResumeRefusal(error))) throw new ColdCallerResumeUnconfirmed();
          lease.settle();
          if (this.client.connectedRuntimeGeneration?.() !== generation) {
            throw new CarrierCustodyRejection('read_failed', null);
          }
          throw error;
        }
      });
    if (observed === 'loaded') return resumeWithoutCarrier('loaded');
    // A runtime sub-agent refusal is final; a second resume would be refused
    // again. Each outcome is logged with its cause (never the error text).
    const rejected = (error: unknown): never => {
      if (isSubagentDirectInputRefusal(error) || error instanceof CarrierCustodyRejection) throw error;
      console.warn('[Unloaded thread carrier]', JSON.stringify({ threadId: options.threadId,
        carrier: 'custody_rejected', check: 'resume_rejected', custodyStatus: 'notLoaded', attempt: 1,
        next: 'not_resumed' }));
      throw new CarrierCustodyRejection('resume_rejected', 'notLoaded');
    };
    const boundPolicy = callerBoundShellPolicy && options.config?.shell_environment_policy;
    const provider = unloadedThreadCarrierProvider;
    if (!provider && !boundPolicy) return resumeWithoutCarrier('notLoaded');
    return admission.protectCallerMutation(async lease => {
      let carrier: UnloadedThreadCarrier | undefined;
      let dispatched = false;
      try {
        if (!boundPolicy && provider) {
          try {
            carrier = await provider({ service: this, threadId: options.threadId, cwd: observed.cwd });
          } catch {
            console.warn('[Unloaded thread carrier]', JSON.stringify({ threadId: options.threadId,
              carrier: 'not_given', cause: 'carrier_refused' }));
          }
        }
        const config = carrier ? { ...configForExistingThread(options.config),
          shell_environment_policy: carrier.shellPolicy } : boundPolicy ? options.config : {
          ...configForExistingThread(options.config), shell_environment_policy: scopedShellPolicyFor(options.threadId, observed.cwd),
        };
        const id = await this.resumeExistingInputThread({ ...options, cwd: observed.cwd, config,
          observedStatus: 'notLoaded', unloadedShellPolicy: true, coldDispatch: { generation, beforeDispatch: () => {
            lease.requireReconciliation();
            dispatched = true;
          } } });
        carrier?.commit();
        if (!carrier && !boundPolicy) this.scopedWithoutCarrier.set(options.threadId, observed.cwd);
        lease.settle();
        return id;
      } catch (error) {
        // Only the exact native pre-effect refusal on the original connection
        // can settle a dispatched failure. Wrong IDs and silence cannot.
        if (dispatched && (this.client.connectedRuntimeGeneration?.() !== generation ||
            !isNativeUnloadedSubagentResumeRefusal(error))) throw new ColdCallerResumeUnconfirmed();
        carrier?.rollback();
        lease.settle();
        if (error instanceof ScopedShellPolicyUnavailableError) throw error;
        return rejected(error);
      }
    });
  }

  private async observeUnloadedThread(threadId: string, generation: number): Promise<v2.Thread | null> {
    try {
      const { thread } = await this.client.threadRead({ threadId, includeTurns: false }, generation);
      if (thread.id !== threadId) return null;
      return thread;
    } catch {
      return null;
    }
  }

  /** The runtime's own sub-agent input refusal, with the parent thread when it
   * can be read; every other failure is returned unchanged. The thread is read
   * only after such a refusal, so ordinary input makes no extra request. */
  private async subagentInputRefusal(error: unknown, threadId: string, generation: number | undefined): Promise<unknown> {
    if (error instanceof SubagentDirectInputError || !isSubagentDirectInputRefusal(error)) return error;
    let parentThreadId: string | null = null;
    // The refusal is sufficient on its own. Never reconnect just to enrich it.
    if (generation !== undefined && this.client.connectedRuntimeGeneration?.() === generation) {
      try {
        const thread = await this.readColdCallerThread(threadId, generation);
        if (this.client.connectedRuntimeGeneration?.() === generation &&
            typeof thread.parentThreadId === 'string' && thread.parentThreadId) {
          parentThreadId = thread.parentThreadId;
        }
      } catch { /* The refusal stands without a parent ID. */ }
    }
    return new SubagentDirectInputError(threadId, parentThreadId);
  }

  private assertNoActiveTurn(threadId: string): void {
    if (!this.activeTurns.has(threadId)) {
      return;
    }

    const activeTurnId = this.activeTurns.get(threadId);
    const suffix = activeTurnId
      ? ` Wait for turn ${activeTurnId} to finish before sending another message.`
      : " Wait for the current response to finish before sending another message.";
    throw new Error(`Interpreter is already responding in this thread.${suffix}`);
  }

  private async reconcileTerminalTurn(threadId: string, generation?: number): Promise<void> {
    const activeTurnId = this.activeTurns.get(threadId);
    if (!activeTurnId) return; // A turn still starting cannot be reconciled.
    try {
      const terminal = await nativeTerminalOwnerObserved(threadId, activeTurnId,
        () => this.client.threadRead({ threadId, includeTurns: false }, generation),
        params => this.client.threadTurnsList(params, generation));
      if (terminal && this.activeTurns.get(threadId) === activeTurnId) this.activeTurns.delete(threadId);
    } catch {
      // A failed or ambiguous authoritative read must not clear the guard.
    }
  }

  async loginWithChatGPT() { return this.client.loginWithChatGPT(); }
  async getAccount(refreshToken?: boolean) { return this.client.getAccount(refreshToken); }
  /** The account's current usage allowance from the runtime's backend usage
   * read; it does not run the model. Throws when the runtime cannot read it
   * (for example an API-key account). */
  async readAccountRateLimits(): Promise<v2.GetAccountRateLimitsResponse> {
    if (!this.client.accountRateLimitsRead) throw new Error('Account usage read unavailable');
    return this.client.accountRateLimitsRead({ excludeResetCreditDetails: true });
  }
  async cancelLogin(loginId: string) { await this.client.cancelLogin(loginId); }
  async logout() { await this.client.logout(); }
  async listModels(params?: v2.ModelListParams) {
    await checkModelRoute(this.client, { modelProvider: params?.modelProvider });
    return this.client.modelList(params ?? {});
  }
  // --- thread model settings (see docs/thread-model.md) ---
  /** The thread's stored metadata without any turn history. */
  async readThreadMetadata(threadId: string): Promise<v2.Thread> {
    return (await this.client.threadRead({ threadId, includeTurns: false })).thread;
  }
  async listArchivedThreads(params: v2.ThreadListParams): Promise<v2.ThreadListResponse> {
    return this.client.threadList({ ...params, archived: true });
  }
  /** Changes the model and effort from the thread's next turn. Starts no turn,
   * submits no input and leaves the active turn, queue and Goal untouched. */
  async updateThreadModelSettings(params: { threadId: string; model: string; effort: string }): Promise<void> {
    if (!this.client.threadSettingsUpdate) throw new Error('Thread settings update is unavailable.');
    await this.client.threadSettingsUpdate({ threadId: params.threadId, model: params.model, effort: params.effort });
  }
  async readThreadGoalStatus(threadId: string): Promise<string | null> {
    return (await this.client.threadGoalGet({ threadId })).goal?.status ?? null;
  }
  /** Status and whether the runtime's own queue holds input, without turns. */
  async readThreadQueueState(threadId: string): Promise<{ status: string; queued: number }> {
    const { thread } = await this.client.threadRead({ threadId, includeTurns: false });
    if (thread.id !== threadId) throw new Error('Existing thread identity changed');
    const page = await this.client.threadQueueList({ threadId, limit: 1 });
    return { status: thread.status.type, queued: page.data.length + (page.nextCursor ? 1 : 0) };
  }
  /** Loads an unloaded saved thread with no turn and no input, through the
   * ordinary existing-thread resume: no caller flags, so it always carries the
   * scoped shell policy (resumeExistingInputThread) and is never unscoped. */
  async loadThreadScoped(threadId: string, cwd: string): Promise<void> {
    const resumedId = await this.resumeThread({ threadId, model: null, cwd });
    if (resumedId !== threadId) throw new Error('Existing thread identity changed');
  }
  // --- end thread model settings ---
  async listInterpreterProviders(params?: v2.InterpreterProviderListParams) {
    const response = await this.client.interpreterProviderList(params ?? {});
    return { ...response, data: response.data.filter(provider => !isRetiredProvider(provider.id) && !isRetiredEndpoint(provider.baseUrl)) };
  }
  async setInterpreterProvider(params: v2.InterpreterProviderSetParams) {
    await checkModelRoute(this.client, { modelProvider: params.providerId });
    return this.client.interpreterProviderSet(params);
  }
  async listInterpreterModels(params?: v2.InterpreterModelListParams) {
    await checkModelRoute(this.client, { modelProvider: params?.modelProvider });
    const response = await this.client.interpreterModelList(params ?? {});
    return { ...response, data: response.data.filter(model => !isRetiredModel(model)) };
  }
  async setInterpreterModel(params: v2.InterpreterModelSetParams) {
    await checkModelRoute(this.client, params);
    return this.client.interpreterModelSet(params);
  }
  async listInterpreterHarnesses(params: v2.InterpreterHarnessListParams) {
    await checkModelRoute(this.client, { modelProvider: params.providerId, model: params.model });
    return this.client.interpreterHarnessList(params);
  }
  async setInterpreterHarness(params: v2.InterpreterHarnessSetParams) {
    return this.client.interpreterHarnessSet(params);
  }

  private async listReservedLocalProviderOverridesInUserConfig(): Promise<
    LocalModelProviderRuntime[]
  > {
    const response = await this.client.configRead({ includeLayers: true });
    const userLayer = response.layers?.find((layer) => layer.name.type === "user");
    if (!userLayer || !isRecord(userLayer.config)) {
      return [];
    }

    const modelProviders = userLayer.config.model_providers;
    if (!isRecord(modelProviders)) {
      return [];
    }

    return LOCAL_MODEL_PROVIDER_RUNTIMES.filter((providerId) =>
      Object.prototype.hasOwnProperty.call(modelProviders, providerId),
    );
  }

  private async clearReservedLocalProviderOverrides(): Promise<void> {
    if (this.reservedLocalOverridesCleared) {
      return;
    }

    if (!this.reservedLocalOverrideCleanup) {
      this.reservedLocalOverrideCleanup = (async () => {
        const providerIdsToClear = await this.listReservedLocalProviderOverridesInUserConfig();
        for (const providerId of providerIdsToClear) {
          await this.client.configValueWrite(`model_providers.${providerId}`, null);
        }
        this.reservedLocalOverridesCleared = true;
      })().finally(() => {
        this.reservedLocalOverrideCleanup = null;
      });
    }

    await this.reservedLocalOverrideCleanup;
  }

  async ensureProvider(profile: Profile, force?: boolean): Promise<void> {
    if (isRetiredProvider(profile.modelProvider) || isRetiredEndpoint(profile.providerConfig?.base_url)) {
      throw new Error(RETIRED_MODEL_MESSAGE);
    }
    if (!profile.modelProvider || !profile.providerConfig) {
      return;
    }

    if (profile.modelProvider === 'local' || isReservedLocalProviderId(profile.modelProvider)) {
      throw new Error(
        `Reserved built-in local provider ID "${profile.modelProvider}" must not be provisioned.`,
      );
    }

    if (isLocalProviderId(profile.modelProvider)) {
      await this.clearReservedLocalProviderOverrides();
    }

    if (!force && this.provisionedProviders.has(profile.modelProvider)) {
      return;
    }

    await this.client.configValueWrite(
      `model_providers.${profile.modelProvider}`,
      providerConfigToJsonValue(profile.providerConfig),
    );

    this.provisionedProviders.add(profile.modelProvider);
  }

  /**
   * Materialize an existing thread in the app-server without creating a turn.
   * OIX extensions (including Goal) receive their normal thread/resume lifecycle;
   * callers must not synthesize a user message merely to restore a runtime.
   */
  resumeThread(options: ResumeThreadOptions): Promise<string> {
    const { threadId } = options;
    return options.coldShellPolicy
      ? this.withColdCallerTransition(threadId, resume => resume(options))
      : this.threadAdmissions.admit(threadId, admission => this.resumeAdmittedThread(options, undefined, undefined, admission));
  }

  /** Own the target before the caller reads custody or prepares a replacement.
   * Do not release the fence on a missing or malformed native resume receipt. */
  async withColdCallerTransition<T>(threadId: string, work: (
    resume: (options: Omit<ResumeThreadOptions, 'threadId' | 'coldShellPolicy'>,
      assertInputIdle?: () => void) => Promise<string>,
    generation: number | undefined,
  ) => Promise<T>): Promise<T> {
    return this.threadAdmissions.transition(threadId, async lease => {
      const generation = this.client.connectedRuntimeGeneration?.();
      let attempted = false;
      let dispatchPossible = false;
      let confirmed = false;
      let open = true;
      try {
        const result = await work(async (options, assertInputIdle) => {
          if (!open || attempted) throw new Error('Cold caller resume already requested');
          attempted = true;
          try {
            if (generation === undefined || options.requireUnloadedShellPolicy || !options.config?.shell_environment_policy) {
              throw new Error('Cold caller custody requires the original native connection and cold policy');
            }
            await this.unloadForColdCaller(threadId, generation, () => {
              if (!open) throw new Error('Cold caller transition ended before unsubscribe');
              assertInputIdle?.();
              lease.requireReconciliation();
            }, lease.settle);
            const id = await this.resumeAdmittedThread({ ...options, threadId, coldShellPolicy: true }, () => {
              if (!open) throw new Error('Cold caller transition ended before dispatch');
              assertInputIdle?.();
              lease.requireReconciliation();
              dispatchPossible = true;
            }, generation);
            confirmed = true;
            return id;
          } catch (error) {
            if (dispatchPossible) throw new ColdCallerResumeUnconfirmed();
            throw error;
          }
        }, generation);
        if (confirmed) lease.settle();
        return result;
      } finally {
        open = false;
      }
    });
  }

  private async unloadForColdCaller(threadId: string, generation: number,
    beforeDispatch: () => void, confirmUnload: () => void): Promise<void> {
    await this.reconcileTerminalTurn(threadId, generation);
    this.assertNoActiveTurn(threadId);
    const listedBefore = await this.threadIsListedLoaded(threadId, generation);
    if (!listedBefore) return; // The dependent resume still checks exact unloaded custody.
    const custody = await this.readNativeCustody(threadId, undefined, undefined, generation, true);
    if (custody.status !== 'idle' || custody.queuedSubmissionCount !== 0 ||
        !await this.threadIsListedLoaded(threadId, generation) || !this.client.threadUnsubscribe) {
      throw new Error('Cold caller unsubscribe requires an idle loaded thread with no pending work');
    }
    let dispatched = false;
    try {
      const result = await this.client.threadUnsubscribe({ threadId }, generation, () => {
        beforeDispatch();
        dispatched = true;
      });
      if (result?.status !== 'unsubscribed') throw new Error('Native unsubscribe was not confirmed');
      const deadline = performance.now() + 75_000;
      for (;;) {
        if (this.client.connectedRuntimeGeneration?.() !== generation || performance.now() >= deadline) {
          throw new Error('Native unload was not confirmed on the original connection');
        }
        const refusal = await this.observeUnloadedCustody(threadId, generation);
        if (!refusal && performance.now() < deadline &&
            this.client.connectedRuntimeGeneration?.() === generation) {
          confirmUnload();
          return;
        }
        if (refusal?.check !== 'loaded' && refusal?.check !== 'status_unstable') {
          throw new Error('Native unload custody changed');
        }
        await new Promise(resolve => setTimeout(resolve, CARRIER_CUSTODY_RETRY_MS));
      }
    } catch (error) {
      // No blind repeat, restoration or resume on a lost unsubscribe receipt.
      // A replacement connection cannot settle the retained admission fence.
      if (dispatched) throw new ColdCallerUnloadUnconfirmed();
      throw error;
    }
  }

  private async resumeAdmittedThread(options: ResumeThreadOptions, beforeColdResume?: () => void,
    generation?: number, admission?: ThreadAdmissionLease): Promise<string> {
    if (options.coldShellPolicy && (generation === undefined || !beforeColdResume ||
        this.client.connectedRuntimeGeneration?.() !== generation || options.requireUnloadedShellPolicy)) {
      throw new Error('Cold caller resume requires the original native connection and cold policy');
    }
    const usesCarrierCustody = options.callerBoundShellPolicy && !options.coldShellPolicy &&
      isJsonObject(options.config?.shell_environment_policy);
    const carrierGeneration = usesCarrierCustody ? this.client.connectedRuntimeGeneration?.() : undefined;
    if (usesCarrierCustody && carrierGeneration === undefined) {
      throw new CarrierCustodyRejection('read_failed', null);
    }
    await this.reconcileTerminalTurn(options.threadId, generation ?? carrierGeneration);
    this.assertNoActiveTurn(options.threadId);

    const runConfig: Record<string, JsonValue> = {
      ...(options.config ?? {}),
    };
    if (options.modelProvider && options.providerConfig) {
      const existingProviders = isRecord(runConfig.model_providers)
        ? runConfig.model_providers as Record<string, JsonValue>
        : {};
      runConfig.model_providers = {
        ...existingProviders,
        [options.modelProvider]: providerConfigToJsonValue(options.providerConfig),
      };
    }

    const existing = {
      threadId: options.threadId,
      modelProvider: options.modelProvider,
      model: options.model,
      cwd: options.cwd,
      config: runConfig,
    };
    // Loading a saved thread fixes its shell environment for every later turn,
    // including the runtime's own Goal continuations. Give it the existing
    // caller's policy when it is not loaded; never mint a carrier here.
    if (options.requireUnloadedShellPolicy && isJsonObject(runConfig.shell_environment_policy)) {
      return this.resumeExistingInputThread({ ...existing, unloadedShellPolicy: true });
    }
    if (options.callerBoundShellPolicy && !options.coldShellPolicy &&
        isJsonObject(runConfig.shell_environment_policy)) {
      if (!admission) throw new Error('Caller policy requires admission custody');
      if (carrierGeneration === undefined) throw new CarrierCustodyRejection('read_failed', null);
      return this.resumeExistingThreadForInput(existing, admission, carrierGeneration, true);
    }
    return this.resumeExistingInputThread({
      ...existing,
      coldShellPolicy: options.coldShellPolicy,
      coldDispatch: generation !== undefined && beforeColdResume ? { generation, beforeDispatch: beforeColdResume } : undefined,
    });
  }

  /**
   * Preserve a conversation while continuing from one completed turn. The
   * fork carries the source's native OIX state without mutating its history.
   */
  async forkThread(options: ForkThreadOptions): Promise<string> {
    this.assertNoActiveTurn(options.threadId);

    const runConfig: Record<string, JsonValue> = {
      ...(options.config ?? {}),
    };
    if (options.modelProvider && options.providerConfig) {
      const existingProviders = isRecord(runConfig.model_providers)
        ? runConfig.model_providers as Record<string, JsonValue>
        : {};
      runConfig.model_providers = {
        ...existingProviders,
        [options.modelProvider]: providerConfigToJsonValue(options.providerConfig),
      };
    }

    // The fork is a newly loaded thread: without a caller policy it is given
    // the scoped one, never the inherited service environment.
    if (!isJsonObject(runConfig.shell_environment_policy)) {
      runConfig.shell_environment_policy = scopedShellPolicyFor(options.threadId, options.cwd ?? null);
    }
    await this.checkThreadRoute(options.threadId, { ...options, config: runConfig });
    return this.client.forkThread(
      options.threadId,
      options.lastTurnId,
      options.modelProvider,
      options.model,
      options.cwd,
      withElectronRunAsNodeConfig(runConfig),
    );
  }

  async runTurn(options: RunTurnOptions) {
    const runConfig: Record<string, JsonValue> = {
      ...(options.config ?? {}),
    };
    if (options.modelProvider === 'local') {
      if (options.providerConfig || (isRecord(runConfig.model_providers) && 'local' in runConfig.model_providers)) {
        throw new Error('Built-in Local cannot use a configured gateway.');
      }
      runConfig.model_provider = 'local';
    }
    if (options.modelProvider && options.providerConfig) {
      const existingProviders = isRecord(runConfig.model_providers)
        ? runConfig.model_providers as Record<string, JsonValue>
        : {};
      runConfig.model_providers = {
        ...existingProviders,
        [options.modelProvider]: providerConfigToJsonValue(options.providerConfig),
      };
    }

    const threadId = options.threadId ?? await this.resolveThread(
      options.model,
      options.modelProvider,
      options.cwd,
      options.baseInstructions,
      options.developerInstructions,
      runConfig,
      options.dynamicTools,
      options.additionalWritableRoots,
      options.simpleLocalBaseInstructions,
    );
    await this.threadAdmissions.admit(threadId, async () => {
      await this.reconcileTerminalTurn(threadId);
      this.assertNoActiveTurn(threadId);
      this.activeTurns.set(threadId, null);
    });
    // A disconnected progress observer must not prevent native admission or
    // leave the exact thread permanently marked active before turn/start.
    // The durable submission receipt remains the authority after lost output.
    let observerAvailable = true;
    const emitEvent = (event: StreamEvent) => {
      if (!observerAvailable) return;
      try {
        options.onEvent(event);
      } catch {
        observerAvailable = false;
      }
    };
    emitEvent({ kind: "thread", threadId });
    const idleTimeoutMs = normalizeRunTurnIdleTimeoutMs(options.idleTimeoutMs);
    let awaitingLocalOutput = options.modelProvider === "local" && options.idleTimeoutMs == null;

    let turnId = "";
    let turnStarted = false;
    let sandboxNoticeAllowed = false;
    let disconnected = false;
    let turnSettled = false;
    const liveTurnBlockingItems = new Set<string>();
    let pendingTurnCompletion: { turnId: string; status: v2.TurnStatus } | null = null;
    let unsubscribe = () => {};
    let unsubscribeDisconnect = () => {};
    let removeAbortListener = () => {};
    let rejectCompletion: ((reason?: unknown) => void) | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let completionQueued = false;
    let lastTurnActivity = "turn started";
    let preAckNotifications: AppServerNotification[] = [];
    let preAckBytes = 0;
    let preAckOverflow = false;
    let drainPreAckNotifications = () => {};
    let schedulePendingTurnCompletion = () => {};

    const clearIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const cleanup = () => {
      clearIdleTimer();
      removeAbortListener();
      unsubscribe();
      unsubscribeDisconnect();
      if (this.activeTurns.get(threadId) === (turnId || null)) {
        this.activeTurns.delete(threadId);
      }
    };

    const settleTurn = (
      settle: (value: {
        threadId: string;
        turnId: string;
        status: v2.TurnStatus;
      }) => void,
      value: {
        threadId: string;
        turnId: string;
        status: v2.TurnStatus;
      },
    ) => {
      if (turnSettled) {
        return;
      }
      turnSettled = true;
      cleanup();
      settle(value);
    };

    const rejectTurn = (reject: (reason?: unknown) => void, reason: unknown) => {
      if (turnSettled) {
        return;
      }
      turnSettled = true;
      cleanup();
      reject(reason);
    };

    const scheduleIdleTimeout = (activity: string) => {
      if (!turnStarted || !idleTimeoutMs || turnSettled || !rejectCompletion) {
        return;
      }
      if (liveTurnBlockingItems.size > 0) {
        clearIdleTimer();
        return;
      }
      if (awaitingLocalOutput && idleTimer) return;
      lastTurnActivity = activity;
      const delay = awaitingLocalOutput ? LOCAL_FIRST_OUTPUT_DEADLINE_MS : idleTimeoutMs;
      const idleReject = rejectCompletion;
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        if (turnSettled || !turnStarted) {
          return;
        }
        void this.interrupt(threadId, turnId).catch(() => {});
        rejectTurn(
          idleReject,
          new Error(
            `Codex turn ${turnId} went idle for ${delay}ms after ${lastTurnActivity} without reaching turn/completed.`,
          ),
        );
      }, delay);
      (idleTimer as { unref?: () => void }).unref?.();
    };

    const completion = new Promise<{
      threadId: string;
      turnId: string;
      status: v2.TurnStatus;
    }>((resolve, reject) => {
      schedulePendingTurnCompletion = () => {
        if (turnSettled || !pendingTurnCompletion || completionQueued) {
          return;
        }
        completionQueued = true;
        queueMicrotask(() => {
          completionQueued = false;
          if (turnSettled || !pendingTurnCompletion) {
            return;
          }

          // Delay settlement of the terminal native receipt or notification
          // only through the current task so any already-buffered trailing
          // `item/completed` notifications can still be observed.
          const completionEvent = pendingTurnCompletion;
          pendingTurnCompletion = null;
          settleTurn(resolve, {
            threadId,
            turnId: completionEvent.turnId,
            status: completionEvent.status,
          });
        });
      };

      rejectCompletion = reject;
      const observeNotification = (notification: AppServerNotification) => {
        const advisory = notification.method === SERVER_METHOD.windowsSandboxBackendInactive;
        if (advisory) {
          const route = notification.params;
          if (!isWindowsSandboxRoute(route) || route.threadId !== threadId || disconnected) return;
          // Before acknowledgement use the existing ordered buffer. Never count
          // an advisory as progress, extend an idle deadline or settle the turn.
          if (turnStarted) {
            if (sandboxNoticeAllowed && !turnSettled && !pendingTurnCompletion &&
                !options.signal?.aborted && route.turnId === turnId) {
              sandboxNoticeAllowed = false;
              emitEvent({ kind: "notification", notification });
            }
            return;
          }
        }
        if (!turnStarted) {
          const eventThreadId = advisory ? threadId : extractNotificationThreadId(notification);
          if (eventThreadId && eventThreadId !== threadId) return;
          if (!eventThreadId && !extractNotificationTurnId(notification)) return;
          // A native completion may precede its turn/start RPC response. Do not
          // attach any pre-ack event to an unknown turn, especially an old one.
          if (preAckOverflow) return;
          try {
            const bytes = Buffer.byteLength(JSON.stringify(notification));
            if (preAckNotifications.length < 256 && bytes <= 8_388_608 - preAckBytes) {
              preAckBytes += bytes;
              preAckNotifications.push(notification);
            } else preAckOverflow = true;
          } catch {
            preAckOverflow = true;
          }
          return;
        }
        if (!this.belongsToTurn(notification, threadId, turnId)) {
          return;
        }

        if (awaitingLocalOutput && (
          notification.method === SERVER_METHOD.agentMessageDelta
          || notification.method === SERVER_METHOD.reasoningTextDelta
          || notification.method === SERVER_METHOD.reasoningSummaryTextDelta
          || notification.method === SERVER_METHOD.planDelta
          || ((notification.method === SERVER_METHOD.itemStarted || notification.method === SERVER_METHOD.itemCompleted)
            && (notification.params.item.type === "agentMessage"
              || notification.params.item.type === "reasoning"
              || notification.params.item.type === "plan"
              || isTurnBlockingItem(notification.params.item)))
        )) {
          awaitingLocalOutput = false;
        }

        if (
          notification.method === SERVER_METHOD.itemStarted
          && isTurnBlockingItem(notification.params.item)
        ) {
          liveTurnBlockingItems.add(notification.params.item.id);
        }

        if (
          notification.method === SERVER_METHOD.itemCompleted
          && isTurnBlockingItem(notification.params.item)
        ) {
          liveTurnBlockingItems.delete(notification.params.item.id);
        }

        if (notification.method === SERVER_METHOD.turnCompleted) {
          const status = turnEndedOutcome(notification.params.turn.status);
          if (!status || notification.params.turn.id !== turnId) return;
          pendingTurnCompletion = {
            turnId,
            status,
          };
        }

        emitEvent({ kind: "notification", notification });
        scheduleIdleTimeout(describeTurnActivity(notification));

        if (notification.method === SERVER_METHOD.turnCompleted) {
          schedulePendingTurnCompletion();
          return;
        }
      };
      unsubscribe = this.client.subscribe(observeNotification);
      drainPreAckNotifications = () => {
        const buffered = preAckNotifications;
        preAckNotifications = [];
        for (const notification of buffered) observeNotification(notification);
      };

      unsubscribeDisconnect = this.client.onDisconnect((reason) => {
        disconnected = true;
        // NOTE(victor): Upstream app-server is supposed to finish a failed turn
        // by emitting `error` and then `turn/completed`; see
        // codex/codex-rs/app-server/src/bespoke_event_handling.rs. If the
        // transport dies after `turn/start` succeeds but before
        // `turn/completed`, we have lost the entire session and waiting here
        // forever would be incorrect.
        if (!turnStarted) {
          // NOTE(victor): Ignore pre-turn disconnects here. Before
          // `startTurn()` resolves, the failure belongs to thread resolution or
          // turn creation itself, and that promise already rejects the caller.
          // Rejecting in both places would create a double-failure race.
          return;
        }
        // Once app-server has emitted `turn/completed`, the turn outcome is
        // terminal for callers. A later transport teardown must not reclassify
        // that same turn into a second error just because trailing blocking
        // item lifecycle events never arrived.
        if (pendingTurnCompletion) {
          const completionEvent = pendingTurnCompletion;
          pendingTurnCompletion = null;
          settleTurn(resolve, {
            threadId,
            turnId: completionEvent.turnId,
            status: completionEvent.status,
          });
          return;
        }
        rejectTurn(reject, new Error(reason));
      });
    });

    try {
      const turn = await this.submitNativeInput({ kind: 'start', beforeFreshDispatch: options.beforeFreshDispatch, params: {
        threadId,
        message: options.message,
        clientUserMessageId: options.clientUserMessageId,
        attachments: options.attachments,
        skills: options.skills,
        sandboxPolicy: options.sandboxPolicy,
        cwd: options.cwd,
        model: options.model,
        effort: options.effort,
        summary: options.summary,
        additionalWritableRoots: options.additionalWritableRoots,
      }, ...(options.threadId ? { existingThread: {
        preReserved: true, config: runConfig,
        boundedStart: /^[A-Za-z0-9_-]{1,160}$/.test(options.clientUserMessageId ?? ''),
        model: options.model, modelProvider: options.modelProvider,
        baseInstructions: options.baseInstructions,
        developerInstructions: options.developerInstructions,
        additionalWritableRoots: options.additionalWritableRoots,
        callerBoundShellPolicy: Boolean(runConfig.shell_environment_policy),
      } } : {}) });

      turnId = turn.turnId;
      turnStarted = true;
      sandboxNoticeAllowed = turn.status === "inProgress";
      emitEvent({ kind: "turn", threadId, turnId, status: turn.status! });
      if (preAckOverflow) {
        rejectTurn(rejectCompletion!, new Error('Native turn progress exceeded the pre-ack bound; reconcile the exact submission before retrying.'));
        return completion;
      }
      drainPreAckNotifications();
      // A start receipt can already carry an exact terminal outcome. Do not
      // wait for another notification (or request an interrupt) in that case.
      // First drain buffered output and prefer an exact completion event if one
      // arrived before the RPC acknowledgement.
      const receiptOutcome = turnEndedOutcome(turn.status);
      if (receiptOutcome) {
        pendingTurnCompletion ??= { turnId, status: receiptOutcome };
        schedulePendingTurnCompletion();
        return completion;
      }
      scheduleIdleTimeout("turn started");

      if (options.signal) {
        const interruptOnAbort = () => {
          if (turnSettled || pendingTurnCompletion || turn.status !== "inProgress") return;
          void this.interrupt(threadId, turnId).catch(() => {});
        };

        if (options.signal.aborted) {
          interruptOnAbort();
        } else {
          options.signal.addEventListener("abort", interruptOnAbort, { once: true });
          removeAbortListener = () => {
            options.signal?.removeEventListener("abort", interruptOnAbort);
          };
        }
      }

      return completion;
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  async listThreads(
    params?: NativeThreadListParams,
    deadlineMs = THREAD_LIST_OPERATOR_DEADLINE_MS,
  ): Promise<v2.ThreadListResponse> {
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > THREAD_LIST_OPERATOR_DEADLINE_MS) {
      throw new NativeCustodyPhaseError('thread_list', 'native_unavailable');
    }
    // The native RPC can finish after the HTTP request expires. Its late result
    // must never be substituted with a successful empty list.
    return nativeCustodyPhase('thread_list', () => this.client.threadList(params ?? {}), deadlineMs);
  }

  /** Read-only, bounded inventory from the existing app-server client. No thread resumes. */
  async readGlobalNativeCustody(
    deadlineMs = NATIVE_CUSTODY_GLOBAL_MAX_DEADLINE_MS,
    onPhase?: (phase: NativeCustodyPhase, status: 'started' | 'completed' | 'late_completed' | 'late_failed') => void,
  ) {
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > NATIVE_CUSTODY_GLOBAL_MAX_DEADLINE_MS) {
      throw new Error('Invalid global native custody deadline');
    }
    // One monotonic budget covers the whole inventory, including pagination and
    // the verification pass. A timed-out native RPC is not cancelled or treated
    // as an empty queue; its late result is a separate diagnostic event.
    const deadlineAt = performance.now() + deadlineMs;
    const read = async <T>(phase: NativeCustodyPhase, operation: () => Promise<T>): Promise<T> => {
      onPhase?.(phase, 'started');
      const remaining = Math.floor(deadlineAt - performance.now());
      if (remaining < 1) throw new NativeCustodyPhaseError(phase, 'deadline');
      const result = await nativeCustodyPhase(phase, operation, remaining,
        (latePhase, status) => onPhase?.(latePhase, status === 'completed' ? 'late_completed' : 'late_failed'));
      onPhase?.(phase, 'completed');
      return result;
    };
    const sourceKinds: v2.ThreadSourceKind[] = [
      'cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview',
      'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown',
    ];
    const collect = async (loaded: boolean, verify = false): Promise<string[]> => {
      const ids: string[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | null = null;
      do {
        const page: { data: Array<string | v2.Thread>; nextCursor: string | null;
          completeStateDbList?: boolean | null } = loaded
          ? await read(verify ? 'verify_loaded_list' : 'loaded_list',
            () => this.client.threadLoadedList({ cursor, limit: 100 }))
          : await read(verify ? 'verify_thread_list' : 'thread_list',
            // Custody must enumerate the durable state DB, including threads
            // whose rollout is absent or not yet indexed. The ordinary list
            // can scan/repair rollouts and omit DB rows; it is not a complete
            // inventory for a guarded host transition.
            () => this.client.threadList({ sourceKinds, modelProviders: [], archived: false,
              useStateDbOnly: true, includeAttachedThreads: true, includeEmptyPreview: true,
              cursor, limit: 100 } as v2.ThreadListParams));
        // Older native runtimes silently ignore unknown list options. Require
        // the explicit native acknowledgement on EVERY page, including the
        // verification pass; an empty preview is otherwise excluded by SQL.
        if (!loaded && page.completeStateDbList !== true)
          throw new NativeGlobalInventoryError('incomplete_list', 'Complete native inventory unavailable');
        if (!Array.isArray(page.data) || page.data.length > 100)
          throw new NativeGlobalInventoryError('invalid_page', 'Invalid native inventory page');
        ids.push(...page.data.map((item) => loaded ? item as string : (item as v2.Thread).id));
        if (ids.length > 500 || new Set(ids).size !== ids.length ||
            ids.some((id) => !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))) {
          throw new NativeGlobalInventoryError('invalid_identifiers', 'Native inventory bound or identifiers invalid');
        }
        cursor = page.nextCursor;
        if (cursor !== null && (typeof cursor !== 'string' || seenCursors.has(cursor))) {
          throw new NativeGlobalInventoryError('invalid_cursor', 'Invalid native inventory cursor');
        }
        if (cursor) seenCursors.add(cursor);
      } while (cursor);
      return ids.sort();
    };
    const loadedBefore = await collect(true);
    const threadIds = await collect(false);
    const missingLoadedIds = loadedBefore.filter((id) => !threadIds.includes(id));
    if (missingLoadedIds.length)
      throw new NativeGlobalInventoryError('loaded_missing', 'Loaded native thread missing from inventory',
        missingLoadedIds.map((id) => createHash('sha256').update(id).digest('hex')));
    // A host can hold hundreds of saved threads. Reading their queues one at
    // a time cannot finish inside the single inspection budget, so each pass
    // runs a bounded number of reads at once. Results keep inventory order,
    // and the first failed read still fails the whole inspection.
    const inBatches = async <T, R>(items: readonly T[], operation: (item: T) => Promise<R>): Promise<R[]> => {
      const results: R[] = [];
      for (let index = 0; index < items.length; index += NATIVE_CUSTODY_GLOBAL_QUEUE_CONCURRENCY) {
        results.push(...await Promise.all(
          items.slice(index, index + NATIVE_CUSTODY_GLOBAL_QUEUE_CONCURRENCY).map(operation)));
      }
      return results;
    };
    const rows = await inBatches(threadIds, async (threadId) => {
      const queuedSubmissions = await read('global_queue_read', () => this.readNativeQueuedSubmissions(threadId));
      return { threadId, queuedSubmissionCount: queuedSubmissions.length, queuedSubmissions };
    });
    const [loadedAfter, threadIdsAfter] = await Promise.all([collect(true, true), collect(false, true)]);
    if (JSON.stringify(loadedBefore) !== JSON.stringify(loadedAfter) ||
        JSON.stringify(threadIds) !== JSON.stringify(threadIdsAfter)) {
      throw new NativeGlobalInventoryError('inventory_changed', 'Native inventory changed during inspection');
    }
    const verified = await inBatches(rows, (row) =>
      read('verify_queue_read', () => this.readNativeQueuedSubmissions(row.threadId)));
    if (rows.some((row, index) =>
      JSON.stringify(row.queuedSubmissions) !== JSON.stringify(verified[index]))) {
      throw new NativeGlobalInventoryError('queue_changed', 'Native queue changed during inspection');
    }
    // This is an enumerated snapshot, not an atomic freeze: the operator must
    // repeat it at a quiescent boundary immediately before the service stop.
    // A session Arc can outlive the native loaded-thread map after removal or
    // timed-out shutdown. Neither this state-DB/loaded union nor the app-server
    // running-turn watch proves that such a detached session has no volatile
    // queued input or command; it must not be used alone as restart clearance.
    return { scope: 'all-enumerated-unarchived-native-threads', atomic: false,
      threadCount: rows.length, loadedThreadIds: loadedAfter,
      queuedSubmissionCount: rows.reduce((sum, row) => sum + row.queuedSubmissionCount, 0), threads: rows };
  }

  async readThread(threadId: string): Promise<v2.Thread> {
    const result = await this.client.threadRead({ threadId, includeTurns: true });
    return result.thread;
  }

  /** Advisory stream preflight. Never reconnect, hydrate history, or allow a
   * silent latest-turn reply to block the admission path. */
  async readLatestTurnForAdmission(threadId: string,
    deadlineMs = NATIVE_CUSTODY_OPERATOR_PHASE_DEADLINE_MS): Promise<v2.Turn | null> {
    const generation = this.client.connectedRuntimeGeneration?.();
    if (generation === undefined || !Number.isSafeInteger(deadlineMs) ||
        deadlineMs < 1 || deadlineMs > NATIVE_CUSTODY_OPERATOR_PHASE_DEADLINE_MS) {
      throw new NativeCustodyPhaseError('thread_read', 'native_unavailable');
    }
    return nativeCustodyPhase('thread_read', async () => {
      const page = await this.client.threadTurnsList({
        threadId, limit: 1, sortDirection: 'desc', itemsView: 'full',
      }, generation);
      if (this.client.connectedRuntimeGeneration?.() !== generation ||
          !page || !Array.isArray(page.data) || page.data.length > 1 ||
          page.data.some(turn => !turn || turn.itemsView !== 'full') ||
          (page.nextCursor !== null && (!page.data.length || !isThreadHistoryCursor(page.nextCursor)))) {
        throw new NativeCustodyPhaseError('thread_read', 'native_unavailable');
      }
      return page.data[0] ?? null;
    }, deadlineMs);
  }

  async readColdCallerThread(threadId: string, generation: number | undefined): Promise<v2.Thread> {
    if (generation === undefined) throw new Error('Cold caller custody requires the original native connection');
    const { thread } = await nativeCustodyPhase('thread_read',
      () => this.client.threadRead({ threadId, includeTurns: false }, generation), NATIVE_CUSTODY_PHASE_DEADLINE_MS);
    if (thread.id !== threadId || thread.turns.length !== 0) throw new Error('Invalid native thread metadata');
    return thread;
  }

  /** The thread's identity, workspace and status without any turn history.
   * Rejects with ThreadNotFoundError only when the runtime answers that it has
   * no such thread; a timeout or transport failure rejects with another error. */
  async readThreadShell(threadId: string, deadlineMs = THREAD_SHELL_DEADLINE_MS,
    observe?: (step: 'shell-timeout' | 'shell-late-ok' | 'shell-late-error') => void): Promise<ThreadShell> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let thread: v2.Thread;
    try {
      const read = this.client.threadRead({ threadId, includeTurns: false });
      ({ thread } = await Promise.race([
        read,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('Native thread read timed out'));
            // The shell deadline only ends the wait, not the client read.
            if (observe) {
              void read.then(() => observe('shell-late-ok'), () => observe('shell-late-error')).catch(() => undefined);
              try { observe('shell-timeout'); } catch { /* Observation only. */ }
            }
          }, deadlineMs);
        }),
      ]));
    } catch (error) {
      throw isThreadNotFoundError(error) ? new ThreadNotFoundError(threadId) : error;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!thread || thread.id !== threadId) throw new Error('Native thread identity mismatch');
    const archived = (thread as v2.Thread & { archived?: unknown }).archived;
    return {
      id: thread.id,
      cwd: thread.cwd,
      status: thread.status?.type,
      parentThreadId: typeof thread.parentThreadId === 'string' && thread.parentThreadId ? thread.parentThreadId : null,
      ephemeral: thread.ephemeral === true,
      ...(typeof archived === 'boolean' ? { archived } : {}),
    };
  }

  /** Visit a thread's turns newest first, one page at a time, with their full
   * items. `visit` returns true to stop; no further page is read after that.
   * Never reads the whole history in one request. */
  async scanTurnsNewestFirst(threadId: string, visit: (turn: v2.Turn) => boolean,
    pageSize = TURN_SCAN_PAGE_SIZE, beforePage?: () => void, generation?: number): Promise<void> {
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (let page = 0; page < TURN_SCAN_MAX_PAGES; page++) {
      beforePage?.();
      const result: v2.ThreadTurnsListResponse = await this.client.threadTurnsList({ threadId, limit: pageSize,
        sortDirection: 'desc', itemsView: 'full', ...(cursor ? { cursor } : {}) }, generation);
      if (!result || !Array.isArray(result.data) || result.data.length > pageSize ||
          result.data.some(turn => turn.itemsView !== 'full') ||
          (result.nextCursor !== null && !isThreadHistoryCursor(result.nextCursor))) {
        throw new Error('Invalid native turn page');
      }
      const next = result.nextCursor;
      if (next !== null && (seen.has(next) || !result.data.length)) {
        throw new Error('Native turn pagination did not advance');
      }
      for (const turn of result.data) if (visit(turn)) return;
      if (next === null) return;
      seen.add(next);
      cursor = next;
    }
    throw new Error('Native turn history exceeds the scan bound');
  }

  // Reading a transcript is always allowed. Reusing it requires a positive
  // classification in the original workspace, including provider aliases.
  async historyRoute(thread: v2.Thread): Promise<'eligible' | 'retired' | 'unknown'> {
    const provider = thread.modelProvider;
    if (isRetiredModel({ provider, model: thread.model ?? undefined })) return 'retired';
    if (!provider?.trim() || !thread.cwd?.trim()) return 'unknown';
    try {
      const { config } = await this.client.configRead({ cwd: thread.cwd });
      const route = historyProviderRoute(provider, config.model_providers);
      return route === 'eligible' && !thread.model?.trim() ? 'unknown' : route;
    } catch {
      return 'unknown';
    }
  }

  /** One page of a thread's newest turns before `cursor`, oldest first, with
   * the thread's metadata and current status. Reads the metadata without
   * turns plus a single bounded turn page; never the whole history.
   * `nextCursor` is the runtime's opaque cursor for the next older page. */
  async readThreadPage(threadId: string, options: { limit: number; cursor?: string }):
    Promise<{ thread: v2.Thread; nextCursor: string | null }> {
    const [{ thread }, page] = await Promise.all([
      this.client.threadRead({ threadId, includeTurns: false }),
      this.client.threadTurnsList({ threadId, limit: options.limit, sortDirection: 'desc', itemsView: 'full',
        ...(options.cursor ? { cursor: options.cursor } : {}) }),
    ]);
    if (!thread || thread.id !== threadId) throw new Error('Native thread identity mismatch');
    // Only an explicit null cursor means the oldest page; an omitted cursor is
    // not evidence that older history is complete. Any other cursor must pass
    // the same check as the `before` input, so every emitted cursor can be
    // sent back.
    if (!page || !Array.isArray(page.data) || page.data.length > options.limit ||
        page.data.some(turn => turn.itemsView !== 'full') ||
        (page.nextCursor !== null && !isThreadHistoryCursor(page.nextCursor))) {
      throw new Error('Invalid native turn page');
    }
    return { thread: { ...thread, turns: [...page.data].reverse() }, nextCursor: page.nextCursor };
  }

  /** Exact durable saved-thread binding for a caller that already has access
   * to the ordinary local agent HTTP surface. Never hydrate turn history or
   * use the observed active/idle status to decide whether input is admissible. */
  async readSavedThreadIdentity(threadId: string): Promise<{
    threadId: string; cwd: string; path: string; archived: false;
  }> {
    const { thread } = await this.client.threadRead({ threadId, includeTurns: false });
    const sessionPath = thread.path;
    const cwd = thread.cwd;
    const archived = (thread as v2.Thread & { archived?: unknown }).archived;
    if (thread.id !== threadId || !Array.isArray(thread.turns) || thread.turns.length !== 0 ||
        (archived !== undefined && archived !== false) ||
        !['notLoaded', 'idle', 'active', 'systemError'].includes(thread.status?.type) ||
        thread.ephemeral === true || typeof sessionPath !== 'string' ||
        !/^\/workspace\/home\/(?:sessions|\.codex\/sessions)\/.+\.jsonl$/.test(sessionPath) ||
        !savedRolloutNameMatches(sessionPath, threadId) || sessionPath.split('/').includes('..') ||
        typeof cwd !== 'string' || !cwd.startsWith('/workspace/') || cwd.split('/').includes('..')) {
      throw new SavedThreadIdentityError();
    }
    // A native thread archived out of the active session tree cannot satisfy
    // the exact durable active-session path predicate above.
    return { threadId, cwd, path: sessionPath, archived: false };
  }

  /** A bounded saved-turn shell for supervisor observation. Never hydrate the
   * full rollout or infer command/process liveness from an unloaded item view. */
  async readSupervisorThreadSnapshot(threadId: string): Promise<v2.Thread> {
    return this.client.threadSupervisorSnapshot(threadId);
  }

  async readNativeCustody(
    threadId: string,
    deadlineMs = NATIVE_CUSTODY_PHASE_DEADLINE_MS,
    onPhase?: (phase: NativeCustodyPhase, status: 'started' | 'completed' | 'late_completed' | 'late_failed') => void,
    generation?: number,
    requireQuiescent = false,
    projection?: 'command-sessions',
  ) {
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > NATIVE_CUSTODY_PHASE_DEADLINE_MS) {
      throw new Error('Invalid native custody deadline.');
    }
    onPhase?.('thread_read', 'started');
    // A saved thread may contain hundreds of megabytes of prior turns. Read
    // only its status and the latest full turn; never hydrate its history just
    // to inspect a current command. A missing/mismatched page is unknown, not
    // evidence that the thread has no active work.
    const readLatest = async (beforeNextRequest: () => void, includeSessions = false) => {
      const { thread } = await this.client.threadRead({ threadId, includeTurns: false }, generation);
      if (thread.id !== threadId || thread.turns.length !== 0) throw new Error('Invalid native thread metadata');
      beforeNextRequest();
      const page = await this.client.threadTurnsList({ threadId, limit: 1,
        sortDirection: 'desc', itemsView: 'full' }, generation);
      if (!Array.isArray(page.data) || page.data.length > 1 ||
          (page.data.length === 1 && page.data[0]?.itemsView !== 'full')) {
        throw new Error('Invalid latest native turn page');
      }
      if (page.data.length === 0 && page.nextCursor !== null) throw new Error('Incomplete native turn page');
      if (page.data.length === 0 && thread.status.type === 'active') {
        throw new Error('Active native thread without a saved turn');
      }
      const commandSessionSnapshot = inspectNativeCustodyTurn(page.data[0], thread.status.type === 'active', includeSessions);
      if (requireQuiescent && page.data.some(turn =>
        !['completed', 'failed', 'interrupted'].includes(turn.status) || turn.items.some(item =>
          (item.type === 'commandExecution' || item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') &&
          item.status === 'inProgress'))) {
        throw new Error('Native thread has unfinished work');
      }
      return { thread, lastTurn: page.data[0], commandSessionSnapshot };
    };
    const initial = await nativeCustodyPhase('thread_read', readLatest, deadlineMs,
      (phase, status) => onPhase?.(phase, status === 'completed' ? 'late_completed' : 'late_failed'));
    onPhase?.('thread_read', 'completed');
    onPhase?.('queue_read', 'started');
    const submissions = await nativeCustodyPhase('queue_read',
      beforePage => this.readNativeQueuedSubmissions(threadId, generation, beforePage), deadlineMs,
      (phase, status) => onPhase?.(phase, status === 'completed' ? 'late_completed' : 'late_failed'));
    onPhase?.('queue_read', 'completed');
    // A turn or queue may advance during observation. Do not turn a stale
    // idle/empty snapshot into an affirmative installation fence.
    const checked = await nativeCustodyPhase('thread_read',
      beforePage => readLatest(beforePage, projection === 'command-sessions'), deadlineMs,
      (phase, status) => onPhase?.(phase, status === 'completed' ? 'late_completed' : 'late_failed'));
    if (JSON.stringify(initial.thread.status) !== JSON.stringify(checked.thread.status) ||
        initial.lastTurn?.id !== checked.lastTurn?.id ||
        initial.lastTurn?.status !== checked.lastTurn?.status ||
        JSON.stringify(initial.lastTurn?.items) !== JSON.stringify(checked.lastTurn?.items)) {
      throw new NativeCustodyPhaseError('thread_read', 'native_unavailable');
    }
    const verifiedQueue = await nativeCustodyPhase('queue_read',
      beforePage => this.readNativeQueuedSubmissions(threadId, generation, beforePage), deadlineMs,
      (phase, status) => onPhase?.(phase, status === 'completed' ? 'late_completed' : 'late_failed'));
    if (JSON.stringify(submissions) !== JSON.stringify(verifiedQueue)) {
      throw new NativeCustodyPhaseError('queue_read', 'native_unavailable');
    }
    const lastTurn = checked.lastTurn;
    const status = checked.thread.status;
    return {
      threadId,
      status: status.type,
      activeFlags: status.type === 'active' ? status.activeFlags : [],
      lastTurnId: lastTurn?.id ?? null,
      lastTurnStatus: lastTurn?.status ?? null,
      // A missing projection is never an observation of zero sessions.
      ...(checked.commandSessionSnapshot ? { commandSessionSnapshot: checked.commandSessionSnapshot } : {}),
      queuedSubmissionCount: submissions.length,
      queuedSubmissions: submissions,
    };
  }

  /** Exact forward submission custody. A journaled RPC acknowledgement is not
   * substituted for an OIX user item; only an exact native client ID links it.
   * Command records describe saved turn state, not live OS process custody. */
  async readNativeSubmissionCustody(threadId: string, clientUserMessageId: string,
    deadlineMs = NATIVE_CUSTODY_PHASE_DEADLINE_MS,
    onPhase?: (phase: NativeCustodyPhase, status: 'started' | 'completed' | 'late_completed' | 'late_failed') => void,
    options?: { connectedOnly: true; journalTurnId?: string }) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadId) ||
        !/^[A-Za-z0-9_-]{1,160}$/.test(clientUserMessageId) ||
        !Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > NATIVE_CUSTODY_PHASE_DEADLINE_MS) {
      throw new Error('Invalid exact submission inspection');
    }
    const observeSavedAdmission = this.threadAdmissions.observeSavedAdmission(threadId, clientUserMessageId);
    const connectedOnly = options?.connectedOnly || !!observeSavedAdmission;
    const journalTurnId = options?.journalTurnId;
    const observationGeneration = connectedOnly ? this.client.connectedRuntimeGeneration?.() : undefined;
    // A settling read may inspect saved evidence after a reconnect, but must
    // not launch a runtime or stitch its proof across two connections.
    if (connectedOnly && observationGeneration === undefined) {
      throw new NativeCustodyPhaseError('thread_read', 'native_unavailable');
    }
    onPhase?.('thread_read', 'started');
    const matches: Array<{ turnId: string; userItemId: string; status: string;
      commandSessions: ReturnType<typeof nativeTurnReceipt>['commandSessions'] }> = [];
    const scan = async (beforePage: () => void) => {
      // A full thread/read can hydrate hundreds of megabytes. An incomplete
      // paginated scan is unknown, never a negative or unique admission proof.
      const { thread } = await this.client.threadRead({ threadId, includeTurns: false }, observationGeneration);
      if (thread.id !== threadId || !Array.isArray(thread.turns) || thread.turns.length !== 0) {
        throw new Error('Invalid native thread shell');
      }
      const seenTurns = new Set<string>();
      await this.scanTurnsNewestFirst(threadId, turn => {
        if (seenTurns.size >= 2000) throw new Error('Native submission scan bound exceeded');
        const receipt = nativeTurnReceipt(turn);
        // A moving or malformed paginated snapshot can repeat a turn even
        // when the cursor advances. It cannot establish unique admission.
        if (seenTurns.has(receipt.turnId)) throw new Error('Repeated native turn identity');
        seenTurns.add(receipt.turnId);
        for (const user of receipt.userItems) {
          if (user.clientUserMessageId === clientUserMessageId && matches.length < 2) matches.push({
            turnId: receipt.turnId, userItemId: user.itemId, status: receipt.status,
            commandSessions: receipt.commandSessions,
          });
        }
        return false;
      }, TURN_SCAN_PAGE_SIZE, beforePage, observationGeneration);
    };
    await nativeCustodyPhase('thread_read', scan, deadlineMs,
      (phase, status) => onPhase?.(phase, status === 'completed' ? 'late_completed' : 'late_failed'));
    onPhase?.('thread_read', 'completed');
    onPhase?.('queue_read', 'started');
    const queue = await nativeCustodyPhase('queue_read',
      beforePage => this.readNativeQueuedSubmissions(threadId, observationGeneration, beforePage), deadlineMs,
      (phase, status) => onPhase?.(phase, status === 'completed' ? 'late_completed' : 'late_failed'));
    onPhase?.('queue_read', 'completed');
    const evidence = { threadId, clientUserMessageId,
      linkage: matches.length === 1 ? 'native_user_item' : matches.length ? 'ambiguous' : 'not_observed',
      nativeMatch: matches.length === 1 ? matches[0] : null,
      queuedSubmissionIds: queue.filter(item => item.clientUserMessageId === clientUserMessageId).map(item => item.id),
      custodyVerified: matches.length <= 1,
      commandSessionScope: 'saved-native-turn-only-not-live-process-custody' as const };
    if (observationGeneration !== undefined) {
      if (this.client.connectedRuntimeGeneration?.() !== observationGeneration) {
        throw new NativeCustodyPhaseError('queue_read', 'native_unavailable');
      }
      // A connected native receipt is not sufficient to release admission if
      // the caller's durable submission journal binds this input to another turn.
      if (journalTurnId !== undefined && evidence.nativeMatch &&
          evidence.nativeMatch.turnId !== journalTurnId) {
        throw new NativeCustodyPhaseError('thread_read', 'native_unavailable');
      }
      observeSavedAdmission?.(evidence);
    }
    return evidence;
  }

  /** Reconcile a durable start offer even after the process-local fence is gone.
   * No reconnect, message-text match, mutation, or negative admission inference. */
  async readBoundedStartReceipt(threadId: string, clientUserMessageId: string): Promise<string | null> {
    const receipt = await this.readNativeSubmissionCustody(threadId, clientUserMessageId,
      NATIVE_CUSTODY_OPERATOR_PHASE_DEADLINE_MS, undefined, { connectedOnly: true });
    const match = receipt.nativeMatch;
    return receipt.custodyVerified && receipt.linkage === 'native_user_item' &&
      receipt.queuedSubmissionIds.length === 0 && match &&
      (match.status === 'completed' || match.status === 'failed' || match.status === 'interrupted')
      ? match.turnId : null;
  }

  /** Read one saved native turn without exposing its message, command or error text. */
  async readNativeTurnReceipt(threadId: string, turnId: string,
    deadlineMs = NATIVE_CUSTODY_OPERATOR_PHASE_DEADLINE_MS,
    onPhase?: (phase: NativeCustodyPhase, status: 'started' | 'completed' | 'late_completed' | 'late_failed') => void) {
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > NATIVE_CUSTODY_PHASE_DEADLINE_MS) {
      throw new Error('Invalid native turn receipt deadline');
    }
    onPhase?.('thread_read', 'started');
    const thread = await nativeCustodyPhase('thread_read', () => this.readThread(threadId), deadlineMs,
      (phase, status) => onPhase?.(phase, status === 'completed' ? 'late_completed' : 'late_failed'));
    onPhase?.('thread_read', 'completed');
    if (thread.id !== threadId) throw new Error('Native thread ID mismatch');
    const turn = thread.turns.find((item) => item.id === turnId);
    if (!turn) return null;
    return nativeTurnReceipt(turn);
  }

  async readNativeTerminalStatus(request: NativeTerminalStatusRequest,
    deadlineMs = NATIVE_CUSTODY_OPERATOR_PHASE_DEADLINE_MS,
    onPhase?: (phase: NativeCustodyPhase, status: 'started' | 'completed' | 'late_completed' | 'late_failed') => void) {
    validateNativeTerminalRequest(request);
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > NATIVE_CUSTODY_OPERATOR_PHASE_DEADLINE_MS ||
        !this.client.threadBackgroundTerminalsStatus) {
      throw new NativeCustodyPhaseError('terminal_status', 'native_unavailable');
    }
    const { terminalGeneration, ...params } = request;
    onPhase?.('terminal_status', 'started');
    const observation = await nativeCustodyPhase('terminal_status',
      () => this.client.threadBackgroundTerminalsStatus!(params), deadlineMs,
      (phase, status) => onPhase?.(phase, status === 'completed' ? 'late_completed' : 'late_failed'));
    onPhase?.('terminal_status', 'completed');
    return boundNativeTerminalStatus(observation, terminalGeneration);
  }

  async listNativeTerminalOwners(threadId: string, cursor?: string | null) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadId) ||
        cursor !== undefined && cursor !== null && !/^[A-Za-z0-9_-]{1,160}$/.test(cursor) ||
        !this.client.threadBackgroundTerminalsList) {
      throw new NativeCustodyPhaseError('terminal_status', 'native_unavailable');
    }
    const result = await nativeCustodyPhase('terminal_status',
      () => this.client.threadBackgroundTerminalsList!({ threadId, cursor, limit: 100 }),
      NATIVE_CUSTODY_OPERATOR_PHASE_DEADLINE_MS);
    if (!result || !Array.isArray(result.data) || result.data.length > 100 ||
        result.nextCursor !== null && (typeof result.nextCursor !== 'string' ||
        !/^[A-Za-z0-9_-]{1,160}$/.test(result.nextCursor)) ||
        result.nextCursor !== null && result.nextCursor === cursor) {
      throw new NativeCustodyPhaseError('terminal_status', 'native_unavailable');
    }
    const seenOwners = new Set<string>();
    const data = result.data.map((item) => {
      const owner = { threadId, turnId: item.turnId, itemId: item.itemId,
        nativeProcessId: item.nativeProcessId, terminalGeneration: item.terminalGeneration };
      validateNativeTerminalRequest(owner as NativeTerminalStatusRequest);
      const key = `${owner.turnId}:${owner.itemId}:${owner.nativeProcessId}:${owner.terminalGeneration}`;
      if (seenOwners.has(key)) throw new NativeCustodyPhaseError('terminal_status', 'native_unavailable');
      seenOwners.add(key);
      return owner;
    });
    return { data, nextCursor: result.nextCursor };
  }

  private async readNativeQueuedSubmissions(threadId: string, generation?: number, beforePage?: () => void) {
    const submissions: Array<{ id: string; clientUserMessageId: string }> = [];
    let cursor: string | null = null;
    const seen = new Set<string>();
    const seenItems = new Set<string>();
    do {
      beforePage?.();
      const page = await this.client.threadQueueList({ threadId, cursor, limit: 100 }, generation);
      if (!Array.isArray(page.data) || page.data.length > 100) throw new Error('Invalid native queue page');
      for (const item of page.data) {
        if (typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(item.id) ||
          typeof item.clientUserMessageId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(item.clientUserMessageId)) {
          throw new Error('Invalid native queue identifier');
        }
        if (seenItems.has(item.id)) throw new Error('Duplicate native queue identifier');
        seenItems.add(item.id);
        submissions.push({ id: item.id, clientUserMessageId: item.clientUserMessageId });
      }
      if (page.nextCursor !== null && typeof page.nextCursor !== 'string') {
        throw new Error('Invalid native queue cursor');
      }
      cursor = page.nextCursor;
      // A nonterminal page must prove progress. Skipping an empty page could
      // incorrectly turn an incomplete queue read into proof of no pending input.
      if (cursor !== null && (!page.data.length || !/^[0-9]{1,12}$/.test(cursor) || seen.has(cursor))) {
        throw new Error('Invalid native queue cursor');
      }
      if (cursor) seen.add(cursor);
      if (submissions.length > 2000) throw new Error('Native queue exceeds inspection bound');
    } while (cursor);
    return submissions;
  }

  /** Admit an input only to an existing idle thread, retaining its native model/config. */
  async startExistingThreadTurn(
    threadId: string,
    message: string,
    cwd?: string,
    config?: Record<string, JsonValue>,
    clientUserMessageId?: string,
    onAdmissionPhase?: (phase: 'resume' | 'start') => void,
    options?: NativeInputOptions,
    checkOffer?: () => void,
  ): Promise<string> {
    const turn = await this.submitNativeInput({ kind: 'start', checkOffer, params: {
      threadId, message, cwd, clientUserMessageId, ...options,
    }, existingThread: { config, onPhase: onAdmissionPhase } });
    return turn.turnId;
  }

  /** A start for an exact-ID producer that durably owns an unresolved offer.
   * Preflight and dispatch stay on one initialized connection. The producer
   * must reconcile any possible send with readBoundedStartReceipt, not replay. */
  async startBoundedExistingThreadTurn(
    threadId: string,
    message: string,
    config: Record<string, JsonValue>,
    clientUserMessageId: string,
    onAdmissionPhase: (phase: 'resume' | 'start') => void,
    options?: NativeInputOptions,
  ): Promise<string> {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadId) ||
        !/^[A-Za-z0-9_-]{1,160}$/.test(clientUserMessageId)) {
      throw new Error('Invalid exact start intent');
    }
    const observedGeneration = this.client.connectedRuntimeGeneration?.();
    const thread = await this.readColdCallerThread(threadId, observedGeneration);
    const turn = await this.submitNativeInput({ kind: 'start', params: {
      ...options, threadId, message, cwd: thread.cwd, clientUserMessageId,
    }, existingThread: { config, boundedStart: true, observedGeneration, onPhase: onAdmissionPhase } });
    return turn.turnId;
  }

  async setThreadName(threadId: string, name: string): Promise<void> {
    await this.client.threadSetName({ threadId, name });
  }

  async getThreadGoal(threadId: string): Promise<v2.ThreadGoal | null> {
    const result = await this.client.threadGoalGet({ threadId });
    return result.goal;
  }

  /** Whether this runtime loaded the thread with the scoped policy and no
   * caller, so its environment is an allowlist that may gain carrier keys. */
  isLoadedScopedWithoutCarrier(threadId: string): boolean {
    return this.scopedWithoutCarrier.has(threadId);
  }

  /** The thread's caller was installed in place; it is no longer callerless. */
  markCallerInstalled(threadId: string): void {
    this.scopedWithoutCarrier.delete(threadId);
  }

  /** Presence-only owner read. A timeout never proves that the native request
   * stopped or that a later repair may reuse its generation. */
  async readThreadCallerPolicy(threadId: string, maxWaitMs = 3_000): Promise<CallerPolicyReadResponse> {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadId) ||
        !Number.isSafeInteger(maxWaitMs) || maxWaitMs < 1 || maxWaitMs > 3_000 ||
        !this.client.agentCallerPolicyRead) {
      throw new Error('Native caller policy unavailable.');
    }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.client.agentCallerPolicyRead({ threadId }),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('Native caller policy unavailable.')), maxWaitMs);
        }),
      ]);
      return this.projectCallerPolicyResponse(result, threadId);
    } catch {
      throw new Error('Native caller policy unavailable.');
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  /** Only a trusted server owner may supply these server-issued carrier values.
   * A transport deadline does not cancel the native CAS: the result remains
   * uncertain and must be reconciled by a fresh read, never blindly replayed. */
  async repairThreadCallerPolicy(threadId: string, expectedPolicyGeneration: string,
    values: CallerPolicyRepairValues, maxWaitMs = 3_000): Promise<CallerPolicyReadResponse & { repaired: boolean }> {
    const allowed = ['interpreterCliPath', 'interpreterCliServerConnection',
      'interpreterCallerToken', 'path'];
    const keys = Object.keys(values);
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadId) ||
        !/^sha256:[0-9a-f]{64}$/.test(expectedPolicyGeneration) ||
        !Number.isSafeInteger(maxWaitMs) || maxWaitMs < 1 || maxWaitMs > 3_000 ||
        keys.length === 0 || keys.some(key => !allowed.includes(key) ||
          typeof values[key as keyof CallerPolicyRepairValues] !== 'string' ||
          !values[key as keyof CallerPolicyRepairValues]?.trim()) ||
        !this.client.agentCallerPolicyRepair) {
      throw new Error('Native caller policy repair unavailable.');
    }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.client.agentCallerPolicyRepair({ threadId, expectedPolicyGeneration,
          expectedOwnerIdentity: threadId, values }),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('Native caller policy repair uncertain.')), maxWaitMs);
        }),
      ]);
      const projected = this.projectCallerPolicyResponse(result, threadId);
      if (typeof result.repaired !== 'boolean' || result.repaired !== (projected.availability === 'available') ||
          (result.repaired && keys.some(key =>
            !projected.keyPresence?.[key as keyof NonNullable<CallerPolicyReadResponse['keyPresence']>]))) {
        throw new Error('Native caller policy repair unavailable.');
      }
      return { ...projected, repaired: result.repaired };
    } catch {
      throw new Error('Native caller policy repair uncertain or unavailable.');
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  private projectCallerPolicyResponse(result: CallerPolicyReadResponse,
    threadId: string): CallerPolicyReadResponse {
      const keys = result.keyPresence;
      if (result.contractVersion !== 1 || result.threadId !== threadId) {
        throw new Error('Native caller policy unavailable.');
      }
      if (result.availability === 'unavailable' || result.availability === 'notfound') {
        if (keys !== null || result.policyGeneration !== null || result.ownerIdentity !== null ||
            !['caller_not_owner', 'thread_not_loaded', 'thread_active',
              'pending_incompatible_work', 'stale_generation', 'runtime_unsupported',
              'state_unavailable'].includes(result.unavailableReason ?? '')) {
          throw new Error('Native caller policy unavailable.');
        }
        return { contractVersion: 1, threadId, availability: result.availability,
          keyPresence: null, policyGeneration: null, ownerIdentity: null,
          unavailableReason: result.unavailableReason };
      }
      if (result.availability !== 'available' || result.ownerIdentity !== threadId ||
          !/^sha256:[0-9a-f]{64}$/.test(result.policyGeneration ?? '') ||
          !keys || Object.keys(keys).length !== 4 ||
          ['interpreterCliPath', 'interpreterCliServerConnection',
            'interpreterCallerToken', 'path'].some((key) =>
            typeof keys[key as keyof typeof keys] !== 'boolean') ||
          result.unavailableReason !== null) {
        throw new Error('Native caller policy unavailable.');
      }
      // Project only the versioned contract. Native extra fields, including
      // accidental private diagnostics, never reach a normal caller.
      return { contractVersion: 1, threadId, availability: 'available',
        keyPresence: { interpreterCliPath: keys.interpreterCliPath,
          interpreterCliServerConnection: keys.interpreterCliServerConnection,
          interpreterCallerToken: keys.interpreterCallerToken, path: keys.path },
        policyGeneration: result.policyGeneration, ownerIdentity: threadId,
        unavailableReason: null };
  }

  captureSupervisorObservation() {
    return this.client.captureSupervisorObservation?.() ?? (() => false);
  }

  /** Read exact native CAS identity; an old runtime or contradictory receipt is unavailable. */
  async getThreadGoalWithRevision(threadId: string, maxWaitMs = 3_000, parentDeadlineAt = Infinity,
    report?: ReportGoalRead): Promise<{
    goal: v2.ThreadGoal | null;
    revision: ThreadGoalRevision | null;
  }> {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let failure: GoalReadStage | undefined;
    try {
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadId) ||
          !Number.isSafeInteger(maxWaitMs) || maxWaitMs < 1 || maxWaitMs > 3_000) {
        throw new GoalRevisionUnavailableError();
      }
      if (!this.client.threadGoalRevisionGet) throw new GoalRevisionUnavailableError();
      const expiresAt = Math.min(performance.now() + maxWaitMs, parentDeadlineAt);
      const waitMs = Math.ceil(expiresAt - performance.now());
      if (!(waitMs > 0)) throw new GoalRevisionDeferredError();
      failure = 'revision_rpc';
      const result = await Promise.race([
        this.client.threadGoalRevisionGet({ threadId }, expiresAt),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => {
            failure = 'revision_deadline';
            reject(new GoalRevisionUnavailableError());
          }, waitMs);
        }),
      ]);
      // A reply can win the promise race after the cutoff but before the timer runs.
      if (performance.now() >= expiresAt) {
        failure = 'revision_deadline';
        throw new GoalRevisionUnavailableError();
      }
      failure = report && omittedGoalRevision(result, threadId) ? 'revision_missing' : 'revision_invalid';
      const revision = verifyThreadGoalRevision(result.goal, (result as { revision?: unknown }).revision,
        threadId);
      return { goal: result.goal, revision };
    } catch (error) {
      if (error instanceof GoalRevisionDeferredError) throw error;
      if (failure) report?.(failure);
      throw new GoalRevisionUnavailableError();
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  /** The native runtime, not a preceding GET, atomically enforces this expected state. */
  async setThreadGoalWithRevision(
    threadId: string,
    expected: ThreadGoalRevision,
    change: { objective?: string; status?: v2.ThreadGoalStatus; tokenBudget?: number | null },
    maxWaitMs = 3_000,
  ): Promise<{ goal: v2.ThreadGoal; revision: ThreadGoalRevision }> {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadId) ||
        !this.client.threadGoalRevisionSet || !change ||
        !Number.isSafeInteger(maxWaitMs) || maxWaitMs < 1 || maxWaitMs > 3_000 ||
        !Object.entries(change).some(([key, value]) =>
          ['objective', 'status', 'tokenBudget'].includes(key) && value !== undefined) ||
        Object.keys(change).some(key => !['objective', 'status', 'tokenBudget'].includes(key)) ||
        (change.objective !== undefined && (typeof change.objective !== 'string' || !change.objective.trim())) ||
        (change.status !== undefined && !['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'].includes(change.status)) ||
        (change.tokenBudget !== undefined && change.tokenBudget !== null &&
          (!Number.isSafeInteger(change.tokenBudget) || change.tokenBudget <= 0))) {
      throw new GoalRevisionUnavailableError();
    }
    const params = { threadId, ...change, ...goalCasExpectedParams(expected) };
    // A rejected/unknown native mutation is never reissued here. No read-then-write fallback.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.client.threadGoalRevisionSet(params as v2.ThreadGoalSetParams),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new GoalMutationUnconfirmedError('deadline')), maxWaitMs);
        }),
      ]);
      const revision = verifyThreadGoalRevision(result.goal,
        (result as { revision?: unknown }).revision, threadId);
      if (!revision || revision.goalId !== expected.goalId ||
          revision.lifecycleRevision !== expected.lifecycleRevision + 1 ||
          revision.missionRevision !== expected.missionRevision +
            (change.objective === undefined ? 0 : 1) ||
          change.status !== undefined && result.goal.status !== change.status ||
          change.objective !== undefined && result.goal.objective !== change.objective ||
          change.tokenBudget !== undefined && result.goal.tokenBudget !== change.tokenBudget) {
        throw new GoalRevisionUnavailableError();
      }
      return { goal: result.goal, revision };
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === -32009) {
        throw new GoalRevisionConflictError();
      }
      // Keep why the outcome is unknown. Only the numeric code is recorded;
      // the runtime's message text never leaves this process.
      const unconfirmed = error instanceof GoalMutationUnconfirmedError ? error :
        error instanceof GoalRevisionUnavailableError ? new GoalMutationUnconfirmedError('unverified_result') :
        new GoalMutationUnconfirmedError('native_error',
          error && typeof error === 'object' && 'code' in error && Number.isSafeInteger(error.code)
            ? error.code as number : undefined);
      console.info('[Goal revision set]', JSON.stringify({ threadId, outcome: 'unconfirmed',
        cause: unconfirmed.cause, nativeCode: unconfirmed.nativeCode ?? null }));
      throw unconfirmed;
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  /** Resume a stopped Goal with native CAS, then make sure the runtime can
   * continue it. A CAS conflict or unknown outcome throws before any thread is
   * touched. After a confirmed CAS the Goal is active whatever happens next;
   * `continuation` only reports whether a live thread now owns it. */
  async resumeThreadGoalWithRevision(threadId: string, expected: ThreadGoalRevision): Promise<{
    goal: v2.ThreadGoal; revision: ThreadGoalRevision; continuation: GoalContinuation;
  }> {
    const result = await this.setThreadGoalWithRevision(threadId, expected, { status: 'active' });
    return { ...result, continuation: await this.ensureGoalContinuation(threadId) };
  }

  /** The runtime continues an active Goal only in a loaded thread: a Goal
   * status change on a thread that is not loaded is stored and nothing runs
   * it. Loading the thread lets the runtime start the continuation turn when
   * the thread is idle. A loaded thread is never resumed again, so this never
   * adds a second turn beside one already running. */
  async ensureGoalContinuation(threadId: string): Promise<GoalContinuation> {
    try {
      return await this.threadAdmissions.admit(threadId, admission => this.ensureAdmittedGoalContinuation(threadId, admission));
    } catch (error) {
      if (!(error instanceof ThreadAdmissionConflict)) throw error;
      // The Goal CAS is already committed. Do not claim work started, throw
      // away its revision, or perform a second mutation to start continuation.
      console.warn('[Goal continuation]', JSON.stringify({ threadId, continuation: 'not_started',
        cause: 'caller_transition_in_progress', nativeCode: null }));
      return 'not_started';
    }
  }

  private async ensureAdmittedGoalContinuation(threadId: string, admission: ThreadAdmissionLease): Promise<GoalContinuation> {
    const notStarted = (cause: string, nativeCode: number | null = null) => {
      console.warn('[Goal continuation]', JSON.stringify({ threadId, continuation: 'not_started',
        cause, nativeCode }));
      return 'not_started' as const;
    };
    let thread: v2.Thread;
    const generation = this.client.connectedRuntimeGeneration?.();
    if (generation === undefined) return notStarted('thread_read_unavailable');
    try {
      ({ thread } = await this.client.threadRead({ threadId, includeTurns: false }, generation));
    } catch {
      return notStarted('thread_read_unavailable');
    }
    if (this.client.connectedRuntimeGeneration?.() !== generation) return notStarted('thread_read_unavailable');
    if (thread.id !== threadId) return notStarted('thread_identity_mismatch');
    if (thread.status.type === 'active') return 'already_running';
    // A thread whose last turn failed (for example on a usage limit) reports
    // systemError but is still loaded and idle: the runtime starts the
    // continuation of the now active Goal itself, so it must not be resumed.
    if (thread.status.type === 'idle' || thread.status.type === 'systemError') return 'already_loaded';
    if (thread.status.type !== 'notLoaded') return notStarted('thread_unavailable');
    try {
      // The same resume ordinary input to a saved, unloaded thread uses.
      await this.resumeExistingThreadForInput({ threadId, cwd: thread.cwd,
        config: { mcp_servers: {} } }, admission, generation, false, thread);
    } catch (error) {
      if (error instanceof CarrierCustodyRejection) return notStarted(`carrier_custody_${error.check}`);
      if (error instanceof ColdCallerResumeUnconfirmed) return notStarted('carrier_resume_unconfirmed');
      if (error instanceof ScopedShellPolicyUnavailableError) return notStarted('scoped_policy_unavailable');
      return notStarted('thread_resume_failed',
        error && typeof error === 'object' && 'code' in error && Number.isSafeInteger(error.code)
          ? error.code as number : null);
    }
    console.info('[Goal continuation]', JSON.stringify({ threadId, continuation: 'loaded' }));
    return 'loaded';
  }

  /** Full mission bytes remain in OIX's owned state directory, not an app file. */
  async getThreadGoalDocument(threadId: string, report?: ReportGoalRead): Promise<ThreadGoalDocumentGetResponse> {
    verifyGoalDocument(threadId, null, null);
    if (!this.client.threadGoalDocumentGet) throw new ManagedGoalDocumentError('read_unavailable');
    let failure: GoalReadStage = 'document_rpc';
    try {
      const result = await this.client.threadGoalDocumentGet({ threadId });
      failure = 'document_invalid';
      verifyGoalDocument(threadId, result.document, result.content);
      // A Goal that has never had a managed mission has no document; the
      // runtime reports that as a Goal with a null document. Only a document
      // without a Goal, or a Goal owned by another thread, is invalid.
      if (result.goal !== null && result.goal?.threadId !== threadId ||
          (result.goal === null && result.document !== null)) {
        throw new Error('Invalid managed Goal document owner.');
      }
      return result;
    } catch {
      report?.(failure);
      throw new ManagedGoalDocumentError('read_unavailable');
    }
  }

  /** One exact predecessor and stable creation ID, atomically enforced by OIX.
   * Never fall back to document/set when this experimental method is absent. */
  async createThreadGoalDocument(
    input: ThreadGoalDocumentCreateParams,
    maxWaitMs = 3_000,
  ): Promise<ThreadGoalDocumentCreateResponse> {
    validateGoalDocumentInput(input);
    if (!this.client.threadGoalDocumentCreate || !Number.isSafeInteger(maxWaitMs) ||
        maxWaitMs < 1 || maxWaitMs > 3_000) {
      throw new ManagedGoalDocumentError('create_unavailable');
    }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.client.threadGoalDocumentCreate(input),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new ManagedGoalDocumentError('update_unconfirmed')),
            maxWaitMs);
        }),
      ]);
      return result;
    } catch (error) {
      // This fixed native error code is the only authoritative CAS conflict.
      // All transport/timeout failures remain unknown, never replay permission.
      if (error && typeof error === 'object' && 'code' in error && error.code === -32009) {
        throw new ManagedGoalDocumentError('stale_predecessor');
      }
      if (error && typeof error === 'object' && 'code' in error && error.code === -32601) {
        throw new ManagedGoalDocumentError('create_unavailable');
      }
      throw new ManagedGoalDocumentError('update_unconfirmed');
    } finally { if (deadline) clearTimeout(deadline); }
  }

  async setThreadGoalDocument(input: ThreadGoalDocumentSetParams): Promise<ThreadGoalDocumentSetResponse> {
    validateGoalDocumentInput(input);
    if (!this.client.threadGoalDocumentSet) throw new ManagedGoalDocumentError('update_unconfirmed');
    try {
      const result = await this.client.threadGoalDocumentSet(input);
      verifyGoalDocument(input.threadId, result.document, input.document);
      if (result.goal?.threadId !== input.threadId ||
          input.expectedMissionRevision != null &&
          result.document.missionRevision !== input.expectedMissionRevision + 1 ||
          input.status != null && result.goal.status !== input.status) {
        throw new Error('Invalid managed Goal document update receipt.');
      }
      return result;
    } catch {
      throw new ManagedGoalDocumentError('update_unconfirmed');
    }
  }

  /** One native transaction updates the file pointer and Goal only if all expected state matches. */
  async setThreadGoalDocumentWithRevision(
    input: Omit<ThreadGoalDocumentSetParams, 'expectedMissionRevision' | 'expectedGoalId' |
      'expectedStatus' | 'expectedLifecycleRevision'>,
    expected: ThreadGoalRevision,
    maxWaitMs = 3_000,
  ): Promise<{ goal: v2.ThreadGoal; document: ThreadGoalDocumentSetResponse['document'];
    revision: ThreadGoalRevision }> {
    validateGoalDocumentInput(input);
    if (!this.client.threadGoalDocumentRevisionSet || !Number.isSafeInteger(maxWaitMs) ||
        maxWaitMs < 1 || maxWaitMs > 3_000) {
      throw new ManagedGoalDocumentError('update_unconfirmed');
    }
    // Native can activate a paused Goal when status is omitted. Preserve the
    // last-read status unless this write explicitly requests a transition.
    const status = input.status ?? expected.status;
    const params = { ...input, status, ...goalCasExpectedParams(expected) };
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.client.threadGoalDocumentRevisionSet(params),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new ManagedGoalDocumentError('update_unconfirmed')),
            maxWaitMs);
        }),
      ]);
      verifyGoalDocument(input.threadId, result.document, input.document);
      const revision = verifyThreadGoalRevision(result.goal, result.revision, input.threadId);
      if (!revision || revision.goalId !== expected.goalId ||
          revision.missionRevision !== expected.missionRevision + 1 ||
          revision.lifecycleRevision !== expected.lifecycleRevision + 1 ||
          result.document.missionRevision !== revision.missionRevision ||
          result.goal.status !== status) {
        throw new ManagedGoalDocumentError('update_unconfirmed');
      }
      return { goal: result.goal, document: result.document, revision };
    } catch (error) {
      // Only native's fixed conflict code proves this CAS was rejected. A
      // transport loss can mean the write committed; reconcile, never replay.
      if (error && typeof error === 'object' && 'code' in error && error.code === -32009) {
        throw new ManagedGoalDocumentError('stale_revision');
      }
      throw new ManagedGoalDocumentError('update_unconfirmed');
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  async setThreadGoal(
    threadId: string,
    update: Omit<v2.ThreadGoalSetParams, 'threadId'>,
  ): Promise<v2.ThreadGoal> {
    const result = await this.client.threadGoalSet({ threadId, ...update });
    return result.goal;
  }

  async archiveThread(threadId: string): Promise<void> {
    await this.client.threadArchive({ threadId });
  }

  async unarchiveThread(threadId: string): Promise<void> {
    await this.client.threadUnarchive({ threadId });
  }

  async listSkills(params?: v2.SkillsListParams): Promise<v2.SkillsListResponse> {
    await this.client.ensureConnected();
    return this.client.skillsList(params ?? {});
  }

  async writeSkillConfig(
    params: v2.SkillsConfigWriteParams,
  ): Promise<v2.SkillsConfigWriteResponse> {
    await this.client.ensureConnected();
    return this.client.skillsConfigWrite(params);
  }

  async listPlugins(params?: v2.PluginListParams): Promise<v2.PluginListResponse> {
    await this.client.ensureConnected();
    if (!this.client.pluginList) {
      throw new Error('plugin/list is not supported by the active app-server transport.');
    }
    return this.client.pluginList(params ?? {});
  }

  async listInstalledPlugins(params?: v2.PluginInstalledParams): Promise<v2.PluginInstalledResponse> {
    await this.client.ensureConnected();
    if (!this.client.pluginInstalled) {
      throw new Error('plugin/installed is not supported by the active app-server transport.');
    }
    return this.client.pluginInstalled(params ?? {});
  }

  async readPlugin(params: v2.PluginReadParams): Promise<v2.PluginReadResponse> {
    await this.client.ensureConnected();
    if (!this.client.pluginRead) {
      throw new Error('plugin/read is not supported by the active app-server transport.');
    }
    return this.client.pluginRead(params);
  }

  async installPlugin(params: v2.PluginInstallParams): Promise<v2.PluginInstallResponse> {
    await this.client.ensureConnected();
    if (!this.client.pluginInstall) {
      throw new Error('plugin/install is not supported by the active app-server transport.');
    }
    return this.client.pluginInstall(params);
  }

  async uninstallPlugin(params: v2.PluginUninstallParams): Promise<v2.PluginUninstallResponse> {
    await this.client.ensureConnected();
    if (!this.client.pluginUninstall) {
      throw new Error('plugin/uninstall is not supported by the active app-server transport.');
    }
    return this.client.pluginUninstall(params);
  }

  async setPluginEnabled(pluginId: string, enabled: boolean): Promise<void> {
    await this.client.ensureConnected();
    await this.client.configValueWrite(`plugins.${JSON.stringify(pluginId)}.enabled`, enabled);
  }

  async addMarketplace(params: v2.MarketplaceAddParams): Promise<v2.MarketplaceAddResponse> {
    await this.client.ensureConnected();
    if (!this.client.marketplaceAdd) {
      throw new Error('marketplace/add is not supported by the active app-server transport.');
    }
    return this.client.marketplaceAdd(params);
  }

  async removeMarketplace(params: v2.MarketplaceRemoveParams): Promise<v2.MarketplaceRemoveResponse> {
    await this.client.ensureConnected();
    if (!this.client.marketplaceRemove) {
      throw new Error('marketplace/remove is not supported by the active app-server transport.');
    }
    return this.client.marketplaceRemove(params);
  }

  async upgradeMarketplace(params?: v2.MarketplaceUpgradeParams): Promise<v2.MarketplaceUpgradeResponse> {
    await this.client.ensureConnected();
    if (!this.client.marketplaceUpgrade) {
      throw new Error('marketplace/upgrade is not supported by the active app-server transport.');
    }
    return this.client.marketplaceUpgrade(params ?? {});
  }

  async interrupt(threadId: string, turnId?: string) {
    const activeTurnId = turnId ?? this.activeTurns.get(threadId);
    if (!activeTurnId) {
      return;
    }

    await this.client.interruptTurn(threadId, activeTurnId);
  }

  async steer(
    threadId: string,
    params: {
      turnId?: string;
      message?: string;
      clientUserMessageId?: string;
      attachments?: StreamImageAttachment[];
      skills?: StreamSkillReference[];
    } & NativeInputOptions,
    checkOffer?: () => void,
  ): Promise<string> {
    const activeTurnId = params.turnId ?? this.activeTurns.get(threadId);
    if (!activeTurnId) {
      throw new Error("no active turn to steer");
    }

    // Never retarget a reserved input using an ID from an error message.
    const response = await this.submitNativeInput({ kind: 'steer', checkOffer, params: {
      threadId,
      turnId: activeTurnId,
      message: params.message,
      ...(params.clientUserMessageId ? { clientUserMessageId: params.clientUserMessageId } : {}),
      attachments: params.attachments,
      skills: params.skills,
      ...(params.verbatim && { verbatim: true }),
      ...(params.additionalContext && { additionalContext: params.additionalContext }),
    } });
    return response.turnId;
  }

  async cleanBackgroundTerminals(threadId: string) {
    await this.client.threadBackgroundTerminalsClean(threadId);
  }

  private belongsToTurn(
    notification: AppServerNotification,
    threadId: string,
    turnId: string,
  ) {
    const eventThreadId = extractNotificationThreadId(notification);
    if (eventThreadId && eventThreadId !== threadId) {
      return false;
    }

    const eventTurnId = extractNotificationTurnId(notification);
    if (turnId && eventTurnId && eventTurnId !== turnId) {
      return false;
    }

    if (!eventThreadId && !eventTurnId) {
      return false;
    }

    return true;
  }

  async createThread(options: {
    model?: string;
    modelProvider?: string | null;
    cwd?: string;
  } = {}): Promise<string> {
    await this.client.ensureConnected();
    return this.resolveThread(options.model ?? '', options.modelProvider ?? null, options.cwd);
  }

  private async resolveThread(
    model: string,
    modelProvider?: string | null,
    cwd?: string,
    baseInstructions?: string,
    developerInstructions?: string,
    config?: Record<string, JsonValue> | null,
    dynamicTools?: v2.DynamicToolSpec[] | null,
    additionalWritableRoots?: string[],
    simpleLocalBaseInstructions?: string,
  ) {
    const generation = simpleLocalBaseInstructions ? this.client.connectedRuntimeGeneration?.() : undefined;
    const workspace = await readCheckedModelRoute(this.client, { model, modelProvider, cwd, config });
    const simpleLocal = simpleLocalBaseInstructions && generation !== undefined && modelProvider === 'local'
      && config?.model_provider === 'local' && !dynamicTools?.length
      && this.client.connectedRuntimeGeneration?.() === generation
      && allowsSimpleLocalPrefix(workspace, config.harness)
      ? { generation, baseInstructions: simpleLocalBaseInstructions } : undefined;
    return this.client.startThreadWithConfig(
      model, modelProvider, baseInstructions, cwd,
      withElectronRunAsNodeConfig(config), developerInstructions,
      dynamicTools, additionalWritableRoots, simpleLocal,
    );
  }
}

let sharedClient: CodexAppServerClient | null = null;
let runtimeInstanceId = randomUUID();

/** Passive observation only. A replacement client can reuse sequence zero;
 * compare the instance ID and initialized generation as one tuple. */
export function runtimeOwnerMetadata() {
  return { runtimeInstanceId, initializedOwnerGeneration: sharedClient?.connectedRuntimeGeneration() ?? null };
}
let sharedMcpClient: CodexAppServerClient | null = null;
const persistentNotificationSubscribers = new Set<(notification: AppServerNotification) => void>();
let sharedNotificationUnsubscribe: (() => void) | null = null;

function attachPersistentNotificationSubscribers(client: CodexAppServerClient): void {
  sharedNotificationUnsubscribe?.();
  sharedNotificationUnsubscribe = client.subscribe((notification) => {
    for (const subscriber of persistentNotificationSubscribers) {
      try {
        subscriber(notification);
      } catch {
        console.error('[interpreter-server] persistent notification subscriber failed');
      }
    }
  });
}

/**
 * Observe notifications across shared app-server restarts. Runtime profile
 * changes intentionally replace the shared client; publication and other
 * process-level observers must survive that replacement.
 */
export function subscribeCodexNotifications(
  handler: (notification: AppServerNotification) => void,
): () => void {
  persistentNotificationSubscribers.add(handler);
  getCodexClient();
  return () => persistentNotificationSubscribers.delete(handler);
}

let landing = false;

/** Publish only to passive metadata until the supervisor commits. Nothing
 * may create a second owner, attach request handlers or start a mirror. */
async function initializeLandingOwner(signal: AbortSignal, transport = new StdioJsonRpcTransport()) {
  if (landing || sharedClient || sharedMcpClient || service) throw Error('Expected fresh owner');
  landing = true;
  const owner = new CodexAppServerClient(transport);
  const activate = await owner.initializeForLanding(signal);
  signal.throwIfAborted();
  sharedClient = owner;
  return { owner, transport, activate };
}

/** Deliberately discard activation. This process stays isolated through exit. */
export async function prepareClosingOwner(signal: AbortSignal): Promise<() => Promise<void>> {
  const { owner, transport } = await initializeLandingOwner(signal, StdioJsonRpcTransport.forCloseOnlyLanding());
  const generation = owner.connectedRuntimeGeneration();
  if (generation === undefined) throw Error('Landing owner unavailable');
  return async () => {
    if (!landing || sharedClient !== owner || owner.connectedRuntimeGeneration() !== generation) {
      throw Error('Landing owner changed');
    }
    await transport.closeLanding(signal);
    signal.throwIfAborted();
    if (!landing || sharedClient !== owner || owner.connectedRuntimeGeneration() !== undefined) {
      throw Error('Landing owner not retired');
    }
  };
}

export async function prepareLandingOwner(signal: AbortSignal): Promise<() => void> {
  const { owner, activate } = await initializeLandingOwner(signal);
  return () => {
    if (!landing || sharedClient !== owner || owner.connectedRuntimeGeneration() === undefined) {
      throw Error('Landing owner unavailable');
    }
    activate();
    attachCodexServerRequestApprovals(owner);
    attachPersistentNotificationSubscribers(owner);
    landing = false;
  };
}

// Optional desktop hints must never construct a client or enter an isolated runtime.
export function currentDesktopClient(): CodexClient | null {
  return landing ? null : sharedClient;
}

export function getCodexClient(): CodexClient {
  if (landing) throw Error('Runtime isolated');
  if (!sharedClient) {
    // Keep the shared app-server runtime profile-driven:
    // - OpenAI OAuth uses persisted ChatGPT auth in CODEX_HOME
    // - API/local profiles inject credentials through provider config
    // Do not let a global OPENAI_API_KEY hijack the shared runtime's account
    // mode, or switching/restarting can wipe ChatGPT auth for openai-oauth.
    sharedClient = new CodexAppServerClient(
      new StdioJsonRpcTransport(undefined, undefined, loadCodexRuntimeAccessSnapshot),
      null,
      loadCodexRuntimeAccessSnapshot,
    );
    attachCodexServerRequestApprovals(sharedClient);
    attachPersistentNotificationSubscribers(sharedClient);
  }
  return sharedClient;
}

export function getMcpCodexClient(): CodexClient {
  if (landing) throw Error('Runtime isolated');
  if (!sharedMcpClient) {
    // App MCP servers need an app-server runtime connection for status reads
    // and approved `mcpServer/tool/call` RPCs. Keep this helper synced from
    // Interpreter config so MCP management can refresh independently.
    sharedMcpClient = new CodexAppServerClient(
      new StdioJsonRpcTransport(undefined, undefined, loadCodexRuntimeAccessSnapshot),
      null,
      loadCodexRuntimeAccessSnapshot,
      { syncMcpServersFromConfigStore: true },
    );
  }
  return sharedMcpClient;
}

let service: CodexService | null = null;

export function getCodexService(): CodexService {
  if (!service) {
    service = new CodexService(getCodexClient());
  }
  return service;
}

/**
 * Shut down the shared Codex app-server process and reset singletons.
 */
export function shutdownCodexRuntime(): void {
  sharedNotificationUnsubscribe?.();
  sharedNotificationUnsubscribe = null;
  if (sharedClient) {
    sharedClient.shutdown();
    sharedClient = null;
    runtimeInstanceId = randomUUID();
  }
  if (sharedMcpClient) {
    sharedMcpClient.shutdown();
    sharedMcpClient = null;
  }
  service = null;
}

/**
 * Restart lazily: stop the current runtime now; the next client/service lookup
 * spawns a fresh process with the latest config.
 */
export function restartCodexRuntime(): void {
  shutdownCodexRuntime();
}

/** An approval or an empty list of local streams is not native quiescence.
 * Without a native custody barrier, only a no-runtime reset is safe here.
 * Do not resolve a client, reconnect, or probe and then race a shutdown. */
export function tryRestartCodexRuntimeWithoutNativeCustody(): boolean {
  if (sharedClient || sharedMcpClient || service) return false;
  restartCodexRuntime();
  return true;
}
