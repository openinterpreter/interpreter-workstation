import { useEffect, useRef, useState } from 'react';
import { HardDrive } from 'lucide-react';
import {
  matchesNativeLocal, nativeLocalProfile, validProgress,
  type LocalAcquire, type LocalCatalog, type LocalModel, type NativeLocalIpc,
} from '../../shared/nativeLocal';
import { getProfiles } from '../api';
import { getNativeLocal, providers } from '../ipc';
import { withSetupTimeout } from '../hooks/useOnboardingModelSetup';
import { Button } from './ui/button';

type Props = {
  onboarding?: boolean;
  onSelected: () => void | Promise<void>;
  onBusy?: (busy: boolean) => void;
};

type Task = { attempt?: Attempt; unsubscribe?: () => void };
type Attempt = LocalAcquire & { cancelling?: Promise<boolean> };

function size(bytes: number) {
  const exact = bytes.toLocaleString() + ' bytes';
  if (bytes < 1e6) return exact;
  const gb = bytes >= 1e9;
  return (bytes / (gb ? 1e9 : 1e6)).toLocaleString(undefined, { maximumFractionDigits: 2 })
    + (gb ? ' GB' : ' MB') + ' (' + exact + ')';
}

export function NativeLocalModels(props: Props) {
  const ipc = getNativeLocal();
  return ipc ? <LocalPicker {...props} ipc={ipc} /> : null;
}

function LocalPicker({ ipc, onboarding, onSelected, onBusy }: Props & { ipc: NativeLocalIpc }) {
  const [catalog, setCatalog] = useState<LocalCatalog | null>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ id: string; bytes: number; stopping?: boolean }>();
  const current = useRef<Task | null>(null);

  useEffect(() => () => {
    const task = current.current;
    current.current = null;
    task?.unsubscribe?.();
    if (task?.attempt && !task.attempt.cancelling) {
      void ipc.cancel({ downloadId: task.attempt.downloadId }).catch(() => {});
    }
  }, [ipc]);

  async function cancel() {
    const task = current.current;
    const attempt = task?.attempt;
    if (!attempt || attempt.cancelling) return;
    setProgress(previous => previous && { ...previous, stopping: true });
    attempt.cancelling = ipc.cancel({ downloadId: attempt.downloadId })
      .then(result => result.cancelled === true, () => false);
    const accepted = await attempt.cancelling;
    if (current.current !== task || task.attempt !== attempt) return;
    if (accepted) {
      setNotice('Cancellation accepted. Waiting for the download to stop…');
    } else {
      attempt.cancelling = undefined;
      setProgress(previous => previous && { ...previous, stopping: false });
      setNotice('Cancellation not confirmed. Waiting for the download result.');
    }
  }

  async function run(model?: LocalModel) {
    if (current.current) return;
    const task: Task = {};
    current.current = task;
    setBusy(true);
    onBusy?.(true);
    setError('');
    setNotice(model?.downloaded ? 'Checking the saved model…' : 'Checking Local…');
    let failure = 'Could not check Local. Check runtime access and try again.';
    try {
      if (model && !model.downloaded) {
        failure = 'Download or verification failed. Refresh before trying again.';
        const attempt: Attempt = { model: model.id, downloadId: crypto.randomUUID() };
        setProgress({ id: model.id, bytes: 0 });
        setNotice('Downloading and verifying…');
        task.unsubscribe = ipc.onProgress(update => {
          if (current.current !== task || task.attempt !== attempt || !validProgress(update, attempt, model.sizeBytes)) return;
          setProgress(previous => previous && { ...previous, bytes: Math.max(previous.bytes, update.downloadedBytes) });
        });
        task.attempt = attempt;
        try {
          const receipt = await ipc.acquire({ ...attempt });
          if (await attempt.cancelling) throw new Error();
          if (receipt.model !== model.id || receipt.sizeBytes !== model.sizeBytes) throw new Error();
        } catch {
          if (await attempt.cancelling) failure = 'Download cancelled. Refresh to check what is available.';
          throw new Error();
        } finally {
          task.unsubscribe();
          task.unsubscribe = undefined;
          task.attempt = undefined;
        }
        if (current.current !== task) return;
        setProgress(undefined);
        setNotice('Checking verification…');
      }

      const next = await withSetupTimeout(ipc.list());
      if (current.current !== task) return;
      setCatalog(next);
      setNotice('');
      if (!next?.engineAvailable || !model) return;
      const verified = next.models.find(item => item.id === model.id && item.sizeBytes === model.sizeBytes && item.downloaded);
      if (!verified) throw new Error();
      if (!model.downloaded) {
        setNotice('Download verified. Choose the model to use it.');
        return;
      }

      failure = 'Could not confirm the saved selection. Refresh and review your settings before retrying.';
      const profile = nativeLocalProfile(verified);
      const { profiles, defaultProfileId } = await withSetupTimeout(getProfiles());
      if (current.current !== task) return;
      const existing = profiles.find(p => p.id === profile.id);
      if (existing && !matchesNativeLocal(existing, existing.id)) throw new Error();
      if (!existing || defaultProfileId !== profile.id) {
        const result = await withSetupTimeout(providers.saveSetupSelection({
          profiles: [profile], defaultProfileId: profile.id, previousDefaultId: defaultProfileId ?? null,
          existingIds: profiles.map(p => p.id),
        }));
        if (current.current !== task) return;
        if (result !== 'saved') throw new Error();
      }
      setNotice('Saved for new chats.');
      await onSelected();
    } catch {
      if (current.current !== task) return;
      setNotice('');
      setCatalog(undefined);
      setError(failure);
    } finally {
      if (current.current === task) {
        current.current = null;
        setBusy(false);
        setProgress(undefined);
        onBusy?.(false);
      }
    }
  }

  return (
    <section aria-label="Local" className="space-y-3 rounded-[14px] border border-[var(--oa-border)] px-4 py-3 text-ui-sm">
      <div className="flex items-center gap-3">
        <HardDrive aria-hidden className="size-5 shrink-0" />
        <div className="flex-1">
          <h3 className="font-medium">Local</h3>
          <p className="text-ui-xs text-muted-foreground">Check for built-in models. No account or API key needed.</p>
        </div>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void run()}>
          {catalog === undefined && !error ? 'Check availability' : 'Refresh Local'}
        </Button>
      </div>
      {catalog === null && <p>This runtime doesn’t support built-in Local. Other providers are still available.</p>}
      {catalog && !catalog.engineAvailable && <p>Local engine missing. Use a Workstation build with the engine or choose another provider.</p>}
      {catalog?.engineAvailable && !catalog.models.length && <p>No Local models are available with the current settings.</p>}
      {catalog?.engineAvailable && catalog.models.map(model => (
        <div key={model.id} className="flex flex-wrap items-center gap-3 border-t pt-3">
          <div className="min-w-0 flex-1 break-words">
            <p className="font-medium">{model.displayName}</p>
            <p className="text-ui-xs text-muted-foreground">{model.id} · {size(model.sizeBytes)}</p>
            {model.downloaded && <p className="text-ui-xs">Downloaded and verified</p>}
          </div>
          {progress?.id === model.id ? (
            <>
              <progress aria-label="Download progress" value={progress.bytes} max={model.sizeBytes} className="w-24" />
              <span>{Math.floor(100 * progress.bytes / model.sizeBytes)}%</span>
              <Button type="button" size="sm" variant="outline" disabled={progress.stopping} onClick={() => void cancel()}>
                Cancel
              </Button>
            </>
          ) : (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(model)}>
              {model.downloaded ? (onboarding ? 'Use Local and continue' : 'Use for new chats') : 'Download'}
            </Button>
          )}
        </div>
      ))}
      {catalog?.engineAvailable && catalog.models.length > 0 && <p className="text-ui-xs text-muted-foreground">
        Download contacts the model registry. Choosing a verified model sets the default for new chats only.
        {onboarding && ' Other choices on this screen won’t be added.'}
      </p>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </section>
  );
}
