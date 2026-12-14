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
    provider: 'none' | 's3';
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

/** Temporarily disable Interpreter-hosted inference in app surfaces. */
export function hasHostedInference(): boolean {
  return false;
}

export function getNewsletterUrl(): string {
  const envUrl =
    typeof process !== 'undefined' && process.env
      ? (process.env.INTERPRETER_NEWSLETTER_URL ?? process.env.VITE_INTERPRETER_NEWSLETTER_URL ?? '')
      : '';
  return (envUrl || distributionProductConfig.newsletterUrl).trim();
}

export function hasNewsletter(): boolean {
  return Boolean(getNewsletterUrl());
}

export function hasUpdateFeed(): boolean {
  const updates = distributionProductConfig.updates;
  return updates.provider === 's3'
    && Boolean(updates.bucket && updates.endpoint && updates.path && updates.region);
}
