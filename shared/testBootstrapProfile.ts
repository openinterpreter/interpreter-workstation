import type { Profile } from './types/profile';

export function buildTestBootstrapProfile(): Profile {
  return {
    id: 'test-default-profile',
    name: 'Test Default',
    isBuiltin: false,
    provider: 'local',
    codexProfileId: 'ollama',
    baseURL: 'http://localhost:11434/v1',
    modelId: 'test-model',
  };
}
