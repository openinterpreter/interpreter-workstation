import { useTranslation } from 'react-i18next';
import { ExternalLink } from 'lucide-react';
import { Switch } from '../ui/switch';
import { SettingsCard, SettingsRow } from './SettingsSection';
import { telemetry as telemetryIpc, openExternal } from '@/ipc';
import { useTelemetryPreference, type Choice } from '../../hooks/useTelemetryPreference';

// Remounts share pending work. Denials always leave immediately, even if a
// grant is in flight. A rapid re-enable can use only its own denial's receipt,
// never a fresh read taken after the click.
let pending: Choice | undefined;
const getPending = () => pending;

function enqueue(enabled: boolean, observed?: string): Choice {
  const previous = pending;
  const write = async () => {
    let revision = observed;
    if (enabled && previous && !previous.enabled) {
      revision = await previous.saved;
      if (pending !== choice) return; // A newer click cancelled this queued grant.
    }
    const response = await telemetryIpc.set(enabled, revision);
    if (response?.success !== true || response.enabled !== enabled) throw new Error('Unconfirmed privacy choice');
    return response.revision;
  };
  const saved = write();
  const choice: Choice = { enabled, saved };
  pending = choice;
  const finish = () => {
    if (pending === choice) pending = undefined;
  };
  saved.then(finish, finish);
  return choice;
}

export function TelemetrySectionContent() {
  "use no memo";

  const { t } = useTranslation();
  const { telemetryEnabled, status, showChoice, observed } = useTelemetryPreference(getPending);

  if (status === 'loading') {
    return <div className="py-3 text-ui-sm text-muted-foreground">{t('common.loading')}</div>;
  }

  return (
    <>
      <SettingsRow
        label={t('settings.telemetry.shareAnalyticsLabel')}
        description={t('settings.telemetry.shareAnalyticsDescription')}
      >
        {status === 'readError' || status === 'saveError' ? (
          <div role="alert" className="space-y-2 text-ui-sm">
            <p>{status === 'readError'
              ? t('settings.telemetry.readError', { defaultValue: 'Could not check whether usage sharing is on.' })
              : t('settings.telemetry.saveError', { defaultValue: 'Could not confirm the save. Usage sharing may still be on.' })}</p>
            <div className="flex gap-3">
              <button type="button" className="underline" onClick={() => void showChoice(pending)}>
                {t('settings.telemetry.retry', { defaultValue: 'Try again' })}
              </button>
              <button type="button" className="underline" onClick={() => void showChoice(enqueue(false))}>
                {t('settings.telemetry.turnOff', { defaultValue: 'Turn off sharing' })}
              </button>
            </div>
          </div>
        ) : (
          <>
            {status === 'saving' && <span role="status">{t('settings.telemetry.saving', { defaultValue: 'Saving…' })}</span>}
            <Switch
              size="sm"
              aria-label={t('settings.telemetry.shareAnalyticsLabel')}
              checked={telemetryEnabled}
              onCheckedChange={enabled => void showChoice(enqueue(enabled, observed.current))}
            />
          </>
        )}
      </SettingsRow>

      <div className="py-[18px]">
        <SettingsCard tone="muted" className="max-w-[520px] space-y-3">
          <p className="text-ui-sm leading-6 text-muted-foreground text-pretty">
            {t('settings.telemetry.summary')}
          </p>
          <p className="text-ui-sm leading-6 text-muted-foreground/80 text-pretty">
            {t('settings.telemetry.providerNote')}
          </p>
          <button
            type="button"
            onClick={() => openExternal('https://www.openinterpreter.com/legal/privacy')}
            className="inline-flex items-center gap-1.5 text-ui-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            {t('settings.telemetry.privacyPolicyLink')}
            <ExternalLink className="size-3" />
          </button>
        </SettingsCard>
      </div>
    </>
  );
}
