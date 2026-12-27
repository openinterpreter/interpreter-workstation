import { useTranslation } from 'react-i18next';
import { localModelRows, localPresentation } from '../utils/nativeLocalPresentation';
import { useLayoutEffect, useRef, useState } from 'react';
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
  onFirstLocalSelection?: (message: string) => void;
  onSelected: (profileId: string) => void | Promise<void>;
  onBusy?: (busy: boolean) => void;
};

type Task = { auto?: boolean; attempt?: Attempt; unsubscribe?: () => void };
type Attempt = LocalAcquire & { cancelling?: Promise<boolean> };

function size(bytes: number) {
  const exact = bytes.toLocaleString() + ' bytes';
  if (bytes < 1e6) return exact;
  const gb = bytes >= 1e9;
  return (bytes / (gb ? 1e9 : 1e6)).toLocaleString(undefined, { maximumFractionDigits: gb ? 1 : 0 })
    + (gb ? ' GB' : ' MB');
}

export function NativeLocalModels(props: Props) {
  const ipc = getNativeLocal();
  return ipc ? <LocalPicker {...props} ipc={ipc} /> : null;
}

function LocalPicker({ ipc, onboarding, onFirstLocalSelection, onSelected, onBusy }: Props & { ipc: NativeLocalIpc }) {
  const { t } = useTranslation();
  const [catalog, setCatalog] = useState<LocalCatalog | null>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ id: string; bytes: number; stopping?: boolean }>();
  const current = useRef<Task | null>(null);

  const canSelect = !!onboarding && !!onFirstLocalSelection;
  useLayoutEffect(() => () => {
    if (current.current) current.current.auto = false;
  }, [onFirstLocalSelection, onboarding]);

  useLayoutEffect(() => () => {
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
    task.auto = false;
    setProgress(previous => previous && { ...previous, stopping: true });
    attempt.cancelling = ipc.cancel({ downloadId: attempt.downloadId })
      .then(result => result.cancelled === true, () => false);
    const accepted = await attempt.cancelling;
    if (current.current !== task || task.attempt !== attempt) return;
    if (accepted) {
      setNotice(t('local.stopping'));
    } else {
      attempt.cancelling = undefined;
      setProgress(previous => previous && { ...previous, stopping: false });
      setNotice(t('local.notStopped'));
    }
  }

  async function run(model?: LocalModel) {
    if (current.current) return;
    const task: Task = { auto: canSelect };
    current.current = task;
    setBusy(true);
    onBusy?.(true);
    setError('');
    setNotice(model?.downloaded ? t('local.checkingSaved') : t('local.checking'));
    let failure: string = t('local.checkFail');
    try {
      if (model && !model.downloaded) {
        failure = t('local.verifyFail');
        const attempt: Attempt = { model: model.id, downloadId: crypto.randomUUID() };
        setProgress({ id: model.id, bytes: 0 });
        setNotice(t('local.downloading'));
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
          if (await attempt.cancelling) failure = t('local.cancelled');
          throw new Error();
        } finally {
          task.unsubscribe();
          task.unsubscribe = undefined;
          task.attempt = undefined;
        }
        if (current.current !== task) return;
        setProgress(undefined);
        setNotice(t('local.verifying'));
      }

      const next = await withSetupTimeout(ipc.list());
      if (current.current !== task) return;
      setCatalog(next);
      setNotice('');
      if (!next?.engineAvailable || !model) return;
      const verified = next.models.find(item => item.id === model.id && item.sizeBytes === model.sizeBytes && item.downloaded);
      if (!verified) throw new Error();
      const acquired = !model.downloaded;
      if (acquired && !task.auto) {
        setNotice(t('local.choose'));
        return;
      }

      failure = t('local.saveFail');
      const profile = nativeLocalProfile(verified);
      const { profiles, defaultProfileId, fastProfileId, retiredSelections } = await withSetupTimeout(getProfiles());
      if (current.current !== task) return;
      if (acquired && (!task.auto || profiles.length || defaultProfileId || fastProfileId || retiredSelections)) {
        setNotice(t('local.choose'));
        return;
      }
      const existing = profiles.find(p => p.id === profile.id);
      if (existing && !matchesNativeLocal(existing, existing.id)) throw new Error();
      if (!existing || defaultProfileId !== profile.id) {
        const result = await withSetupTimeout(providers.saveSetupSelection({
          ...(acquired && { firstLocalDownload: true }),
          profiles: [profile], defaultProfileId: profile.id, previousDefaultId: defaultProfileId ?? null,
          existingIds: profiles.map(p => p.id),
        }));
        if (current.current !== task) return;
        if (result !== 'saved') throw new Error();
      }
      if (acquired) {
        const saved = await withSetupTimeout(getProfiles());
        if (current.current !== task) return;
        if (!task.auto || saved.defaultProfileId !== profile.id
          || !saved.profiles.some(p => p.id === profile.id && matchesNativeLocal(p, p.id))) throw new Error();
      }
      const announcement = t('local.selected', { name: localPresentation(verified).name });
      setNotice(announcement);
      if (acquired) onFirstLocalSelection?.(announcement);
      await onSelected(profile.id);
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
          <p className="text-ui-xs text-muted-foreground">{t('local.intro')}</p>
        </div>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void run()}>
          {catalog === undefined && !error ? t('local.check') : t('local.refresh')}
        </Button>
      </div>
      {catalog === null && <p>{t('local.unsupported')}</p>}
      {catalog && !catalog.engineAvailable && <p>{t('local.missingEngine')}</p>}
      {catalog?.engineAvailable && !catalog.models.length && <p>{t('local.empty')}</p>}
      {catalog?.engineAvailable && localModelRows(catalog.models).map(({ model, community, recommended }) => {
        const { name, publisher } = localPresentation(model);
        return (
          <div key={model.id} className="flex flex-wrap items-center gap-3 border-t pt-3">
            <div className="min-w-0 flex-1 break-words">
              <p className="font-medium">{name} · {size(model.sizeBytes)}</p>
              {recommended && <p className="text-ui-xs font-medium">
                {community ? t('local.recommended') : t('local.basicChat')}
              </p>}
              {publisher && <p className="text-ui-xs">
                {community ? t('local.communityGGUF') : t('local.publisher', { publisher })}
              </p>}
              <details className="text-ui-xs text-muted-foreground">
                <summary className="cursor-pointer">{t('local.details')}</summary>
                {model.id}{model.sizeBytes >= 1e6 && (' · ' + model.sizeBytes.toLocaleString() + ' bytes')}
              </details>
              {model.downloaded && <p className="text-ui-xs">{t('local.verified')}</p>}
            </div>
            {progress?.id === model.id ? (
              <>
                <progress aria-label={t('local.progress')} value={progress.bytes} max={model.sizeBytes} className="w-24" />
                <span>{Math.floor(100 * progress.bytes / model.sizeBytes)}%</span>
                <Button type="button" size="sm" variant="outline" disabled={progress.stopping} onClick={() => void cancel()}>
                  {t('common.cancel')}
                </Button>
              </>
            ) : (
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(model)}>
                {model.downloaded ? (onboarding ? t('local.continue') : t('local.use')) : canSelect ? t('local.acquire') : t('local.download')}
              </Button>
            )}
          </div>
        );
      })}
      {catalog?.engineAvailable && catalog.models.length > 0 && <p className="text-ui-xs text-muted-foreground">
        {t('local.registry')}
        {onboarding && t('local.exclusive')}
      </p>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </section>
  );
}
