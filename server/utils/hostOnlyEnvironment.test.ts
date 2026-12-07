import { describe, expect, test } from 'bun:test';
import {
  HOST_ONLY_SHELL_EXCLUDES,
  isHostOnlyEnvironmentName,
  withoutHostOnlyEnvironment,
} from './hostOnlyEnvironment';

describe('host-only environment filter', () => {
  test('matches every listed name and pattern, case-insensitively', () => {
    for (const name of [
      'WORKSTATION_WAKE_TOKEN',
      'INTERPRETER_LIVE_OPENAI_API_KEY',
      'INTERPRETER_SUPERVISOR_SIGNER_COMMAND',
      'INTERPRETER_SUPERVISOR_PROOF_HEADER',
      'INTERPRETER_WORKSTATION_PASSWORD',
      'INTERPRETER_WORKSTATION_SESSION_SECRET',
      'INTERPRETER_PUBLIC_THREAD_TOKEN',
      'INTERPRETER_OVERLAY_DEBUG_TOKEN',
      'CLOUDSDK_AUTH_ACCESS_TOKEN',
      'BLUE_TICKET_KEY',
      'WINDOWS_GUEST_PASSWORD',
      'workstation_wake_token',
      'Interpreter_Live_X',
    ]) expect(isHostOnlyEnvironmentName(name)).toBe(true);
    expect(HOST_ONLY_SHELL_EXCLUDES.length).toBe(10);
  });

  test('keeps ordinary and provider variables', () => {
    for (const name of [
      'PATH', 'HOME', 'FAL_KEY', 'OPENAI_API_KEY', 'CODEX_HOME', 'INTERPRETER_HOME',
      'INTERPRETER_CLI_PATH', 'INTERPRETER_MACHINE_RUN_ID', 'WORKSTATION_WAKE_TOKEN_FILE',
      'INTERPRETER_LIVE', 'TICKET_KEY', 'GUEST_PASSWORD_HINT', 'XINTERPRETER_LIVE_A',
    ]) expect(isHostOnlyEnvironmentName(name)).toBe(false);
  });

  test('returns a copy without host-only names and leaves the input alone', () => {
    const base = { PATH: '/bin', WORKSTATION_WAKE_TOKEN: 'fake', BLUE_TICKET_KEY: 'fake', FAL_KEY: 'fal' };
    const result = withoutHostOnlyEnvironment(base);
    expect(result).toEqual({ PATH: '/bin', FAL_KEY: 'fal' });
    expect(Object.keys(base).length).toBe(4);
  });
});
