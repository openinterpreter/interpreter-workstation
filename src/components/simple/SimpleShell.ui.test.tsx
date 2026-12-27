import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { describe, expect, test, vi } from "vitest";
import { nativeLocalProfile } from "../../../shared/nativeLocal";
import { addAgentPendingInput, getNextDispatchableAgentPendingInput, resetAgentPendingInputStoreForTests } from "../../stores/agentPendingInputStore";
import type { ComposerVoiceAdapter } from '../../../agent/components/composerVoiceAdapter';

const ipcMocks = vi.hoisted(() => ({
  assigned: vi.fn(),
  localProfile: false,
  getComposerState: vi.fn(async () => ({ draft: "" })),
  openFolderDialog: vi.fn(async () => ({
    canceled: true,
    filePaths: [] as string[],
  })),
  createWindow: vi.fn(async () => ({
    success: true,
    windowId: 2,
    sessionKey: "simple-2",
  })),
  setComposerState: vi.fn(async () => ({ success: true })),
  browserHost: false,
  remote: false,
  readOnly: false,
  channelSettingsMounted: vi.fn(),
  apiRequest: vi.fn(async (_request: { method: string; path: string }) => (
    { ok: true, status: 200, data: {} })),
  focusChanged: null as null | ((event: { focused: boolean }) => void),
}));
const simpleClientMocks = vi.hoisted(() => ({
  createProject: vi.fn(),
  openProject: vi.fn(),
}));
const noticeMocks = vi.hoisted(() => ({ visible: false }));

vi.mock("../../../agent/components/AgentThread", () => ({
  AgentThread: ({
    agentId,
    codexThreadId,
    onCodexThreadIdAssigned,
  }: {
    agentId: string;
    codexThreadId?: string;
    onCodexThreadIdAssigned: (agentId: string, threadId: string) => void;
  }) => {
    ipcMocks.assigned(onCodexThreadIdAssigned);
    return <div>
      Thread {agentId} {codexThreadId ?? "new"}
      <button
        type="button"
        onClick={() => onCodexThreadIdAssigned(agentId, "oix-thread-42")}
      >
        Assign thread
      </button>
    </div>;
  },
}));
vi.mock('../Approvals', () => ({ Approvals: () => <div>Pending approval card</div> }));
vi.mock('./SimpleWhatsNew', () => ({ SimpleWhatsNew: ({ onVisibilityChange }: { onVisibilityChange: (visible: boolean) => void }) => {
  useEffect(() => onVisibilityChange(noticeMocks.visible), [onVisibilityChange]);
  return noticeMocks.visible ? <section aria-label="What's New">Update note</section> : null;
} }));
vi.mock('./SimpleChannelsSettings', () => ({ SimpleChannelsSettings: () => {
  ipcMocks.channelSettingsMounted();
  useEffect(() => { void ipcMocks.apiRequest({ method: 'GET',
    path: '/api/servers/whatsapp/thread-binding' }); }, []);
  return <section aria-label="Native channel settings" />;
} }));
vi.mock('../../stores/approvalsStore', () => ({
  getApprovalsSnapshot: () => [],
  refreshApprovals: async () => {},
  subscribeApprovals: () => () => {},
}));
vi.mock("../../../agent/components/ComposerArea", () => ({
  ComposerArea: ({
    onAgentSend,
    onDraftChange,
    settingsContent,
    modelConfig,
  }: {
    onAgentSend: (text: string) => void;
    onDraftChange?: (text: string) => void;
    settingsContent?: React.ReactNode;
    modelConfig?: { reasoningEffort?: string };
  }) => (
    <div>
      <output aria-label="Composer reasoning effort">
        {modelConfig?.reasoningEffort ?? "default"}
      </output>
      <button type="button" onClick={() => onAgentSend("Hello")}>
        Send prompt
      </button>
      <button
        type="button"
        onClick={() => onDraftChange?.("unfinished thought")}
      >
        Change draft
      </button>
      {settingsContent}
    </div>
  ),
}));
vi.mock("../../../agent/contexts/AgentMetadataContext", () => ({
  AgentMetadataProvider: ({ children }: { children: React.ReactNode }) =>
    children,
}));
vi.mock("../../../agent/contexts/AgentErrorContext", () => ({
  AgentErrorProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../../api", () => ({
  getProfiles: async () => ipcMocks.localProfile ? {
    profiles: [nativeLocalProfile({ id: "fixture", displayName: "Example", downloaded: true, sizeBytes: 10 })],
    defaultProfileId: "onboarding:native-local:fixture",
  } : ({
    profiles: [
      {
        id: "openai",
        name: "OpenAI",
        modelId: "gpt-6-sol",
        isBuiltin: false,
        provider: "api",
        reasoningEffort: "low",
      },
      { id: "other", name: "Other", modelId: "synthetic", isBuiltin: false, provider: "local" },
    ],
    defaultProfileId: "openai",
  }),
  setDefaultProfile: async (defaultProfileId: string) => ({ success: true, defaultProfileId }),
}));
vi.mock("../../remote/workstationConnection", () => ({
  isRemoteWorkstationHost: () => ipcMocks.remote,
  isWorkstationReadOnly: () => ipcMocks.readOnly,
}));
vi.mock("@/ipc", () => ({
  getHostCapabilities: () => ({ onboardingSteps: { whatsapp: !ipcMocks.browserHost } }),
  apiRequest: ipcMocks.apiRequest,
  theme: { get: async () => ({ theme: 'system' }), set: async () => ({ success: true }), onChanged: () => () => {} },
  openFolderDialog: ipcMocks.openFolderDialog,
  profiles: { onChanged: () => () => {}, onDefaultChanged: () => () => {} },
  quickActions: { onSimpleProjectAction: () => () => {} },
  simplePrimaryThread: {
    onOverlaySubmit: () => () => {},
  },
  simpleComposerState: {
    get: ipcMocks.getComposerState,
    set: ipcMocks.setComposerState,
    onChanged: () => () => {},
  },
  windowIpc: {
    create: ipcMocks.createWindow,
    onFocusChanged: (callback: (event: { focused: boolean }) => void) => {
      ipcMocks.focusChanged = callback;
      return () => {
        ipcMocks.focusChanged = null;
      };
    },
  },
  stt: {
    getSettings: async () => ({ settings: (await import('../../../shared/types/stt')).DEFAULT_STT_SETTINGS }),
    onSettingsChanged: () => () => {},
    setSettings: async ({ settings }: { settings: object }) => ({
      success: true, settings: { ...(await import('../../../shared/types/stt')).DEFAULT_STT_SETTINGS, ...settings },
    }),
  },
}));
vi.mock("./simpleInterfaceClient", () => ({
  simpleInterfaceClient: {
    projects: async () => ({
      active: {
        path: "/documents/My Interface",
        legacy: false,
        metadata: {
          version: 1,
          id: "project",
          name: "My Interface",
          createdAt: "2026-09-30T00:00:00.000Z",
        },
      },
      recent: [],
    }),
    createProject: simpleClientMocks.createProject,
    openProject: simpleClientMocks.openProject,
  },
}));
vi.mock("../../utils/layoutHelpers", () => ({
  createAgentCallerToken: () => crypto.randomUUID(),
}));
vi.mock("../settings/ExperienceSection", () => ({
  ExperienceSectionContent: () => <div>Experience choices</div>,
}));
vi.mock("../settings/ProfilesSection", () => ({
  ProfilesSectionContent: () => <div>Model management</div>,
}));

import {
  SIMPLE_PRIMARY_AGENT_ID,
  SimpleShell,
  sendSimpleMessage,
} from "./SimpleShell";

const props = {
  workspacePath: "/documents/Interpreter",
  initialThreadId: null,
  onBindThread: vi.fn(),
  onOpenSettings: vi.fn(),
  settingsOpen: false,
  onCloseSettings: vi.fn(),
  feedbackVisible: true,
  onFeedbackVisibilityChange: vi.fn(async () => {}),
  onLeaveFeedback: vi.fn(),
  canvas: <button type="button">Generated interface action</button>,
};

describe("Simple shell", () => {
  test.each(['remote', 'readOnly'] as const)('hides organization setup in %s settings', restriction => {
    ipcMocks[restriction] = true;
    try {
      render(<SimpleShell {...props} settingsOpen />);
      expect(screen.getByRole('heading', { name: 'Model' })).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Organization' })).toBeNull();
    } finally {
      ipcMocks[restriction] = false;
    }
  });
  test('embedded shell without desktop voice adapter has no voice control', () => {
    render(<SimpleShell {...props} />);
    expect(screen.queryByRole('button', { name: 'Start GPT Live' })).toBeNull();
  });
  test('browser project settings do not mount native channels or request a thread binding', async () => {
    ipcMocks.browserHost = true;
    ipcMocks.channelSettingsMounted.mockClear();
    ipcMocks.apiRequest.mockClear();
    try {
      render(<SimpleShell {...props} settingsOpen />);
      expect(screen.getByRole('region', { name: 'Organization' })).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Native channel settings' })).not.toBeInTheDocument();
      expect(ipcMocks.channelSettingsMounted).not.toHaveBeenCalled();
      expect(ipcMocks.apiRequest).not.toHaveBeenCalledWith(expect.objectContaining({
        path: '/api/servers/whatsapp/thread-binding',
      }));
    } finally {
      ipcMocks.browserHost = false;
    }
  });

  test('desktop settings still mount native channels and request the thread binding', async () => {
    ipcMocks.browserHost = false;
    ipcMocks.channelSettingsMounted.mockClear();
    ipcMocks.apiRequest.mockClear();
    render(<SimpleShell {...props} settingsOpen />);
    expect(screen.getByRole('region', { name: 'Organization' })).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Native channel settings' })).toBeInTheDocument();
    expect(ipcMocks.channelSettingsMounted).toHaveBeenCalled();
    await waitFor(() => expect(ipcMocks.apiRequest).toHaveBeenCalledWith({
      method: 'GET', path: '/api/servers/whatsapp/thread-binding',
    }));
  });

  test("one top handle closes and reopens the entire drawer, including update notices", async () => {
    noticeMocks.visible = true;
    try {
      const user = userEvent.setup();
      const { container } = render(<SimpleShell {...props} />);
      const drawer = container.querySelector('[data-simple-drawer="true"]');
      await user.click(await screen.findByRole("button", { name: "Close drawer" }));
      expect(drawer).toHaveAttribute("aria-hidden", "true");
      expect(screen.queryByRole("region", { name: "What's New" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Open drawer" }));
      expect(drawer).toHaveAttribute("aria-hidden", "false");
      expect(screen.getByRole("region", { name: "What's New" })).toBeVisible();
      expect(screen.getAllByRole("button", { name: "Open Settings" })).toHaveLength(1);
    } finally {
      noticeMocks.visible = false;
    }
  });
  test("applies the selected profile's low reasoning setting", async () => {
    render(<SimpleShell {...props} />);
    expect(
      await screen.findByRole("status", { name: "Composer reasoning effort" }),
    ).toHaveTextContent("low");
  });

  test("moves the one composer to the focused Simple window", async () => {
    render(<SimpleShell {...props} />);
    expect(
      await screen.findByRole("region", { name: "Primary conversation" }),
    ).toBeVisible();

    act(() => ipcMocks.focusChanged?.({ focused: false }));
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: "Primary conversation" }),
      ).toBeNull(),
    );

    act(() => ipcMocks.focusChanged?.({ focused: true }));
    expect(
      await screen.findByRole("region", { name: "Primary conversation" }),
    ).toBeVisible();
  });

  test("shows a full-page interface and one collapsed persistent composer", async () => {
    const user = userEvent.setup();
    render(<SimpleShell {...props} />);
    expect(screen.getByRole("main", { name: "Interface" })).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Generated interface action" }),
    ).toBeVisible();
    expect(
      await screen.findByRole("button", { name: "Open drawer" }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Open drawer" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Close drawer" }),
      ).toBeVisible(),
    );
    await user.click(
      screen.getByRole("button", { name: "Generated interface action" }),
    );
    expect(
      screen.getByRole("button", { name: "Open drawer" }),
    ).toBeVisible();
  });

  test("reserves the top edge as a native window drag region", () => {
    const { container } = render(<SimpleShell {...props} />);
    const dragRegion = container.querySelector('[data-simple-titlebar-drag-region="true"]');

    expect(dragRegion).toHaveClass("top-0", "h-8", "[-webkit-app-region:drag]");
  });

  test("opens only the inset drawer while the composer capsule stays mounted", async () => {
    const user = userEvent.setup();
    const { container } = render(<SimpleShell {...props} />);
    const drawer = container.querySelector('[data-simple-drawer="true"]');
    const tab = container.querySelector('[data-simple-activity-tab="true"]');
    const composer = container.querySelector(
      '[data-simple-composer-capsule="true"]',
    );

    expect(container.querySelector('[data-simple-drawer-surface="true"]')).toHaveClass("left-5", "right-5");
    expect(tab).toHaveClass("w-full");
    expect(tab?.nextElementSibling).toBe(drawer);
    expect(composer).toBeInTheDocument();
    expect(drawer).toHaveAttribute("aria-hidden", "true");

    await user.click(
      await screen.findByRole("button", { name: "Open drawer" }),
    );

    expect(drawer).toHaveAttribute("aria-hidden", "false");
    expect(composer).toBeInTheDocument();
    expect(
      container.querySelectorAll('[data-simple-composer-capsule="true"]'),
    ).toHaveLength(1);
  });

  test("chat and generated UI messages route to the same primary agent and workspace", async () => {
    const onSend = vi.fn();
    const onState = (event: Event) =>
      (event as CustomEvent).detail.callback({ isRunning: false });
    window.addEventListener("agent-runtime:send", onSend);
    window.addEventListener("agent-runtime:get-state", onState);
    const user = userEvent.setup();
    render(<SimpleShell {...props} />);
    await screen.findByRole("button", { name: "Send prompt" });
    await user.click(screen.getByRole("button", { name: "Send prompt" }));
    sendSimpleMessage("Action selection", "/documents/Interpreter");
    expect(onSend).toHaveBeenCalledTimes(2);
    for (const [event] of onSend.mock.calls) {
      expect((event as CustomEvent).detail).toMatchObject({
        tabId: SIMPLE_PRIMARY_AGENT_ID,
        workspacePath: "/documents/Interpreter",
      });
    }
    window.removeEventListener("agent-runtime:send", onSend);
    window.removeEventListener("agent-runtime:get-state", onState);
  });

  test("rejects a raw clear before resolving the runtime or adding attribution", () => {
    const inspect = vi.fn();
    window.addEventListener("agent-runtime:get-state", inspect);
    try {
      expect(() => sendSimpleMessage(" /GOAL clear ", "/project", "desktop overlay")).toThrow(/newer goal/i);
      expect(inspect).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("agent-runtime:get-state", inspect);
    }
  });

  test("interface actions fail visibly rather than disappearing when the runtime is absent", () => {
    expect(() =>
      sendSimpleMessage("Choose option", "/documents/Interpreter"),
    ).toThrow("not ready");
  });

  test("a previous model cannot claim the empty primary slot after replacement", async () => {
    const user = userEvent.setup();
    const bind = vi.fn();
    render(<SimpleShell {...props} onBindThread={bind} settingsOpen />);
    await screen.findByRole("radio", { name: /Other/ });
    const stale = ipcMocks.assigned.mock.lastCall![0];
    await user.click(screen.getByRole("radio", { name: /Other/ }));
    await waitFor(() => expect(screen.getByRole("radio", { name: /Other/ })).toBeChecked());
    await act(async () => { stale(SIMPLE_PRIMARY_AGENT_ID, "stale-thread"); });
    expect(bind).not.toHaveBeenCalled();
    await act(async () => { ipcMocks.assigned.mock.lastCall![0](SIMPLE_PRIMARY_AGENT_ID, "fresh-thread"); });
    expect(bind).toHaveBeenCalledExactlyOnceWith("fresh-thread");
  });

  test("binds assigned thread and opens Settings above the persistent pill", async () => {
    const user = userEvent.setup();
    const onBindThread = vi.fn();
    const onOpenSettings = vi.fn();
    const onCloseSettings = vi.fn();
    const view = render(
      <SimpleShell
        {...props}
        onBindThread={onBindThread}
        onOpenSettings={onOpenSettings}
        onCloseSettings={onCloseSettings}
      />,
    );
    await screen.findByRole("button", { name: "Open drawer" });
    await user.click(screen.getByRole("button", { name: "Open drawer" }));
    await user.click(screen.getByRole("button", { name: "Assign thread" }));
    await waitFor(() =>
      expect(onBindThread).toHaveBeenCalledWith("oix-thread-42"),
    );
    expect(
      screen.getByText(`Thread ${SIMPLE_PRIMARY_AGENT_ID} oix-thread-42`),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Close drawer" }),
    );
    await user.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
    view.rerender(
      <SimpleShell
        {...props}
        settingsOpen={true}
        onCloseSettings={onCloseSettings}
      />,
    );
    await waitFor(() =>
      expect(screen.getByText("Experience choices")).toBeVisible(),
    );
    expect(
      screen.getByRole("button", { name: "Generated interface action" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Back to conversation" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Send prompt" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Back to conversation" }));
    expect(onCloseSettings).toHaveBeenCalledOnce();
  });

  test('keeps Feedback reachable in Settings when the floating button is hidden', async () => {
    const user = userEvent.setup();
    const onLeaveFeedback = vi.fn();
    const onCloseSettings = vi.fn();
    const onFeedbackVisibilityChange = vi.fn(async () => {});
    render(<SimpleShell {...props} settingsOpen feedbackVisible={false}
      onLeaveFeedback={onLeaveFeedback} onCloseSettings={onCloseSettings}
      onFeedbackVisibilityChange={onFeedbackVisibilityChange} />);
    const button = await screen.findByRole('button', { name: 'Leave Feedback' });
    await waitFor(() => expect(button).toBeVisible());
    expect(screen.getByRole('switch', { name: 'Show Feedback button' })).toHaveAttribute('aria-checked', 'false');
    await user.click(button);
    expect(onLeaveFeedback).toHaveBeenCalledOnce();
    expect(onCloseSettings).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('switch', { name: 'Show Feedback button' }));
    expect(onFeedbackVisibilityChange).toHaveBeenCalledOnce();
    expect(onFeedbackVisibilityChange).toHaveBeenCalledWith(true);
  });

  test("collapses an open drawer when the generated interface is used", async () => {
    const user = userEvent.setup();
    render(<SimpleShell {...props} />);
    await user.click(
      await screen.findByRole("button", { name: "Open drawer" }),
    );
    expect(
      screen.getByRole("button", { name: "Close drawer" }),
    ).toBeVisible();
    window.dispatchEvent(new CustomEvent("simple-interface:interaction"));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Open drawer" }),
      ).toBeVisible(),
    );
  });

  test("failed thread binding stops composer and shows explicit recovery", async () => {
    const user = userEvent.setup();
    const onBindThread = vi.fn(async () => {
      throw new Error("Conflict");
    });
    render(<SimpleShell {...props} onBindThread={onBindThread} />);
    await screen.findByRole("button", { name: "Open drawer" });
    await user.click(screen.getByRole("button", { name: "Open drawer" }));
    await user.click(screen.getByRole("button", { name: "Assign thread" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Reload Interpreter to recover",
    );
    expect(
      screen.queryByRole("button", { name: "Send prompt" }),
    ).not.toBeInTheDocument();
  });

  test('desktop Voice settings offer three modes without requiring a Realtime key', async () => {
    const user = userEvent.setup();
    render(<SimpleShell {...props} settingsOpen voiceAdapter={{} as ComposerVoiceAdapter} />);
    const modes = (await screen.findAllByRole('radio')).filter(input => input.tagName === 'INPUT');
    expect(modes.map(input => input.getAttribute('value'))).toEqual(['conversational', 'push-to-talk', 'ambient']);
    await waitFor(() => expect(modes[0]).toBeChecked());
    for (const radio of modes.slice(1)) {
      await user.click(radio);
      await waitFor(() => expect(radio).toBeChecked());
    }
  });

  test('expands the durable conversation and reveals quiet activity detail on demand', async () => {
    const user = userEvent.setup();
    render(<SimpleShell {...props} />);
    const toggle = await screen.findByRole('button', { name: 'Open drawer' });
    await user.click(toggle);
    expect(screen.getByRole('button', { name: 'Close drawer' })).toHaveAttribute('aria-expanded', 'true');
    const detail = screen.getByText('Activity details');
    expect(detail.closest('details')).not.toHaveAttribute('open');
    await user.click(detail);
    expect(detail.closest('details')).toHaveAttribute('open');
    expect(screen.getByText(/messages in this conversation/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close drawer' }));
    expect(screen.getByRole('button', { name: 'Open drawer' })).toHaveAttribute('aria-expanded', 'false');
  });

  test("fresh Local holds pre-existing queued input and never uses the shared draft bridge", async () => {
    ipcMocks.localProfile = true;
    ipcMocks.getComposerState.mockClear();
    ipcMocks.setComposerState.mockClear();
    addAgentPendingInput({ id: "previous", agentId: SIMPLE_PRIMARY_AGENT_ID, draftText: "held",
      previewText: "held", messageText: "held", submittedText: null, stage: "endOfTurn",
      contextSnapshot: null, createdAt: 0, afterNextToolState: null });
    try {
      const user = userEvent.setup();
      render(<SimpleShell {...props} />);
      await user.click(await screen.findByRole("button", { name: "Change draft" }));
      expect(getNextDispatchableAgentPendingInput(SIMPLE_PRIMARY_AGENT_ID)).toBeNull();
      expect(ipcMocks.getComposerState).not.toHaveBeenCalled();
      expect(ipcMocks.setComposerState).not.toHaveBeenCalled();
    } finally {
      ipcMocks.localProfile = false;
      resetAgentPendingInputStoreForTests();
    }
  });

  test("persists an unfinished draft for the app and overlay to share", async () => {
    ipcMocks.setComposerState.mockClear();
    const user = userEvent.setup();
    render(<SimpleShell {...props} />);

    await user.click(
      await screen.findByRole("button", { name: "Change draft" }),
    );

    expect(ipcMocks.setComposerState).toHaveBeenCalledWith({
      draft: "unfinished thought",
    });
  });

  test("creates a new interface in its own window without replacing this one", async () => {
    ipcMocks.openFolderDialog.mockResolvedValueOnce({
      canceled: false,
      filePaths: ["/documents/Second Interface"],
    });
    simpleClientMocks.createProject.mockResolvedValueOnce({
      path: "/documents/Second Interface",
      legacy: false,
      metadata: {
        version: 1,
        id: "second-project",
        name: "Second Interface",
        createdAt: "2026-09-30T00:00:00.000Z",
      },
    });
    ipcMocks.createWindow.mockClear();
    const user = userEvent.setup();
    render(<SimpleShell {...props} />);

    await user.click(
      await screen.findByRole("button", { name: "Open Settings" }),
    );
    await user.click(
      await screen.findByRole("button", { name: "New interface" }),
    );

    await waitFor(() =>
      expect(simpleClientMocks.createProject).toHaveBeenCalledWith(
        "/documents/Second Interface",
        { activate: false },
      ),
    );
    expect(ipcMocks.createWindow).toHaveBeenCalledWith({
      workspacePath: "/documents/Interpreter",
      simpleProjectPath: "/documents/Second Interface",
    });
    expect(
      screen.getByRole("button", { name: "Generated interface action" }),
    ).toBeVisible();
  });
});
