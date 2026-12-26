import { expect, test } from 'bun:test';
import { isResizeObserverNotification } from './rendererError';

test('filters only exact browser layout notifications without a thrown exception', () => {
  const message = 'ResizeObserver loop limit exceeded';
  expect(isResizeObserverNotification({ message, error: null })).toBe(true);
  expect(isResizeObserverNotification({
    message: 'ResizeObserver loop completed with undelivered notifications.',
  })).toBe(true);
  expect(isResizeObserverNotification({ message, error: new Error(message) })).toBe(false);
  expect(isResizeObserverNotification({ message, error: message })).toBe(false);
  expect(isResizeObserverNotification({ message: message + ' in editor' })).toBe(false);
  expect(isResizeObserverNotification({ message: 'ResizeObserver is not defined' })).toBe(false);
  expect(isResizeObserverNotification({})).toBe(false);
});
