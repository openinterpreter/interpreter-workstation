import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { tr } from '@/i18n';
import { Shield, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { nativeTools, getRuntimeSystemInfo, windowIpc } from '@/ipc';
import { SETUP_LATE_WAIT_MS, type WindowsSetupResult } from '../../shared/windowsSandboxSetup';
import { useLowerLeftNotice } from '@/contexts/LowerLeftNoticesContext';
import { useToast } from '@/contexts/ToastContext';
import { useLayoutActions } from '@/hooks/useLayout';
import { CODEX_SANDBOX_MODE_CHANGED_EVENT } from '@/lib/codex/sandbox-ui';
import { isWindowsSandboxFirewallSetupError } from '@/lib/codex/windows-sandbox-setup-error';
import { WindowsSetupContext } from '@/contexts/WindowsSetupContext';
import { isRemoteWorkstationHost, isWorkstationReadOnly } from '@/remote/workstationConnection';

const NOTICE_ID = 'windows-native-tools-setup';
const STORAGE_KEY = 'codex-windows-sandbox-setup-notice-v1';
const RUNTIME_PERMISSIONS_SECTION = 'runtimePermissions';

// A single bounded wait covers approval while already focused. Returning to
// the window can also recover the result if delivery of that wait was lost.
function waitForLateSetup(attempt: string, signal: AbortSignal): Promise<WindowsSetupResult | null> {
  return new Promise(resolve => {
    let done = false;
    let checking = false;
    let unsubscribe: (() => void) | undefined;
    const stop = () => finish(null);
    const deadline = window.setTimeout(stop, SETUP_LATE_WAIT_MS);
    function finish(result: WindowsSetupResult | null) {
      if (done) return;
      done = true;
      window.clearTimeout(deadline);
      signal.removeEventListener('abort', stop);
      unsubscribe?.();
      resolve(result);
    }
    async function check(wait: boolean) {
      if (done || (!wait && checking)) return;
      if (!wait) checking = true;
      try {
        const result = await nativeTools.getWindowsSandboxSetupStatus(attempt, wait);
        if (!result || !('pending' in result)) finish(result);
      } catch {
        // A failed read isn't a setup failure. A later focus can still confirm it.
      } finally {
        if (!wait) checking = false;
      }
    }
    signal.addEventListener('abort', stop, { once: true });
    unsubscribe = windowIpc.onFocusChanged?.(({ focused }: { focused: boolean }) => {
      if (focused) void check(false);
    });
    void check(true);
  });
}

export function WindowsNativeToolsSetupNotice({ children, disabled }: { children: ReactNode; disabled?: boolean }) {
  "use no memo";

  const { showToast, dismissToast } = useToast();
  const { openSettings } = useLayoutActions();
  const [offered, setOffered] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [status, setStatus] = useState<'idle' | 'pending' | 'unconfirmed'>('idle');
  const isSettingUp = status === 'pending';
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const localWindows = !disabled && !!window.electron && !isRemoteWorkstationHost() &&
    !isWorkstationReadOnly() && getRuntimeSystemInfo().platform === 'win32';

  useEffect(() => {
    if (!localWindows || completed || status !== 'idle') return;
    let revision = 0;
    const refresh = async () => {
      const request = ++revision;
      try {
        // The preference records a previous success. Neither dismissal nor
        // sandbox mode establishes the effective backend of a particular turn.
        if (window.localStorage.getItem(STORAGE_KEY) === 'completed') {
          setCompleted(true);
          return;
        }
        const { mode } = await nativeTools.getSandboxMode();
        if (request === revision) setOffered(mode === 'read-only' || mode === 'workspace-write');
      } catch {
        if (request === revision) setOffered(false);
      }
    };
    void refresh();
    window.addEventListener(CODEX_SANDBOX_MODE_CHANGED_EVENT, refresh);
    return () => {
      revision++;
      window.removeEventListener(CODEX_SANDBOX_MODE_CHANGED_EVENT, refresh);
    };
  }, [localWindows, completed, status]);

  const handleDismiss = useCallback(() => setDismissed(true), []);
  const reopen = useCallback(() => setDismissed(false), []);
  const available = localWindows && !completed && (offered || status !== 'idle');
  const isVisible = available && !dismissed;

  const handleSetup = useCallback(async () => {
    if (!isVisible || status !== 'idle' || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setStatus('pending');
    const toastId = showToast('Windows setup requires administrator approval.', 'info');
    try {
      const initial = await nativeTools.setupWindowsSandbox('elevated');
      if (controller.signal.aborted) return;
      const result = initial && 'pending' in initial
        ? await waitForLateSetup(initial.attempt, controller.signal)
        : initial;
      if (controller.signal.aborted) return;
      if (!result || result.mode !== 'elevated' || typeof result.success !== 'boolean' || (result.success && result.error)) {
        setStatus('unconfirmed');
        return;
      }
      if (result.success) {
        setCompleted(true);
        try { window.localStorage.setItem(STORAGE_KEY, 'completed'); } catch { /* Session only. */ }
        showToast('Windows setup finished. Return to your chat to continue your task.', 'success', 4000);
        return;
      }
      pending.current = null;
      const firewall = result.firewall || (result.error && isWindowsSandboxFirewallSetupError(result.error));
      showToast(firewall
        ? 'Windows setup could not configure the firewall. Check firewall policy before trying again.'
        : 'Windows setup did not finish. Choose Set up now to try again.',
        'error', 8000, [{ label: 'Runtime Permissions', onClick: () => openSettings(undefined, RUNTIME_PERMISSIONS_SECTION) }]);
    } catch {
      // A timeout or lost IPC response does not mean the setup process stopped.
      if (!controller.signal.aborted) setStatus('unconfirmed');
    } finally {
      dismissToast(toastId);
      if (!controller.signal.aborted) setStatus(current => current === 'pending' ? 'idle' : current);
    }
  }, [dismissToast, isVisible, openSettings, showToast, status]);

  const content = useMemo(() => {
    if (!isVisible) {
      return null;
    }

    return (
      <div className="w-full max-w-[20rem] transition-all duration-300 ease-out animate-in fade-in slide-in-from-bottom-2">
        <div
          className="w-full overflow-hidden rounded-[16px] backdrop-blur-[10px]"
          style={{
            border:
              'var(--border-width) solid color-mix(in srgb, var(--oa-border, var(--border)) 82%, transparent)',
            background:
              'color-mix(in srgb, var(--oa-bg-app, var(--popover)) 96%, var(--oa-bg-subtle, var(--muted)) 4%)',
            boxShadow:
              '0 24px 56px -30px rgba(0, 0, 0, 0.24), 0 12px 24px -18px rgba(0, 0, 0, 0.16)',
          }}
        >
          <div className="flex items-start gap-3 px-3.5 py-3.5">
            <div
              className="flex size-8 shrink-0 items-center justify-center rounded-[12px]"
              style={{
                background:
                  'color-mix(in srgb, var(--oa-bg-subtle, var(--muted)) 84%, transparent)',
              }}
            >
              <Shield className="size-4 text-[var(--oa-text-strong, var(--foreground))]" />
            </div>

            <div className="min-w-0 flex-1">
              <span className="block text-ui-sm font-medium text-[var(--oa-text-strong, var(--foreground))]">
                Windows sandbox setup
              </span>
              <span className="mt-0.5 block text-ui-xs leading-4 text-muted-foreground">
                Creates local sandbox accounts and configures folder permissions for Interpreter execution on this machine.
              </span>
              <span role="status" className="mt-1 block text-ui-xs leading-4 text-muted-foreground">
                {isSettingUp
                  ? 'Waiting for Windows to report the setup result. Check for an administrator approval prompt.'
                  : status === 'unconfirmed'
                    ? 'Workstation could not confirm setup. Check for a pending approval prompt. Your task has not been resent.'
                    : 'Administrator approval is required. If you skip setup, you can reopen it in Settings.'}
              </span>
              <div className="mt-3 flex items-center gap-2">
                <Button
                  onClick={handleDismiss}
                  disabled={isSettingUp}
                  variant="ghost"
                  size="sm"
                  className="h-8 px-2.5 text-ui-sm text-muted-foreground"
                >
                  {status === 'unconfirmed' ? 'Close' : 'Not now'}
                </Button>
                {status !== 'unconfirmed' && <Button
                  onClick={handleSetup}
                  disabled={isSettingUp}
                  variant="default"
                  size="sm"
                  className="h-8 px-3"
                >
                  {isSettingUp ? 'Setting up...' : 'Set up now'}
                </Button>}
              </div>
            </div>

            <Button
              onClick={handleDismiss}
              disabled={isSettingUp}
              variant="ghost"
              size="icon-xs"
              className="mt-0.5 shrink-0 text-muted-foreground/60 hover:text-foreground"
            >
              <X className="size-3.5" />
            </Button>
          </div>
        </div>
      </div>
    );
  }, [handleDismiss, handleSetup, isSettingUp, isVisible, status]);

  useLowerLeftNotice(NOTICE_ID, content);

  const review = useMemo(() => localWindows ? {
    noticeVisible: isVisible,
    reopen: available && dismissed ? reopen : undefined,
    awaitingResult: status !== 'idle',
  } : null, [localWindows, available, isVisible, dismissed, reopen, status]);
  return <WindowsSetupContext.Provider value={review}>{children}</WindowsSetupContext.Provider>;
}

// A specific command lacked sandbox protection. This is not setup readiness.
export function WindowsSandboxAdvisory({ hasReviewAction = false }: { hasReviewAction?: boolean }) {
  const setup = useContext(WindowsSetupContext);
  if (!setup) return null;
  return (
    <div className="shrink-0 px-4 py-2 text-ui-sm">
      <p role="status">{tr('windowsSetup.inactiveCommand')}</p>
      {!hasReviewAction && !setup.noticeVisible && (setup.reopen
        ? <Button size="sm" variant="outline" onClick={setup.reopen}>{tr('threadError.action.windowsSetup')}</Button>
        : <details>
            <summary className="cursor-pointer underline">{tr('threadError.action.windowsSetup')}</summary>
            {tr('windowsSetup.unknownCause')}
          </details>)}
    </div>
  );
}
