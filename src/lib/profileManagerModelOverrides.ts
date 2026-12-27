import type { ApiFormat, ModelConfig } from '../../shared/types/model';
import { getApiPresetBaseURL, getDefaultResponsesApiBaseURL } from '../../shared/types/provider';
import {
  DEFAULT_LOCAL_MODEL,
  getLocalDefaultBaseURL,
  inferLocalRuntime,
  LM_STUDIO_DEFAULT_MODEL_KEY,
  type LocalRuntime,
} from '../utils/localModelOptions';

export type ModelOverrideKind = 'vision' | 'fast';

export function getDefaultLocalModelId(runtime: LocalRuntime): string {
  return runtime === 'lmstudio' ? LM_STUDIO_DEFAULT_MODEL_KEY : DEFAULT_LOCAL_MODEL;
}

function getDefaultApiOverrideBaseURL(apiFormat: ApiFormat): string {
  return apiFormat === 'anthropic'
    ? getApiPresetBaseURL('anthropic')
    : getDefaultResponsesApiBaseURL();
}

export function normalizeModelOverrideConfig(
  config: ModelConfig | undefined,
  _kind: ModelOverrideKind = 'vision',
): ModelConfig | undefined {
  if (!config) {
    return undefined;
  }

  if (config.provider === 'hosted') return undefined;

  if (config.provider === 'local') {
    const runtime = inferLocalRuntime(config.baseURL);
    return {
      ...config,
      modelId: config.modelId || getDefaultLocalModelId(runtime),
      baseURL: config.baseURL?.trim() || getLocalDefaultBaseURL(runtime),
    };
  }

  if (config.provider === 'api') {
    const apiFormat = config.apiFormat ?? 'openai';
    return {
      ...config,
      apiFormat,
      baseURL: config.baseURL?.trim() || getDefaultApiOverrideBaseURL(apiFormat),
    };
  }

  return config;
}
