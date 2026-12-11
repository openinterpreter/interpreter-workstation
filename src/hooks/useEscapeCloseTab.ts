import { useEffect } from 'react';

export function useEscapeCloseTab(onClose: () => void) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl) {
        const tag = activeEl.tagName.toLowerCase();
        if (
          tag === 'input'
          || tag === 'textarea'
          || tag === 'select'
          || activeEl.isContentEditable
          || activeEl.closest('[role="dialog"]')
        ) {
          return;
        }
      }
      event.preventDefault();
      onClose();
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);
}
