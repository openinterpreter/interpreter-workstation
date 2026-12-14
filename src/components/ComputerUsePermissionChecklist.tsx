import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Monitor, MousePointer2, RefreshCw, RotateCcw } from 'lucide-react';
import type { UseComputerUsePermissionsResult } from '../hooks/useComputerUsePermissions';
import type { OverlayPermissionStatusPayload } from '../ipc';
import { cn } from '../lib/utils';
import { Button } from './ui/button';

type ScreenRecordingStatus = OverlayPermissionStatusPayload['screenRecordingStatus'];

function formatScreenRecordingStatus(
  status: ScreenRecordingStatus | undefined,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  switch (status) {
    case 'granted':
      return t('onboarding.overlayPermissions.statusGranted', 'Granted');
    case 'denied':
      return t('onboarding.overlayPermissions.statusDenied', 'Denied');
    case 'restricted':
      return t('onboarding.overlayPermissions.statusRestricted', 'Restricted');
    default:
      return t('onboarding.overlayPermissions.statusNotGranted', 'Not granted');
  }
}

function PermissionCheckRow({
  stepLabel,
  icon,
  title,
  description,
  statusText,
  granted,
  actionLabel,
  activeLabel,
  active,
  disabled,
  showActionButton,
  onAction,
  testId,
}: {
  stepLabel?: string;
  icon: ReactNode;
  title: string;
  description: string;
  statusText: string;
  granted: boolean;
  actionLabel?: string;
  activeLabel?: string;
  active?: boolean;
  disabled?: boolean;
  showActionButton: boolean;
  onAction?: () => void;
  testId?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0 text-left">
      <div className="flex min-w-0 items-start gap-3">
        <div
          className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px]"
          style={{
            border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 58%, transparent)',
            backgroundColor: 'color-mix(in srgb, var(--oa-bg-app) 75%, var(--oa-bg-subtle) 25%)',
          }}
        >
          {icon}
        </div>
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            {stepLabel ? (
              <span className="text-[10px] font-medium uppercase tracking-wider text-[var(--oa-text-muted)]">
                {stepLabel}
              </span>
            ) : null}
            <h3 className="text-ui-sm font-medium leading-5 text-[var(--oa-text-strong,var(--foreground))]">
              {title}
            </h3>
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                granted
                  ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                  : 'bg-muted/60 text-[var(--oa-text-muted)]',
              )}
            >
              {granted ? <Check className="h-3 w-3" aria-hidden="true" /> : null}
              {statusText}
            </span>
          </div>
          <p className="text-ui-xs leading-5 text-[var(--oa-text-muted)]">
            {description}
          </p>
        </div>
      </div>

      {showActionButton && onAction && actionLabel ? (
        <Button
          type="button"
          variant={granted ? 'secondary' : 'outline'}
          size="sm"
          disabled={disabled || granted}
          onClick={onAction}
          data-testid={testId}
          className="shrink-0"
        >
          {active ? activeLabel : granted ? statusText : actionLabel}
        </Button>
      ) : null}
    </div>
  );
}

export interface ComputerUsePermissionChecklistProps {
  permissions: UseComputerUsePermissionsResult;
  compact?: boolean;
  accessibilityDescription?: string;
  screenRecordingDescription?: string;
  footerLeading?: ReactNode;
  resetButtonTestId?: string;
}

/** Inline macOS Accessibility + Screen Recording permission checklist. */
export function ComputerUsePermissionChecklist({
  permissions,
  compact = false,
  accessibilityDescription,
  screenRecordingDescription,
  footerLeading,
  resetButtonTestId = 'computer-use-reset-accessibility',
}: ComputerUsePermissionChecklistProps) {
  const { t } = useTranslation();
  const {
    isMac,
    status,
    accessibilityGranted,
    screenRecordingGranted,
    activeAction,
    accessibilityAttempted,
    screenRecordingAttempted,
    error,
    refreshStatus,
    requestPermission,
    resetAccessibility,
  } = permissions;

  const accessibilityStatusLabel = accessibilityGranted
    ? t('onboarding.overlayPermissions.statusGranted', 'Granted')
    : t('onboarding.overlayPermissions.statusNotGranted', 'Not granted');

  const screenRecordingStatusLabel = screenRecordingGranted
    ? t('onboarding.overlayPermissions.statusGranted', 'Granted')
    : formatScreenRecordingStatus(status?.screenRecordingStatus, t);

  const duplicateCopyCount = status?.diagnostics?.duplicateCopyCount ?? 1;
  const bundleLabel = status?.diagnostics?.bundleId;

  return (
    <div className={cn('space-y-4', compact && 'space-y-3')}>
      <div className="divide-y divide-[var(--oa-border,var(--border))]">
        <PermissionCheckRow
          stepLabel={compact ? undefined : 'Step 1'}
          icon={<MousePointer2 className="h-4 w-4 text-[var(--oa-text-muted)]" aria-hidden="true" />}
          title={t('onboarding.overlayPermissions.accessibilityTitle', 'Accessibility')}
          description={
            accessibilityDescription
            ?? t(
              'onboarding.computerUse.accessibilityDescription',
              'Lets Interpreter read controls and perform actions in other apps when you give it permission.',
            )
          }
          statusText={accessibilityStatusLabel}
          granted={accessibilityGranted}
          actionLabel={t('onboarding.overlayPermissions.grant', 'Grant')}
          activeLabel={t('onboarding.overlayPermissions.opening', 'Opening...')}
          active={activeAction === 'accessibility'}
          disabled={activeAction !== null}
          showActionButton={isMac}
          testId="computer-use-grant-accessibility"
          onAction={() => void requestPermission('accessibility')}
        />

        <PermissionCheckRow
          stepLabel={compact ? undefined : 'Step 2'}
          icon={<Monitor className="h-4 w-4 text-[var(--oa-text-muted)]" aria-hidden="true" />}
          title={t('onboarding.overlayPermissions.screenRecordingTitle', 'Screen Recording')}
          description={
            screenRecordingDescription
            ?? t(
              'onboarding.computerUse.screenRecordingDescription',
              'Lets Interpreter see what is on screen in native apps when you allow it.',
            )
          }
          statusText={screenRecordingStatusLabel}
          granted={screenRecordingGranted}
          actionLabel={t('onboarding.overlayPermissions.grant', 'Grant')}
          activeLabel={t('onboarding.overlayPermissions.opening', 'Opening...')}
          active={activeAction === 'screen-recording'}
          disabled={activeAction !== null}
          showActionButton={isMac}
          testId="computer-use-grant-screen-recording"
          onAction={() => void requestPermission('screen-recording')}
        />
      </div>

      {isMac && accessibilityAttempted && !accessibilityGranted ? (
        <div className="space-y-2 rounded-[12px] border border-[var(--oa-border,var(--border))] bg-[var(--oa-bg-app,var(--background))] p-3 text-left">
          <p className="text-ui-xs font-medium text-[var(--oa-text-strong,var(--foreground))]">
            Already toggled Interpreter on in System Settings?
          </p>
          <p className="text-ui-xs leading-5 text-[var(--oa-text-muted)]">
            {duplicateCopyCount > 1
              ? `macOS has ${duplicateCopyCount} registered copies (${bundleLabel ?? 'interpreter'}). A stale or unsigned copy can hold the Accessibility toggle while this app stays ungranted. Click Reset Permission Entry, then re-allow Interpreter.`
              : 'If macOS is holding onto an older build’s permission entry, click Reset Permission Entry and re-enable Interpreter when prompted.'}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid={resetButtonTestId}
            disabled={activeAction !== null}
            onClick={() => void resetAccessibility()}
          >
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Reset Permission Entry
          </Button>
        </div>
      ) : null}

      {isMac && screenRecordingAttempted && !screenRecordingGranted ? (
        <p className="text-ui-xs leading-5 text-[var(--oa-text-muted)]">
          After enabling Screen Recording in System Settings, choose Quit &amp; Reopen if macOS asks to apply it.
        </p>
      ) : null}

      <div
        className={cn(
          'flex flex-wrap items-center gap-3 border-t border-[var(--oa-border,var(--border))] pt-3',
          footerLeading ? 'justify-between' : 'justify-end',
        )}
      >
        {footerLeading}

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={activeAction !== null}
          onClick={() => void refreshStatus()}
        >
          <RefreshCw
            className={cn('mr-1.5 h-3.5 w-3.5', activeAction === 'refresh' && 'animate-spin')}
            aria-hidden="true"
          />
          {activeAction === 'refresh'
            ? t('onboarding.overlayPermissions.checking', 'Checking...')
            : t('onboarding.overlayPermissions.checkAgain', 'Check again')}
        </Button>
      </div>

      {error ? <p className="text-ui-xs text-destructive">{error}</p> : null}
    </div>
  );
}
