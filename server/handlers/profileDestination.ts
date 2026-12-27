import { createHash } from 'node:crypto';
import { isRetiredModel } from '../../shared/retiredModels';
import type { Profile } from '../../shared/types/profile';
import { getBuiltinProviderDefaults, getProviderBaseURL } from '../../shared/types/provider';
import type { AppConfig } from '../configStore';

// Compare public routing metadata from one merged snapshot. Never hash key
// material, headers, URL credentials or arbitrary provider configuration.
export function destinationRevision(profile: Profile, config: AppConfig): string | null {
  const provider = profile.providerId
    ? config.providers?.[profile.providerId] ?? getBuiltinProviderDefaults(profile.providerId)
    : undefined;
  if (!profile.modelId?.trim() || isRetiredModel(profile)
      || (profile.providerId && (!provider || provider.id !== profile.providerId || provider.type !== profile.provider))
      || !['local', 'api', 'openai-oauth'].includes(profile.provider)) return null;

  const inherited = provider && getProviderBaseURL(provider);
  if (inherited && isRetiredModel({ baseURL: inherited })) return null;
  const endpoint = profile.baseURL ?? inherited;
  if (profile.provider === 'api' && !endpoint) return null;
  try {
    for (const value of [profile.baseURL, inherited]) {
      if (value === undefined) continue;
      const url = new URL(value);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    }
    if (profile.baseURL && inherited && new URL(profile.baseURL).href !== new URL(inherited).href) return null;
  } catch {
    return null;
  }
  return createHash('sha256').update(JSON.stringify([
    profile.id, profile.provider, profile.modelId, profile.providerId, profile.codexProfileId,
    profile.baseURL, profile.wireApi, profile.apiFormat, profile.harness, inherited,
    provider?.updatedAt, provider?.api?.preset, provider?.api?.wireApi, provider?.api?.format,
  ])).digest('hex');
}
