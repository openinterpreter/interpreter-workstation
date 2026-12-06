import type { BuiltinToolContext, BuiltinToolDefinition } from '../../builtinTools';
import type { v2 } from '../../../handlers/codex-generated-types/index';
import { getCodexService } from '../../../../src/lib/codex/service';
import { projectSupervisorTurn } from '../../../utils/supervisorTurnObservation';
import { boundNativeTerminalStatus, validateNativeTerminalRequest,
  type NativeTerminalStatusRequest, type NativeTerminalStatusResponse } from '../../../../src/lib/codex/native-terminal-status';

const THREAD = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
type TerminalOwnerPage = { data: unknown[]; nextCursor: string | null };
type TerminalReaders = {
  list: (threadId: string) => Promise<TerminalOwnerPage>;
  status: (owner: NativeTerminalStatusRequest) => Promise<NativeTerminalStatusResponse>;
};

/** A terminal belongs to the current turn only by its exact native owner key.
 * An incomplete owner page, multiple matches or a failed status read cannot
 * establish a single current command. Never hydrate command/output content. */
async function observeCurrentTerminal(threadId: string, turnId: string,
  readers: TerminalReaders, maxWaitMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  try {
    return await Promise.race([(async () => {
      const page = await readers.list(threadId);
      // A late list is still allowed to settle, but must never dispatch a
      // second native request after this observation has already timed out.
      if (closed) return { available: false, category: 'observation_unavailable' };
      if (!page || !Array.isArray(page.data) || page.data.length > 100 ||
          page.nextCursor !== null) return { available: false, category: 'owner_page_incomplete' };
      const owners: NativeTerminalStatusRequest[] = [];
      for (const rawOwner of page.data) {
        const owner = rawOwner as NativeTerminalStatusRequest;
        validateNativeTerminalRequest(owner);
        if (owner.threadId !== threadId) throw new Error('Cross-thread terminal');
        owners.push(owner);
      }
      const matches = owners.filter(owner => owner.turnId === turnId);
      if (matches.length !== 1) return { available: false,
        category: matches.length ? 'ambiguous_owner' : 'not_observed' };
      const owner = matches[0];
      const response = await readers.status({ ...owner, maxWaitMs: 0 });
      if (closed) return { available: false, category: 'observation_unavailable' };
      const status = boundNativeTerminalStatus(response,
        owner.terminalGeneration);
      return { available: true, owner: { turnId: owner.turnId, itemId: owner.itemId,
        nativeProcessId: owner.nativeProcessId, terminalGeneration: owner.terminalGeneration },
      ...status };
    })(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        closed = true;
        reject(new Error('Terminal observation deadline'));
      }, maxWaitMs);
    })]);
  } catch {
    return { available: false, category: 'observation_unavailable' };
  } finally { closed = true; if (timer) clearTimeout(timer); }
}

/** A saved native turn observation is not live OS process custody. The same
 * server-verified main-agent binding that gates Goal and terminal tools also
 * gates this bounded projection; never return rollout content or private text. */
export async function readCurrentTaskForCaller(
  context: BuiltinToolContext | undefined,
  read: (threadId: string) => Promise<v2.Thread>,
  maxWaitMs = 3_000,
  terminalReaders?: TerminalReaders,
) {
  const threadId = context?.verifiedCallerThreadId;
  if (!threadId || !THREAD.test(threadId) || context?.threadId !== threadId ||
      context?.isSubagent || (context?.toolCallPath?.length ?? 0) > 0) {
    return { content: [{ type: 'text', text: JSON.stringify({ available: false,
      category: 'caller_unavailable' }) }], isError: true };
  }
  if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 1 || maxWaitMs > 3_000) {
    return { content: [{ type: 'text', text: JSON.stringify({ available: false,
      category: 'observation_unavailable' }) }], isError: true };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const thread = await Promise.race([read(threadId), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('observation deadline')), maxWaitMs);
    })]);
    if (timer) clearTimeout(timer);
    timer = undefined;
    // Metadata can advance to an active turn before the bounded saved-turn
    // page does. A completed page in that state is not a current-turn owner.
    const latestTurnStatus = thread.turns?.[thread.turns.length - 1]?.status;
    if ((thread.status?.type === 'active' && latestTurnStatus !== 'inProgress') ||
        (thread.status?.type === 'idle' && latestTurnStatus === 'inProgress')) {
      throw new Error('Current native turn not yet observed');
    }
    const projection = projectSupervisorTurn(thread, threadId);
    const terminal = terminalReaders && projection.turn ?
      await observeCurrentTerminal(threadId, projection.turn.id, terminalReaders, maxWaitMs) :
      { available: false, category: 'native_terminal_unavailable' };
    if (terminal.available) {
      // List/status are separate native reads. A successor turn can start
      // between the saved snapshot and the owner status response; the old
      // terminal must not then be presented as this thread's current task.
      const checked = await Promise.race([read(threadId), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('readback deadline')), maxWaitMs);
      })]);
      const latest = projectSupervisorTurn(checked, threadId);
      if (checked.status?.type !== thread.status?.type ||
          latest.turn?.id !== projection.turn?.id ||
          latest.turn?.status !== projection.turn?.status ||
          JSON.stringify(latest.command) !== JSON.stringify(projection.command)) {
        throw new Error('Current turn changed during terminal observation');
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify({ available: true,
      ...projection, terminal }) }] };
  } catch {
    // Timeout does not cancel native work or prove an absent task or command.
    return { content: [{ type: 'text', text: JSON.stringify({ available: false,
      category: 'observation_unavailable' }) }], isError: true };
  } finally { if (timer) clearTimeout(timer); }
}

export const currentTaskTool: BuiltinToolDefinition = {
  name: 'interpreter_task_current',
  description: 'Read this thread’s bounded saved turn and exact owner-bound native terminal status when available. Historical messages are labeled; saved command state is not live process status.',
  inputSchema: { type: 'object', properties: {}, required: [] },
  mode: 'read', mainAgentOnly: true, annotations: { readOnlyHint: true },
  handler: (_args, context) => readCurrentTaskForCaller(context,
    threadId => getCodexService().readSupervisorThreadSnapshot(threadId), 3_000, {
      list: threadId => getCodexService().listNativeTerminalOwners(threadId),
      status: owner => getCodexService().readNativeTerminalStatus(owner),
    }),
};
