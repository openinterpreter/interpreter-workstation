import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { stt } from '../../ipc';
import { VOICE_MODES, type VoiceMode, type SttSettings } from '../../../shared/types/stt';

const labels = {
  conversational: ['settings.stt.voiceModeConversational', 'help.composer.voice.modeConversationalDescription'],
  'push-to-talk': ['settings.stt.voiceModePushToTalk', 'help.composer.voice.modePushToTalkDescription'],
  ambient: ['settings.stt.voiceModeAmbient', 'help.composer.voice.modeAmbientDescription'],
} as const;

export function VoiceModePicker() {
  const { t } = useTranslation();
  const name = useId();
  const [settings, setSettings] = useState<SttSettings>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    const unsubscribe = stt.onSettingsChanged((event: { settings: SttSettings }) => {
      current = false;
      setSettings(event.settings);
    });
    void stt.getSettings().then((result: { settings: SttSettings }) => {
      if (current) setSettings(result.settings);
    }).catch((reason: unknown) => { if (current) setError(String(reason)); });
    return () => { current = false; unsubscribe(); };
  }, []);

  async function select(voiceMode: VoiceMode) {
    setSaving(true);
    setError('');
    try {
      const result = await stt.setSettings({ settings: { voiceMode } });
      if (!result.success) throw new Error(result.error || t('common.error'));
      setSettings(result.settings);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
    }
  }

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
