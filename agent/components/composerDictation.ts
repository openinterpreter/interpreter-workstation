import { normalizeVoiceText } from '../utils/voiceTranscript';
import type { ComposerVoiceAdapter } from './composerVoiceAdapter';
import type { BaseTiptapComposerRef } from './composer/BaseTiptapComposer';

export function combineMoonshineDraftText(committedText: string, partialText: string) {
  const committed = normalizeVoiceText(committedText);
  const partial = normalizeVoiceText(partialText);
  if (!committed || partial.includes(committed)) return partial;
  if (!partial || committed.includes(partial)) return committed;
  return `${committed} ${partial}`;
}

// Dictation has no agent, command parser, silence timer or send callback.
export function createDictation(
  adapter: ComposerVoiceAdapter,
  range: NonNullable<ReturnType<BaseTiptapComposerRef['beginDictation']>>,
  sanitize: (text: string) => string,
  fail: (error: unknown) => void,
) {
  let disposed = false;
  let stopAudio = () => {};
  let bridge: InstanceType<ComposerVoiceAdapter['QwenVoiceStreamBridge']> | undefined;
  const report = (error: unknown) => { if (!disposed) fail(error); };
  const update = (text: string) => { if (!disposed) range.update(sanitize(text)); };
  return {
    async start(moonshine: boolean) {
      if (moonshine) {
        const { MicrophoneTranscriber } = await adapter.loadMoonshineModule();
        if (disposed) return;
        let committed = '';
        const microphone = new MicrophoneTranscriber('model/base', {
          onTranscriptionUpdated: text => update(combineMoonshineDraftText(committed, text)),
          onTranscriptionCommitted: text => {
            committed = combineMoonshineDraftText(committed, text);
            update(committed);
          },
          onError: report,
        }, true);
        stopAudio = () => microphone.stop();
        await microphone.load();
        if (disposed) return;
        await microphone.start();
        if (disposed) microphone.stop();
      } else {
        const stream = new adapter.QwenVoiceStreamBridge(report);
        bridge = stream;
        await stream.ensureSession();
        if (disposed) { stream.abort(); return; }
        const capture = new adapter.QwenStreamingCaptureSession({
          onPcmChunk: chunk => {
            if (!disposed) void stream.enqueueChunk(chunk, result => update(result.transcript));
          },
          onError: report,
        });
        stopAudio = () => capture.stop();
        await capture.start();
        if (disposed) capture.stop();
      }
    },
    async finish() {
      stopAudio();
      stopAudio = () => {};
      if (bridge) {
        await bridge.waitForQueuedChunks();
        if (disposed) return;
        const id = await bridge.ensureSession();
        update(await adapter.finishVoiceStreamSession(id));
        bridge = undefined;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      range.dispose();
      bridge?.abort();
      stopAudio();
    },
  };
}
