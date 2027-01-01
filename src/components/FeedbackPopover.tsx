import { useState, useEffect, useRef } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { Bug, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from './ui/button';
import { Label } from './ui/label';
import { useToast } from '../contexts/ToastContext';
import { getDesktopFeedback, writeClipboardText } from '@/ipc';
import { feedbackBody, publicFeedbackEnabled, PUBLIC_FEEDBACK_URL, validFeedbackMessage } from '../../shared/publicFeedback';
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
  const desktop = publicFeedbackEnabled() ? getDesktopFeedback() : undefined;
  const help = desktop ? t('feedback.reviewHelp') : t('feedback.manualHelp');
  const [reviewed, setReviewed] = useState<string | null>(null);
  const preview = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (reviewed) preview.current?.focus();
  }, [reviewed]);
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const generation = useRef(0);
  const [error, setError] = useState<string | null>(null);

  const changeOpen = (open: boolean) => {
    if (sending.current) return;
    setIsOpen(open);
    if (!open) {
      generation.current++;
      setBusy(false);
      setReviewed(null);
      setSent(false);
      setMessage('');
      setError(null);
    }
    onOpenChange?.(open);
  };

  const handleCopy = async () => {
    if (busy) return;
    if (!isMeaningfulFeedbackMessage(message)) {
      setError(t('feedback.errorMoreDetails'));
      return;
    }
    const current = generation.current;
    setError(null);
    setBusy(true);
    try {
      await writeClipboardText(redactOrdinaryFeedback(message.trim()));
      if (current === generation.current) showToast(t(desktop ? 'feedback.localCopy' : 'feedback.copied'), 'info', 5000);
    } catch {
      if (current === generation.current) setError(t('feedback.copyFailed'));
    } finally {
      if (current === generation.current) setBusy(false);
    }
  };

  const review = async () => {
    if (!desktop || busy) return;
    const redacted = redactOrdinaryFeedback(message.trim());
    if (!validFeedbackMessage(redacted)) {
      setError(t('feedback.limits'));
      return;
    }
    const current = generation.current;
    setError(null);
    setBusy(true);
    try {
      const body = feedbackBody(await desktop.runtime(), redacted);
      if (current !== generation.current) return;
      if (body) setReviewed(body);
      else setError(t('feedback.unavailable'));
    } catch {
      if (current === generation.current) setError(t('feedback.unavailable'));
    } finally {
      if (current === generation.current) setBusy(false);
    }
  };

  const send = async () => {
    if (!desktop || !reviewed || busy || sent || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await desktop.send(reviewed, true);
      if (result === 'sent') setSent(true);
      else if (result === 'limited') setError(t('feedback.limited'));
      else if (result === 'rejected') setError(t('feedback.errorSendFailed'));
      else setError(t('feedback.unconfirmed'));
    } catch {
      setError(t('feedback.unconfirmed'));
    } finally {
      sending.current = false;
      setBusy(false);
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
                data-help-description={help}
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
        <div>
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
              disabled={busy && !!reviewed}
              aria-label={t('common.close')}
              onClick={() => changeOpen(false)}
            >
              <X className="h-3 w-3" />
            </Button>
          </div>

          <div className="min-w-0 space-y-3 px-4 py-4 text-ui-sm">
            {sent ? (
              <p role="status">{t('feedback.success')}</p>
            ) : reviewed ? (
              <>
                <p>{t('feedback.destination')} <strong className="break-all select-text">{PUBLIC_FEEDBACK_URL}</strong></p>
                <pre ref={preview} tabIndex={0} dir="ltr" className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-2 select-text">{reviewed}</pre>
                <p>{t('feedback.retention')}</p>
              </>
            ) : (
              <>
                <p className="text-muted-foreground">{help}</p>
                <div className="space-y-1.5">
                  <Label htmlFor="feedback-message" className="text-ui-sm text-muted-foreground">{t('feedback.messageLabel')}</Label>
                  <textarea
                    id="feedback-message"
                    value={message}
                    disabled={busy}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => { setMessage(e.target.value); setError(null); }}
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
              </>
            )}

            {error && (
              <div
                role="alert"
                className="rounded-[12px] p-2.5 text-ui-sm text-destructive"
                style={{
                  border:
                    'var(--border-width) solid color-mix(in srgb, var(--oa-danger, var(--destructive)) 28%, transparent)',
                  backgroundColor: 'color-mix(in srgb, var(--oa-danger, var(--destructive)) 9%, transparent)',
                }}
              >
                {error}
              </div>
            )}
          </div>

          {!sent && (
            <div className="flex flex-wrap items-center justify-end gap-2 px-4 pb-4">
              {reviewed ? (
                <>
                  <Button key="send" type="button" size="sm" disabled={busy}
                    onClick={(event) => { if (event.detail <= 1) void send(); }}>
                    {busy ? t('feedback.sending') : t('feedback.sendButton')}
                  </Button>
                  <Button type="button" size="sm" variant="outline" disabled={busy}
                    onClick={() => { setReviewed(null); setError(null); }}>
                    {t('common.edit')}
                  </Button>
                </>
              ) : (
                <>
                  <Button type="button" size="sm" variant={desktop ? 'outline' : 'default'} disabled={busy} onClick={handleCopy}>
                    {t('feedback.copy')}
                  </Button>
                  {desktop && (
                    <Button key="review" type="button" size="sm" disabled={busy} onClick={review}>
                      {t('feedback.review')}
                    </Button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
