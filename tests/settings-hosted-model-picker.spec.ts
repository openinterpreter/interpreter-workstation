import { test, expect } from './fixtures';
import { clearUserConfig, waitForAppReady, apiCall, deleteProfile } from './helpers';
import { sel } from './selectors';

test.describe.configure({ timeout: 120000 });

test('Settings > Models hides hosted inference and persists API model selection', async ({ page }) => {
  const hostedProfileId = `test-hosted-hidden-${Date.now()}`;
  const apiProfileId = `test-api-picker-${Date.now()}`;
  let hostedCreated = false;
  let apiCreated = false;

  try {
    await clearUserConfig(page);
    await waitForAppReady(page);
    // The legacy sidebar is available in Advanced mode; Simple is the default.
    await page.evaluate(() => (window as any).electron.uiSettings.setAdvancedMode(true));
    await expect(page.locator('.app-workspace-shell')).toBeVisible();

    const hostedResponse = await apiCall(page, 'POST', '/api/profiles', {
      id: hostedProfileId,
      name: 'Hidden Hosted Picker Test',
      modelId: 'interpreter-smart',
      isBuiltin: false,
      provider: 'hosted',
      providerId: 'builtin:hosted',
    });
    expect(hostedResponse.ok).toBe(true);
    hostedCreated = true;

    const apiResponse = await apiCall(page, 'POST', '/api/profiles', {
      id: apiProfileId,
      name: 'API Picker Test',
      modelId: 'claude-sonnet-5-5',
      isBuiltin: false,
      provider: 'api',
      codexProfileId: 'anthropic',
      apiPreset: 'anthropic',
      apiFormat: 'anthropic',
      apiKey: 'sk-ant-test-picker-key',
      baseURL: 'https://api.anthropic.com',
    });
    expect(apiResponse.ok).toBe(true);
    apiCreated = true;

    await page.locator(sel('agentSettingsButton')).click();
    await expect(page.locator(sel('settingsPopover'))).toBeVisible({ timeout: 5000 });
    await page.locator(sel('settingsPopover')).getByRole('button', { name: 'Settings' }).press('Enter');

    await expect(page.locator(sel('settingsView'))).toBeVisible({ timeout: 10000 });
    const settingsView = page.locator(sel('settingsView'));
    const modelsTab = page.locator(sel.settingsTab('models'));
    await modelsTab.focus();
    await modelsTab.press('Enter');

    await expect(settingsView.locator(sel.profileCard(hostedProfileId))).toHaveCount(0);
    await expect(page.locator(sel.profileProviderTab('hosted'))).toHaveCount(0);

    await expect(settingsView.locator(sel.profileCard(apiProfileId))).toBeVisible({ timeout: 10000 });
    await settingsView.locator(sel.profileCard(apiProfileId)).click();

    await expect(page.locator(sel.profileProviderTab('api'))).toBeVisible({ timeout: 5000 });
    const modelSelect = page.locator('[data-testid="profile-model-select"]');
    await expect(modelSelect).toBeVisible({ timeout: 5000 });

    let targetModelId = '';
    await expect.poll(async () => {
      const values = await modelSelect.locator('option').evaluateAll((nodes) =>
        nodes.map((node) => (node as HTMLOptionElement).value).filter(Boolean),
      );
      const alternate = values.find((value) => value !== 'claude-sonnet-5-5');
      if (alternate) {
        targetModelId = alternate;
      }
      return Boolean(alternate);
    }, { timeout: 10000 }).toBe(true);

    await modelSelect.selectOption(targetModelId);

    await page.getByRole('button', { name: 'Save Changes' }).click();
    await expect.poll(async () => {
      const response = await apiCall(page, 'GET', '/api/profiles');
      const data = response.data as { profiles?: Array<{ id: string; modelId: string }> } | null;
      return data?.profiles?.find((profile) => profile.id === apiProfileId)?.modelId;
    }, { timeout: 10000 }).toBe(targetModelId);

    await expect(settingsView.locator(sel.profileCard(apiProfileId))).toBeVisible({ timeout: 10000 });
    await settingsView.locator(sel.profileCard(apiProfileId)).click();
    await expect(page.locator(sel.profileProviderTab('api'))).toBeVisible({ timeout: 5000 });
    await expect(modelSelect).toHaveValue(targetModelId, { timeout: 5000 });
  } finally {
    if (apiCreated) {
      await deleteProfile(page, apiProfileId);
    }
    if (hostedCreated) {
      await deleteProfile(page, hostedProfileId);
    }
    await page.evaluate(() => (window as any).electron.uiSettings.setAdvancedMode(false));
  }
});
