import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import {
  clearInterpreterOverlayAccessStateCacheForTest,
  getInterpreterOverlayAccessStateForAccessToken,
  hasActivePaidSubscriptionForAccessToken,
  hasInterpreterOverlayEntitlement,
  isActivePaidSubscription,
} from './subscriptionStatus';

describe('subscriptionStatus', () => {
  const originalFetch = global.fetch;
  const hostedSubscriptionOptions = {
    subscriptionBackend: {
      url: 'https://auth.example.test',
      anonKey: 'public-client-config',
    },
  } as const;

  beforeEach(() => {
    mock.restore();
    clearInterpreterOverlayAccessStateCacheForTest();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('isActivePaidSubscription returns true only for active subscriptions', () => {
    expect(isActivePaidSubscription(null)).toBe(false);
    expect(isActivePaidSubscription(undefined)).toBe(false);
    expect(isActivePaidSubscription({ status: 'canceled' })).toBe(false);
    expect(isActivePaidSubscription({ status: 'active' })).toBe(true);
  });

  test('hasInterpreterOverlayEntitlement returns true without gating on paid products', () => {
    expect(hasInterpreterOverlayEntitlement(null)).toBe(true);
    expect(
      hasInterpreterOverlayEntitlement({
        status: 'canceled',
        prices: { product_id: 'prod_not_allowed' },
      }),
    ).toBe(true);
  });

  test('hasActivePaidSubscriptionForAccessToken returns false when token is missing', async () => {
    await expect(hasActivePaidSubscriptionForAccessToken(null)).resolves.toBe(false);
  });

  test('hasActivePaidSubscriptionForAccessToken returns true when the configured backend reports an active subscription', async () => {
    global.fetch = mock(async () =>
      new Response(
        JSON.stringify([{ status: 'active', prices: { product_id: 'prod_R6DVWtAxxJZHHW' } }]),
        { status: 200 },
      ),
    ) as typeof global.fetch;

    await expect(hasActivePaidSubscriptionForAccessToken(
      'token',
      hostedSubscriptionOptions.subscriptionBackend,
    )).resolves.toBe(true);
  });

  test('hasActivePaidSubscriptionForAccessToken throws for auth failures', async () => {
    global.fetch = mock(async () => new Response('unauthorized', { status: 401 })) as typeof global.fetch;

    await expect(hasActivePaidSubscriptionForAccessToken(
      'token',
      hostedSubscriptionOptions.subscriptionBackend,
    )).rejects.toThrow(
      'Subscription lookup rejected the auth session with 401',
    );
  });

  test('getInterpreterOverlayAccessStateForAccessToken allows overlay regardless of sign-in or subscription', async () => {
    global.fetch = mock(async () => new Response('unexpected')) as typeof global.fetch;

    await expect(getInterpreterOverlayAccessStateForAccessToken(null)).resolves.toEqual({
      allowed: true,
      reason: 'allowed',
    });
    await expect(
      getInterpreterOverlayAccessStateForAccessToken(null, hostedSubscriptionOptions),
    ).resolves.toEqual({
      allowed: true,
      reason: 'allowed',
    });
    await expect(
      getInterpreterOverlayAccessStateForAccessToken('token', hostedSubscriptionOptions),
    ).resolves.toEqual({
      allowed: true,
      reason: 'allowed',
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
