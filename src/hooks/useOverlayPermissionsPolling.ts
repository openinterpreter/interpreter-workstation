import { useEffect } from 'react';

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
