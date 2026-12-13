export type CodexPluginSource =
  | { type: 'local'; path: string }
  | { type: 'git'; url: string; path: string | null; refName: string | null; sha: string | null }
  | { type: 'npm'; package: string; version: string | null; registry: string | null }
  | { type: 'remote' };

export type CodexPluginAuthPolicy = 'ON_INSTALL' | 'ON_USE';
export type CodexPluginInstallPolicy = 'NOT_AVAILABLE' | 'AVAILABLE' | 'INSTALLED_BY_DEFAULT';
export type CodexPluginAvailability = 'AVAILABLE' | 'DISABLED_BY_ADMIN';

export interface CodexPluginInterface {
  displayName: string | null;
  shortDescription: string | null;
  longDescription: string | null;
  developerName: string | null;
  category: string | null;
  capabilities: string[];
  websiteUrl: string | null;
  privacyPolicyUrl: string | null;
  termsOfServiceUrl: string | null;
  defaultPrompt: string[] | null;
  brandColor: string | null;
  composerIcon: string | null;
  composerIconUrl: string | null;
  logo: string | null;
  logoDark: string | null;
  logoUrl: string | null;
  logoUrlDark: string | null;
  screenshots: string[];
  screenshotUrls: string[];
}

export interface CodexPluginSummary {
  id: string;
  remotePluginId: string | null;
  version: string | null;
  localVersion: string | null;
  name: string;
  marketplaceName: string;
  marketplacePath: string | null;
  source: CodexPluginSource;
  installed: boolean;
  installedAt: number | null;
  enabled: boolean;
  installPolicy: CodexPluginInstallPolicy;
  authPolicy: CodexPluginAuthPolicy;
  availability: CodexPluginAvailability;
  eligiblePlanTypes: string[] | null;
  interface: CodexPluginInterface | null;
  keywords: string[];
  featured: boolean;
}

export interface CodexPluginMarketplace {
  name: string;
  path: string | null;
  displayName: string | null;
  isRemote: boolean;
  totalPluginCount: number;
  plugins: CodexPluginSummary[];
}

export interface CodexPluginListResult {
  marketplaces: CodexPluginMarketplace[];
  featuredPluginIds: string[];
  marketplaceLoadErrors: Array<{ marketplacePath: string; message: string }>;
}

export interface CodexPluginDetailSkill {
  name: string;
  description: string;
  shortDescription?: string | null;
  path: string | null;
  enabled: boolean;
}

export interface CodexPluginDetailApp {
  id: string;
  name: string;
  description: string | null;
  installUrl: string | null;
  category: string | null;
}

export interface CodexPluginDetail {
  marketplaceName: string;
  marketplacePath: string | null;
  summary: CodexPluginSummary;
  shareUrl: string | null;
  description: string | null;
  skills: CodexPluginDetailSkill[];
  mcpServers: string[];
  apps: CodexPluginDetailApp[];
  hookCount: number;
  scheduledTaskCount: number;
}

export interface PluginsListRequest {
  workspacePath?: string | null;
  query?: string;
  limit?: number;
  forceRefetch?: boolean;
}

export interface PluginReadRequest {
  pluginName: string;
  marketplacePath?: string | null;
  remoteMarketplaceName?: string | null;
}

export interface PluginInstallRequest {
  pluginName: string;
  marketplacePath?: string | null;
  remoteMarketplaceName?: string | null;
}

export interface PluginInstallResult {
  authPolicy: CodexPluginAuthPolicy;
  appsNeedingAuth: CodexPluginDetailApp[];
}

export interface PluginUninstallRequest {
  pluginId: string;
}

export interface PluginSetEnabledRequest {
  pluginId: string;
  enabled: boolean;
}

export interface MarketplaceAddRequest {
  source: string;
  refName?: string | null;
}

export interface MarketplaceAddResult {
  marketplaceName: string;
  installedRoot: string;
  alreadyAdded: boolean;
}

export interface MarketplaceRemoveRequest {
  marketplaceName: string;
}

export interface MarketplaceUpgradeRequest {
  marketplaceName?: string | null;
}
