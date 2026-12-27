import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import type { FirstReplyIssue } from '@/hooks/first-reply';

export function FirstReplyNotice({ issue, onStop, onRetry, onDetach }: {
  issue: FirstReplyIssue;
  onStop: () => void;
  onRetry?: () => void;
  onDetach: () => void;
}) {
  const { t } = useTranslation();
  const action = issue === 'unsent' && onRetry ? [t('threadError.action.retry'), onRetry] as const
    : issue === 'slow' ? [t('composer.stopAgent'), onStop] as const
    : issue === 'pending' || issue === 'stopFailed'
      ? [t('thread.firstReply.stopWaiting'), onDetach] as const
      : null;
  return (
    <div className="my-2 flex flex-wrap items-center gap-2 rounded-[var(--oa-radius-md)] border border-[var(--oa-border)] bg-[var(--oa-bg-subtle)] p-3">
      <p role="status" className="min-w-40 flex-1 text-ui-sm text-[var(--oa-text)]">
        {t(`thread.firstReply.${issue}`)}
      </p>
      {action && <Button type="button" variant="secondary" size="sm" onClick={action[1]}>{action[0]}</Button>}
    </div>
  );
}
