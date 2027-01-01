// @vitest-environment node
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { startCapture } from '../../apps/interpreter-overlay/runtime/stt/audio-capture';
import { transcribeAudioTool } from '../tools/builtin-tools/transcribe/transcribeTools';
import { transcribeWavWithQwenAsr } from './qwenAsr';
import { abortQwenAsrStreamSession, startQwenAsrStreamSession } from './qwenAsrStream';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('child_process', () => ({ spawn }));
vi.mock('node:child_process', () => ({ spawn }));
vi.mock('../configStore', () => ({ getLanguage: async () => 'en', getSttSettings: async () => ({ stripChineseCharacters: false }) }));
vi.mock('./sileroVadService', () => ({ createSileroVadInstance: () => null }));
vi.mock('./workspace', () => ({ getCurrentWorkspace: () => null }));
vi.mock('./permissions', () => ({ resolvePathWithWorkspace: (file: string) => file }));
vi.mock('./ipcBridge', () => ({ emitAppToast: vi.fn() }));

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'voice-launch-'));
  vi.stubGlobal('process', Object.create(process, {
    platform: { value: 'win32' },
    env: { value: { QWEN_ASR_ASSET_DIR: root, TEST_TRANSCRIBE_INSTALL_ROOT: root } },
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  });
  child.kill.mockImplementation(() => child.emit('close', null));
  spawn.mockReturnValue(child);
  return child;
}

function createQwenFixture() {
  const dir = path.join(root, 'win32-' + process.arch);
  mkdirSync(path.join(dir, 'model'), { recursive: true });
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ model: { dirName: 'model', files: ['fixture'] } }));
  writeFileSync(path.join(dir, 'model', 'fixture'), '');
  writeFileSync(path.join(dir, 'qwen_asr.exe'), '');
  return path.join(dir, 'qwen_asr.exe');
}

test('overlay SoX capture stops the hidden process', () => {
  const child = fakeChild();
  const capture = startCapture();
  capture.stop();
  expect(spawn).toHaveBeenCalledWith('sox', expect.arrayContaining(['-d', '-']), { windowsHide: true });
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});

test.each([false, true])('streaming dictation keeps stdin and supports abort (custom args %s)', async custom => {
  if (custom) process.env.QWEN_ASR_STREAM_EXTRA_ARGS = '--fixture';
  const binary = createQwenFixture();
  const child = fakeChild();
  await abortQwenAsrStreamSession(await startQwenAsrStreamSession());
  expect(spawn).toHaveBeenCalledWith(binary, expect.arrayContaining(['--stdin', '--stream']),
    expect.objectContaining({ windowsHide: !custom, stdio: ['pipe', 'pipe', 'pipe'] }));
  expect(child.kill).toHaveBeenCalledWith('SIGKILL');
});

test.each(['qwen', 'qwen-custom', 'whisper'])('%s file transcription retains failure diagnostics', async engine => {
  if (engine === 'qwen-custom') process.env.QWEN_ASR_EXTRA_ARGS = '--fixture';
  let binary: string;
  if (engine !== 'whisper') {
    binary = createQwenFixture();
  } else {
    const dir = path.join(root, 'models', 'tiny.en');
    mkdirSync(dir, { recursive: true });
    binary = path.join(dir, 'whisper-tiny.en.exe');
    writeFileSync(binary, '');
    writeFileSync(path.join(dir, 'manifest.json'), '{}');
  }
  const child = fakeChild();
  spawn.mockImplementation(() => {
    queueMicrotask(() => {
      child.stderr.write('bad audio');
      child.emit('close', 1);
    });
    return child;
  });
  const result = engine !== 'whisper'
    ? transcribeWavWithQwenAsr(Buffer.from('fixture'))
    : transcribeAudioTool.handler({ audioPath: 'fixture.wav' });
  await expect(result).rejects.toThrow('bad audio');
  expect(spawn).toHaveBeenCalledWith(binary, expect.any(Array),
    expect.objectContaining({ windowsHide: engine !== 'qwen-custom', stdio: ['ignore', 'pipe', 'pipe'] }));
});
