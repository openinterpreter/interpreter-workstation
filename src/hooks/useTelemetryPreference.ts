import { useCallback, useEffect, useRef, useState } from 'react';
import { telemetry as telemetryIpc } from '../ipc';
import { trackSettingChanged } from '../utils/telemetry';

export type Choice = { enabled: boolean; saved: Promise<string | undefined> };
type Status = 'loading' | 'readError' | 'saveError' | 'ready' | 'saving';

export function useTelemetryPreference(getPending: () => Choice | undefined) {
  const [telemetryEnabled, setTelemetryEnabled] = useState(false);
  const [status, setStatus] = useState<Status>('loading');
  const request = useRef(0);
  const observed = useRef<string | undefined>(undefined);

  const showChoice = useCallback(async (choice?: Choice) => {
    const current = ++request.current;
    setStatus(choice ? 'saving' : 'loading');
    if (choice) setTelemetryEnabled(choice.enabled);
    try {
      if (choice) await choice.saved;
      if (current !== request.current) return;
      // An acknowledgement describes a past write. Another window may
      // already have revoked it while this reply was in transit.
      const { enabled, revision } = await telemetryIpc.get();
      if (enabled !== null && typeof enabled !== 'boolean') throw new Error('Unknown privacy choice');
      if (current !== request.current) return;
      observed.current = revision;
      setTelemetryEnabled(enabled === true);
      setStatus('ready');
      if (choice?.enabled && enabled) {
        trackSettingChanged({
          settingKey: 'telemetryEnabled', tabId: 'general', sectionId: 'telemetry',
          valueType: 'boolean', oldValue: false, newValue: true,
        });
      }
    } catch {
      // A lost acknowledgement does not tell us what reached disk.
      if (current === request.current) setStatus(choice ? 'saveError' : 'readError');
    }
  }, []);

  useEffect(() => {
    const refresh = () => { void showChoice(getPending()); };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      request.current++;
      window.removeEventListener('focus', refresh);
    };
  }, [showChoice, getPending]);

  return { telemetryEnabled, status, showChoice, observed };
}
