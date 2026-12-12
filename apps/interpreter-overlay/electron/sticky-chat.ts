import type { Bounds, OverlayStickyChatMessage } from "../shared/ipc.js";
import type { WindowInfo } from "../runtime/infra/window-tracker.js";
import { sanitizeOverlayDashboardText } from "./agent-dashboard.js";

const OVERLAY_INTERNAL_CONTINUATION_RE =
  /^The live Interpreter Overlay session is still attached\b/i;

function stripStickyOverlayScaffolding(source: string): string {
  return source
    .replace(/<(overlay_[a-z0-9_]+)(?:\s[^>]*)?>[\s\S]*?(?:<\/\1>|$)/gi, " ")
    .replace(/<window(?:\s[^>]*)?>[\s\S]*?(?:<\/window>|$)/gi, " ")
    .replace(/<fast_path_handoff(?:\s[^>]*)?>[\s\S]*?(?:<\/fast_path_handoff>|$)/gi, " ")
    .replace(/<target_window_closed(?:\s[^>]*)?>[\s\S]*?(?:<\/target_window_closed>|$)/gi, " ")
    .replace(/<\/?user_request>/gi, " ");
}

function cleanStickyMessageText(raw: string): string {
  if (!raw) {
    return "";
  }
  const userRequestMatch = raw.match(/<user_request>\s*([\s\S]*?)\s*<\/user_request>/i);
  const extracted = userRequestMatch ? userRequestMatch[1] : raw;
  return sanitizeOverlayDashboardText(stripStickyOverlayScaffolding(extracted));
}

export function extractStickyChatMessages(turns: unknown[]): OverlayStickyChatMessage[] {
  const messages: OverlayStickyChatMessage[] = [];
  if (!Array.isArray(turns)) {
    return messages;
  }

  for (const turn of turns as Array<{
    id?: string;
    status?: string;
    items?: Array<{
      id?: string;
      type?: string;
      text?: string;
      content?: Array<{ type?: string; text?: string }>;
    }>;
  }>) {
    const items = Array.isArray(turn?.items) ? turn.items : [];
    const turnInProgress = turn?.status === "inProgress";

    for (const item of items) {
      if (!item || typeof item !== "object") {
        continue;
      }

      if (item.type === "userMessage") {
        const rawText = Array.isArray(item.content)
          ? item.content
              .filter((part) => part?.type === "text" && typeof part.text === "string")
              .map((part) => part.text ?? "")
              .join("\n")
          : "";
        if (OVERLAY_INTERNAL_CONTINUATION_RE.test(rawText.trim())) {
          continue;
        }
        const text = cleanStickyMessageText(rawText);
        if (text) {
          messages.push({
            id: item.id || `user-${messages.length}`,
            role: "user",
            text,
          });
        }
        continue;
      }

      if (item.type === "agentMessage" && typeof item.text === "string") {
        const text = cleanStickyMessageText(item.text);
        if (text) {
          messages.push({
            id: item.id || `assistant-${messages.length}`,
            role: "assistant",
            text,
            streaming: turnInProgress,
          });
        }
      }
    }
  }

  return messages;
}

export async function detectSingleWindowForBounds(
  scopeBounds: Bounds | null,
  sampleWindowAtPoint: (x: number, y: number) => Promise<WindowInfo | null>,
): Promise<{ pinnedToWindow: boolean; target: WindowInfo | null }> {
  if (!scopeBounds || scopeBounds.width < 4 || scopeBounds.height < 4) {
    return { pinnedToWindow: false, target: null };
  }

  const insetX = Math.min(24, Math.max(4, Math.round(scopeBounds.width * 0.15)));
  const insetY = Math.min(24, Math.max(4, Math.round(scopeBounds.height * 0.15)));
  const samplePoints = [
    { x: Math.round(scopeBounds.x + scopeBounds.width / 2), y: Math.round(scopeBounds.y + scopeBounds.height / 2) },
    { x: Math.round(scopeBounds.x + insetX), y: Math.round(scopeBounds.y + insetY) },
    { x: Math.round(scopeBounds.x + scopeBounds.width - insetX), y: Math.round(scopeBounds.y + insetY) },
    { x: Math.round(scopeBounds.x + insetX), y: Math.round(scopeBounds.y + scopeBounds.height - insetY) },
    { x: Math.round(scopeBounds.x + scopeBounds.width - insetX), y: Math.round(scopeBounds.y + scopeBounds.height - insetY) },
  ];

  const hits: WindowInfo[] = [];
  for (const pt of samplePoints) {
    try {
      const win = await sampleWindowAtPoint(pt.x, pt.y);
      if (win) {
        hits.push(win);
      }
    } catch {
      // Ignore individual sample failures.
    }
  }

  if (hits.length === 0) {
    return { pinnedToWindow: false, target: null };
  }

  const primary = hits[0]!;
  const allSameWindow = hits.every((hit) => hit.cgWindowId === primary.cgWindowId);
  if (!allSameWindow) {
    return { pinnedToWindow: false, target: null };
  }

  return { pinnedToWindow: true, target: primary };
}

export function computeFallbackStickyAnchorBounds(workArea: Bounds | null): Bounds {
  const area = workArea ?? { x: 0, y: 0, width: 1280, height: 760 };
  const width = Math.min(560, Math.max(280, area.width - 64));
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + area.height - 96),
    width,
    height: 12,
  };
}
