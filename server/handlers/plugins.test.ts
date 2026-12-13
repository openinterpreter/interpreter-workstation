import { describe, expect, mock, test } from 'bun:test';
import type { v2 } from './codex-generated-types/index';

const mockSetPluginEnabled = mock(async (_pluginId: string, _enabled: boolean) => {});
const mockListPlugins = mock(async () => ({
  marketplaces: [],
  featuredPluginIds: [],
  marketplaceLoadErrors: [],
}));

mock.module('../utils/codexServiceBridge', () => ({
  getCodexService: () => ({
    listPlugins: mockListPlugins,
    setPluginEnabled: mockSetPluginEnabled,
  }),
}));

mock.module('./skills', () => ({
  invalidateSkillsCache: () => {},
}));

mock.module('./broadcast', () => ({
  broadcastEvent: () => {},
}));

const { filterAndCapPluginListResponse, setCodexPluginEnabled } = await import('./plugins');

function makeRemotePlugin(id: string, displayName: string, options: { installed?: boolean } = {}): v2.PluginSummary {
  return {
    id,
    remotePluginId: `remote_${id}`,
    version: '1.0.0',
    localVersion: null,
    name: displayName.toLowerCase(),
    shareContext: null,
    source: { type: 'remote' },
    installed: Boolean(options.installed),
    installedAt: options.installed ? 1700000000 : null,
    enabled: Boolean(options.installed),
    installPolicy: 'AVAILABLE',
    installPolicySource: null,
    mustShowInstallationInterstitial: false,
    authPolicy: 'ON_INSTALL',
    availability: 'AVAILABLE',
    disabledReason: null,
    eligiblePlanTypes: null,
    interface: {
      displayName,
      shortDescription: `${displayName} integration`,
      longDescription: null,
      developerName: 'OpenAI',
      category: 'Productivity',
      capabilities: [],
      websiteUrl: null,
      privacyPolicyUrl: null,
      termsOfServiceUrl: null,
      defaultPrompt: null,
      brandColor: null,
      composerIcon: null,
      composerIconUrl: null,
      logo: null,
      logoDark: null,
      logoUrl: `https://example.com/${displayName.toLowerCase()}.png`,
      logoUrlDark: null,
      screenshots: [],
      screenshotUrls: [],
    },
    keywords: [displayName.toLowerCase()],
  };
}

describe('plugins handler', () => {
  test('keeps installed and featured remote plugins while capping uninstalled remote catalog results', () => {
    const remotePlugins: v2.PluginSummary[] = [
      makeRemotePlugin('installed-one@openai-curated-remote', 'Installed One', { installed: true }),
      makeRemotePlugin('featured-one@openai-curated-remote', 'Featured One'),
      ...Array.from({ length: 60 }, (_, idx) =>
        makeRemotePlugin(`extra-${idx}@openai-curated-remote`, `Extra Tool ${idx}`),
      ),
    ];

    const filtered = filterAndCapPluginListResponse({
      marketplaces: [
        {
          name: 'openai-curated-remote',
          path: null,
          interface: { displayName: 'OpenAI Marketplace' },
          plugins: remotePlugins,
        },
      ],
      featuredPluginIds: ['featured-one@openai-curated-remote'],
      marketplaceLoadErrors: [],
    }, { limit: 10 });

    expect(filtered.marketplaces).toHaveLength(1);
    expect(filtered.marketplaces[0].totalPluginCount).toBe(62);
    expect(filtered.marketplaces[0].plugins.map((p) => p.id)).toEqual([
      'installed-one@openai-curated-remote',
      'featured-one@openai-curated-remote',
      ...Array.from({ length: 10 }, (_, idx) => `extra-${idx}@openai-curated-remote`),
    ]);

    const searched = filterAndCapPluginListResponse({
      marketplaces: [
        {
          name: 'openai-curated-remote',
          path: null,
          interface: { displayName: 'OpenAI Marketplace' },
          plugins: remotePlugins,
        },
      ],
      featuredPluginIds: ['featured-one@openai-curated-remote'],
      marketplaceLoadErrors: [],
    }, { query: 'Tool 59', limit: 10 });

    expect(searched.marketplaces[0].plugins.map((p) => p.id)).toEqual([
      'extra-59@openai-curated-remote',
    ]);
  });

  test('forwards plugin enablement through CodexService.setPluginEnabled', async () => {
    await setCodexPluginEnabled({
      pluginId: 'linear@openai-curated-remote',
      enabled: false,
    });

    expect(mockSetPluginEnabled).toHaveBeenCalledWith('linear@openai-curated-remote', false);
  });
});
