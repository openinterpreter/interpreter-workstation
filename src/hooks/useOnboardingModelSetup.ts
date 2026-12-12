import { useCallback, useEffect, useRef } from 'react';

export function useOAuthPollTimers() {
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  return { pollRef, timeoutRef, clearTimers };
}

export function useRunOnDeps(fn: () => (() => void) | void, deps: readonly unknown[]) {
  useEffect(() => fn(), deps);
}
