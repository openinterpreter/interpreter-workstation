import { useEffect, useState } from 'react';
import { FEEDBACK_POPOVER_OPEN_EVENT } from '../utils/feedback';

// The popover handles open events itself while its floating button is mounted.
// In Advanced, onboarding and hidden Simple mode, mount it only on request.
export function useHiddenFeedbackRequest(mounted: boolean) {
  const [requested, setRequested] = useState(false);
  useEffect(() => {
    if (mounted || requested) return;
    const open = () => setRequested(true);
    window.addEventListener(FEEDBACK_POPOVER_OPEN_EVENT, open);
    return () => window.removeEventListener(FEEDBACK_POPOVER_OPEN_EVENT, open);
  }, [mounted, requested]);
  return [requested, setRequested] as const;
}
