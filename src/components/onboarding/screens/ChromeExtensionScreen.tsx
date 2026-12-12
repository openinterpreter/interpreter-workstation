import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ExternalLink, RefreshCw } from 'lucide-react';

import {
  DEFAULT_BROWSER_ACCESS_POLICY,
  type BrowserAccessPolicy,
} from '../../../../shared/browserAccessPolicy';
import type { BrowserControlProfile, BrowserControlStatus } from '../../../../shared/types/browserControl';
import { browserControl, openExternal } from '../../../ipc';
import { cn } from '../../../lib/utils';
import { ChromeIcon } from '../../icons/BrandIcons';
import { Button } from '../../ui/button';
import { Switch } from '../../ui/switch';
import { OnboardingHeading, OnboardingScreenShell, OnboardingSection } from '../components/OnboardingScreenShell';
import { useOnboarding } from '../OnboardingContext';

const CHROME_EXTENSION_URL =
  'https://chromewebstore.google.com/detail/interpreter-chrome-extens/bboaaphdpllilofamfpommlbafpellnb';

interface ChromeExtensionScreenProps {
  onNext: () => void;
}

function isProfileBlocked(policy: BrowserAccessPolicy, profileId: string): boolean {
  const entry = policy.profilePolicies.find((p) => p.profileId === profileId);
  if (!entry) return false;
  return (
    entry.permissions.read.mode === 'deny' &&
    entry.permissions.write.mode === 'deny' &&
    entry.permissions.action.mode === 'deny'
  );
}

export function ChromeExtensionScreen({ onNext }: ChromeExtensionScreenProps) {
  const { t } = useTranslation();
  const { currentStep, setFooterConfig } = useOnboarding();
  const stepRef = useRef(currentStep);

  const [status, setStatus] = useState<BrowserControlStatus | null>(null);
  const [policy, setPolicy] = useState<BrowserAccessPolicy>(DEFAULT_BROWSER_ACCESS_POLICY);
  const [checking, setChecking] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    setChecking(true);
    setError(null);
    try {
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
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to check Chrome extension status.');
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    if (typeof browserControl.onChanged !== 'function') return;
    const unsubscribe = browserControl.onChanged((event) => {
      if (event?.policy) {
        setPolicy(event.policy);
      }
      if (event?.reason === 'status') {
        void loadStatus();
      }
    });
    return () => {
      unsubscribe?.();
    };
  }, [loadStatus]);

  const onNextRef = useRef(onNext);
  onNextRef.current = onNext;
  const continueLabel = t('onboarding.nav.continue', 'Continue');

  useEffect(() => {
    setFooterConfig({
      step: stepRef.current,
      continueLabel,
      continueAction: () => onNextRef.current(),
    });
  }, [continueLabel, setFooterConfig]);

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
      setError(
        err instanceof Error
          ? err.message
          : t('onboarding.toolAddons.browserExtensionPolicySaveFailed', "Couldn't save browser profile selection."),
      );
    } finally {
      setSavingProfile(false);
    }
  }, [policy, t]);

  const profiles = status?.profiles ?? [];
  const connectedProfiles = profiles.filter((profile) => profile.connectionState === 'connected');
  const isConnected = (status?.connectedBrowsers ?? 0) > 0 || connectedProfiles.length > 0;
  const visibleProfiles = profiles.slice(0, 4);

  return (
    <OnboardingScreenShell size="medium" align="top">
      <div className="mx-auto w-full max-w-[560px] space-y-6">
        <OnboardingHeading
          title={t('onboarding.chromeExtension.title', 'Chrome Extension')}
          description={t(
            'onboarding.chromeExtension.description',
            'Connect your existing Chrome browser tabs so Interpreter can read pages, fill forms, and complete web workflows.',
          )}
          align="center"
        />

        <OnboardingSection tone="muted" padding="md">
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div className="flex min-w-0 items-start gap-3">
                <div
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px]"
                  style={{
                    border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 58%, transparent)',
                    backgroundColor: 'color-mix(in srgb, var(--oa-bg-app) 82%, var(--oa-bg-subtle) 18%)',
                  }}
                >
                  <ChromeIcon className="h-6 w-6" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-ui-base font-semibold leading-5 text-[var(--oa-text-strong)]">
                      {t('onboarding.chromeExtension.cardTitle', 'Interpreter Chrome Extension')}
                    </h2>
                    <span
                      data-testid="chrome-extension-status-pill"
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium',
                        isConnected
                          ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                          : 'bg-muted/60 text-[var(--oa-text-muted)]',
                      )}
                    >
                      {isConnected ? (
                        <Check className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        <span className="h-1.5 w-1.5 rounded-full bg-current opacity-70" />
                      )}
                      {isConnected
                        ? t('onboarding.chromeExtension.connected', 'Connected')
                        : t('onboarding.chromeExtension.notConnected', 'Not connected')}
                    </span>
                  </div>
                  <p className="mt-1 text-ui-xs leading-5 text-[var(--oa-text-muted)]">
                    {isConnected
                      ? t(
                          'onboarding.chromeExtension.connectedSummary',
                          'Connected to {{count}} Chrome profile(s).',
                          { count: Math.max(1, connectedProfiles.length) },
                        )
                      : t(
                          'onboarding.chromeExtension.disconnectedSummary',
                          'Install the Chrome extension and click the Interpreter icon in Chrome to connect your browser.',
                        )}
                  </p>
                </div>
              </div>
            </div>

            {visibleProfiles.length > 0 ? (
              <div className="divide-y divide-[var(--oa-border)] border-t border-[var(--oa-border)] pt-2">
                {visibleProfiles.map((profile) => {
                  const key = profile.policyProfileId || profile.profileId || profile.profileName;
                  const allowed = !isProfileBlocked(policy, key);
                  return (
                    <div key={key} className="flex items-center justify-between gap-3 py-2.5">
                      <div className="min-w-0">
                        <p className="truncate text-ui-sm font-medium text-[var(--oa-text-strong)]">
                          {profile.profileName || profile.browserName || 'Chrome'}
                        </p>
                        <p className="text-ui-xs text-[var(--oa-text-muted)]">
                          {profile.connectionState === 'connected'
                            ? t('onboarding.toolAddons.browserExtensionProfileConnected', 'Connected')
                            : t('onboarding.toolAddons.browserExtensionProfileDetected', 'Detected')}
                        </p>
                      </div>
                      <Switch
                        checked={allowed}
                        disabled={savingProfile}
                        onCheckedChange={(checked) => void toggleProfileAllowed(profile, checked)}
                        aria-label={t('onboarding.toolAddons.browserExtensionProfileToggle', {
                          profile: profile.profileName || 'Chrome',
                        })}
                      />
                    </div>
                  );
                })}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--oa-border)] pt-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant={isConnected ? 'outline' : 'default'}
                  size="sm"
                  data-testid="chrome-extension-install-button"
                  onClick={() => void openExternal(CHROME_EXTENSION_URL)}
                >
                  <ExternalLink className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  {t('onboarding.chromeExtension.installButton', 'Install Chrome Extension')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="chrome-extension-refresh-button"
                  disabled={checking}
                  onClick={() => void loadStatus()}
                >
                  <RefreshCw className={cn('mr-1.5 h-3.5 w-3.5', checking && 'animate-spin')} aria-hidden="true" />
                  {checking
                    ? t('onboarding.overlayPermissions.checking', 'Checking...')
                    : t('onboarding.chromeExtension.checkConnection', 'Check connection')}
                </Button>
              </div>
              {error ? (
                <p className="text-ui-xs text-destructive">{error}</p>
              ) : null}
            </div>
          </div>
        </OnboardingSection>
      </div>
    </OnboardingScreenShell>
  );
}
