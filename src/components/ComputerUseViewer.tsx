import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, FolderOpen, Monitor, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import type { ComputerUseArtifactData, ComputerUseStep } from '../../shared/types/computerUseArtifact';
import { getFileUrl, showItemInFolder } from '@/ipc';
import { canUseHostNativeFileManager } from '../remote/workstationConnection';
import { EditorContentSurface, EditorShell, EditorToolbar } from './EditorShell';
import { Button } from './ui/button';
import { cn } from '@/lib/utils';

interface ComputerUseViewerProps {
  artifact: ComputerUseArtifactData;
}

function findFallbackScreenshotForStep(
  artifact: ComputerUseArtifactData,
  stepIndex: number,
): { screenshotPath?: string; screenshotDataUrl?: string } {
  const activeStep = artifact.steps[stepIndex];
  if (activeStep?.screenshotDataUrl || activeStep?.screenshotPath) {
    return {
      screenshotPath: activeStep.screenshotPath,
      screenshotDataUrl: activeStep.screenshotDataUrl,
    };
  }

  for (let i = Math.min(stepIndex, artifact.steps.length - 1); i >= 0; i -= 1) {
    const step = artifact.steps[i];
    if (step?.screenshotDataUrl || step?.screenshotPath) {
      return {
        screenshotPath: step.screenshotPath,
        screenshotDataUrl: step.screenshotDataUrl,
      };
    }
  }

  return {
    screenshotPath: artifact.latestScreenshotPath,
    screenshotDataUrl: artifact.latestScreenshotDataUrl,
  };
}

function StepStatusDot({ status }: { status: ComputerUseStep['status'] }) {
  return (
    <span
      className={cn(
        'inline-block size-1.5 shrink-0 rounded-full',
        status === 'loading' && 'animate-pulse bg-amber-400',
        status === 'error' && 'bg-destructive',
        status === 'complete' && 'bg-emerald-500',
      )}
    />
  );
}

export function ComputerUseViewer({ artifact }: ComputerUseViewerProps) {
  const [selectedStepIndex, setSelectedStepIndex] = useState<number>(() => (
    Math.max(0, Math.min(artifact.activeStepIndex, artifact.steps.length - 1))
  ));
  const [scale, setScale] = useState(1);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [resolvedFileUrl, setResolvedFileUrl] = useState<string | null>(null);
  const [imageLoadError, setImageLoadError] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const lastStepCountRef = useRef(artifact.steps.length);

  // Follow newly arriving live steps automatically when tailing.
  useEffect(() => {
    const prevCount = lastStepCountRef.current;
    const nextCount = artifact.steps.length;
    if (nextCount > prevCount) {
      const wasAtTail = selectedStepIndex >= prevCount - 1;
      if (wasAtTail) {
        setSelectedStepIndex(Math.max(0, nextCount - 1));
      }
    } else if (selectedStepIndex >= nextCount) {
      setSelectedStepIndex(Math.max(0, nextCount - 1));
    }
    lastStepCountRef.current = nextCount;
  }, [artifact.steps.length, selectedStepIndex]);

  const activeStep = artifact.steps[selectedStepIndex] ?? artifact.steps[artifact.steps.length - 1];
  const screenshotSource = useMemo(
    () => findFallbackScreenshotForStep(artifact, selectedStepIndex),
    [artifact, selectedStepIndex],
  );

  useEffect(() => {
    const filePath = screenshotSource.screenshotPath;
    if (!filePath) {
      setResolvedFileUrl(null);
      return;
    }

    let cancelled = false;
    setImageLoadError(false);
    getFileUrl(filePath)
      .then((url) => {
        if (!cancelled) {
          setResolvedFileUrl(url);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResolvedFileUrl(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [screenshotSource.screenshotPath]);

  const displayImageSrc = resolvedFileUrl ?? screenshotSource.screenshotDataUrl ?? null;
  const effectiveWindowTitle = activeStep?.windowTitle ?? artifact.windowTitle;
  const showWindowTitle = Boolean(
    effectiveWindowTitle && effectiveWindowTitle.toLowerCase() !== artifact.appName.toLowerCase(),
  );
  const canRevealFile = Boolean(screenshotSource.screenshotPath && canUseHostNativeFileManager());

  const handleWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const delta = -e.deltaY;
    const factor = delta > 0 ? 1.1 : 0.9;
    setScale((prev) => {
      const next = Math.min(Math.max(0.25, prev * factor), 8);
      if (next <= 1) setPosition({ x: 0, y: 0 });
      return next;
    });
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    if (scale > 1) {
      setIsDragging(true);
      setDragStart({ x: e.clientX - position.x, y: e.clientY - position.y });
    }
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (isDragging && scale > 1) {
      setPosition({
        x: e.clientX - dragStart.x,
        y: e.clientY - dragStart.y,
      });
    }
  };

  const stopDragging = () => setIsDragging(false);

  const zoomOut = () => {
    setScale((prev) => {
      const next = Math.max(prev / 1.2, 0.25);
      if (next <= 1) setPosition({ x: 0, y: 0 });
      return next;
    });
  };

  const zoomIn = () => setScale((prev) => Math.min(prev * 1.2, 8));
  const resetZoom = () => {
    setScale(1);
    setPosition({ x: 0, y: 0 });
  };

  return (
    <EditorShell>
      <EditorToolbar>
        <div className="flex w-full min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Monitor className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate text-[12px] font-medium text-foreground">{artifact.appName}</span>
            {showWindowTitle ? (
              <span className="truncate text-[11px] text-muted-foreground">· {effectiveWindowTitle}</span>
            ) : null}
            {artifact.steps.length > 1 ? (
              <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                Step {selectedStepIndex + 1} / {artifact.steps.length}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Button onClick={zoomOut} variant="ghost" size="xs" title="Zoom out" aria-label="Zoom out">
              <ZoomOut className="size-3.5" />
            </Button>
            <span className="min-w-[2.75rem] text-center text-[11px] text-muted-foreground tabular-nums">
              {Math.round(scale * 100)}%
            </span>
            <Button onClick={zoomIn} variant="ghost" size="xs" title="Zoom in" aria-label="Zoom in">
              <ZoomIn className="size-3.5" />
            </Button>
            <Button onClick={resetZoom} variant="ghost" size="xs" title="Reset zoom" aria-label="Reset zoom">
              <RotateCcw className="size-3" />
            </Button>
            {canRevealFile && screenshotSource.screenshotPath ? (
              <Button
                onClick={() => showItemInFolder(screenshotSource.screenshotPath!)}
                variant="ghost"
                size="xs"
                title="Reveal screenshot file"
              >
                <FolderOpen className="size-3.5" />
              </Button>
            ) : null}
          </div>
        </div>
      </EditorToolbar>

      <EditorContentSurface scroll={false} className="flex flex-col overflow-hidden p-0">
        <div
          className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[var(--oa-n-0)]/90 p-3"
          data-testid="computer-use-viewer-canvas"
          onWheel={handleWheel}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={stopDragging}
          onMouseLeave={stopDragging}
        >
          {displayImageSrc && !imageLoadError ? (
            <img
              src={displayImageSrc}
              alt={`${artifact.appName} screenshot`}
              className="max-h-full max-w-full rounded-md object-contain shadow-md select-none"
              style={{
                transform: `scale(${scale}) translate(${position.x / scale}px, ${position.y / scale}px)`,
                transformOrigin: 'center center',
                cursor: scale > 1 ? (isDragging ? 'grabbing' : 'grab') : 'default',
              }}
              draggable={false}
              onError={() => setImageLoadError(true)}
            />
          ) : (
            <div className="flex max-w-sm flex-col items-center gap-2 text-center text-muted-foreground">
              <Monitor className="size-8 opacity-60" />
              <div className="text-[12px] font-medium text-foreground/85">
                {activeStep?.status === 'error'
                  ? 'Computer Use encountered an error'
                  : activeStep?.status === 'loading'
                    ? activeStep.actionLabel
                    : 'No screenshot captured for this step'}
              </div>
              {activeStep?.errorMessage ? (
                <p className="text-[11px] leading-relaxed text-destructive/90">{activeStep.errorMessage}</p>
              ) : null}
            </div>
          )}
        </div>

        {artifact.steps.length > 1 ? (
          <div
            className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-t border-border/60 bg-background/85 px-3 py-2"
            data-testid="computer-use-step-timeline"
          >
            {artifact.steps.map((step, index) => {
              const isSelected = index === selectedStepIndex;
              return (
                <button
                  key={step.toolCallId}
                  type="button"
                  onClick={() => setSelectedStepIndex(index)}
                  className={cn(
                    'inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors',
                    isSelected
                      ? 'border-foreground/25 bg-accent text-foreground font-medium'
                      : 'border-border/60 bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                  )}
                >
                  <StepStatusDot status={step.status} />
                  <span className="tabular-nums opacity-60">{index + 1}.</span>
                  <span className="max-w-[160px] truncate">{step.actionLabel}</span>
                </button>
              );
            })}
          </div>
        ) : null}

        {activeStep ? (
          <div className="shrink-0 border-t border-border/60 bg-background/95 text-[11px]">
            <button
              type="button"
              onClick={() => setDetailsOpen((open) => !open)}
              className="flex w-full items-center justify-between px-3 py-1.5 text-left text-muted-foreground transition-colors hover:text-foreground"
              data-testid="computer-use-action-details-toggle"
            >
              <span className="flex items-center gap-1.5 font-medium">
                {detailsOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                <span>Action details · {activeStep.actionLabel}</span>
              </span>
              <span className="font-mono text-[10px] opacity-70">{activeStep.toolName}</span>
            </button>

            {detailsOpen ? (
              <div className="max-h-44 space-y-2 overflow-y-auto border-t border-border/40 bg-muted/30 px-3 py-2 font-mono text-[11px] text-foreground/85">
                {activeStep.argsSummary ? (
                  <div>
                    <div className="mb-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">Arguments</div>
                    <pre className="whitespace-pre-wrap break-words text-[10.5px]">{activeStep.argsSummary}</pre>
                  </div>
                ) : null}
                {activeStep.errorMessage ? (
                  <div>
                    <div className="mb-0.5 text-[10px] uppercase tracking-wide text-destructive">Error</div>
                    <pre className="whitespace-pre-wrap break-words text-[10.5px] text-destructive">{activeStep.errorMessage}</pre>
                  </div>
                ) : activeStep.outputText ? (
                  <div>
                    <div className="mb-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">Output</div>
                    <pre className="whitespace-pre-wrap break-words text-[10.5px]">{activeStep.outputText}</pre>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </EditorContentSurface>
    </EditorShell>
  );
}
