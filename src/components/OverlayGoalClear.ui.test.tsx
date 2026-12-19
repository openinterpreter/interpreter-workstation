import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AgentDashboardTrack } from '../../apps/interpreter-overlay/renderer/AgentDashboardTrack';
import { InputPanel } from '../../apps/interpreter-overlay/renderer/InputPanel';
import { StickyOverlayPill } from '../../apps/interpreter-overlay/renderer/StickyOverlayPill';
import { FullscreenArtifactOverlay } from './FullscreenArtifactOverlay';

const layout = vi.hoisted(() => ({ seed: vi.fn(), active: true, running: false }));
vi.mock('../hooks/useLayout', () => ({
  useLayout: () => ({
    state: {
      fullscreenArtifactTabId: 'file',
      activePaneId: 'center',
      tree: { kind: 'pane', id: 'center', activeTabId: layout.active ? 'chat' : 'file', tabIds: ['file'] },
      tabs: {
        file: { id: 'file', type: 'file', label: 'Example' },
        chat: { id: 'chat', type: 'agent', label: 'Chat', agent: { runtime: {} } },
      },
      leftSidebar: { isOpen: false },
    },
  }),
  useLayoutActions: () => ({ openSeededAgentTab: layout.seed, setFullscreenArtifactTabId: vi.fn() }),
}));
vi.mock('../hooks/useAgentActivityMap', () => ({
  useAgentActivityMap: () => new Map([['chat', { isRunning: layout.running }]]),
}));
vi.mock('../hooks/useFullscreenArtifactEffects', () => ({ useFullscreenArtifactEffects: vi.fn() }));
vi.mock('./ui/tooltip-wrapper', () => ({ TooltipWrapper: () => null }));
vi.mock('@/ipc', () => ({ getRuntimeSystemInfo: () => ({ platform: 'darwin' }) }));

const raw = '  /GOAL\t cLeAr  ';
const ordinary = ['Please explain /goal clear', '/goal set clear'];
const submit = (input: HTMLElement, value: string) => {
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: 'Enter' });
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('overlay Goal clear refusal', () => {
  it.each(['idle', 'streaming', 'no chat'])('keeps fullscreen drafts out of history, dispatch and tab seeds: %s', (mode) => {
    layout.active = mode !== 'no chat';
    layout.running = mode === 'streaming';
    const dispatch = vi.fn();
    window.addEventListener('agent-runtime:send', dispatch);
    try {
      render(<FullscreenArtifactOverlay />);
      const input = screen.getByRole('textbox');
      submit(input, raw);
      if (!layout.running) fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
      expect(dispatch).not.toHaveBeenCalled();
      expect(layout.seed).not.toHaveBeenCalled();
      expect(input).toHaveValue(raw);
      expect(screen.getByRole('alert')).toHaveTextContent(/newer goal/i);
      fireEvent.click(screen.getByRole('button', { name: 'Expand thread summary' }));
      expect(screen.getByText(/Messages here continue/)).toBeInTheDocument();

      for (const text of ordinary) submit(input, text);
      expect(input).toHaveValue('');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(dispatch.mock.calls.map(([event]) => event.detail.text)).toEqual(layout.active ? ordinary : []);
      expect(layout.seed.mock.calls.map(([text]) => text)).toEqual(layout.active ? [] : ordinary);
    } finally {
      window.removeEventListener('agent-runtime:send', dispatch);
    }
  });

  it.each([true, false])('refuses before overlay submit even before a draft echo (simple: %s)', (simpleMode) => {
    vi.stubGlobal('overlay', { onRequestInputFocus: () => () => {} });
    const send = vi.fn();
    const draft = vi.fn();
    render(
      <InputPanel
        simpleMode={simpleMode} shown visible isRecording={false} screenshot={null} transcript=""
        amplitude={0} contextItems={[]} selectionInteractionActive={false}
        onInputFocusChange={vi.fn()} onDraftChange={draft} onClearInputContext={vi.fn()}
        onRemoveContextItem={vi.fn()} onFilesDropped={vi.fn()} onSubmit={send}
        onVoiceToggle={vi.fn()} onDismiss={vi.fn()}
      />,
    );
    const input = screen.getByRole('textbox');
    submit(input, raw);
    fireEvent.keyDown(window, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Send request' }));
    expect(send).not.toHaveBeenCalled();
    expect(draft).toHaveBeenLastCalledWith(raw);
    expect(input).toHaveValue(raw);
    expect(screen.getByRole('alert')).toHaveTextContent(/newer goal/i);
    for (const text of ordinary) submit(input, text);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(send.mock.calls.map(([submission]) => submission.text)).toEqual(ordinary);
  });

  it.each(['sticky', 'dashboard'])('preserves the %s follow-up before IPC', (source) => {
    const send = vi.fn();
    const identity = { agentId: 'chat', threadId: null, windowSessionKey: null };
    if (source === 'sticky') {
      render(<StickyOverlayPill
        stickyChat={{ ...identity, status: 'working', messages: [], pinnedToWindow: true,
          anchorBounds: { x: 0, y: 0, width: 200, height: 200 }, activitySummary: 'Working' }}
        viewportSize={{ width: 1280, height: 800 }}
        onSendMessage={send} onDetach={vi.fn()} onRevealChat={vi.fn()}
      />);
    } else {
      render(<AgentDashboardTrack
        agents={[{ ...identity, label: 'Chat', workspacePath: null, latestAction: null, unreadCount: 0, updatedAt: null }]}
        onSendMessage={send} onStop={vi.fn()} onReveal={vi.fn()}
      />);
      fireEvent.click(screen.getByRole('button', { name: 'Message Chat' }));
    }
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: raw } });
    fireEvent.submit(input.closest('form')!);
    expect(send).not.toHaveBeenCalled();
    expect(input).toHaveValue(raw);
    expect(screen.getByRole('alert')).toHaveTextContent(/newer goal/i);
    fireEvent.change(input, { target: { value: '/goal set clear' } });
    fireEvent.submit(input.closest('form')!);
    expect(send).toHaveBeenCalledExactlyOnceWith('chat', '/goal set clear');
  });
});
