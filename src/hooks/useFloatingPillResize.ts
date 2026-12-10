import { useEffect } from 'react';

export function useFloatingPillResize(draft: string, resizeTextarea: () => void) {
  useEffect(() => {
    resizeTextarea();
  }, [draft, resizeTextarea]);
}
