import { createRef } from 'react';
import type { BaseTiptapComposerRef } from '../../agent/components/composer/BaseTiptapComposer';
import { addAgentPendingInput, clearAgentPendingInputs } from '../stores/agentPendingInputStore';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { nativeLocalProfile } from '../../shared/nativeLocal';
import { BOOLEAN_UI_SETTINGS } from '../../shared/booleanSettings';
import { MAIN_COMPOSER_SEND_BUTTON_ID } from '../../shared/element-ids';
import { NativeLocalModels } from './NativeLocalModels';
import { ComposerArea } from '../../agent/components/ComposerArea';
import { loadLayoutState } from '../utils/layoutPersistence';
import { syncAgentProfileTabs } from '../utils/syncAgentProfileTabs';
import { buildStreamRequestBody } from '../hooks/use-chat';
import { profileToModelConfig } from '../../shared/types/profile';
import { applyInitialLocalChoice } from '../utils/initialLocalTab';
import { evaluateOnboardingCompletionGate } from './onboarding/OnboardingOverlay';
import { updateAgentActivity } from '../stores/agentActivityStore';

const inputs = vi.hoisted(() => ({
  list: vi.fn(), save: vi.fn(), profiles: vi.fn(), acquire: vi.fn(), toast: vi.fn(),
}));
vi.mock('../api', async original => ({
  ...await original<typeof import('../api')>(), getProfiles: inputs.profiles,
}));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ showToast: inputs.toast }) }));
vi.mock('../ipc', async original => {
  const native = { list: inputs.list, acquire: inputs.acquire, onProgress: () => () => {}, cancel: vi.fn() };
  return {
    ...await original<typeof import('../ipc')>(), getNativeLocal: () => native,
    providers: { saveSetupSelection: inputs.save },
    workspace: { get: async () => ({ workspace: '/workspace' }), onChanged: () => () => {} },
    files: { isDirectory: async () => ({ isDirectory: true }) },
    nativeTools: { getSandboxMode: async () => ({ mode: 'workspace-write' }) },
    stt: {
      getSettings: async () => ({ settings: (await import('../../shared/types/stt')).DEFAULT_STT_SETTINGS }),
      onSettingsChanged: () => () => {},
    },
    skills: { list: async () => ({ success: true, data: {
      project: { rootPath: '/workspace/.skills', skills: [] }, global: { rootPath: '/skills', skills: [] },
    } }), onChanged: () => () => {} },
  };
});
vi.mock('../hooks/useLayout', () => ({
  useLayout: () => ({ state: { tabs: {} } }), useLayoutActions: () => ({}),
}));
vi.stubGlobal('EventSource', class { close() {} });
const model = { id: 'unsloth/Qwen3-1.7B-GGUF:Q4_K_M', displayName: 'Qwen3 1.7B', downloaded: true, sizeBytes: 1107409472 };
const saved = { ...nativeLocalProfile(model), destinationRevision: 'synthetic' };
beforeEach(() => {
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
  inputs.list.mockResolvedValueOnce({ engineAvailable: true, models: [{ ...model, downloaded: false }] })
    .mockResolvedValue({ engineAvailable: true, models: [model] });
  inputs.acquire.mockResolvedValue({ model: model.id, sizeBytes: model.sizeBytes });
  inputs.profiles.mockResolvedValue({ profiles: [], defaultProfileId: null, fastProfileId: null });
  inputs.save.mockImplementation(async () => {
    inputs.profiles.mockResolvedValue({ profiles: [saved], defaultProfileId: saved.id, fastProfileId: null });
    return 'saved';
  });
});

function chat() {
  const state = loadLayoutState('fresh');
  const [tab] = Object.values(state.tabs);
  const agent = tab.agent!;
  const editor = createRef<BaseTiptapComposerRef>();
  const send = vi.fn();
  const composer = (draft = '') => {
    const config = agent.runtime.modelConfig;
    const submit = (message: string) => send(buildStreamRequestBody({
      profileId: config.profileId ?? '', threadId: null, message, attachments: [], skills: [],
      options: { agentId: tab.id, callerToken: agent.session.callerToken, workspacePath: '/workspace',
        model: config.modelId, codexProfileId: config.codexProfileId },
    }));
    return <ComposerArea ref={editor} isTerminal={false} agentId={tab.id} messageCount={0} workspacePath="/workspace"
      modelConfig={config} initialDraft={draft} onAgentSend={submit}
      showSuggestionChips={false} showQueuedMessages={false} />;
  };
  return { state, tab, agent, send, composer, editor };
}

test.each(['immediate', 'settled', 'download and use'])('first Local send after %s', async timing => {
  const { state, tab, agent, send, composer, editor } = chat();
  const complete = vi.fn();
  expect(BOOLEAN_UI_SETTINGS.advancedMode.default).toBe(true);
  const auto = timing === 'download and use';
  const view = render(<NativeLocalModels onboarding onFirstLocalSelection={auto ? vi.fn() : undefined} onSelected={complete} />);
  fireEvent.click(screen.getByText('Check availability'));
  fireEvent.click(await screen.findByText(auto ? 'Download and use' : 'Download'));
  if (!auto) {
    await screen.findByText('Downloaded and verified');
    expect(inputs.save).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Use Local and continue'));
  }
  await waitFor(() => expect(complete).toHaveBeenCalledExactlyOnceWith(saved.id));
  expect(inputs.save).toHaveBeenCalledOnce();
  expect(inputs.save.mock.calls[0][0].defaultProfileId).toBe(saved.id);
  const gate = await evaluateOnboardingCompletionGate(inputs.profiles, { localProfileId: complete.mock.calls[0][0] });
  if (gate.kind !== 'allow-completion' || !gate.localProfile) throw Error('Selection missing');
  const refresh = () => syncAgentProfileTabs({
    tabs: state.tabs, profiles: [saved], defaultProfileId: saved.id, pendingTabIds: new Set(), isAgentRunning: () => false,
  });
  if (timing === 'settled') expect(refresh().changed).toBe(false);
  applyInitialLocalChoice(state, gate.localProfile, (id, config) => {
    expect(id).toBe(tab.id);
    agent.runtime.modelConfig = config;
  });
  expect(agent.runtime.modelConfig).toEqual(profileToModelConfig(saved));
  view.rerender(composer());
  await waitFor(() => expect(view.container.querySelector('.main-composer-editor')).toBeInTheDocument());
  act(() => editor.current!.insertText('synthetic'));
  const submit = await screen.findByTestId(MAIN_COMPOSER_SEND_BUTTON_ID);
  await waitFor(() => expect(submit).toBeEnabled());
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(submit);
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(refresh().changed).toBe(false);
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0]).toMatchObject({
    profileId: saved.id, model: model.id, codexProfileId: 'local', agentId: tab.id, message: 'synthetic',
  });
});

test('an unresolved first tab keeps the draft and requires another deliberate send', async () => {
  const { agent, composer, send } = chat();
  const view = render(composer('synthetic'));
  const submit = await screen.findByTestId(MAIN_COMPOSER_SEND_BUTTON_ID);
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
  await waitFor(() => expect(inputs.toast).toHaveBeenCalled());
  expect(view.container.querySelector('.ProseMirror')).toHaveTextContent('synthetic');
  agent.runtime.modelConfig = profileToModelConfig(saved);
  view.rerender(composer());
  expect(send).not.toHaveBeenCalled();
  expect(view.container.querySelector('.ProseMirror')).toHaveTextContent('synthetic');
  fireEvent.click(submit);
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0][0]).toMatchObject({ profileId: saved.id, model: model.id, message: 'synthetic' });
});

test.each(['failed', 'changed'])('no handoff on %s save', async status => {
  inputs.save.mockResolvedValue(status);
  inputs.list.mockReset().mockResolvedValue({ engineAvailable: true, models: [model] });
  const done = vi.fn();
  render(<NativeLocalModels onboarding onSelected={done} />);
  fireEvent.click(screen.getByText('Check availability'));
  fireEvent.click(await screen.findByText('Use Local and continue'));
  await screen.findByRole('alert');
  expect(done).not.toHaveBeenCalled();
});

test('mere availability never binds, and missing, changed, ambiguous or mismatched profiles require review', async () => {
  const current = { profiles: [saved], defaultProfileId: saved.id, fastProfileId: null };
  expect(await evaluateOnboardingCompletionGate(async () => current)).toEqual({ kind: 'allow-completion' });
  for (const snapshot of [ { ...current, defaultProfileId: 'other' }, { ...current, profiles: [] },
    { ...current, profiles: [{ ...saved, destinationRevision: null }] },
    { ...current, profiles: [saved, saved] }, { ...current, profiles: [{ ...saved, modelId: 'other' }] } ]) {
    const gate = await evaluateOnboardingCompletionGate(async () => snapshot, { localProfileId: saved.id });
    expect(gate.kind).toBe('require-model-setup');
  }
});

test.each(['stored', 'bootstrap', 'thread', 'conversation', 'changed', 'active', 'delegated', 'queued', 'mutated', 'replaced'])(
  'preserve %s tab', kind => {
    const { state, tab, agent } = chat();
    let current = state;
    if (kind === 'stored') {
      localStorage.setItem('workstation.layout.v6.restored', JSON.stringify(state));
      current = loadLayoutState('restored');
    }
    if (kind === 'bootstrap') current = loadLayoutState('bootstrap', structuredClone(state));
    if (kind === 'thread') agent.session.codexThreadId = 'prior';
    if (kind === 'conversation') agent.session.conversationId = 'prior';
    if (kind === 'changed') agent.runtime.modelConfig = { provider: 'local', modelId: 'other' };
    if (kind === 'active') updateAgentActivity(tab.id, { isRunning: true });
    if (kind === 'queued') addAgentPendingInput({
      id: 'pending', agentId: tab.id, draftText: 'held', previewText: 'held', messageText: 'held',
      stage: 'endOfTurn', afterNextToolState: null, submittedText: null, contextSnapshot: null, createdAt: 1,
    });
    if (kind === 'mutated') agent.runtime.modelConfig.modelId = 'other';
    if (kind === 'replaced') agent.session = { ...agent.session };
    if (kind === 'delegated') agent.session.requestId = 'request';
    const update = vi.fn();
    applyInitialLocalChoice(current, saved, update);
    clearAgentPendingInputs(tab.id);
    expect(update).not.toHaveBeenCalled();
  },
);
