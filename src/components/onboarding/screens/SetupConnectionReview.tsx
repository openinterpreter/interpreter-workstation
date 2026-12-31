import { useRef, useState } from 'react';
import type { Profile } from '../../../../shared/types/profile';
import { setupDestinations, setupErrors, type SetupConnection, type SetupCheckResult } from '../../../../shared/types/setupConnection';
import { useRunOnDeps } from '../../../hooks/useOnboardingModelSetup';
import { providers } from '../../../ipc';
import { Button } from '../../ui/button';
import { OnboardingModal } from '../components/OnboardingModal';

export interface SetupGroup {
  label: string;
  profiles: Profile[];
  preferredId?: string;
}

export interface SetupReview {
  groups: SetupGroup[];
  finish: (selection: Profile[] | null) => void;
}

async function checkProfile(profile: Profile, id: string): Promise<SetupCheckResult> {
  if (profile.provider === 'openai-oauth') {
    try {
      const { models } = await providers.listOpenAIOAuthModels();
      return models.some(model => model.id === profile.modelId) ? 'ok' : 'missing';
    } catch {
      return 'oauth';
    }
  }
  return providers.checkSetupConnection(id, connectionFor(profile));
}

function connectionFor(profile: Profile): SetupConnection {
  const { baseURL, modelId, apiFormat, apiKey, environmentKey, codexProfileId } = profile;
  return {
    baseURL, modelId, apiFormat, apiKey, environmentKey,
    runtime: profile.provider === 'local' && (codexProfileId === 'ollama' || codexProfileId === 'lmstudio')
      ? codexProfileId : undefined,
  };
}

export function SetupConnectionReview({ groups, finish }: SetupReview) {
  const [selection, setSelection] = useState(() => groups.map(group =>
    group.profiles.find(profile => profile.id === group.preferredId) ?? group.profiles[0]));
  const [primary, setPrimary] = useState(0);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);

  useRunOnDeps(() => () => active.current?.abort(), []);

  function cancel() {
    active.current?.abort();
    finish(null);
  }

  async function test() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setChecking(true);
    setError('');
    // One deadline for the whole selection, including a stalled IPC bridge.
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      for (const [current, profile] of selection.entries()) {
        const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
        const cancelled = new Promise<'timeout'>(resolve => {
          controller.signal.onabort = () => {
            if (profile.provider !== 'openai-oauth') {
              void providers.cancelSetupConnection(id).catch(() => {});
            }
            resolve('timeout');
          };
        });
        const result = await Promise.race([checkProfile(profile, id), cancelled]);
        const outcome = controller.signal.aborted ? 'timeout' : result;
        if (outcome !== 'ok') {
          setError(`${groups[current].label} — ${setupErrors[outcome] ?? setupErrors.unavailable}`);
          return;
        }
      }
      finish([selection[primary], ...selection.filter((_, index) => index !== primary)]);
    } catch {
      setError(setupErrors.unavailable);
    } finally {
      clearTimeout(timer);
      controller.signal.onabort = null;
      active.current = null;
      setChecking(false);
    }
  }

  return (
    <OnboardingModal open onClose={cancel} panelClassName="max-w-[480px] rounded-xl bg-background p-5 shadow-xl">
      <div className="space-y-4 text-ui-sm">
        <h3 className="font-medium">Check model access</h3>
        <p>Check the model lists at these destinations using your sign-in or API keys. No prompt or generation request will be sent.</p>
        <fieldset disabled={checking} className="max-h-[45vh] space-y-3 overflow-y-auto">
          {groups.map(({ label, profiles }, index) => {
            const profile = selection[index];
            return (
              <div key={index}>
                <label className="flex items-center gap-2">
                  {groups.length > 1 && (
                    <input type="radio" name="default-model" checked={index === primary}
                      aria-label={`Use ${label} by default`} onChange={() => setPrimary(index)} />
                  )}
                  {label}{index === primary && ' (default)'}
                </label>
                <p className="break-all text-ui-xs text-muted-foreground">
                  {profile.provider === 'openai-oauth'
                    ? 'OpenAI ChatGPT via the local app-server (account/read and model/list)'
                    : setupDestinations(connectionFor(profile)).join(' · ') || 'Invalid endpoint'}
                </p>
                <select aria-label={`${label} model`} value={profiles.indexOf(profile)}
                  className="mt-1 w-full rounded border bg-background p-1"
                  onChange={event => {
                    const next = [...selection];
                    next[index] = profiles[Number(event.target.value)];
                    setSelection(next);
                    setError('');
                  }}>
                  {profiles.map((option, i) => <option key={i} value={i}>{option.modelId}</option>)}
                </select>
              </div>
            );
          })}
        </fieldset>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={cancel}>Cancel</Button>
          <Button disabled={checking} onClick={() => void test()}>
            {checking ? 'Checking…' : error ? 'Retry' : 'Test and save'}
          </Button>
        </div>
      </div>
    </OnboardingModal>
  );
}
