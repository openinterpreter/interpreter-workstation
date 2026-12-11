import type { ToolServer } from '../api';
import type { McpStoreEntry } from '../components/tools/mcpStoreData';
import { matchStoreEntryForCandidate } from '../components/tools/mcpStoreData';
import type { SkillOption } from '../../shared/types/skill';
import { isInterpreterCliServerVisible } from '../../shared/utils/interpreterToolSurface';

export type PluginCapability = 'connector' | 'skill';

export type PluginSource = 'builtin' | 'workspace' | 'personal' | 'catalog' | 'custom';

export interface UnifiedPlugin {
  id: string;
  slug: string;
  name: string;
  description: string;
  capabilities: PluginCapability[];
  source: PluginSource;
  installed: boolean;
  enabled: boolean;
  connector?: ToolServer;
  storeEntry?: McpStoreEntry;
  skill?: SkillOption;
}

export function normalizePluginSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^builtin-/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function getPluginCapabilityLabel(capabilities: readonly PluginCapability[]): string {
  const hasConnector = capabilities.includes('connector');
  const hasSkill = capabilities.includes('skill');
  if (hasConnector && hasSkill) return 'Skill + Connector';
  if (hasConnector) return 'Connector';
  return 'Skill';
}

export function getPluginSourceLabel(source: PluginSource): string {
  switch (source) {
    case 'builtin':
      return 'Built-in';
    case 'workspace':
      return 'Workspace';
    case 'personal':
      return 'Personal';
    case 'catalog':
      return 'Catalog';
    case 'custom':
      return 'Custom';
  }
}

function addCapability(list: PluginCapability[], cap: PluginCapability): PluginCapability[] {
  return list.includes(cap) ? list : [...list, cap];
}

export function buildUnifiedPlugins(input: {
  servers: readonly ToolServer[];
  storeEntries: readonly McpStoreEntry[];
  skills: readonly SkillOption[];
}): UnifiedPlugin[] {
  const bySlug = new Map<string, UnifiedPlugin>();

  const matchedStoreIds = new Set<string>();

  for (const server of input.servers) {
    if (!isInterpreterCliServerVisible(server.id)) continue;

    const matchedStore = matchStoreEntryForCandidate({
      id: server.id,
      name: server.name,
      url: server.config?.url,
      command: server.config?.command,
      args: server.config?.args,
    });
    if (matchedStore) {
      matchedStoreIds.add(matchedStore.id);
    }

    const slug = normalizePluginSlug(matchedStore?.id ?? server.name ?? server.id) || server.id;
    const isBuiltin = server.id.startsWith('builtin-');
    const source: PluginSource = isBuiltin
      ? 'builtin'
      : matchedStore
        ? 'catalog'
        : 'custom';

    bySlug.set(slug, {
      id: `plugin-${slug}`,
      slug,
      name: matchedStore?.name ?? server.name,
      description: server.description || matchedStore?.description || (isBuiltin ? 'Built-in workstation capability.' : 'MCP connector.'),
      capabilities: ['connector'],
      source,
      installed: true,
      enabled: !(server as ToolServer & { globallyDisabled?: boolean }).globallyDisabled,
      connector: server,
      storeEntry: matchedStore ?? undefined,
    });
  }

  for (const skill of input.skills) {
    const slug = normalizePluginSlug(skill.name || skill.title) || skill.id;
    const existing = bySlug.get(slug);
    const skillSource: PluginSource = skill.source === 'project' ? 'workspace' : 'personal';

    if (existing) {
      bySlug.set(slug, {
        ...existing,
        capabilities: addCapability(existing.capabilities, 'skill'),
        description: existing.description || skill.description || 'Workspace skill.',
        skill,
        source: existing.source === 'catalog' || existing.source === 'builtin'
          ? existing.source
          : skillSource,
      });
    } else {
      bySlug.set(slug, {
        id: `plugin-${slug}`,
        slug,
        name: skill.title || skill.name,
        description: skill.description || 'Markdown skill instructions.',
        capabilities: ['skill'],
        source: skillSource,
        installed: true,
        enabled: true,
        skill,
      });
    }
  }

  for (const entry of input.storeEntries) {
    if (matchedStoreIds.has(entry.id)) continue;
    const slug = normalizePluginSlug(entry.id || entry.name);
    const existing = bySlug.get(slug);
    if (existing) {
      bySlug.set(slug, {
        ...existing,
        storeEntry: existing.storeEntry ?? entry,
        description: existing.description || entry.description,
      });
    } else {
      bySlug.set(slug, {
        id: `plugin-${slug}`,
        slug,
        name: entry.name,
        description: entry.description,
        capabilities: ['connector'],
        source: 'catalog',
        installed: false,
        enabled: false,
        storeEntry: entry,
      });
    }
  }

  return Array.from(bySlug.values()).sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    const aBoth = a.capabilities.length > 1;
    const bBoth = b.capabilities.length > 1;
    if (aBoth !== bBoth) return aBoth ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}
