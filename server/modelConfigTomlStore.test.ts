import { describe, expect, test } from 'bun:test';

import { RETIRED_PROXY_HOST } from '../shared/retiredModels';
import type { Profile } from '../shared/types/profile';
import { API_PROVIDER_MODEL_DEFAULTS } from '../shared/types/modelDefaults';
import {
  createDefaultModelConfigState,
  repairModelConfigState,
  recoverLoadedModelConfigState,
} from './modelConfigTomlStore';

function buildState(profiles: Profile[]) {
  const baseState = createDefaultModelConfigState();
  return {
    ...baseState,
    profiles,
  };
}

describe('modelConfigTomlStore recovery', () => {
  test('exact legacy-only smart and fast selections require a new provider', () => {
    const state = buildState((['smart', 'fast'] as const).map(slot => ({
      id: `builtin:${slot}`, name: slot, provider: 'hosted', providerId: 'builtin:hosted',
      modelId: `interpreter-${slot}`, isBuiltin: true,
    })));
    state.defaultProfileId = 'builtin:smart';
    state.fastProfileId = 'builtin:fast';
    state.providers['builtin:hosted'] = { id: 'builtin:hosted', name: 'Hosted', type: 'hosted', createdAt: 0, updatedAt: 0 };
    recoverLoadedModelConfigState(state, []);
    expect(state.profiles).toEqual([]);
    expect(state.providers['builtin:hosted']).toBeUndefined();
    expect(state.defaultProfileId).toBeNull();
    expect(state.fastProfileId).toBeNull();
    expect(state.retiredSelections).toEqual({ default: true, fast: true });
  });

  test('a stale hosted reference on a remote profile requires selection before reuse', () => {
    const state = buildState([{ id: 'mine', name: 'Remote', provider: 'api', modelId: 'mine',
      baseURL: 'https://example.test/v0/openrouter', providerId: 'builtin:hosted', isBuiltin: false }]);
    state.defaultProfileId = state.fastProfileId = 'mine';
    recoverLoadedModelConfigState(state, []);
    expect(state.profiles[0]?.baseURL).toBe('https://example.test/v0/openrouter');
    expect(state.defaultProfileId).toBeNull();
    expect(state.fastProfileId).toBeNull();
    expect(state.retiredSelections).toEqual({ default: true, fast: true });
  });

  test('a stale ID cannot turn the old proxy into a direct API or local endpoint', () => {
    for (const provider of ['api', 'local'] as const) {
      const baseURL = `https://${RETIRED_PROXY_HOST}/v0/openrouter`;
      const state = buildState([
        { id: 'old', name: 'Renamed', provider, modelId: 'vendor/model', isBuiltin: false,
          providerId: 'builtin:hosted', baseURL },
        { id: 'alias', name: 'Renamed', provider, modelId: 'vendor/model', isBuiltin: false,
          providerId: 'other' },
      ]);
      state.providers.other = { id: 'other', name: 'Other', type: 'api', baseURL, createdAt: 1, updatedAt: 1 };
      state.defaultProfileId = 'old';
      recoverLoadedModelConfigState(state, []);
      expect(state.profiles).toEqual([]);
      expect(state.defaultProfileId).toBeNull();
    }
  });

  test('preserves local-only profiles and explicit defaults through repeat recovery', () => {
    const state = buildState([{ id: 'mine', name: 'Interpreter', provider: 'local', modelId: 'mine',
      baseURL: 'http://localhost:11434/v1', isBuiltin: false }]);
    state.defaultProfileId = state.fastProfileId = 'mine';
    const before = structuredClone(state);
    expect(recoverLoadedModelConfigState(state, [])).toBe(false);
    expect(state).toEqual(before);
  });

  test('retired selections do not promote a paid provider during normalization', () => {
    const state = buildState([
      { id: 'paid', name: 'Paid', isBuiltin: false, provider: 'openai-oauth', modelId: 'example' },
      { id: 'old', name: 'Old', isBuiltin: false, provider: 'hosted', modelId: 'interpreter-smart' },
    ]);
    state.defaultProfileId = state.fastProfileId = 'old';
    repairModelConfigState(state);
    recoverLoadedModelConfigState(state, []);
    expect(state.defaultProfileId).toBeNull();
    expect(state.fastProfileId).toBeNull();
    expect(state.profiles.map(p => p.id)).toEqual(['paid']);
  });

  test.each(['direct', 'linked'])('retains a %s custom gateway with an ambiguous model ID for editing only', kind => {
    const baseURL = 'https://gateway.example.test/v0/openrouter';
    const state = buildState([
      { id: 'other', name: 'Other', isBuiltin: false, provider: 'openai-oauth', modelId: 'ordinary' },
      { id: 'mine', name: 'Interpreter', isBuiltin: false, provider: 'api', modelId: 'interpreter-fast',
        ...(kind === 'direct' ? { baseURL } : { providerId: 'gateway' }) },
    ]);
    state.providers.gateway = { id: 'gateway', name: 'Interpreter', type: 'api', baseURL, createdAt: 1, updatedAt: 1 };
    state.defaultProfileId = state.fastProfileId = 'mine';
    const before = structuredClone(state);
    for (let i = 0; i < 2; i++) {
      const issues: string[] = [];
      expect(recoverLoadedModelConfigState(state, issues)).toBe(i === 0);
      expect(issues).toEqual([]);
      expect(state.profiles).toEqual(before.profiles);
      expect(state.providers).toEqual(before.providers);
      expect(state.defaultProfileId).toBeNull();
      expect(state.fastProfileId).toBeNull();
      expect(state.retiredSelections).toEqual({ default: true, fast: true });
    }
    state.profiles[1].modelId = 'custom';
    state.defaultProfileId = 'mine';
    repairModelConfigState(state);
    expect(state.defaultProfileId).toBe('mine');
    expect(state.retiredSelections).toEqual({ fast: true });
  });

  test('preserves a custom provider and profile named Interpreter with the same path suffix', () => {
    const baseURL = 'https://example.test/v0/openrouter';
    const state = buildState([
      { id: 'mine', name: 'Interpreter', isBuiltin: false, provider: 'api', providerId: 'interpreter', modelId: 'custom', baseURL },
    ]);
    state.profiles.push({ id: 'linked', name: 'Interpreter', isBuiltin: false, provider: 'api',
      providerId: 'interpreter', modelId: 'linked' });
    state.providers.interpreter = { id: 'interpreter', name: 'Interpreter', type: 'api', baseURL, createdAt: 1, updatedAt: 1 };
    state.defaultProfileId = 'mine';
    const before = structuredClone(state);
    repairModelConfigState(state);
    recoverLoadedModelConfigState(state, []);
    expect(state).toEqual(before);
  });

  test('starts empty and retires aliases, provider references and nested overrides on upgrade', () => {
    const state = createDefaultModelConfigState();
    expect(state.profiles).toEqual([]);
    expect(state.providers['builtin:hosted']).toBeUndefined();
    const legacy = { provider: 'hosted' as const, providerId: 'builtin:hosted', modelId: 'interpreter-smart' };
    state.profiles.push(
      { id: 'legacy', name: 'Legacy', isBuiltin: false, ...legacy },
      { id: 'local', name: 'Local', isBuiltin: false, provider: 'local', modelId: 'my-model',
        baseURL: 'http://localhost:11434/v1', providerId: 'builtin:hosted', fastModel: legacy, visionModel: legacy },
      { id: 'external', name: 'External', isBuiltin: false, provider: 'openai-oauth', modelId: 'example' },
    );
    state.defaultProfileId = 'external';
    state.fastProfileId = 'legacy';
    expect(repairModelConfigState(state)).toBe(true);
    expect(state.profiles.map(profile => profile.id)).toEqual(['local', 'external']);
    expect(state.profiles[0]?.providerId).not.toBe("builtin:hosted");
    expect(state.profiles[0]?.fastModel).toBeUndefined();
    expect(state.profiles[0]?.visionModel).toBeUndefined();
    expect(state.defaultProfileId).toBe('external');
    expect(state.fastProfileId).toBeNull();
    expect(state.profiles[0]?.requiresVisionSelection).toBe(true);
    expect(repairModelConfigState(state)).toBe(false);
  });

  test('recovers known API profiles from matching environment keys', () => {
    const originalOpenAiApiKey = process.env.OPENAI_API_KEY;
    const originalOpenRouterApiKey = process.env.OPENROUTER_API_KEY;
    const originalGroqApiKey = process.env.GROQ_API_KEY;
    const originalDeepSeekApiKey = process.env.DEEPSEEK_API_KEY;

    process.env.OPENAI_API_KEY = 'sk-openai-env';
    process.env.OPENROUTER_API_KEY = 'sk-openrouter-env';
    process.env.GROQ_API_KEY = 'sk-groq-env';
    process.env.DEEPSEEK_API_KEY = 'sk-deepseek-env';

    try {
      const state = buildState([
        {
          id: 'custom:openai-api',
          name: 'OpenAI API',
          provider: 'api',
          modelId: 'gpt-5.4',
          baseURL: 'https://api.openai.com/v1',
          isBuiltin: false,
        },
        {
          id: 'custom:openrouter-api',
          name: 'OpenRouter API',
          provider: 'api',
          modelId: 'openai/gpt-5.4',
          baseURL: 'https://openrouter.ai/api/v1',
          isBuiltin: false,
        },
        {
          id: 'custom:groq-api',
          name: 'Groq API',
          provider: 'api',
          modelId: 'llama-3.3-70b-versatile',
          baseURL: 'https://api.groq.com/openai/v1',
          isBuiltin: false,
        },
        {
          id: 'custom:deepseek-api',
          name: 'DeepSeek API',
          provider: 'api',
          modelId: 'deepseek-v4-flash',
          baseURL: 'https://api.deepseek.com',
          isBuiltin: false,
        },
      ]);
      const issues: string[] = [];

      const modified = recoverLoadedModelConfigState(state, issues);

      expect(modified).toBe(true);
      expect(state.profiles).toEqual([
        expect.objectContaining({
          id: 'custom:openai-api',
          environmentKey: 'OPENAI_API_KEY',
          codexProfileId: 'openai-api',
        }),
        expect.objectContaining({
          id: 'custom:openrouter-api',
          environmentKey: 'OPENROUTER_API_KEY',
          codexProfileId: 'openrouter',
        }),
        expect.objectContaining({
          id: 'custom:groq-api',
          environmentKey: 'GROQ_API_KEY',
          codexProfileId: 'groq',
        }),
        expect.objectContaining({
          id: 'custom:deepseek-api',
          environmentKey: 'DEEPSEEK_API_KEY',
          codexProfileId: 'deepseek',
          wireApi: 'chat',
        }),
      ]);
      expect(state.profiles.every(profile => profile.apiKey === undefined)).toBe(true);
      expect(issues).toContain('Repaired profile "OpenAI API" from the saved configuration.');
      expect(issues).toContain('Repaired profile "OpenRouter API" from the saved configuration.');
      expect(issues).toContain('Repaired profile "Groq API" from the saved configuration.');
      expect(issues).toContain('Repaired profile "DeepSeek API" from the saved configuration.');
    } finally {
      if (originalOpenAiApiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalOpenAiApiKey;
      }
      if (originalOpenRouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = originalOpenRouterApiKey;
      }
      if (originalGroqApiKey === undefined) {
        delete process.env.GROQ_API_KEY;
      } else {
        process.env.GROQ_API_KEY = originalGroqApiKey;
      }
      if (originalDeepSeekApiKey === undefined) {
        delete process.env.DEEPSEEK_API_KEY;
      } else {
        process.env.DEEPSEEK_API_KEY = originalDeepSeekApiKey;
      }
    }
  });

  test('preserves future OIX API model ids instead of repairing them to a stale fallback', () => {
    const state = buildState([
      {
        id: 'onboarding:openai-gpt-5-6-sol',
        name: 'GPT-5.6-Sol',
        provider: 'api',
        modelId: 'gpt-5.6-sol',
        baseURL: 'https://api.openai.com/v1',
        environmentKey: 'OPENAI_API_KEY',
        apiFormat: 'openai',
        codexProfileId: 'openai',
        wireApi: 'responses',
        useResponsesApi: true,
        isBuiltin: false,
      },
    ]);
    const issues: string[] = [];

    const modified = recoverLoadedModelConfigState(state, issues);

    expect(modified).toBe(false);
    expect(state.profiles[0]?.modelId).toBe('gpt-5.6-sol');
    expect(state.profiles[0]?.environmentKey).toBe('OPENAI_API_KEY');
    expect(state.profiles[0]?.apiKey).toBeUndefined();
    expect(issues).toEqual([]);
  });

  test('repairs the DeepSeek preset while preserving an explicit Responses selection', () => {
    const state = buildState([
      {
        id: 'custom:deepseek-api',
        name: 'DeepSeek API',
        provider: 'api',
        modelId: 'deepseek-v4-flash',
        baseURL: 'https://api.deepseek.com',
        apiKey: 'sk-deepseek',
        apiFormat: 'openai',
        codexProfileId: 'custom',
        wireApi: 'responses',
        useResponsesApi: true,
        isBuiltin: false,
      },
    ]);
    const issues: string[] = [];

    const modified = recoverLoadedModelConfigState(state, issues);

    expect(modified).toBe(true);
    expect(state.profiles).toEqual([
      {
        id: 'custom:deepseek-api',
        name: 'DeepSeek API',
        provider: 'api',
        modelId: 'deepseek-v4-flash',
        baseURL: 'https://api.deepseek.com',
        apiKey: 'sk-deepseek',
        apiFormat: 'openai',
        codexProfileId: 'deepseek',
        wireApi: 'responses',
        isBuiltin: false,
        useResponsesApi: true,
      },
    ]);
    expect(issues).toContain('Repaired profile "DeepSeek API" from the saved configuration.');
  });

  test('repairs API profiles when base URL and API key are still present', () => {
    const state = buildState([
      {
        id: 'custom:broken-api',
        name: 'Broken API',
        provider: 'api',
        providerId: 'custom:missing-provider',
        modelId: '',
        baseURL: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        isBuiltin: false,
      },
    ]);
    const issues: string[] = [];

    const modified = recoverLoadedModelConfigState(state, issues);

    expect(modified).toBe(true);
    expect(state.profiles).toEqual([
      {
        id: 'custom:broken-api',
        name: 'Broken API',
        provider: 'api',
        modelId: API_PROVIDER_MODEL_DEFAULTS.openai,
        baseURL: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        apiFormat: 'openai',
        codexProfileId: 'openai-api',
        wireApi: 'responses',
        isBuiltin: false,
        useResponsesApi: true,
      },
    ]);
    expect(state.defaultProfileId).toBeNull();
    expect(state.fastProfileId).toBeNull();
    expect(state.retiredSelections).toEqual({ default: true, fast: true });
    expect(issues).toContain('Repaired profile "Broken API" from the saved configuration.');
  });

  test('keeps custom API profiles without API keys so they remain editable', () => {
    const state = buildState([
      {
        id: 'custom:unrecoverable-api',
        name: 'Unrecoverable API',
        provider: 'api',
        modelId: 'custom-model',
        baseURL: 'https://example.com/v1',
        isBuiltin: false,
      },
    ]);
    const issues: string[] = [];

    const modified = recoverLoadedModelConfigState(state, issues);

    expect(modified).toBe(false);
    expect(state.profiles).toEqual([
      {
        id: 'custom:unrecoverable-api',
        name: 'Unrecoverable API',
        provider: 'api',
        modelId: 'custom-model',
        baseURL: 'https://example.com/v1',
        isBuiltin: false,
      },
    ]);
    expect(state.defaultProfileId).toBeNull();
    expect(state.fastProfileId).toBeNull();
    expect(issues).toEqual([]);
  });

  test('removes known API profiles without saved or environment keys', () => {
    const originalOpenAiApiKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    try {
      const state = buildState([
        {
          id: 'custom:unrecoverable-openai-api',
          name: 'Unrecoverable OpenAI API',
          provider: 'api',
          modelId: 'gpt-5.4',
          baseURL: 'https://api.openai.com/v1',
          isBuiltin: false,
        },
        {
          id: 'custom:editable-custom-api',
          name: 'Editable Custom API',
          provider: 'api',
          modelId: 'custom-model',
          baseURL: 'https://example.com/v1',
          isBuiltin: false,
        },
      ]);
      const issues: string[] = [];

      const modified = recoverLoadedModelConfigState(state, issues);

      expect(modified).toBe(true);
      expect(state.profiles).toEqual([
        {
          id: 'custom:editable-custom-api',
          name: 'Editable Custom API',
          provider: 'api',
          modelId: 'custom-model',
          baseURL: 'https://example.com/v1',
          isBuiltin: false,
        },
      ]);
      expect(issues).toContain('Removed profile "Unrecoverable OpenAI API" because it could not be repaired from the saved configuration.');
    } finally {
      if (originalOpenAiApiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalOpenAiApiKey;
      }
    }
  });

  test('removes invalid hosted profiles and drops invalid hosted nested overrides', () => {
    const originalOpenAiApiKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    try {
      const state = buildState([
        {
          id: 'custom:fast-hosted',
          name: 'Fast Hosted',
          provider: 'hosted',
          providerId: 'custom:missing-provider',
          modelId: 'not-a-real-model',
          isBuiltin: false,
          fastModel: {
            provider: 'hosted',
            providerId: 'custom:missing-provider',
            modelId: 'bad-fast-model',
          },
          visionModel: {
            provider: 'api',
            modelId: 'gpt-5.4',
            baseURL: 'https://api.openai.com/v1',
          },
        },
        {
          id: 'custom:valid-openai-oauth',
          name: 'OpenAI OAuth',
          provider: 'openai-oauth',
          providerId: 'builtin:openai-oauth',
          modelId: 'gpt-5.4-mini',
          isBuiltin: false,
        },
      ]);

      state.defaultProfileId = 'custom:fast-hosted';
      state.fastProfileId = 'custom:fast-hosted';

      const issues: string[] = [];

      const modified = recoverLoadedModelConfigState(state, issues);

      expect(modified).toBe(true);
      expect(state.profiles).toEqual([
        {
          id: 'custom:valid-openai-oauth',
          name: 'OpenAI OAuth',
          provider: 'openai-oauth',
          providerId: 'builtin:openai-oauth',
          modelId: 'gpt-5.4-mini',
          isBuiltin: false,
        },
      ]);
      expect(state.defaultProfileId).toBeNull();
      expect(state.fastProfileId).toBeNull();
      expect(issues).toEqual([]);
    } finally {
      if (originalOpenAiApiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalOpenAiApiKey;
      }
    }
  });

  test('returns to model selection when all saved profiles are invalid hosted entries', () => {
    const state = buildState([
      {
        id: 'custom:broken-hosted-a',
        name: 'Broken Hosted A',
        provider: 'hosted',
        modelId: 'not-a-real-model',
        isBuiltin: false,
      },
      {
        id: 'custom:broken-hosted-b',
        name: 'Broken Hosted B',
        provider: 'hosted',
        modelId: 'also-not-real',
        isBuiltin: false,
      },
    ]);
    const issues: string[] = [];

    const modified = recoverLoadedModelConfigState(state, issues);

    expect(modified).toBe(true);
    expect(state.profiles).toEqual([]);
    expect(state.defaultProfileId).toBeNull();
    expect(state.fastProfileId).toBeNull();
    expect(issues).toEqual([]);
    expect(state.retiredSelections).toEqual({ default: true, fast: true });
  });

  test('repairs malformed local baseURL values to the default local URL', () => {
    const malformedBaseUrls = ['', 123, { foo: 'bar' }, 'not-a-url'];

    for (const malformedBaseURL of malformedBaseUrls) {
      const state = buildState([
        {
          id: `custom:local-${String(malformedBaseURL)}`,
          name: 'Broken Local',
          provider: 'local',
          modelId: 'qwen3.5:4b',
          baseURL: malformedBaseURL as unknown as string,
          isBuiltin: false,
        },
      ]);
      const issues: string[] = [];

      const modified = recoverLoadedModelConfigState(state, issues);

      expect(modified).toBe(true);
      expect(state.profiles[0]).toMatchObject({
        provider: 'local',
        providerId: 'builtin:local',
        modelId: 'qwen3.5:4b',
        baseURL: 'http://localhost:11434/v1',
      });
      expect(issues).toContain('Repaired profile "Broken Local" from the saved configuration.');
    }
  });

  test('repairs legacy local baseURL values without /v1', () => {
    const state = buildState([
      {
        id: 'custom:legacy-local',
        name: 'Legacy Local',
        provider: 'local',
        modelId: 'qwen2.5:7b',
        baseURL: 'http://localhost:11434',
        codexProfileId: 'ollama',
        isBuiltin: false,
        fastModel: {
          provider: 'local',
          modelId: 'qwen2.5:3b',
          baseURL: 'http://localhost:11434',
        },
      },
      {
        id: 'custom:legacy-lmstudio',
        name: 'Legacy LM Studio',
        provider: 'local',
        modelId: 'qwen/qwen3.5-4b',
        baseURL: 'http://localhost:1234',
        codexProfileId: 'lmstudio',
        isBuiltin: false,
        visionModel: {
          provider: 'local',
          modelId: 'qwen/qwen3.5-vl-4b',
          baseURL: 'http://localhost:1234',
        },
      },
    ]);
    const issues: string[] = [];

    const modified = recoverLoadedModelConfigState(state, issues);

    expect(modified).toBe(true);
    expect(state.profiles).toEqual([
      expect.objectContaining({
        id: 'custom:legacy-local',
        baseURL: 'http://localhost:11434/v1',
        codexProfileId: 'ollama',
        fastModel: expect.objectContaining({
          baseURL: 'http://localhost:11434/v1',
        }),
      }),
      expect.objectContaining({
        id: 'custom:legacy-lmstudio',
        baseURL: 'http://localhost:1234/v1',
        codexProfileId: 'lmstudio',
        visionModel: expect.objectContaining({
          baseURL: 'http://localhost:1234/v1',
        }),
      }),
    ]);
    expect(issues).toContain('Repaired profile "Legacy Local" from the saved configuration.');
    expect(issues).toContain('Repaired profile "Legacy LM Studio" from the saved configuration.');
  });

  test('removes API profiles with malformed baseURL values', () => {
    const malformedBaseUrls = ['', 123, { foo: 'bar' }, 'not-a-url'];

    for (const malformedBaseURL of malformedBaseUrls) {
      const state = buildState([
        {
          id: `custom:api-${String(malformedBaseURL)}`,
          name: 'Broken API URL',
          provider: 'api',
          modelId: 'gpt-5.4',
          baseURL: malformedBaseURL as unknown as string,
          apiKey: 'sk-test',
          isBuiltin: false,
        },
      ]);
      const issues: string[] = [];

      const modified = recoverLoadedModelConfigState(state, issues);

      expect(modified).toBe(true);
      expect(state.profiles).toEqual([]);
      expect(state.defaultProfileId).toBeNull();
      expect(state.fastProfileId).toBeNull();
      expect(issues).toContain('Removed profile "Broken API URL" because it could not be repaired from the saved configuration.');
    }
  });

});
