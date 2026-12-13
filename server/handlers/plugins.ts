import type { v2 } from './codex-generated-types/index';
import type {
  CodexPluginDetail,
  CodexPluginDetailApp,
  CodexPluginInterface,
  CodexPluginListResult,
  CodexPluginMarketplace,
  CodexPluginSource,
  CodexPluginSummary,
  MarketplaceAddRequest,
  MarketplaceAddResult,
  MarketplaceRemoveRequest,
  MarketplaceUpgradeRequest,
  PluginInstallRequest,
  PluginInstallResult,
  PluginReadRequest,
  PluginSetEnabledRequest,
  PluginsListRequest,
  PluginUninstallRequest,
} from '../../shared/types/plugin';
import { getCodexService } from '../utils/codexServiceBridge';
import { getCurrentWorkspace } from '../utils/workspace';
import { broadcastEvent } from './broadcast';
import { invalidateSkillsCache } from './skills';

const DEFAULT_UNINSTALLED_REMOTE_LIMIT = 48;

function mapPluginInterface(iface: v2.PluginInterface | null): CodexPluginInterface | null {
  if (!iface) return null;
  return {
    displayName: iface.displayName ?? null,
    shortDescription: iface.shortDescription ?? null,
    longDescription: iface.longDescription ?? null,
    developerName: iface.developerName ?? null,
    category: iface.category ?? null,
    capabilities: Array.isArray(iface.capabilities) ? iface.capabilities : [],
    websiteUrl: iface.websiteUrl ?? null,
    privacyPolicyUrl: iface.privacyPolicyUrl ?? null,
    termsOfServiceUrl: iface.termsOfServiceUrl ?? null,
    defaultPrompt: Array.isArray(iface.defaultPrompt) ? iface.defaultPrompt : null,
    brandColor: iface.brandColor ?? null,
    composerIcon: iface.composerIcon ?? null,
    composerIconUrl: iface.composerIconUrl ?? null,
    logo: iface.logo ?? null,
    logoDark: iface.logoDark ?? null,
    logoUrl: iface.logoUrl ?? null,
    logoUrlDark: iface.logoUrlDark ?? null,
    screenshots: Array.isArray(iface.screenshots) ? iface.screenshots : [],
    screenshotUrls: Array.isArray(iface.screenshotUrls) ? iface.screenshotUrls : [],
  };
}

function mapPluginSummary(
  plugin: v2.PluginSummary,
  marketplaceName: string,
  marketplacePath: string | null,
  featuredIds: ReadonlySet<string>,
): CodexPluginSummary {
  return {
    id: plugin.id,
    remotePluginId: plugin.remotePluginId ?? null,
    version: plugin.version ?? null,
    localVersion: plugin.localVersion ?? null,
    name: plugin.name,
    marketplaceName,
    marketplacePath,
    source: plugin.source as CodexPluginSource,
    installed: Boolean(plugin.installed),
    installedAt: plugin.installedAt ?? null,
    enabled: Boolean(plugin.enabled),
    installPolicy: plugin.installPolicy,
    authPolicy: plugin.authPolicy,
    availability: plugin.availability,
    eligiblePlanTypes: plugin.eligiblePlanTypes ?? null,
    interface: mapPluginInterface(plugin.interface),
    keywords: Array.isArray(plugin.keywords) ? plugin.keywords : [],
    featured: featuredIds.has(plugin.id),
  };
}

function mapAppSummary(app: v2.AppSummary): CodexPluginDetailApp {
  return {
    id: app.id,
    name: app.name,
    description: app.description ?? null,
    installUrl: app.installUrl ?? null,
    category: app.category ?? null,
  };
}

function matchesPluginQuery(plugin: CodexPluginSummary, query: string): boolean {
  if (!query) return true;
  const iface = plugin.interface;
  const haystacks = [
    iface?.displayName,
    plugin.name,
    plugin.id,
    iface?.shortDescription,
    iface?.category,
    iface?.developerName,
    ...plugin.keywords,
  ];
  return haystacks.some((value) => typeof value === 'string' && value.toLowerCase().includes(query));
}

function notifyPluginsUpdated(): void {
  invalidateSkillsCache();
  broadcastEvent('plugins:changed', {});
  broadcastEvent('skills:changed', {});
}

export function filterAndCapPluginListResponse(
  response: v2.PluginListResponse,
  options: { query?: string; limit?: number } = {},
): CodexPluginListResult {
  const query = options.query?.trim().toLowerCase() ?? '';
  const uninstalledLimit = Math.max(0, options.limit ?? DEFAULT_UNINSTALLED_REMOTE_LIMIT);
  const featuredIds = new Set<string>(response.featuredPluginIds ?? []);

  const marketplaces: CodexPluginMarketplace[] = (response.marketplaces ?? []).map((entry) => {
    const isRemote = entry.path == null;
    const mapped = (entry.plugins ?? []).map((plugin) =>
      mapPluginSummary(plugin, entry.name, entry.path ?? null, featuredIds),
    );
    const matched = query ? mapped.filter((plugin) => matchesPluginQuery(plugin, query)) : mapped;

    let selected: CodexPluginSummary[];
    if (!isRemote && !query) {
      selected = matched;
    } else {
      const alwaysKeep: CodexPluginSummary[] = [];
      const candidates: CodexPluginSummary[] = [];
      for (const plugin of matched) {
        if (plugin.installed || plugin.featured || !isRemote) {
          alwaysKeep.push(plugin);
        } else {
          candidates.push(plugin);
        }
      }
      selected = [...alwaysKeep, ...candidates.slice(0, uninstalledLimit)];
    }

    return {
      name: entry.name,
      path: entry.path ?? null,
      displayName: entry.interface?.displayName ?? null,
      isRemote,
      totalPluginCount: mapped.length,
      plugins: selected,
    };
  });

  return {
    marketplaces,
    featuredPluginIds: [...featuredIds],
    marketplaceLoadErrors: (response.marketplaceLoadErrors ?? []).map((err) => ({
      marketplacePath: err.marketplacePath,
      message: err.message,
    })),
  };
}

export async function listCodexPlugins(request: PluginsListRequest = {}): Promise<CodexPluginListResult> {
  const workspace = request.workspacePath ?? getCurrentWorkspace();
  const service = getCodexService();

  try {
    const response = await service.listPlugins({
      ...(workspace ? { cwds: [workspace] } : {}),
      ...(request.forceRefetch ? { forceRefetch: true } : {}),
    });
    return filterAndCapPluginListResponse(response, {
      query: request.query,
      limit: request.limit,
    });
  } catch (error) {
    console.warn('[plugins] Failed to list Codex/OIX plugins:', error);
    return {
      marketplaces: [],
      featuredPluginIds: [],
      marketplaceLoadErrors: [],
    };
  }
}

export async function readCodexPlugin(request: PluginReadRequest): Promise<CodexPluginDetail> {
  const service = getCodexService();
  const { plugin } = await service.readPlugin({
    pluginName: request.pluginName,
    ...(request.marketplacePath !== undefined ? { marketplacePath: request.marketplacePath } : {}),
    ...(request.remoteMarketplaceName !== undefined
      ? { remoteMarketplaceName: request.remoteMarketplaceName }
      : {}),
  });

  return {
    marketplaceName: plugin.marketplaceName,
    marketplacePath: plugin.marketplacePath ?? null,
    summary: mapPluginSummary(
      plugin.summary,
      plugin.marketplaceName,
      plugin.marketplacePath ?? null,
      new Set<string>(),
    ),
    shareUrl: plugin.shareUrl ?? null,
    description: plugin.description ?? null,
    skills: (plugin.skills ?? []).map((skill) => ({
      name: skill.name,
      description: skill.description,
      shortDescription: skill.shortDescription ?? null,
      path: skill.path ?? null,
      enabled: Boolean(skill.enabled),
    })),
    mcpServers: Array.isArray(plugin.mcpServers) ? plugin.mcpServers : [],
    apps: (plugin.apps ?? []).map(mapAppSummary),
    hookCount: Array.isArray(plugin.hooks) ? plugin.hooks.length : 0,
    scheduledTaskCount: Array.isArray(plugin.scheduledTasks) ? plugin.scheduledTasks.length : 0,
  };
}

export async function installCodexPlugin(request: PluginInstallRequest): Promise<PluginInstallResult> {
  const service = getCodexService();
  const response = await service.installPlugin({
    pluginName: request.pluginName,
    ...(request.marketplacePath !== undefined ? { marketplacePath: request.marketplacePath } : {}),
    ...(request.remoteMarketplaceName !== undefined
      ? { remoteMarketplaceName: request.remoteMarketplaceName }
      : {}),
  });
  notifyPluginsUpdated();
  return {
    authPolicy: response.authPolicy,
    appsNeedingAuth: (response.appsNeedingAuth ?? []).map(mapAppSummary),
  };
}

export async function uninstallCodexPlugin(request: PluginUninstallRequest): Promise<{ success: true }> {
  const service = getCodexService();
  await service.uninstallPlugin({ pluginId: request.pluginId });
  notifyPluginsUpdated();
  return { success: true };
}

export async function setCodexPluginEnabled(request: PluginSetEnabledRequest): Promise<{ success: true }> {
  const service = getCodexService();
  await service.setPluginEnabled(request.pluginId, request.enabled);
  notifyPluginsUpdated();
  return { success: true };
}

export async function addCodexMarketplace(request: MarketplaceAddRequest): Promise<MarketplaceAddResult> {
  const service = getCodexService();
  const response = await service.addMarketplace({
    source: request.source,
    ...(request.refName ? { refName: request.refName } : {}),
  });
  notifyPluginsUpdated();
  return {
    marketplaceName: response.marketplaceName,
    installedRoot: response.installedRoot,
    alreadyAdded: Boolean(response.alreadyAdded),
  };
}

export async function removeCodexMarketplace(request: MarketplaceRemoveRequest): Promise<{ success: true }> {
  const service = getCodexService();
  await service.removeMarketplace({ marketplaceName: request.marketplaceName });
  notifyPluginsUpdated();
  return { success: true };
}

export async function upgradeCodexMarketplace(request: MarketplaceUpgradeRequest = {}): Promise<{ success: true }> {
  const service = getCodexService();
  await service.upgradeMarketplace({
    ...(request.marketplaceName ? { marketplaceName: request.marketplaceName } : {}),
  });
  notifyPluginsUpdated();
  return { success: true };
}
