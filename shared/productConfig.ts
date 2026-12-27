import type { GenericServerOptions, S3Options } from 'builder-util-runtime';
import product from '../product.json';

export interface DistributionProductConfig {
  id: string;
  hostedApiBaseUrl: string;
  /** Optional public, unprivileged feedback endpoint; blank preserves the hosted API route. */
  feedbackUrl: string;
  auth: {
    provider: 'none' | 'supabase';
    url: string;
    anonKey: string;
    storageKey: string;
  };
  telemetry: {
    errorReportingUrl: string;
    eventsUrl: string;
    eventsAnonKey: string;
  };
  newsletterUrl: string;
  interviewBookingUrl: string;
  billingApiBaseUrl: string;
  updates: {
    provider: 'none' | 's3' | 'generic';
    url?: string;
    bucket: string;
    endpoint: string;
    path: string;
    internalPath: string;
    region: string;
    acl: '' | 'private' | 'public-read';
  };
  documentEngine: {
    releaseRepository: string;
    installDirectoryName: string;
  };
}

type ProductWithDistribution = typeof product & {
  distribution: DistributionProductConfig;
};

export const distributionProductConfig = (product as ProductWithDistribution).distribution;

export function hasHostedAccountProvider(): boolean {
  const auth = distributionProductConfig.auth;
  return auth.provider !== 'none' && Boolean(auth.url && auth.anonKey);
}

export function hasHostedApi(): boolean {
  return Boolean(distributionProductConfig.hostedApiBaseUrl.trim());
}

export function hasNewsletter(): boolean {
  return Boolean(distributionProductConfig.newsletterUrl.trim());
}

export function resolveUpdateFeed(
  updates: DistributionProductConfig['updates'],
  internal: boolean,
): GenericServerOptions | S3Options | null {
  if (updates.provider === 'generic' && !internal) {
    // An invalid public URL must never select the internal storage configuration.
    if (typeof updates.url !== 'string' || !updates.url.startsWith('https://')) return null;
    try {
      const url = new URL(updates.url);
      if (url.username || url.password || url.search || url.hash) {
        return null;
      }
      return { provider: 'generic', url: url.href, useMultipleRangeRequest: false };
    } catch {
      return null;
    }
  }

  // Internal builds share the official profile but keep their separate S3 path.
  if (updates.provider !== 's3' && updates.provider !== 'generic') return null;
  const path = internal ? updates.internalPath : updates.path;
  if (!updates.bucket || !updates.endpoint || !path || !updates.region) return null;
  // Keep local HTTP mirrors working while rejecting malformed provider addresses.
  try {
    const endpoint = new URL(updates.endpoint);
    if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  return {
    provider: 's3',
    bucket: updates.bucket,
    region: updates.region,
    acl: updates.acl || undefined,
    endpoint: updates.endpoint,
    path,
  };
}

export function hasUpdateFeed(internal = false): boolean {
  return resolveUpdateFeed(distributionProductConfig.updates, internal) !== null;
}
