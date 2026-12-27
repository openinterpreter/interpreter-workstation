import { providers } from '../ipc';

// Only recognize the server's fixed busy response. Never render IPC error text.
export function isOAuthBusy(error: unknown) {
  return error instanceof Error && error.message === 'Sign-in already in progress';
}

// A start reply can arrive after the view timed out or was dismissed. Bind
// only its own immutable ID, and disarm cancellation once sign-in succeeds.
export function bindOAuthCancellation(signal: AbortSignal, flowId: string) {
  const cancel = async () => {
    try {
      await providers.cancelOAuth(flowId);
    } catch {
      // Best effort. Never fall back to disconnecting the shared account.
    }
  };
  if (signal.aborted) void cancel();
  else signal.addEventListener('abort', cancel, { once: true });
  return () => signal.removeEventListener('abort', cancel);
}
