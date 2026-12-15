import { useEffect } from 'react';
import { MAIN_COMPOSER_INPUT_ID } from '../../shared/element-ids';

export function useLanternNewSession(enabled: boolean, open: () => void) {
  useEffect(() => {
    if (!enabled) return;
    const newSession = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'n') return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) open();
    };
    window.addEventListener('keydown', newSession, true);
    return () => window.removeEventListener('keydown', newSession, true);
  }, [open, enabled]);
}

// A parent can keep the frame transparent until the renderer is interactive.
// Require the real document load, active file and editable center composer,
// then recheck their geometry after a paint. There is no timer fallback.
export function observeLanternReady(announce: () => void) {
  let frame = 0;
  const ready = () => [
    document.querySelector('iframe[title="study.html"][srcdoc][data-loaded="true"]'),
    document.querySelector('button[title="study.html"][aria-selected="true"]'),
    document.querySelector('[data-persistent-region="pane"][data-persistent-visible="true"] [data-testid="' + MAIN_COMPOSER_INPUT_ID + '"][contenteditable="true"]'),
  ].every(element => element && element.clientWidth > 0 && element.clientHeight > 0);
  const check = () => {
    if (frame || !ready()) return;
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!ready()) return;
        observer.disconnect();
        announce();
      });
    });
  };
  const observer = new MutationObserver(check);
  observer.observe(document.body, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ['data-loaded', 'aria-selected', 'contenteditable', 'data-persistent-visible', 'style', 'class'],
  });
  check();
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
  };
}
