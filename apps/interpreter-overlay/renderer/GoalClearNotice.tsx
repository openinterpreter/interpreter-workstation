import { GOAL_CLEAR_UNAVAILABLE, isGoalClearCommand } from '../../../shared/goalClear.js';

// A bottom-docked input has no top anchor; inline follow-up forms omit pillTop.
export function GoalClearNotice({ text, pillTop }: { text: string; pillTop?: number | null }) {
  if (!isGoalClearCommand(text)) return null;
  return (
    <div
      role="alert"
      style={{
        ...(pillTop !== undefined && {
          position: 'absolute',
          left: 0,
          ...(pillTop !== null && pillTop < 80 ? { top: 'calc(100% + 6px)' } : { bottom: 'calc(100% + 6px)' }),
        }),
        gridColumn: '1 / -1',
        width: '100%',
        boxSizing: 'border-box',
        padding: '8px 12px',
        borderRadius: 12,
        background: 'rgba(20, 20, 22, 0.96)',
        color: 'white',
        fontSize: 13,
        lineHeight: 1.4,
        pointerEvents: 'none',
      }}
    >
      {GOAL_CLEAR_UNAVAILABLE}
    </div>
  );
}
