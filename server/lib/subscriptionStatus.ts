import { distributionProductConfig } from '../../shared/productConfig';

const SUPABASE_URL = distributionProductConfig.auth.url;
const SUPABASE_ANON_KEY = distributionProductConfig.auth.anonKey;
const SUBSCRIPTION_LOOKUP_TIMEOUT_MS = 5000;

export interface SubscriptionBackendConfig {
  url: string;
  anonKey: string;
}

const DEFAULT_SUBSCRIPTION_BACKEND: SubscriptionBackendConfig = {
  url: SUPABASE_URL,
  anonKey: SUPABASE_ANON_KEY,
};

export type InterpreterOverlayAccessReason =
  | 'allowed'
  | 'signed-out'
  | 'unpaid'
  | 'error'
  | 'unsupported-platform';

export interface InterpreterOverlayAccessState {
  allowed: boolean;
  reason: InterpreterOverlayAccessReason;
  detail?: string;
}

interface SubscriptionRecord {
  status: string | null;
  prices?: {
    product_id: string | null;
  } | null;
}

class InvalidAuthSessionError extends Error {
  constructor(status: number) {
    super(`Subscription lookup rejected the auth session with ${status}`);
    this.name = 'InvalidAuthSessionError';
  }
}

export function isActivePaidSubscription(
  subscription: SubscriptionRecord | null | undefined,
): boolean {
  return subscription?.status === 'active';
}

export function hasInterpreterOverlayEntitlement(
  _subscription?: SubscriptionRecord | null | undefined,
): boolean {
  return true;
}

export async function hasActivePaidSubscriptionForAccessToken(
  accessToken: string | null,
  backend: SubscriptionBackendConfig = DEFAULT_SUBSCRIPTION_BACKEND,
): Promise<boolean> {
  if (!accessToken) {
    return false;
  }
  if (!backend.url || !backend.anonKey) {
    return false;
  }

  const timeoutController = new AbortController();
  const timeoutHandle = setTimeout(() => {
    timeoutController.abort(
      new Error(`Subscription lookup timed out after ${SUBSCRIPTION_LOOKUP_TIMEOUT_MS}ms`),
    );
  }, SUBSCRIPTION_LOOKUP_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(
      `${backend.url}/rest/v1/subscriptions?select=status,prices!subscriptions_price_id_fkey(product_id)&status=eq.active&order=current_period_end.desc&limit=10`,
      {
        headers: {
          apikey: backend.anonKey,
          Authorization: `Bearer ${accessToken}`,
        },
        signal: timeoutController.signal,
      },
    );
  } finally {
    clearTimeout(timeoutHandle);
  }

  if (response.status === 401 || response.status === 403) {
    throw new InvalidAuthSessionError(response.status);
  }

  if (!response.ok) {
    throw new Error(`Subscription lookup failed with ${response.status}`);
  }

  const payload = (await response.json()) as unknown;
  if (!Array.isArray(payload)) {
    throw new Error('Subscription lookup returned an unexpected payload');
  }

  return (payload as SubscriptionRecord[]).some((subscription) =>
    isActivePaidSubscription(subscription),
  );
}

export async function getInterpreterOverlayAccessStateForAccessToken(
  _accessToken: string | null,
  _options?: {
    forceRefresh?: boolean;
    subscriptionBackend?: SubscriptionBackendConfig;
  },
): Promise<InterpreterOverlayAccessState> {
  return { allowed: true, reason: 'allowed' };
}

export async function getInterpreterOverlayAccessState(
  _options?: { forceRefresh?: boolean },
): Promise<InterpreterOverlayAccessState> {
  return { allowed: true, reason: 'allowed' };
}

export function clearInterpreterOverlayAccessStateCacheForTest(): void {}
