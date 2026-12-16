import { useEffect } from 'react';

/**
 * Simple mode now shares the unified version-diff What's New modal (`WhatsNewModal`),
 * so inline hardcoded top-notice cards are retired.
 */
export function SimpleWhatsNew({
  onVisibilityChange,
}: {
  firstRunSession: boolean;
  onVisibilityChange: (visible: boolean) => void;
}) {
  useEffect(() => {
    onVisibilityChange(false);
  }, [onVisibilityChange]);

  return null;
}
