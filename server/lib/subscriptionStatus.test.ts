import { expect, spyOn, test } from 'bun:test';
import { getInterpreterOverlayAccessState } from './subscriptionStatus';

test('local overlay never looks up a plan, even on forced refresh', async () => {
  const request = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network call'));
  try {
    for (const forceRefresh of [false, true]) {
      expect(await getInterpreterOverlayAccessState({ forceRefresh })).toEqual({ allowed: true, reason: 'allowed' });
    }
    expect(request).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
  }
});
