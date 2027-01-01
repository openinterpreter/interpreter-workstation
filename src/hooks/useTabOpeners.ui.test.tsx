import { renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import type { LayoutState } from '../../shared/types/layout';
import { createConfiguredAgentTab } from '../utils/layoutHelpers';
import { addAgentPendingInput, getAgentPendingInputs, removeAgentPendingInput } from '../stores/agentPendingInputStore';
import { useTabOpeners } from './useTabOpeners';

vi.mock('../api', () => ({}));
vi.mock('../i18n', () => ({ tr: (key: string) => key }));
vi.mock('@/ipc', () => ({}));
vi.mock('@/utils/telemetry', () => ({ trackNewChat: vi.fn() }));
vi.mock('../components/RightPanel', () => ({}));
vi.mock('../../agent/utils/focusComposer', () => ({ focusComposer: vi.fn() }));

test('a retired fast selection requires consent before seeding a search with the remote default', () => {
  const updateState = vi.fn();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { result } = renderHook(() => useTabOpeners({
    getFastAgentModelConfig: () => 'selection-required',
    getDefaultAgentModelConfig: () => ({ provider: 'openai-oauth', modelId: 'remote' }),
    updateState, getActivePane: () => 'main', closeTab: vi.fn(),
    stateRef: { current: {} as never }, workspacePathRef: { current: null },
  }));
  const search = () => result.current.openSeededAgentTab('synthetic', { preferFastProfile: true });
  expect(search()).toBe('');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('remote (openai-oauth)'));
  expect(updateState).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  search();
  expect(updateState).toHaveBeenCalledOnce();
});

test('opening the replacement creates an independent session with no history, startup or pending input', () => {
  const old = createConfiguredAgentTab({
    id: 'old', modelConfig: { provider: 'hosted', modelId: 'interpreter-smart' },
    conversationId: 'old-chat', codexThreadId: 'old-thread', callerToken: 'synthetic',
    initialMessage: 'prior prompt', startupId: 'prior-startup',
  });
  addAgentPendingInput({
    id: 'queued', agentId: old.id, draftText: 'draft', messageText: 'draft', previewText: 'draft',
    stage: 'endOfTurn', afterNextToolState: null, submittedText: null, contextSnapshot: null, createdAt: 1,
  });
  const stateRef = { current: {
    tabs: { old }, tree: { kind: 'pane', id: 'main', tabIds: ['old'], activeTabId: 'old' },
  } as unknown as LayoutState };
  const replacement = { provider: 'api' as const, modelId: 'synthetic', profileId: 'explicit' };
  try {
    const { result } = renderHook(() => useTabOpeners({
      stateRef, updateState: fn => { stateRef.current = fn(stateRef.current); },
      getFastAgentModelConfig: () => null, getDefaultAgentModelConfig: () => replacement,
      getActivePane: () => 'main', closeTab: vi.fn(), workspacePathRef: { current: null },
    }));
    result.current.openAgentTab('new', 'Explicit', { modelConfig: replacement });
    const next = Object.values(stateRef.current.tabs).find(tab => tab.id !== old.id)!;
    expect(next.agent?.runtime.modelConfig).toEqual(replacement);
    expect(next.agent?.session).toEqual({ callerToken: expect.any(String) });
    expect(next.agent?.session.callerToken).not.toBe('synthetic');
    expect(getAgentPendingInputs(next.id)).toEqual([]);
    expect(stateRef.current.tabs.old).toBe(old);
    expect(getAgentPendingInputs(old.id).map(input => input.id)).toEqual(['queued']);
  } finally {
    removeAgentPendingInput(old.id, 'queued');
  }
});
