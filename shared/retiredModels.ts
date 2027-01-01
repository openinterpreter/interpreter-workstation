// Keep these identifiers readable for old profiles and chat history only.
export const RETIRED_MODEL_MESSAGE =
  'Interpreter hosted models are unavailable. Choose a provider in Settings > Models.';

export function isRetiredProvider(id?: string | null): boolean {
  return typeof id === 'string' && /^(?:hosted|interpreter|builtin:hosted|__app:hosted)$/.test(id.trim());
}

// The former official proxy can be saved under an arbitrary provider ID.
// Names and path suffixes on other hosts are not evidence of a retired model.
export const RETIRED_PROXY_HOST = 'oi-new-api.fly.dev';

export function isRetiredEndpoint(value: unknown): boolean {
  if (typeof value !== 'string' || !value) return false;
  try {
    const url = new URL(value);
    return url.hostname.toLowerCase().replace(/\.$/, '') === RETIRED_PROXY_HOST;
  } catch {
    return false;
  }
}

export function isRetiredProfileId(id: string): boolean {
  return /^(?:(?:onboarding|auto|builtin):hosted(?:-|$)|(?:onboarding:)?interpreter-(?:smart|fast)$|builtin:(?:smart|fast)$)/.test(id);
}

export type RetiredSelections = { default?: true; fast?: true };

export function isRetiredModel(config: {
  baseURL?: string;
  customEndpoint?: string;
  provider?: string;
  providerId?: string;
  codexProfileId?: string;
  model?: string;
  modelId?: string;
}): boolean {
  const model = config.modelId ?? config.model;
  return isRetiredEndpoint(config.baseURL) || isRetiredEndpoint(config.customEndpoint)
    || isRetiredProvider(config.provider)
    // An application API provider record may be named "interpreter". Its
    // reference is resolved against the store, not used as a native runtime ID.
    || (isRetiredProvider(config.providerId)
      && !(config.providerId === 'interpreter' && config.provider === 'api'))
    || isRetiredProvider(config.codexProfileId)
    || (typeof model === 'string' && /^interpreter-(?:smart|fast)$/.test(model.trim()));
}
