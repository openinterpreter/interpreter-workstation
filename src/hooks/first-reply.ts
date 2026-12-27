import type { AgentModelConfig } from "../../shared/types/model";
import { detectLocalModelServerUrl, getLocalModelProviderRuntime } from "../../shared/types/provider";
import type { SseStreamEvent } from "@/lib/codex/event-mapper";
import { createInactivityWatchdog } from "@/utils/inactivityWatchdog";

export type FirstReplyIssue =
  | "unsent" | "pending" | "slow" | "stopping" | "stopFailed" | "unknown" | "empty";

export function isLocalChatModel(config: AgentModelConfig) {
  return config.provider === "local" ||
    getLocalModelProviderRuntime(config.codexProfileId) !== null ||
    detectLocalModelServerUrl(config.baseURL) !== null;
}

// This is a renderer wait budget, never a deadline for native work. There is
// no model-loaded notification on this stream. Allow extra cold-start time.
export function watchFirstReply(
  localModel: boolean,
  flush: () => void,
  onTimeout: () => void,
  onProgress: () => void,
) {
  let revision = 0;
  const timer = createInactivityWatchdog(localModel ? 120_000 : 60_000, () => {
    // A throttled animation frame may hold an answer or new activity.
    const before = revision;
    flush();
    if (revision === before) onTimeout();
  });
  const activeTools = new Set<string>();
  const finishedTools = new Set<string>();
  const lastProgress = new Map<string, string>();
  let approval = false;
  let answered = false;

  function changed(key: string, value: string) {
    if (!value.trim() || lastProgress.get(key) === value) return false;
    lastProgress.set(key, value);
    return true;
  }

  function progress() {
    revision++;
    timer.clear();
    onProgress();
    if (!answered && !approval && !activeTools.size) timer.poke();
  }

  timer.poke();
  return {
    clear: timer.clear,
    get answered() { return answered; },
    setApproval(pending: boolean) {
      if (approval === pending || answered) return;
      approval = pending;
      progress();
    },
    observe(event: SseStreamEvent) {
      if (answered) return;
      switch (event.event) {
        case "delta":
        case "final":
          if (!event.payload.text.trim()) return;
          answered = true;
          break;
        case "tool": {
          const { item, phase } = event.payload;
          // Reasoning and plans are also transported as tools. A lone
          // reasoning start is not evidence of an indefinitely running job.
          if (item.type === "reasoning" || item.type === "plan") return;
          if (!["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall",
            "collabAgentToolCall", "webSearch", "sleep", "imageGeneration"].includes(item.type)) return;
          if (!item.id?.trim() || finishedTools.has(item.id)) return;
          if (phase === "started" && (!("status" in item) || item.status === "inProgress")) {
            if (activeTools.has(item.id)) return;
            activeTools.add(item.id);
          } else {
            activeTools.delete(item.id);
            finishedTools.add(item.id);
          }
          break;
        }
        case "toolDelta":
          if (!changed("output:" + event.payload.itemId, event.payload.text)) return;
          break;
        case "toolInput":
          if (!changed("input:" + event.payload.itemId, event.payload.input)) return;
          break;
        case "terminalInteraction":
          if (!changed("stdin:" + event.payload.itemId, event.payload.stdin)) return;
          break;
        case "planUpdated":
          if (!event.payload.plan.length || !changed("plan", JSON.stringify(event.payload.plan))) return;
          break;
        default:
          // Thread/turn receipts, retries and user echoes aren't answers.
          return;
      }
      progress();
    },
  };
}
