import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_BROWSER_ACCESS_POLICY,
  type BrowserAccessPolicy,
} from '../../shared/browserAccessPolicy';
import type { BrowserControlProfile, BrowserControlStatus } from '../../shared/types/browserControl';
import { browserControl } from '../ipc';

export function isChromeProfileBlocked(policy: BrowserAccessPolicy, profileId: string): boolean {
  const entry = policy.profilePolicies.find((p) => p.profileId === profileId);
  if (!entry) return false;
  return (
    entry.permissions.read.mode === 'deny' &&
    entry.permissions.write.mode === 'deny' &&
    entry.permissions.action.mode === 'deny'
  );
}

export function useChromeExtensionOnboarding(saveFailedFallback: string) {
  const [status, setStatus] = useState<BrowserControlStatus | null>(null);
  const [policy, setPolicy] = useState<BrowserAccessPolicy>(DEFAULT_BROWSER_ACCESS_POLICY);
  const [checking, setChecking] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchStatusAndPolicy = useCallback(async () => {
    const [nextStatus, policyResp] = await Promise.all([
      browserControl.getStatus(),
      typeof browserControl.getPolicy === 'function'
        ? browserControl.getPolicy().catch(() => null)
        : Promise.resolve(null),
    ]);
    setStatus(nextStatus);
    if (policyResp?.policy) {
      setPolicy(policyResp.policy);
    }
  }, []);

  const refreshStatusSilently = useCallback(async () => {
    try {
      await fetchStatusAndPolicy();
      setError(null);
    } catch {
      // Passive background refresh should not flash transient errors or spinner state.
    }
  }, [fetchStatusAndPolicy]);

  const loadStatus = useCallback(async () => {
    setChecking(true);
    setError(null);
    const startedAt = Date.now();
    try {
      await fetchStatusAndPolicy();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to check Chrome extension status.');
    } finally {
      const elapsed = Date.now() - startedAt;
      if (elapsed < 350) {
        await new Promise((resolve) => setTimeout(resolve, 350 - elapsed));
      }
      setChecking(false);
    }
  }, [fetchStatusAndPolicy]);

  useEffect(() => {
    void refreshStatusSilently();
    if (typeof browserControl.onChanged !== 'function') return;
    const unsubscribe = browserControl.onChanged((event) => {
      if (event?.policy) {
        setPolicy(event.policy);
      }
      if (event?.reason === 'status') {
        void refreshStatusSilently();
      }
    });
    return () => {
      unsubscribe?.();
    };
  }, [refreshStatusSilently]);

  const toggleProfileAllowed = useCallback(async (profile: BrowserControlProfile, nextAllowed: boolean) => {
    const profileId = profile.policyProfileId || profile.profileId;
    if (!profileId) return;

    setSavingProfile(true);
    setError(null);
    try {
      const remaining = policy.profilePolicies.filter((p) => p.profileId !== profileId);
      const nextPolicy: BrowserAccessPolicy = {
        ...policy,
        profilePolicies: nextAllowed
          ? remaining
          : [
              ...remaining,
              {
                profileId,
                permissions: {
                  read: { mode: 'deny', allowedPatterns: [] },
                  write: { mode: 'deny', allowedPatterns: [] },
                  action: { mode: 'deny', allowedPatterns: [] },
                },
              },
            ],
      };
      const result = await browserControl.setPolicy(nextPolicy);
      setPolicy(result?.policy ?? nextPolicy);
    } catch (err) {
      setError(err instanceof Error ? err.message : saveFailedFallback);
    } finally {
      setSavingProfile(false);
    }
  }, [policy, saveFailedFallback]);

  return { status, policy, checking, savingProfile, error, loadStatus, toggleProfileAllowed };
}
