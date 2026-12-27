import { useState, useEffect } from 'react';
import type { ProfileSetupStatus } from '../../shared/types/profile';
import { profiles, providers } from '@/ipc';
import { isMarketingDemoMode } from '../demo/marketingDemo';

let cachedStatuses: Record<string, ProfileSetupStatus> = {};
let cacheReady = false;
let cacheLoading = false;
let inflightRefresh: Promise<void> | null = null;

const listeners = new Set<() => void>();

function emitChange() {
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot() {
  return {
    statuses: cachedStatuses,
    loading: cacheLoading || !cacheReady,
  };
}

async function refreshProfileStatuses(
  options?: { force?: boolean; background?: boolean },
) {
  const shouldReuse = !options?.force && (cacheReady || cacheLoading);

  if (shouldReuse) {
    return inflightRefresh ?? Promise.resolve();
  }

  if (!options?.background || !cacheReady) {
    cacheLoading = true;
    emitChange();
  }

  const request = providers
    .getAllProfileStatuses()
    .then((result) => {
      cachedStatuses = result;
      cacheReady = true;
    })
    .catch((err) => {
      console.error('[useProfileStatuses] Failed to fetch statuses:', err);
      cacheReady = true;
    })
    .finally(() => {
      cacheLoading = false;
      inflightRefresh = null;
      emitChange();
    });

  inflightRefresh = request;
  return request;
}

export function useProfileStatuses() {
  const isDemoMode = isMarketingDemoMode();
  const [state, setState] = useState(() => getSnapshot());

  useEffect(() => {
    if (isDemoMode) {
      return;
    }

    const syncState = () => {
      setState(getSnapshot());
    };

    const hasMatchingCache = cacheReady;
    const unsubscribeCache = subscribe(syncState);
    const unsubscribeProfiles = profiles.onChanged(() => {
      void refreshProfileStatuses({
        force: true,
        background: cacheReady,
      });
    });

    syncState();
    void refreshProfileStatuses({
      force: true,
      background: hasMatchingCache,
    });

    return () => {
      unsubscribeCache();
      unsubscribeProfiles();
    };
  }, [isDemoMode]);

  if (isDemoMode) {
    return {
      statuses: {
        'demo-smart': {
          profileId: 'demo-smart',
          ready: true,
          detail: 'Available in the browser demo.',
          badge: 'Ready',
        } satisfies ProfileSetupStatus,
      },
      loading: false,
    };
  }

  return state;
}
