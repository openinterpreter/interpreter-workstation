import { useEffect } from 'react';
import type { InterpreterOverlaySettings } from '../../apps/interpreter-overlay/shared/settings';
import { overlaySettings } from '../ipc';

/**
 * Fetches initial overlay permission status silently and polls / refreshes
 * on focus while the macOS permission checklist is open.
 */
export function useOverlayPermissionsPolling(
  fetchStatusSilently: () => Promise<void>,
  shouldPollMacPermissions: boolean,
): void {
  useEffect(() => {
    void fetchStatusSilently();
  }, [fetchStatusSilently]);

  useEffect(() => {
    if (!shouldPollMacPermissions) {
      return;
    }
    const intervalId = window.setInterval(() => {
      void fetchStatusSilently();
    }, 1500);
    const handleFocus = () => {
      void fetchStatusSilently();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void fetchStatusSilently();
      }
    };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [fetchStatusSilently, shouldPollMacPermissions]);
}

/**
 * Loads current overlay settings once for the onboarding screen without
 * placing a raw useEffect inside the UI component.
 */
export function useOverlayOnboardingSettings(
  onLoaded: (settings: InterpreterOverlaySettings) => void,
): void {
  useEffect(() => {
    let cancelled = false;
    if (typeof overlaySettings?.get !== 'function') {
      return;
    }
    void overlaySettings
      .get()
      .then((result) => {
        if (!cancelled && result?.settings) {
          onLoaded(result.settings);
        }
      })
      .catch(() => {
        // Ignore transient read errors during onboarding.
      });
    return () => {
      cancelled = true;
    };
  }, [onLoaded]);
}
