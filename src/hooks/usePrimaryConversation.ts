import { useEffect, useState } from 'react';
import * as desktopIpc from '@/ipc';

export function usePrimaryConversation(readOnly: boolean) {
  const bridge = !readOnly && 'primaryDesktop' in desktopIpc ? desktopIpc.primaryDesktop : undefined;
  const [primaryId, setPrimaryId] = useState<string | null>(null);
  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    const refresh = () => void desktopIpc.simplePrimaryThread.get().then(({threadId}) => {
      if (alive) setPrimaryId(threadId);
    }).catch(() => { if (alive) setPrimaryId(null); });
    refresh();
    window.addEventListener('simple-workspace:changed', refresh);
    return () => { alive = false; window.removeEventListener('simple-workspace:changed', refresh); };
  }, [bridge]);
  return { bridge, primaryId, setPrimaryId };
}
