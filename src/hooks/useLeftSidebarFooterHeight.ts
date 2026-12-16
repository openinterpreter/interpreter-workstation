import { useEffect, type RefObject } from 'react';

export const LEFT_SIDEBAR_FOOTER_HEIGHT_VAR = '--left-sidebar-footer-stack-height';

/**
 * Syncs `--left-sidebar-footer-stack-height` on `:root` with the rendered
 * sidebar Settings footer height so lower-left toasts/notices stack cleanly
 * above it without covering the button.
 */
export function useLeftSidebarFooterHeight(
  footerRef: RefObject<HTMLElement | null>,
  visible: boolean,
): void {
  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }

    const rootStyle = document.documentElement.style;
    const target = footerRef.current;

    if (!visible || !target) {
      rootStyle.setProperty(LEFT_SIDEBAR_FOOTER_HEIGHT_VAR, '0px');
      return;
    }

    const syncHeight = () => {
      const rectHeight = target.getBoundingClientRect?.().height ?? 0;
      const height = Math.max(0, Math.ceil(rectHeight || target.offsetHeight || 0));
      rootStyle.setProperty(LEFT_SIDEBAR_FOOTER_HEIGHT_VAR, `${height}px`);
    };

    syncHeight();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(syncHeight);
      observer.observe(target);
    }

    return () => {
      observer?.disconnect();
      rootStyle.setProperty(LEFT_SIDEBAR_FOOTER_HEIGHT_VAR, '0px');
    };
  }, [footerRef, visible]);
}
