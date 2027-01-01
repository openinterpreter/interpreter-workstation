// Keep these identifiers readable for old profiles and chat history only.
export const RETIRED_MODEL_MESSAGE =
  'Interpreter hosted models are unavailable. Choose a provider in Settings > Models.';

export function isRetiredProvider(id?: string | null): boolean {
  return typeof id === 'string' && /^(?:hosted|interpreter|builtin:hosted|__app:hosted)$/.test(id.trim());
}

export function isRetiredModel(config: {
  provider?: string;
  providerId?: string;
  codexProfileId?: string;
  model?: string;
  modelId?: string;
}): boolean {
  const model = config.modelId ?? config.model;
  return isRetiredProvider(config.provider)
    || isRetiredProvider(config.providerId)
    || isRetiredProvider(config.codexProfileId)
    || (typeof model === 'string' && /^interpreter-(?:smart|fast)$/.test(model.trim()));
}
