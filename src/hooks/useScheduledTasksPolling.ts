import { useEffect } from 'react';

export function useScheduledTasksPolling(loadSchedules: (initial?: boolean) => Promise<void>) {
  useEffect(() => {
    void loadSchedules(true);
    const timer = window.setInterval(() => void loadSchedules(false), 10_000);
    return () => window.clearInterval(timer);
  }, [loadSchedules]);
}
