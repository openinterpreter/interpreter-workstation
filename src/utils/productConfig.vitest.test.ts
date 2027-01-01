import { describe, expect, test, vi } from 'vitest';
import { clearLegacyDesktopSession } from './clearLegacyDesktopSession';
import { distributionProductConfig } from '../../shared/productConfig';

import {
  hasHostedAccountProvider,
  hasHostedApi,
  hasUpdateFeed,
} from '../../shared/productConfig';

describe('community product configuration', () => {
  test('clears only the retired desktop session on upgrade', () => {
    const removeItem = vi.fn();
    vi.stubGlobal('window', { localStorage: { removeItem } });
    try {
      clearLegacyDesktopSession();
      const key = distributionProductConfig.auth.storageKey;
      expect(removeItem.mock.calls).toEqual([[key], [key + '-code-verifier'], [key + '-user']]);
      removeItem.mockImplementation(() => { throw new Error('Storage disabled'); });
      expect(clearLegacyDesktopSession).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('does not silently enable hosted services', () => {
    expect(hasHostedAccountProvider()).toBe(false);
    expect(hasHostedApi()).toBe(false);
    expect(hasUpdateFeed()).toBe(false);
  });
});
