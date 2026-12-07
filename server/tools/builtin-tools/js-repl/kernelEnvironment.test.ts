import { describe, expect, test } from 'bun:test';
import { jsReplKernelEnvironment } from './kernelManager';

describe('js_repl kernel environment', () => {
  test('omits the host-only service credentials and keeps the rest', () => {
    const env = jsReplKernelEnvironment({
      PATH: '/usr/bin',
      HOME: '/home/agent',
      FAL_KEY: 'fake-fal',
      WORKSTATION_WAKE_TOKEN: 'fake',
      INTERPRETER_LIVE_OPENAI_API_KEY: 'fake',
      INTERPRETER_SUPERVISOR_SIGNER_COMMAND: 'fake',
      BLUE_TICKET_KEY: 'fake',
    }, { tmpDir: '/tmp/k', runtimeDir: '/opt/js', threadKey: 'thread-1', electronRunAsNode: true });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/agent',
      FAL_KEY: 'fake-fal',
      INTERPRETER_JS_TMP_DIR: '/tmp/k',
      INTERPRETER_JS_REPL_NODE_MODULE_DIRS: '/opt/js',
      INTERPRETER_THREAD_ID: 'thread-1',
      ELECTRON_RUN_AS_NODE: '1',
    });
  });
});
