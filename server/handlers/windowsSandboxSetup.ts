import { randomUUID } from 'node:crypto';
import { SETUP_LATE_WAIT_MS, SETUP_REQUEST_MS, type WindowsSetupResult, type WindowsSetupStatus } from '../../shared/windowsSandboxSetup';
import { SERVER_METHOD } from '../../src/lib/codex/protocol';
import type { CodexClient } from '../../src/lib/codex/service';
import { isWindowsSandboxFirewallSetupError } from '../../src/lib/codex/windows-sandbox-setup-error';
import { getCurrentWindowSessionKey } from '../utils/windowSessions';

type Outcome = WindowsSetupResult | null;
type Attempt = {
  id: string;
  owner: string | null;
  outcome?: Outcome;
  completion: Promise<Outcome>;
};

// setupCompleted identifies only the mode. Never overlap starts or reuse an
// unresolved slot, even if the original HTTP request has already returned.
let current: Attempt | undefined;

export async function setupWindowsSandbox(client: CodexClient, mode: WindowsSetupResult['mode']): Promise<WindowsSetupStatus> {
  if (current && !current.outcome) return null;
  if (mode !== 'elevated' && mode !== 'unelevated') return null;
  let finish!: (result: Outcome) => void;
  const completion = new Promise<Outcome>(resolve => { finish = resolve; });
  const attempt: Attempt = { id: randomUUID(), owner: getCurrentWindowSessionKey(), completion };
  current = attempt;

  let unsubscribe: (() => void) | undefined;
  let disconnect: (() => void) | undefined;
  const settle = (result: Outcome) => {
    if (current !== attempt || attempt.outcome !== undefined) return;
    attempt.outcome = result;
    clearTimeout(deadline);
    unsubscribe?.();
    disconnect?.();
    finish(result);
  };
  const deadline = setTimeout(() => settle(null), SETUP_REQUEST_MS + SETUP_LATE_WAIT_MS);
  const start = async () => {
    await client.ensureConnected();
    if (attempt.outcome !== undefined) return;
    const generation = client.connectedRuntimeGeneration?.();
    if (generation === undefined) return settle(null);
    let started = false;
    disconnect = client.onDisconnect(() => settle(null));
    unsubscribe = client.subscribe(message => {
      if (message.method !== SERVER_METHOD.windowsSandboxSetupCompleted || message.params?.mode !== mode) return;
      if (client.connectedRuntimeGeneration?.() !== generation) return settle(null);
      if (!started) return;
      const { success, error } = message.params;
      if (typeof success !== 'boolean' || (error !== null && typeof error !== 'string') || (success && error)) {
        return settle(null);
      }
      // Retain only the category used by the notice, never native error text.
      settle({ mode, success, error: null, firewall: !!error && isWindowsSandboxFirewallSetupError(error) });
    });
    const response = await client.windowsSandboxSetupStart({ mode });
    if (client.connectedRuntimeGeneration?.() !== generation) return settle(null);
    if (response.started === false) return settle({ mode, success: false, error: null });
    if (response.started !== true) return settle(null);
    started = true;
  };
  void start().catch(() => settle(null));

  let release!: ReturnType<typeof setTimeout>;
  const pending = new Promise<WindowsSetupStatus>(resolve => {
    release = setTimeout(() => resolve({ pending: true, attempt: attempt.id }), SETUP_REQUEST_MS);
  });
  return Promise.race([completion, pending]).finally(() => clearTimeout(release));
}

// Read only the observed result. Backend readiness and local artifacts cannot
// confirm this attempt, and a status read must never start or refresh setup.
export function getWindowsSandboxSetupStatus(id: string, wait: boolean): WindowsSetupStatus | Promise<Outcome> {
  if (!current || current.id !== id || current.owner !== getCurrentWindowSessionKey()) return null;
  if (wait === true) return current.completion;
  return current.outcome === undefined ? { pending: true, attempt: id } : current.outcome;
}
