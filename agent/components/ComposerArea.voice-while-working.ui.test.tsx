import { LayoutContext } from '../../src/contexts/LayoutContext';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { combineMoonshineDraftText } from './composerDictation';
import { ComposerArea } from './ComposerArea';
import type { ComposerVoiceAdapter } from './composerVoiceAdapter';
import { MAIN_COMPOSER_SEND_BUTTON_ID, MAIN_COMPOSER_VOICE_BUTTON_ID } from '../../shared/element-ids';

// The composer reads its workspace, sandbox mode, speech settings and skill
// list from the bridge when it mounts. The test environment has no bridge, so
// answer those reads with inert values and keep every other export real.
// Plain functions (not vi.fn) survive the suite-wide mockReset.
vi.mock('../../src/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/ipc')>()),
  workspace: {
    get: async () => ({ workspace: null }),
    onChanged: () => () => {},
  },
  files: { isDirectory: async () => ({ isDirectory: true }) },
  nativeTools: {
    getSandboxMode: async () => ({ mode: 'workspace-write' }),
  },
  stt: {
    getSettings: async () => ({
      settings: { ...(await import('../../shared/types/stt')).DEFAULT_STT_SETTINGS, voiceMode: mode, previewBeforeSendMs: 0 },
    }),
    onSettingsChanged: () => () => {},
  },
  skills: {
    list: async () => ({
      success: true,
      data: {
        project: { rootPath: '/workspace/.skills', skills: [] },
        global: { rootPath: '/skills', skills: [] },
      },
    }),
    onChanged: () => () => {},
  },
}));

// The editor may open bridge event streams the test environment lacks.
vi.stubGlobal('EventSource', class {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  close() {}
});

vi.mock('../../src/hooks/useLayout', () => {
  const layout = { state: { tabs: {} } };
  const actions = { openFile: () => {}, openFolder: () => {}, openBrowser: () => {} };
  return { useLayout: () => layout, useLayoutActions: () => actions };
});

vi.mock('../../src/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: () => {} }),
}));

let mode = 'conversational';
function renderComposer(isStreaming = false, native = true, draft = '') {
  const send = vi.fn();
  const stop = vi.fn();
  let receive: (pcm: Uint8Array) => void;
  let text = '';
  let isSpeech = true;
  const adapter = {
    QwenStreamingCaptureSession: class {
      constructor(options: { onPcmChunk: typeof receive }) { receive = options.onPcmChunk; }
      start() {}
      stop = stop;
    },
    QwenVoiceStreamBridge: class {
      async snapshotUtterance() { return { transcript: text }; }
      async ensureSession() { return 'fake'; }
      async waitForQueuedChunks() {}
      reset() {}
      abort() {}
      async enqueueChunk(_: Uint8Array, update: (value: object) => void) {
        update({ transcript: text, isSpeech });
      }
    },
    checkEndOfTurn: async () => ({ done: true }),
    warmVoiceStreamSession: async () => {},
    finishVoiceStreamSession: async () => 'final words',
    emitVoiceLatencyEvent: vi.fn(),
    trackVoiceModeStarted: vi.fn(),
    trackVoiceModeStopped: vi.fn(),
  } as unknown as ComposerVoiceAdapter;
  const view = render(<ComposerArea isTerminal={false} agentId="agent-voice-while-working" messageCount={1}
    workspacePath="/workspace" isStreaming={isStreaming} initialDraft={draft} voiceAdapter={native ? adapter : undefined}
    onAgentSend={send} showSuggestionChips={false} showQueuedMessages={false} showResizeHandle={false} />);
  return { ...view, send, stop, speak(transcript: string, speaking = true) {
    text = transcript;
    isSpeech = speaking;
    act(() => receive(new Uint8Array([1])));
  }};
}

describe('desktop composer voice', () => {
  beforeEach(() => {
    mode = 'conversational';
    Object.defineProperties(Range.prototype, {
      getClientRects: { configurable: true, value: () => [] },
      getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
    });
  });
  afterEach(() => {
    Reflect.deleteProperty(Range.prototype, 'getClientRects');
    Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
  });
  test('Local composer ignores an unowned automatic prompt and background file selection', async () => {
    const getWorkstationContext = vi.fn();
    const setComposerPrompt = vi.fn();
    const send = vi.fn();
    const layout = { state: { tabs: {} }, pendingPrompt: 'held', pendingAutoSend: true,
      setComposerPrompt, getWorkstationContext, clearSelection: vi.fn() };
    render(<LayoutContext.Provider value={layout as never}>
      <ComposerArea isTerminal={false} agentId="fresh" messageCount={0} workspacePath="/workspace"
        modelConfig={{ provider: 'local', modelId: 'exact', profileId: 'onboarding:native-local:exact',
          codexProfileId: 'local', wireApi: 'chat', useResponsesApi: false }}
        initialDraft="synthetic" onAgentSend={send} showSuggestionChips={false} showQueuedMessages={false} />
    </LayoutContext.Provider>);
    const submit = await screen.findByTestId(MAIN_COMPOSER_SEND_BUTTON_ID);
    await waitFor(() => expect(submit).toBeEnabled());
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(submit);
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send.mock.calls[0][0] === 'synthetic').toBe(true);
    expect(getWorkstationContext).not.toHaveBeenCalled();
    expect(setComposerPrompt).not.toHaveBeenCalled();
  });

  test('keeps a draft when retired history blocks submission', async () => {
    const { container, send } = renderComposer(false, false, 'keep this draft');
    const editor = container.querySelector('.ProseMirror');
    await waitFor(() => expect(editor).toHaveTextContent('keep this draft'));
    const state = vi.fn((e: Event) => (e as CustomEvent).detail.callback({ blockedReason: 'Model retired' }));
    window.addEventListener('agent-runtime:get-state', state);
    try {
      const submit = screen.getByTestId(MAIN_COMPOSER_SEND_BUTTON_ID);
      await waitFor(() => expect(submit).toBeEnabled());
      fireEvent.click(submit);
      await waitFor(() => expect(state).toHaveBeenCalled());
      expect(send).not.toHaveBeenCalled();
      expect(editor).toHaveTextContent('keep this draft');
    } finally {
      window.removeEventListener('agent-runtime:get-state', state);
    }
  });

  test('merges cumulative and incremental Moonshine updates', () => {
    expect(combineMoonshineDraftText('hello', 'hello world')).toBe('hello world');
    expect(combineMoonshineDraftText('hello world', 'hello')).toBe('hello world');
    expect(combineMoonshineDraftText('hello', 'world')).toBe('hello world');
  });
  test('does not offer native voice to embedders', () => {
    renderComposer(false, false);
    expect(screen.queryByTestId(MAIN_COMPOSER_VOICE_BUTTON_ID)).toBeNull();
    expect(screen.getByTestId(MAIN_COMPOSER_SEND_BUTTON_ID)).toBeDisabled();
  });
  test('keeps both controls beside Stop while working', async () => {
    renderComposer(true);
    expect(await screen.findByRole('button', { name: 'Dictate' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Voice' })).toBeEnabled();
    expect(screen.getByTestId(MAIN_COMPOSER_SEND_BUTTON_ID)).toBeEnabled();
  });
  test('replaces interim words in place without interpreting commands or sending', async () => {
    const { send, speak, stop, container } = renderComposer(false, true, 'before after');
    const editor = container.querySelector('.ProseMirror')!;
    await waitFor(() => expect(editor).toHaveTextContent('before after'));
    const tiptap = (editor as HTMLElement & { editor: import('@tiptap/core').Editor }).editor;
    act(() => { tiptap.commands.setTextSelection(8); });
    fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    const finish = await screen.findByRole('button', { name: 'Stop dictation' });
    speak('draft');
    expect(editor.textContent).toContain('draft');
    speak('make it so');
    expect(editor.textContent).toBe('before make it so after');
    fireEvent.click(finish);
    await waitFor(() => expect(editor.textContent).toBe('before final words after'));
    expect(stop).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  test.each(['blur', 'switch'])('cancels push to talk without sending on %s', async reason => {
    mode = 'push-to-talk';
    const { stop, speak, send, container } = renderComposer();
    container.dataset.persistentTab = 'agent';
    container.dataset.persistentVisible = 'true';
    fireEvent.click(await screen.findByRole('button', { name: 'Voice' }));
    await screen.findByRole('button', { name: 'Exit voice mode' });
    fireEvent.keyDown(document.body, { code: 'Space' });
    speak('unfinished thought');
    if (reason === 'blur') fireEvent(window, new Event('blur'));
    else delete container.dataset.persistentVisible;
    await waitFor(() => expect(stop).toHaveBeenCalled());
    fireEvent.keyUp(document.body, { code: 'Space' });
    expect(send).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Exit voice mode' })).toBeNull();
  });
  test.each([false, true])('barge-in only cancels a running turn (streaming=%s)', async streaming => {
    const { speak } = renderComposer(streaming);
    const cancel = vi.fn();
    const silence = vi.fn();
    window.addEventListener('agent-runtime:cancel', cancel);
    window.addEventListener('assistant-tts:stop', silence);
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'Voice' }));
      const exit = await screen.findByRole('button', { name: 'Exit voice mode' });
      silence.mockClear();
      window.dispatchEvent(new CustomEvent('assistant-tts:playback-state', { detail: { isSpeaking: true } }));
      speak('hello');
      expect(silence).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledTimes(streaming ? 1 : 0);
      fireEvent.click(exit);
    } finally {
      window.removeEventListener('agent-runtime:cancel', cancel);
      window.removeEventListener('assistant-tts:stop', silence);
    }
  });
  test.each(['conversational', 'push-to-talk', 'ambient'])('Voice starts and stops %s directly', async selected => {
    mode = selected;
    const { stop, speak, send, container } = renderComposer(false, true, 'keep this draft');
    const editor = container.querySelector('.ProseMirror')!;
    await waitFor(() => expect(editor).toHaveTextContent('keep this draft'));
    fireEvent.click(await screen.findByRole('button', { name: 'Voice' }));
    const exit = await screen.findByRole('button', { name: 'Exit voice mode' });
    speak('no trigger');
    expect(send).not.toHaveBeenCalled();
    if (selected === 'push-to-talk') {
      fireEvent.keyDown(document.body, { code: 'Space' });
      speak('do this make it so');
      expect(send).not.toHaveBeenCalled();
      fireEvent.keyUp(document.body, { code: 'Space' });
    } else if (selected === 'ambient') {
      speak('Interpreter do this make it so');
    } else {
      speak('no trigger', false);
    }
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0][0]).toContain(selected === 'ambient' ? 'do this' : 'final words');
    fireEvent.click(exit);
    expect(stop).toHaveBeenCalled();
    expect(editor).toHaveTextContent('keep this draft');
    expect(send.mock.calls[0][0]).not.toContain('keep this draft');
  });
});
