import { useEffect, useRef, useState } from 'react';
import type { OverlayStickyChatState } from '../shared/ipc.js';
import { getAnchoredInputPillBounds } from './InputPanel.js';
import { isGoalClearCommand } from '../../../shared/goalClear.js';
import { GoalClearNotice } from './GoalClearNotice.js';

interface StickyOverlayPillProps {
  stickyChat: OverlayStickyChatState;
  viewportSize: { width: number; height: number };
  onSendMessage: (agentId: string, message: string) => void;
  onRevealChat: (agentId: string) => void;
  onDetach: (agentId: string) => void;
  onStop?: (agentId: string) => void;
}

export function StickyOverlayPill({
  stickyChat,
  viewportSize,
  onSendMessage,
  onRevealChat,
  onDetach,
  onStop,
}: StickyOverlayPillProps) {
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState('');
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const anchor = getAnchoredInputPillBounds(stickyChat.anchorBounds, viewportSize) ?? {
    x: Math.max(16, Math.round(((viewportSize.width || 1280) - 560) / 2)),
    y: Math.max(16, (viewportSize.height || 800) - 80),
    width: Math.min(560, Math.max(320, (viewportSize.width || 1280) - 32)),
    height: 52,
  };

  useEffect(() => {
    if (expanded && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [expanded, stickyChat.messages]);

  const handleSubmit = (event?: React.FormEvent) => {
    event?.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || isGoalClearCommand(trimmed)) {
      return;
    }
    onSendMessage(stickyChat.agentId, trimmed);
    setDraft('');
    setExpanded(true);
  };

  const statusDotColor =
    stickyChat.status === 'error'
      ? '#ff5252'
      : stickyChat.status === 'working'
        ? '#2979ff'
        : '#34d399';

  return (
    <div
      className="pill-shell"
      data-interactive="true"
      data-testid="overlay-sticky-pill"
      style={{
        position: 'fixed',
        left: anchor.x,
        top: anchor.y,
        width: Math.max(anchor.width, 460),
        maxWidth: Math.min(620, Math.max(340, (viewportSize.width || 1280) - 32)),
        transform: 'none',
        flexDirection: 'column',
        alignItems: 'stretch',
        overflow: 'visible',
        zIndex: 10004,
      }}
      onClick={(event) => event.stopPropagation()}
    >
      <div
        style={{
          marginLeft: 18,
          marginRight: 18,
          display: 'flex',
          flexDirection: 'column',
          borderTopLeftRadius: 14,
          borderTopRightRadius: 14,
          background: 'rgba(18, 18, 20, 0.95)',
          borderTop: '1px solid rgba(255, 255, 255, 0.14)',
          borderLeft: '1px solid rgba(255, 255, 255, 0.14)',
          borderRight: '1px solid rgba(255, 255, 255, 0.14)',
          overflow: 'hidden',
        }}
      >
        <button
          type="button"
          data-interactive="true"
          data-testid="overlay-sticky-tab"
          onClick={() => setExpanded((prev) => !prev)}
          style={{
            height: 30,
            padding: '0 12px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            background: 'transparent',
            border: 'none',
            color: 'rgba(255, 255, 255, 0.88)',
            fontSize: 12,
            fontWeight: 500,
            cursor: 'pointer',
            width: '100%',
            textAlign: 'left',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: '999px',
                background: statusDotColor,
                flexShrink: 0,
              }}
            />
            <span
              style={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {stickyChat.activitySummary || (stickyChat.status === 'working' ? 'Working…' : 'Ready')}
            </span>
          </span>
          <span style={{ fontSize: 11, color: 'rgba(255, 255, 255, 0.56)', flexShrink: 0 }}>
            {expanded ? 'Hide chat ▾' : 'Chat ▴'}
          </span>
        </button>

        {expanded && (
          <div
            ref={scrollRef}
            data-testid="overlay-sticky-drawer"
            data-interactive="true"
            style={{
              maxHeight: 240,
              overflowY: 'auto',
              padding: '8px 12px 10px',
              borderTop: '1px solid rgba(255, 255, 255, 0.08)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            {stickyChat.messages.map((msg) => (
              <div
                key={msg.id}
                style={{
                  alignSelf: msg.role === 'user' ? 'flex-end' : 'flex-start',
                  maxWidth: '88%',
                  padding: '6px 10px',
                  borderRadius: 10,
                  fontSize: 12.5,
                  lineHeight: 1.45,
                  whiteSpace: 'pre-wrap',
                  color: '#f5f5f7',
                  background:
                    msg.role === 'user'
                      ? 'rgba(0, 59, 255, 0.28)'
                      : 'rgba(255, 255, 255, 0.07)',
                  border:
                    msg.role === 'user'
                      ? '1px solid rgba(41, 121, 255, 0.45)'
                      : '1px solid rgba(255, 255, 255, 0.08)',
                }}
              >
                {msg.text}
              </div>
            ))}
          </div>
        )}
      </div>

      <GoalClearNotice text={draft} />
      <form
        onSubmit={handleSubmit}
        data-interactive="true"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '6px 8px 6px 14px',
          borderRadius: 999,
          background: 'rgba(16, 16, 18, 0.96)',
          border: '1px solid rgba(255, 255, 255, 0.16)',
          boxShadow: '0 14px 36px rgba(0, 0, 0, 0.42)',
        }}
      >
        <input
          type="text"
          data-interactive="true"
          data-testid="overlay-sticky-input"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Ask a follow-up on this window…"
          style={{
            flex: 1,
            minWidth: 0,
            background: 'transparent',
            border: 'none',
            outline: 'none',
            color: '#f5f5f7',
            fontSize: 13,
            lineHeight: '20px',
          }}
        />

        {stickyChat.status === 'working' && onStop && (
          <button
            type="button"
            data-interactive="true"
            data-testid="overlay-sticky-stop-button"
            onClick={() => onStop(stickyChat.agentId)}
            style={{
              height: 28,
              padding: '0 10px',
              borderRadius: 999,
              border: '1px solid rgba(255, 255, 255, 0.18)',
              background: 'rgba(255, 255, 255, 0.08)',
              color: '#f5f5f7',
              fontSize: 12,
              fontWeight: 500,
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            Stop
          </button>
        )}

        {draft.trim() && (
          <button
            type="submit"
            data-interactive="true"
            data-testid="overlay-sticky-send-button"
            style={{
              height: 28,
              padding: '0 10px',
              borderRadius: 999,
              border: 'none',
              background: '#003bff',
              color: '#ffffff',
              fontSize: 12,
              fontWeight: 500,
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            Send
          </button>
        )}

        <button
          type="button"
          data-interactive="true"
          data-testid="overlay-reveal-chat-button"
          onClick={() => onRevealChat(stickyChat.agentId)}
          style={{
            height: 28,
            padding: '0 11px',
            borderRadius: 999,
            border: '1px solid rgba(41, 121, 255, 0.55)',
            background: 'rgba(0, 59, 255, 0.2)',
            color: '#e5edff',
            fontSize: 12,
            fontWeight: 500,
            cursor: 'pointer',
            flexShrink: 0,
          }}
        >
          Reveal Chat
        </button>

        <button
          type="button"
          data-interactive="true"
          data-testid="overlay-detach-button"
          aria-label="Detach overlay"
          title="Detach overlay"
          onClick={() => onDetach(stickyChat.agentId)}
          style={{
            width: 28,
            height: 28,
            borderRadius: 999,
            border: '1px solid rgba(255, 255, 255, 0.14)',
            background: 'rgba(255, 255, 255, 0.06)',
            color: 'rgba(255, 255, 255, 0.78)',
            fontSize: 14,
            lineHeight: 1,
            cursor: 'pointer',
            flexShrink: 0,
          }}
        >
          ×
        </button>
      </form>
    </div>
  );
}
