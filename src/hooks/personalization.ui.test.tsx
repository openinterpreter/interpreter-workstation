import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { getUserName } from '../api';
import { clearLegacyDesktopSession } from '../utils/clearLegacyDesktopSession';
import { useClearLegacyDesktopSession } from './useClearLegacyDesktopSession';
import { useDisplayName } from './useDisplayName';

vi.mock('../api', () => ({ getUserName: vi.fn() }));
vi.mock('../utils/clearLegacyDesktopSession', () => ({ clearLegacyDesktopSession: vi.fn() }));

test('clears the retired session on mount without repeating on rerender', () => {
  const { rerender } = renderHook(useClearLegacyDesktopSession);
  expect(clearLegacyDesktopSession).toHaveBeenCalledTimes(1);
  rerender();
  expect(clearLegacyDesktopSession).toHaveBeenCalledTimes(1);
});

test('loads the saved display name once and preserves an unsaved edit', async () => {
  vi.mocked(getUserName).mockResolvedValue({ userName: 'Example' });
  const { result, rerender } = renderHook(useDisplayName);
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.editValue).toBe('Example');
  act(() => result.current.setEditValue('Draft'));
  rerender();
  expect(result.current.name).toBe('Example');
  expect(result.current.editValue).toBe('Draft');
  expect(getUserName).toHaveBeenCalledTimes(1);
});

test('leaves a blank editable name when the initial read fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(getUserName).mockRejectedValue(new Error('Unavailable'));
  const { result } = renderHook(useDisplayName);
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.name).toBeNull();
  expect(result.current.editValue).toBe('');
});
