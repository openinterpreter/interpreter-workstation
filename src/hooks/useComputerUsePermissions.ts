import { useCallback, useEffect, useState } from 'react';
import {
  getRuntimeSystemInfo,
  overlaySettings,
  type OverlayPermissionStatusPayload,
} from '../ipc';
import { isMacPlatform } from '../utils/platformShortcuts';

export type ComputerUsePermissionAction =
  | 'accessibility'
  | 'screen-recording'
  | 'refresh'
  | 'reset-accessibility';

export type ComputerUsePermissionRequest = 'accessibility' | 'screen-recording';

export interface UseComputerUsePermissionsOptions {
  pollWhileIncomplete?: boolean;
}

export interface UseComputerUsePermissionsResult {
  isMac: boolean;
  platform: string;
  status: OverlayPermissionStatusPayload | null;
  accessibilityGranted: boolean;
  screenRecordingGranted: boolean;
  allGranted: boolean;
  activeAction: ComputerUsePermissionAction | null;
  accessibilityAttempted: boolean;
  screenRecordingAttempted: boolean;
  error: string | null;
  refreshStatus: () => Promise<void>;
  fetchStatusSilently: () => Promise<OverlayPermissionStatusPayload | null>;
  requestPermission: (permission: ComputerUsePermissionRequest) => Promise<void>;
  resetAccessibility: () => Promise<void>;
  setError: (error: string | null) => void;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Tracks macOS Accessibility and Screen Recording permissions for Computer Use
 * and Overlay surfaces, polling on focus/interval while setup is incomplete.
 */
export function useComputerUsePermissions(
  options: UseComputerUsePermissionsOptions = {},
): UseComputerUsePermissionsResult {
  const { pollWhileIncomplete = false } = options;

  const platform =
    typeof getRuntimeSystemInfo === 'function' ? getRuntimeSystemInfo().platform : 'darwin';
  const isMac = isMacPlatform(platform);

  const [status, setStatus] = useState<OverlayPermissionStatusPayload | null>(null);
  const [activeAction, setActiveAction] = useState<ComputerUsePermissionAction | null>(null);
  const [accessibilityAttempted, setAccessibilityAttempted] = useState(false);
  const [screenRecordingAttempted, setScreenRecordingAttempted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchStatusSilently = useCallback(async (): Promise<OverlayPermissionStatusPayload | null> => {
    if (typeof overlaySettings?.getPermissionStatus !== 'function') {
      return null;
    }
    try {
      const response = await overlaySettings.getPermissionStatus();
      if (response?.status) {
        setStatus(response.status);
        return response.status;
      }
      return null;
    } catch {
      return null;
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    if (typeof overlaySettings?.getPermissionStatus !== 'function') {
      return;
    }
    setActiveAction('refresh');
    setError(null);
    try {
      const response = await overlaySettings.getPermissionStatus();
      if (response?.status) {
        setStatus(response.status);
      }
    } catch (err) {
      setError(formatError(err));
    } finally {
      setActiveAction(null);
    }
  }, []);

  const accessibilityGranted = isMac
    ? Boolean(status?.accessibilityGranted)
    : Boolean(status?.accessibilityGranted ?? true);
  const screenRecordingGranted = isMac
    ? Boolean(status?.screenRecordingGranted)
    : Boolean(status?.screenRecordingGranted ?? true);
  const allGranted = accessibilityGranted && screenRecordingGranted;

  useEffect(() => {
    void fetchStatusSilently();
  }, [fetchStatusSilently]);

  useEffect(() => {
    if (!isMac || !pollWhileIncomplete || allGranted) {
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
  }, [allGranted, fetchStatusSilently, isMac, pollWhileIncomplete]);

  const requestPermission = useCallback(async (permission: ComputerUsePermissionRequest) => {
    setActiveAction(permission);
    setError(null);
    if (permission === 'accessibility') {
      setAccessibilityAttempted(true);
    } else {
      setScreenRecordingAttempted(true);
    }
    try {
      const response = permission === 'accessibility'
        ? await overlaySettings.requestAccessibilityPermission()
        : await overlaySettings.requestScreenRecordingPermission();
      if (response?.status) {
        setStatus(response.status);
      }
      if (permission === 'accessibility' && !response?.status?.accessibilityGranted) {
        await overlaySettings.openAccessibilitySettings?.();
      }
      if (
        permission === 'screen-recording'
        && response?.status?.screenRecordingStatus === 'restricted'
        && response.error
      ) {
        setError(response.error);
      }
    } catch (err) {
      setError(formatError(err));
    } finally {
      setActiveAction(null);
    }
  }, []);

  const resetAccessibility = useCallback(async () => {
    if (typeof overlaySettings?.resetAccessibilityPermission !== 'function') {
      await overlaySettings?.openAccessibilitySettings?.();
      return;
    }
    setActiveAction('reset-accessibility');
    setError(null);
    try {
      const response = await overlaySettings.resetAccessibilityPermission();
      if (response?.status) {
        setStatus(response.status);
      }
      if (response?.error) {
        setError(response.error);
      }
    } catch (err) {
      setError(formatError(err));
    } finally {
      setActiveAction(null);
    }
  }, []);

  return {
    isMac,
    platform,
    status,
    accessibilityGranted,
    screenRecordingGranted,
    allGranted,
    activeAction,
    accessibilityAttempted,
    screenRecordingAttempted,
    error,
    refreshStatus,
    fetchStatusSilently,
    requestPermission,
    resetAccessibility,
    setError,
  };
}
