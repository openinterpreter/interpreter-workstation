import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { ElectronAPI } from '../../../../electron/preload';
import type { NewsletterSubscribeResponse } from '../../../../electron/ipc/registry';
import { validNewsletterEmail } from '../../../../shared/newsletter';
import { distributionProductConfig } from '../../../../shared/productConfig';
import { openExternal } from '../../../ipc';
import { Button } from '../../ui/button';
import { Checkbox } from '../../ui/checkbox';
import { OnboardingInput } from '../components/OnboardingInput';
import { OnboardingHeading, OnboardingScreenShell } from '../components/OnboardingScreenShell';
import { useOnboarding } from '../OnboardingContext';

interface StayConnectedScreenProps {
  onNewsletterSubscribe?: ElectronAPI['newsletter']['subscribe'];
  onNext: () => void;
}

// ---------------------------------------------------------------------------
// Social link helpers
// ---------------------------------------------------------------------------

const TWITTER_URL = 'https://x.com/OpenInterpreter';
const YOUTUBE_URL = 'https://www.youtube.com/@OpenInterpreter';

function XIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}

function YouTubeIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function StayConnectedScreen({ onNewsletterSubscribe, onNext }: StayConnectedScreenProps) {
  const { t, i18n } = useTranslation();
  const { currentStep, setFooterConfig } = useOnboarding();
  const step = useRef(currentStep);
  const sending = useRef(false);
  const [email, setEmail] = useState('');
  const [consent, setConsent] = useState(false);
  const [status, setStatus] = useState<'idle' | 'pending' | NewsletterSubscribeResponse>('idle');
  const valid = validNewsletterEmail(email.trim());
  const locked = status === 'pending' || status === 'accepted' || status === 'unavailable';
  const skip = !!onNewsletterSubscribe && !locked;

  useEffect(() => {
    // The outgoing screen can stay mounted during its exit animation.
    if (currentStep !== step.current) {
      setEmail('');
      setConsent(false);
      return;
    }
    setFooterConfig({
      step: step.current,
      continueLabel: skip ? t('common.skip') : t('onboarding.nav.continue'),
      continueAction: onNext,
      continueHotkeyEnabled: true,
    });
  }, [currentStep, onNext, setFooterConfig, skip, t]);

  async function subscribe() {
    if (!onNewsletterSubscribe || sending.current || locked || !valid || !consent || currentStep !== step.current) return;
    sending.current = true;
    setStatus('pending');
    try {
      const result = await onNewsletterSubscribe({
        email: email.trim(), consent: true, locale: i18n.resolvedLanguage || i18n.language,
      });
      setStatus(result);
      if (result === 'accepted' || result === 'unavailable') setEmail('');
    } catch {
      setStatus('failed');
    } finally {
      setConsent(false);
      sending.current = false;
    }
  }

  return (
    <OnboardingScreenShell size="form" contentClassName="max-w-[520px]">
      <div className="space-y-5">
        <OnboardingHeading
          title={t('onboarding.stayConnected.title')}
          description={onNewsletterSubscribe ? t('onboarding.stayConnected.description') : undefined}
          className="space-y-2"
          descriptionClassName="max-w-[28rem]"
        />

        {onNewsletterSubscribe && (
          <div className="space-y-3">
            {status !== 'accepted' && status !== 'unavailable' && (
              <>
                <OnboardingInput
                  type="email"
                  aria-label={t('onboarding.stayConnected.emailPlaceholder')}
                  placeholder={t('onboarding.stayConnected.emailPlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={locked}
                  value={email}
                  onChange={event => {
                    if (locked || sending.current) return;
                    setEmail(event.target.value);
                    setConsent(false);
                    setStatus('idle');
                  }}
                />
                <p className="text-ui-sm text-muted-foreground">
                  {distributionProductConfig.id === 'official'
                    ? t('onboarding.stayConnected.storage')
                    : t('onboarding.stayConnected.community', { host: new URL(distributionProductConfig.newsletterUrl).host })}
                </p>
                <div className="flex items-center justify-between gap-3">
                  <label className="flex items-center gap-2 text-ui-sm">
                    <Checkbox checked={consent} disabled={locked} onCheckedChange={value => setConsent(value === true)} />
                    {t('onboarding.stayConnected.consent')}
                  </label>
                  <Button
                    type="button"
                    onClick={subscribe}
                    disabled={locked || !valid || !consent}
                    variant="outline"
                    className="shrink-0 rounded-full"
                  >
                    {status === 'pending' ? t('onboarding.stayConnected.subscribing') : t('onboarding.stayConnected.subscribe')}
                  </Button>
                </div>
              </>
            )}
            <p className="min-h-5 text-ui-sm" role="status">
              {status === 'accepted' && t('onboarding.stayConnected.subscribeSuccess')}
              {status === 'failed' && t('onboarding.stayConnected.subscribeFailed')}
              {status === 'limited' && t('onboarding.stayConnected.limited')}
              {status === 'unavailable' && t('onboarding.stayConnected.unavailable')}
              {status === 'idle' && email.trim() && !valid && t('onboarding.stayConnected.invalidEmail')}
            </p>
          </div>
        )}

        <div>
          <div className="grid grid-cols-2 gap-2.5">
            <Button
              onClick={() => openExternal(TWITTER_URL)}
              variant="outline"
              size="default"
              className="w-full justify-center gap-2 rounded-full px-3.5 text-muted-foreground shadow-none"
            >
              <XIcon className="size-4 shrink-0 text-[var(--oa-text)]" />
              <span>{t('onboarding.stayConnected.followOnX')}</span>
            </Button>

            <Button
              onClick={() => openExternal(YOUTUBE_URL)}
              variant="outline"
              size="default"
              className="w-full justify-center gap-2 rounded-full px-3.5 text-muted-foreground shadow-none"
            >
              <YouTubeIcon className="size-4 shrink-0 text-[var(--oa-text)]" />
              <span>{t('onboarding.stayConnected.subscribeOnYoutube')}</span>
            </Button>
          </div>
        </div>
      </div>
    </OnboardingScreenShell>
  );
}
