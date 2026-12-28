export type WindowsSetupResult = {
  mode: 'elevated' | 'unelevated';
  success: boolean;
  error: string | null;
  firewall?: boolean;
};

export type WindowsSetupStatus = WindowsSetupResult | { pending: true; attempt: string } | null;

// Keep the original request bounded. A late result can still reach the initiating window.
export const SETUP_REQUEST_MS = 5 * 60_000;
export const SETUP_LATE_WAIT_MS = 25 * 60_000;
