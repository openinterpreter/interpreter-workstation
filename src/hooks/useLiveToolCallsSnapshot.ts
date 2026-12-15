import { useEffect, useMemo, useState } from 'react';
import type { ToolCallInfo } from './use-chat';
import { getLiveToolCall, subscribeLiveToolCall } from '../stores/liveItemsStore';

export function useLiveToolCallsSnapshot(
  toolCalls: ToolCallInfo[],
  enabled: boolean,
): ToolCallInfo[] {
  const [, setVersion] = useState(0);
  const idsKey = useMemo(
    () => toolCalls.map((tc) => tc.id).filter(Boolean).join('|'),
    [toolCalls],
  );

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const ids = idsKey ? idsKey.split('|') : [];
    const unsubs = ids.map((id) =>
      subscribeLiveToolCall(id, () => {
        setVersion((v) => v + 1);
      }),
    );

    return () => {
      for (const unsub of unsubs) {
        unsub();
      }
    };
  }, [enabled, idsKey]);

  return useMemo(
    () => (enabled ? toolCalls.map((tc) => getLiveToolCall(tc.id) ?? tc) : toolCalls),
    [enabled, toolCalls],
  );
}
