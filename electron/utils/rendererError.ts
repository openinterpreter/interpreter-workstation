// Layout notifications have no thrown value. Never filter application exceptions
// or rejections, even if their message matches a browser notification.
export function isResizeObserverNotification(event: Record<string, unknown>): boolean {
  return event.error == null && (
    event.message === 'ResizeObserver loop limit exceeded' ||
    event.message === 'ResizeObserver loop completed with undelivered notifications.'
  );
}
