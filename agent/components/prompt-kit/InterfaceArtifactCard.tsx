import { LayoutGrid, Maximize2 } from 'lucide-react';
import type { FC } from 'react';
import { cn } from '@/lib/utils';
import { windowingAPI } from '../../../src/api/windowingAPI';
import type { InterfaceArtifactData } from './interfaceArtifact';
import { TextShimmer } from './text-shimmer';

interface InterfaceArtifactCardProps {
  artifact: InterfaceArtifactData;
  className?: string;
}

type InterfaceWindowingApi = {
  openInterface?: (
    projectPath: string,
    label?: string,
    options?: { fullscreen?: boolean },
  ) => unknown;
};

export const InterfaceArtifactCard: FC<InterfaceArtifactCardProps> = ({ artifact, className }) => {
  const canOpen = Boolean(artifact.projectPath && !artifact.isError);

  const handleOpenFullscreen = () => {
    if (!artifact.projectPath) return;
    const api = (window as { windowingAPI?: InterfaceWindowingApi }).windowingAPI;
    if (typeof api?.openInterface === 'function') {
      api.openInterface(artifact.projectPath, artifact.label, { fullscreen: true });
      return;
    }
    windowingAPI.openInterface(artifact.projectPath, artifact.label, { fullscreen: true });
  };

  return (
    <button
      type="button"
      onClick={handleOpenFullscreen}
      disabled={!canOpen}
      data-testid="interface-artifact-card"
      data-interface-path={artifact.projectPath || undefined}
      aria-label={`Open ${artifact.label} interface fullscreen`}
      className={cn(
        'group relative flex w-[250px] flex-col overflow-hidden rounded-[14px] text-left transition-all',
        'bg-[var(--oa-surface-center,var(--card))] text-foreground shadow-2xs',
        canOpen
          ? 'cursor-pointer hover:-translate-y-0.5 hover:bg-foreground/[0.03] hover:shadow-sm'
          : 'cursor-default opacity-80',
        className,
      )}
      style={{
        border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border, var(--border)) 82%, transparent)',
      }}
    >
      {/* Miniature interface layout preview */}
      <div
        className="relative h-[112px] w-full overflow-hidden p-2.5"
        style={{
          background:
            'linear-gradient(180deg, color-mix(in srgb, var(--foreground) 4%, var(--background)) 0%, color-mix(in srgb, var(--foreground) 2%, var(--background)) 100%)',
          borderBottom:
            'var(--border-width) solid color-mix(in srgb, var(--oa-border, var(--border)) 64%, transparent)',
        }}
      >
        <div
          className="flex h-full w-full flex-col gap-1.5 rounded-[10px] p-2"
          style={{
            border: 'var(--border-width) solid color-mix(in srgb, var(--foreground) 10%, transparent)',
            background: 'color-mix(in srgb, var(--background) 86%, transparent)',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <span className="size-1.5 rounded-full bg-foreground/25" />
              <div className="h-1.5 w-14 rounded-full bg-foreground/20" />
            </div>
            <span className="inline-flex size-4 items-center justify-center rounded-full bg-foreground/[0.06] text-muted-foreground transition-colors group-hover:text-foreground">
              <Maximize2 className="size-2.5" />
            </span>
          </div>
          <div className="grid flex-1 grid-cols-2 gap-1.5">
            <div className="rounded-[6px] bg-foreground/[0.06]" />
            <div className="rounded-[6px] bg-foreground/[0.06]" />
            <div className="col-span-2 rounded-[6px] bg-foreground/[0.045]" />
          </div>
        </div>
      </div>

      {/* Metadata footer */}
      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex size-6 shrink-0 items-center justify-center rounded-[7px] bg-foreground/[0.06] text-foreground/80">
            <LayoutGrid className="size-3.5" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-[12px] font-medium leading-4 text-foreground">
              {artifact.isLoading ? (
                <TextShimmer text={artifact.label} className="text-[12px] font-medium" />
              ) : (
                artifact.label
              )}
            </div>
            <div className="truncate text-[11px] leading-3.5 text-muted-foreground">
              {artifact.isError
                ? 'Interface failed'
                : artifact.isLoading
                  ? 'Building interface…'
                  : 'Interface · Open fullscreen'}
            </div>
          </div>
        </div>
      </div>
    </button>
  );
};
