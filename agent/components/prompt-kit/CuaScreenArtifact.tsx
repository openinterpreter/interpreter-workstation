import { Monitor, PanelRightOpen } from 'lucide-react';
import { useEffect, useState, type FC } from 'react';
import { getFileUrl } from '@/ipc';
import { cn } from '@/lib/utils';
import type { ComputerUseArtifactData } from '../../../shared/types/computerUseArtifact';
import { TextShimmer } from './text-shimmer';

interface CuaScreenArtifactProps {
  artifact: ComputerUseArtifactData;
  className?: string;
}

export const CuaScreenArtifact: FC<CuaScreenArtifactProps> = ({ artifact, className }) => {
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(null);
  const [resolvedPath, setResolvedPath] = useState<string | undefined>(undefined);
  const [imageError, setImageError] = useState(false);

  const screenshotPath = artifact.latestScreenshotPath;
  const fallbackDataUrl = artifact.latestScreenshotDataUrl;

  useEffect(() => {
    if (!screenshotPath) {
      setResolvedUrl(null);
      setResolvedPath(undefined);
      setImageError(false);
      return;
    }

    let cancelled = false;
    setImageError(false);
    getFileUrl(screenshotPath)
      .then((url) => {
        if (!cancelled) {
          setResolvedUrl(url);
          setResolvedPath(screenshotPath);
        }
      })
      .catch(() => {
        if (!cancelled && resolvedPath !== screenshotPath) {
          setResolvedUrl(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [screenshotPath, resolvedPath]);

  const latestStep = artifact.steps[artifact.steps.length - 1];
  const isLoading = artifact.steps.some((step) => step.status === 'loading');
  const errorStep = [...artifact.steps].reverse().find((step) => step.status === 'error');
  const displaySrc = (screenshotPath ? resolvedUrl : null) ?? fallbackDataUrl ?? null;

  const showWindowTitle = Boolean(
    artifact.windowTitle && artifact.windowTitle.toLowerCase() !== artifact.appName.toLowerCase(),
  );

  const handleOpen = () => {
    const windowingApi = (
      window as { windowingAPI?: { openComputerUse?: (data: ComputerUseArtifactData) => unknown } }
    ).windowingAPI;
    windowingApi?.openComputerUse?.(artifact);
  };

  return (
    <button
      type="button"
      onClick={handleOpen}
      data-testid="cua-screen-artifact"
      data-app={artifact.appName}
      className={cn(
        'group block w-full max-w-[380px] overflow-hidden rounded-xl border border-border/75 bg-card text-left shadow-xs transition-all hover:border-foreground/25 hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        className,
      )}
    >
      {/* Top mini monitor bar */}
      <div className="flex h-8 items-center justify-between gap-2 border-b border-border/60 bg-muted/35 px-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Monitor className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate text-[12px] font-medium text-foreground">
            {artifact.appName}
          </span>
          {showWindowTitle ? (
            <span className="truncate text-[11px] text-muted-foreground">
              · {artifact.windowTitle}
            </span>
          ) : null}
          {isLoading ? (
            <span
              className="inline-block size-1.5 shrink-0 animate-pulse rounded-full bg-amber-400"
              aria-label="In progress"
            />
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
          {artifact.steps.length > 1 ? (
            <span className="rounded-full bg-background/80 px-1.5 py-0.5 text-[10px] font-medium tabular-nums">
              {artifact.steps.length} steps
            </span>
          ) : null}
          <PanelRightOpen className="size-3.5 opacity-60 transition-opacity group-hover:opacity-100" />
        </div>
      </div>

      {/* Screen viewport */}
      <div className="relative flex min-h-[112px] w-full items-center justify-center overflow-hidden bg-[var(--oa-n-0)]/90">
        {displaySrc && !imageError ? (
          <img
            src={displaySrc}
            alt={`${artifact.appName} screen`}
            className="max-h-[220px] w-full object-contain"
            draggable={false}
            onError={() => setImageError(true)}
          />
        ) : isLoading ? (
          <div className="flex flex-col items-center gap-1.5 px-4 py-6 text-center text-[var(--oa-text-muted)]">
            <Monitor className="size-6 animate-pulse opacity-70" />
            <span className="text-ui-xs opacity-80">
              {latestStep?.actionLabel ?? `Connecting to ${artifact.appName}`}
            </span>
          </div>
        ) : errorStep ? (
          <div className="flex flex-col items-center gap-1 px-4 py-5 text-center">
            <span className="text-ui-xs font-medium text-destructive">
              Computer Use unavailable
            </span>
            {errorStep.errorMessage ? (
              <span className="line-clamp-3 max-w-[320px] text-ui-xs leading-snug text-[var(--oa-text-muted)]">
                {errorStep.errorMessage}
              </span>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-col items-center gap-1.5 px-4 py-5 text-center text-[var(--oa-text-muted)]">
            <Monitor className="size-5 opacity-70" />
            <span className="text-ui-xs">
              {latestStep?.actionLabel ?? artifact.appName}
            </span>
          </div>
        )}
      </div>

      {/* Bottom caption bar */}
      <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-background/80 px-3 py-1.5 text-[11.5px]">
        <TextShimmer
          text={latestStep?.actionLabel ?? `Operated ${artifact.appName}`}
          active={isLoading}
          className="min-w-0 truncate text-muted-foreground"
        />
        <span className="shrink-0 text-[10.5px] font-medium text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100">
          Open
        </span>
      </div>
    </button>
  );
};
