import { expect, test } from './fixtures';
import { apiCall } from './helpers';

test('retired Interpreter profiles cannot be provisioned through the desktop API', async ({ page }) => {
  const before = await apiCall(page, 'GET', '/api/profiles');
  expect(before.ok).toBe(true);
  for (const modelId of ['openai/gpt-5.4-mini', 'interpreter-fast', 'interpreter-smart']) {
    const response = await apiCall(page, 'POST', '/api/profiles', {
      id: 'retired-test', name: 'Legacy', provider: 'hosted', providerId: 'builtin:hosted',
      modelId, isBuiltin: false,
    });
    expect(response.ok).toBe(false);
  }
  const after = await apiCall(page, 'GET', '/api/profiles');
  expect(after.ok).toBe(true);
  const ids = (result: typeof after) =>
    (result.data as { profiles: Array<{ id: string }> }).profiles.map(profile => profile.id);
  expect(ids(after)).toEqual(ids(before));
});
