import type { AgentWindowBindingSnapshot } from '../../../server/agentTabManager';
import type { OverlayRunningAgent } from '../shared/ipc.js';

const OVERLAY_INTERNAL_BLOCK_RE = /<overlay_[a-z0-9_]+>[\s\S]*?(?:<\/overlay_[a-z0-9_]+>|$)/gi;
const OVERLAY_REGION_MENTION_RE = /@\[(?:Target|Reference) region\]\((?:<[^>]*>|[^)]*)\)/gi;

export function sanitizeOverlayDashboardText(raw: string | null | undefined): string {
  if (!raw) {
    return '';
  }
  return raw
    .replace(OVERLAY_INTERNAL_BLOCK_RE, ' ')
    .replace(OVERLAY_REGION_MENTION_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const GENERIC_AGENT_LABEL_RE = /^(?:new agent|new thread|agent|chat|untitled)$/i;

function normalizeOverlayAgentLabel(raw: string): string {
  const cleaned = sanitizeOverlayDashboardText(raw);
  if (!cleaned || GENERIC_AGENT_LABEL_RE.test(cleaned)) {
    return '';
  }
  return cleaned;
}

export function buildOverlayRunningAgents(
  bindings: AgentWindowBindingSnapshot[],
): OverlayRunningAgent[] {
  return bindings
    .filter((binding) => binding.activity?.isRunning === true)
    .sort((left, right) => {
      const leftUpdatedAt = left.activity?.updatedAt ?? '';
      const rightUpdatedAt = right.activity?.updatedAt ?? '';
      return rightUpdatedAt.localeCompare(leftUpdatedAt) || left.agentId.localeCompare(right.agentId);
    })
    .map((binding) => {
      const activity = binding.activity;
      const rawLabel = activity?.label.trim() ?? '';
      const rawPreview = activity?.lastMessagePreview.trim() ?? '';
      const cleanedLabel = normalizeOverlayAgentLabel(rawLabel);
      const isGenericPlaceholder =
        rawLabel.length > 0 &&
        cleanedLabel.length === 0 &&
        GENERIC_AGENT_LABEL_RE.test(sanitizeOverlayDashboardText(rawLabel));
      const cleanedLatest = sanitizeOverlayDashboardText(rawPreview);
      if (isGenericPlaceholder && !cleanedLatest && (activity?.unreadCount ?? 0) === 0) {
        return null;
      }
      const label = cleanedLabel || (rawLabel ? (cleanedLatest || 'Overlay task') : binding.agentId);
      const latestAction = cleanedLatest || null;
      return {
        agentId: binding.agentId,
        threadId: binding.threadId ?? null,
        windowSessionKey: binding.windowSessionKey ?? null,
        workspacePath: binding.workspacePath ?? null,
        label,
        latestAction,
        unreadCount: activity?.unreadCount ?? 0,
        updatedAt: activity?.updatedAt ?? null,
      };
    })
    .filter((agent): agent is OverlayRunningAgent => agent !== null);
}
