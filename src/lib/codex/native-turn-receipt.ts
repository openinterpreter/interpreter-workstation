import { createHash } from 'node:crypto';

type TurnItem = { type: string; id: string; [key: string]: unknown };
type Turn = {
  id: string;
  status: string;
  items: TurnItem[];
  error?: { message?: string; codexErrorInfo?: unknown } | null;
};

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

// Bound hashing across the whole turn, not just a single command's output.
const MAX_TURN_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_SNAPSHOT_ITEMS = 200;
const MAX_SNAPSHOT_COMMANDS = 32;

function commandOutputProjector() {
  let remainingBytes = MAX_TURN_COMMAND_OUTPUT_BYTES;
  return (output: unknown) => {
    if (output == null) return { outputBytes: null, outputSha256: null };
    if (typeof output !== 'string') throw new Error('Invalid native command output');
    const outputBytes = Buffer.byteLength(output, 'utf8');
    if (outputBytes > remainingBytes) throw new Error('Native command output bound exceeded');
    remainingBytes -= outputBytes;
    return { outputBytes, outputSha256: sha256(output) };
  };
}

function commandCustodyFields(item: TurnItem) {
  const { processId, exitCode } = item;
  if (processId != null && (typeof processId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(processId))) {
    throw new Error('Invalid native process identifier');
  }
  if (exitCode != null && (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode))) {
    throw new Error('Invalid native command exit code');
  }
  return { processId: processId ?? null, exitCode: exitCode ?? null };
}

function checkedCommandTurn(input: unknown) {
  if (!input || typeof input !== 'object') throw new Error('Invalid native command turn');
  const turn = input as Turn;
  if (typeof turn.id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(turn.id) ||
      !Array.isArray(turn.items) ||
      !['inProgress', 'completed', 'failed', 'interrupted'].includes(turn.status)) {
    throw new Error('Invalid native command turn');
  }
  return turn;
}

function checkedCommand(item: TurnItem, seenItemIds: Set<string>) {
  if (typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(item.id) ||
      !['inProgress', 'completed', 'failed', 'declined'].includes(item.status as string)) {
    throw new Error('Invalid native command session');
  }
  if (item.aggregatedOutput != null && typeof item.aggregatedOutput !== 'string') {
    throw new Error('Invalid native command output');
  }
  const custody = commandCustodyFields(item);
  if (seenItemIds.has(item.id)) throw new Error('Ambiguous native command item identifier');
  seenItemIds.add(item.id);
  return custody;
}

/** Both reads must validate the whole latest turn. Only the operator's
 * verification read needs output sizes, and only an in-budget snapshot
 * needs hashing. A size limit cannot suppress a malformed tail. */
export function inspectNativeCustodyTurn(input: unknown, threadActive: boolean, includeSessions: boolean) {
  if (input == null) return includeSessions ? nativeCommandSessionSnapshot(null, threadActive) : undefined;
  const turn = checkedCommandTurn(input);
  const seenItemIds = new Set<string>();
  let inProgressCommandCount = 0;
  let overLimit = turn.items.length > MAX_SNAPSHOT_ITEMS;
  let remainingBytes = MAX_TURN_COMMAND_OUTPUT_BYTES;
  for (const item of turn.items) {
    if (!item || typeof item.type !== 'string') throw new Error('Invalid native turn item');
    if (item.type !== 'commandExecution') continue;
    checkedCommand(item, seenItemIds);
    if (item.status === 'inProgress') {
      if (!threadActive || turn.status !== 'inProgress') throw new Error('Inconsistent native command custody');
      inProgressCommandCount++;
    }
    if (includeSessions && !overLimit) {
      if (typeof item.aggregatedOutput === 'string') remainingBytes -= Buffer.byteLength(item.aggregatedOutput, 'utf8');
      overLimit = seenItemIds.size > MAX_SNAPSHOT_COMMANDS || remainingBytes < 0;
    }
  }
  if (!includeSessions) return undefined;
  if (overLimit) return {
    scope: 'native-thread-read-not-os-process-custody' as const,
    observation: 'unavailable-over-limit' as const,
    observationTurnId: turn.id, observationTurnStatus: turn.status,
    sessions: null, commandCount: seenItemIds.size, inProgressCommandCount,
  };
  return nativeCommandSessionSnapshot(turn, threadActive);
}

/** A current native thread-read observation, not an OS process-liveness probe.
 * Never return command text, cwd, output, or private native error prose. */
export function nativeCommandSessionSnapshot(input: unknown, threadActive: boolean) {
  if (input === null || input === undefined) return {
    scope: 'native-thread-read-not-os-process-custody' as const,
    observation: 'unavailable-no-native-turn' as const,
    observationTurnId: null,
    observationTurnStatus: null,
    sessions: [],
  };
  const turn = checkedCommandTurn(input);
  if (turn.items.length > MAX_SNAPSHOT_ITEMS) throw new Error('Invalid native command turn');
  const commands = turn.items.filter((item) => item?.type === 'commandExecution');
  if (commands.length > MAX_SNAPSHOT_COMMANDS) throw new Error('Native command session bound exceeded');
  const seenItemIds = new Set<string>();
  const projectOutput = commandOutputProjector();
  const sessions = commands.map((item) => {
    const custody = checkedCommand(item, seenItemIds);
    return { itemId: item.id, ...custody, status: item.status,
      nativeTurnActiveAtRead: threadActive && turn.status === 'inProgress' && item.status === 'inProgress',
      ...projectOutput(item.aggregatedOutput) };
  });
  return { scope: 'native-thread-read-not-os-process-custody' as const,
    observation: 'last-native-turn-only' as const,
    observationTurnId: turn.id, observationTurnStatus: turn.status, sessions };
}

/** Exact-turn, content-free native receipt. An absent client ID is never inferred from an item ID. */
export function nativeTurnReceipt(input: unknown) {
  if (!input || typeof input !== 'object') throw new Error('Invalid native turn');
  const turn = input as Turn;
  if (typeof turn.id !== 'string' || typeof turn.status !== 'string') throw new Error('Invalid native turn identity');
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(turn.id) ||
      !['inProgress', 'completed', 'failed', 'interrupted'].includes(turn.status)) {
    throw new Error('Invalid native turn status');
  }
  if (!Array.isArray(turn.items) || turn.items.length > 200) throw new Error('Native turn item bound exceeded');
  if (turn.items.some((item) => !item || typeof item.id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,160}$/.test(item.id) || typeof item.type !== 'string')) {
    throw new Error('Invalid native turn item');
  }
  const userItems = turn.items.filter((item) => item.type === 'userMessage').map((item) => {
    const content = item.content;
    if (!Array.isArray(content)) throw new Error('Invalid native user item');
    const text = content.filter((part) => part && typeof part === 'object' && part.type === 'text')
      .map((part) => part.text);
    if (text.some((part) => typeof part !== 'string')) throw new Error('Invalid native user text');
    const value = JSON.stringify(content);
    if (Buffer.byteLength(value) > 1_048_576) throw new Error('Native user item bound exceeded');
    if (item.clientId !== undefined && item.clientId !== null &&
        (typeof item.clientId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(item.clientId))) {
      throw new Error('Invalid native client identifier');
    }
    return { itemId: item.id, contentSha256: sha256(value), contentBytes: Buffer.byteLength(value),
      clientUserMessageId: typeof item.clientId === 'string' ? item.clientId : null };
  });
  const seenCommandItemIds = new Set<string>();
  const projectOutput = commandOutputProjector();
  const commandSessions = turn.items.filter((item) => item.type === 'commandExecution').map((item) => {
    if (seenCommandItemIds.has(item.id)) throw new Error('Ambiguous native command item identifier');
    seenCommandItemIds.add(item.id);
    const custody = commandCustodyFields(item);
    if (typeof item.status !== 'string' || !['inProgress', 'completed', 'failed', 'declined'].includes(item.status)) {
      throw new Error('Invalid native command status');
    }
    return { itemId: item.id, ...custody, status: item.status,
      ...projectOutput(item.aggregatedOutput) };
  });
  // These are native item observations, not evidence of provider or device
  // delivery. In particular, command completion does not identify its target.
  const agentItems = turn.items.filter((item) => item.type === 'agentMessage');
  const toolItems = turn.items.filter((item) =>
    ['mcpToolCall', 'dynamicToolCall', 'functionCallOutput'].includes(item.type));
  if (agentItems.length > 32 || toolItems.length > 64) throw new Error('Native handling item bound exceeded');
  const agentMessages = agentItems.map((item) => {
    if (typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(item.id) ||
        typeof item.text !== 'string' || Buffer.byteLength(item.text) > 1_048_576) {
      throw new Error('Invalid native agent item');
    }
    return { itemId: item.id, contentBytes: Buffer.byteLength(item.text), contentSha256: sha256(item.text) };
  });
  const toolObservations = toolItems.map((item) => {
    if (typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(item.id)) {
      throw new Error('Invalid native tool item');
    }
    const status = typeof item.status === 'string' &&
      ['inProgress', 'completed', 'failed', 'declined'].includes(item.status) ? item.status : 'unclassified';
    return { itemId: item.id, kind: item.type, status: item.type === 'functionCallOutput' ? 'recorded' : status };
  });
  const message = turn.error?.message;
  const info = turn.error?.codexErrorInfo;
  const errorCategory = typeof info === 'string' ? info
    : info && typeof info === 'object' && !Array.isArray(info) && Object.keys(info).length === 1
      ? Object.keys(info)[0] : null;
  const category = errorCategory && ['serverOverloaded', 'unauthorized', 'usageLimitReached'].includes(errorCategory)
    ? errorCategory : 'unclassified';
  return { turnId: turn.id, status: turn.status, userItems, commandSessions,
    agentMessages, toolObservations, externalDeliveryScope: 'not-established-by-native-turn' as const,
    error: typeof message === 'string' ? { category, bytes: Buffer.byteLength(message), sha256: sha256(message) } : null,
    clientIdLinkage: userItems.some(item => item.clientUserMessageId !== null)
      ? 'native-user-item' as const : 'unavailable-from-native-turn' as const,
    commandSessionScope: 'saved-native-turn-only-not-live-process-custody' as const };
}
