import { useCallback, useEffect, useState, type ComponentType } from 'react';
import {
  Bell,
  Blocks,
  Check,
  Chrome,
  FileText,
  Layout,
  Puzzle,
  Shield,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  ChangelogCategory,
  ChangelogHighlightAction,
  ChangelogIconName,
  ChangelogRelease,
} from '../../shared/changelog';
import { quickActions, whatsNew } from '@/ipc';
import { useLayoutActions } from '@/hooks/useLayout';
import { WHATS_NEW_OPEN_EVENT } from '@/utils/feedback';
import { Button } from './ui/button';

const ICON_MAP: Record<ChangelogIconName, ComponentType<{ className?: string }>> = {
  sparkles: Sparkles,
  layout: Layout,
  chrome: Chrome,
  shield: Shield,
  puzzle: Puzzle,
  blocks: Blocks,
  bell: Bell,
  'file-text': FileText,
};

const CATEGORY_LABELS: Record<ChangelogCategory, string> = {
  feature: 'New',
  improvement: 'Improved',
  fix: 'Fix',
};

interface WhatsNewModalProps {
  firstRunSession: boolean;
  isOnboarding: boolean | null;
}

export function WhatsNewModal({ firstRunSession, isOnboarding }: WhatsNewModalProps) {
  const { openSettings, openPlugins, openSeededAgentTab } = useLayoutActions();
  const [open, setOpen] = useState(false);
  const [releases, setReleases] = useState<ChangelogRelease[]>([]);
  const [latestVersion, setLatestVersion] = useState<string>('');
  const [manualView, setManualView] = useState(false);

  const markSeenUpToLatest = useCallback(async (versionToMark: string) => {
    if (!versionToMark) return;
    try {
      await whatsNew.markSeen?.(versionToMark);
    } catch {
      // Ignore best-effort persistence errors on dismiss.
    }
  }, []);

  const closeModal = useCallback(() => {
    setOpen(false);
    setManualView(false);
    if (latestVersion) {
      void markSeenUpToLatest(latestVersion);
    }
  }, [latestVersion, markSeenUpToLatest]);

  useEffect(() => {
    if (isOnboarding === null || isOnboarding === true) {
      return;
    }

    let cancelled = false;
    void whatsNew
      .getState?.()
      .then((state) => {
        if (cancelled || !state) return;
        setLatestVersion(state.currentVersion);
        if (firstRunSession) {
          // First-time installers should never see upgrade banners right after onboarding.
          void markSeenUpToLatest(state.currentVersion);
          return;
        }
        if (state.unseenReleases.length > 0) {
          setReleases(state.unseenReleases);
          setManualView(false);
          setOpen(true);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [firstRunSession, isOnboarding, markSeenUpToLatest]);

  const openFullChangelog = useCallback(() => {
    void whatsNew
      .getState?.()
      .then((state) => {
        if (!state) return;
        setLatestVersion(state.currentVersion);
        setReleases(state.allReleases);
        setManualView(true);
        setOpen(true);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const onCustomOpen = () => {
      openFullChangelog();
    };
    window.addEventListener(WHATS_NEW_OPEN_EVENT, onCustomOpen);
    const unsubscribeMenu =
      typeof quickActions.onOpenWhatsNew === 'function'
        ? quickActions.onOpenWhatsNew(openFullChangelog)
        : undefined;
    return () => {
      window.removeEventListener(WHATS_NEW_OPEN_EVENT, onCustomOpen);
      unsubscribeMenu?.();
    };
  }, [openFullChangelog]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeModal, open]);

  const handleAction = useCallback(
    (action: ChangelogHighlightAction) => {
      closeModal();
      if (action.kind === 'open-settings') {
        openSettings(undefined, action.settingsSection);
        return;
      }
      if (action.kind === 'open-plugins') {
        openPlugins();
        return;
      }
      if (action.kind === 'try-prompt') {
        openSeededAgentTab(action.prompt);
      }
    },
    [closeModal, openPlugins, openSeededAgentTab, openSettings],
  );

  if (!open || releases.length === 0) {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label={manualView ? 'Desktop Changelog' : "What's New"}
      data-testid="whats-new-modal"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closeModal();
        }
      }}
    >
      <div
        className="flex max-h-[min(80vh,620px)] w-full max-w-[540px] flex-col overflow-hidden rounded-[20px] bg-popover text-popover-foreground shadow-2xl"
        style={{ border: 'var(--border-width) solid var(--border)' }}
      >
        <div
          className="flex items-center justify-between gap-3 px-5 py-4"
          style={{ borderBottom: 'var(--border-width) solid var(--border)' }}
        >
          <div>
            <h2 className="text-[16px] font-semibold tracking-tight text-foreground">
              {manualView ? 'Desktop Changelog' : "What's New in Interpreter"}
            </h2>
            <p className="text-ui-xs text-muted-foreground">
              {manualView
                ? `Current version ${latestVersion}`
                : releases.length === 1
                  ? `Updated to ${releases[0].version}`
                  : `${releases.length} updates since your previous version`}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close What's New"
            onClick={closeModal}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {releases.map((release) => (
            <section key={release.version} className="space-y-3">
              <div className="flex items-baseline justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="rounded-md border border-border bg-secondary/40 px-2 py-0.5 font-mono text-[11px] font-medium text-foreground">
                    v{release.version}
                  </span>
                  <h3 className="text-ui-sm font-semibold text-foreground">{release.title}</h3>
                </div>
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                  {release.date}
                </span>
              </div>
              <p className="text-ui-xs leading-5 text-muted-foreground">{release.summary}</p>

              <div className="space-y-2">
                {release.highlights.map((item) => {
                  const IconComponent = item.icon ? ICON_MAP[item.icon] : Sparkles;
                  return (
                    <div
                      key={item.id}
                      className="flex items-start gap-3 rounded-[12px] border border-border/70 bg-secondary/20 px-3.5 py-2.5"
                    >
                      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] border border-border/70 bg-background text-muted-foreground">
                        <IconComponent className="h-3.5 w-3.5" aria-hidden="true" />
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-ui-sm font-medium text-foreground">
                            {item.title}
                          </span>
                          <span className="rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {CATEGORY_LABELS[item.category]}
                          </span>
                        </div>
                        <p className="text-ui-xs leading-5 text-muted-foreground">
                          {item.description}
                        </p>
                        {item.action ? (
                          <div className="pt-1">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 px-2.5 text-[11px]"
                              onClick={() => handleAction(item.action!)}
                            >
                              {item.action.label}
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>

        <div
          className="flex items-center justify-end gap-2 px-5 py-3"
          style={{ borderTop: 'var(--border-width) solid var(--border)' }}
        >
          <Button type="button" size="sm" onClick={closeModal}>
            <Check className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Got it
          </Button>
        </div>
      </div>
    </div>
  );
}
