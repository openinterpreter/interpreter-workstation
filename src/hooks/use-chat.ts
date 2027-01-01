"use client";

import { watchFirstReply, type FirstReplyIssue } from "./first-reply";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  StreamImageAttachment,
  StreamSkillReference,
  StreamRequestBody,
} from "@/lib/codex/api-types";
import { getApiUrl, runtime } from "@/ipc";
import {
  clearLiveToolCallsForIds,
  setLiveToolCall,
} from "@/stores/liveItemsStore";
import { playSound } from "@/utils/sounds";
import {
  applyMarketingDemoScenario,
  buildMarketingDemoAssistantReply,
  createMarketingDemoThread,
  getMarketingDemoScenario,
  getMarketingDemoTranscript,
  isMarketingDemoMode,
  saveMarketingDemoTranscript,
  type MarketingDemoScenarioDefinition,
  type MarketingDemoToolCallDescriptor,
  type MarketingDemoTranscriptMessage,
} from "../demo/marketingDemo";
import {
  trackMessageSent,
  trackResponseReceived,
  trackResponseError,
  trackResponseStopped,
  trackFirstSuccessfulInteraction,
  trackAgentTurnCompleted,
  trackToolCalled,
  trackToolCompleted,
  trackToolFailed,
  type AgentTurnEndReason,
} from "@/utils/telemetry";
import { setActiveProfile } from "@/utils/telemetryContext";
import { tr } from "@/i18n";
import { classifyToolOutcome } from "@/lib/codex/errors";
import { parseToolName } from "../../shared/utils/mcpToolName";
import type { SseStreamEvent } from "@/lib/codex/event-mapper";
import type { BrowserProjectSession } from "@/browser-project/host";
import { CLIENT_METHOD } from "@/lib/codex/protocol";
import { isThreadReadResponse } from "@/lib/codex/thread-history-guards";
import { mapThreadToChatMessages } from "@/lib/codex/thread-history-mapper";
import type { v2 } from "../../server/handlers/codex-generated-types/index";
import {
  applyChatEvent,
  createInitialChatState,
  settleMessageToolCalls,
  type ChatState,
} from "./use-chat-reducer";
import { logUserVisibleError } from "@/utils/userVisibleErrorLog";
import type { MessageSendSource } from "../../shared/types/messageSendSource";
import { extractSkillMentionsFromText } from "../../shared/utils/skillMentions";
import { stripWorkstationContext } from "../../shared/utils/formatWorkstationContext";

export type ToolCallInfo = {
  id: string;
  type: v2.ThreadItem["type"];
  label: string;
  state: "loading" | "complete" | "error";
  item?: v2.ThreadItem;
  startedAt?: number;
  completedAt?: number;
  processId?: string | null;
  backgroundState?: "waiting" | "interacted";
  backgroundInput?: string;
  details?: string;
  output?: string;
  verb?: { active: string; past: string };
  target?: string;
  filePath?: string;
  sourceInput?: string;
  sourceToolName?: string;
  reasoningSummaryIndex?: number;
};

export type ChatMessagePart =
  | { kind: "text"; content: string }
  | { kind: "tool-call"; toolCall: ToolCallInfo };

const RUNTIME_RESTART_CONTINUE_MESSAGE =
  "Continue the previous task now that Interpreter restarted. Continue from where you left off and verify the MCP/tool changes are available.";
const RUNTIME_RESTART_CONTINUATION_STORAGE_PREFIX =
  "interpreter.runtimeRestartContinuation:";

type RuntimeRestartContinuationStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
>;

export function textContent(msg: { parts: ChatMessagePart[] }): string {
  return msg.parts
    .filter(
      (p): p is Extract<ChatMessagePart, { kind: "text" }> => p.kind === "text",
    )
    .map((p) => p.content)
    .join("");
}

function isRuntimeRestartContinuationText(text: string): boolean {
  return text.trim() === RUNTIME_RESTART_CONTINUE_MESSAGE;
}

export function runtimeRestartContinuationStorageKey(threadId: string): string {
  return `${RUNTIME_RESTART_CONTINUATION_STORAGE_PREFIX}${threadId}`;
}

function getRuntimeRestartContinuationStorage(): RuntimeRestartContinuationStorage | null {
  if (typeof window === "undefined") {
    return null;
  }
  return window.sessionStorage;
}

async function requestBackgroundProcessStopForThread(
  threadId: string | null | undefined,
): Promise<void> {
  if (!threadId) {
    return;
  }

  const stopUrl = await getApiUrl("/api/agent/chat/background/stop");
  const response = await fetch(stopUrl, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId }),
  });

  if (!response.ok) {
    const message = await response.text();
    if (!message.includes("thread not found")) {
      throw new Error("Failed to stop background processes.");
    }
  }
}

export function rememberRuntimeRestartContinuation(
  threadId: string | null | undefined,
  storage: RuntimeRestartContinuationStorage | null = getRuntimeRestartContinuationStorage(),
): void {
  if (!threadId || !storage) {
    return;
  }
  storage.setItem(
    runtimeRestartContinuationStorageKey(threadId),
    String(Date.now()),
  );
}

export function hasRuntimeRestartContinuation(
  threadId: string | null | undefined,
  storage: RuntimeRestartContinuationStorage | null = getRuntimeRestartContinuationStorage(),
): boolean {
  if (!threadId || !storage) {
    return false;
  }
  return (
    storage.getItem(runtimeRestartContinuationStorageKey(threadId)) !== null
  );
}

export function forgetRuntimeRestartContinuation(
  threadId: string | null | undefined,
  storage: RuntimeRestartContinuationStorage | null = getRuntimeRestartContinuationStorage(),
): void {
  if (!threadId || !storage) {
    return;
  }
  storage.removeItem(runtimeRestartContinuationStorageKey(threadId));
}

export function isHiddenRuntimeContinuationMessage(message: {
  role: string;
  parts: ChatMessagePart[];
}): boolean {
  return (
    message.role === "user" &&
    isRuntimeRestartContinuationText(textContent(message))
  );
}

export function msgToolCalls(msg: {
  parts: ChatMessagePart[];
}): ToolCallInfo[] {
  return msg.parts
    .filter(
      (p): p is Extract<ChatMessagePart, { kind: "tool-call" }> =>
        p.kind === "tool-call",
    )
    .map((p) => p.toolCall);
}

export function hasToolCalls(msg: { parts: ChatMessagePart[] }): boolean {
  return msg.parts.some((p) => p.kind === "tool-call");
}

function logChatError(
  message: string,
  options?: {
    details?: string | null;
    endpointBaseUrl?: string | null;
    model?: string | null;
    profileId?: string | null;
    threadId?: string | null;
    turnId?: string | null;
  },
): void {
  logUserVisibleError("chat", {
    message,
    details: options?.details ?? null,
    endpointBaseUrl: options?.endpointBaseUrl ?? null,
    model: options?.model ?? null,
    profileId: options?.profileId ?? null,
    threadId: options?.threadId ?? null,
    turnId: options?.turnId ?? null,
  });
}

function getActiveTurnIdForErrorLogging(
  state: ChatState,
  draft: ChatMessage | null,
): string | null {
  return draft?.serverMessageId ?? state.draft?.serverMessageId ?? null;
}

export function draftHasVisibleContent(draft: ChatMessage | null): boolean {
  if (!draft) return false;
  if (textContent(draft).trim().length > 0) return true;
  if (draft.parts.some((p) => p.kind === "tool-call")) return true;
  return false;
}

export function finalizeVisibleDraftMessage(
  draft: ChatMessage | null,
): ChatMessage | null {
  if (!draft || !draftHasVisibleContent(draft)) {
    return null;
  }
  return settleMessageToolCalls(draft);
}

export function appendVisibleDraftMessage(
  messages: ChatMessage[],
  draft: ChatMessage | null,
): ChatMessage[] {
  const finalDraft = finalizeVisibleDraftMessage(draft);
  if (!finalDraft) {
    return messages;
  }
  if (messages.some((message) => message.id === finalDraft.id)) {
    return messages;
  }
  return [...messages, finalDraft];
}

function clearBackgroundToolCall(toolCall: ToolCallInfo): ToolCallInfo {
  if (toolCall.type !== "commandExecution") {
    return toolCall;
  }

  const item =
    toolCall.item?.type === "commandExecution"
      ? { ...toolCall.item, processId: null }
      : toolCall.item;

  return {
    ...toolCall,
    item,
    processId: null,
    backgroundState: undefined,
    backgroundInput: undefined,
  };
}

function stopBackgroundToolCall(toolCall: ToolCallInfo): ToolCallInfo {
  if (toolCall.type !== "commandExecution") {
    return toolCall;
  }

  const cleared = clearBackgroundToolCall(toolCall);
  const item =
    cleared.item?.type === "commandExecution"
      ? {
          ...cleared.item,
          processId: null,
          status: "completed" as const,
        }
      : cleared.item;

  return {
    ...cleared,
    item,
    state: cleared.state === "loading" ? "complete" : cleared.state,
  };
}

export function clearBackgroundProcessesFromMessage(
  message: ChatMessage,
): ChatMessage {
  return clearBackgroundProcessesFromMessageByProcessIds(message);
}

export function clearBackgroundProcessesFromMessageByProcessIds(
  message: ChatMessage,
  processIds?: ReadonlySet<string>,
): ChatMessage {
  if (message.role !== "assistant") {
    return message;
  }

  return {
    ...message,
    parts: message.parts.map((part) => {
      if (part.kind !== "tool-call") {
        return part;
      }

      if (processIds && part.toolCall.type === "commandExecution") {
        const processId =
          typeof part.toolCall.processId === "string"
            ? part.toolCall.processId
            : part.toolCall.item?.type === "commandExecution"
              ? part.toolCall.item.processId
              : null;

        if (!processId || !processIds.has(processId)) {
          return part;
        }
      }

      return {
        kind: "tool-call" as const,
        toolCall: clearBackgroundToolCall(part.toolCall),
      };
    }),
  };
}

function stopToolCallItem(item: NonNullable<ToolCallInfo["item"]>): NonNullable<ToolCallInfo["item"]> {
  const next = { ...item } as NonNullable<ToolCallInfo["item"]> & {
    status?: string;
    processId?: string | null;
  };

  if (next.status === "inProgress") {
    next.status = "completed";
  }

  if (next.type === "commandExecution") {
    next.processId = null;
  }

  return next;
}

function stopLoadingToolCall(toolCall: ToolCallInfo): ToolCallInfo {
  if (toolCall.state !== "loading") {
    return toolCall;
  }

  if (toolCall.type === "commandExecution") {
    return stopBackgroundToolCall({
      ...toolCall,
      item: toolCall.item ? stopToolCallItem(toolCall.item) : toolCall.item,
    });
  }

  return {
    ...toolCall,
    item: toolCall.item ? stopToolCallItem(toolCall.item) : toolCall.item,
    state: "complete",
  };
}

export function stopLoadingToolCallsInMessage(message: ChatMessage): ChatMessage {
  if (message.role !== "assistant") {
    return message;
  }

  let changed = false;
  const parts = message.parts.map((part) => {
    if (part.kind !== "tool-call" || part.toolCall.state !== "loading") {
      return part;
    }

    changed = true;
    return {
      kind: "tool-call" as const,
      toolCall: stopLoadingToolCall(part.toolCall),
    };
  });

  if (!changed) {
    return message;
  }

  return {
    ...message,
    parts,
  };
}

function stopBackgroundToolCallsInMessage(
  message: ChatMessage,
  toolCallIds?: ReadonlySet<string>,
): ChatMessage {
  if (message.role !== "assistant") {
    return message;
  }

  return {
    ...message,
    parts: message.parts.map((part) => {
      if (
        part.kind !== "tool-call" ||
        part.toolCall.type !== "commandExecution"
      ) {
        return part;
      }

      if (toolCallIds && !toolCallIds.has(part.toolCall.id)) {
        return part;
      }

      return {
        kind: "tool-call" as const,
        toolCall: stopBackgroundToolCall(part.toolCall),
      };
    }),
  };
}

// NOTE(victor): Decides whether the final-event text should replace the
// draft's content.  Returns false when the final belongs to a different
// agentMessage item (already committed in a previous split).
export function shouldApplyFinalText(
  finalItemId: string | undefined,
  draftAgentMessageId: string | null,
  draftContent: string,
): boolean {
  if (draftContent.trim()) return false;
  if (
    finalItemId &&
    draftAgentMessageId != null &&
    draftAgentMessageId !== finalItemId
  )
    return false;
  return true;
}

// NOTE(victor): Extracted from handleParsedEvent so reasoning dedup is testable.
export function resolveToolCallIndex(
  existing: ToolCallInfo[],
  itemId: string,
  itemType: string,
): number {
  let idx = existing.findIndex((t) => t.id === itemId);
  if (idx < 0 && itemType === "reasoning") {
    idx = existing.findIndex(
      (t) => t.type === "reasoning" && t.state === "loading",
    );
  }
  return idx;
}

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  parts: ChatMessagePart[];
  serverMessageId?: string;
  /** Exact outbound text while an optimistic user row awaits its server echo. */
  pendingServerEchoText?: string;
  attachments?: StreamImageAttachment[];
};

export type SendMessageOverrides = {
  beforeSubmit?: () => Promise<string | null>;
  workspacePath?: string | null;
  attachments?: StreamImageAttachment[];
  messageSource?: MessageSendSource | null;
  hideUserMessage?: boolean;
};

export type PlanChecklistState = {
  threadId: string;
  turnId: string;
  explanation: string | null;
  steps: Array<{
    step: string;
    status: v2.TurnPlanStepStatus;
  }>;
};

function createTextChatMessage(
  role: "user" | "assistant",
  text: string,
  id: string = crypto.randomUUID(),
): ChatMessage {
  return {
    id,
    role,
    parts: [{ kind: "text", content: text }],
    attachments: [],
  };
}

function marketingDemoTranscriptToChatMessages(
  transcript: MarketingDemoTranscriptMessage[],
): ChatMessage[] {
  return transcript.map((message) => {
    if (!message.parts?.length) {
      return createTextChatMessage(message.role, message.text, message.id);
    }

    return {
      id: message.id,
      role: message.role,
      parts: message.parts.map(
        (part): ChatMessagePart =>
          part.kind === "text"
            ? { kind: "text", content: part.content }
            : {
                kind: "tool-call",
                toolCall: {
                  id: part.toolCall.id,
                  type: part.toolCall.type as ToolCallInfo["type"],
                  label: part.toolCall.label,
                  state: part.toolCall.state,
                  details: part.toolCall.details,
                  output: part.toolCall.output,
                  filePath: part.toolCall.filePath,
                  target: part.toolCall.target,
                },
              },
      ),
    };
  });
}

export function createMarketingDemoTranscriptMessage(
  message: ChatMessage,
): MarketingDemoTranscriptMessage {
  return {
    id: message.id,
    role: message.role,
    text: textContent(message),
    parts: message.parts.map((part) =>
      part.kind === "text"
        ? { kind: "text" as const, content: part.content }
        : {
            kind: "tool-call" as const,
            toolCall: {
              id: part.toolCall.id,
              type: part.toolCall.type,
              label: part.toolCall.label,
              state: part.toolCall.state,
              details: part.toolCall.details,
              output: part.toolCall.output,
              filePath: part.toolCall.filePath,
              target: part.toolCall.target,
            },
          },
    ),
  };
}

function createMarketingDemoToolCallInfo(
  toolCall: MarketingDemoToolCallDescriptor,
  messageId: string,
  state: ToolCallInfo["state"],
): ToolCallInfo {
  return {
    id: `${messageId}-${toolCall.id}`,
    type: toolCall.type,
    label: toolCall.label,
    state,
    details: toolCall.details,
    output: toolCall.output,
    filePath: toolCall.filePath,
    target: toolCall.target,
  };
}

function createMarketingDemoReasoningToolCall(
  messageId: string,
  label: string,
  state: ToolCallInfo["state"],
): ToolCallInfo {
  return {
    id: `${messageId}-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    type: "reasoning",
    label,
    state,
  };
}

function createMarketingDemoReasoningDraft(
  messageId: string,
  label: string,
  state: ToolCallInfo["state"] = "loading",
): ChatMessage {
  return {
    id: messageId,
    role: "assistant",
    parts: [
      {
        kind: "tool-call",
        toolCall: createMarketingDemoReasoningToolCall(messageId, label, state),
      },
    ],
  };
}

function createMarketingDemoScenarioMessage(params: {
  messageId: string;
  scenario: MarketingDemoScenarioDefinition;
  activeToolCallIndex?: number;
  includeFinalText?: boolean;
  includeReasoningLabel?: string | null;
}): ChatMessage {
  const parts: ChatMessagePart[] = [];
  if (params.includeReasoningLabel) {
    parts.push({
      kind: "tool-call",
      toolCall: createMarketingDemoReasoningToolCall(
        params.messageId,
        params.includeReasoningLabel,
        params.includeFinalText ? "complete" : "loading",
      ),
    });
  }

  const maxToolIndex = params.includeFinalText
    ? params.scenario.toolCalls.length - 1
    : (params.activeToolCallIndex ?? -1);
  const visibleToolCalls =
    maxToolIndex >= 0
      ? params.scenario.toolCalls.slice(0, maxToolIndex + 1)
      : [];
  parts.push(
    ...visibleToolCalls.map((toolCall, index) => ({
      kind: "tool-call" as const,
      toolCall: createMarketingDemoToolCallInfo(
        toolCall,
        params.messageId,
        params.includeFinalText || index < maxToolIndex
          ? "complete"
          : "loading",
      ),
    })),
  );

  if (params.includeFinalText) {
    parts.push({
      kind: "text",
      content: params.scenario.replyText,
    });
  }

  return {
    id: params.messageId,
    role: "assistant",
    parts,
  };
}

function splitMarketingDemoReplyIntoChunks(text: string): string[] {
  if (text.length <= 18) {
    return [text];
  }

  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const targetEnd = Math.min(text.length, cursor + 22);
    const nextWhitespace = text.lastIndexOf(" ", targetEnd);
    const end = nextWhitespace > cursor + 8 ? nextWhitespace : targetEnd;
    chunks.push(text.slice(cursor, end));
    cursor = end;
  }

  return chunks.filter((chunk) => chunk.length > 0);
}

function toolCallInfoEqual(a: ToolCallInfo, b: ToolCallInfo): boolean {
  return (
    a.id === b.id &&
    a.type === b.type &&
    a.label === b.label &&
    a.state === b.state &&
    a.details === b.details &&
    a.output === b.output &&
    a.target === b.target &&
    a.filePath === b.filePath &&
    a.sourceInput === b.sourceInput &&
    a.sourceToolName === b.sourceToolName &&
    a.reasoningSummaryIndex === b.reasoningSummaryIndex &&
    a.verb?.active === b.verb?.active &&
    a.verb?.past === b.verb?.past
  );
}

function chatMessagePartsEqual(
  a: ChatMessagePart[],
  b: ChatMessagePart[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }

  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]!;
    const right = b[index]!;
    if (left.kind !== right.kind) {
      return false;
    }
    if (left.kind === "text" && right.kind === "text") {
      if (left.content !== right.content) {
        return false;
      }
      continue;
    }
    if (left.kind === "tool-call" && right.kind === "tool-call") {
      if (!toolCallInfoEqual(left.toolCall, right.toolCall)) {
        return false;
      }
    }
  }

  return true;
}

function chatMessagesEqual(a: ChatMessage, b: ChatMessage): boolean {
  return (
    a.id === b.id &&
    a.role === b.role &&
    a.serverMessageId === b.serverMessageId &&
    JSON.stringify(a.attachments ?? []) ===
      JSON.stringify(b.attachments ?? []) &&
    chatMessagePartsEqual(a.parts, b.parts)
  );
}

export function mergeCommittedAssistantMessages(
  timelineMessages: ChatMessage[],
  committedAssistantMessages: ChatMessage[],
): ChatMessage[] {
  if (committedAssistantMessages.length === 0) {
    return timelineMessages;
  }

  const committedById = new Map(
    committedAssistantMessages.map((message) => [message.id, message]),
  );
  let changed = false;

  const nextTimeline = timelineMessages.map((message) => {
    const committed = committedById.get(message.id);
    if (!committed) {
      return message;
    }
    if (chatMessagesEqual(message, committed)) {
      return message;
    }
    changed = true;
    return { ...committed };
  });

  const existingIds = new Set(nextTimeline.map((message) => message.id));
  const appendedMessages = committedAssistantMessages
    .filter((message) => !existingIds.has(message.id))
    .map((message) => ({ ...message }));

  if (appendedMessages.length === 0) {
    return changed ? nextTimeline : timelineMessages;
  }

  return [...(changed ? nextTimeline : timelineMessages), ...appendedMessages];
}

export type UseChatReturn = {
  firstReplyIssue: FirstReplyIssue | null;
  retryUnsent?: () => void;
  stopWaiting: () => void;
  messages: ChatMessage[];
  streamingMessage: ChatMessage | null;
  planChecklist: PlanChecklistState | null;
  historyLoaded: boolean;
  hasOlderHistory: boolean;
  loadingOlderHistory: boolean;
  loadOlderHistory: () => Promise<void>;
  isStreaming: boolean;
  error: string | null;
  errorDetails: string | null;
  errorEndpointBaseUrl: string | null;
  retrying: string | null;
  input: string;
  setInput: (value: string) => void;
  showError: (
    message: string,
    options?: { details?: string | null; endpointBaseUrl?: string | null },
  ) => void;
  sendMessage: (
    messageOverride?: string,
    overrides?: SendMessageOverrides,
  ) => void;
  stopGeneration: () => void;
  stopBackgroundProcess: (toolCallIds?: string[]) => Promise<void>;
  threadId: string | null;
  /** In-progress turn seen in the thread's saved history, including one this
   * client did not start; null while the thread is not active. */
  observedActiveTurnId: string | null;
};

export type UseChatOptions = {
  localModel?: boolean;
  waitingForApproval?: boolean;
  /** Optional browser-local implementation of the existing app-server SSE contract. */
  browserSession?: BrowserProjectSession;
  agentId: string;
  callerToken: string;
  model?: string;
  codexProfileId?: string;
  customEndpoint?: string;
  customApiKey?: string;
  reasoningEffort?: import("../../shared/types/reasoning").ReasoningEffort;
  initialThreadId?: string;
  workspacePath?: string | null;
  system?: string;
  onCommittedUserMessage?: (message: {
    itemId: string;
    text: string;
  }) => boolean;
};

type ThreadHistoryPageMetadata = {
  nextCursor: string | null;
  hasMore: boolean;
};

function readThreadHistoryPageMetadata(value: unknown): ThreadHistoryPageMetadata {
  if (typeof value !== 'object' || value === null) {
    return { nextCursor: null, hasMore: false };
  }
  const page = (value as { historyPage?: unknown }).historyPage;
  if (typeof page !== 'object' || page === null) {
    return { nextCursor: null, hasMore: false };
  }
  const nextCursor = (page as { nextCursor?: unknown }).nextCursor;
  const hasMore = (page as { hasMore?: unknown }).hasMore;
  return {
    nextCursor: typeof nextCursor === 'string' ? nextCursor : null,
    hasMore: hasMore === true,
  };
}

/** The newest in-progress turn of a thread read, if any. Lets this client
 * steer a turn that another client or a wake source started. */
export function findInProgressTurnId(thread: {
  turns: ReadonlyArray<{ id?: unknown; status?: unknown }>;
}): string | null {
  for (let index = thread.turns.length - 1; index >= 0; index -= 1) {
    const turn = thread.turns[index];
    if (turn?.status === 'inProgress' && typeof turn.id === 'string' && turn.id) {
      return turn.id;
    }
  }
  return null;
}

/** Turns read by one reconnect refresh: the newest two. */
export const REFRESH_NEWEST_TURNS = 2;
/** Ordinary history page size, also used to page back over a gap. */
export const HISTORY_PAGE_TURNS = 24;
/** Most older pages one refresh reads to reach turns already shown. */
export const MAX_GAP_RECONCILE_PAGES = 4;

/** Turn ids already represented in the view. Assistant messages carry their
 * turn id; `loaded` adds turns read from history that had no assistant row. */
export function collectKnownTurnIds(
  messages: ReadonlyArray<ChatMessage>,
  loaded: Iterable<string> = [],
): Set<string> {
  const known = new Set(loaded);
  for (const message of messages) {
    if (message.serverMessageId) known.add(message.serverMessageId);
  }
  return known;
}

/** Whether a fetched page reaches turns already shown, so merging it leaves
 * no hole. Nothing shown yet, or an empty page, trivially connects. */
export function historyPageConnects(
  turns: ReadonlyArray<{ id: string }>,
  known: ReadonlySet<string>,
): boolean {
  return known.size === 0 || turns.length === 0 || turns.some((turn) => known.has(turn.id));
}

/**
 * Join pages read newest first (each oldest first) into one ascending run of
 * turns, and drop the turns before the oldest one already shown: those are
 * older than the shown window and stay reachable through older history.
 * A turn repeated across pages keeps its position and its newest content.
 */
export function joinReconciledPages<T extends { id: string }>(
  pagesNewestFirst: ReadonlyArray<ReadonlyArray<T>>,
  known: ReadonlySet<string>,
): T[] {
  const ordered: T[] = [];
  const indexById = new Map<string, number>();
  for (let page = pagesNewestFirst.length - 1; page >= 0; page -= 1) {
    for (const turn of pagesNewestFirst[page]!) {
      const existing = indexById.get(turn.id);
      if (existing === undefined) {
        indexById.set(turn.id, ordered.length);
        ordered.push(turn);
      } else {
        ordered[existing] = turn;
      }
    }
  }
  if (known.size === 0) return ordered;
  const firstKnown = ordered.findIndex((turn) => known.has(turn.id));
  return firstKnown < 0 ? ordered : ordered.slice(firstKnown);
}

export function mergeChatHistory(
  current: ChatMessage[],
  incoming: ChatMessage[],
  direction: 'older' | 'newer',
): ChatMessage[] {
  const incomingById = new Map(incoming.map((message) => [message.id, message]));
  const consumedIncomingIds = new Set<string>();
  // A newer page covers only the latest turns. Messages up to the last one
  // from a turn outside that page are older history: they may be updated by
  // exact ID, but never matched or dropped by content, so a repeated short
  // message ("continue") in older history is not mistaken for a new one.
  const incomingTurnIds = new Set(incoming.flatMap((message) => (
    message.serverMessageId ? [message.serverMessageId] : []
  )));
  let olderHistoryEnd = -1;
  if (direction === 'newer') {
    for (let index = current.length - 1; index >= 0; index -= 1) {
      const turnId = current[index]?.serverMessageId;
      if (turnId && !incomingTurnIds.has(turnId)) {
        olderHistoryEnd = index;
        break;
      }
    }
  }
  const updatedCurrent = current.flatMap((message, index) => {
    const matchingId = incomingById.get(message.id);
    if (matchingId) {
      if (consumedIncomingIds.has(matchingId.id)) {
        return [];
      }
      consumedIncomingIds.add(matchingId.id);
      return [matchingId];
    }

    if (
      direction === 'newer'
      && message.role === 'user'
      && message.pendingServerEchoText
    ) {
      const visibleText = textContent(message);
      const matchingEcho = incoming.find((candidate) => {
        if (
          candidate.role !== 'user'
          || consumedIncomingIds.has(candidate.id)
        ) {
          return false;
        }
        const incomingText = textContent(candidate);
        return incomingText === message.pendingServerEchoText
          || incomingText === visibleText;
      });
      if (matchingEcho) {
        consumedIncomingIds.add(matchingEcho.id);
        return [{
          ...matchingEcho,
          ...(message.attachments ? { attachments: message.attachments } : {}),
        }];
      }
    }

    if (direction === 'newer' && index > olderHistoryEnd) {
      const matchingContent = incoming.find((candidate) => (
        !consumedIncomingIds.has(candidate.id)
        && candidate.role === message.role
        && textContent(candidate) === textContent(message)
        && msgToolCalls(candidate).map((toolCall) => toolCall.id).join('\n')
          === msgToolCalls(message).map((toolCall) => toolCall.id).join('\n')
      ));
      if (matchingContent) {
        consumedIncomingIds.add(matchingContent.id);
        return [matchingContent];
      }

      const duplicatesConsumedHistory = incoming.some((candidate) => (
        consumedIncomingIds.has(candidate.id)
        && candidate.role === message.role
        && textContent(candidate) === textContent(message)
        && msgToolCalls(candidate).map((toolCall) => toolCall.id).join('\n')
          === msgToolCalls(message).map((toolCall) => toolCall.id).join('\n')
      ));
      if (duplicatesConsumedHistory) {
        return [];
      }
    }

    return [message];
  });
  const currentIds = new Set(current.map((message) => message.id));
  const additions = incoming.filter(
    (message) => !currentIds.has(message.id) && !consumedIncomingIds.has(message.id),
  );
  return direction === 'older'
    ? [...additions, ...updatedCurrent]
    : [...updatedCurrent, ...additions];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractTagBody(source: string, tagName: string): string | null {
  const startTag = `<${tagName}>`;
  const endTag = `</${tagName}>`;
  const startIndex = source.indexOf(startTag);
  if (startIndex === -1) {
    return null;
  }

  const bodyStart = startIndex + startTag.length;
  const endIndex = source.indexOf(endTag, bodyStart);
  if (endIndex === -1) {
    return null;
  }

  return source.slice(bodyStart, endIndex);
}

function serializePastedContent(label: string, text: string): string {
  return `<pasted-content label=${JSON.stringify(label)}>
${text}
</pasted-content>`;
}

function removeStandaloneOverlayContextMention(
  source: string,
  label: string,
): string {
  const mentionPattern = new RegExp(
    `(?:^|\\n)\\s*@?\\[${escapeRegExp(label)}\\]\\(<[^>\\n]+>\\)\\s*(?=\\n|$)`,
    "i",
  );
  return source.replace(mentionPattern, "\n");
}

const OVERLAY_INTERNAL_CONTINUATION_RE =
  /^The live Interpreter Overlay session is still attached\b/i;

const OVERLAY_SCAFFOLDING_DETECT_RE =
  /<(?:user_request|overlay_(?:whole_computer_state|available_tools|working_preferences|context_packet)|fast_path_handoff|target_window_closed)(?:\s[^>]*)?>/i;

export function isInternalOverlayContinuationMessage(text: string): boolean {
  return OVERLAY_INTERNAL_CONTINUATION_RE.test(text.trim());
}

function stripOverlayScaffoldingTags(source: string): string {
  return source
    .replace(/<(overlay_[a-z0-9_]+)(?:\s[^>]*)?>[\s\S]*?(?:<\/\1>|$)/gi, "")
    .replace(/<window(?:\s[^>]*)?>[\s\S]*?(?:<\/window>|$)/gi, "")
    .replace(/<fast_path_handoff(?:\s[^>]*)?>[\s\S]*?(?:<\/fast_path_handoff>|$)/gi, "")
    .replace(/<target_window_closed(?:\s[^>]*)?>[\s\S]*?(?:<\/target_window_closed>|$)/gi, "")
    .replace(/<\/?user_request>/gi, "");
}

function buildOverlayUserMessagePreview(message: string): string | null {
  const userRequest = extractTagBody(message, "user_request");
  if (!userRequest && !OVERLAY_SCAFFOLDING_DETECT_RE.test(message)) {
    return null;
  }

  const baseText = userRequest ?? message;
  const selectedContent = extractTagBody(baseText, "selected_content");
  let preview = stripOverlayScaffoldingTags(baseText)
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (selectedContent) {
    const trimmedSelection = selectedContent.trim();
    preview = preview.replace(
      /<selected_content>\s*[\s\S]*?\s*<\/selected_content>/i,
      serializePastedContent("Selection", trimmedSelection),
    );
    preview = removeStandaloneOverlayContextMention(preview, "Selection");
  }

  const cleaned = preview.replace(/\n{3,}/g, "\n\n").trim();
  return cleaned || null;
}

export function buildUserMessagePreview(message: string) {
  const overlayPreview = buildOverlayUserMessagePreview(message);
  if (overlayPreview) {
    return overlayPreview;
  }
  return message;
}

export function buildStreamRequestBody(params: {
  profileId: string;
  threadId: string | null;
  clientUserMessageId?: string;
  message: string;
  attachments: StreamImageAttachment[];
  skills: StreamSkillReference[];
  options?: Omit<UseChatOptions, "agentId" | "callerToken"> & {
    agentId?: string;
    callerToken?: string;
  };
}): StreamRequestBody {
  if (
    (params.options?.agentId && !params.options.callerToken) ||
    (!params.options?.agentId && params.options?.callerToken)
  ) {
    throw new Error(
      "Agent chat requests require both agentId and callerToken.",
    );
  }

  const requestBody: StreamRequestBody = {
    agentId: params.options?.agentId,
    callerToken: params.options?.callerToken,
    message: params.message,
    system: params.options?.system,
    skills: params.skills,
    threadId: params.threadId,
    ...(params.threadId && params.clientUserMessageId && {
      clientUserMessageId: params.clientUserMessageId,
    }),
    workspacePath: params.options?.workspacePath ?? null,
    attachments: params.attachments,
    reasoningEffort: params.options?.reasoningEffort,
  };

  if (params.profileId) {
    requestBody.profileId = params.profileId;
  }
  if (params.options?.model) {
    requestBody.model = params.options.model;
  }
  if (params.options?.codexProfileId) {
    requestBody.codexProfileId = params.options.codexProfileId;
  }
  if (params.options?.customEndpoint) {
    requestBody.customEndpoint = params.options.customEndpoint;
  }
  if (params.options?.customApiKey) {
    requestBody.customApiKey = params.options.customApiKey;
  }

  return requestBody;
}

export function describeStreamFailure(
  streamError: unknown,
  interruptedByReload: boolean,
): string {
  if (interruptedByReload) {
    return tr("errors.chat.streamReloaded");
  }
  return streamError instanceof Error
    ? streamError.message
    : tr("errors.chat.streamFailedGeneric");
}

export function useChat(
  profileId: string,
  options: UseChatOptions,
): UseChatReturn {
  "use no memo";

  const marketingDemoMode = isMarketingDemoMode() && !options.browserSession;
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [streamingMessage, setStreamingMessage] = useState<ChatMessage | null>(
    null,
  );
  const [planChecklist, setPlanChecklist] = useState<PlanChecklistState | null>(
    null,
  );
  const [isStreaming, setIsStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorDetails, setErrorDetails] = useState<string | null>(null);
  const [errorEndpointBaseUrl, setErrorEndpointBaseUrl] = useState<
    string | null
  >(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [threadId, setThreadId] = useState<string | null>(
    options?.initialThreadId ?? null,
  );
  const [historyLoaded, setHistoryLoaded] = useState(!options.initialThreadId || !!options.browserSession);
  const [hasOlderHistory, setHasOlderHistory] = useState(false);
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false);
  const [observedActiveTurnId, setObservedActiveTurnId] = useState<string | null>(null);
  const [runtimeContinuationNonce, setRuntimeContinuationNonce] = useState(0);

  const abortRef = useRef<AbortController | null>(null);
  const [firstReplyIssue, setFirstReplyIssue] = useState<FirstReplyIssue | null>(null);
  const firstReplyRef = useRef<{
    setApproval: (pending: boolean) => void;
    stop: () => void;
    detach: () => void;
  } | null>(null);
  const [unsent, setUnsent] = useState<{
    message: string;
    overrides?: SendMessageOverrides;
    row: ChatMessage;
    threadId: string | null;
    profileId: string;
  } | null>(null);
  // Only the currently rendered unsent attempt can authorize a retry. A
  // retained click handler must stay spent even after a later send finishes.
  const retryable = useRef<typeof unsent>(null);
  const approvalRef = useRef(false);
  useEffect(() => {
    approvalRef.current = !!options.waitingForApproval;
    firstReplyRef.current?.setApproval(approvalRef.current);
  }, [options.waitingForApproval]);
  // React state does not update synchronously. A rapid double activation can
  // therefore call sendMessage twice through the same render before
  // isStreaming becomes true, creating two optimistic user bubbles and two
  // requests. Hold the turn-level lock in a ref so the second activation is
  // rejected immediately.
  const sendInFlightRef = useRef(false);
  const existingThreadStreamRef = useRef(false);
  const streamStopTargetRef = useRef<{ threadId: string; turnId: string } | null>(null);
  const draftRef = useRef<ChatMessage | null>(null);
  // Tracks every tool-call id we publish to liveItemsStore during the
  // current stream so we can clear all of them on stream end, regardless
  // of whether they ended up in draft.parts or committed mid-stream into
  // state.messages via updateToolInMessages.
  const publishedLiveIdsRef = useRef<Set<string>>(new Set());
  const messagesRef = useRef<ChatMessage[]>(messages);
  const stateRef = useRef<ChatState>(createInitialChatState());
  const requestCustomEndpointRef = useRef<string | null>(
    options.customEndpoint ?? null,
  );
  const toolStartTimesRef = useRef<Map<string, number>>(new Map());
  const olderHistoryCursorRef = useRef<string | null>(null);
  // Turn ids read from saved history, including turns with no assistant row.
  const loadedTurnIdsRef = useRef<Set<string>>(new Set());
  // Advances whenever the shown history window is replaced, so an older-page
  // load started against the previous window is discarded.
  const historyEpochRef = useRef(0);

  // Keep the telemetry context in sync with the chat's active profile so
  // every emitted event is enriched with activeProfileId/activeModel — not
  // just events from screens that mount NewTabComposer.
  useEffect(() => {
    setActiveProfile({ profileId, model: options?.model ?? undefined });
  }, [profileId, options?.model]);
  const rendererReloadingRef = useRef(false);
  const marketingDemoTimerIdsRef = useRef<number[]>([]);
  const stoppedForRuntimeRestartRef = useRef(false);
  const pendingRuntimeContinuationRef = useRef(false);
  // Same-runtime model changes can reuse the current thread via resumeThread.
  // Cross-provider switches should open a fresh chat tab before reaching this hook.
  messagesRef.current = messages;

  const clearMarketingDemoTimers = useCallback(() => {
    for (const timerId of marketingDemoTimerIdsRef.current) {
      window.clearTimeout(timerId);
    }
    marketingDemoTimerIdsRef.current = [];
  }, []);

  const showError = useCallback((
    message: string,
    errorOptions?: { details?: string | null; endpointBaseUrl?: string | null },
  ) => {
    const errorDetails = errorOptions?.details ?? null;
    const endpointBaseUrl = errorOptions?.endpointBaseUrl ?? null;
    logChatError(message, {
      details: errorDetails,
      endpointBaseUrl,
      model: options?.model ?? null,
      profileId,
      threadId: stateRef.current.threadId,
      turnId: getActiveTurnIdForErrorLogging(stateRef.current, draftRef.current),
    });
    setError(message);
    setErrorDetails(errorDetails);
    setErrorEndpointBaseUrl(endpointBaseUrl);
    setRetrying(null);
    stateRef.current = {
      ...stateRef.current,
      error: message,
      errorDetails,
      retrying: null,
    };
  }, [options?.model, profileId]);

  useEffect(() => {
    const handleRendererReload = () => {
      rendererReloadingRef.current = true;
      abortRef.current?.abort();
      clearMarketingDemoTimers();
    };
    const hot = (
      import.meta as ImportMeta & {
        hot?: { dispose(callback: () => void): void };
      }
    ).hot;

    window.addEventListener("beforeunload", handleRendererReload);
    window.addEventListener("pagehide", handleRendererReload);
    hot?.dispose(handleRendererReload);

    return () => {
      window.removeEventListener("beforeunload", handleRendererReload);
      window.removeEventListener("pagehide", handleRendererReload);
      abortRef.current?.abort();
      clearMarketingDemoTimers();
    };
  }, [clearMarketingDemoTimers]);

  // A new thread acquiring its first ID is not a chat switch.
  const previousChat = useRef({ agentId: options.agentId, threadId: options.initialThreadId });
  useEffect(() => {
    const previous = previousChat.current;
    previousChat.current = { agentId: options.agentId, threadId: options.initialThreadId };
    if (previous.agentId === options.agentId && (
      previous.threadId === options.initialThreadId ||
      (options.initialThreadId && options.initialThreadId === stateRef.current.threadId)
    )) return;
    abortRef.current?.abort();
    pendingRuntimeContinuationRef.current = false;
    stoppedForRuntimeRestartRef.current = false;
    olderHistoryCursorRef.current = null;
    loadedTurnIdsRef.current.clear();
    setHasOlderHistory(false);
    setUnsent(null);
    setFirstReplyIssue(null);
    historyEpochRef.current += 1;
    setError(null);
    setErrorDetails(null);
    setErrorEndpointBaseUrl(null);
    setPlanChecklist(null);
    setRetrying(null);
    setStreamingMessage(null);
    setIsStreaming(false);
    setObservedActiveTurnId(null);
    setThreadId(options.initialThreadId ?? null);
    setMessages([]);
    draftRef.current = null;
    stateRef.current = createInitialChatState();
  }, [options.agentId, options.initialThreadId]);

  useEffect(() => {
    if (options.browserSession) {
      if (options.initialThreadId !== options.browserSession.threadId)
        throw new Error('Browser project thread identity mismatch');
      if (messages.length > 0) { setHistoryLoaded(true); return; }
      let cancelled = false;
      void options.browserSession.appServer.request(CLIENT_METHOD.threadRead,
        { threadId: options.browserSession.threadId, includeTurns: true }).then(({ thread }) => {
          if (cancelled) return;
          if (thread.id !== options.browserSession!.threadId)
            throw new Error('Browser project thread identity mismatch');
          const restored = mapThreadToChatMessages(thread);
          const lastTurn = thread.turns[thread.turns.length - 1];
          // Only the gated browser-local projection's fixed public rejection is
          // eligible. Never restore arbitrary backend error text or a rejected
          // assistant/tool item into the visible thread.
          const rejected = lastTurn?.status === 'failed' &&
            lastTurn.error?.message === 'Browser presentation rejected' &&
            lastTurn.error.additionalDetails === 'browserPresentation:rejected' &&
            lastTurn.items.every(item => item.type === 'userMessage');
          const restoredError = rejected ? 'Browser presentation rejected' : null;
          const restoredDetails = rejected ? 'browserPresentation:rejected' : null;
          stateRef.current = { ...createInitialChatState(), messages: restored,
            threadId: options.browserSession!.threadId, error: restoredError,
            errorDetails: restoredDetails };
          setMessages(restored);
          setError(restoredError);
          setErrorDetails(restoredDetails);
          setErrorEndpointBaseUrl(null);
        }).catch(error => {
          if (!cancelled) showError(error instanceof Error ? error.message : 'Browser thread history unavailable');
        }).finally(() => { if (!cancelled) setHistoryLoaded(true); });
      return () => { cancelled = true; };
    }
    const initialThreadId = options?.initialThreadId?.trim();
    if (!initialThreadId) {
      setHistoryLoaded(true);
      return;
    }

    if (marketingDemoMode) {
      if (messages.length > 0 && threadId === initialThreadId) {
        setThreadId(initialThreadId);
        setHistoryLoaded(true);
        return;
      }

      const nextMessages = marketingDemoTranscriptToChatMessages(
        getMarketingDemoTranscript(initialThreadId),
      );
      draftRef.current = null;
      stateRef.current = {
        messages: nextMessages,
        draft: null,
        draftAgentMessageId: null,
        error: null,
        errorDetails: null,
        retrying: null,
        pendingToolInputs: {},
        threadId: initialThreadId,
        planChecklist: null,
      };
      setThreadId(initialThreadId);
      setMessages(nextMessages);
      setPlanChecklist(null);
      setError(null);
      setErrorDetails(null);
      setRetrying(null);
      setStreamingMessage(null);
      setHistoryLoaded(true);
      return;
    }

    if (
      (messages.length > 0 || sendInFlightRef.current)
      && (threadId === initialThreadId || stateRef.current.threadId === initialThreadId)
    ) {
      setThreadId(initialThreadId);
      setHistoryLoaded(true);
      return;
    }

    setHistoryLoaded(false);
    setThreadId(initialThreadId);

    let cancelled = false;

    // NOTE(victor): Codex app-server exposes typed thread history via thread/read with includeTurns.
    // We validate the HTTP payload before mapping so malformed responses fail fast at this boundary.
    // See: https://developers.openai.com/codex/app-server
    void (async () => {
      try {
        const response = await fetch(
          await getApiUrl(
            `/api/agent/threads/${encodeURIComponent(initialThreadId)}?limit=24`,
          ),
          { credentials: 'include' },
        );
        if (response.status === 404) {
          if (!cancelled) {
            // Stale thread ids should transparently recover to a fresh conversation.
            draftRef.current = null;
            stateRef.current = createInitialChatState();
            setThreadId(null);
            setMessages([]);
            setPlanChecklist(null);
            setError(null);
            setErrorDetails(null);
            setErrorEndpointBaseUrl(null);
            setRetrying(null);
          }
          return;
        }
        if (!response.ok) {
          throw new Error(
            tr("errors.chat.threadHistoryLoadHttp", { status: response.status }),
          );
        }

        const payload: unknown = await response.json();
        if (!isThreadReadResponse(payload)) {
          throw new Error("Invalid thread history response shape.");
        }

        if (!cancelled) {
          const historyPage = readThreadHistoryPageMetadata(payload);
          const nextMessages = mapThreadToChatMessages(payload.thread).filter(
            (message) => !isHiddenRuntimeContinuationMessage(message),
          );
          draftRef.current = null;
          stateRef.current = {
            messages: nextMessages,
            draft: null,
            draftAgentMessageId: null,
            error: null,
            errorDetails: null,
            retrying: null,
            pendingToolInputs: {},
            threadId: initialThreadId,
            planChecklist: null,
          };
          const active = payload.thread.status?.type === 'active';
          setMessages(nextMessages);
          setIsStreaming(active);
          setObservedActiveTurnId(active ? findInProgressTurnId(payload.thread) : null);
          historyEpochRef.current += 1;
          loadedTurnIdsRef.current = new Set(payload.thread.turns.map((turn) => turn.id));
          olderHistoryCursorRef.current = historyPage.nextCursor;
          setHasOlderHistory(historyPage.hasMore);
          setPlanChecklist(null);
          setError(null);
          setErrorDetails(null);
          setErrorEndpointBaseUrl(null);
          setRetrying(null);
        }
      } catch (loadError) {
        if (!cancelled) {
          draftRef.current = null;
          stateRef.current = {
            ...createInitialChatState(),
            threadId: initialThreadId,
          };
          showError(
            loadError instanceof Error
              ? loadError.message
              : tr("errors.chat.threadHistoryLoadFailed"),
          );
        }
      } finally {
        if (!cancelled) {
          setHistoryLoaded(true);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    marketingDemoMode,
    options.browserSession,
    messages.length,
    options?.initialThreadId,
    showError,
    threadId,
  ]);

  const loadOlderHistory = useCallback(async () => {
    if (options.browserSession) throw new Error('Browser project older history is unavailable');
    const activeThreadId = stateRef.current.threadId ?? threadId;
    const cursor = olderHistoryCursorRef.current;
    if (!activeThreadId || !cursor || loadingOlderHistory || marketingDemoMode) {
      return;
    }

    setLoadingOlderHistory(true);
    const epoch = historyEpochRef.current;
    try {
      const response = await fetch(
        await getApiUrl(
          `/api/agent/threads/${encodeURIComponent(activeThreadId)}?limit=24&before=${encodeURIComponent(cursor)}`,
        ),
        { credentials: 'include' },
      );
      if (!response.ok) {
        throw new Error(tr('errors.chat.threadHistoryLoadHttp', { status: response.status }));
      }
      const payload: unknown = await response.json();
      if (!isThreadReadResponse(payload)) {
        throw new Error('Invalid thread history response shape.');
      }
      // The shown window was replaced while this page loaded; its cursor no
      // longer describes the history above the window.
      if (historyEpochRef.current !== epoch) return;
      const historyPage = readThreadHistoryPageMetadata(payload);
      for (const turn of payload.thread.turns) loadedTurnIdsRef.current.add(turn.id);
      const olderMessages = mapThreadToChatMessages(payload.thread).filter(
        (message) => !isHiddenRuntimeContinuationMessage(message),
      );
      const nextMessages = mergeChatHistory(
        stateRef.current.messages,
        olderMessages,
        'older',
      );
      stateRef.current = { ...stateRef.current, messages: nextMessages };
      setMessages(nextMessages);
      olderHistoryCursorRef.current = historyPage.nextCursor;
      setHasOlderHistory(historyPage.hasMore);
    } catch (loadError) {
      showError(
        loadError instanceof Error
          ? loadError.message
          : tr('errors.chat.threadHistoryLoadFailed'),
      );
    } finally {
      setLoadingOlderHistory(false);
    }
  }, [loadingOlderHistory, marketingDemoMode, options.browserSession, showError, threadId]);

  useEffect(() => {
    if (options.browserSession) return;
    const activeThreadId = options.initialThreadId?.trim();
    if (!activeThreadId || !historyLoaded || marketingDemoMode) {
      return;
    }

    let cancelled = false;
    // At most one refresh, including any gap reconciliation, is in flight: a
    // slow read skips later ticks rather than stacking requests behind it.
    let inFlight: AbortController | null = null;
    const refresh = async () => {
      // An idle snapshot before turn/start must not unlock the composer,
      // drain queued input or replace the optimistic row of a live send.
      if (inFlight || sendInFlightRef.current) return;
      const controller = new AbortController();
      inFlight = controller;
      const readPage = async (query: string) => {
        const response = await fetch(
          await getApiUrl(
            `/api/agent/threads/${encodeURIComponent(activeThreadId)}?${query}&bestEffort=1`,
          ),
          { credentials: 'include', signal: controller.signal },
        );
        if (!response.ok || cancelled) return null;
        const payload: unknown = await response.json();
        if (!isThreadReadResponse(payload) || cancelled) return null;
        return { thread: payload.thread, historyPage: readThreadHistoryPageMetadata(payload) };
      };
      try {
        const epoch = historyEpochRef.current;
        // Normally only the latest turns change; mergeChatHistory keeps the rest.
        const newest = await readPage(`limit=${REFRESH_NEWEST_TURNS}`);
        if (!newest) return;
        const known = collectKnownTurnIds(stateRef.current.messages, loadedTurnIdsRef.current);
        // If more turns finished since the last refresh than this page holds,
        // page back until the fetched turns reach a turn already shown.
        const pages: v2.Turn[][] = [newest.thread.turns];
        let connected = historyPageConnects(newest.thread.turns, known);
        let cursor = newest.historyPage.nextCursor;
        let olderPagesRead = 0;
        while (!connected && cursor && olderPagesRead < MAX_GAP_RECONCILE_PAGES) {
          const older = await readPage(
            `limit=${HISTORY_PAGE_TURNS}&before=${encodeURIComponent(cursor)}`,
          );
          // A failed page leaves the view as it was; the next tick retries.
          if (!older) return;
          olderPagesRead += 1;
          pages.push(older.thread.turns);
          connected = historyPageConnects(older.thread.turns, known);
          if (older.historyPage.nextCursor === cursor) return;
          cursor = older.historyPage.nextCursor;
        }
        if (cancelled || sendInFlightRef.current || historyEpochRef.current !== epoch) return;

        // Ascending from the oldest turn already shown. mergeChatHistory
        // updates shown turns in place by id and appends the rest in this
        // order after the current tail, so turns joined from several older
        // pages land in server order, newest last, without duplicates.
        const turns = joinReconciledPages(pages, known);
        const refreshed = mapThreadToChatMessages({ ...newest.thread, turns }).filter(
          (message) => !isHiddenRuntimeContinuationMessage(message),
        );
        let nextMessages: ChatMessage[];
        if (connected) {
          nextMessages = mergeChatHistory(stateRef.current.messages, refreshed, 'newer');
        } else {
          // The page cap was reached with turns still missing between the
          // shown history and the fetched ones (or the thread's first turn
          // was reached without meeting a shown turn). Show the fetched newest
          // turns as the window and expose everything above them through
          // older history, so "load older" fills the gap in order instead of
          // the gap staying hidden. Unsent local messages stay at the end.
          nextMessages = [
            ...refreshed,
            ...stateRef.current.messages.filter((message) => message.pendingServerEchoText),
          ];
          historyEpochRef.current += 1;
          loadedTurnIdsRef.current = new Set();
          olderHistoryCursorRef.current = cursor;
          setHasOlderHistory(cursor !== null);
        }
        for (const turn of turns) loadedTurnIdsRef.current.add(turn.id);
        const active = newest.thread.status?.type === 'active';
        stateRef.current = { ...stateRef.current, messages: nextMessages };
        setMessages(nextMessages);
        setIsStreaming(active);
        setObservedActiveTurnId(active ? findInProgressTurnId(newest.thread) : null);
      } catch {
        // Reconnect polling is best-effort. The normal history error remains the
        // authoritative failure surface and the next interval tries again.
      } finally {
        if (inFlight === controller) inFlight = null;
      }
    };

    const intervalId = window.setInterval(() => void refresh(), 2500);
    void refresh();
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
      inFlight?.abort();
    };
  }, [historyLoaded, marketingDemoMode, options.initialThreadId, options.browserSession]);

  const handleParsedEvent = useCallback(
    (chunk: SseStreamEvent) => {
      if (chunk.event === "userMessage") {
        if (isRuntimeRestartContinuationText(chunk.payload.text)) {
          return;
        }
        const shouldInclude =
          options?.onCommittedUserMessage?.({
            itemId: chunk.payload.itemId,
            text: chunk.payload.text,
          }) ?? false;
        if (!shouldInclude) {
          return;
        }
      }

      if (chunk.event === "tool") {
        const { item, phase } = chunk.payload;
        const rawName =
          item.type === "mcpToolCall"
            ? ((item as { tool?: string }).tool ?? item.type)
            : item.type;
        const parsed = parseToolName(rawName);
        const toolName = parsed?.toolName ?? rawName;
        const serverId = parsed?.serverId;
        const threadIdForTool =
          stateRef.current.threadId ?? threadId ?? undefined;
        if (phase === "started") {
          toolStartTimesRef.current.set(item.id, Date.now());
          trackToolCalled({
            toolName,
            serverId,
            callId: item.id,
            threadId: threadIdForTool,
            profileId,
            model: options?.model,
          });
        } else if (phase === "completed") {
          const startedAt = toolStartTimesRef.current.get(item.id);
          const durationMs = startedAt ? Date.now() - startedAt : 0;
          toolStartTimesRef.current.delete(item.id);
          const outcome = classifyToolOutcome(item);
          if (outcome.kind === "real_failure") {
            trackToolFailed({
              toolName,
              serverId,
              callId: item.id,
              threadId: threadIdForTool,
              profileId,
              model: options?.model,
              error: `${item.type} failed (${outcome.reason})`,
              errorKind: outcome.reason,
              durationMs,
            });
          } else {
            trackToolCompleted({
              toolName,
              serverId,
              callId: item.id,
              threadId: threadIdForTool,
              durationMs,
              ...(outcome.kind === "nonzero_exit"
                ? { nonZeroExit: true, exitCode: outcome.exitCode }
                : {}),
              ...(outcome.kind === "declined" ? { declined: true } : {}),
            });
          }
        }
      }

      const prev = stateRef.current;
      const result = applyChatEvent(prev, chunk);
      stateRef.current = result.state;

      draftRef.current = result.state.draft;
      setStreamingMessage(
        result.state.draft ? { ...result.state.draft } : null,
      );

      // Doc 05 §2: publish per-item snapshots to the live store so each
      // tool-call card can subscribe to its own slice. setLiveToolCall
      // bails when render-relevant fields are unchanged, so only the
      // items that actually changed wake their listeners.
      //
      // Walk both draft.parts AND the most recent assistant message —
      // the reducer commits tool items to messages mid-stream (see
      // updateToolInMessages in use-chat-reducer.ts), so a reasoning
      // item that arrived early may have left the draft by now. We
      // record every id we publish so the end-of-stream clear can
      // tear down every live entry we created this turn.
      const publishToolPart = (part: ChatMessagePart): void => {
        if (part.kind !== "tool-call" || !part.toolCall.id) return;
        setLiveToolCall(part.toolCall.id, part.toolCall);
        publishedLiveIdsRef.current.add(part.toolCall.id);
      };
      const draftAfter = result.state.draft;
      if (draftAfter) {
        for (const part of draftAfter.parts) publishToolPart(part);
      }
      const lastCommittedAssistant = result.state.messages.length > 0
        ? result.state.messages[result.state.messages.length - 1]
        : null;
      if (lastCommittedAssistant && lastCommittedAssistant.role === "assistant") {
        for (const part of lastCommittedAssistant.parts) publishToolPart(part);
      }

      if (result.state.messages !== prev.messages) {
        setMessages((prevMsgs) =>
          mergeCommittedAssistantMessages(prevMsgs, result.state.messages),
        );
      }

      setThreadId(result.state.threadId);
      setError(result.state.error);
      setErrorDetails(result.state.errorDetails);
      setErrorEndpointBaseUrl(
        result.state.error ? requestCustomEndpointRef.current : null,
      );
      setRetrying(result.state.retrying);
      setPlanChecklist(result.state.planChecklist);

      if (
        result.state.error &&
        (result.state.error !== prev.error ||
          result.state.errorDetails !== prev.errorDetails)
      ) {
        logChatError(result.state.error, {
          details: result.state.errorDetails,
          endpointBaseUrl: requestCustomEndpointRef.current,
          model: options?.model ?? null,
          profileId,
          threadId: result.state.threadId,
          turnId: getActiveTurnIdForErrorLogging(result.state, result.state.draft),
        });
      }

      for (const effect of result.sideEffects) {
        if (effect.type === "threadNameUpdated") {
          window.dispatchEvent(
            new CustomEvent("agent-thread:name-updated", {
              detail: { threadId: effect.threadId, name: effect.name },
            }),
          );
          continue;
        }

        if (effect.type === "conversationHistoryRefreshRequested") {
          window.dispatchEvent(new Event("conversation-history:refresh"));
        }
      }
    },
    [options?.onCommittedUserMessage, profileId, options?.model, threadId],
  );

  const sendMessage = useCallback(
    (messageOverride?: string, overrides?: SendMessageOverrides, retryRow?: ChatMessage) => {
      const message = (messageOverride ?? input).trim();
      const parsedSkills = extractSkillMentionsFromText(message);
      const cleanedMessage = parsedSkills.text;
      const normalizedMarketingDemoMessage =
        stripWorkstationContext(cleanedMessage).trim();
      const pendingAttachments = overrides?.attachments ?? [];
      if (
        (!message && pendingAttachments.length === 0)
        || isStreaming
        || sendInFlightRef.current
      ) return;
      sendInFlightRef.current = true;
      retryable.current = null;
      setUnsent(null);
      setFirstReplyIssue(null);
      historyEpochRef.current += 1;

      window.dispatchEvent(new Event("assistant-tts:stop"));

      if (messageOverride === undefined) {
        setInput("");
      }
      setError(null);
      setErrorDetails(null);
      setErrorEndpointBaseUrl(null);
      setRetrying(null);
      draftRef.current = null;
      setStreamingMessage(null);
      setPlanChecklist(null);

      const shouldShowUserMessage = overrides?.hideUserMessage !== true;
      const userMsg: ChatMessage = retryRow ?? {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ kind: "text", content: buildUserMessagePreview(message) }],
        pendingServerEchoText: cleanedMessage,
        ...(pendingAttachments.length > 0
          ? { attachments: pendingAttachments }
          : {}),
      };
      const initialMessages = shouldShowUserMessage && !retryRow
        ? [...messagesRef.current, userMsg]
        : messagesRef.current;
      stateRef.current = {
        ...createInitialChatState(),
        messages: initialMessages,
        threadId,
      };
      if (shouldShowUserMessage && !retryRow) {
        setMessages((prev) => [...prev, userMsg]);
      }

      const abortController = new AbortController();
      rendererReloadingRef.current = false;
      abortRef.current = abortController;
      setIsStreaming(true);
      if (shouldShowUserMessage) {
        playSound("voiceSent");
      }

      const isFirstMessage = messages.length <= 1;
      trackMessageSent({
        messageLength: message.length,
        hasAttachments: pendingAttachments.length > 0,
        attachmentCount: pendingAttachments.length,
        isFirstMessage,
        profileId,
        model: options?.model,
        messageSource: overrides?.messageSource,
      });

      if (marketingDemoMode) {
        clearMarketingDemoTimers();

        const nextThreadId = threadId ?? createMarketingDemoThread();
        const scenario = getMarketingDemoScenario(
          normalizedMarketingDemoMessage,
          parsedSkills.skills.map((skill) => skill.name),
        );
        const replyText =
          scenario?.replyText ??
          buildMarketingDemoAssistantReply({
            message: normalizedMarketingDemoMessage,
            workspacePath:
              overrides?.workspacePath ?? options?.workspacePath ?? null,
            attachmentCount: pendingAttachments.length,
          });
        const replyChunks = scenario
          ? []
          : splitMarketingDemoReplyIntoChunks(replyText);
        const assistantMessageId = crypto.randomUUID();
        const userTranscriptEntry: MarketingDemoTranscriptMessage = {
          id: userMsg.id,
          role: "user",
          text: textContent(userMsg),
        };
        const baseTranscript = getMarketingDemoTranscript(nextThreadId);
        saveMarketingDemoTranscript(nextThreadId, [
          ...baseTranscript,
          userTranscriptEntry,
        ]);
        const streamStartTime = Date.now();
        let streamedText = "";

        setThreadId(nextThreadId);
        stateRef.current = {
          ...createInitialChatState(),
          threadId: nextThreadId,
        };

        if (scenario) {
          const toolCallCount = scenario.toolCalls.length;
          const streamStartTime = Date.now();
          let cumulativeDelayMs = 180;
          let scenarioMutationApplied = false;
          const introAssistantMessage = createTextChatMessage(
            "assistant",
            scenario.introText,
          );
          const introTranscriptEntry: MarketingDemoTranscriptMessage = {
            id: introAssistantMessage.id,
            role: "assistant",
            text: scenario.introText,
          };

          const planningTimerId = window.setTimeout(() => {
            const draft = createMarketingDemoReasoningDraft(
              assistantMessageId,
              scenario.planningLabel,
            );
            draftRef.current = draft;
            stateRef.current = {
              ...stateRef.current,
              threadId: nextThreadId,
              draft,
            };
            setStreamingMessage(draft);
          }, cumulativeDelayMs);
          marketingDemoTimerIdsRef.current.push(planningTimerId);
          cumulativeDelayMs += 420;

          const introTimerId = window.setTimeout(() => {
            draftRef.current = null;
            stateRef.current = {
              ...stateRef.current,
              threadId: nextThreadId,
              draft: null,
              draftAgentMessageId: null,
            };
            setStreamingMessage(null);
            setMessages((prev) => [...prev, introAssistantMessage]);
            saveMarketingDemoTranscript(nextThreadId, [
              ...baseTranscript,
              userTranscriptEntry,
              introTranscriptEntry,
            ]);
          }, cumulativeDelayMs);
          marketingDemoTimerIdsRef.current.push(introTimerId);
          cumulativeDelayMs += 300;

          const transitionReasoningTimerId = window.setTimeout(() => {
            const draft = createMarketingDemoReasoningDraft(
              assistantMessageId,
              scenario.completionLabel,
            );
            draftRef.current = draft;
            stateRef.current = {
              ...stateRef.current,
              threadId: nextThreadId,
              draft,
            };
            setStreamingMessage(draft);
          }, cumulativeDelayMs);
          marketingDemoTimerIdsRef.current.push(transitionReasoningTimerId);
          cumulativeDelayMs += 260;

          for (let index = 0; index < scenario.toolCalls.length; index += 1) {
            const timerId = window.setTimeout(() => {
              const draft = createMarketingDemoScenarioMessage({
                messageId: assistantMessageId,
                scenario,
                activeToolCallIndex: index,
                includeReasoningLabel: scenario.completionLabel,
              });
              draftRef.current = draft;
              stateRef.current = {
                ...stateRef.current,
                threadId: nextThreadId,
                draft,
              };
              setStreamingMessage(draft);

              if (
                index === scenario.toolCalls.length - 1 &&
                !scenarioMutationApplied
              ) {
                scenarioMutationApplied = true;
                const mutationResult = applyMarketingDemoScenario(scenario.id);
                const openedFilePath = mutationResult.openedFilePath;
                if (openedFilePath) {
                  window.setTimeout(() => {
                    const windowingApi = (
                      window as typeof window & {
                        windowingAPI?: { openFile?: (path: string) => void };
                      }
                    ).windowingAPI;
                    windowingApi?.openFile?.(openedFilePath);
                  }, 120);
                }
              }
            }, cumulativeDelayMs);

            marketingDemoTimerIdsRef.current.push(timerId);
            cumulativeDelayMs += index === 0 ? 300 : 220;
          }

          const finalTimerId = window.setTimeout(() => {
            const finalAssistantMessage = createMarketingDemoScenarioMessage({
              messageId: assistantMessageId,
              scenario,
              includeFinalText: true,
              includeReasoningLabel: scenario.completionLabel,
            });
            draftRef.current = null;
            stateRef.current = {
              ...stateRef.current,
              threadId: nextThreadId,
              draft: null,
              draftAgentMessageId: null,
            };
            setStreamingMessage(null);
            setMessages((prev) => [...prev, finalAssistantMessage]);
            saveMarketingDemoTranscript(nextThreadId, [
              ...baseTranscript,
              userTranscriptEntry,
              introTranscriptEntry,
              createMarketingDemoTranscriptMessage(finalAssistantMessage),
            ]);
            marketingDemoTimerIdsRef.current = [];
            sendInFlightRef.current = false;
            setIsStreaming(false);
            playSound("agentFinished");
            trackResponseReceived({
              durationMs: Date.now() - streamStartTime,
              timeToFirstTokenMs: 140,
              toolCallCount,
              hadError: false,
              isFirstResponse: isFirstMessage,
              profileId,
              model: options?.model,
            });
            if (isFirstMessage) {
              trackFirstSuccessfulInteraction();
            }
          }, cumulativeDelayMs + 140);

          marketingDemoTimerIdsRef.current.push(finalTimerId);
          return;
        }

        const scheduleChunk = (index: number) => {
          const timerId = window.setTimeout(
            () => {
              const nextChunk = replyChunks[index] ?? "";
              streamedText += nextChunk;

              const draft = createTextChatMessage(
                "assistant",
                streamedText,
                assistantMessageId,
              );
              draftRef.current = draft;
              stateRef.current = {
                ...stateRef.current,
                threadId: nextThreadId,
                draft,
              };
              setStreamingMessage(draft);

              if (index < replyChunks.length - 1) {
                scheduleChunk(index + 1);
                return;
              }

              const finalAssistantMessage = createTextChatMessage(
                "assistant",
                replyText,
                assistantMessageId,
              );
              draftRef.current = null;
              stateRef.current = {
                ...stateRef.current,
                threadId: nextThreadId,
                draft: null,
                draftAgentMessageId: null,
              };
              setStreamingMessage(null);
              setMessages((prev) => [...prev, finalAssistantMessage]);
              saveMarketingDemoTranscript(nextThreadId, [
                ...baseTranscript,
                userTranscriptEntry,
                createMarketingDemoTranscriptMessage(finalAssistantMessage),
              ]);
              marketingDemoTimerIdsRef.current = [];
              sendInFlightRef.current = false;
              setIsStreaming(false);
              playSound("agentFinished");
              trackResponseReceived({
                durationMs: Date.now() - streamStartTime,
                timeToFirstTokenMs: 120,
                toolCallCount: 0,
                hadError: false,
                isFirstResponse: isFirstMessage,
                profileId,
                model: options?.model,
              });
              if (isFirstMessage) {
                trackFirstSuccessfulInteraction();
              }
            },
            index === 0 ? 180 : 65,
          );
          marketingDemoTimerIdsRef.current.push(timerId);
        };

        scheduleChunk(0);
        return;
      }

      const streamStartTime = Date.now();
      const currentThreadId = threadId;
      let requestBody: StreamRequestBody;
      try {
        requestBody = buildStreamRequestBody({
          profileId,
          threadId: currentThreadId,
          clientUserMessageId: userMsg.id,
          message: cleanedMessage,
          attachments: pendingAttachments,
          skills: parsedSkills.skills,
          options: {
            ...options,
            workspacePath: overrides?.workspacePath ?? options?.workspacePath ?? null,
          },
        });
      } catch (validationError) {
        abortRef.current = null;
        sendInFlightRef.current = false;
        setIsStreaming(false);
        showError(describeStreamFailure(validationError, false));
        return;
      }
      const requestEndpointBaseUrl = requestBody.customEndpoint ?? null;
      requestCustomEndpointRef.current = requestEndpointBaseUrl;
      existingThreadStreamRef.current = !!requestBody.threadId;
      streamStopTargetRef.current = null;

      console.log("[useChat] Sending chat stream request", {
        profileId: requestBody.profileId ?? null,
        threadId: requestBody.threadId ?? null,
        model: requestBody.model ?? null,
        codexProfileId: requestBody.codexProfileId ?? null,
        customEndpoint: requestBody.customEndpoint ?? null,
        workspacePath: requestBody.workspacePath ?? null,
        reasoningEffort: requestBody.reasoningEffort ?? null,
        attachmentCount: requestBody.attachments?.length ?? 0,
        skillCount: requestBody.skills?.length ?? 0,
      });

      // SSE coalescing buffer (Doc 05 §4) — hoisted above the try so both
      // the success and error paths can flush before snapshotting draft.
      const pendingEvents: SseStreamEvent[] = [];
      let scheduledFrame: number | null = null;
      let streamThreadId = requestBody.threadId;
      let boundTurnId: string | null = null;
      const isCurrent = () => abortRef.current === abortController && !abortController.signal.aborted;
      const firstDesktopSend = !options.browserSession && shouldShowUserMessage &&
        !messagesRef.current.some((row) => row.role === "assistant");
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let stopTimer: ReturnType<typeof setTimeout> | undefined;
      let terminalTimer: ReturnType<typeof setTimeout> | undefined;
      let stopRequested = false;
      let submitted = false;
      let sawBoundTurnEnd = false;
      let sawUnconfirmedAdmission = false;
      const admissionUnconfirmed = () => sawUnconfirmedAdmission && !boundTurnId;
      // Until headers arrive a submitted POST might have reached the server.
      // A submission-journal receipt also leaves admission unknown.
      let nativeAdmissionMayBePending = false;
      const isTerminalTurnStatus = (status: unknown) =>
        status === "completed" || status === "interrupted" || status === "failed";
      const reportUnconfirmedOutcomeAtStreamEnd = () => {
        if (admissionUnconfirmed()) return true;
        if (!nativeAdmissionMayBePending || !requestBody.clientUserMessageId || sawBoundTurnEnd) return false;
        if (!stateRef.current.error) {
          showError(
            boundTurnId
              ? "This stream ended after admission, but the native turn's outcome could not be confirmed."
              : "This stream ended before the input's admission could be confirmed.",
            { endpointBaseUrl: requestEndpointBaseUrl },
          );
        }
        return true;
      };
      // Reset the published-id tracker for the new stream. Lives in a
      // hook-scope ref so handleParsedEvent (defined as a useCallback at
      // the hook level) can write to it during the stream.
      publishedLiveIdsRef.current.clear();

      const drainBuffer = () => {
        scheduledFrame = null;
        if (!isCurrent()) return;
        const batch = pendingEvents.splice(0, pendingEvents.length);
        for (const event of batch) {
          try {
            if (event.event === "thread") {
              if (!event.payload.threadId?.trim() || (streamThreadId && streamThreadId !== event.payload.threadId)) continue;
              streamThreadId = event.payload.threadId;
            } else if (event.event === "turn") {
              if (
                sawBoundTurnEnd || !streamThreadId || event.payload.threadId !== streamThreadId ||
                !event.payload.turnId?.trim() || (boundTurnId && boundTurnId !== event.payload.turnId)
              ) continue;
              boundTurnId = event.payload.turnId;
              if (isTerminalTurnStatus(event.payload.status)) sawBoundTurnEnd = true;
              if (event.payload.status === "inProgress") {
                streamStopTargetRef.current ??= { threadId: event.payload.threadId, turnId: event.payload.turnId };
              } else {
                streamStopTargetRef.current = null;
              }
            } else if (event.event === "completed") {
              // Completion carries a turn ID, not proof that this POST was
              // admitted. Only the stream's thread-bound turn event can bind it.
              const matches = !!boundTurnId && boundTurnId === event.payload.turnId &&
                isTerminalTurnStatus(event.payload.status);
              if (nativeAdmissionMayBePending && (requestBody.clientUserMessageId || boundTurnId) && !matches) {
                continue; // Do not settle the current draft or its tools on unrelated completion.
              }
              if (matches) {
                sawBoundTurnEnd = true;
                streamStopTargetRef.current = null;
              }
            } else if (event.event === "error") {
              const admission = event.payload.admission;
              if (
                requestBody.threadId && requestBody.clientUserMessageId &&
                admission?.status === "unconfirmed" &&
                admission.threadId === requestBody.threadId &&
                admission.clientUserMessageId === requestBody.clientUserMessageId
              ) sawUnconfirmedAdmission = true;
            }
            handleParsedEvent(event);
            watch?.observe(event);
            if (watch && sawBoundTurnEnd && terminalTimer === undefined) {
              // A terminal start receipt can precede buffered item events.
              // Allow those to drain, but don't depend on HTTP closing or on
              // every started tool sending its own completion after a stop.
              clearTimeout(stopTimer);
              terminalTimer = setTimeout(() => {
                if (!isCurrent()) return;
                flushSseBuffer();
                void reader?.cancel().catch(() => {});
              }, 1_000);
            }
            if (watch && event.event === "turn" && streamStopTargetRef.current) {
              setFirstReplyIssue(issue => issue === "pending" ? "slow" : issue);
            }
          } catch (handlerError) {
            console.warn("[useChat] SSE handler threw, continuing batch", handlerError);
          }
        }
      };

      const scheduleFlush = () => {
        if (scheduledFrame !== null) return;
        scheduledFrame = requestAnimationFrame(drainBuffer);
      };

      const flushSseBuffer = () => {
        if (scheduledFrame !== null) {
          cancelAnimationFrame(scheduledFrame);
          scheduledFrame = null;
        }
        if (pendingEvents.length > 0) drainBuffer();
      };

      const releaseStream = () => {
        watch?.clear();
        clearTimeout(stopTimer);
        clearTimeout(terminalTimer);
        if (scheduledFrame !== null) cancelAnimationFrame(scheduledFrame);
        pendingEvents.length = 0;
        if (abortRef.current !== abortController) return;
        firstReplyRef.current = null;
        abortRef.current = null;
        sendInFlightRef.current = false;
        existingThreadStreamRef.current = false;
        streamStopTargetRef.current = null;
        // Includes tools committed mid-stream, even on abort or teardown.
        clearLiveToolCallsForIds(publishedLiveIdsRef.current);
        publishedLiveIdsRef.current.clear();
        setIsStreaming(false);
      };
      const finishUnsent = () => {
        setUnsent({ message, overrides, row: userMsg, threadId, profileId });
        setFirstReplyIssue("unsent");
        abortController.abort();
      };
      const watch = firstDesktopSend ? watchFirstReply(!!options.localModel, flushSseBuffer, () => {
        if (!isCurrent()) return;
        if (sawBoundTurnEnd || stopRequested) return;
        if (!submitted) finishUnsent();
        else setFirstReplyIssue(streamStopTargetRef.current ? "slow" : "pending");
      }, () => setFirstReplyIssue(issue => issue === "slow" || issue === "pending" ? null : issue)) : null;
      abortController.signal.addEventListener("abort", releaseStream, { once: true });

      if (watch) {
        firstReplyRef.current = {
          setApproval(pending) {
            if (submitted) watch.setApproval(pending);
          },
          detach() {
            if (!isCurrent()) return;
            flushSseBuffer();
            if (!submitted || sawBoundTurnEnd || (watch.answered && streamStopTargetRef.current && !stopRequested)) return;
            const draft = draftRef.current;
            setMessages(prev => appendVisibleDraftMessage(prev, draft));
            setStreamingMessage(null);
            draftRef.current = null;
            stateRef.current = { ...stateRef.current, draft: null, draftAgentMessageId: null };
            setRetrying(null);
            setFirstReplyIssue("unknown");
            abortController.abort();
          },
          stop() {
            flushSseBuffer();
            if (!isCurrent() || stopRequested) return;
            if (!submitted) return finishUnsent();
            const target = streamStopTargetRef.current;
            if (!target) {
              if (sawBoundTurnEnd) return;
              setFirstReplyIssue(watch.answered ? "stopFailed" : "pending");
              return;
            }
            // A stop HTTP acknowledgement isn't a terminal turn. Keep the
            // observer attached until the exact completion, even on failure.
            stopRequested = true;
            window.dispatchEvent(new Event("assistant-tts:stop"));
            trackResponseStopped();
            setFirstReplyIssue("stopping");
            let expired = false;
            const unconfirmed = () => {
              expired = true;
              if (!isCurrent()) return;
              if (!sawBoundTurnEnd) setFirstReplyIssue("stopFailed");
            };
            stopTimer = setTimeout(unconfirmed, 15_000);
            void getApiUrl("/api/agent/chat/stop").then(async url => {
              if (expired || !isCurrent() || streamStopTargetRef.current !== target) return;
              const response = await fetch(url, {
                method: "POST", credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(target),
                signal: abortController.signal,
              });
              if (!response.ok) unconfirmed();
            }).catch(unconfirmed);
          },
        };
      }

      (async () => {
        try {
          if (overrides?.beforeSubmit) {
            const refusal = await overrides.beforeSubmit();
            if (!isCurrent()) return;
            if (refusal) {
              showError(refusal);
              return;
            }
          }
          // NOTE(victor): SSE over localhost HTTP is intentional over Electron IPC.
          // Localhost TCP is kernel-optimized (~0.1ms roundtrip), eventsource-parser
          // handles reconnection/partial chunks/event boundaries for free (battle-tested
          // by Vercel AI SDK, OpenAI SDK), and the real bottleneck is token generation
          // speed, not transport. Electron IPC would add complexity without perceptible gain.
          let response: Response;
          if (options.browserSession) {
            response = options.browserSession.stream(requestBody, abortController.signal);
          } else {
            const url = await getApiUrl("/api/agent/chat/stream");
            if (!isCurrent()) return;
            const body = JSON.stringify(requestBody);
            submitted = true;
            watch?.setApproval(approvalRef.current);
            nativeAdmissionMayBePending = true;
            response = await fetch(url, {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              signal: abortController.signal,
              body,
            });
            if (!isCurrent()) return;
            if (!response.ok) {
              nativeAdmissionMayBePending = false;
              const expectedCode = response.status === 409 ? "submission_already_recorded"
                : response.status === 503 ? "submission_receipt_unavailable" : undefined;
              // The local route emits a small fixed JSON response with a known
              // length; do not consume arbitrary HTTP error bodies.
              const receiptBytes = Number(response.headers.get("content-length"));
              if (requestBody.threadId && requestBody.clientUserMessageId && expectedCode &&
                  Number.isSafeInteger(receiptBytes) && receiptBytes > 0 && receiptBytes <= 128) {
                const receipt = await response.json().catch(() => null);
                if (!isCurrent()) return;
                if (receipt?.code === expectedCode && Object.keys(receipt).length === 1) {
                  if (watch) setFirstReplyIssue("unknown");
                  showError(
                    expectedCode === "submission_already_recorded"
                      ? "This input was previously recorded, but its native admission could not be confirmed."
                      : "This input's submission receipt is unavailable; native admission could not be confirmed.",
                    { endpointBaseUrl: requestEndpointBaseUrl },
                  );
                  return;
                }
              }
            }
          }

          if (!response.ok || !response.body) {
            throw new Error(
              tr("errors.chat.streamStartHttp", { status: response.status }),
            );
          }

          reader = response.body.getReader();
          const decoder = new TextDecoder();
          let firstTokenTime: number | undefined;

          const parser = createParser({
            onEvent(parsedEvent: EventSourceMessage) {
              if (!parsedEvent.data) return;
              if (
                firstTokenTime === undefined &&
                parsedEvent.event === "delta"
              ) {
                firstTokenTime = Date.now();
              }
              try {
                const parsed = JSON.parse(parsedEvent.data);
                pendingEvents.push({
                  event: parsedEvent.event,
                  payload: parsed,
                } as SseStreamEvent);
                scheduleFlush();
              } catch {
                showError(tr("errors.chat.sseParseFailed"), {
                  endpointBaseUrl: requestEndpointBaseUrl,
                });
              }
            },
          });

          while (true) {
            const { done, value } = await reader.read();
            if (!isCurrent()) return;
            if (done) {
              parser.feed(decoder.decode());
              break;
            }
            parser.feed(decoder.decode(value, { stream: true }));
          }

          // Drain anything still buffered before we snapshot finalDraft —
          // a deferred batch would otherwise leave draftRef stale and the
          // assistant message could silently lose its tail.
          flushSseBuffer();

          // NOTE(victor): Snapshot draft before nulling. setMessages' functional updater
          // runs lazily during React's render phase -- if we null the ref first, the
          // updater reads null and the assistant message silently disappears.
          const finalDraft = draftRef.current;
          draftRef.current = null;
          stateRef.current = {
            ...stateRef.current,
            draft: null,
            draftAgentMessageId: null,
          };
          setStreamingMessage(null);
          setMessages((prev) => appendVisibleDraftMessage(prev, finalDraft));
          if (watch) {
            setFirstReplyIssue(null);
            if (!watch.answered && !stateRef.current.error) {
              setFirstReplyIssue(sawBoundTurnEnd ? "empty" : "unknown");
              setRetrying(null);
              // Retain turn metrics for tools, without counting an empty
              // stream as a first successful interaction.
              if (!finalDraft?.parts.some(part => part.kind === "tool-call")) return;
            } else if (!sawBoundTurnEnd && (admissionUnconfirmed() || stopRequested || boundTurnId)) {
              setFirstReplyIssue("unknown");
              return;
            }
          }
          // Closing this stream is not evidence that the input ran or failed.
          if (reportUnconfirmedOutcomeAtStreamEnd()) return;
          playSound("agentFinished");
          const toolCallCount = finalDraft
            ? finalDraft.parts.filter((p) => p.kind === "tool-call").length
            : 0;
          const hadError = !!stateRef.current.error;
          console.log("[useChat] Stream completed", {
            threadId: stateRef.current.threadId ?? currentThreadId ?? null,
            durationMs: Date.now() - streamStartTime,
            timeToFirstTokenMs: firstTokenTime
              ? firstTokenTime - streamStartTime
              : null,
            toolCallCount,
            hadError,
            profileId,
            model: options?.model ?? null,
          });
          trackResponseReceived({
            durationMs: Date.now() - streamStartTime,
            timeToFirstTokenMs: firstTokenTime
              ? firstTokenTime - streamStartTime
              : undefined,
            toolCallCount,
            hadError,
            isFirstResponse: isFirstMessage,
            profileId,
            model: options?.model,
          });
          const toolFailCount = finalDraft
            ? finalDraft.parts.filter(
                (p) =>
                  p.kind === "tool-call" &&
                  p.toolCall.state === "error",
              ).length
            : 0;
          trackAgentTurnCompleted({
            reason: hadError ? "error" : "natural_stop",
            durationMs: Date.now() - streamStartTime,
            timeToFirstTokenMs: firstTokenTime
              ? firstTokenTime - streamStartTime
              : undefined,
            toolCallCount,
            toolFailCount,
            profileId,
            model: options?.model,
            isFirstResponse: isFirstMessage,
            threadId: stateRef.current.threadId ?? currentThreadId ?? undefined,
            errorMessage: hadError
              ? (stateRef.current.error ?? undefined)
              : undefined,
          });
          if (isFirstMessage && !hadError && (!watch || watch.answered)) {
            trackFirstSuccessfulInteraction();
          }
        } catch (streamError) {
          if (!isCurrent()) return;
          if (watch && !submitted) return finishUnsent();
          if (watch) setFirstReplyIssue(null);
          // Apply any buffered events so draftRef reflects whatever the
          // stream did deliver before failing.
          flushSseBuffer();
          const finalDraft = draftRef.current;
          draftRef.current = null;
          stateRef.current = {
            ...stateRef.current,
            draft: null,
            draftAgentMessageId: null,
          };
          setStreamingMessage(null);
          setMessages((prev) => appendVisibleDraftMessage(prev, finalDraft));

          if (watch && !sawBoundTurnEnd) {
            // Even a partial answer or a transport error after the deadline
            // leaves the native outcome unknown. Keep recovery actions inert.
            setFirstReplyIssue("unknown");
            setRetrying(null);
            if (nativeAdmissionMayBePending) return;
          }
          // A disconnect before a receipt does not establish a turn outcome.
          if (reportUnconfirmedOutcomeAtStreamEnd()) return;
          if (abortController.signal.aborted) {
            trackAgentTurnCompleted({
              reason: "user_stopped",
              durationMs: Date.now() - streamStartTime,
              toolCallCount: finalDraft
                ? finalDraft.parts.filter((p) => p.kind === "tool-call").length
                : 0,
              profileId,
              model: options?.model,
              isFirstResponse: isFirstMessage,
              threadId:
                stateRef.current.threadId ?? currentThreadId ?? undefined,
            });
          }
          if (!abortController.signal.aborted) {
            const interruptedByReload = rendererReloadingRef.current;
            const finalErrorMsg = describeStreamFailure(
              streamError,
              interruptedByReload,
            );
            showError(finalErrorMsg, {
              endpointBaseUrl: requestEndpointBaseUrl,
            });
            console.error("[useChat] Stream failed", {
              threadId: stateRef.current.threadId ?? currentThreadId ?? null,
              durationMs: Date.now() - streamStartTime,
              message: finalErrorMsg,
              errorName: streamError instanceof Error ? streamError.name : null,
              interruptedByReload,
              profileId,
              model: options?.model ?? null,
            });
            trackResponseError({
              error: finalErrorMsg,
              isFirstMessage,
              profileId,
              model: options?.model,
            });
            const reason: AgentTurnEndReason = /timeout/i.test(finalErrorMsg)
              ? "timeout"
              : /context\s*(length|limit|window)/i.test(finalErrorMsg)
                ? "context_limit"
                : "error";
            trackAgentTurnCompleted({
              reason,
              durationMs: Date.now() - streamStartTime,
              toolCallCount: 0,
              profileId,
              model: options?.model,
              isFirstResponse: isFirstMessage,
              threadId:
                stateRef.current.threadId ?? currentThreadId ?? undefined,
              errorMessage: finalErrorMsg,
            });
          }
        } finally {
          releaseStream();
        }
      })();
    },
    [
      input,
      isStreaming,
      threadId,
      profileId,
      options?.model,
      options?.codexProfileId,
      options?.browserSession,
      options.localModel,
      options.agentId,
      options.callerToken,
      options.system,
      options?.customEndpoint,
      options?.customApiKey,
      options?.reasoningEffort,
      options?.workspacePath,
      handleParsedEvent,
      showError,
    ],
  );

  const retryAttempt = !isStreaming && unsent && unsent.profileId === profileId &&
    unsent.threadId === threadId && unsent.row.id === messages[messages.length - 1]?.id
    ? unsent : null;
  useEffect(() => {
    retryable.current = retryAttempt;
    return () => { retryable.current = null; };
  }, [retryAttempt]);
  const retryUnsent = retryAttempt ? () => {
    if (retryable.current !== retryAttempt) return;
    sendMessage(retryAttempt.message, retryAttempt.overrides, retryAttempt.row);
  } : undefined;

  const stopWaiting = useCallback(() => firstReplyRef.current?.detach(), []);

  const stopGeneration = useCallback((threadIdOverride?: string | null) => {
    if (firstReplyRef.current) {
      firstReplyRef.current.stop();
      return;
    }
    if (!abortRef.current && !observedActiveTurnId && !marketingDemoMode) return;
    const streamStopTarget = streamStopTargetRef.current;
    if (existingThreadStreamRef.current && !streamStopTarget) {
      // Leave the observer attached: a pending submission may still produce
      // its exact receipt, but it cannot authorize stopping a different turn.
      setError("Cannot stop this input until its active turn is confirmed.");
      return;
    }
    window.dispatchEvent(new Event("assistant-tts:stop"));
    trackResponseStopped();
    sendInFlightRef.current = false;

    const stoppedDraft = draftRef.current
      ? stopLoadingToolCallsInMessage(draftRef.current)
      : null;
    const stoppedMessages = stateRef.current.messages.map(stopLoadingToolCallsInMessage);
    const nextMessages = stoppedDraft && draftHasVisibleContent(stoppedDraft)
      ? stoppedMessages.some((message) => message.id === stoppedDraft.id)
        ? stoppedMessages
        : [...stoppedMessages, { ...stoppedDraft }]
      : stoppedMessages;

    if (marketingDemoMode) {
      clearMarketingDemoTimers();
      draftRef.current = null;
      stateRef.current = {
        ...stateRef.current,
        messages: nextMessages,
        draft: null,
        draftAgentMessageId: null,
      };
      setStreamingMessage(null);
      setMessages(nextMessages);
      setIsStreaming(false);
      if (stoppedDraft && draftHasVisibleContent(stoppedDraft) && threadId) {
        const transcript = getMarketingDemoTranscript(threadId);
        saveMarketingDemoTranscript(threadId, [
          ...transcript,
          createMarketingDemoTranscriptMessage(stoppedDraft),
        ]);
      }
      return;
    }

    abortRef.current?.abort();

    const targetThreadId = streamStopTarget?.threadId ?? threadIdOverride ?? threadId;
    if (targetThreadId && !options.browserSession) {
      getApiUrl("/api/agent/chat/stop")
        .then((stopUrl) =>
          fetch(stopUrl, {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ threadId: targetThreadId, ...(streamStopTarget && { turnId: streamStopTarget.turnId }) }),
          }),
        )
        .catch(() => {});
    }

    draftRef.current = null;
    // Clear the reducer draft so ensureDraft won't reuse the stale draft
    // if a new turn starts before sendMessage fully resets stateRef.
    stateRef.current = {
      ...stateRef.current,
      messages: nextMessages,
      draft: null,
      draftAgentMessageId: null,
    };
    setStreamingMessage(null);
    setMessages(nextMessages);
    setIsStreaming(false);
  }, [clearMarketingDemoTimers, marketingDemoMode, observedActiveTurnId, options.browserSession, threadId]);

  useEffect(() => {
    const unsubscribeRestarting = runtime.onRestarting(() => {
      if (!isStreaming || stoppedForRuntimeRestartRef.current) {
        return;
      }

      // Runtime restart owns interruption. Neither an open stream nor an
      // acknowledged active turn proves that the original turn is terminal.
      // Do not turn the broadcast into a thread-wide stop and replacement.
      if (existingThreadStreamRef.current || firstReplyRef.current || firstReplyIssue) return;

      stoppedForRuntimeRestartRef.current = true;
      pendingRuntimeContinuationRef.current = true;
      const currentThreadId = stateRef.current.threadId ?? threadId;
      rememberRuntimeRestartContinuation(currentThreadId);
      console.log(
        "[useChat] Runtime restart interrupted active turn; queued hidden continuation",
        {
          threadId: currentThreadId,
        },
      );
      stopGeneration();
    });

    const unsubscribeRestarted = runtime.onRestarted(() => {
      if (!stoppedForRuntimeRestartRef.current) {
        return;
      }

      stoppedForRuntimeRestartRef.current = false;
      setMessages((prev) => [
        ...prev,
        createTextChatMessage(
          "assistant",
          "Interpreter restarted. New changes have taken effect.",
        ),
      ]);
      setRuntimeContinuationNonce((value) => value + 1);
    });

    return () => {
      unsubscribeRestarting();
      unsubscribeRestarted();
    };
  }, [firstReplyIssue, isStreaming, stopGeneration, threadId]);

  useEffect(() => {
    if (firstReplyIssue || isStreaming || !historyLoaded) {
      return;
    }

    const currentThreadId =
      stateRef.current.threadId ?? threadId ?? options.initialThreadId ?? null;
    if (
      !pendingRuntimeContinuationRef.current &&
      hasRuntimeRestartContinuation(currentThreadId)
    ) {
      pendingRuntimeContinuationRef.current = true;
      setMessages((prev) => [
        ...prev,
        createTextChatMessage(
          "assistant",
          "Interpreter restarted. New changes have taken effect.",
        ),
      ]);
    }

    if (!pendingRuntimeContinuationRef.current) {
      return;
    }

    forgetRuntimeRestartContinuation(currentThreadId);
    pendingRuntimeContinuationRef.current = false;
    console.log("[useChat] Sending hidden continuation after runtime restart", {
      threadId: currentThreadId,
    });
    sendMessage(RUNTIME_RESTART_CONTINUE_MESSAGE, { hideUserMessage: true });
  }, [
    firstReplyIssue,
    historyLoaded,
    isStreaming,
    options.initialThreadId,
    runtimeContinuationNonce,
    sendMessage,
    threadId,
  ]);

  const stopBackgroundProcess = useCallback(
    async (toolCallIds?: string[]) => {
      if (marketingDemoMode) {
        return;
      }

      if (!threadId) {
        return;
      }

      const targetIds = new Set(
        (toolCallIds ?? []).filter(
          (value) => typeof value === "string" && value.length > 0,
        ),
      );
      await requestBackgroundProcessStopForThread(threadId);

      stateRef.current = {
        ...stateRef.current,
        messages: stateRef.current.messages.map((message) =>
          stopBackgroundToolCallsInMessage(message, targetIds),
        ),
        draft: stateRef.current.draft
          ? stopBackgroundToolCallsInMessage(stateRef.current.draft, targetIds)
          : null,
      };
      setMessages((prev) =>
        prev.map((message) =>
          stopBackgroundToolCallsInMessage(message, targetIds),
        ),
      );
      setStreamingMessage((prev) =>
        prev ? stopBackgroundToolCallsInMessage(prev, targetIds) : null,
      );
    },
    [marketingDemoMode, messages, streamingMessage, threadId],
  );

  return {
    firstReplyIssue,
    retryUnsent,
    stopWaiting,
    messages,
    streamingMessage,
    planChecklist,
    historyLoaded,
    hasOlderHistory,
    loadingOlderHistory,
    loadOlderHistory,
    isStreaming,
    error,
    errorDetails,
    errorEndpointBaseUrl,
    retrying,
    input,
    setInput,
    showError,
    sendMessage,
    stopGeneration,
    stopBackgroundProcess,
    threadId,
    observedActiveTurnId,
  };
}
