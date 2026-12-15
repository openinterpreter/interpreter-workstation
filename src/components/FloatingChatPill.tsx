import React, { useCallback, useRef, useState } from 'react';
import { motion, useDragControls, useMotionValue } from 'motion/react';
import { ArrowUp, ChevronDown, ChevronUp, GripHorizontal, Settings, Square } from 'lucide-react';
import { useFloatingPillResize } from '../hooks/useFloatingPillResize';
import { useResettableDragPosition } from '../hooks/useResettableDragPosition';

export interface FloatingChatPillProps {
  placeholder?: string;
  disabled?: boolean;
  isRunning?: boolean;
  statusLabel?: string;
  messageCount?: number;
  drawerOpen?: boolean;
  onToggleDrawer?: () => void;
  drawerContent?: React.ReactNode;
  onSend: (text: string) => void;
  onStop?: () => void;
  showSettingsButton?: boolean;
  onOpenSettings?: () => void;
  draggable?: boolean;
  dragConstraintsRef?: React.RefObject<HTMLElement | null>;
  resetDragKey?: string | null;
  className?: string;
  testId?: string;
}

export function FloatingChatPill({
  placeholder = 'Ask Interpreter...',
  disabled = false,
  isRunning = false,
  statusLabel,
  messageCount = 0,
  drawerOpen = false,
  onToggleDrawer,
  drawerContent,
  onSend,
  onStop,
  showSettingsButton = false,
  onOpenSettings,
  draggable = false,
  dragConstraintsRef,
  resetDragKey = null,
  className = '',
  testId = 'floating-chat-pill',
}: FloatingChatPillProps) {
  const [draft, setDraft] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const dragControls = useDragControls();
  const dragX = useMotionValue(0);
  const dragY = useMotionValue(0);

  useResettableDragPosition(dragX, dragY, resetDragKey);

  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 24), 140)}px`;
  }, []);

  useFloatingPillResize(draft, resizeTextarea);

  const handleSubmit = useCallback(() => {
    const trimmed = draft.trim();
    if (!trimmed || disabled) return;
    onSend(trimmed);
    setDraft('');
  }, [disabled, draft, onSend]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
        event.preventDefault();
        handleSubmit();
      }
    },
    [handleSubmit],
  );

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!draggable || event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (target.closest('textarea, input, button, a, [role="button"], .no-drag') && !target.closest('[data-pill-drag-handle="true"]')) {
        return;
      }
      dragControls.start(event);
    },
    [dragControls, draggable],
  );

  const hasActivityBar = Boolean(onToggleDrawer && drawerContent && (isRunning || messageCount > 0 || statusLabel));

  const pillSurfaceStyle: React.CSSProperties = {
    background: 'var(--oa-pill-surface, color-mix(in srgb, var(--background) 84%, transparent))',
    backdropFilter: 'var(--oa-pill-backdrop, blur(28px) saturate(1.18))',
    WebkitBackdropFilter: 'var(--oa-pill-backdrop, blur(28px) saturate(1.18))',
    boxShadow: 'var(--oa-pill-shadow, 0 0 0 1px color-mix(in srgb, var(--foreground) 10%, transparent), 0 14px 38px rgba(0,0,0,0.18))',
  };

  const innerContent = (
    <>
      {drawerOpen && drawerContent ? (
        <div
          data-testid={`${testId}-drawer`}
          className="mb-2.5 overflow-hidden rounded-[22px] text-foreground"
          style={{
            background: 'var(--oa-pill-surface, color-mix(in srgb, var(--background) 84%, transparent))',
            backdropFilter: 'var(--oa-pill-backdrop, blur(28px) saturate(1.18))',
            WebkitBackdropFilter: 'var(--oa-pill-backdrop, blur(28px) saturate(1.18))',
            boxShadow: 'var(--oa-pill-shadow, 0 0 0 1px color-mix(in srgb, var(--foreground) 10%, transparent), 0 16px 42px rgba(0,0,0,0.2))',
          }}
        >
          {drawerContent}
        </div>
      ) : null}

      <div
        data-floating-pill-capsule="true"
        className={`relative flex min-h-[48px] items-center gap-2 rounded-full px-3.5 py-2 text-foreground ${draggable ? 'cursor-grab active:cursor-grabbing' : ''}`.trim()}
        style={pillSurfaceStyle}
      >
        {draggable ? (
          <span
            data-pill-drag-handle="true"
            data-testid={`${testId}-drag-handle`}
            title="Drag to move (double-click to reset)"
            onDoubleClick={() => {
              dragX.set(0);
              dragY.set(0);
            }}
            className="flex size-5 shrink-0 cursor-grab items-center justify-center rounded-full text-muted-foreground/65 transition-colors hover:bg-foreground/[0.06] hover:text-foreground active:cursor-grabbing"
          >
            <GripHorizontal className="size-3.5" />
          </span>
        ) : null}

        {showSettingsButton ? (
          <button
            type="button"
            onClick={onOpenSettings}
            data-testid={`${testId}-settings-btn`}
            aria-label="Open settings"
            className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.07] hover:text-foreground"
          >
            <Settings className="size-3.5" />
          </button>
        ) : null}

        {hasActivityBar ? (
          <button
            type="button"
            onClick={onToggleDrawer}
            data-testid={`${testId}-drawer-toggle`}
            aria-expanded={drawerOpen}
            aria-label={drawerOpen ? 'Collapse thread summary' : 'Expand thread summary'}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border-solid border-foreground/[0.09] [border-width:var(--border-width)] bg-foreground/[0.04] px-2.5 text-ui-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
          >
            {isRunning ? (
              <span className="size-1.5 animate-pulse rounded-full bg-primary" />
            ) : null}
            <span className="max-w-[110px] truncate">{statusLabel || (isRunning ? 'Working' : `${messageCount} msg`)}</span>
            {drawerOpen ? <ChevronDown className="size-3" /> : <ChevronUp className="size-3" />}
          </button>
        ) : null}

        <textarea
          ref={textareaRef}
          rows={1}
          value={draft}
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          aria-label={placeholder}
          data-testid={`${testId}-input`}
          className="max-h-[140px] min-h-[24px] flex-1 resize-none bg-transparent py-0.5 text-[13px] leading-5 text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-50"
        />

        {isRunning && onStop ? (
          <button
            type="button"
            onClick={onStop}
            data-testid={`${testId}-stop-btn`}
            aria-label="Stop response"
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--brand-accent)] text-[var(--brand-accent-foreground)] transition-opacity hover:opacity-90"
          >
            <Square className="size-3 fill-current" />
          </button>
        ) : (
          <button
            type="button"
            onClick={handleSubmit}
            disabled={disabled || !draft.trim()}
            data-testid={`${testId}-send-btn`}
            aria-label="Send message"
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--brand-accent)] text-[var(--brand-accent-foreground)] transition-opacity hover:opacity-90 disabled:opacity-35"
          >
            <ArrowUp className="size-4" />
          </button>
        )}
      </div>
    </>
  );

  if (draggable) {
    return (
      <motion.div
        data-testid={testId}
        drag
        dragListener={false}
        dragControls={dragControls}
        dragConstraints={dragConstraintsRef}
        dragElastic={0.04}
        dragMomentum={false}
        onPointerDown={handlePointerDown}
        style={{ x: dragX, y: dragY }}
        whileDrag={{ scale: 0.992 }}
        className={`pointer-events-auto flex w-[calc(100%-2rem)] max-w-[560px] flex-col overflow-visible ${className}`.trim()}
      >
        {innerContent}
      </motion.div>
    );
  }

  return (
    <div
      data-testid={testId}
      className={`pointer-events-auto flex w-[calc(100%-2rem)] max-w-[560px] flex-col overflow-visible ${className}`.trim()}
    >
      {innerContent}
    </div>
  );
}
