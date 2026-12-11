/**
 * WorkspaceChoiceScreen
 *
 * Pick the workspace Interpreter will open on startup.
 * Users can start with the sample workspace or point the app at any folder on disk.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, Circle, FileText, FolderOpen } from 'lucide-react';

import { cn } from '@/lib/utils';
import { workspace as workspaceIpc, openFolderDialog, pathBasename } from '@/ipc';
import { usePressState } from '../../ui/usePressState';
import { OnboardingHeading, OnboardingScreenShell } from '../components/OnboardingScreenShell';
import { useOnboarding } from '../OnboardingContext';

interface WorkspaceChoiceScreenProps {
  onFinish: () => void;
  align?: 'center' | 'top';
}

type Choice =
  | { kind: 'sample' }
  | { kind: 'folder'; path: string };

export function WorkspaceChoiceScreen({
  onFinish,
  align = 'top',
}: WorkspaceChoiceScreenProps) {
  "use no memo";

  const { t } = useTranslation();
  const { currentStep, setFooterConfig } = useOnboarding();
  const stepRef = useRef(currentStep);
  const isSubmittingRef = useRef(false);
  const [selectedChoice, setSelectedChoice] = useState<Choice>({ kind: 'sample' });
  const [pickedFolderPath, setPickedFolderPath] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handlePickFolder = useCallback(async () => {
    if (isSubmittingRef.current) {
      return;
    }

    const result = await openFolderDialog();
    if (result.canceled || result.filePaths.length === 0) {
      return;
    }

    const workspacePath = result.filePaths[0];
    setPickedFolderPath(workspacePath);
    setSelectedChoice({ kind: 'folder', path: workspacePath });
  }, []);

  const commitChoice = useCallback(async () => {
    if (isSubmittingRef.current) {
      return;
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    try {
      if (selectedChoice.kind === 'sample') {
        const result = await workspaceIpc.createSample();
        if (!result.success) {
          return;
        }
      } else {
        const result = await workspaceIpc.set({ workspacePath: selectedChoice.path });
        if (!result.success) {
          return;
        }
      }
    } catch (error) {
      console.error('[WorkspaceChoiceScreen] Failed to set workspace:', error);
      return;
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }

    onFinish();
  }, [onFinish, selectedChoice]);
  const continueLabel = t('onboarding.nav.continue', 'Continue');

  useEffect(() => {
    setFooterConfig({
      step: stepRef.current,
      continueLabel,
      continueDisabled: isSubmitting,
      continueLoading: isSubmitting,
      continueAction: () => {
        void commitChoice();
      },
    });
  }, [commitChoice, continueLabel, isSubmitting, setFooterConfig]);

  const pickedFolderName = pickedFolderPath
    ? pathBasename(pickedFolderPath) || pickedFolderPath
    : null;

  return (
    <OnboardingScreenShell
      size="medium"
      align={align}
      className={align === 'center' ? 'overflow-auto py-4 sm:py-6' : 'overflow-auto py-8 sm:py-10'}
      contentClassName="max-w-[640px]"
    >
      <div className="space-y-6">
        <OnboardingHeading
          title={t('onboarding.workspaceChoice.title')}
          description={t('onboarding.workspaceChoice.description')}
          className="space-y-3"
          descriptionClassName="max-w-[34rem]"
        />

        <div className="space-y-4" role="radiogroup" aria-label={t('onboarding.workspaceChoice.groupLabel')}>
          <WorkspaceChoiceCard
            icon={<FileText className="size-4" />}
            title={t('onboarding.workspaceChoice.sampleTitle')}
            description={t('onboarding.workspaceChoice.sampleDescription')}
            badge={t('onboarding.workspaceChoice.sampleBadge')}
            selected={selectedChoice.kind === 'sample'}
            disabled={isSubmitting}
            onClick={() => setSelectedChoice({ kind: 'sample' })}
          />

          <WorkspaceChoiceCard
            icon={<FolderOpen className="size-4" />}
            title={pickedFolderName || t('onboarding.workspaceChoice.openFolderTitle')}
            description={pickedFolderPath || t('onboarding.workspaceChoice.openFolderDescription')}
            badge={pickedFolderPath
              ? t('onboarding.workspaceChoice.openFolderSelectedBadge')
              : t('onboarding.workspaceChoice.openFolderBadge')}
            selected={selectedChoice.kind === 'folder'}
            disabled={isSubmitting}
            onClick={() => {
              void handlePickFolder();
            }}
          />
        </div>
      </div>
    </OnboardingScreenShell>
  );
}

function WorkspaceChoiceCard({
  icon,
  title,
  description,
  badge,
  selected,
  disabled = false,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  badge?: string;
  selected: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const { pressed, pressProps } = usePressState<HTMLButtonElement>(false);

  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      onClick={onClick}
      data-pressed={pressed ? 'true' : undefined}
      onPointerDown={pressProps.onPointerDown}
      onPointerUp={pressProps.onPointerUp}
      onPointerLeave={pressProps.onPointerLeave}
      onPointerCancel={pressProps.onPointerCancel}
      onKeyDown={pressProps.onKeyDown}
      onKeyUp={pressProps.onKeyUp}
      onBlur={pressProps.onBlur}
      className={cn(
        'flex w-full items-start gap-3 rounded-[16px] border-solid px-4 py-3.5 text-left transition-[background-color,border-color,box-shadow,transform] duration-[180ms] ease-[cubic-bezier(0.22,1,0.36,1)] transform-gpu data-[pressed=true]:scale-[0.985] disabled:opacity-60 [border-width:var(--border-width)] motion-reduce:transform-none motion-reduce:duration-0',
        selected
          ? 'border-[color-mix(in_oklch,var(--oa-text-strong)_18%,var(--oa-border)_82%)] bg-[color-mix(in_oklch,var(--oa-bg-input)_72%,var(--oa-bg-subtle)_28%)] shadow-[0_12px_28px_-24px_var(--shadow-color)]'
          : 'border-[color-mix(in_oklch,var(--oa-border)_70%,transparent)] bg-[color-mix(in_oklch,var(--oa-bg-app)_94%,var(--oa-bg-subtle)_6%)] shadow-[0_8px_24px_-28px_var(--shadow-color)] hover:border-[var(--oa-border-strong)] hover:bg-[var(--oa-bg-hover)]',
      )}
    >
      <div
        className={cn(
          'mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-[12px] transition-colors duration-150',
          selected
            ? 'bg-[color-mix(in_oklch,var(--oa-bg-subtle)_72%,transparent)] text-[var(--oa-text-strong)]'
            : 'bg-[color-mix(in_oklch,var(--oa-bg-subtle)_38%,transparent)] text-[var(--oa-text-muted)]',
        )}
      >
        {icon}
      </div>

      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="truncate text-[14px] font-medium leading-6 text-[var(--oa-text-strong)]">
            {title}
          </div>
          {badge && (
            <span
              className={cn(
                'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
                selected
                  ? 'bg-[color-mix(in_oklch,var(--oa-bg-subtle)_82%,transparent)] text-[var(--oa-text-strong)]'
                  : 'bg-[color-mix(in_oklch,var(--oa-bg-subtle)_58%,transparent)] text-[var(--oa-text-muted)]',
              )}
            >
              {badge}
            </span>
          )}
        </div>
        <p className="truncate text-[13px] leading-5 text-[var(--oa-text-muted)]">
          {description}
        </p>
      </div>

      <div className="mt-1 shrink-0" aria-hidden="true">
        {selected ? (
          <CheckCircle2 className="size-4 text-[var(--oa-text-strong)]" />
        ) : (
          <Circle className="size-4 text-[var(--oa-text-faint)]" />
        )}
      </div>
    </button>
  );
}
