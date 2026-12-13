// Operator change of a saved thread's model and reasoning effort through the
// runtime's thread/settings/update. See docs/thread-model.md.
import type { v2 } from '../handlers/codex-generated-types/index';
import { validateRuntimeModelId } from './runtimeModelValidation';

/** The recommended target model. A daily model-currency check reports it beside
 * each thread's current model and the floor-satisfying models on offer. */
export const THREAD_MODEL_TARGET = 'gpt-6.3-astra';

/** The model floor: GPT-6.1 (Sol, Luna or Terra) or GPT-6.2 and later in Sol, Luna, Terra or Astra. */
const THREAD_MODEL_FLOOR = [
  /^gpt-6\.1-(sol|luna|terra)$/,
  /^gpt-6\.[2-9](\.\d+)?-(sol|luna|terra|astra)$/,
  /^gpt-[7-9](\.\d+)*-(sol|luna|terra|astra)$/,
];

/** Effort values the runtime accepts when the catalogue has no entry. */
const RUNTIME_REASONING_EFFORTS = new Set(
  ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

const READ_BACK_TIMEOUT_MS = 5_000;
const READ_BACK_INTERVAL_MS = 50;
const ARCHIVE_PAGE_LIMIT = 100;
const ARCHIVE_MAX_PAGES = 20;

export function meetsThreadModelFloor(model: string): boolean {
  return THREAD_MODEL_FLOOR.some(pattern => pattern.test(model));
}

export type ThreadModelValues = { model: string | null; reasoningEffort: string | null };

/** The runtime surface used here; CodexService provides it. */
export interface ThreadModelRuntime {
  readThreadMetadata(threadId: string): Promise<v2.Thread>;
  listModels(params?: v2.ModelListParams): Promise<v2.ModelListResponse>;
  listArchivedThreads(params: v2.ThreadListParams): Promise<v2.ThreadListResponse>;
  updateThreadModelSettings(params: { threadId: string; model: string; effort: string }): Promise<void>;
  /** The thread's Goal status, or null when it has none. */
  readThreadGoalStatus(threadId: string): Promise<string | null>;
  /** The runtime's own status and queued-input count for the thread. */
  readThreadQueueState(threadId: string): Promise<{ status: string; queued: number }>;
  /** Loads an unloaded saved thread through the scoped resume; never unscoped. */
  loadThreadScoped(threadId: string, cwd: string): Promise<void>;
}

export type ThreadModelFailure = { status: number; body: Record<string, unknown> };

export type ThreadModelOutcome =
  | { ok: true; body: Record<string, unknown>; changed: boolean }
  | { ok: false; failure: ThreadModelFailure };

function fail(status: number, code: string, error: string, extra: Record<string, unknown> = {}): ThreadModelOutcome {
  return { ok: false, failure: { status, body: { code, error, ...extra } } };
}

/** A runtime JSON-RPC refusal, returned with its own code, message and data. */
function runtimeFailure(error: unknown): ThreadModelFailure {
  const value = error as { code?: unknown; message?: unknown; data?: unknown } | null;
  const runtimeError: Record<string, unknown> = {
    message: typeof value?.message === 'string' ? value.message : 'Runtime request failed.',
  };
  if (typeof value?.code === 'number') runtimeError.code = value.code;
  if (value?.data !== undefined) runtimeError.data = value.data;
  return { status: 502, body: { code: 'runtime_error', error: 'The runtime refused the request.', runtimeError } };
}

function valuesOf(thread: v2.Thread): ThreadModelValues {
  return { model: thread.model ?? null, reasoningEffort: thread.reasoningEffort ?? null };
}

async function listAllModels(runtime: ThreadModelRuntime, modelProvider: string): Promise<v2.Model[]> {
  const models: v2.Model[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const response: v2.ModelListResponse = await runtime.listModels({ cursor, modelProvider });
    models.push(...response.data);
    cursor = response.nextCursor;
    if (!cursor) break;
  }
  return models;
}

function offeredModels(models: v2.Model[]): string[] {
  return [...new Set(models.map(model => model.model).filter(meetsThreadModelFloor))];
}

async function isArchived(runtime: ThreadModelRuntime, thread: v2.Thread): Promise<boolean | null> {
  let cursor: string | null = null;
  for (let page = 0; page < ARCHIVE_MAX_PAGES; page += 1) {
    const response: v2.ThreadListResponse = await runtime.listArchivedThreads({
      cursor, limit: ARCHIVE_PAGE_LIMIT, cwd: thread.cwd, useStateDbOnly: true });
    if (response.data.some(entry => entry.id === thread.id)) return true;
    cursor = response.nextCursor;
    if (!cursor) return false;
  }
  return null;
}

function sameValues(a: ThreadModelValues, b: ThreadModelValues): boolean {
  return a.model === b.model && a.reasoningEffort === b.reasoningEffort;
}

/** GET: the stored values, the target, and the floor-satisfying models on offer. */
export async function readThreadModel(runtime: ThreadModelRuntime, threadId: string): Promise<ThreadModelOutcome> {
  let thread: v2.Thread;
  try { thread = await runtime.readThreadMetadata(threadId); }
  catch (error) { return { ok: false, failure: runtimeFailure(error) }; }
  let offered: string[];
  try { offered = offeredModels(await listAllModels(runtime, thread.modelProvider)); }
  catch (error) { return { ok: false, failure: runtimeFailure(error) }; }
  return { ok: true, changed: false, body: {
    threadId, ...valuesOf(thread), modelProvider: thread.modelProvider,
    status: thread.status.type, target: THREAD_MODEL_TARGET, offered,
  } };
}

/** POST: validated compare-and-set of the model and effort for the next turn. */
export async function setThreadModel(
  runtime: ThreadModelRuntime,
  threadId: string,
  body: unknown,
  options: { readBackTimeoutMs?: number; readBackIntervalMs?: number } = {},
): Promise<ThreadModelOutcome> {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const { model, reasoningEffort, expected, allowUnlisted, loadIfUnloaded } = input;
  if (typeof model !== 'string' || !model.trim()) {
    return fail(400, 'model_required', 'model is required.');
  }
  if (typeof reasoningEffort !== 'string' || !reasoningEffort) {
    return fail(400, 'reasoning_effort_required',
      'reasoningEffort is required; the model default is never used.');
  }
  if (allowUnlisted !== undefined && typeof allowUnlisted !== 'boolean') {
    return fail(400, 'invalid_request', 'allowUnlisted must be a boolean.');
  }
  if (loadIfUnloaded !== undefined && typeof loadIfUnloaded !== 'boolean') {
    return fail(400, 'invalid_request', 'loadIfUnloaded must be a boolean.');
  }
  const expectedValues = expected as Record<string, unknown> | null | undefined;
  if (!expectedValues || typeof expectedValues !== 'object'
      || !(typeof expectedValues.model === 'string' || expectedValues.model === null)
      || !(typeof expectedValues.reasoningEffort === 'string' || expectedValues.reasoningEffort === null)) {
    return fail(400, 'expected_required',
      'expected.model and expected.reasoningEffort (the current values) are required.');
  }
  if (!meetsThreadModelFloor(model)) {
    return fail(422, 'model_below_floor',
      `Model '${model}' is below the floor (GPT-6.1 Sol/Luna/Terra or GPT-6.2+ Sol/Luna/Terra/Astra).`);
  }

  let thread: v2.Thread;
  try { thread = await runtime.readThreadMetadata(threadId); }
  catch (error) { return { ok: false, failure: runtimeFailure(error) }; }
  if (thread.id !== threadId) return fail(502, 'runtime_error', 'The runtime returned another thread.');
  if (thread.ephemeral) return fail(409, 'thread_ephemeral', 'An ephemeral thread cannot be changed.');
  let archived: boolean | null;
  try { archived = await isArchived(runtime, thread); }
  catch (error) { return { ok: false, failure: runtimeFailure(error) }; }
  if (archived === null) return fail(503, 'archive_state_unverified', 'Archive state could not be read.');
  if (archived) return fail(409, 'thread_archived', 'An archived thread cannot be changed.');

  const current = valuesOf(thread);
  if (!sameValues(current, {
    model: expectedValues.model as string | null,
    reasoningEffort: expectedValues.reasoningEffort as string | null,
  })) {
    return fail(409, 'expected_mismatch', 'The thread\'s current model or effort differs from expected.',
      { current });
  }
  const requested: ThreadModelValues = { model, reasoningEffort };
  if (sameValues(current, requested)) {
    return { ok: true, changed: false, body: {
      threadId, previous: current, current, appliesFrom: 'next_turn' } };
  }

  if (thread.status.type === 'notLoaded') {
    if (loadIfUnloaded !== true) {
      return fail(409, 'thread_not_loaded',
        'The runtime changes settings only on a loaded thread; send loadIfUnloaded: true to load it first.');
    }
  }

  let models: v2.Model[];
  try { models = await listAllModels(runtime, thread.modelProvider); }
  catch (error) { return { ok: false, failure: runtimeFailure(error) }; }
  const listed = models.find(entry => entry.model === model);
  if (!listed && allowUnlisted !== true) {
    return fail(422, 'model_not_offered',
      `Model '${model}' is not in the runtime's model list.`, { offered: offeredModels(models) });
  }
  const supportedEfforts = listed
    ? listed.supportedReasoningEfforts.map(option => option.reasoningEffort)
    : [...RUNTIME_REASONING_EFFORTS];
  if (!supportedEfforts.includes(reasoningEffort)) {
    return fail(422, 'reasoning_effort_not_supported',
      `Model '${model}' does not support reasoning effort '${reasoningEffort}'.`, { supportedEfforts });
  }
  const modelIdError = validateRuntimeModelId(thread.modelProvider, model);
  if (modelIdError) return fail(422, 'invalid_model_id', modelIdError);

  let loaded = false;
  if (thread.status.type === 'notLoaded') {
    // Loading makes the thread idle: the runtime would start an active Goal's
    // continuation and dispatch its own queued input at once, on the old model.
    let goalStatus: string | null;
    let queue: { status: string; queued: number };
    try {
      goalStatus = await runtime.readThreadGoalStatus(threadId);
      queue = await runtime.readThreadQueueState(threadId);
    } catch (error) { return { ok: false, failure: runtimeFailure(error) }; }
    if (goalStatus === 'active') {
      return fail(409, 'goal_active_unloaded',
        'Loading would start the active Goal on the current model; pause the Goal, change the model, then resume it.');
    }
    if (queue.status !== 'notLoaded' || queue.queued !== 0) {
      return fail(409, 'thread_not_idle', 'The thread changed state or has queued input; nothing was loaded.',
        { runtimeStatus: queue.status, queued: queue.queued });
    }
    try { await runtime.loadThreadScoped(threadId, thread.cwd); }
    catch (error) { return { ok: false, failure: runtimeFailure(error) }; }
    let reloaded: v2.Thread;
    try { reloaded = await runtime.readThreadMetadata(threadId); }
    catch (error) { return { ok: false, failure: runtimeFailure(error) }; }
    if (reloaded.status.type === 'notLoaded') {
      return fail(409, 'thread_not_loaded', 'The thread did not stay loaded; no settings were changed.');
    }
    if (!sameValues(valuesOf(reloaded), current)) {
      return fail(409, 'expected_mismatch', 'The thread\'s model or effort changed while loading.',
        { current: valuesOf(reloaded), loaded: true });
    }
    loaded = true;
  }

  try { await runtime.updateThreadModelSettings({ threadId, model, effort: reasoningEffort }); }
  catch (error) { return { ok: false, failure: runtimeFailure(error) }; }

  // The runtime acknowledges once the change is queued; read it back.
  const timeoutMs = options.readBackTimeoutMs ?? READ_BACK_TIMEOUT_MS;
  const intervalMs = options.readBackIntervalMs ?? READ_BACK_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  let after = current;
  for (;;) {
    try { after = valuesOf(await runtime.readThreadMetadata(threadId)); }
    catch (error) { return { ok: false, failure: runtimeFailure(error) }; }
    if (sameValues(after, requested) || Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  if (!sameValues(after, requested)) {
    return fail(502, 'settings_not_applied',
      'The runtime accepted the update but the thread does not report it.', { previous: current, current: after });
  }
  console.info(`[thread-model] threadId=${threadId} from=${current.model ?? ''}/${current.reasoningEffort ?? ''} to=${after.model}/${after.reasoningEffort}${loaded ? ' loaded=scoped' : ''}`);
  return { ok: true, changed: true, body: {
    threadId, previous: current, current: after, appliesFrom: 'next_turn', ...(loaded ? { loaded: true } : {}) } };
}
