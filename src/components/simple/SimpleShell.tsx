import { tr } from '@/i18n';
import { savedLocalPresentation } from '../../utils/nativeLocalPresentation';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Settings2,
} from "lucide-react";
import { animate, motion, useDragControls, useMotionValue } from "motion/react";
import { AgentThread } from "../../../agent/components/AgentThread";
import { Approvals } from "../Approvals";
import { getApprovalsSnapshot, refreshApprovals, subscribeApprovals } from "../../stores/approvalsStore";
import { ComposerArea } from "../../../agent/components/ComposerArea";
import { GOAL_CLEAR_UNAVAILABLE, isGoalClearCommand } from "../../../shared/goalClear";
import type { ComposerVoiceAdapter } from '../../../agent/components/composerVoiceAdapter';
import type { BaseTiptapComposerRef } from "../../../agent/components/composer/BaseTiptapComposer";
import { AgentMetadataProvider, type AgentMetadata } from "../../../agent/contexts/AgentMetadataContext";
import { AgentErrorProvider } from "../../../agent/contexts/AgentErrorContext";
import { createAgentCallerToken } from "../../utils/layoutHelpers";
import { isRemoteWorkstationHost, isWorkstationReadOnly } from "../../remote/workstationConnection";
import { ExperienceSectionContent } from "../settings/ExperienceSection";
import { ProfilesSectionContent } from "../settings/ProfilesSection";
import {
  getHostCapabilities,
  openFolderDialog,
  quickActions,
  simplePrimaryThread,
  simpleComposerState,
  windowIpc,
} from "@/ipc";
import { readAgentRuntimeState } from "../../../shared/agentEvents";
import { isNativeLocal, LOCAL_PROFILE_PREFIX } from "../../../shared/nativeLocal";
import { setLastSentContext } from "../../../agent/components/composer/ContextPreview";
import { getAgentPendingInputs, holdRetiredAgentInputs, subscribeAgentPendingInputs } from "../../stores/agentPendingInputStore";
import { useSimpleStoredProfile } from "./useSimpleStoredProfile";
import { useBrowserProjectHost } from "../../browser-project/host";
import { WindowsSetupContext } from "../../contexts/WindowsSetupContext";
import { BrowserProjectSettings } from "./BrowserProjectSettings";
import { VoiceModePicker } from "../settings/VoiceModePicker";
import { SimpleThemeSettings } from "./SimpleThemeSettings";
import { OrganizationConnection } from "../settings/OrganizationConnection";
import { SimpleFeedbackSettings } from "./SimpleFeedbackSettings";
import { SimpleWhatsNew } from "./SimpleWhatsNew";
import { SimpleChannelsSettings } from "./SimpleChannelsSettings";
import {
  simpleInterfaceClient,
  type SimplePresentation,
  type SimpleProject,
} from "./simpleInterfaceClient";

/** A fixed identity names the one conversation even when the shell is remounted. */
export const SIMPLE_PRIMARY_AGENT_ID = "simple-primary-agent";

type SimpleSurfaceMode =
  | "compact"
  | "conversation"
  | "presentation"
  | "settings";
type SimpleSettingsView = "main" | "models";
export function sendSimpleMessage(
  text: string,
  workspacePath: string,
  source?: string,
): void {
  if (!text.trim()) throw new Error("A message is required.");
  if (isGoalClearCommand(text)) throw new Error(GOAL_CLEAR_UNAVAILABLE);
  if (
    document.querySelector(
      '[data-simple-shell][data-primary-thread-error="true"]',
    )
  ) {
    throw new Error(
      "The primary conversation needs recovery before another message can be sent.",
    );
  }
  const state = readAgentRuntimeState(SIMPLE_PRIMARY_AGENT_ID);
  if (state?.blockedReason) throw new Error(state.blockedReason);
  if (!state)
    throw new Error(
      "The primary conversation is not ready. Try again shortly.",
    );
  const attributedText = source?.trim()
    ? `[From ${source.trim()}]\n${text}`
    : text;
  window.dispatchEvent(
    new CustomEvent("agent-runtime:send", {
      detail: {
        tabId: SIMPLE_PRIMARY_AGENT_ID,
        text: attributedText,
        workspacePath,
        messageSource: source,
      },
    }),
  );
}

interface SimpleShellProps {
  /** Desktop injects native voice; embedded browser projects may omit it. */
  voiceAdapter?: ComposerVoiceAdapter;
  firstRunSession?: boolean;
  workspacePath: string;
  initialThreadId: string | null;
  onPrimaryChanged?: (threadId: string | null) => void;
  onBindThread: (threadId: string) => void | Promise<void>;
  onOpenSettings: () => void;
  settingsOpen: boolean;
  onCloseSettings: () => void;
  feedbackVisible: boolean;
  onFeedbackVisibilityChange: (visible: boolean) => Promise<void>;
  onLeaveFeedback: () => void;
  canvas: ReactNode;
}

/** Simple is a separate surface: no explorer, tabs, sidebars, or second-chat affordances. */
export function SimpleShell({
  voiceAdapter,
  firstRunSession = false,
  workspacePath,
  initialThreadId,
  onBindThread,
  onPrimaryChanged,
  onOpenSettings,
  settingsOpen,
  onCloseSettings,
  feedbackVisible,
  onFeedbackVisibilityChange,
  onLeaveFeedback,
  canvas,
}: SimpleShellProps) {
  const [surfaceMode, setSurfaceMode] = useState<SimpleSurfaceMode>(
    settingsOpen ? "settings" : "compact",
  );
  const [lastExpandedSurfaceMode, setLastExpandedSurfaceMode] = useState<
    Exclude<SimpleSurfaceMode, "compact">
  >(settingsOpen ? "settings" : "conversation");
  const setup = useContext(WindowsSetupContext);
  const [settingsView, setSettingsView] = useState<SimpleSettingsView>("main");
  const [threadId, setThreadId] = useState<string | null>(initialThreadId);
  const [approvalCount, setApprovalCount] = useState(0);
  const [whatsNewVisible, setWhatsNewVisible] = useState(false);
  useEffect(() => {
    if (whatsNewVisible) {
      setSurfaceMode((current) => current === "compact" ? "conversation" : current);
    }
  }, [whatsNewVisible]);
  useEffect(() => {
    if (approvalCount > 0) {
      setSurfaceMode((current) => current === "compact" ? "conversation" : current);
    }
  }, [approvalCount]);
  useEffect(() => {
    const update = () => setApprovalCount(getApprovalsSnapshot().filter((approval) =>
      threadId !== null && (approval.owner?.identity.threadId ?? approval.context?.threadId) === threadId,
    ).length);
    const unsubscribe = subscribeApprovals(update);
    void refreshApprovals().catch(() => {});
    return unsubscribe;
  }, [threadId]);
  const [hasDraft, setHasDraft] = useState(false);
  const storedProfile = useSimpleStoredProfile(threadId !== null || hasDraft);
  const modelConfig = storedProfile.modelConfig;
  const modelStatus = storedProfile.status;
  const nativeLocal = !!modelConfig && isNativeLocal(modelConfig);
  const profiles = storedProfile.availableProfiles;
  const selectedProfileId = storedProfile.profileId;
  const modelError = storedProfile.selectionError;
  const modelPending = storedProfile.selecting;
  const [project, setProject] = useState<SimpleProject | null>(null);
  const [recentProjects, setRecentProjects] = useState<SimpleProject[]>([]);
  const [projectPending, setProjectPending] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [presentation, setPresentation] = useState<SimplePresentation | null>(
    null,
  );
  const [presentationImageUrl, setPresentationImageUrl] = useState<
    string | null
  >(null);
  const seenPresentationId = useRef<string | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [activitySummary, setActivitySummary] = useState("Ready");
  const [messageCount, setMessageCount] = useState(0);
  const [persistenceError, setPersistenceError] = useState(false);
  const [overlayError, setOverlayError] = useState<string | null>(null);
  const [ownsComposer, setOwnsComposer] = useState(true);
  const composerRef = useRef<BaseTiptapComposerRef>(null);
  const [initialDraft, setInitialDraft] = useState("");
  const dragBoundsRef = useRef<HTMLDivElement | null>(null);
  const dragControls = useDragControls();
  const dragX = useMotionValue(0);
  const dragY = useMotionValue(0);
  const [blocked, setBlocked] = useState<{ id: string; caller: string } | null>(null);
  const reportBlocked = useCallback((id: string | null, caller: string) => {
    setBlocked(id ? { id, caller } : null);
  }, []);
  const pendingInputs = useSyncExternalStore(subscribeAgentPendingInputs,
    () => getAgentPendingInputs(SIMPLE_PRIMARY_AGENT_ID));
  const previousDrafts = pendingInputs.filter(input => input.heldForRetiredModel &&
    (input.origin?.workspace ?? input.workspacePath) === workspacePath);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [conversation, setConversation] = useState(0);
  const busy = useRef(false);
  const callerToken = useMemo(() => createAgentCallerToken(), [conversation, workspacePath, selectedProfileId, modelConfig?.destinationRevision,
    modelConfig?.modelId, modelConfig?.provider, modelConfig?.providerId, modelConfig?.baseURL, modelConfig?.codexProfileId]);
  const canDetach = !!threadId && blocked?.id === threadId && blocked.caller === callerToken;
  const owner = useMemo(() => ({}), [callerToken, threadId, initialThreadId, modelPending, canDetach]);
  const currentOwner = useRef<object | null>(null);
  useLayoutEffect(() => {
    currentOwner.current = owner;
    return () => { currentOwner.current = null; };
  }, [owner]);
  const lastRoute = useRef<typeof modelConfig>(null);
  useLayoutEffect(() => {
    if (!modelConfig) {
      // A missing selection can mean the old profile disappeared before
      // migration could identify it. Hold its work before the next mount.
      if (modelStatus === "missing") holdRetiredAgentInputs(SIMPLE_PRIMARY_AGENT_ID);
      return;
    }
    const prior = lastRoute.current;
    if ((!prior && nativeLocal) || (prior && (prior.destinationRevision !== modelConfig.destinationRevision || prior.profileId !== modelConfig.profileId || prior.modelId !== modelConfig.modelId
        || prior.provider !== modelConfig.provider || prior.providerId !== modelConfig.providerId
        || prior.baseURL !== modelConfig.baseURL || prior.codexProfileId !== modelConfig.codexProfileId))) {
      setLastSentContext(SIMPLE_PRIMARY_AGENT_ID, null);
      holdRetiredAgentInputs(SIMPLE_PRIMARY_AGENT_ID);
    }
    lastRoute.current = modelConfig;
  }, [modelConfig, modelStatus, nativeLocal]);
  const readOnly = isWorkstationReadOnly();
  const browserHost = useBrowserProjectHost();
  const browserDraft = !!browserHost && hasDraft;

  useEffect(() => {
    setThreadId(initialThreadId);
  }, [initialThreadId]);

  useEffect(() => {
    if (typeof windowIpc.onFocusChanged !== "function") return;
    return windowIpc.onFocusChanged(({ focused }: { focused: boolean }) =>
      setOwnsComposer(focused),
    );
  }, []);

  useEffect(() => {
    // The shared overlay draft has no profile identity. Never replay it in Local.
    if (modelStatus !== "ready") return;
    if (nativeLocal) {
      setInitialDraft("");
      setHasDraft(false);
      return;
    }
    let alive = true;
    let changed = false;
    void simpleComposerState
      .get()
      .then(({ draft }) => {
        if (!alive || changed) return;
        setHasDraft(!!draft);
        setInitialDraft(draft);
        composerRef.current?.setContent(draft);
      })
      .catch(() => {
        /* Older desktop/browser hosts may not expose the optional draft bridge yet. */
      });
    let unsubscribe = () => {};
    try {
      unsubscribe = simpleComposerState.onChanged(({ draft }) => {
        if (!alive) return;
        changed = true;
        setHasDraft(!!draft);
        setInitialDraft(draft);
        if (composerRef.current?.getContent() !== draft)
          composerRef.current?.setContent(draft);
      });
    } catch {
      /* Keep the local composer usable if the host has not restarted its preload yet. */
    }
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [conversation, nativeLocal, modelStatus]);

  const persistComposerDraft = useCallback((draft: string) => {
    setHasDraft(!!draft);
    if (nativeLocal) return;
    void simpleComposerState.set({ draft }).catch(() => {
      /* Draft syncing is a handoff enhancement; sending locally must remain available. */
    });
  }, [nativeLocal]);

  useEffect(() => {
    if (settingsOpen) setSurfaceMode("settings");
    else
      setSurfaceMode((current) =>
        current === "settings" ? "compact" : current,
      );
  }, [settingsOpen]);

  useEffect(
    () =>
      simplePrimaryThread.onOverlaySubmit(({ text, interfacePath }) => {
        try {
          sendSimpleMessage(
            text,
            workspacePath,
            interfacePath
              ? `desktop overlay while viewing ${interfacePath}`
              : "desktop overlay",
          );
          setOverlayError(null);
        } catch (error) {
          setOverlayError(
            error instanceof Error
              ? error.message
              : "Could not send from the overlay.",
          );
          setSurfaceMode("conversation");
        }
      }),
    [workspacePath],
  );

  const verifyProject = useCallback(async () => {
    if (!project || projectPending || modelPending || starting || busy.current || persistenceError) return false;
    const { active } = await simpleInterfaceClient.projects();
    return active.path === project.path && active.metadata.id === project.metadata.id;
  }, [project, projectPending, modelPending, starting, persistenceError]);

  const loadProjects = useCallback(async () => {
    const result = await simpleInterfaceClient.projects();
    setProject(result.active);
    setRecentProjects(result.recent);
  }, []);

  useEffect(() => {
    if (browserHost) return;
    void loadProjects().catch((error) =>
      setProjectError(
        error instanceof Error ? error.message : "Could not load interfaces.",
      ),
    );
  }, [browserHost, loadProjects]);

  useEffect(() => {
    if (browserHost) return;
    let stopped = false;
    const refreshPresentation = async () => {
      try {
        const next = await simpleInterfaceClient.presentation();
        if (stopped) return;
        setPresentation(next);
        setPresentationImageUrl(
          next?.asset ? await simpleInterfaceClient.assetUrl(next.asset) : null,
        );
        if (next && next.id !== seenPresentationId.current) {
          seenPresentationId.current = next.id;
          setSurfaceMode("presentation");
        }
      } catch {
        /* Presentation is an enhancement; chat remains usable if it is unavailable. */
      }
    };
    void refreshPresentation();
    const timer = window.setInterval(() => {
      void refreshPresentation();
    }, 750);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [browserHost]);

  const chooseProjectFolder = useCallback(
    async (mode: "new" | "open") => {
      if (projectPending || readOnly) return;
      setProjectPending(true);
      setProjectError(null);
      try {
        const selection = await openFolderDialog();
        const path = selection.filePaths[0];
        if (selection.canceled || !path) return;
        const next =
          mode === "new"
            ? await simpleInterfaceClient.createProject(path, {
                activate: false,
              })
            : await simpleInterfaceClient.openProject(path, {
                activate: false,
              });
        const opened = await windowIpc.create({
          workspacePath,
          simpleProjectPath: next.path,
        });
        if (!opened.success)
          throw new Error(
            opened.error || "Could not open the interface window.",
          );
        await loadProjects();
      } catch (error) {
        setProjectError(
          error instanceof Error
            ? error.message
            : `Could not ${mode} the interface.`,
        );
      } finally {
        setProjectPending(false);
      }
    },
    [loadProjects, projectPending, readOnly, workspacePath],
  );

  const reopenProject = useCallback(
    async (path: string) => {
      if (projectPending || readOnly) return;
      setProjectPending(true);
      setProjectError(null);
      try {
        const next = await simpleInterfaceClient.openProject(path, {
          activate: false,
        });
        const opened = await windowIpc.create({
          workspacePath,
          simpleProjectPath: next.path,
        });
        if (!opened.success)
          throw new Error(
            opened.error || "Could not open the interface window.",
          );
        await loadProjects();
      } catch (error) {
        setProjectError(
          error instanceof Error
            ? error.message
            : "Could not open the interface.",
        );
      } finally {
        setProjectPending(false);
      }
    },
    [loadProjects, projectPending, readOnly, workspacePath],
  );

  const agent = useMemo<AgentMetadata | null>(
    () => modelConfig ? ({
      id: SIMPLE_PRIMARY_AGENT_ID,
      createdAt: 0,
      agent: {
        runtime: { modelConfig, workspacePath },
        session: { callerToken, codexThreadId: threadId ?? undefined },
      },
    }) : null,
    [callerToken, modelConfig, threadId, workspacePath],
  );

  const handleThreadAssigned = useCallback(
    (_agentId: string, assignedThreadId: string) => {
      if (threadId || modelPending || currentOwner.current !== owner || busy.current) return;
      busy.current = true;
      void (async () => {
        try {
          await onBindThread(assignedThreadId);
          if (currentOwner.current !== owner) throw new Error("Conversation changed");
          setThreadId(assignedThreadId);
          onPrimaryChanged?.(assignedThreadId);
          setPersistenceError(false);
        } catch {
          if (!currentOwner.current) return;
          setPersistenceError(true);
          setSurfaceMode("conversation");
        } finally {
          busy.current = false;
        }
      })();
    },
    [threadId, modelPending, owner, onBindThread, onPrimaryChanged],
  );

  const nextProfile = storedProfile.status === "ready" ? storedProfile.nextProfile : undefined;
  const replacement = nextProfile && nextProfile.id !== selectedProfileId ? nextProfile : undefined;
  const canStartFresh = canDetach || (!!threadId && (nativeLocal || replacement?.id.startsWith(LOCAL_PROFILE_PREFIX)));
  const startFresh = async () => {
    if (!threadId || !canStartFresh || !modelConfig || modelPending || busy.current
        || currentOwner.current !== owner || isStreaming || readOnly || browserHost) return;
    busy.current = true;
    setStarting(true);
    setStartError(null);
    try {
      // The overlay draft is shared across windows. Never erase or migrate it.
      const { draft } = await simpleComposerState.get();
      if (currentOwner.current !== owner) return;
      const submission = composerRef.current?.getSubmission();
      if (draft || submission?.text || submission?.attachments?.length) {
        setStartError("Save or remove the current draft before starting a new chat.");
        return;
      }
      const profileId = replacement ? replacement.id : modelConfig.profileId;
      const destinationRevision = replacement ? replacement.destinationRevision : modelConfig.destinationRevision;
      if (!profileId || !destinationRevision) {
        setStartError("Choose a verified model in Settings before starting a new chat.");
        return;
      }
      const cleared = await simplePrimaryThread.clear({
        expectedThreadId: threadId, expectedWorkspace: workspacePath,
        profileId, destinationRevision,
      });
      if (currentOwner.current !== owner || cleared.threadId !== null) {
        if (currentOwner.current) setPersistenceError(true);
        return;
      }
      // Simple's server ID is fixed. Detach its old queue and context before
      // mounting the new caller. Keep draft text for review only.
      holdRetiredAgentInputs(SIMPLE_PRIMARY_AGENT_ID);
      setLastSentContext(SIMPLE_PRIMARY_AGENT_ID, null);
      setInitialDraft("");
      setConversation(value => value + 1);
      setThreadId(null);
      setBlocked(null);
      if (replacement) storedProfile.startFresh(profileId, destinationRevision);
      onPrimaryChanged?.(null);
      setMessageCount(0);
      setActivitySummary("Ready");
      setPresentation(null);
      setPresentationImageUrl(null);
      onCloseSettings();
      setSurfaceMode("conversation");
    } catch {
      if (currentOwner.current === owner) setStartError("Could not start a new chat. Reload or choose a different model in Settings if its provider conflicts.");
    } finally {
      busy.current = false;
      setStarting(false);
    }
  };

  const openSettings = useCallback(() => {
    setSettingsView("main");
    setSurfaceMode("settings");
    onOpenSettings();
  }, [onOpenSettings]);

  const openModels = useCallback(() => {
    setSettingsView("models");
    setSurfaceMode("settings");
    onOpenSettings();
  }, [onOpenSettings]);

  const collapseSurface = useCallback(() => {
    if (surfaceMode === "settings" && settingsView === "models") {
      setSettingsView("main");
      return;
    }
    if (surfaceMode === "settings") onCloseSettings();
    setSurfaceMode("compact");
  }, [onCloseSettings, settingsView, surfaceMode]);

  useEffect(
    () =>
      browserHost ? undefined : quickActions.onSimpleProjectAction?.(
        (event: { action: "new" | "open" | "recent"; path?: string }) => {
          if (event.action === "new" || event.action === "open") {
            void chooseProjectFolder(event.action);
            return;
          }
          if (event.action === "recent" && event.path) {
            void reopenProject(event.path);
          }
        },
      ),
    [browserHost, chooseProjectFolder, reopenProject],
  );

  useEffect(() => {
    const closeDrawer = () => collapseSurface();
    window.addEventListener("simple-interface:interaction", closeDrawer);
    return () =>
      window.removeEventListener("simple-interface:interaction", closeDrawer);
  }, [collapseSurface]);

  const refreshProfiles = storedProfile.refresh;

  const isConversationOpen = surfaceMode === "conversation";
  const isPresentationOpen = surfaceMode === "presentation";
  const isSettingsOpen = surfaceMode === "settings";
  const isCompact = surfaceMode === "compact";
  const drawerVisible = !isCompact;
  const visibleDrawerMode = isCompact ? lastExpandedSurfaceMode : surfaceMode;
  const drawerHeight =
    isCompact ? "auto" : visibleDrawerMode === "conversation"
      ? "min(72vh, 680px)"
      : visibleDrawerMode === "settings"
        ? "min(68vh, 640px)"
        : "min(46vh, 440px)";
  const displayedActivitySummary = /^(new agent|agent)$/i.test(
    activitySummary.trim(),
  )
    ? isStreaming
      ? "Interpreter is working…"
      : "Ready"
    : activitySummary;

  useEffect(() => {
    if (surfaceMode !== "compact") setLastExpandedSurfaceMode(surfaceMode);
  }, [surfaceMode]);

  const startSurfaceDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement;
      if (
        target.closest(
          'button, a, input, textarea, select, [contenteditable="true"]',
        )
      )
        return;
      if (!isCompact && !target.closest('[data-pill-drag-handle="true"]'))
        return;
      dragControls.start(event);
    },
    [dragControls, isCompact],
  );

  const snapSurface = useCallback(
    (element: HTMLElement) => {
      const bounds = dragBoundsRef.current?.getBoundingClientRect();
      if (!bounds) return;
      const rect = element.getBoundingClientRect();
      const margin = 20;
      const xTargets = [
        bounds.left + margin,
        bounds.left + (bounds.width - rect.width) / 2,
        bounds.right - margin - rect.width,
      ];
      const yTargets = [
        bounds.top + margin,
        bounds.top + (bounds.height - rect.height) / 2,
        bounds.bottom - margin - rect.height,
      ];
      const candidates = xTargets
        .flatMap((left, xIndex) =>
          yTargets.map((top, yIndex) => ({ left, top, xIndex, yIndex })),
        )
        .filter(({ xIndex, yIndex }) => !(xIndex === 1 && yIndex === 1));
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const target = candidates.reduce(
        (best, candidate) => {
          const distance = Math.hypot(
            centerX - (candidate.left + rect.width / 2),
            centerY - (candidate.top + rect.height / 2),
          );
          return !best || distance < best.distance
            ? { ...candidate, distance }
            : best;
        },
        null as null | {
          left: number;
          top: number;
          xIndex: number;
          yIndex: number;
          distance: number;
        },
      );
      if (!target) return;
      void animate(dragX, dragX.get() + target.left - rect.left, {
        type: "spring",
        stiffness: 520,
        damping: 42,
        mass: 0.7,
      });
      void animate(dragY, dragY.get() + target.top - rect.top, {
        type: "spring",
        stiffness: 520,
        damping: 42,
        mass: 0.7,
      });
    },
    [dragX, dragY],
  );

  const composer = (expanded: boolean) =>
    !readOnly && !persistenceError && modelConfig ? (
      <ComposerArea
        key={nativeLocal ? `${conversation}:${selectedProfileId}` : conversation}
        voiceAdapter={voiceAdapter}
        ref={composerRef}
        isTerminal={false}
        agentId={SIMPLE_PRIMARY_AGENT_ID}
        modelConfig={modelConfig}
        workspacePath={workspacePath}
        isStreaming={isStreaming}
        messageCount={messageCount}
        showSuggestionChips={false}
        showQueuedMessages={expanded}
        noBorderPadding={true}
        compactLayout={true}
        composerPlaceholder="Ask Interpreter"
        initialDraft={nativeLocal ? '' : initialDraft}
        onDraftChange={persistComposerDraft}
        conciseStreamingActions={true}
        settingsContent={<></>}
        onAgentSend={(text, options) => {
          if (owner !== currentOwner.current || starting || modelPending || busy.current) {
            throw new Error("The primary conversation changed. Check the current chat.");
          }
          window.dispatchEvent(
            new CustomEvent("agent-runtime:send", {
              detail: {
                tabId: SIMPLE_PRIMARY_AGENT_ID,
                text,
                workspacePath,
                attachments: options?.attachments,
                messageSource: options?.messageSource,
              },
            }),
          );
        }}
      />
    ) : !readOnly && !persistenceError ? (
      <div className="flex min-h-16 items-center justify-between gap-3 px-5 text-ui-sm">
        <span
          className={
            modelStatus === "error"
              ? "text-destructive"
              : "text-muted-foreground"
          }
        >
          {modelStatus === "loading" && "Loading your models…"}
          {modelStatus === "missing" && "Choose a model before starting."}
          {modelStatus === "error" && "Your models could not be loaded."}
        </span>
        {modelStatus !== "loading" && (
          <button
            type="button"
            onClick={openSettings}
            className="shrink-0 rounded-full bg-[var(--brand-accent)] px-3 py-1.5 font-medium text-[var(--brand-accent-foreground)]"
          >
            Open settings
          </button>
        )}
      </div>
    ) : null;

  return (
    <div
      ref={dragBoundsRef}
      className="relative flex h-screen w-full flex-col overflow-hidden bg-background text-foreground"
      data-simple-shell="true"
      data-simple-thread-id={threadId ?? undefined}
      data-primary-thread-error={persistenceError || starting || modelPending ? "true" : undefined}
    >
      <div
        data-simple-titlebar-drag-region="true"
        aria-hidden="true"
        className="absolute inset-x-0 top-0 z-20 h-8 [-webkit-app-region:drag]"
      />
      <main
        aria-label="Interface"
        className="absolute inset-0 overflow-y-auto"
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) collapseSurface();
        }}
      >
        <div className="min-h-full" onPointerDown={collapseSurface}>
          {canvas}
        </div>
      </main>

      {ownsComposer ? (
        <div className="contents">
          <AgentMetadataProvider agent={agent}>
            <AgentErrorProvider>
              <motion.section
                aria-label="Primary conversation"
                data-simple-conversation="true"
                data-surface-mode={surfaceMode}
                drag
                dragListener={false}
                dragControls={dragControls}
                dragConstraints={dragBoundsRef}
                dragElastic={0.04}
                dragMomentum={false}
                style={{
                  x: dragX,
                  y: dragY,
                  ["--simple-surface-fill" as string]:
                    "var(--oa-pill-surface, color-mix(in srgb, var(--oa-composer-surface, var(--background)) 82%, transparent))",
                }}
                onDragEnd={(event) =>
                  snapSurface(event.currentTarget as HTMLElement)
                }
                whileDrag={{ scale: 0.99 }}
                onPointerDown={startSurfaceDrag}
                transition={{ scale: { duration: 0.12 } }}
                className="absolute bottom-[18px] left-1/2 z-30 flex w-[calc(100%-2rem)] max-w-[560px] -translate-x-1/2 flex-col overflow-visible"
              >
                <style>{`
              [data-simple-conversation] .oa-composer-surface {
                background: transparent !important;
                border: 0 !important;
                border-radius: 0 !important;
                box-shadow: none !important;
              }
              [data-simple-conversation] .oa-composer-surface {
                height: auto !important;
              }
              [data-simple-conversation] .oa-main-composer-preview {
                background: var(--oa-composer-surface, var(--background)) !important;
              }
              .simple-activity-tab {
                border-bottom: var(--border-width) solid var(--border);
              }
              .simple-drawer {
                background: var(--simple-surface-fill);
                backdrop-filter: blur(28px) saturate(1.18);
                -webkit-backdrop-filter: blur(28px) saturate(1.18);
              }
              [data-simple-conversation] .oa-composer-body {
                display: block !important;
                min-height: 46px;
                height: auto;
                position: relative;
              }
              [data-simple-conversation] .oa-composer-body > div:first-child {
                width: 100%;
                min-width: 0;
                min-height: 46px;
                display: flex;
                align-items: center;
                padding: .6875rem 4rem .6875rem 2.75rem !important;
                box-sizing: border-box;
              }
              [data-simple-conversation] .oa-composer-body > div:first-child > div,
              [data-simple-conversation] .oa-composer-body > div:first-child > div > div {
                width: 100%;
                min-width: 0;
                flex: 1 1 auto;
              }
              [data-simple-conversation] .oa-composer-body > div:first-child > div > div {
                display: flex;
                align-items: center;
              }
              [data-simple-conversation] .oa-composer-body:has([data-testid="composer-voice-controls"]) > div:first-child {
                padding-right: 8.5rem !important;
              }
              [data-simple-conversation] .oa-composer-body > div:first-child > div > div {
                min-height: 1.5rem !important;
                max-height: 7.5rem;
              }
              [data-simple-conversation] .oa-composer-body .tiptap-editor {
                height: auto !important;
                min-height: 1.5rem;
                max-height: 7.5rem;
              }
              [data-simple-conversation] .oa-composer-body .ProseMirror {
                height: auto !important;
                min-height: 1.5rem;
                line-height: 1.5rem !important;
                padding-block: 0 !important;
              }
              [data-simple-conversation] .main-composer-content .ProseMirror.main-composer-editor p:first-child {
                flex: none !important;
                min-height: 1.5rem !important;
              }
              [data-simple-conversation] .oa-main-composer-placeholder {
                top: 50% !important;
                transform: translateY(-50%);
                line-height: 1.5rem !important;
                max-width: none !important;
                white-space: nowrap !important;
              }
              [data-simple-conversation] .oa-composer-body > div:nth-child(2) {
                position: absolute;
                inset: 0;
                pointer-events: none;
              }
              [data-simple-conversation] .oa-composer-body > div:nth-child(2) > div {
                min-height: 46px !important;
                height: 100%;
                padding: 0 !important;
                pointer-events: none;
              }
              [data-simple-conversation] .oa-composer-body > div:nth-child(2) > div > div:first-child {
                position: absolute;
                left: .5rem;
                top: 50%;
                transform: translateY(-50%);
                margin: 0 !important;
                pointer-events: auto;
              }
              [data-simple-conversation] .oa-composer-body > div:nth-child(2) > div > div:last-child {
                position: absolute;
                right: .5rem;
                top: 50%;
                transform: translateY(-50%);
                pointer-events: auto;
              }
            `}</style>

                <div
                  data-simple-drawer-surface="true"
                  className="simple-drawer absolute bottom-[calc(100%-1px)] left-5 right-5 z-0 flex flex-col overflow-hidden rounded-t-[14px]"
                  style={{ boxShadow: "0 0 0 var(--border-width) var(--border), var(--oa-shadow-md)" }}
                >
                <motion.div
                  data-simple-activity-tab="true"
                  data-pill-drag-handle="true"
                  className="simple-activity-tab relative z-10 flex h-8 w-full shrink-0 items-center gap-1 px-2.5"
                >
                  <button
                    type="button"
                    aria-label={
                      !isCompact
                        ? "Close drawer"
                        : "Open drawer"
                    }
                    aria-expanded={drawerVisible}
                    onClick={() => {
                      if (isCompact) {
                        setSurfaceMode("conversation");
                      } else {
                        if (isSettingsOpen) onCloseSettings();
                        setSurfaceMode("compact");
                      }
                    }}
                    className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-full px-1.5 text-left text-[11px] text-muted-foreground transition-colors duration-150 hover:text-foreground"
                  >
                    <ChevronRight
                      className={`size-3.5 shrink-0 transition-transform duration-200 ${drawerVisible ? "-rotate-90" : "rotate-0"}`}
                    />
                    <span className="truncate">
                      {isStreaming
                        ? displayedActivitySummary
                        : messageCount
                          ? displayedActivitySummary
                          : "Ready"}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={
                      isSettingsOpen ? "Back to conversation" : "Open Settings"
                    }
                    aria-expanded={isSettingsOpen}
                    onClick={() => {
                      if (isSettingsOpen) {
                        onCloseSettings();
                        setSurfaceMode("conversation");
                      } else {
                        openSettings();
                      }
                    }}
                    className="mr-0.5 flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-[background-color,color,scale] duration-150 hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.94]"
                  >
                    {isSettingsOpen ? <ArrowLeft className="size-3.5" /> : <Settings2 className="size-3" />}
                  </button>
                </motion.div>

                <motion.div
                  data-simple-drawer="true"
                  aria-hidden={!drawerVisible}
                  {...(!drawerVisible ? { inert: true } : {})}
                  initial={false}
                  animate={{
                    opacity: drawerVisible ? 1 : 0,
                    y: drawerVisible ? 0 : 4,
                    clipPath: !drawerVisible
                      ? "inset(100% 0 0 0 round 20px 20px 0 0)"
                      : "inset(0% 0 0 0 round 20px 20px 0 0)",
                  }}
                  transition={{
                    duration: isCompact ? 0.18 : 0.26,
                    ease: [0.16, 1, 0.3, 1],
                  }}
                  className={`relative flex min-h-0 flex-col overflow-hidden ${drawerVisible ? "pointer-events-auto" : "pointer-events-none"}`}
                  style={{
                    height: drawerVisible ? drawerHeight : 0,
                    transformOrigin: "bottom center",

                  }}
                >
                  <SimpleWhatsNew firstRunSession={firstRunSession} onVisibilityChange={setWhatsNewVisible} />

                  {isConversationOpen && (
                    <details className="shrink-0 border-t border-foreground/[0.06] px-5 py-2 text-ui-xs text-muted-foreground" data-simple-activity-details>
                      <summary className="cursor-pointer select-none rounded-md py-1 font-medium text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-foreground">Activity details</summary>
                      <p role="status" className="mt-1 pb-1 leading-5">{isStreaming ? 'Working' : 'Ready'} · {displayedActivitySummary} · {messageCount} messages in this conversation</p>
                    </details>
                  )}

                  {isPresentationOpen && presentation && (
                    <motion.div
                      layout="position"
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{
                        duration: 0.14,
                        delay: 0.04,
                        ease: [0.16, 1, 0.3, 1],
                      }}
                      className="min-h-0 flex-1 overflow-y-auto border-y border-foreground/[0.06] p-4"
                    >
                      <div className="mx-auto flex h-full max-w-[720px] flex-col justify-center overflow-hidden rounded-2xl bg-foreground/[0.045]">
                        {presentationImageUrl && (
                          <img
                            src={presentationImageUrl}
                            alt=""
                            className="min-h-0 w-full flex-1 object-cover"
                          />
                        )}
                        {presentation.text && (
                          <p className="whitespace-pre-wrap px-5 py-4 text-[15px] leading-6 text-foreground">
                            {presentation.text}
                          </p>
                        )}
                        {!presentation.asset && !presentation.text && (
                          <p className="px-5 py-4 text-ui-sm text-muted-foreground">
                            {presentation.title}
                          </p>
                        )}
                      </div>
                    </motion.div>
                  )}

                  {modelConfig && (
                    <motion.div
                      layout="position"
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{
                        duration: 0.14,
                        delay: 0.07,
                        ease: [0.16, 1, 0.3, 1],
                      }}
                      aria-hidden={!isConversationOpen}
                      {...(!isConversationOpen ? { inert: true } : {})}
                      className={
                        isConversationOpen
                          ? "flex min-h-0 flex-1 flex-col"
                          : "pointer-events-none absolute size-px overflow-hidden opacity-0"
                      }
                    >
                      <div
                        className={
                          isConversationOpen
                            ? "min-h-0 flex-1 overflow-hidden border-y border-foreground/[0.06]"
                            : "size-px overflow-hidden"
                        }
                      >
                        <AgentThread
                          key={callerToken}
                          verifyProject={verifyProject}
                          onBlockedThread={reportBlocked}
                          agentId={SIMPLE_PRIMARY_AGENT_ID}
                          codexThreadId={threadId ?? undefined}
                          callerToken={callerToken}
                          workspacePath={workspacePath}
                          modelConfig={modelConfig}
                          isVisible={isConversationOpen}
                          isEditorPane={false}
                          readOnly={readOnly}
                          onOpenModels={browserHost ? undefined : openModels}
                          allowConversationRestart={false}
                          onModelConfigUpdate={() => { /* Settings owns persisted Simple model selection. */ }}
                          onCodexThreadIdAssigned={handleThreadAssigned}
                          onLabelUpdate={(_id, label, running) => {
                            setActivitySummary(label);
                            setIsStreaming(running);
                          }}
                          onMessageCountChange={(_id, count) =>
                            setMessageCount(count)
                          }
                        />
                      </div>
                    </motion.div>
                  )}

                  {isSettingsOpen && settingsView === "main" && (
                    <motion.div
                      layout="position"
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{
                        duration: 0.14,
                        delay: 0.07,
                        ease: [0.16, 1, 0.3, 1],
                      }}
                      className="min-h-0 flex-1 overflow-y-auto border-t border-foreground/[0.06] px-6 py-5"
                      aria-label="Settings"
                    >
                      <div className="mb-6 flex items-baseline justify-between gap-4 border-b border-foreground/[0.06] pb-3.5">
                        <h1 className="text-[18px] font-medium tracking-[-0.01em] text-foreground">
                          Settings
                        </h1>
                        <span className="text-[12px] text-muted-foreground">
                          Simple Workspace
                        </span>
                      </div>
                      {browserHost ? (
                        <BrowserProjectSettings key={workspacePath} host={browserHost} workspacePath={workspacePath} />
                      ) : (
                      <section
                        className="mb-7"
                        aria-labelledby="simple-interface-heading"
                      >
                        <div className="mb-3 flex items-start justify-between gap-4">
                          <div className="min-w-0">
                            <h2
                              id="simple-interface-heading"
                              className="text-ui-sm font-medium text-foreground"
                            >
                              Interface
                            </h2>
                            <p
                              className="mt-1 truncate text-ui-sm text-muted-foreground"
                              title={project?.path}
                            >
                              {project?.metadata.name ?? "Loading…"} ·{" "}
                              {project?.path ?? ""}
                            </p>
                          </div>
                          {project?.legacy && (
                            <span className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-1 text-[11px] text-muted-foreground">
                              Legacy prototype
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={projectPending || readOnly}
                            onClick={() => void chooseProjectFolder("new")}
                            className="rounded-full bg-[var(--brand-accent)] px-3 py-1.5 text-ui-sm font-medium text-[var(--brand-accent-foreground)] disabled:opacity-50"
                          >
                            New interface
                          </button>
                          <button
                            type="button"
                            disabled={projectPending || readOnly}
                            onClick={() => void chooseProjectFolder("open")}
                            className="rounded-full px-3 py-1.5 text-ui-sm font-medium hover:bg-foreground/[0.06] disabled:opacity-50"
                            style={{
                              border:
                                "var(--border-width) solid color-mix(in srgb, var(--foreground) 10%, transparent)",
                            }}
                          >
                            Open folder
                          </button>
                        </div>
                        {recentProjects.filter(
                          (item) => item.path !== project?.path,
                        ).length > 0 && (
                          <div
                            className="mt-3 flex flex-wrap gap-1.5"
                            aria-label="Recent interfaces"
                          >
                            {recentProjects
                              .filter((item) => item.path !== project?.path)
                              .slice(0, 5)
                              .map((item) => (
                                <button
                                  key={item.metadata.id}
                                  type="button"
                                  disabled={projectPending || readOnly}
                                  onClick={() => void reopenProject(item.path)}
                                  title={item.path}
                                  className="max-w-48 truncate rounded-full bg-foreground/[0.05] px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground"
                                >
                                  {item.metadata.name}
                                </button>
                              ))}
                          </div>
                        )}
                        {projectError && (
                          <p
                            role="alert"
                            className="mt-2 text-ui-sm text-destructive"
                          >
                            {projectError}
                          </p>
                        )}
                      </section>
                      )}
                      <section
                        className="mb-7"
                        aria-labelledby="simple-model-heading"
                      >
                        <div className="mb-3">
                          <h2
                            id="simple-model-heading"
                            className="text-ui-sm font-medium text-foreground"
                          >
                            Model
                          </h2>
                          <p className="mt-1 text-ui-sm text-muted-foreground">
                            {browserHost && profiles.length > 1
                              ? browserDraft ? tr('onboarding.browserProject.draft') : tr('onboarding.browserProject.separate')
                              : "Choose the model used by your Simple conversation."}
                          </p>
                        </div>
                        <div
                          className="grid gap-2 sm:grid-cols-2"
                          role="radiogroup"
                          aria-label="Model"
                        >
                          {profiles.map((profile) => {
                            const selected = profile.id === selectedProfileId;
                            const local = profile.id.startsWith(LOCAL_PROFILE_PREFIX) ? savedLocalPresentation(profile) : null;
                            return (
                              <button
                                key={profile.id}
                                type="button"
                                role="radio"
                                aria-checked={selected}
                                disabled={modelPending || starting || isStreaming || browserDraft}
                                onClick={() => { if (!busy.current) void storedProfile.selectProfile(profile.id); }}
                                className={`flex min-w-0 items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-[background-color,border-color,scale] duration-150 active:scale-[0.99] ${selected ? "bg-foreground/[0.07]" : "hover:bg-foreground/[0.04]"}`}
                                style={{
                                  border:
                                    "1px solid color-mix(in srgb, var(--foreground) 9%, transparent)",
                                }}
                              >
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate text-ui-sm font-medium text-foreground">
                                    {local?.name ?? profile.name}
                                  </span>
                                  <span className="block truncate text-xs text-muted-foreground">
                                    {local ? (local.publisher ? tr('local.publisher', { publisher: local.publisher }) : 'Local') : profile.modelId}
                                  </span>
                                </span>
                                {selected && (
                                  <Check className="size-4 shrink-0" />
                                )}
                              </button>
                            );
                          })}
                        </div>
                        {!readOnly && !browserHost && canStartFresh && modelConfig && (
                          <div className="mt-3 space-y-2 text-ui-sm">
                            <p>The previous conversation stays in history. Start a separate chat with {replacement?.name ?? "the selected model"}.</p>
                            <button type="button" className="rounded-lg border px-3 py-2"
                              disabled={starting || modelPending || isStreaming} onClick={() => void startFresh()}>
                              Start new chat
                            </button>
                            {startError && <p role="alert" className="text-destructive">{startError}</p>}
                          </div>
                        )}
                        {previousDrafts.length > 0 && (
                          <details className="mt-3 text-ui-sm">
                            <summary>Unsent drafts from the previous chat</summary>
                            {previousDrafts.map(draft => <p key={draft.id} className="whitespace-pre-wrap">{draft.draftText}</p>)}
                          </details>
                        )}
                        {profiles.length === 0 && (
                          <p className="text-ui-sm text-muted-foreground">
                            No configured models are available.
                          </p>
                        )}
                        {modelError && (
                          <p
                            role="alert"
                            className="mt-2 text-ui-sm text-destructive"
                          >
                            {modelError}
                          </p>
                        )}
                        <button
                          type="button"
                          disabled={browserDraft}
                          onClick={() => setSettingsView("models")}
                          className="mt-3 rounded-full px-3 py-1.5 text-ui-sm font-medium text-foreground transition-[background-color,scale] duration-150 hover:bg-foreground/[0.06] active:scale-[0.98]"
                          style={{
                            border:
                              "1px solid color-mix(in srgb, var(--foreground) 10%, transparent)",
                          }}
                        >
                          Add or manage models
                        </button>
                      </section>
                      {!readOnly && !isRemoteWorkstationHost() && <OrganizationConnection />}
                      {!browserHost && !readOnly && setup?.reopen && (
                        <button type="button" className="mb-5 text-ui-sm font-medium underline" onClick={setup.reopen}>
                          {tr('threadError.action.windowsSetup')}
                        </button>
                      )}
                      <SimpleThemeSettings />
                      <ExperienceSectionContent compact />
                      <SimpleFeedbackSettings
                        visible={feedbackVisible}
                        onVisibilityChange={onFeedbackVisibilityChange}
                        onLeaveFeedback={() => {
                          onCloseSettings();
                          onLeaveFeedback();
                        }}
                      />
                      {getHostCapabilities().onboardingSteps.whatsapp &&
                        <SimpleChannelsSettings threadId={threadId} />}
                      {voiceAdapter && <div className="mt-7 border-t border-foreground/[0.08] pt-5">
                        <VoiceModePicker />
                      </div>}
                    </motion.div>
                  )}

                  {isSettingsOpen && settingsView === "models" && (
                    <motion.div
                      layout="position"
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{
                        duration: 0.14,
                        delay: 0.07,
                        ease: [0.16, 1, 0.3, 1],
                      }}
                      className="min-h-0 flex-1 overflow-y-auto border-t border-foreground/[0.06] px-6 py-5"
                      aria-label="Models"
                    >
                      <div className="mb-5 flex items-center gap-2 border-b border-foreground/[0.06] pb-3">
                        <button
                          type="button"
                          onClick={() => setSettingsView("main")}
                          className="inline-flex items-center gap-1.5 rounded-[8px] px-2 py-1 text-ui-sm font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
                        >
                          <ArrowLeft className="size-3.5" />
                          <span>Settings</span>
                        </button>
                        <span className="text-muted-foreground/40">/</span>
                        <h1 className="text-[15px] font-medium tracking-[-0.01em] text-foreground">
                          Models
                        </h1>
                      </div>
                      <ProfilesSectionContent
                        selectedProfileId={selectedProfileId}
                        onProfileUpdate={() => {
                          refreshProfiles();
                        }}
                      />
                    </motion.div>
                  )}
                  {approvalCount > 0 && threadId && (
                    <section aria-label="Approvals" className="max-h-[45vh] min-h-0 overflow-y-auto border-t border-foreground/[0.06] px-4 pb-4 pt-3">
                      <h2 className="mb-2.5 px-1 text-[11px] font-medium text-muted-foreground">Approval needed · {approvalCount}</h2>
                      <Approvals ownerThreadId={threadId} />
                    </section>
                  )}
                </motion.div>


                </div>

                <motion.div
                  data-simple-composer-capsule="true"
                  className="simple-composer-capsule relative z-10 min-w-0 shrink-0 overflow-hidden rounded-full"
                  style={{
                    background: "var(--simple-surface-fill)",
                    backdropFilter: "var(--oa-pill-backdrop, blur(28px) saturate(1.18))",
                    WebkitBackdropFilter: "var(--oa-pill-backdrop, blur(28px) saturate(1.18))",
                    boxShadow: "var(--oa-pill-shadow)",
                  }}
                >
                  {persistenceError && (
                    <div
                      role="alert"
                      className="mb-2 rounded-md bg-destructive/10 px-3 py-2 text-ui-sm text-destructive"
                    >
                      The primary conversation could not be saved. Reload
                      Interpreter to recover before sending again.
                      <button
                        type="button"
                        className="ml-2 underline"
                        onClick={() => window.location.reload()}
                      >
                        Reload
                      </button>
                    </div>
                  )}
                  {overlayError && (
                    <div
                      role="alert"
                      className="mb-2 rounded-md bg-destructive/10 px-3 py-2 text-ui-sm text-destructive"
                    >
                      {overlayError}
                    </div>
                  )}
                  {composer(isConversationOpen)}
                </motion.div>
              </motion.section>
            </AgentErrorProvider>
          </AgentMetadataProvider>
        </div>
      ) : null}
    </div>
  );
}
