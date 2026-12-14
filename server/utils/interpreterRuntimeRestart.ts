import { approvalManager } from '../approvalManager';
import { broadcastEvent } from '../handlers/broadcast';
import { IPC_CHANNELS } from '../../electron/ipc/registry';
import { getRunningAgentCount } from './runningAgentRegistry';

export type InterpreterRuntimeRestartOutcome = {
  restartRequested: boolean;
  restartPerformed: boolean;
  restartDeclined: boolean;
  stoppedAgentCount?: number;
  restartBlockReason?: 'active_work' | 'native_custody_unavailable';
};

export async function requestInterpreterRuntimeRestart(params: {
  approvalToolName: string;
  approvalServerId: string;
  message: string;
  context?: Record<string, unknown>;
  toolCallId?: string;
  agentId?: string;
  timeoutMs?: number;
}): Promise<InterpreterRuntimeRestartOutcome> {
  const approved = await approvalManager.createApproval(
    params.approvalToolName,
    params.approvalServerId,
    {
      ...params.context,
      message: params.message,
      runtimeRestart: true,
      runtimeRestartNotice: 'Restart requires safe native custody and will not stop active conversations.',
    },
    params.timeoutMs ?? 30000,
    params.toolCallId,
    params.agentId,
  );

  if (!approved) {
    return {
      restartRequested: true,
      restartPerformed: false,
      restartDeclined: true,
    };
  }

  const { tryRestartCodexRuntimeWithoutNativeCustody } = await import('../../src/lib/codex/service');
  // Check after the approval and import, with no async boundary before reset.
  const restartBlockReason = getRunningAgentCount() > 0 ? 'active_work'
    : tryRestartCodexRuntimeWithoutNativeCustody() ? undefined : 'native_custody_unavailable';
  if (restartBlockReason) {
    return { restartRequested: true, restartPerformed: false, restartDeclined: false, restartBlockReason };
  }

  broadcastEvent(IPC_CHANNELS.RUNTIME_RESTARTED, {
    restartedAt: Date.now(),
    stoppedAgentCount: 0,
  });

  return {
    restartRequested: true,
    restartPerformed: true,
    restartDeclined: false,
    stoppedAgentCount: 0,
  };
}
