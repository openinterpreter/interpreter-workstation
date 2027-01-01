import { useCallback, useEffect, useState } from 'react';
import { telemetry as telemetryIpc } from '../ipc';

export function useOnboardingPrivacyChoice(visible: boolean) {
  // Capture evidence while the question is visible. On conflict, obtain
  // a new revision only for the next deliberate attempt.
  const [privacyAttempt, setPrivacyAttempt] = useState(0);
  const [privacyRevision, setPrivacyRevision] = useState<string>();
  useEffect(() => {
    if (!visible) return;
    let active = true;
    telemetryIpc.get().then(({ revision }: { revision?: string }) => {
      if (active) setPrivacyRevision(revision);
    }).catch(() => {});
    return () => { active = false; };
  }, [visible, privacyAttempt]);

  return useCallback(async (telemetryEnabled: boolean) => {
    try {
      const result = await telemetryIpc.set(telemetryEnabled, privacyRevision);
      if (result?.success !== true || result.enabled !== telemetryEnabled) throw new Error();
    } catch {
      setPrivacyRevision(undefined);
      setPrivacyAttempt(attempt => attempt + 1);
      throw new Error('Could not confirm the privacy choice.');
    }
  }, [privacyRevision]);
}
