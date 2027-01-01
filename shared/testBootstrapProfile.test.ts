import { describe, expect, test } from 'bun:test';

import { buildTestBootstrapProfile } from './testBootstrapProfile';

describe('buildTestBootstrapProfile', () => {
  test('uses the local test model without account credentials', () => {
    const profile = buildTestBootstrapProfile();

    expect(profile.id).toBe('test-default-profile');
    expect(profile.name).toBe('Test Default');
    expect(profile.provider).toBe('local');
    expect(profile.modelId).toBe('test-model');
  });
});
