import { useEffect, useRef } from 'react';
import type { ChangelogRelease } from '../../shared/changelog';
import { quickActions, whatsNew } from '@/ipc';
import { WHATS_NEW_OPEN_EVENT } from '@/utils/feedback';

interface UseWhatsNewFeedOptions {
  firstRunSession: boolean;
  isOnboarding: boolean | null;
  onInitialUpgrade: (releases: ChangelogRelease[], currentVersion: string) => void;
  onFirstRunStamp: (currentVersion: string) => void;
  onManualOpen: (releases: ChangelogRelease[], currentVersion: string) => void;
}

/**
 * Loads unseen What's New releases after onboarding finishes and listens for
 * menu / event triggers to open the full changelog dialog.
 */
export function useWhatsNewFeed({
  firstRunSession,
  isOnboarding,
  onInitialUpgrade,
  onFirstRunStamp,
  onManualOpen,
}: UseWhatsNewFeedOptions): void {
  const callbacksRef = useRef({ onInitialUpgrade, onFirstRunStamp, onManualOpen });
  callbacksRef.current = { onInitialUpgrade, onFirstRunStamp, onManualOpen };

  useEffect(() => {
    if (isOnboarding === null || isOnboarding === true) {
      return;
    }

    let cancelled = false;
    void whatsNew
      .getState?.()
      .then((state) => {
        if (cancelled || !state) return;
        if (firstRunSession) {
          callbacksRef.current.onFirstRunStamp(state.currentVersion);
          return;
        }
        if (state.unseenReleases.length > 0) {
          callbacksRef.current.onInitialUpgrade(state.unseenReleases, state.currentVersion);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [firstRunSession, isOnboarding]);

  useEffect(() => {
    const openFullChangelog = () => {
      void whatsNew
        .getState?.()
        .then((state) => {
          if (!state) return;
          callbacksRef.current.onManualOpen(state.allReleases, state.currentVersion);
        })
        .catch(() => {});
    };

    window.addEventListener(WHATS_NEW_OPEN_EVENT, openFullChangelog);
    const unsubscribeMenu =
      typeof quickActions.onOpenWhatsNew === 'function'
        ? quickActions.onOpenWhatsNew(openFullChangelog)
        : undefined;

    return () => {
      window.removeEventListener(WHATS_NEW_OPEN_EVENT, openFullChangelog);
      unsubscribeMenu?.();
    };
  }, []);
}
