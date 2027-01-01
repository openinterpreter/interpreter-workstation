import { describe, test } from 'bun:test';
import assert from 'node:assert/strict';

import { OPENROUTER_MODEL_OPTIONS } from '../../shared/generated/modelCatalog';
import { validateRuntimeModelId } from './runtimeModelValidation';

describe('validateRuntimeModelId', () => {
  test('rejects retired aliases and provider routes with actionable guidance', () => {
    for (const model of ['interpreter-smart', 'interpreter-fast', 'vendor/model', 'qwen3.5:9b']) {
      assert.match(validateRuntimeModelId('interpreter', model)!, /Settings > Models/);
    }
    assert.match(validateRuntimeModelId('openrouter', 'interpreter-fast')!, /Settings > Models/);
  });

  test('accepts provider/model format for openrouter provider', () => {
    const sampleIds = OPENROUTER_MODEL_OPTIONS.slice(0, 2).map((option) => option.id);
    assert.equal(sampleIds.length, 2);
    for (const modelId of sampleIds) {
      assert.equal(validateRuntimeModelId('openrouter', modelId), null);
    }
  });

  test('accepts current OpenRouter GPT-5.5 models', () => {
    assert.equal(validateRuntimeModelId('openrouter', 'openai/gpt-5.5'), null);
    assert.equal(validateRuntimeModelId('interpreter', 'openai/gpt-5.5')?.includes('unavailable'), true);
  });

  test('accepts GPT-6 and unknown future provider model IDs', () => {
    for (const modelId of [
      'openai/gpt-6-astra',
      'openai/gpt-6-sol',
      'openai/gpt-6-luna',
      'openai/gpt-7-future',
    ] as const) {
      assert.match(validateRuntimeModelId('interpreter', modelId)!, /unavailable/);
      assert.equal(validateRuntimeModelId('openrouter', modelId), null);
    }
  });


  test('rejects local-style model IDs for openrouter provider', () => {
    const error = validateRuntimeModelId('openrouter', 'qwen3.5:9b');
    assert.ok(error);
    assert.match(error!, /Invalid OpenRouter model ID 'qwen3.5:9b'/);
    assert.match(error!, /switch to a Local profile/i);
  });

  test('does not validate unrelated providers', () => {
    assert.equal(validateRuntimeModelId('ollama', 'qwen3.5:9b'), null);
    assert.equal(validateRuntimeModelId('lmstudio', 'qwen3.5-9b'), null);
    assert.equal(validateRuntimeModelId('custom-provider', 'model-name'), null);
  });


  test('accepts GPT-5 family OpenAI API models for custom/freeform tools', () => {
    for (const modelId of ['gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5.1', 'gpt-5.2', 'gpt-5.3-codex', 'gpt-5.4', 'gpt-5.5'] as const) {
      assert.equal(validateRuntimeModelId('openai-api', modelId), null);
      assert.equal(validateRuntimeModelId('openai', modelId), null);
    }
  });

  test('accepts OpenRouter-style GPT-5 IDs for OpenAI API custom/freeform tools', () => {
    assert.equal(validateRuntimeModelId('openai-api', 'openai/gpt-5.4'), null);
  });

  test('rejects empty model ID', () => {
    assert.equal(validateRuntimeModelId('interpreter', ''), 'Model is required.');
    assert.equal(validateRuntimeModelId('openrouter', '   '), 'Model is required.');
  });

  test('rejects malformed hosted model IDs', () => {
    assert.match(validateRuntimeModelId('interpreter', 'not a model')!, /unavailable/);
    assert.match(validateRuntimeModelId('openrouter', 'openai//gpt-6-astra')!, /Invalid OpenRouter model ID/);
  });
});
