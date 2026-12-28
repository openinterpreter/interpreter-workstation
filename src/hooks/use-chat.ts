"use client";

import { isRetiredModel, RETIRED_MODEL_MESSAGE } from '../../shared/retiredModels';
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { localFailureKey, localTurnFailure } from "@/lib/codex/localFailure";
import { LOCAL_PROFILE_PREFIX } from "../../shared/nativeLocal";
import { setActiveProfile } from "@/utils/telemetryContext";
import { tr } from "@/i18n";
import { classifyToolOutcome } from "@/lib/codex/errors";
import { parseToolName } from "../../shared/utils/mcpToolName";
import { isWindowsSandboxRoute } from "@/lib/codex/protocol";
import type { LiveChatEvent, SseStreamEvent } from "@/lib/codex/event-mapper";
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

const UNCONFIRMED_LOCAL_STOP = "Could not confirm Stop. This input may still run.";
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
  /** Owning turn of a projected Local history row, including user rows. */
  localHistoryTurn?: string;
  /** Exact outbound text while an optimistic user row awaits its server echo. */
  pendingServerEchoText?: string;
  attachments?: StreamImageAttachment[];
};

export type SendMessageOverrides = {
  /** Local only. Keep queued text until the stream transport takes ownership. */
  pendingDelivery?: { validate(): Promise<boolean>; finish(delivered: boolean): void };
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

export type ChatRecovery = ({ kind: "review" } | { kind: "retry" | "continue"; run: () => void }) & {
  sandboxBlocked?: boolean;
};

// Preserve the ordinary request deadlines. Only a failure before dispatch
// establishes that the input was not sent.
async function prepareChatUrl(verify?: () => Promise<boolean>) {
  const url = await getApiUrl("/api/agent/chat/stream");
  if (!url || (verify && !await verify())) throw new Error(tr("errors.chat.streamFailedGeneric"));
  return url;
}

export type UseChatReturn = {
  recovery?: ChatRecovery;
  windowsSandboxInactive?: boolean;
  slowFirstReply: boolean;
  messages: ChatMessage[];
  streamingMessage: ChatMessage | null;
  planChecklist: PlanChecklistState | null;
  historyLoaded: boolean;
  retiredThread?: boolean;
  historyBlocked?: boolean;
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
  ) => void | false;
  stopGeneration: (threadIdOverride?: string | null, explicitStop?: boolean) => void;
  stopBackgroundProcess: (toolCallIds?: string[]) => Promise<void>;
  threadId: string | null;
  /** In-progress turn seen in the thread's saved history, including one this
   * client did not start; null while the thread is not active. */
  observedActiveTurnId: string | null;
};

export type UseChatOptions = {
  verifyRecovery?: () => Promise<boolean>;
  verifyLocalHistory?: (cwd: string) => Promise<boolean>;
  /** Optional browser-local implementation of the existing app-server SSE contract. */
  browserSession?: BrowserProjectSession;
  retiredModel?: boolean;
  agentId: string;
  callerToken: string;
  model?: string;
  codexProfileId?: string;
  destinationRevision?: string | null;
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

    // A restored row is never an optimistic echo of another turn, even
    // when the user deliberately repeated the same request.
    if (message.localHistoryTurn) return [message];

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
      const sameOwner = (candidate: ChatMessage) => !candidate.localHistoryTurn
        || (message.role === 'assistant' && message.serverMessageId === candidate.localHistoryTurn);
      const matchingContent = incoming.find((candidate) => (
        !consumedIncomingIds.has(candidate.id)
        && (sameOwner(candidate) || (message.role === 'user' && !message.pendingServerEchoText))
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
        consumedIncomingIds.has(candidate.id) && sameOwner(candidate)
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
  if (params.options?.retiredModel) throw new Error(RETIRED_MODEL_MESSAGE);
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

  const nativeLocal = !options.browserSession
    && (profileId?.startsWith(LOCAL_PROFILE_PREFIX) || options.codexProfileId === "local");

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
  // A saved thread owns its route independently of today's selected profile.
  const generation = useMemo(() => ({}), [options.agentId, options.callerToken, options.workspacePath,
    profileId, options.model, options.codexProfileId, options.customEndpoint, options.destinationRevision]);
  // Ephemeral presentation only. Never reconstruct from history or assistant text.
  const [inactiveSandbox, setInactiveSandbox] = useState<{
    generation: object; threadId: string; rowId: string;
  } | null>(null);
  const sandboxSession = useRef(0);
  const [admission, setAdmission] = useState<{
    generation: object; id: string; eligible: boolean; retired: boolean;
  } | null>(null);
  const settled = admission?.generation === generation && admission.id === threadId;
  const retiredThread = !!options.retiredModel || (settled && admission.retired);
  const [historyLoaded, setHistoryLoaded] = useState(!options.initialThreadId || !!options.browserSession);
  // A finished read (including a failure) is not permission to send.
  const requiresHistory = !options.browserSession && !marketingDemoMode && options.initialThreadId !== undefined;
  const historyBlocked = requiresHistory && (!settled || options.initialThreadId !== threadId || !admission.eligible);
  const owner = useMemo(() => ({}), [options.agentId, options.callerToken, options.initialThreadId,
    profileId, options.model, options.codexProfileId, options.customEndpoint, options.workspacePath, options.destinationRevision,
    historyBlocked, retiredThread]);
  const activeOwner = useRef<object | null>(null);
  useLayoutEffect(() => {
    activeOwner.current = owner;
    return () => { activeOwner.current = null; };
  }, [owner]);
  const [hasOlderHistory, setHasOlderHistory] = useState(false);
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false);
  const [observedActiveTurnId, setObservedActiveTurnId] = useState<string | null>(null);
  const [runtimeContinuationNonce, setRuntimeContinuationNonce] = useState(0);

  const abortRef = useRef<AbortController | null>(null);
  // React state does not update synchronously. A rapid double activation can
  // therefore call sendMessage twice through the same render before
  // isStreaming becomes true, creating two optimistic user bubbles and two
  // requests. Hold the turn-level lock in a ref so the second activation is
  // rejected immediately.
  const sendInFlightRef = useRef(false);
  const existingThreadStreamRef = useRef(false);
  const freshLocalStop = useRef<{ generation: object; requested: boolean; run: () => Promise<void> } | null>(null);
  const [stopReview, setStopReview] = useState<{ owner: object } | null>(null);
  const [slowFirstReply, setSlowFirstReply] = useState(false);
  const desktopSendInFlight = useRef(false);
  const destination = useMemo(() => ({}), [generation, options.verifyRecovery, options.system, options.reasoningEffort]);
  const [failed, setFailed] = useState<{
    destination: object; threadId: string | null; row: ChatMessage;
    kind: ChatRecovery["kind"]; original?: string; sandboxBlocked: boolean;
  } | null>(null);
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
    setActiveProfile(nativeLocal
      ? { profileId: "", model: "", provider: "" }
      : { profileId, model: options?.model ?? undefined });
  }, [nativeLocal, profileId, options?.model]);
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
    if (!nativeLocal) logChatError(message, {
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
  }, [nativeLocal, options?.model, profileId]);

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
      clearMarketingDemoTimers();
    };
  }, [clearMarketingDemoTimers]);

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
      if (options.initialThreadId !== undefined) showError(tr('errors.chat.threadHistoryLoadFailed'));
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
      && settled && stateRef.current.threadId === initialThreadId
    ) {
      setThreadId(initialThreadId);
      setHistoryLoaded(true);
      return;
    }

    setAdmission(null);
    if (stateRef.current.threadId !== initialThreadId) {
      historyEpochRef.current += 1;
      stateRef.current = createInitialChatState();
      if (messages.length) setMessages([]);
      setHasOlderHistory(false);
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
        if (!response.ok) {
          throw new Error(
            tr("errors.chat.threadHistoryLoadHttp", { status: response.status }),
          );
        }

        const payload: unknown = await response.json();
        if (!isThreadReadResponse(payload) || payload.thread.id !== initialThreadId) {
          throw new Error("Invalid thread history response shape.");
        }

        if (!cancelled) {
          const route = 'historyRoute' in payload ? payload.historyRoute : undefined;
          const retired = route === 'retired'
            || isRetiredModel({ provider: payload.thread.modelProvider, model: payload.thread.model ?? undefined });
          const eligible = !retired && route === 'eligible' && !!payload.thread.modelProvider?.trim()
            && !!payload.thread.model?.trim()
            && (nativeLocal
              ? payload.thread.modelProvider === 'local' && payload.thread.model === options.model
                && (!options.verifyLocalHistory || await options.verifyLocalHistory(payload.thread.cwd).catch(() => false))
              : payload.thread.modelProvider !== 'local');
          if (cancelled) return;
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
          setAdmission({ generation, id: initialThreadId, eligible, retired });
          // Reading a valid transcript and admitting another turn are independent.
          const localHistory = nativeLocal || payload.thread.modelProvider === 'local';
          setError(eligible || retired ? null : tr(localHistory ? 'local.historyBlocked' : 'errors.chat.threadHistoryLoadFailed'));
          setErrorDetails(null);
          setErrorEndpointBaseUrl(null);
          setRetrying(null);
        }
      } catch (loadError) {
        if (!cancelled) {
          setAdmission({ generation, id: initialThreadId, eligible: false, retired: false });
          draftRef.current = null;
          stateRef.current = {
            ...createInitialChatState(),
            threadId: initialThreadId,
          };
          showError(
            !nativeLocal && loadError instanceof Error
              ? loadError.message
              : tr(nativeLocal ? 'local.historyRead' : 'errors.chat.threadHistoryLoadFailed'),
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
    nativeLocal,
    options.model,
    options.verifyLocalHistory,
    marketingDemoMode,
    generation,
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
      if (!isThreadReadResponse(payload) || payload.thread.id !== activeThreadId) {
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
        !nativeLocal && loadError instanceof Error
          ? loadError.message
          : tr(nativeLocal ? 'local.historyRead' : 'errors.chat.threadHistoryLoadFailed'),
      );
    } finally {
      setLoadingOlderHistory(false);
    }
  }, [nativeLocal, loadingOlderHistory, marketingDemoMode, options.browserSession, showError, threadId]);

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
      if (inFlight) return;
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
        if (!isThreadReadResponse(payload) || payload.thread.id !== activeThreadId || cancelled) return null;
        if (nativeLocal) {
          const { modelProvider, model, turns } = payload.thread;
          if (modelProvider !== 'local' || !model || model !== options.model
            || turns.some(turn => !turn.id.trim()) || new Set(turns.map(turn => turn.id)).size !== turns.length) return null;
        }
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
        if (cancelled || historyEpochRef.current !== epoch) return;

        // Ascending from the oldest turn already shown. mergeChatHistory
        // updates shown turns in place by id and appends the rest in this
        // order after the current tail, so turns joined from several older
        // pages land in server order, newest last, without duplicates.
        const turns = joinReconciledPages(pages, known);
        // The live stream owns its assistant draft until it settles. A
        // concurrent partial snapshot must not also commit it to the timeline.
        const liveTurn = nativeLocal ? stateRef.current.draft?.serverMessageId : undefined;
        const refreshed = mapThreadToChatMessages({ ...newest.thread, turns }).filter(
          (message) => (!liveTurn || message.serverMessageId !== liveTurn) && !isHiddenRuntimeContinuationMessage(message),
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
  }, [historyLoaded, marketingDemoMode, options.initialThreadId, options.browserSession, nativeLocal, options.model, generation]);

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

      if (!nativeLocal && chunk.event === "tool") {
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
      // Also protect older and fallback transports. Keep turn settlement and
      // admission evidence intact, but never present Local diagnostic prose.
      const result = applyChatEvent(prev, chunk);
      if (nativeLocal) {
        if (chunk.event === 'error') {
          const info = chunk.payload.errorInfo;
          result.state.error = tr(localFailureKey(info?.kind === 'key' ? info.key : null));
          result.state.errorDetails = null;
        } else if (chunk.event === 'retrying') {
          result.state.retrying = tr('local.waiting');
        } else if (chunk.event === 'completed' && (result.state.error || chunk.payload.localFailure)) {
          const key = chunk.payload.localFailure ?? (chunk.payload.error ? localTurnFailure(chunk.payload.error) : null);
          const interrupted = chunk.payload.status === 'interrupted' && (!key || key === 'local.unknown');
          result.state.error = interrupted ? prev.error ?? tr('local.interrupted')
            : key ? tr(localFailureKey(key)) : prev.error ?? tr('local.unknown');
          result.state.errorDetails = null;
        }
      }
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

      if (!prev.threadId && result.state.threadId) {
        setAdmission({ generation, id: result.state.threadId, eligible: true, retired: false });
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
        if (!nativeLocal) logChatError(result.state.error, {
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
    [nativeLocal, options?.onCommittedUserMessage, profileId, options?.model, threadId, generation],
  );

  const sendMessage = useCallback(
    (messageOverride?: string, overrides?: SendMessageOverrides, prepared?: { url: string; row?: ChatMessage }) => {
      const message = (messageOverride ?? input).trim();
      const parsedSkills = extractSkillMentionsFromText(message);
      const cleanedMessage = parsedSkills.text;
      const normalizedMarketingDemoMessage =
        stripWorkstationContext(cleanedMessage).trim();
      const pendingAttachments = overrides?.attachments?.map(image => ({ ...image })) ?? [];
      if (
        (!message && pendingAttachments.length === 0)
        || isStreaming
        || sendInFlightRef.current
        || retiredThread || historyBlocked || activeOwner.current !== owner
        || !historyLoaded
      ) return false as const;
      sendInFlightRef.current = true;
      setFailed(null);
      setInactiveSandbox(null);
      setStopReview(null);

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
      const userMsg: ChatMessage = prepared?.row ?? {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ kind: "text", content: buildUserMessagePreview(message) }],
        pendingServerEchoText: cleanedMessage,
        ...(pendingAttachments.length > 0
          ? { attachments: pendingAttachments }
          : {}),
      };
      const initialMessages = shouldShowUserMessage && !prepared?.row
        ? [...messagesRef.current, userMsg]
        : messagesRef.current;
      stateRef.current = {
        ...createInitialChatState(),
        messages: initialMessages,
        threadId,
      };
      if (shouldShowUserMessage && !prepared?.row) {
        setMessages((prev) => [...prev, userMsg]);
      }

      const abortController = new AbortController();
      rendererReloadingRef.current = false;
      freshLocalStop.current = null;
      abortRef.current = abortController;
      setIsStreaming(true);
      if (shouldShowUserMessage) {
        playSound("voiceSent");
      }

      const isFirstMessage = messages.length <= 1;
      if (!nativeLocal) trackMessageSent({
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
      const requestBody = buildStreamRequestBody({
        profileId,
        threadId: currentThreadId,
        clientUserMessageId: userMsg.id,
        message: cleanedMessage,
        attachments: pendingAttachments,
        skills: parsedSkills.skills,
        options: {
          ...options,
          workspacePath:
            overrides?.workspacePath ?? options?.workspacePath ?? null,
        },
      });
      const requestEndpointBaseUrl = requestBody.customEndpoint ?? null;
      requestCustomEndpointRef.current = requestEndpointBaseUrl;
      existingThreadStreamRef.current = !!requestBody.threadId;
      streamStopTargetRef.current = null;

      if (!nativeLocal) console.log("[useChat] Sending chat stream request", {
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
      const pendingEvents: LiveChatEvent[] = [];
      const session = sandboxSession.current;
      let inactive = false;
      let scheduledFrame: number | null = null;
      let boundTurnId: string | null = null;
      let sawBoundTurnEnd = false;
      // A Stop receipt and stream EOF can arrive in either order. Keep any
      // provisional feedback separate from failures and scoped to this attempt.
      let localStop: { owner: object } | "confirmed" | undefined;
      let submitted = false;
      let completed = false;
      let replyTimer: ReturnType<typeof setTimeout> | undefined;
      let interrupted = false;
      let sandboxBlocked = false;
      let progress = false;
      let ambiguous = false;
      // Queued drafts have their own ownership and review controls.
      const desktopSend = !options.browserSession && !overrides?.pendingDelivery && shouldShowUserMessage;
      desktopSendInFlight.current = desktopSend;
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
        const batch = pendingEvents.splice(0, pendingEvents.length);
        for (const event of batch) {
          try {
            const streamThreadId = requestBody.threadId ?? stateRef.current.threadId;
            if (event.event === "windowsSandboxInactive") {
              const route = event.payload;
              const liveTurn = streamStopTargetRef.current;
              if (desktopSend && !inactive && !ambiguous && !sawBoundTurnEnd && !completed &&
                  !abortController.signal.aborted && session === sandboxSession.current &&
                  options.workspacePath && requestBody.workspacePath === options.workspacePath &&
                  isWindowsSandboxRoute(route) && route.threadId === streamThreadId &&
                  route.threadId === stateRef.current.threadId && route.threadId === liveTurn?.threadId &&
                  route.turnId === boundTurnId && route.turnId === liveTurn.turnId) {
                inactive = true;
                setInactiveSandbox({ generation, threadId: route.threadId, rowId: userMsg.id });
              }
              continue;
            }
            if (event.event === "turn" && streamThreadId && event.payload.threadId === streamThreadId && event.payload.turnId) {
              if (boundTurnId !== event.payload.turnId) {
                progress = false;
                interrupted = false;
                sandboxBlocked = false;
                boundTurnId = event.payload.turnId;
                sawBoundTurnEnd = false;
              }
              if (isTerminalTurnStatus(event.payload.status)) sawBoundTurnEnd = true;
              streamStopTargetRef.current = event.payload.status === "inProgress"
                ? { threadId: event.payload.threadId, turnId: event.payload.turnId }
                : null;
            } else if (event.event === "turn" ||
              (event.event === "thread" && stateRef.current.threadId && event.payload.threadId !== stateRef.current.threadId)) {
              ambiguous = true;
            } else if (event.event === "completed") {
              // Completion carries a turn ID, not proof that this POST was
              // admitted. Only the stream's thread-bound turn event can bind it.
              const matches = !!boundTurnId && boundTurnId === event.payload.turnId &&
                isTerminalTurnStatus(event.payload.status);
              completed = isTerminalTurnStatus(event.payload.status);
              if (!matches) ambiguous = true;
              if (nativeAdmissionMayBePending && requestBody.clientUserMessageId && !matches) {
                continue; // Do not settle the current draft or its tools on unrelated completion.
              }
              if (matches) {
                interrupted = event.payload.status === "failed" || event.payload.status === "interrupted";
                sandboxBlocked = interrupted && event.payload.error?.codexErrorInfo === "sandboxError";
                sawBoundTurnEnd = true;
                streamStopTargetRef.current = null;
              }
            } else if (event.event === "error") {
              const admission = event.payload.admission;
              if (admission) ambiguous = true;
              if (
                requestBody.threadId && requestBody.clientUserMessageId &&
                admission?.status === "unconfirmed" &&
                admission.threadId === requestBody.threadId &&
                admission.clientUserMessageId === requestBody.clientUserMessageId
              ) sawUnconfirmedAdmission = true;
            }
            if (inactive && (ambiguous || event.event === "turn")) {
              inactive = false;
              setInactiveSandbox(null);
            }
            if (boundTurnId && !sawBoundTurnEnd && (
              ((event.event === "delta" || event.event === "final") && event.payload.text.trim()) ||
              (event.event === "tool" && event.payload.phase === "completed" &&
                event.payload.item.type !== "plan" && event.payload.item.type !== "reasoning" &&
                "status" in event.payload.item && event.payload.item.status === "completed")
            )) {
              if (!progress) setSlowFirstReply(false);
              progress = true;
              clearTimeout(replyTimer);
            }
            handleParsedEvent(event);
          } catch (handlerError) {
            if (!nativeLocal) console.warn("[useChat] SSE handler threw, continuing batch", handlerError);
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

      (async () => {
        try {
          // NOTE(victor): SSE over localhost HTTP is intentional over Electron IPC.
          // Localhost TCP is kernel-optimized (~0.1ms roundtrip), eventsource-parser
          // handles reconnection/partial chunks/event boundaries for free (battle-tested
          // by Vercel AI SDK, OpenAI SDK), and the real bottleneck is token generation
          // speed, not transport. Electron IPC would add complexity without perceptible gain.
          let response: Response;
          if (options.browserSession) {
            response = options.browserSession.stream(requestBody, abortController.signal);
            overrides?.pendingDelivery?.finish(true);
          } else {
            const url = prepared?.url ?? await (desktopSend ? prepareChatUrl() : getApiUrl("/api/agent/chat/stream"));
            const delivery = overrides?.pendingDelivery;
            if ((delivery && !await delivery.validate()) || activeOwner.current !== owner || abortController.signal.aborted) {
              throw new Error("Conversation changed before sending.");
            }
            const body = JSON.stringify(requestBody);
            if (desktopSend && !requestBody.threadId) {
              // Stay attached. The server can still be working after a network delay.
              replyTimer = setTimeout(() => {
                if (desktopSendInFlight.current && abortRef.current === abortController) setSlowFirstReply(true);
              }, 60_000);
            }
            submitted = true;
            nativeAdmissionMayBePending = true;
            const opening = fetch(url, {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              signal: abortController.signal,
              body,
            });
            if (desktopSend && nativeLocal && !requestBody.threadId) {
              // Keep observing until the server confirms no turn could start.
              // Closing the observer alone must never cancel a request.
              const pending = {
                generation, requested: false,
                run: async () => {
                  if (pending.requested) return;
                  pending.requested = true;
                  const attempt = { owner };
                  localStop = attempt;
                  const current = () => freshLocalStop.current === pending && abortRef.current === abortController;
                  try {
                    const pendingLocalId = (await opening).headers.get("X-Local-Stop");
                    if (!pendingLocalId) throw new Error();
                    // Stay on this stream's original origin and window session.
                    const stopUrl = new URL(url);
                    if (stopUrl.pathname !== "/api/agent/chat/stream") throw new Error();
                    stopUrl.pathname = "/api/agent/chat/stop";
                    if (!current()) return;
                    const result = await fetch(stopUrl.href, {
                      method: "POST", credentials: "include", redirect: "error",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ pendingLocalId, agentId: requestBody.agentId, callerToken: requestBody.callerToken }),
                    });
                    if (result.status === 200 && (await result.json()).cancelled === true) {
                      localStop = "confirmed";
                      setStopReview(previous => previous === attempt ? null : previous);
                      if (current()) abortController.abort();
                      return;
                    }
                    if (result.status === 202) {
                      if (current()) setError("Stop requested. The turn may still be running.");
                      return;
                    }
                  } catch { /* A missing receipt does not establish cancellation. */ }
                  if (current()) {
                    pending.requested = false;
                    setError(UNCONFIRMED_LOCAL_STOP);
                  }
                },
              };
              freshLocalStop.current = pending;
            }
            response = await opening;
            delivery?.finish(response.ok);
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
                if (receipt?.code === expectedCode && Object.keys(receipt).length === 1) {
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

          const reader = response.body.getReader();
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
                } as LiveChatEvent);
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
          // Clear every live snapshot we published this turn — the
          // committed messages array is now authoritative. The ref's set
          // includes ids from both the final draft AND mid-stream-committed
          // assistant messages, which is what reasoning items typically
          // end up in.
          if (publishedLiveIdsRef.current.size > 0) {
            clearLiveToolCallsForIds(publishedLiveIdsRef.current);
            publishedLiveIdsRef.current.clear();
          }
          setMessages((prev) => appendVisibleDraftMessage(prev, finalDraft));
          // Closing this stream is not evidence that the input ran or failed.
          if (reportUnconfirmedOutcomeAtStreamEnd()) return;
          if (desktopSend && !requestBody.threadId && !completed && !sawBoundTurnEnd && !stateRef.current.error) {
            if (localStop) {
              if (localStop !== "confirmed") setStopReview(localStop);
              return;
            }
            showError(tr(nativeLocal ? "local.unknown" : "errors.chat.connectionLost"));
            return;
          }
          playSound("agentFinished");
          if (nativeLocal) return;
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
          if (isFirstMessage && !hadError) {
            trackFirstSuccessfulInteraction();
          }
        } catch (streamError) {
          // Apply any buffered events so draftRef reflects whatever the
          // stream did deliver before failing.
          flushSseBuffer();
          if (inactive) setInactiveSandbox(null);
          const finalDraft = draftRef.current;
          if (publishedLiveIdsRef.current.size > 0) {
            clearLiveToolCallsForIds(publishedLiveIdsRef.current);
            publishedLiveIdsRef.current.clear();
          }
          draftRef.current = null;
          stateRef.current = {
            ...stateRef.current,
            draft: null,
            draftAgentMessageId: null,
          };
          setStreamingMessage(null);
          setMessages((prev) => appendVisibleDraftMessage(prev, finalDraft));

          // A disconnect before a receipt does not establish a turn outcome.
          if (reportUnconfirmedOutcomeAtStreamEnd()) return;
          if (!nativeLocal && abortController.signal.aborted) {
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
            showError(nativeLocal ? tr('local.unknown') : finalErrorMsg, {
              endpointBaseUrl: requestEndpointBaseUrl,
            });
            if (nativeLocal) return;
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
          if (inactive && (!completed || !sawBoundTurnEnd || abortController.signal.aborted)) {
            setInactiveSandbox(null);
          }
          overrides?.pendingDelivery?.finish(false);
          if (desktopSend && stateRef.current.error && !abortController.signal.aborted) {
            const sameWorkspace = requestBody.workspacePath === options.workspacePath && !!options.workspacePath;
            const kind = !sameWorkspace || !profileId || !options.model || !options.destinationRevision ? "review"
              : !submitted ? "retry"
              : interrupted && progress && !ambiguous && stateRef.current.threadId ? "continue" : "review";
            setFailed({ destination, threadId: stateRef.current.threadId, row: userMsg, kind,
              sandboxBlocked: sandboxBlocked && !ambiguous && sameWorkspace,
              original: kind === "retry" ? message : undefined });
          }
          clearTimeout(replyTimer);
          setSlowFirstReply(false);
          if (abortRef.current === abortController) {
            freshLocalStop.current = null;
            desktopSendInFlight.current = false;
            abortRef.current = null;
            sendInFlightRef.current = false;
            existingThreadStreamRef.current = false;
            streamStopTargetRef.current = null;
            setIsStreaming(false);
          }
        }
      })();
    },
    [
      input,
      generation,
      destination,
      nativeLocal,
      owner,
      historyBlocked,
      historyLoaded,
      retiredThread,
      isStreaming,
      threadId,
      profileId,
      options?.model,
      options?.codexProfileId,
      options?.browserSession,
      options?.customEndpoint,
      options?.customApiKey,
      options?.reasoningEffort,
      options?.workspacePath,
      handleParsedEvent,
      showError,
    ],
  );

  // Recheck after async preparation as well as on click. Never recreate a
  // recovery action from history or a message that merely has the same text.
  const current = failed && error && !isStreaming && historyLoaded &&
    !historyBlocked && !retiredThread && !observedActiveTurnId &&
    failed.destination === destination && failed.threadId === threadId &&
    (!options.initialThreadId || threadId === options.initialThreadId) &&
    messages.filter(row => row.role === "user").pop()?.id === failed.row.id ? failed : null;
  const live = useRef<typeof current>(null);
  useLayoutEffect(() => {
    live.current = current;
    return () => { live.current = null; };
  }, [current]);
  const verifying = useRef(false);
  const recover = async () => {
    if (!current || live.current !== current || verifying.current || sendInFlightRef.current || !options.verifyRecovery) return;
    verifying.current = true;
    const url = await prepareChatUrl(options.verifyRecovery).catch(() => null);
    verifying.current = false;
    if (live.current !== current || sendInFlightRef.current || activeOwner.current !== owner) return;
    if (!url) {
      setFailed({ ...current, kind: "review", original: undefined });
      return;
    }
    live.current = null;
    if (current.kind === "retry" && current.original !== undefined) {
      sendMessage(current.original, { attachments: current.row.attachments }, { url, row: current.row });
    } else if (current.kind === "continue") {
      sendMessage("Continue", undefined, { url });
    }
  };
  const recovery: ChatRecovery | undefined = !failed || !error || isStreaming ? undefined
    : current && current.kind !== "review" && options.verifyRecovery
      ? { kind: current.kind, run: recover, sandboxBlocked: current.sandboxBlocked }
      : { kind: "review", sandboxBlocked: current?.sandboxBlocked };

  const stopGeneration = useCallback((threadIdOverride?: string | null, explicitStop = false) => {
    const pending = explicitStop && freshLocalStop.current;
    if (pending && pending.generation !== generation) {
      setError("The conversation changed. Stop could not be confirmed.");
      return;
    }
    const streamStopTarget = existingThreadStreamRef.current || pending ? streamStopTargetRef.current : null;
    if (pending && !streamStopTarget) {
      void pending.run();
      return;
    }
    if (existingThreadStreamRef.current && !streamStopTarget) {
      // Leave the observer attached: a pending submission may still produce
      // its exact receipt, but it cannot authorize stopping a different turn.
      setError("Cannot stop this input until its active turn is confirmed.");
      return;
    }
    window.dispatchEvent(new Event("assistant-tts:stop"));
    if (!nativeLocal) trackResponseStopped();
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
  }, [generation, nativeLocal, clearMarketingDemoTimers, marketingDemoMode, options.browserSession, threadId]);

  useEffect(() => {
    if (nativeLocal) return;
    const unsubscribeRestarting = runtime.onRestarting(() => {
      sandboxSession.current++;
      setInactiveSandbox(null);
      if (!isStreaming || stoppedForRuntimeRestartRef.current) {
        return;
      }

      // Runtime restart owns interruption. Neither an open stream nor an
      // acknowledged active turn proves that the original turn is terminal.
      // Do not turn the broadcast into a thread-wide stop and replacement.
      // A partial answer still belongs to the original turn. A restart
      // must not schedule a hidden continuation on the user's behalf.
      if (existingThreadStreamRef.current || desktopSendInFlight.current) return;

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
  }, [nativeLocal, isStreaming, stopGeneration, threadId]);

  useEffect(() => {
    if (nativeLocal || retiredThread || historyBlocked || isStreaming || !historyLoaded) {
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
    nativeLocal,
    historyLoaded,
    historyBlocked,
    retiredThread,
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

  const unconfirmedStop = stopReview?.owner === owner && !isStreaming;
  return {
    recovery: recovery ?? (unconfirmedStop ? { kind: "review" } : undefined),
    windowsSandboxInactive: inactiveSandbox?.generation === generation &&
      inactiveSandbox.threadId === threadId && !observedActiveTurnId && !retiredThread &&
      !historyBlocked && historyLoaded && messages.filter(row => row.role === "user").pop()?.id === inactiveSandbox.rowId,
    slowFirstReply: slowFirstReply && isStreaming && !error,
    messages,
    streamingMessage,
    planChecklist,
    historyLoaded: historyLoaded && (!requiresHistory || (settled && options.initialThreadId === threadId)),
    historyBlocked,
    retiredThread,
    hasOlderHistory,
    loadingOlderHistory,
    loadOlderHistory,
    isStreaming,
    error: retiredThread ? RETIRED_MODEL_MESSAGE : error ?? (unconfirmedStop ? UNCONFIRMED_LOCAL_STOP : null),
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
