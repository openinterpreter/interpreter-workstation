import { useEffect, useState } from 'react';
import { nativeTools } from '@/ipc';
import { DEFAULT_CODEX_SANDBOX_MODE, type CodexSandboxMode } from '@/lib/codex/sandbox-ui';

export const WINDOWS_SANDBOX_STORAGE_KEY = 'codex-windows-sandbox-setup-notice-v1';

/**
 * Checks whether Windows Sandbox setup is still required for filesystem workspaces.
 */
export function useWindowsSandboxNeeded(enabled: boolean): boolean {
  const [needed, setNeeded] = useState(enabled);

  useEffect(() => {
    if (!enabled) {
      setNeeded(false);
      return;
    }
    if (
      typeof window !== 'undefined' &&
      window.localStorage.getItem(WINDOWS_SANDBOX_STORAGE_KEY) === 'completed'
    ) {
      setNeeded(false);
      return;
    }
    let active = true;
    void nativeTools
      .getSandboxMode()
      .then((res) => {
        if (!active) return;
        const mode = res?.mode ?? DEFAULT_CODEX_SANDBOX_MODE;
        setNeeded(mode !== 'danger-full-access');
      })
      .catch(() => {
        if (active) setNeeded(true);
      });
    return () => {
      active = false;
    };
  }, [enabled]);

  return needed;
}

/**
 * Loads initial Windows Sandbox setup state inside the onboarding setup card.
 */
export function useWindowsSandboxSetupState() {
  const [ready, setReady] = useState(false);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    let active = true;
    async function checkState() {
      try {
        const storedReady =
          typeof window !== 'undefined' &&
          window.localStorage.getItem(WINDOWS_SANDBOX_STORAGE_KEY) === 'completed';
        if (storedReady) {
          if (active) {
            setReady(true);
            setChecking(false);
          }
          return;
        }
        const result = await nativeTools.getSandboxMode();
        const mode = (result.mode ?? DEFAULT_CODEX_SANDBOX_MODE) as CodexSandboxMode;
        if (active) {
          setReady(mode === 'danger-full-access');
        }
      } catch {
        // Leave not ready so user can run setup or skip.
      } finally {
        if (active) setChecking(false);
      }
    }
    void checkState();
    return () => {
      active = false;
    };
  }, []);

  return { ready, setReady, checking };
}
