import { useState, useEffect } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { Bug, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from './ui/button';
import { Label } from './ui/label';
import { useToast } from '../contexts/ToastContext';
import { writeClipboardText } from '@/ipc';
import { FEEDBACK_BUTTON_ID, FEEDBACK_POPOVER_ID } from '../../shared/element-ids';
import { FEEDBACK_BUTTON_FLASH_EVENT, FEEDBACK_POPOVER_OPEN_EVENT } from '../utils/feedback';
import { isMeaningfulFeedbackMessage, redactOrdinaryFeedback } from '../utils/feedbackValidation';
import { cn } from '@/lib/utils';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from './ui/popover';
import { Tooltip, TooltipTrigger, TooltipContent } from './ui/tooltip';
import { SIDEBAR_FOOTER_SECONDARY_BUTTON_CLASSNAME } from './sidebarFooterButtonStyles';

interface FeedbackPopoverProps {
  className?: string;
  iconOnly?: boolean;
  onOpenChange?: (open: boolean) => void;
  openRequested?: boolean;
}

export function FeedbackPopover({ className, iconOnly = false, onOpenChange, openRequested = false }: FeedbackPopoverProps) {
  const { showToast } = useToast();
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const [isOpen, setIsOpen] = useState(false);
  const [showPulse, setShowPulse] = useState(false);

  useEffect(() => {
    const handleFlash = () => {
      setShowPulse(false);
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          setShowPulse(true);
        });
      });
    };

    window.addEventListener(FEEDBACK_BUTTON_FLASH_EVENT, handleFlash);

    return () => {
      window.removeEventListener(FEEDBACK_BUTTON_FLASH_EVENT, handleFlash);
    };
  }, []);

  useEffect(() => {
    const handleOpen = () => setIsOpen(true);

    window.addEventListener(FEEDBACK_POPOVER_OPEN_EVENT, handleOpen);

    return () => {
      window.removeEventListener(FEEDBACK_POPOVER_OPEN_EVENT, handleOpen);
    };
  }, []);
  // A hidden floating trigger mounts through the notice layer after Settings
  // closes. Carry the request as state instead of racing a one-shot event
  // against the new trigger's effect subscription.
  useEffect(() => {
    if (openRequested) setIsOpen(true);
  }, [openRequested]);

  const [message, setMessage] = useState('');
  const [isCopying, setIsCopying] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const changeOpen = (open: boolean) => {
    setIsOpen(open);
    if (!open) {
      setMessage('');
      setCopyError(null);
    }
    onOpenChange?.(open);
  };

  const handleCopy = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isCopying) return;
    if (!isMeaningfulFeedbackMessage(message)) {
      setCopyError(t('feedback.errorMoreDetails'));
      return;
    }
    setCopyError(null);
    setIsCopying(true);
    try {
      await writeClipboardText(redactOrdinaryFeedback(message.trim()));
      showToast(t('feedback.copied'), 'info', 5000);
    } catch {
      setCopyError(t('feedback.copyFailed'));
    } finally {
      setIsCopying(false);
    }
  };

  return (
    <Popover open={isOpen} onOpenChange={changeOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span>
            <PopoverTrigger asChild>
              <Button
                asChild
                data-testid={FEEDBACK_BUTTON_ID}
                variant="ghost"
                size="sm"
                className={cn(
                  SIDEBAR_FOOTER_SECONDARY_BUTTON_CLASSNAME,
                  className,
                  showPulse && 'feedback-button-onboarding-pulse',
                )}
                onAnimationEnd={() => setShowPulse(false)}
                aria-label={iconOnly ? t('feedback.button') : undefined}
                data-help-title={t('feedback.helpTitle')}
                data-help-description={t('feedback.manualHelp')}
              >
                <motion.button
                  whileTap={reducedMotion ? undefined : { scale: 0.982 }}
                  transition={reducedMotion ? { duration: 0.12 } : { duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                >
                  <Bug aria-hidden="true" />
                  {!iconOnly && t('feedback.button')}
                </motion.button>
              </Button>
            </PopoverTrigger>
          </span>
        </TooltipTrigger>
        {!isOpen && (
          <TooltipContent side="top">{t('feedback.tooltip')}</TooltipContent>
        )}
      </Tooltip>
      <PopoverContent
        data-testid={FEEDBACK_POPOVER_ID}
        align="center"
        side="top"
        sideOffset={8}
        className="z-[2147483001] w-[22rem] overflow-y-auto rounded-[18px] p-0"
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <form onSubmit={handleCopy}>
          <div
            className="flex items-start justify-between gap-3 px-4 pb-2.5 pt-4"
            style={{
              borderBottom:
                'var(--border-width) solid color-mix(in srgb, var(--oa-border, var(--border)) 74%, transparent)',
            }}
          >
            <span className="text-[13px] font-medium leading-5 text-[var(--oa-text-strong, var(--foreground))]">
              {t('feedback.title')}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="mt-[-2px] text-muted-foreground hover:bg-black/[0.03] hover:text-foreground dark:hover:bg-white/[0.05]"
              aria-label={t('common.close')}
              onClick={() => changeOpen(false)}
            >
              <X className="h-3 w-3" />
            </Button>
          </div>

          <fieldset className="min-w-0 space-y-3.5 px-4 py-4">
            <p className="text-ui-sm text-muted-foreground">{t('feedback.manualHelp')}</p>
            <div className="space-y-1.5">
              <Label htmlFor="feedback-message" className="text-ui-sm text-muted-foreground">{t('feedback.messageLabel')}</Label>
              <textarea
                id="feedback-message"
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder={t('feedback.textPlaceholder')}
                className="w-full resize-none rounded-[12px] px-3 py-2.5 text-ui-sm leading-5 focus:outline-none focus:ring-1 focus:ring-ring"
                style={{
                  border:
                    'var(--border-width) solid color-mix(in srgb, var(--oa-border, var(--border)) 76%, transparent)',
                  backgroundColor:
                    'color-mix(in srgb, var(--oa-bg-app, var(--background)) 86%, var(--oa-bg-subtle, var(--muted)) 14%)',
                  minHeight: 'calc(var(--unit-element-height) * 3.2)',
                }}
                required
              />
            </div>

            {copyError && (
              <div
                role="alert"
                className="rounded-[12px] p-2.5 text-ui-sm text-destructive"
                style={{
                  border:
                    'var(--border-width) solid color-mix(in srgb, var(--oa-danger, var(--destructive)) 28%, transparent)',
                  backgroundColor: 'color-mix(in srgb, var(--oa-danger, var(--destructive)) 9%, transparent)',
                }}
              >
                {copyError}
              </div>
            )}
          </fieldset>

          <div
            className="flex items-center justify-end px-4 pb-4 pt-2.5"
            style={{
              borderTop:
                'var(--border-width) solid color-mix(in srgb, var(--oa-border, var(--border)) 74%, transparent)',
            }}
          >
            <Button
              type="submit"
              size="sm"
              className="min-w-[120px] font-medium disabled:bg-muted disabled:text-muted-foreground disabled:border-border disabled:opacity-100"
              disabled={isCopying}
            >
              {t('feedback.copy')}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
