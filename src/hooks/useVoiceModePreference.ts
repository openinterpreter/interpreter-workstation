import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { stt } from '../ipc';
import type { VoiceMode, SttSettings } from '../../shared/types/stt';

export function useVoiceModePreference() {
  const { t } = useTranslation();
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

  return { settings, saving, error, select };
}
