import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { getCodexService, runtimeOwnerMetadata } from '../../src/lib/codex/service';
import type { NativeInputOptions } from '../../src/lib/codex/app-server-client';
import type { v2 } from '../handlers/codex-generated-types/index';
import { isSubagentDirectInputRefusal, SubagentDirectInputError } from '../../src/lib/codex/subagent-input';
import { WakeSources, WakeAdmissionFailure, wakeClientId, type WakeNative,
  type ProjectDestination, type ProjectRunner } from './wakeSources';
import { recordOutcomeReturn } from './outcomeReturnsRuntime';
import { resumeBlockedGoalOnNativeInput } from './goalInputResumeRuntime';

/** The runtime's additional-context key for a wake input's application context. */
export const WAKE_CONTEXT_KEY = 'wake_event';
/** A human message's text goes to the runtime unchanged, its application
 * context beside it as developer-role context, never in the user turn. */
export const wakeNativeInput = (context?: string): NativeInputOptions | undefined => context === undefined
  ? undefined : { verbatim: true, additionalContext: { [WAKE_CONTEXT_KEY]: { kind: 'application', value: context } } };

export async function startWakeThreadTurn(
  threadId: string,
  message: string,
  service = getCodexService(),
  clientUserMessageId?: string,
  context?: string,
  checkOffer?: () => void,
): Promise<string> {
  let thread;
  try { thread = await service.readThreadShell(threadId); }
  catch (error) { throw new WakeAdmissionFailure('preflight', error); }
  if (thread.id !== threadId) throw new Error('Wake destination changed');
  // An existing OIX thread retains its shell policy and caller token. Adding
  // keys during resume is rejected for loaded threads, while minting a token
  // here would not rotate the token already held by that native thread. The
  // original scoped caller remains recoverable through its persisted hash.
  // A saved thread that is not loaded has no live shell; the service resumes
  // it with a fresh caller from the registered unloaded-thread carrier.
  let phase: 'resume' | 'start' = 'resume';
  try { return await service.startExistingThreadTurn(threadId, message, thread.cwd ?? undefined, {
    mcp_servers: {},
  }, clientUserMessageId, next => { checkOffer?.(); phase = next; }, wakeNativeInput(context), checkOffer); }
  catch (error) { throw new WakeAdmissionFailure(phase, error); }
}

/** Turns newest first, back to the first turn that is recorded as having
 * ended before `since` (an ISO time), or every turn when `since` is absent.
 * Only a turn with a recorded end time older than the bound stops the scan: a
 * turn that ended before the oldest input still awaiting admission was
 * created cannot hold that input. A turn without an end time (running, or
 * interrupted by a crash) may have taken input steered into it long after it
 * started, so it is always read, and the scan continues past it. A scan that
 * reaches the page bound fails; it never reports the rest as absent. */
export async function readTurnsSince(threadId: string, since: string | undefined,
  service = getCodexService(), checkDeadline?: () => void, beforePage?: () => void): Promise<v2.Turn[]> {
  const bound = since === undefined ? undefined : Date.parse(since) / 1000;
  const turns: v2.Turn[] = [];
  await service.scanTurnsNewestFirst(threadId, turn => {
    if (bound !== undefined && Number.isFinite(bound) && turn.status !== 'inProgress' &&
        typeof turn.completedAt === 'number' && turn.completedAt < bound) return true;
    turns.push(turn);
    return false;
  }, undefined, () => { checkDeadline?.(); beforePage?.(); });
  checkDeadline?.();
  return turns.reverse();
}

/** The wake queue's view of a thread's history from `since` on: its active
 * turn and every persisted user message and client ID with its turn. */
export async function inspectThread(threadId: string, since: string | undefined,
  service = getCodexService(), checkDeadline?: () => void,
  step?: Parameters<WakeNative['inspect']>[3]): ReturnType<WakeNative['inspect']> {
  checkDeadline?.();
  step?.('shell');
  await service.readThreadShell(threadId, undefined, step);
  const turns = await readTurnsSince(threadId, since, service, checkDeadline, () => step?.('page'));
  const messages: string[] = [];
  const messageTurnIds: string[] = [];
  for (const turn of turns) {
    for (const item of turn.items) {
      if (item.type !== 'userMessage') continue;
      for (const input of item.content) {
        if (input.type === 'text') { messages.push(input.text); messageTurnIds.push(turn.id); }
      }
    }
  }
  return {
    activeTurnId: [...turns].reverse().find(turn => turn.status === 'inProgress')?.id,
    messages,
    messageTurnIds,
    clientIds: turns.flatMap(turn => turn.items.flatMap(item => item.type === 'userMessage' && item.clientId
      ? [item.clientId] : [])),
    clientTurns: turns.flatMap(turn => turn.items.flatMap(item => item.type === 'userMessage' && item.clientId
      ? [{ clientId: item.clientId, turnId: turn.id }] : [])),
  };
}

const TERMINAL_TURN = ['completed', 'interrupted', 'failed'];

/** The production native adapter of the wake queue. Exported for route tests. */
export const wakeNative: WakeNative = {
  onGoalInput: resumeBlockedGoalOnNativeInput,
  inspect(threadId, since, checkDeadline, step) {
    return inspectThread(threadId, since, undefined, checkDeadline, step);
  },
  async custody(threadId, turnId) {
    const service = getCodexService();
    // Status, the latest turn and the native queue, without the history.
    const custody = await service.readNativeCustody(threadId);
    const observed: { turnStatus?: string } = { turnStatus: custody.lastTurnStatus ?? undefined };
    if (turnId && turnId !== custody.lastTurnId) {
      // An older turn: page back only as far as that turn, and report it only
      // when its own record says it ended. The scan stops at that exact turn,
      // never at a time bound; a turn not found leaves the status unknown, and
      // a scan that reaches the page bound fails, so neither proves anything.
      observed.turnStatus = undefined;
      await service.scanTurnsNewestFirst(threadId, turn => {
        if (turn.id !== turnId) return false;
        if (TERMINAL_TURN.includes(turn.status)) observed.turnStatus = turn.status;
        return true;
      });
    }
    return {
      turnStatus: observed.turnStatus,
      queuedSubmissionCount: custody.queuedSubmissionCount,
      lastTurnId: custody.lastTurnId,
      threadStatus: custody.status,
    };
  },
  async steer(threadId, turnId, message, clientUserMessageId, context, checkOffer) {
    try {
      return await getCodexService().steer(threadId,
        { turnId, message, clientUserMessageId, ...wakeNativeInput(context) }, checkOffer);
    } catch (error) {
      if (!isSubagentDirectInputRefusal(error) || error instanceof SubagentDirectInputError) throw error;
      // Name the parent thread, so the sender can hand the work to it instead.
      let parentThreadId: string | null = null;
      try { parentThreadId = (await getCodexService().readThreadShell(threadId)).parentThreadId; }
      catch { /* The refusal stands without a parent ID. */ }
      throw new SubagentDirectInputError(threadId, parentThreadId);
    }
  },
  async start(threadId, message, clientUserMessageId, context, checkOffer) {
    return startWakeThreadTurn(threadId, message, getCodexService(), clientUserMessageId, context, checkOffer);
  },
  // The outcome of the turn that admitted a sender-attributed input goes back
  // to its sender. The event ID is the sender's client message ID, so an
  // `outcome-` delivery is never itself watched. The input's user message item
  // in the turn carries its wake client ID, which finds that input's reply.
  onAdmitted({ threadId, sourceId, eventId, turnId, sender }) {
    return recordOutcomeReturn(threadId, turnId, sender, eventId, wakeClientId({ threadId, sourceId, eventId }));
  },
};

type FleetGrant = Readonly<{
  computer: string; threadId: string; sourceId: 'fleet-stalled'; generation: string;
  executableSha256: string; argvSha256: string;
}>;

// Process bootstrap only. The host must authenticate both the original
// enrollment and current executable/registration independently of wake state.
// A digest, command output or request body is never an enrollment.
let fleetHost: { destination: ProjectDestination; run: ProjectRunner } | undefined;
const hash = (parts: readonly unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export function registerFleetWakeHost<T>(
  enrollment: FleetGrant & { argv: readonly string[] },
  readCurrent: () => FleetGrant | null,
  runBoundFleetWake: (source: Parameters<ProjectRunner>[0], policy: ProjectDestination, inputs: T) => Promise<string>,
  inputs: T,
): void {
  const { computer, threadId, sourceId, executableSha256, argvSha256, generation, argv } = enrollment;
  if (initialization || stopping || fleetHost || sourceId !== 'fleet-stalled' ||
      ![computer, threadId, generation].every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id)) ||
      !/^[a-f0-9]{64}$/.test(executableSha256) || !Array.isArray(argv) || !isAbsolute(argv[0] ?? '') ||
      !argv.every(arg => typeof arg === 'string' && arg && !arg.includes('\0')) ||
      argv[1] !== 'agents' || argv[2] !== 'overview' || argv[3] !== '--wake-stalled' ||
      argv[4] !== '--idle-minutes' || argv[5] !== '30' || hash(argv) !== argvSha256) {
    throw new Error('Invalid fleet wake registration');
  }
  const destination: ProjectDestination = Object.freeze({
    computer, threadId, sourceId, argvSha256, idleMinutes: 30,
    current() {
      const host = readCurrent();
      if (!host || host.computer !== computer || host.threadId !== threadId || host.sourceId !== sourceId ||
          host.argvSha256 !== argvSha256 || host.executableSha256 !== executableSha256 ||
          host.generation !== generation) return null;
      const { runtimeInstanceId, initializedOwnerGeneration } = runtimeOwnerMetadata();
      if (initializedOwnerGeneration === null) return null;
      return { computer, generation: hash([generation, executableSha256, runtimeInstanceId, initializedOwnerGeneration]) };
    },
  });
  fleetHost = { destination, run: (source, _, signal) => runBoundFleetWake(source, {
    ...destination, current: () => signal.aborted ? null : destination.current(),
  }, inputs) };
}

const defaultWakeSources = new WakeSources(wakeNative);

/** Pair the start and its receipt reader as one opt-in. Leave the default
 * adapter unchanged until the selected runtime proves durable exact IDs. */
export function withBoundedWakeStart(native: WakeNative, service = getCodexService): WakeNative {
  return {
    ...native,
    async start(threadId, message, clientId, context, checkOffer) {
      let phase: 'preflight' | 'resume' | 'start' = 'preflight';
      try {
        if (!clientId) throw new Error('Bounded wake start requires an exact input ID');
        return await service().startBoundedExistingThreadTurn(threadId, message, { mcp_servers: {} },
          clientId, next => { checkOffer?.(); phase = next; }, wakeNativeInput(context));
      } catch (error) {
        throw new WakeAdmissionFailure(phase, error);
      }
    },
    readBoundedStartReceipt(threadId, clientId) {
      return service().readBoundedStartReceipt(threadId, clientId);
    },
  };
}

export let wakeSources: WakeSources = defaultWakeSources;
let initialization: Promise<void> | undefined;
let stopping = false;
/** Never acquire ownership or initialize the ledger for a version check. */
export function wakeReceiptFormat(): 1 | null {
  return stopping ? null : wakeSources.receiptFormat();
}

export function readyWakeSources(mode?: 'isolated' | 'close-only'): Promise<void> {
  if (stopping) return Promise.reject(new Error('Wake admission is draining for restart'));
  if (mode && initialization) return Promise.reject(new Error('Wake initialization already started'));
  const instance = wakeSources;
  // Normal startup and isolated landing must take the same immutable
  // host/runner pair before loading state, never after dispatch starts.
  return initialization ??= instance.initialize(mode, instance === defaultWakeSources ? fleetHost : undefined).catch(error => {
    initialization = undefined;
    throw error;
  });
}
/** Tests only: serve routes from an already initialized instance, or restore
 * the process instance (uninitialized) when called without one. */
export function useWakeSourcesForTest(instance?: WakeSources): void {
  wakeSources = instance ?? defaultWakeSources;
  initialization = instance ? Promise.resolve() : undefined;
  stopping = false;
}
/** Fence new admission, finish in-flight custody, then release the sole owner. */
export async function stopWakeSources(): Promise<void> {
  stopping = true;
  if (initialization) {
    try { await initialization; } catch { return; }
    await wakeSources.stop();
  }
}
export function startWakeSources(): void {
  void readyWakeSources().catch(error => {
    console.error('[Wake sources] Durable state unavailable; no wake input will be acknowledged.', error);
  });
}
