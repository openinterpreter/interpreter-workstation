import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useVoiceModePreference } from '../../hooks/useVoiceModePreference';
import { VOICE_MODES } from '../../../shared/types/stt';

const labels = {
  conversational: ['settings.stt.voiceModeConversational', 'help.composer.voice.modeConversationalDescription'],
  'push-to-talk': ['settings.stt.voiceModePushToTalk', 'help.composer.voice.modePushToTalkDescription'],
  ambient: ['settings.stt.voiceModeAmbient', 'help.composer.voice.modeAmbientDescription'],
} as const;

export function VoiceModePicker() {
  const { t } = useTranslation();
  const name = useId();
  const { settings, saving, error, select } = useVoiceModePreference();

  return (
    <fieldset className="min-w-0 space-y-3 py-4" disabled={saving || !settings}>
      <legend className="text-ui-base font-medium">{t('settings.tabs.voice')}</legend>
      {VOICE_MODES.map(mode => (
        <label key={mode} className="flex items-start gap-3 text-ui-sm">
          <input type="radio" name={name} value={mode} className="mt-1 accent-[var(--brand-accent)]"
            checked={settings?.voiceMode === mode} onChange={() => void select(mode)} />
          <span>
            <span className="block font-medium">{t(labels[mode][0])}</span>
            <span className="text-muted-foreground">{t(labels[mode][1], {
              trigger: settings?.ambientTriggerPhrases[0],
              endPhrase: settings?.ambientEndPhrases[0],
            })}</span>
          </span>
        </label>
      ))}
      {error && <p role="alert" className="text-ui-sm text-destructive">{error}</p>}
    </fieldset>
  );
}
