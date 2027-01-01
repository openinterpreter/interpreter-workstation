import { isNativeLocal, matchesNativeLocal } from '../../shared/nativeLocal';
import { isRetiredModel, RETIRED_MODEL_MESSAGE } from '../../shared/retiredModels';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { tr } from '../../src/i18n';
import type { Profile } from '../../shared/types/profile';
import { AgentModelConfig } from '../../shared/types/model';
import { WindowsSandboxAdvisory } from '../../src/components/WindowsNativeToolsSetupNotice';
import { WindowsSetupContext } from '../../src/contexts/WindowsSetupContext';
import { ThreadWakeIndicator } from './ThreadWakeSources';
import { isMarketingDemoMode } from '../../src/demo/marketingDemo';
import { findSupportedResponsesApiBaseUrlOption } from '../../shared/types/provider';
import { LayoutContext } from '../../src/contexts/LayoutContext';
import { useToast } from '../../src/contexts/ToastContext';
import { formatWorkstationContext, WORKSTATION_CONTEXT_TAG } from '../../shared/utils/formatWorkstationContext';
import { AGENT_THREAD_ID } from '../../shared/element-ids';
import { stripWorkstationContext } from '../../shared/utils/formatWorkstationContext';
import type { MessagingChannel } from '../../shared/types/messaging';
import {
  useChat,
  textContent,
  type ChatMessage,
  type PlanChecklistState,
  type UseChatReturn,
  type SendMessageOverrides,
} from '../../src/hooks/use-chat';
import { useBrowserProjectHost, type BrowserProjectHost } from '../../src/browser-project/host';
import { agentTabs, getApiUrl, getNativeLocal, profiles, tts as ttsIpc } from '../../src/ipc';
import { useAgentNotifications } from '../hooks/useAgentNotifications';
import { ThreadMessages } from './prompt-kit/thread-messages';
import { computeUnreadCount } from '../../shared/utils/agentAttention';
import { removeAgentActivity, updateAgentActivity } from '../../src/stores/agentActivityStore';
import {
  addAgentPendingInput,
  pendingOrigin,
  registerPendingOrigin,
  findAgentPendingInputBySubmittedText,
  getAgentPendingInputs,
  getNextDispatchableAgentPendingInput,
  holdRetiredAgentInputs,
  isAgentPendingInputSteerLocked,
  normalizeAgentPendingInputSubmittedText,
  removeAgentPendingInput,
  subscribeAgentPendingInputs,
  updateAgentPendingInput,
  updateAgentPendingInputs,
  type AgentPendingInput,
} from '../../src/stores/agentPendingInputStore';
import { setLastSentContext } from './composer/ContextPreview';
import {
  flushSentenceRemainder,
  splitStreamingTextIntoSentences,
  stripMarkdownForTts,
} from '../utils/ttsSentenceQueue';
import type { TtsGetSettingsResponse, TtsSettingsChangedEvent } from '../../electron/ipc/registry';
import { extractSkillMentionsFromText } from '../../shared/utils/skillMentions';
import type { MessageSendSource } from '../../shared/types/messageSendSource';
import type { StreamImageAttachment } from '../../src/lib/codex/api-types';
import {
  AGENT_SEED_COMPOSER_EVENT,
  enqueuePendingAgentComposerSeed,
  type AgentRuntimeState,
  type AgentSeedComposerDetail,
} from '../../shared/agentEvents';

const ASSISTANT_TTS_ENQUEUE_EVENT = 'assistant-tts:enqueue-sentence';
const ASSISTANT_TTS_STOP_EVENT = 'assistant-tts:stop';
const AGENT_RUNTIME_STEER_EVENT = 'agent-runtime:steer';

interface AssistantTtsSentenceEnqueueDetail {
  text: string;
  messageId: string;
  sentenceIndex: number;
  source?: 'assistant-auto' | 'manual';
}

interface AgentRuntimeSendDetail {
  tabId: string;
  text: string;
  workspacePath?: string | null;
  attachments?: StreamImageAttachment[];
  messageSource?: MessageSendSource | null;
}

interface AgentRuntimeSteerDetail {
  tabId: string;
  pendingInputId: string;
}

// NOTE(victor): Extracted from the inline useEffect guard for unit testability
// (see AgentThread.test.ts). Determines whether a programmatically-created agent
// tab should fire its initial message.
//
// Bug context (restart re-send):
//   createAgentTab() sets initialMessage + requestId on the Tab object
//   (src/utils/layoutHelpers.ts:121-137). These fields are never cleared and
//   persist to localStorage via saveLayoutState() (src/utils/layoutPersistence.ts:16-24).
//   On app restart, loadLayoutState() restores them (src/utils/layoutPersistence.ts:27-43),
//   the React ref (hasSentInitialRef) resets to false, and useChat initializes
//   messages as [] (src/hooks/use-chat.ts:141) before async history fetch resolves
//   (src/hooks/use-chat.ts:159-217). Without the historyLoaded guard, every
//   condition passes and sendMessage fires a duplicate.
//
// Fix: wait for historyLoaded (returned by useChat) before allowing the send.
// The historyLoaded flag is true immediately for new tabs (no history to load)
// and flips to true after the fetch resolves for restored tabs with a codexThreadId.
export function shouldSendInitialMessage(params: {
  initialMessage: string | undefined;
  requestId: string | undefined;
  hasSentInitial: boolean;
  messagesLength: number;
  isStreaming: boolean;
  historyLoaded: boolean;
}): boolean {
  if (!params.initialMessage || !params.requestId || params.hasSentInitial) return false;
  if (params.messagesLength > 0 || params.isStreaming) return false;
  if (!params.historyLoaded) return false;
  return true;
}

export function getRecoveredStaleThreadIdForToast(params: {
  initialThreadId: string | undefined;
  historyLoaded: boolean;
  threadId: string | null;
  messagesLength: number;
  error: string | null;
}): string | null {
  const initialThreadId = params.initialThreadId?.trim();
  if (!initialThreadId || !params.historyLoaded) return null;
  if (params.threadId !== null) return null;
  if (params.messagesLength > 0 || params.error) return null;
  return initialThreadId;
}

export function shouldConsumeProgrammaticStartup(params: {
  startupId: string | undefined;
  hasConsumedStartup: boolean;
  messagesLength: number;
  isStreaming: boolean;
  historyLoaded: boolean;
}): boolean {
  if (!params.startupId || params.hasConsumedStartup) return false;
  if (params.isStreaming) return false;
  if (!params.historyLoaded) return false;
  return true;
}

export function hasLockedAfterNextToolPendingInput(
  pendingInputs: AgentPendingInput[],
): boolean {
  return pendingInputs.some((input) => !input.heldForRetiredModel && isAgentPendingInputSteerLocked(input));
}

export function moveUnlockedAfterNextToolInputsToEndOfTurn(
  pendingInputs: AgentPendingInput[],
): AgentPendingInput[] {
  return pendingInputs.map((input) => (
    !input.heldForRetiredModel && input.stage === 'afterNextTool' && !isAgentPendingInputSteerLocked(input)
      ? {
        ...input,
        stage: 'endOfTurn',
        afterNextToolState: null,
        submittedText: null,
      }
      : input
  ));
}

function isHiddenConversationMessage(content: string): boolean {
  const trimmed = content.trim();
  return trimmed.includes('<compaction') || trimmed.startsWith('<system-notification source="');
}

function seedComposerForAgent(agentId: string, prompt: string, autoSend = false): void {
  const detail: AgentSeedComposerDetail = {
    agentId,
    prompt,
    autoSend,
  };
  enqueuePendingAgentComposerSeed(detail);

  const composer = document.querySelector(
    `[data-agent-id="${CSS.escape(agentId)}"] [contenteditable="true"]`,
  );
  if (!composer) {
    return;
  }

  window.dispatchEvent(new CustomEvent(AGENT_SEED_COMPOSER_EVENT, { detail }));
}

export function buildConversationRestartPrompt(messages: ChatMessage[]): string {
  const transcript = messages
    .map((message) => {
      const content = stripWorkstationContext(textContent(message)).trim();
      if (!content || isHiddenConversationMessage(content)) return null;
      const speaker = message.role === 'user' ? 'User' : 'Assistant';
      return `${speaker}:\n${content}`;
    })
    .filter((entry): entry is string => entry !== null)
    .join('\n\n');

  if (!transcript) {
    return 'Start a fresh chat and continue helping me.';
  }

  return `Continue this conversation in a fresh chat. Here is the conversation so far:\n\n${transcript}`;
}

export function getAgentThreadRuntimeKey(params: {
  agentId: string;
  conversationId?: string;
}): string {
  return params.conversationId?.trim() || params.agentId;
}

interface AgentThreadProps {
  agentId: string;
  conversationId?: string;
  codexThreadId?: string;
  callerToken: string;
  workspacePath?: string;
  verifyProject?: () => Promise<boolean>;
  agentChannel?: MessagingChannel;
  isVisible: boolean;
  onLabelUpdate?: (agentId: string, label: string, isRunning: boolean) => void;
  onMessageCountChange?: (agentId: string, count: number) => void;
  onLatestAssistantMessage?: (text: string, messageId: string) => void;
  onCodexThreadIdAssigned?: (agentId: string, threadId: string) => void;
  onBlockedThread?: (threadId: string | null, caller: string) => void;
  modelConfig: AgentModelConfig;
  didSwitchRuntimeDuringConversation?: boolean;
  onModelConfigUpdate: (agentId: string, modelConfig: AgentModelConfig) => void;
  startupId?: string;
  requestId?: string;
  initialMessage?: string;
  systemPrompt?: string;
  emptyLabel?: string;
  isEditorPane?: boolean;
  onStartupConsumed?: (agentId: string, startupId: string) => void;
  suggestionOverlayHeight?: number;
  onSuggestionOverlayOpacityChange?: (opacity: number) => void;
  readOnly?: boolean;
  onOpenModels?: () => void;
  allowConversationRestart?: boolean;
}

export function AgentThread({
  agentId,
  conversationId: providedConversationId,
  codexThreadId,
  callerToken,
  isVisible,
  onLabelUpdate,
  onMessageCountChange,
  onLatestAssistantMessage,
  onCodexThreadIdAssigned,
  onBlockedThread,
  workspacePath,
  verifyProject,
  modelConfig,
  didSwitchRuntimeDuringConversation,
  startupId,
  requestId,
  initialMessage,
  systemPrompt,
  emptyLabel = tr('common.newAgent'),
  isEditorPane,
  onStartupConsumed,
  suggestionOverlayHeight,
  onSuggestionOverlayOpacityChange,
  readOnly = false,
  onOpenModels,
  allowConversationRestart = true,
}: AgentThreadProps) {
  const browserProjectHost = useBrowserProjectHost();
  const nativeLocal = !browserProjectHost && isNativeLocal(modelConfig);
  useLayoutEffect(() => {
    if (nativeLocal) holdRetiredAgentInputs(agentId);
  }, [nativeLocal, agentId, modelConfig.profileId, modelConfig.modelId, providedConversationId]);
  const runtimeKey = useMemo(
    () => getAgentThreadRuntimeKey({ agentId, conversationId: providedConversationId }),
    [agentId, providedConversationId],
  );

  return (
    <AgentThreadRuntimeBridge
      key={runtimeKey}
      browserProjectHost={browserProjectHost}
      agentId={agentId}
      isVisible={isVisible}
      callerToken={callerToken}
      onLabelUpdate={onLabelUpdate}
      onMessageCountChange={onMessageCountChange}
      onLatestAssistantMessage={onLatestAssistantMessage}
      modelConfig={modelConfig}
      didSwitchRuntimeDuringConversation={didSwitchRuntimeDuringConversation}
      codexThreadId={codexThreadId}
      onCodexThreadIdAssigned={onCodexThreadIdAssigned}
      onBlockedThread={onBlockedThread}
      workspacePath={workspacePath}
      verifyProject={verifyProject}
      startupId={nativeLocal ? undefined : startupId}
      requestId={nativeLocal ? undefined : requestId}
      initialMessage={nativeLocal ? undefined : initialMessage}
      systemPrompt={systemPrompt}
      emptyLabel={emptyLabel}
      isEditorPane={isEditorPane}
      onStartupConsumed={onStartupConsumed}
      suggestionOverlayHeight={suggestionOverlayHeight}
      onSuggestionOverlayOpacityChange={onSuggestionOverlayOpacityChange}
      readOnly={readOnly}
      onOpenModels={onOpenModels}
      allowConversationRestart={allowConversationRestart}
    />
  );
}

const AgentThreadChatContext = createContext<UseChatReturn | null>(null);
type AgentThreadRuntimeProps = Parameters<typeof AgentThreadWithRuntime>[0];

function AgentThreadRuntimeBridge({ browserProjectHost, ...props }: AgentThreadRuntimeProps & {
  browserProjectHost: BrowserProjectHost | null;
}) {
  return browserProjectHost
    ? <BrowserProjectChatBridge {...props} browserProjectHost={browserProjectHost} />
    : <DesktopChatBridge {...props} />;
}

function BrowserProjectChatBridge({ browserProjectHost, ...props }: AgentThreadRuntimeProps & {
  browserProjectHost: BrowserProjectHost;
}) {
  if (props.codexThreadId && props.codexThreadId !== browserProjectHost.session.threadId)
    throw new Error('Browser project chat thread does not match the active session');
  const chat = useChat(props.modelConfig.profileId || '', {
    agentId: props.agentId,
    callerToken: props.callerToken,
    browserSession: browserProjectHost.session,
    initialThreadId: browserProjectHost.session.threadId,
    workspacePath: browserProjectHost.workspacePath,
  });
  return <AgentThreadChatContext.Provider value={chat}>
    <AgentThreadWithRuntime {...props} browserProject />
  </AgentThreadChatContext.Provider>;
}

function DesktopChatBridge(props: AgentThreadRuntimeProps) {
  const handleCommittedUserMessage = useCallback(({ text }: { text: string }) => {
    const pendingInput = findAgentPendingInputBySubmittedText(
      props.agentId, text, ['afterNextTool', 'interrupting'],
    );
    if (!pendingInput) return false;
    removeAgentPendingInput(props.agentId, pendingInput.id);
    setLastSentContext(props.agentId, pendingInput.contextSnapshot);
    return true;
  }, [props.agentId]);
  const { modelConfig, verifyProject } = props;
  const verifyRecovery = useCallback(async () => {
    if (!modelConfig.profileId || !modelConfig.destinationRevision || (verifyProject && !await verifyProject())) return false;
    const saved = await profiles.get(modelConfig.profileId);
    return !!saved && saved.id === modelConfig.profileId && saved.destinationRevision === modelConfig.destinationRevision
      && saved.provider === modelConfig.provider && saved.providerId === modelConfig.providerId
      && saved.modelId === modelConfig.modelId && saved.codexProfileId === modelConfig.codexProfileId
      && saved.baseURL === modelConfig.baseURL && (!isNativeLocal(saved) || matchesNativeLocal(saved, saved.id));
  }, [modelConfig, verifyProject]);
  const verifyLocalHistory = useCallback(async (cwd: string) => {
    if (!cwd || cwd !== props.workspacePath || !modelConfig.destinationRevision
      || !matchesNativeLocal(modelConfig, modelConfig.profileId)) return false;
    const catalog = await getNativeLocal()?.list();
    const items = catalog?.models.filter(item => item.id === modelConfig.modelId);
    if (!catalog?.engineAvailable || items?.length !== 1 || !items[0].downloaded) return false;
    const saved = (await profiles.list()).profiles.filter((profile: Profile) => profile.id === modelConfig.profileId);
    return saved.length === 1 && saved[0].destinationRevision === modelConfig.destinationRevision
      && saved[0].harness === modelConfig.harness && matchesNativeLocal(saved[0], saved[0].id);
  }, [modelConfig, props.workspacePath]);
  const chat = useChat(props.modelConfig.profileId || '', {
    verifyRecovery,
    // Simple has its own project verifier and a separate control workspace.
    verifyLocalHistory: verifyProject ? undefined : verifyLocalHistory,
    agentId: props.agentId,
    callerToken: props.callerToken,
    retiredModel: isRetiredModel(props.modelConfig),
    destinationRevision: props.modelConfig.destinationRevision,
    model: props.modelConfig.modelId,
    codexProfileId: props.modelConfig.codexProfileId,
    customEndpoint: props.modelConfig.baseURL,
    customApiKey: props.modelConfig.apiKey,
    reasoningEffort: props.modelConfig.reasoningEffort,
    initialThreadId: props.codexThreadId,
    workspacePath: props.workspacePath,
    system: props.systemPrompt,
    onCommittedUserMessage: handleCommittedUserMessage,
  });
  useEffect(() => {
    const blocked = chat.historyLoaded && (chat.historyBlocked || chat.retiredThread)
      && chat.threadId === props.codexThreadId;
    props.onBlockedThread?.(blocked ? chat.threadId : null, props.callerToken);
  }, [chat.historyLoaded, chat.historyBlocked, chat.retiredThread, chat.threadId,
    props.codexThreadId, props.callerToken, props.onBlockedThread]);
  return <AgentThreadChatContext.Provider value={chat}>
      <AgentThreadWithRuntime {...props} />
    </AgentThreadChatContext.Provider>;
}

function AgentThreadWithRuntime({
  agentId,
  callerToken,
  workspacePath,
  isVisible,
  onLabelUpdate,
  onMessageCountChange,
  onLatestAssistantMessage,
  modelConfig,
  didSwitchRuntimeDuringConversation,
  codexThreadId,
  onCodexThreadIdAssigned,
  startupId,
  requestId,
  initialMessage,
  systemPrompt,
  emptyLabel,
  isEditorPane,
  onStartupConsumed,
  suggestionOverlayHeight,
  onSuggestionOverlayOpacityChange,
  readOnly,
  onOpenModels,
  allowConversationRestart,
  browserProject = false,
}: {
  agentId: string;
  isVisible: boolean;
  callerToken: string;
  onLabelUpdate?: (agentId: string, label: string, isRunning: boolean) => void;
  onMessageCountChange?: (agentId: string, count: number) => void;
  onLatestAssistantMessage?: (text: string, messageId: string) => void;
  modelConfig: AgentModelConfig;
  didSwitchRuntimeDuringConversation?: boolean;
  codexThreadId?: string;
  onCodexThreadIdAssigned?: (agentId: string, threadId: string) => void;
  onBlockedThread?: (threadId: string | null, caller: string) => void;
  workspacePath?: string;
  verifyProject?: () => Promise<boolean>;
  startupId?: string;
  requestId?: string;
  initialMessage?: string;
  systemPrompt?: string;
  emptyLabel: string;
  isEditorPane?: boolean;
  onStartupConsumed?: (agentId: string, startupId: string) => void;
  suggestionOverlayHeight?: number;
  onSuggestionOverlayOpacityChange?: (opacity: number) => void;
  readOnly: boolean;
  onOpenModels?: () => void;
  allowConversationRestart: boolean;
  browserProject?: boolean;
}) {
  const { showToast } = useToast();
  const {
    messages,
    streamingMessage,
    historyLoaded: historyFinished,
    historyBlocked,
    retiredThread,
    hasOlderHistory,
    loadingOlderHistory,
    loadOlderHistory,
    isStreaming,
    error,
    errorDetails,
    errorEndpointBaseUrl,
    retrying,
    recovery,
    windowsSandboxInactive,
    slowFirstReply,
    planChecklist,
    showError: showChatError,
    sendMessage: rawSendMessage,
    stopGeneration,
    stopBackgroundProcess,
    threadId,
    observedActiveTurnId,
  } = useContext(AgentThreadChatContext)!;
  const historyLoaded = historyFinished && !historyBlocked;
  const origin = useMemo(() => ({
    workspace: workspacePath, caller: callerToken, thread: codexThreadId ?? threadId ?? undefined,
    revision: browserProject ? callerToken : modelConfig.destinationRevision,
  }), [workspacePath, callerToken, codexThreadId, threadId, browserProject, modelConfig.destinationRevision,
    modelConfig.profileId, modelConfig.provider, modelConfig.providerId, modelConfig.modelId,
    modelConfig.baseURL, modelConfig.codexProfileId]);
  useLayoutEffect(() => registerPendingOrigin(agentId, origin), [agentId, origin]);

  const validatePending = useCallback(async (id: string) => {
    let valid = !!origin.revision;
    if (valid && !browserProject) {
      try {
        const profile = modelConfig.profileId && await profiles.get(modelConfig.profileId);
        valid = !!profile && profile.id === modelConfig.profileId && profile.destinationRevision === origin.revision
          && profile.provider === modelConfig.provider && profile.providerId === modelConfig.providerId
          && profile.modelId === modelConfig.modelId && profile.codexProfileId === modelConfig.codexProfileId
          && profile.baseURL === modelConfig.baseURL;
      } catch {
        valid = false;
      }
    }
    const item = getAgentPendingInputs(agentId).find(input => input.id === id);
    if (!item || item.origin !== origin || item.heldForRetiredModel) return false;
    if (valid && pendingOrigin(agentId) === origin) return true;
    updateAgentPendingInput(agentId, id, input => ({ ...input, heldForRetiredModel: true }));
    return false;
  }, [agentId, browserProject, modelConfig, origin]);

  const retired = retiredThread || isRetiredModel(modelConfig);
  const reportedAssistantMessageRef = useRef<string | null>(null);
  const pendingInputs = useSyncExternalStore(
    subscribeAgentPendingInputs,
    () => getAgentPendingInputs(agentId),
    () => getAgentPendingInputs(agentId),
  );

  useEffect(() => {
    window.dispatchEvent(new CustomEvent('persistent-layer:plan-update', {
      detail: {
        agentId,
        planChecklist,
      } satisfies { agentId: string; planChecklist: PlanChecklistState | null },
    }));
  }, [agentId, planChecklist]);

  const layout = useContext(LayoutContext);
  const layoutRef = useRef(layout);

  const voiceResetRef = useRef<{ enabled: boolean; phrase: string }>({
    enabled: false,
    phrase: '',
  });
  const consumedStartupIdsRef = useRef<Set<string>>(new Set());
  const pendingStartupConsumeIdsRef = useRef<Set<string>>(new Set());
  const closeOnStartupCompletionRef = useRef(false);
  const startupRunStartedRef = useRef(false);
  const startupCompletionRequestIdRef = useRef<string | null>(null);
  const currentTurnId = streamingMessage?.serverMessageId ?? observedActiveTurnId ?? null;

  useEffect(() => {
    layoutRef.current = layout;
  }, [layout]);

  useEffect(() => {
    let canceled = false;
    if (browserProject) return;

    void ttsIpc.getSettings()
      .then((response: TtsGetSettingsResponse) => {
        if (canceled) return;
        voiceResetRef.current = {
          enabled: response.settings.voiceResetEnabled,
          phrase: response.settings.voiceResetPhrase,
        };
      })
      .catch(() => {});

    const unsubscribe = ttsIpc.onSettingsChanged((event: TtsSettingsChangedEvent) => {
      voiceResetRef.current = {
        enabled: event.settings.voiceResetEnabled,
        phrase: event.settings.voiceResetPhrase,
      };
    });

    return () => {
      canceled = true;
      unsubscribe();
    };
  }, [browserProject]);

  useEffect(() => {
    if (startupCompletionRequestIdRef.current && isStreaming) {
      startupRunStartedRef.current = true;
      return;
    }

    if (!startupCompletionRequestIdRef.current || isStreaming || !startupRunStartedRef.current) {
      return;
    }

    const completionError = error ? String(error) : undefined;
    if (!threadId && !completionError) {
      return;
    }

    const completedRequestId = startupCompletionRequestIdRef.current;
    startupRunStartedRef.current = false;
    startupCompletionRequestIdRef.current = null;
    void agentTabs.completed({
      requestId: completedRequestId,
      ...(threadId ? { threadId } : {}),
      ...(completionError ? { error: completionError } : {}),
      messages,
    }).catch((error: unknown) => {
      console.error('[AgentThread] Failed to report startup completion', {
        agentId,
        requestId: completedRequestId,
        error,
      });
    });

    if (!closeOnStartupCompletionRef.current) {
      return;
    }
    closeOnStartupCompletionRef.current = false;
    layoutRef.current?.closeTab(agentId);
  }, [agentId, error, isStreaming, messages, threadId]);

  const nativeLocal = isNativeLocal(modelConfig);
  const enrichMessageWithRuntimeContext = useCallback((text: string) => {
    if (browserProject || nativeLocal) return text;
    const ctx = layoutRef.current?.getWorkstationContext();
    if (!ctx) {
      return text;
    }

    const formatted = formatWorkstationContext(ctx);
    return `<${WORKSTATION_CONTEXT_TAG}>\n${formatted}\n</${WORKSTATION_CONTEXT_TAG}>\n${text}`;
  }, [browserProject, nativeLocal]);

  const dispatchRuntimeMessage = useCallback((
    runtimeText: string,
    plainText: string,
    options?: SendMessageOverrides,
  ) => {
    if (retired || !historyLoaded) return false;
    if (browserProject && options?.attachments?.length) {
      showChatError('Browser project image attachments are unavailable');
      return;
    }
    const { enabled, phrase } = voiceResetRef.current;
    if (enabled && phrase && plainText.toLowerCase().includes(phrase.toLowerCase())) {
      console.log('[VoiceReset] phrase matched — resetting agent tab', agentId);
      layoutRef.current?.resetAgentTab(agentId, { autoStartVoiceMode: true });
      return;
    }

    return rawSendMessage(runtimeText, options);
  }, [
    agentId,
    browserProject,
    retired,
    historyLoaded,
    rawSendMessage,
    showChatError,
  ]);

  const sendMessage = useCallback((
    text: string,
    options?: {
      workspacePath?: string | null;
      attachments?: import('../../src/lib/codex/api-types').StreamImageAttachment[];
      messageSource?: MessageSendSource | null;
    },
  ) => {
    dispatchRuntimeMessage(
      enrichMessageWithRuntimeContext(text),
      text,
      options,
    );
  }, [dispatchRuntimeMessage, enrichMessageWithRuntimeContext]);

  useEffect(() => {
    const activeStartupId = startupId;
    if (retired || !activeStartupId) {
      return;
    }
    const startupIsReady = shouldConsumeProgrammaticStartup({
      startupId: activeStartupId,
      hasConsumedStartup: consumedStartupIdsRef.current.has(activeStartupId)
        || pendingStartupConsumeIdsRef.current.has(activeStartupId),
      messagesLength: messages.length,
      isStreaming,
      historyLoaded,
    });
    if (!startupIsReady) {
      console.info('[AgentThread] Startup pending', {
        agentId,
        startupId: activeStartupId,
        hasConsumedStartup: consumedStartupIdsRef.current.has(activeStartupId)
          || pendingStartupConsumeIdsRef.current.has(activeStartupId),
        messagesLength: messages.length,
        isStreaming,
        historyLoaded,
      });
      return;
    }

    pendingStartupConsumeIdsRef.current.add(activeStartupId);
    console.info('[AgentThread] Consuming startup', {
      agentId,
      startupId: activeStartupId,
    });
    void agentTabs.consumeStartup({
      agentId,
      startupId: activeStartupId,
    }).then((response: {
      success: boolean;
      startup: {
        initialMessage?: string;
        attachments?: import('../../src/lib/codex/api-types').StreamImageAttachment[];
        completionDisposition: 'keep_open' | 'close_tab';
      } | null;
      error?: string;
    }) => {
      pendingStartupConsumeIdsRef.current.delete(activeStartupId);
      if (!response.success) {
        console.error('[AgentThread] Failed to consume startup', {
          agentId,
          startupId: activeStartupId,
          error: response.error,
        });
        return;
      }

      consumedStartupIdsRef.current.add(activeStartupId);
      onStartupConsumed?.(agentId, activeStartupId);

      const startup = response.startup;
      if (!startup?.initialMessage) {
        console.info('[AgentThread] Startup consumed without initial message', {
          agentId,
          startupId: activeStartupId,
        });
        return;
      }

      closeOnStartupCompletionRef.current = startup.completionDisposition === 'close_tab';
      startupCompletionRequestIdRef.current = activeStartupId;
      startupRunStartedRef.current = false;
      const sendStartupMessage = systemPrompt?.trim()
        ? (messageText: string, sendOptions?: {
            attachments?: StreamImageAttachment[];
            workspacePath?: string | null;
            messageSource?: MessageSendSource | null;
          }) => dispatchRuntimeMessage(messageText, messageText, sendOptions)
        : sendMessage;
      console.info('[AgentThread] Sending startup message', {
        agentId,
        startupId: activeStartupId,
        hasAttachments: Boolean(startup.attachments?.length),
        completionDisposition: startup.completionDisposition,
      });
      sendStartupMessage(startup.initialMessage, {
        attachments: startup.attachments,
      });
    }).catch((error: unknown) => {
      pendingStartupConsumeIdsRef.current.delete(activeStartupId);
      console.error('[AgentThread] Startup consume threw', {
        agentId,
        startupId: activeStartupId,
        error,
      });
    });
  }, [
    agentId,
    historyLoaded,
    isStreaming,
    messages.length,
    onStartupConsumed,
    retired,
    rawSendMessage,
    sendMessage,
    startupId,
    systemPrompt,
  ]);

  const [readAssistantMessages, setReadAssistantMessages] = useState(false);
  const ttsSentenceStateRef = useRef<{
    messageId: string | null;
    consumedChars: number;
    remainder: string;
    sentenceIndex: number;
  }>({
    messageId: null,
    consumedChars: 0,
    remainder: '',
    sentenceIndex: 0,
  });
  const wasStreamingRef = useRef(false);
  const skipNextTtsFlushRef = useRef(false);

  const allMessages = streamingMessage ? [...messages, streamingMessage] : messages;
  const hasInitializedActivityRef = useRef(false);
  const previousMessageCountRef = useRef(0);
  const unreadCountRef = useRef(0);
  const staleThreadToastRef = useRef<string | null>(null);
  const activityAgentIdRef = useRef<string>(agentId);
  const hydratedHistoryRef = useRef(false);
  const lastReportedPreviewRef = useRef('');
  const lastReportedMsgCountRef = useRef(0);
  const lastLiveUpdatedAtRef = useRef<string | null>(null);

  if (activityAgentIdRef.current !== agentId) {
    activityAgentIdRef.current = agentId;
    hydratedHistoryRef.current = false;
    lastReportedPreviewRef.current = '';
    lastReportedMsgCountRef.current = 0;
    lastLiveUpdatedAtRef.current = null;
  }

  const resetTtsSentenceState = useCallback(() => {
    ttsSentenceStateRef.current = {
      messageId: null,
      consumedChars: 0,
      remainder: '',
      sentenceIndex: 0,
    };
  }, []);

  const enqueueAssistantSentence = useCallback((text: string, messageId: string, sentenceIndex: number) => {
    const detail: AssistantTtsSentenceEnqueueDetail = {
      text,
      messageId,
      sentenceIndex,
      source: 'assistant-auto',
    };
    window.dispatchEvent(new CustomEvent<AssistantTtsSentenceEnqueueDetail>(ASSISTANT_TTS_ENQUEUE_EVENT, { detail }));
  }, []);

  useEffect(() => {
    const handleStop = () => {
      skipNextTtsFlushRef.current = true;
      resetTtsSentenceState();
    };

    window.addEventListener(ASSISTANT_TTS_STOP_EVENT, handleStop);
    return () => {
      window.removeEventListener(ASSISTANT_TTS_STOP_EVENT, handleStop);
    };
  }, [resetTtsSentenceState]);

  useEffect(() => {
    let canceled = false;
    if (browserProject) return;

    void ttsIpc.getSettings()
      .then((response: TtsGetSettingsResponse) => {
        if (canceled) return;
        setReadAssistantMessages(response.settings.readAssistantMessages);
      })
      .catch((error: unknown) => {
        console.error('[TTS] Failed to load settings for assistant auto-read:', error);
      });

    const unsubscribe = ttsIpc.onSettingsChanged((event: TtsSettingsChangedEvent) => {
      setReadAssistantMessages(event.settings.readAssistantMessages);
    });

    return () => {
      canceled = true;
      unsubscribe();
    };
  }, [browserProject]);

  useEffect(() => {
    if (readAssistantMessages) return;
    resetTtsSentenceState();
  }, [readAssistantMessages, resetTtsSentenceState]);

  useEffect(() => {
    if (!readAssistantMessages) {
      wasStreamingRef.current = isStreaming;
      return;
    }

    const state = ttsSentenceStateRef.current;
    const assistantStreamingMessage = streamingMessage && streamingMessage.role === 'assistant'
      ? streamingMessage
      : null;

    if (assistantStreamingMessage) {
      if (state.messageId !== assistantStreamingMessage.id) {
        state.messageId = assistantStreamingMessage.id;
        state.consumedChars = 0;
        state.remainder = '';
        state.sentenceIndex = 0;
        skipNextTtsFlushRef.current = false;
      }

      const content = textContent(assistantStreamingMessage) ?? '';
      if (content.length < state.consumedChars) {
        state.consumedChars = 0;
        state.remainder = '';
      }

      const delta = content.slice(state.consumedChars);
      state.consumedChars = content.length;

      if (delta.length > 0) {
        const splitResult = splitStreamingTextIntoSentences(`${state.remainder}${delta}`);
        state.remainder = splitResult.remainder;
        for (const sentence of splitResult.completedSentences) {
          const spokenSentence = stripMarkdownForTts(sentence);
          if (spokenSentence.length === 0) {
            continue;
          }
          enqueueAssistantSentence(spokenSentence, assistantStreamingMessage.id, state.sentenceIndex);
          state.sentenceIndex += 1;
        }
      }
    }

    if (wasStreamingRef.current && !isStreaming && state.messageId) {
      if (!skipNextTtsFlushRef.current) {
        const tailSentence = flushSentenceRemainder(state.remainder);
        if (tailSentence) {
          const spokenSentence = stripMarkdownForTts(tailSentence);
          if (spokenSentence.length > 0) {
            enqueueAssistantSentence(spokenSentence, state.messageId, state.sentenceIndex);
          }
        }
      }
      skipNextTtsFlushRef.current = false;
      resetTtsSentenceState();
    }

    wasStreamingRef.current = isStreaming;
  }, [
    enqueueAssistantSentence,
    isStreaming,
    readAssistantMessages,
    resetTtsSentenceState,
    streamingMessage,
  ]);

  const queuePendingInput = useCallback(async (
    text: string,
    options?: {
      workspacePath?: string | null;
      contextSnapshot?: AgentPendingInput["contextSnapshot"];
      messageSource?: MessageSendSource | null;
      stage?: AgentPendingInput["stage"];
    },
  ): Promise<{ success: boolean }> => {
    const previewText = text.trim();
    if (!previewText) {
      return { success: false };
    }

    const stage = options?.stage ?? 'endOfTurn';
    addAgentPendingInput({
      id: crypto.randomUUID(),
      agentId,
      draftText: text,
      previewText,
      messageText: text,
      afterNextToolState: stage === 'afterNextTool' ? 'local' : null,
      submittedText: null,
      workspacePath: options?.workspacePath,
      contextSnapshot: options?.contextSnapshot ?? null,
      messageSource: options?.messageSource ?? null,
      stage,
      createdAt: Date.now(),
    });
    return { success: true };
  }, [agentId]);

  const steerPendingInput = useCallback(async (pendingInputId: string): Promise<void> => {
    const pendingInput = getAgentPendingInputs(agentId).find((input) => input.id === pendingInputId);
    if (retired || !historyLoaded || !pendingInput || pendingInput.heldForRetiredModel) {
      return;
    }

    if (pendingInput.stage !== 'afterNextTool' || isAgentPendingInputSteerLocked(pendingInput)) {
      return;
    }

    if (!isStreaming) {
      updateAgentPendingInput(agentId, pendingInputId, (input) => ({
        ...input,
        stage: 'endOfTurn',
        afterNextToolState: null,
        submittedText: null,
      }));
      return;
    }

    if (!threadId || !currentTurnId) {
      return;
    }

    const runtimeText = enrichMessageWithRuntimeContext(pendingInput.messageText);
    updateAgentPendingInput(agentId, pendingInputId, (input) => ({
      ...input,
      submittedText: normalizeAgentPendingInputSubmittedText(runtimeText),
      stage: 'afterNextTool',
      afterNextToolState: 'submitting',
    }));

    const extracted = extractSkillMentionsFromText(runtimeText);

    const queueUnsentSteer = () => {
      updateAgentPendingInput(agentId, pendingInputId, (input) => ({
        ...input,
        stage: 'endOfTurn',
        afterNextToolState: null,
        submittedText: null,
      }));
    };

    const holdUnconfirmedSteer = () => {
      updateAgentPendingInput(agentId, pendingInputId, (input) => ({
        ...input,
        afterNextToolState: 'unconfirmed',
        submittedText: null,
      }));
      showToast(tr('thread.toast.afterToolCallSubmitFailed'), 'error', 7000);
    };

    let steerUrl: string;
    try {
      steerUrl = await getApiUrl('/api/agent/chat/steer');
    } catch {
      queueUnsentSteer();
      return;
    }

    // Profile sync may have held or removed the draft during URL lookup.
    if (!(await validatePending(pendingInputId)) || pendingOrigin(agentId) !== origin) {
      queueUnsentSteer();
      return;
    }
    let response: Response;
    try {
      response = await fetch(steerUrl, {
        method: 'POST',
        credentials: 'include',
        signal: AbortSignal.timeout(30_000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          threadId,
          turnId: currentTurnId,
          // Reserve the original input ID. A lost reply is not permission to resend.
          clientUserMessageId: pendingInputId,
          message: extracted.text,
          skills: extracted.skills,
        }),
      });
    } catch {
      holdUnconfirmedSteer();
      return;
    }

    const payload = await response.json().catch(() => null) as {
      code?: string;
      ok?: boolean;
      turnId?: string;
    } | null;
    if (response.status === 409 && payload?.code === 'active_turn_not_steerable') {
      queueUnsentSteer();
      showToast(tr('thread.toast.midTurnFollowUpUnavailable'), 'info', 5000);
      return;
    }
    if (response.status !== 200 || payload?.ok !== true || payload.turnId !== currentTurnId) {
      holdUnconfirmedSteer();
      return;
    }

    updateAgentPendingInput(agentId, pendingInputId, (input) => ({
      ...input,
      submittedText: normalizeAgentPendingInputSubmittedText(runtimeText),
      stage: 'afterNextTool',
      afterNextToolState: 'submitted',
    }));
  }, [
    agentId,
    currentTurnId,
    origin,
    validatePending,
    retired,
    historyLoaded,
    enrichMessageWithRuntimeContext,
    isStreaming,
    showToast,
    threadId,
  ]);

  useEffect(() => {
    if (!isStreaming || !threadId || !currentTurnId) {
      return;
    }

    const pendingSteer = pendingInputs.find((input) => (
      input.stage === 'afterNextTool'
      && !input.heldForRetiredModel
      && input.afterNextToolState === 'local'
    ));
    if (!pendingSteer) {
      return;
    }

    void steerPendingInput(pendingSteer.id);
  }, [
    currentTurnId,
    isStreaming,
    pendingInputs,
    steerPendingInput,
    threadId,
  ]);

  useEffect(() => {
    const handleSend = (e: CustomEvent<AgentRuntimeSendDetail>) => {
      if (e.detail.tabId !== agentId) return;
      const text = e.detail.text.trim();
      const attachments = e.detail.attachments ?? [];
      if (!text && attachments.length === 0) return;
      if (isStreaming) {
        if (browserProject) {
          showToast('Wait for the browser project response before sending again.', 'error', 6000);
          return;
        }
        if (attachments.length > 0) {
          showToast(tr('thread.toast.imageFollowUpAfterResponse'), 'error', 7000);
          return;
        }
        void queuePendingInput(text, {
          workspacePath: e.detail.workspacePath,
          messageSource: e.detail.messageSource,
          stage: 'afterNextTool',
        });
        return;
      }
      sendMessage(text, {
        workspacePath: e.detail.workspacePath,
        attachments,
        messageSource: e.detail.messageSource,
      });
    };

    const handleSteer = (e: CustomEvent<AgentRuntimeSteerDetail>) => {
      if (e.detail.tabId !== agentId) return;
      void steerPendingInput(e.detail.pendingInputId);
    };

    const handleGetState = (e: CustomEvent<{ tabId: string; callback: (state: AgentRuntimeState) => void }>) => {
      if (e.detail.tabId !== agentId) return;
      e.detail.callback({
        isRunning: isStreaming,
        blockedReason: retired ? RETIRED_MODEL_MESSAGE
          : historyFinished && historyBlocked
            ? (error === tr('local.historyBlocked') || error === tr('local.historyRead') ? error : tr('errors.chat.threadHistoryLoadFailed'))
          : !historyLoaded ? 'Wait for chat history to load.' : undefined,
      });
    };

    const handleCancel = (e: CustomEvent<{ tabId: string; explicitStop?: boolean }>) => {
      if (e.detail.tabId !== agentId) return;
      updateAgentPendingInputs(agentId, moveUnlockedAfterNextToolInputsToEndOfTurn);
      stopGeneration(undefined, e.detail.explicitStop === true);
    };

    window.addEventListener('agent-runtime:send', handleSend as EventListener);
    window.addEventListener(AGENT_RUNTIME_STEER_EVENT, handleSteer as EventListener);
    window.addEventListener('agent-runtime:get-state', handleGetState as EventListener);
    window.addEventListener('agent-runtime:cancel', handleCancel as EventListener);

    return () => {
      window.removeEventListener('agent-runtime:send', handleSend as EventListener);
      window.removeEventListener(AGENT_RUNTIME_STEER_EVENT, handleSteer as EventListener);
      window.removeEventListener('agent-runtime:get-state', handleGetState as EventListener);
      window.removeEventListener('agent-runtime:cancel', handleCancel as EventListener);
    };
  }, [agentId, browserProject, error, historyFinished, historyBlocked, historyLoaded, retired, isStreaming, queuePendingInput, sendMessage, showToast, steerPendingInput, stopGeneration]);

  useEffect(() => {
    if (retired || (historyFinished && historyBlocked)) {
      holdRetiredAgentInputs(agentId);
      return;
    }
    if (isStreaming || !historyLoaded) return;

    if (hasLockedAfterNextToolPendingInput(pendingInputs)) {
      return;
    }

    if (pendingInputs.some((input) => !input.heldForRetiredModel && input.stage === 'afterNextTool')) {
      updateAgentPendingInputs(agentId, moveUnlockedAfterNextToolInputsToEndOfTurn);
      return;
    }

    const nextInput = getNextDispatchableAgentPendingInput(agentId);
    if (!nextInput) {
      return;
    }

    const runtimeText = enrichMessageWithRuntimeContext(nextInput.messageText);
    if (nextInput.origin !== origin || pendingOrigin(agentId) !== origin) return;
    dispatchRuntimeMessage(runtimeText, nextInput.messageText, {
      workspacePath: nextInput.workspacePath,
      messageSource: nextInput.messageSource,
      pendingDelivery: {
        validate: () => validatePending(nextInput.id),
        finish: delivered => {
          const item = getAgentPendingInputs(agentId).find(input => input.id === nextInput.id);
          if (!item || item.origin !== origin || item.heldForRetiredModel) return;
          if (!delivered || pendingOrigin(agentId) !== origin) {
            updateAgentPendingInput(agentId, item.id, input => ({ ...input, heldForRetiredModel: true }));
            return;
          }
          removeAgentPendingInput(agentId, item.id);
          setLastSentContext(agentId, item.contextSnapshot);
        },
      },
    });
  }, [
    agentId,
    dispatchRuntimeMessage,
    enrichMessageWithRuntimeContext,
    origin,
    validatePending,
    retired,
    historyFinished,
    historyBlocked,
    historyLoaded,
    isStreaming,
    pendingInputs,
  ]);

  const queueAfterNextTool = useCallback(async (text: string): Promise<{ success: boolean }> => {
    return queuePendingInput(text, { stage: 'afterNextTool' });
  }, [queuePendingInput]);

  const sendNow = useCallback((text: string) => {
    sendMessage(text);
  }, [sendMessage]);

  useAgentNotifications({
    agentId,
    isRunning: isStreaming,
    queueAfterNextTool,
    sendNow,
  });

  useEffect(() => {
    if (!threadId || !onCodexThreadIdAssigned) return;
    onCodexThreadIdAssigned(agentId, threadId);
  }, [agentId, onCodexThreadIdAssigned, threadId]);

  useEffect(() => {
    const recoveredThreadId = getRecoveredStaleThreadIdForToast({
      initialThreadId: codexThreadId,
      historyLoaded,
      threadId,
      messagesLength: messages.length,
      error,
    });
    if (!recoveredThreadId || staleThreadToastRef.current === recoveredThreadId) return;
    staleThreadToastRef.current = recoveredThreadId;
    showToast(tr('thread.toast.previousChatUnavailable'), 'info', 5000);
  }, [codexThreadId, error, historyLoaded, messages.length, showToast, threadId]);

  useEffect(() => {
    if (!onMessageCountChange) return;
    onMessageCountChange(agentId, messages.length);
  }, [messages.length, agentId, onMessageCountChange]);

  useEffect(() => {
    if (isStreaming || !onLatestAssistantMessage) return;
    const latest = [...messages].reverse().find((message) => message.role === 'assistant');
    if (!latest || latest.id === reportedAssistantMessageRef.current) return;
    const text = textContent(latest).trim();
    if (!text) return;
    reportedAssistantMessageRef.current = latest.id;
    onLatestAssistantMessage(text, latest.id);
  }, [isStreaming, messages, onLatestAssistantMessage]);

  useEffect(() => {
    if (!historyLoaded) return;

    const unreadCount = computeUnreadCount({
      hasInitialized: hasInitializedActivityRef.current,
      previousMessageCount: previousMessageCountRef.current,
      nextMessageCount: messages.length,
      previousUnreadCount: unreadCountRef.current,
      isVisible,
    });

    const prevUnread = unreadCountRef.current;
    const prevMsgCount = previousMessageCountRef.current;

    hasInitializedActivityRef.current = true;
    previousMessageCountRef.current = messages.length;
    unreadCountRef.current = unreadCount;

    // Skip store update if nothing actually changed — avoids a
    // feedback loop where a tab-switch visibility flip triggers
    // useAgentActivityMap → EditorLayout re-render → cascade.
    if (unreadCount === prevUnread && messages.length === prevMsgCount) return;

    updateAgentActivity(agentId, {
      messageCount: messages.length,
      unreadCount,
    });
    if (!browserProject) void agentTabs.reportActivity({
      agentId,
      activity: {
        messageCount: messages.length,
        unreadCount,
      },
    });
  }, [agentId, browserProject, historyLoaded, isVisible, messages.length]);

  useEffect(() => {
    const last = allMessages.length > 0 ? allMessages[allMessages.length - 1] : null;
    const lastMessagePreview = !nativeLocal && last
      ? stripWorkstationContext(textContent(last) || '').trim().slice(0, 200)
      : '';
    const label = nativeLocal ? 'Local' : lastMessagePreview ? lastMessagePreview.slice(0, 100) : emptyLabel;

    let updatedAt = lastLiveUpdatedAtRef.current;
    if (historyLoaded) {
      if (!hydratedHistoryRef.current) {
        hydratedHistoryRef.current = true;
        lastReportedPreviewRef.current = lastMessagePreview;
        lastReportedMsgCountRef.current = allMessages.length;
        if (isStreaming) {
          updatedAt = new Date().toISOString();
          lastLiveUpdatedAtRef.current = updatedAt;
        }
      } else {
        const hasLiveChange = isStreaming
          || allMessages.length > lastReportedMsgCountRef.current
          || lastMessagePreview !== lastReportedPreviewRef.current;
        if (hasLiveChange) {
          updatedAt = new Date().toISOString();
          lastLiveUpdatedAtRef.current = updatedAt;
        }
        lastReportedPreviewRef.current = lastMessagePreview;
        lastReportedMsgCountRef.current = allMessages.length;
      }
    }

    updateAgentActivity(agentId, {
      label,
      isRunning: isStreaming,
      lastMessagePreview,
      updatedAt,
    });
    if (!browserProject) void agentTabs.reportActivity({
      agentId,
      activity: {
        label,
        isRunning: isStreaming,
        lastMessagePreview,
        updatedAt,
      },
    });

    if (!onLabelUpdate) return;
    onLabelUpdate(agentId, label, isStreaming);
  }, [allMessages, agentId, browserProject, nativeLocal, emptyLabel, historyLoaded, onLabelUpdate, isStreaming]);

  useEffect(() => {
    return () => {
      removeAgentActivity(agentId);
    };
  }, [agentId]);

  const hasSentInitialRef = useRef(false);
  useEffect(() => {
    if (retired || !shouldSendInitialMessage({
      initialMessage,
      requestId,
      hasSentInitial: hasSentInitialRef.current,
      messagesLength: messages.length,
      isStreaming,
      historyLoaded,
    })) return;
    hasSentInitialRef.current = true;
    sendMessage(initialMessage!);
  }, [retired, initialMessage, requestId, messages.length, isStreaming, historyLoaded, sendMessage]);

  const setup = useContext(WindowsSetupContext);
  const showSandboxNotice = windowsSandboxInactive && !readOnly && !browserProject && !retired && historyLoaded;
  const openSettings = useMemo(() => {
    const openTab = layout?.openSettings;
    if (!onOpenModels) return openTab;
    return (pane?: string, section?: string) => {
      if (section === 'models') onOpenModels();
      else openTab?.(pane, section);
    };
  }, [layout?.openSettings, onOpenModels]);
  const startNewChatWithHistory = useCallback(() => {
    const prompt = buildConversationRestartPrompt(messages);
    const newAgentId = layoutRef.current?.resetAgentTab(agentId);
    if (!newAgentId) {
      return;
    }
    seedComposerForAgent(newAgentId, prompt);
  }, [agentId, messages]);

  return (
    <div
      className="agent-thread app-agent-thread-surface"
      data-testid={AGENT_THREAD_ID(agentId)}
      data-active={isVisible.toString()}
      style={{
        display: isVisible ? 'flex' : 'none',
        position: 'relative',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        width: '100%',
        overflow: 'hidden',
        background: 'transparent',
        color: 'var(--oa-text, var(--foreground))',
      }}
      data-agent-id={agentId}
      data-read-only={readOnly ? 'true' : undefined}
    >
      {threadId && !browserProject && !isMarketingDemoMode() ? <ThreadWakeIndicator threadId={threadId} /> : null}
      {slowFirstReply && <div role="status" className="px-4 py-2 text-ui-sm text-muted-foreground">
        {tr('threadError.waiting')}
      </div>}
      {showSandboxNotice && <WindowsSandboxAdvisory hasReviewAction={recovery?.sandboxBlocked} />}
      <ThreadMessages
        agentId={agentId}
        messages={messages}
        streamingMessage={streamingMessage}
        isStreaming={isStreaming}
        error={error}
        errorDetails={errorDetails}
        errorEndpointBaseUrl={errorEndpointBaseUrl}
        retrying={retrying}
        historyLoaded={historyFinished}
        hasOlderHistory={hasOlderHistory}
        loadingOlderHistory={loadingOlderHistory}
        onLoadOlderHistory={loadOlderHistory}
        activeThreadId={threadId}
        onStopBackgroundProcess={readOnly || browserProject ? undefined : stopBackgroundProcess}
        isEditorPane={isEditorPane}
        openSettings={readOnly ? undefined : openSettings}
        onStartNewChatWithHistory={readOnly || retired || !historyLoaded || !allowConversationRestart ? undefined : startNewChatWithHistory}
        recovery={readOnly || retired || !historyLoaded || (showSandboxNotice && setup?.awaitingResult)
          ? undefined : recovery}
        showProfileSwitchWarning={didSwitchRuntimeDuringConversation === true}
        suggestionOverlayHeight={suggestionOverlayHeight}
        onSuggestionOverlayOpacityChange={onSuggestionOverlayOpacityChange}
        providerLabel={
          modelConfig.provider === 'local'
            ? (modelConfig.codexProfileId ?? 'local')
            : modelConfig.provider === 'api'
              ? (findSupportedResponsesApiBaseUrlOption(modelConfig.baseURL)?.id ?? 'api')
              : modelConfig.provider
        }
      />
    </div>
  );
}
