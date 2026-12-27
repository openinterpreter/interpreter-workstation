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

export async function withSetupTimeout<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Setup timed out')), 15000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
