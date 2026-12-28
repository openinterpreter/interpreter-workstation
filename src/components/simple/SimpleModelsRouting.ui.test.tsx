import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, useState } from "react";
import { beforeEach, expect, test, vi } from "vitest";

const readProfile = vi.hoisted(() => vi.fn());
const activeProject = vi.hoisted(() => ({ id: 'project' }));
const readDraft = vi.hoisted(() => vi.fn(async () => ({ draft: "" })));
const clear = vi.hoisted(() => vi.fn());
const bind = vi.hoisted(() => vi.fn());
const destinations = vi.hoisted(() => vi.fn());
const advanced = vi.hoisted(() => vi.fn());
const selection = vi.hoisted(() => ({ retired: false, missing: false }));
const selectProfile = vi.hoisted(() => vi.fn(async (defaultProfileId: string) => ({ success: true, defaultProfileId })));
vi.mock("../../contexts/LayoutContext", async () => ({
  LayoutContext: (await import("react")).createContext({ openSettings: advanced, getWorkstationContext: () => null }),
}));
vi.mock("../../contexts/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock("../../../agent/hooks/useAgentNotifications", () => ({ useAgentNotifications: () => undefined }));
vi.mock("../../../agent/components/composer/ContextPreview", () => ({ setLastSentContext: vi.fn() }));
vi.mock("../../../agent/components/ThreadWakeSources", () => ({ ThreadWakeIndicator: () => null }));
const chat = vi.hoisted(() => ({
  messages: [], historyBlocked: false, retiredThread: false, streamingMessage: null, observedActiveTurnId: null, historyLoaded: true, isStreaming: false,
  recovery: { kind: "retry", run: vi.fn() },
  error: "[not_enough_tokens]", errorDetails: null, errorEndpointBaseUrl: null, retrying: null,
  planChecklist: null, showError: vi.fn(), sendMessage: vi.fn(), stopGeneration: vi.fn(),
  stopBackgroundProcess: vi.fn(), threadId: "example-thread",
}));
vi.mock("../../hooks/use-chat", () => ({ useChat: (id: string, options: { initialThreadId?: string; callerToken: string }) => {
  destinations(id, options);
  return { ...chat, historyBlocked: !!options.initialThreadId && chat.historyBlocked, threadId: options.initialThreadId ?? null, retiredThread: !!options.initialThreadId && chat.retiredThread };
}, textContent: () => "" }));
vi.mock("../../../agent/components/prompt-kit/thread-messages", async () => {
  const { ThreadErrorWithLayout } = await import("../../../agent/components/prompt-kit/thread-error-display");
  return {
    ThreadMessages: ({ error, openSettings, providerLabel, recovery, onStartNewChatWithHistory }: ComponentProps<
      typeof import("../../../agent/components/prompt-kit/thread-messages").ThreadMessages
    >) => (
      <ThreadErrorWithLayout rawError={error} providerLabel={providerLabel} openSettings={openSettings}
        recovery={recovery} onStartNewChatWithHistory={onStartNewChatWithHistory} />
    ),
  };
});
vi.mock("../Approvals", () => ({ Approvals: () => null }));
vi.mock("./SimpleWhatsNew", () => ({ SimpleWhatsNew: () => null }));
vi.mock("./SimpleChannelsSettings", () => ({ SimpleChannelsSettings: () => null }));
vi.mock('../../stores/approvalsStore', () => ({
  getApprovalsSnapshot: () => [],
  refreshApprovals: async () => {},
  subscribeApprovals: () => () => {},
}));
vi.mock("../../../agent/components/ComposerArea", () => ({
  ComposerArea: () => null,
}));
vi.mock("../../../agent/contexts/AgentMetadataContext", () => ({
  AgentMetadataProvider: ({ children }: { children: React.ReactNode }) =>
    children,
}));
vi.mock("../../../agent/contexts/AgentErrorContext", () => ({
  AgentErrorProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../../api", () => ({
  getProfiles: async () => ({
    profiles: [
      {
        id: "openai",
        name: "OpenAI", destinationRevision: "v1",
        modelId: "gpt-6-sol",
        isBuiltin: false,
        provider: "api",
        reasoningEffort: "low",
      },
      { id: "other", name: "Other", destinationRevision: "v2", modelId: "synthetic", isBuiltin: false, provider: "api" },
    ],
    defaultProfileId: selection.retired || selection.missing ? null : "openai",
    retiredSelections: selection.retired ? { default: true } : undefined,
  }),
  setDefaultProfile: selectProfile,
}));
vi.mock("../../remote/workstationConnection", () => ({
  isRemoteWorkstationHost: () => false,
  isWorkstationReadOnly: () => false,
}));
vi.mock("@/ipc", () => ({
  getHostCapabilities: () => ({ onboardingSteps: { whatsapp: true } }),
  apiRequest: async () => ({ ok: true, status: 200, data: {} }),
  getApiUrl: async (path: string) => path,
  agentTabs: { consumeStartup: vi.fn(), reportActivity: async () => ({ success: true }) },
  tts: { getSettings: async () => ({ settings: { voiceResetEnabled: false } }), onSettingsChanged: () => () => {} },
  theme: { get: async () => ({ theme: 'system' }), set: async () => ({ success: true }), onChanged: () => () => {} },
  openFolderDialog: vi.fn(),
  profiles: { get: readProfile, onChanged: () => () => {}, onDefaultChanged: () => () => {} },
  quickActions: { onSimpleProjectAction: () => () => {} },
  simplePrimaryThread: {
    clear,
    onOverlaySubmit: () => () => {},
  },
  simpleComposerState: {
    get: readDraft,
    set: vi.fn(async () => ({ success: true })),
    onChanged: () => () => {},
  },
  windowIpc: { onFocusChanged: () => () => {} },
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
          id: activeProject.id,
          name: "My Interface",
          createdAt: "2026-09-30T00:00:00.000Z",
        },
      },
      recent: [],
    }),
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

import { addAgentPendingInput, getAgentPendingInputs, removeAgentPendingInput } from "../../stores/agentPendingInputStore";
import { WindowsSetupContext } from "../../contexts/WindowsSetupContext";
import { SimpleShell, SIMPLE_PRIMARY_AGENT_ID, sendSimpleMessage } from "./SimpleShell";

function SimpleSurface({ saved = false, workspace = "/documents/Interpreter" }: { saved?: boolean; workspace?: string }) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  return (
    <SimpleShell
      workspacePath={workspace}
      initialThreadId={saved ? "example-thread" : null}
      onBindThread={bind}
      onOpenSettings={() => setSettingsOpen(true)}
      settingsOpen={settingsOpen}
      onCloseSettings={() => setSettingsOpen(false)}
      feedbackVisible={false}
      onFeedbackVisibilityChange={vi.fn()}
      onLeaveFeedback={vi.fn()}
      canvas={<div />}
    />
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  selection.retired = false;
  selection.missing = false;
  activeProject.id = 'project';
});

test('Simple Settings can reopen skipped Windows setup without sending', async () => {
  const user = userEvent.setup();
  const reopen = vi.fn();
  render(<WindowsSetupContext.Provider value={{ reopen, awaitingResult: false }}><SimpleSurface /></WindowsSetupContext.Provider>);
  await user.click(await screen.findByRole('button', { name: 'Open Settings' }));
  await user.click(await screen.findByRole('button', { name: 'Review Windows setup' }));
  expect(reopen).toHaveBeenCalledTimes(1);
  expect(chat.sendMessage).not.toHaveBeenCalled();
  expect(selectProfile).not.toHaveBeenCalled();
});

test('Simple recovery verifies the current project and saved provider revision', async () => {
  const saved = { id: 'openai', modelId: 'gpt-6-sol', provider: 'api', destinationRevision: 'v1' };
  readProfile.mockResolvedValue(saved);
  render(<SimpleSurface />);
  await waitFor(() => expect(destinations.mock.calls.slice(-1)[0]?.[0]).toBe(saved.id));
  const verify = destinations.mock.calls.slice(-1)[0]![1].verifyRecovery;
  expect(await verify()).toBe(true);
  readProfile.mockResolvedValueOnce({ ...saved, destinationRevision: 'changed' });
  expect(await verify()).toBe(false);
  readProfile.mockResolvedValueOnce({ ...saved, modelId: 'changed' });
  expect(await verify()).toBe(false);
  activeProject.id = 'different';
  expect(await verify()).toBe(false);
  expect(chat.sendMessage).not.toHaveBeenCalled();
});

test("a saved credit error opens the Simple Models drawer without navigating the hidden Advanced layout", async () => {
  const user = userEvent.setup();
  render(<SimpleSurface />);
  await user.click(await screen.findByRole("button", { name: "Open drawer" }));
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  await user.click(await screen.findByRole("button", { name: "Models" }));
  expect(advanced).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByText("Model management")).toBeVisible());
  expect(screen.getByRole("heading", { name: "Models" })).toBeVisible();
  expect(screen.queryByText(/checkout|sign in|upgrade plan|billing/i)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await waitFor(() => expect(screen.getByText("Experience choices")).toBeVisible());
  expect(selectProfile).not.toHaveBeenCalled();
  expect(chat.sendMessage).not.toHaveBeenCalled();
  await user.click(screen.getByRole("radio", { name: /Other/ }));
  expect(selectProfile).toHaveBeenCalledExactlyOnceWith("other");
  expect(chat.sendMessage).not.toHaveBeenCalled();
});

test("an upgraded Simple profile stays unselected through Settings and Models navigation", async () => {
  selection.retired = true;
  const user = userEvent.setup();
  const checkUnselected = () => {
    const models = within(screen.getByRole("radiogroup", { name: "Model" }));
    expect(models.getAllByRole("radio", { checked: false })).toHaveLength(2);
    expect(models.queryByRole("radio", { checked: true })).toBeNull();
  };
  render(<SimpleSurface />);
  await user.click(await screen.findByRole("button", { name: "Open settings" }));
  await waitFor(() => expect(screen.getByText("Experience choices")).toBeVisible());
  checkUnselected();
  await user.click(screen.getByRole("button", { name: "Add or manage models" }));
  await waitFor(() => expect(screen.getByText("Model management")).toBeVisible());
  await user.click(screen.getByRole("button", { name: "Settings" }));
  checkUnselected();
  expect(advanced).not.toHaveBeenCalled();
  expect(selectProfile).not.toHaveBeenCalled();
  expect(chat.sendMessage).not.toHaveBeenCalled();
  await user.click(screen.getByRole("radio", { name: /Other/ }));
  expect(selectProfile).toHaveBeenCalledExactlyOnceWith("other");
  expect(chat.sendMessage).not.toHaveBeenCalled();
});

test("an unmarked null default never moves a waiting draft to the first remote", async () => {
  selection.missing = true;
  const user = userEvent.setup();
  const agentId = SIMPLE_PRIMARY_AGENT_ID;
  addAgentPendingInput({
    id: "waiting", agentId, draftText: "old", messageText: "old", previewText: "old",
    stage: "endOfTurn", afterNextToolState: null, submittedText: null, contextSnapshot: null, createdAt: 1,
  });
  const view = render(<SimpleSurface />);
  try {
    await user.click(await screen.findByRole("button", { name: "Open settings" }));
    const pick = await screen.findByRole("radio", { name: /Other/ });
    const models = within(screen.getByRole("radiogroup", { name: "Model" }));
    expect(models.getAllByRole("radio", { checked: false })).toHaveLength(2);
    expect(models.queryByRole("radio", { checked: true })).toBeNull();
    expect(selectProfile).not.toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();
    await user.click(pick);
    await waitFor(() => expect(pick).toBeChecked());
    expect(getAgentPendingInputs(agentId)).toMatchObject([{ id: "waiting", heldForRetiredModel: true }]);
    expect(chat.sendMessage).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    removeAgentPendingInput(agentId, "waiting");
  }
});

test.each([false, true])("a replacement cannot dispatch a retired queue (saved history: %s)", async (saved) => {
  selection.retired = true;
  const agentId = SIMPLE_PRIMARY_AGENT_ID;
  const user = userEvent.setup();
  addAgentPendingInput({
    id: "queued", agentId, draftText: "queued", messageText: "queued", previewText: "queued",
    stage: "endOfTurn", afterNextToolState: null, submittedText: null, contextSnapshot: null, createdAt: 1,
  });
  chat.historyLoaded = !saved;
  const view = render(<SimpleSurface saved={saved} />);
  try {
    await user.click(await screen.findByRole("button", { name: "Open settings" }));
    const pick = await screen.findByRole("radio", { name: /Other/ });
    let reject!: (error: Error) => void;
    selectProfile.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    await user.click(pick);
    reject(new Error("synthetic refusal"));
    await screen.findByText(/Could not save the selected model/);
    expect(chat.sendMessage).not.toHaveBeenCalled();
    await user.click(pick);
    await waitFor(() => expect(screen.getByRole("radio", { name: /Other/ })).toBeChecked());
    expect(chat.sendMessage).not.toHaveBeenCalled();
    chat.historyLoaded = true;
    chat.retiredThread = saved;
    view.rerender(<SimpleSurface saved={saved} />);
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(getAgentPendingInputs(agentId).map(input => input.id)).toEqual(["queued"]);
    if (saved) {
      expect(() => sendSimpleMessage("new text", "/synthetic")).toThrow(/Choose a provider/);
      expect(chat.sendMessage).not.toHaveBeenCalled();
    }
  } finally {
    view.unmount();
    removeAgentPendingInput(agentId, "queued");
    chat.historyLoaded = true;
    chat.retiredThread = false;
  }
});

test.each([false, true])("a saved replacement waits for the original route before dequeuing (retired: %s)", async (retired) => {
  const agentId = SIMPLE_PRIMARY_AGENT_ID;
  chat.historyLoaded = false;
  chat.sendMessage.mockImplementationOnce((_text, options) => options.pendingDelivery.finish(true));
  const view = render(<SimpleSurface saved />);
  try {
    await waitFor(() => expect(() => sendSimpleMessage("new text", "/synthetic")).toThrow(/history to load/));
    act(() => addAgentPendingInput({
      id: "waiting", agentId, draftText: "test", messageText: "test", previewText: "test",
      stage: "endOfTurn", afterNextToolState: null, submittedText: null, contextSnapshot: null, createdAt: 1,
    }));
    expect(chat.sendMessage).not.toHaveBeenCalled();
    chat.historyLoaded = true;
    chat.retiredThread = retired;
    view.rerender(<SimpleSurface saved />);
    expect(chat.sendMessage).toHaveBeenCalledTimes(retired ? 0 : 1);
    expect(getAgentPendingInputs(agentId)).toHaveLength(retired ? 1 : 0);
  } finally {
    view.unmount();
    removeAgentPendingInput(agentId, "waiting");
    chat.historyLoaded = true;
    chat.retiredThread = false;
  }
});

test('a remounted Simple workspace holds the prior generation even before its first drain', async () => {
  chat.historyLoaded = false;
  const agentId = SIMPLE_PRIMARY_AGENT_ID;
  const first = render(<SimpleSurface saved />);
  try {
    await waitFor(() => expect(destinations).toHaveBeenCalled());
    addAgentPendingInput({ id: "old", agentId, draftText: "prior", messageText: "prior", previewText: "prior",
      stage: "endOfTurn", afterNextToolState: null, submittedText: null, contextSnapshot: null, createdAt: 1 });
    first.unmount();
    chat.historyLoaded = true;
    render(<SimpleSurface workspace="/other" />);
    await waitFor(() => expect(destinations.mock.lastCall?.[1].initialThreadId).toBeUndefined());
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(getAgentPendingInputs(agentId)).toMatchObject([{ id: "old", heldForRetiredModel: true }]);
  } finally {
    chat.historyLoaded = true;
    removeAgentPendingInput(agentId, "old");
  }
});

test('settled unknown history permits deliberate detachment only for the observed generation', async () => {
  const user = userEvent.setup();
  chat.historyLoaded = false;
  chat.historyBlocked = true;
  const view = render(<SimpleSurface saved />);
  try {
    await user.click(await screen.findByRole("button", { name: "Open Settings" }));
    expect(screen.queryByRole("button", { name: "Start new chat" })).toBeNull();
    chat.historyLoaded = true;
    view.rerender(<SimpleSurface saved />);
    const start = await screen.findByRole("button", { name: "Start new chat" });
    expect(clear).not.toHaveBeenCalled();
    let release!: (result: { draft: string }) => void;
    readDraft.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    await user.click(start);
    chat.historyLoaded = false;
    view.rerender(<SimpleSurface saved workspace="/other" />);
    release({ draft: "" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Start new chat" })).toBeNull());
    expect(clear).not.toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();
  } finally {
    chat.historyLoaded = true;
    chat.historyBlocked = false;
  }
});

test('unknown history can be left deliberately while its held draft stays out of the fresh send', async () => {
  const user = userEvent.setup();
  const agentId = SIMPLE_PRIMARY_AGENT_ID;
  chat.historyBlocked = true;
  const view = render(<SimpleSurface saved />);
  try {
    await user.click(await screen.findByRole("button", { name: "Open Settings" }));
    act(() => addAgentPendingInput({ id: "held", agentId, draftText: "review this", messageText: "private content",
      previewText: "review this", stage: "endOfTurn", afterNextToolState: null, submittedText: null,
      contextSnapshot: null, createdAt: 1 }));
    clear.mockResolvedValue({ threadId: null });
    await user.click(await screen.findByRole("button", { name: "Start new chat" }));
    expect(clear).toHaveBeenCalledExactlyOnceWith({ expectedThreadId: "example-thread",
      expectedWorkspace: "/documents/Interpreter", profileId: "openai", destinationRevision: "v1" });
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(getAgentPendingInputs(agentId)).toMatchObject([{ id: "held", heldForRetiredModel: true }]);
    await user.click(await screen.findByRole("button", { name: "Open Settings" }));
    await user.click(await screen.findByText("Unsent drafts from the previous chat"));
    await waitFor(() => expect(screen.getByText("review this")).toBeVisible());
    sendSimpleMessage("fresh", "/documents/Interpreter");
    expect(chat.sendMessage).toHaveBeenCalledTimes(1);
    expect(chat.sendMessage.mock.calls[0][0]).toBe("fresh");
  } finally {
    chat.historyBlocked = false;
    view.unmount();
    removeAgentPendingInput(agentId, "held");
  }
});

test('a deliberate new Simple chat detaches only the retired primary and sends fresh input once', async () => {
  const user = userEvent.setup();
  chat.retiredThread = true;
  selection.retired = true;
  const id = SIMPLE_PRIMARY_AGENT_ID;
  addAgentPendingInput({
    id: "prior", agentId: id, workspacePath: "/documents/Interpreter", draftText: "prior", messageText: "prior", previewText: "prior",
    stage: "endOfTurn", afterNextToolState: null, submittedText: null, contextSnapshot: null, createdAt: 1,
  });
  const view = render(<SimpleSurface saved />);
  try {
    await user.click(await screen.findByRole("button", { name: "Open settings" }));
    await user.click(await screen.findByRole("radio", { name: /Other/ }));
    await waitFor(() => expect(screen.getByRole("radio", { name: /Other/ })).toBeChecked());
    const before = destinations.mock.lastCall![1];
    expect(before.initialThreadId).toBe("example-thread");
    expect(() => sendSimpleMessage("blocked", "/synthetic")).toThrow();
    clear.mockRejectedValueOnce(new Error("other claimant")).mockResolvedValue({ threadId: null });
    const start = await screen.findByRole("button", { name: "Start new chat" });
    readDraft.mockResolvedValueOnce({ draft: "unfinished" });
    await user.click(start);
    await screen.findByText(/Save or remove the current draft/);
    expect(clear).not.toHaveBeenCalled();
    await user.click(start);
    await screen.findByText(/Could not start a new chat/);
    expect(() => sendSimpleMessage("blocked", "/synthetic")).toThrow();
    expect(chat.sendMessage).not.toHaveBeenCalled();
    await user.click(start);
    expect(clear).toHaveBeenLastCalledWith({ expectedThreadId: "example-thread",
      expectedWorkspace: "/documents/Interpreter", profileId: "other", destinationRevision: "v2" });
    await waitFor(() => expect(destinations.mock.lastCall![1].initialThreadId).toBeUndefined());
    const [profile, after] = destinations.mock.lastCall!;
    expect(profile).toBe("other");
    expect(after.callerToken).not.toBe(before.callerToken);
    expect(getAgentPendingInputs(id)).toMatchObject([{ id: "prior", heldForRetiredModel: true }]);
    expect(chat.sendMessage).not.toHaveBeenCalled();
    sendSimpleMessage("fresh", "/synthetic");
    expect(chat.sendMessage).toHaveBeenCalledTimes(1);
    expect(chat.sendMessage.mock.calls[0][0]).toBe("fresh");
    expect(JSON.stringify(chat.sendMessage.mock.calls)).not.toMatch(/prior|example-thread/);
    expect(bind).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    removeAgentPendingInput(id, "prior");
    chat.retiredThread = false;
  }
});
