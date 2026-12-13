import type { ToolServer } from '../api';
import type { McpStoreEntry } from '../components/tools/mcpStoreData';
import { matchStoreEntryForCandidate } from '../components/tools/mcpStoreData';
import type { CodexPluginMarketplace, CodexPluginSummary } from '../../shared/types/plugin';
import type { SkillOption } from '../../shared/types/skill';
import { isInterpreterCliServerVisible } from '../../shared/utils/interpreterToolSurface';

export type PluginSource =
  | 'builtin'
  | 'marketplace'
  | 'remote-catalog'
  | 'catalog'
  | 'custom'
  | 'workspace'
  | 'personal';

export type PluginIconKey =
  | 'office-documents'
  | 'browser-control'
  | 'computer-use'
  | 'audio-transcription'
  | 'media-studio'
  | 'google'
  | 'mail'
  | 'whatsapp'
  | 'telegram'
  | 'github'
  | 'skill'
  | 'connector'
  | 'plugin';

export interface BuiltinCapabilityItem {
  id: string;
  label: string;
  description: string;
}

export interface UnifiedPlugin {
  id: string;
  slug: string;
  name: string;
  description: string;
  developerName?: string;
  category?: string;
  source: PluginSource;
  sourceLabel: string;
  iconKey: PluginIconKey;
  domain?: string;
  logoUrl?: string;
  logoUrlDark?: string;
  composerIconUrl?: string;
  brandColor?: string;
  installed: boolean;
  enabled: boolean;
  toggleable: boolean;
  featured: boolean;
  connector?: ToolServer;
  extraConnectors?: ToolServer[];
  storeEntry?: McpStoreEntry;
  skills: SkillOption[];
  builtinCapabilities?: BuiltinCapabilityItem[];
  codexPlugin?: CodexPluginSummary;
}

interface BuiltinPluginSpec {
  slug: string;
  name: string;
  description: string;
  category: string;
  iconKey: PluginIconKey;
  serverIds: string[];
  skillNames: string[];
  alwaysInclude: boolean;
  capabilities: BuiltinCapabilityItem[];
}

const HIDDEN_INTERNAL_SERVER_IDS = new Set<string>([
  'builtin-interpreter',
  'builtin-ask-user',
  'builtin-agent-windows',
  'builtin-run-agent',
  'builtin-run-agent-ui',
  'builtin-selection',
  'builtin-tasks',
  'builtin-utility',
  'builtin-mcp-management',
  'builtin-js-repl',
  'builtin-interpreter-overlay',
  'builtin-browser',
  'builtin-echo-secret',
  'builtin-test-approval',
  'builtin-test-filesystem',
]);

const INTERNAL_RUNTIME_SKILL_NAMES = new Set<string>([
  'settings',
  'skill-creator',
]);

const BUILTIN_PLUGIN_SPECS: readonly BuiltinPluginSpec[] = [
  {
    slug: 'office-documents',
    name: 'Office Documents',
    description: 'Create, edit, and review Word documents, Excel spreadsheets, slides, and PDFs.',
    category: 'Documents',
    iconKey: 'office-documents',
    serverIds: [],
    skillNames: ['doc', 'spreadsheets', 'slides', 'pdf'],
    alwaysInclude: true,
    capabilities: [
      { id: 'doc', label: 'Word (.docx)', description: 'Draft, format, and review structured documents.' },
      { id: 'spreadsheets', label: 'Spreadsheets (.xlsx)', description: 'Build multi-sheet models with dynamic formulas.' },
      { id: 'slides', label: 'Presentations (.pptx)', description: 'Design editable slide decks and layouts.' },
      { id: 'pdf', label: 'PDF (.pdf)', description: 'Generate print-ready PDFs and extract tables cleanly.' },
    ],
  },
  {
    slug: 'browser-control',
    name: 'Browser Control',
    description: 'Drive Chrome tabs directly, fill forms, and stream live page regions into interfaces.',
    category: 'Browser',
    iconKey: 'browser-control',
    serverIds: [],
    skillNames: ['browser-control', 'playwright'],
    alwaysInclude: true,
    capabilities: [
      { id: 'browser-control', label: 'Chrome Extension', description: 'Inspect and control your active signed-in browser tabs.' },
      { id: 'webclips', label: 'Live WebClips', description: 'Embed live interactive page regions inside interfaces.' },
      { id: 'playwright', label: 'Playwright Automation', description: 'Automate structured multi-step browser workflows.' },
    ],
  },
  {
    slug: 'computer-use',
    name: 'Computer Use',
    description: 'Inspect desktop accessibility trees and operate native applications safely.',
    category: 'Desktop',
    iconKey: 'computer-use',
    serverIds: ['builtin-cua-driver'],
    skillNames: ['computer-use', 'screenshot'],
    alwaysInclude: true,
    capabilities: [
      { id: 'cua', label: 'Accessibility Control', description: 'Click, type, and inspect UI elements across desktop apps.' },
      { id: 'screenshot', label: 'Screen Capture', description: 'Capture windows and visual states during tasks.' },
    ],
  },
  {
    slug: 'audio-transcription',
    name: 'Audio Transcription',
    description: 'Transcribe voice recordings, meetings, and audio files locally on your device.',
    category: 'Media',
    iconKey: 'audio-transcription',
    serverIds: ['builtin-transcribe'],
    skillNames: ['transcribe'],
    alwaysInclude: true,
    capabilities: [
      { id: 'transcribe', label: 'Local Transcription', description: 'On-device speech-to-text transcription for audio files.' },
    ],
  },
  {
    slug: 'media-studio',
    name: 'Media Studio',
    description: 'Generate images, transform visual media assets, and compose video renders.',
    category: 'Media',
    iconKey: 'media-studio',
    serverIds: ['builtin-media-ai', 'builtin-remotion'],
    skillNames: ['media-creation'],
    alwaysInclude: true,
    capabilities: [
      { id: 'media-creation', label: 'Media Creation', description: 'Produce, edit, and prepare visual and video assets.' },
    ],
  },
  {
    slug: 'google-workspace',
    name: 'Google Workspace',
    description: 'Search and work across Gmail, Google Calendar, Drive, Docs, and Sheets.',
    category: 'Productivity',
    iconKey: 'google',
    serverIds: ['builtin-google'],
    skillNames: [],
    alwaysInclude: false,
    capabilities: [
      { id: 'google-workspace', label: 'Workspace Integration', description: 'Read and act across connected Google Workspace accounts.' },
    ],
  },
  {
    slug: 'email-calendar',
    name: 'Email & Calendar',
    description: 'Read, draft, search, and organize email threads and calendar events.',
    category: 'Communication',
    iconKey: 'mail',
    serverIds: ['builtin-nylas'],
    skillNames: [],
    alwaysInclude: false,
    capabilities: [
      { id: 'email-calendar', label: 'Inbox & Calendar', description: 'Search mail and manage schedule events.' },
    ],
  },
  {
    slug: 'whatsapp',
    name: 'WhatsApp',
    description: 'Read conversations and send messages through linked WhatsApp sessions.',
    category: 'Communication',
    iconKey: 'whatsapp',
    serverIds: ['builtin-whatsapp'],
    skillNames: [],
    alwaysInclude: false,
    capabilities: [
      { id: 'whatsapp', label: 'Messaging', description: 'Interact with connected WhatsApp chats.' },
    ],
  },
  {
    slug: 'telegram',
    name: 'Telegram',
    description: 'Read messages and interact with connected Telegram chats and bots.',
    category: 'Communication',
    iconKey: 'telegram',
    serverIds: ['builtin-telegram'],
    skillNames: [],
    alwaysInclude: false,
    capabilities: [
      { id: 'telegram', label: 'Messaging', description: 'Read and send Telegram messages.' },
    ],
  },
];

const CONSUMED_BUNDLED_SKILL_NAMES = new Set<string>([
  ...INTERNAL_RUNTIME_SKILL_NAMES,
  ...BUILTIN_PLUGIN_SPECS.flatMap((spec) => spec.skillNames),
]);

const CATALOG_SLUG_ALIASES: Record<string, string> = {
  'monday-com': 'monday',
  'fireflies-ai': 'fireflies',
  'windsor-ai': 'windsor',
};

export function normalizePluginSlug(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/^builtin-/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return CATALOG_SLUG_ALIASES[normalized] ?? normalized;
}

export function getPluginSourceLabel(source: PluginSource): string {
  switch (source) {
    case 'builtin':
      return 'Built-in';
    case 'marketplace':
      return 'Marketplace';
    case 'remote-catalog':
      return 'OpenAI Marketplace';
    case 'catalog':
      return 'Catalog';
    case 'custom':
      return 'Custom MCP';
    case 'workspace':
      return 'Workspace Skill';
    case 'personal':
      return 'Personal Skill';
  }
}

function isBuiltinServerHidden(serverId: string): boolean {
  if (HIDDEN_INTERNAL_SERVER_IDS.has(serverId)) return true;
  if (!isInterpreterCliServerVisible(serverId)) return true;
  return false;
}

function resolveCatalogIconKey(entry: McpStoreEntry | undefined, slug: string): PluginIconKey {
  if (slug === 'github' || entry?.id === 'github') return 'github';
  return 'connector';
}

export function buildUnifiedPlugins(input: {
  servers: readonly ToolServer[];
  storeEntries: readonly McpStoreEntry[];
  skills: readonly SkillOption[];
  codexMarketplaces?: readonly CodexPluginMarketplace[];
}): UnifiedPlugin[] {
  const bySlug = new Map<string, UnifiedPlugin>();
  const serversById = new Map<string, ToolServer>();
  for (const server of input.servers) {
    serversById.set(server.id, server);
  }

  const skillsByName = new Map<string, SkillOption>();
  for (const skill of input.skills) {
    if (!skillsByName.has(skill.name)) {
      skillsByName.set(skill.name, skill);
    }
  }

  const consumedServerIds = new Set<string>();

  // 1. Curated user-facing Built-in Plugins (never raw internal plumbing servers)
  for (const spec of BUILTIN_PLUGIN_SPECS) {
    const matchedServers = spec.serverIds
      .map((id) => serversById.get(id))
      .filter((srv): srv is ToolServer => srv !== undefined);

    if (!spec.alwaysInclude && matchedServers.length === 0) {
      continue;
    }

    for (const srv of matchedServers) {
      consumedServerIds.add(srv.id);
    }

    const matchedSkills = spec.skillNames
      .map((name) => skillsByName.get(name))
      .filter((s): s is SkillOption => s !== undefined);

    const primaryServer = matchedServers[0];
    const enabled = primaryServer
      ? !(primaryServer as ToolServer & { globallyDisabled?: boolean }).globallyDisabled
      : true;

    bySlug.set(spec.slug, {
      id: `builtin:${spec.slug}`,
      slug: spec.slug,
      name: spec.name,
      description: spec.description,
      developerName: 'Interpreter',
      category: spec.category,
      source: 'builtin',
      sourceLabel: 'Built-in',
      iconKey: spec.iconKey,
      installed: true,
      enabled,
      toggleable: Boolean(primaryServer),
      featured: false,
      connector: primaryServer,
      extraConnectors: matchedServers.slice(1),
      skills: matchedSkills,
      builtinCapabilities: spec.capabilities,
    });
  }

  // 2. Installed custom / catalog MCP servers (skip internal & already-bundled builtin-* servers)
  const matchedStoreIds = new Set<string>();
  for (const server of input.servers) {
    if (consumedServerIds.has(server.id)) continue;
    if (server.id.startsWith('builtin-') || isBuiltinServerHidden(server.id)) {
      continue;
    }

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
    const isEnabled = !(server as ToolServer & { globallyDisabled?: boolean }).globallyDisabled;

    bySlug.set(slug, {
      id: `mcp:${slug}`,
      slug,
      name: matchedStore?.name ?? server.name,
      description: server.description || matchedStore?.description || 'MCP connector.',
      category: matchedStore ? matchedStore.category : undefined,
      source: matchedStore ? 'catalog' : 'custom',
      sourceLabel: matchedStore ? 'Catalog' : 'Custom MCP',
      iconKey: resolveCatalogIconKey(matchedStore ?? undefined, slug),
      domain: matchedStore?.domain,
      installed: true,
      enabled: isEnabled,
      toggleable: true,
      featured: false,
      connector: server,
      storeEntry: matchedStore ?? undefined,
      skills: [],
    });
  }

  // 3. Codex / OIX native plugins (local team marketplaces + remote curated marketplaces)
  for (const marketplace of input.codexMarketplaces ?? []) {
    for (const plugin of marketplace.plugins) {
      const displayName = plugin.interface?.displayName?.trim() || plugin.name;
      const slug = normalizePluginSlug(displayName) || normalizePluginSlug(plugin.name) || plugin.id;
      const existing = bySlug.get(slug);

      if (existing) {
        if (existing.connector) {
          // Local MCP already installed: attach Codex plugin metadata if uninstalled or update logos
          bySlug.set(slug, {
            ...existing,
            logoUrl: existing.logoUrl ?? plugin.interface?.logoUrl ?? undefined,
            logoUrlDark: existing.logoUrlDark ?? plugin.interface?.logoUrlDark ?? undefined,
            composerIconUrl: existing.composerIconUrl ?? plugin.interface?.composerIconUrl ?? undefined,
            developerName: existing.developerName ?? plugin.interface?.developerName ?? undefined,
            category: existing.category ?? plugin.interface?.category ?? undefined,
            featured: existing.featured || plugin.featured,
            codexPlugin: existing.codexPlugin ?? plugin,
          });
          continue;
        }
        // Duplicate remote entry when a local marketplace already supplied the same slug
        if (marketplace.isRemote && !existing.codexPlugin?.marketplacePath) {
          continue;
        }
      }

      const source: PluginSource = marketplace.isRemote ? 'remote-catalog' : 'marketplace';
      const sourceLabel = marketplace.displayName?.trim()
        || (marketplace.isRemote ? 'OpenAI Marketplace' : marketplace.name);

      bySlug.set(plugin.id, {
        id: `codex:${plugin.id}`,
        slug,
        name: displayName,
        description:
          plugin.interface?.shortDescription?.trim()
          || plugin.interface?.longDescription?.trim()
          || `${displayName} plugin from ${sourceLabel}.`,
        developerName: plugin.interface?.developerName ?? undefined,
        category: plugin.interface?.category ?? undefined,
        source,
        sourceLabel,
        iconKey: 'plugin',
        logoUrl: plugin.interface?.logoUrl ?? undefined,
        logoUrlDark: plugin.interface?.logoUrlDark ?? undefined,
        composerIconUrl: plugin.interface?.composerIconUrl ?? undefined,
        brandColor: plugin.interface?.brandColor ?? undefined,
        installed: plugin.installed,
        enabled: plugin.enabled,
        toggleable: plugin.installed,
        featured: plugin.featured,
        skills: [],
        codexPlugin: plugin,
      });

      // Mark any matching MCP catalog entry as superseded by the richer Codex marketplace plugin
      const storeMatch = input.storeEntries.find((entry) => normalizePluginSlug(entry.id) === slug);
      if (storeMatch) {
        matchedStoreIds.add(storeMatch.id);
      }
    }
  }

  // 4. Remaining uninstalled curated MCP catalog entries
  for (const entry of input.storeEntries) {
    if (matchedStoreIds.has(entry.id)) continue;
    const slug = normalizePluginSlug(entry.id || entry.name);
    if (bySlug.has(slug)) continue;

    // Also avoid duplicating a Codex plugin that shares the normalized slug (id starts with codex:)
    const duplicateCodex = Array.from(bySlug.values()).find(
      (item) => item.codexPlugin && item.slug === slug,
    );
    if (duplicateCodex) {
      if (!duplicateCodex.domain) {
        duplicateCodex.domain = entry.domain;
      }
      continue;
    }

    bySlug.set(slug, {
      id: `catalog:${slug}`,
      slug,
      name: entry.name,
      description: entry.description,
      category: entry.category,
      source: 'catalog',
      sourceLabel: 'Catalog',
      iconKey: resolveCatalogIconKey(entry, slug),
      domain: entry.domain,
      installed: false,
      enabled: false,
      toggleable: false,
      featured: false,
      storeEntry: entry,
      skills: [],
    });
  }

  // 5. User-authored / workspace custom skills (never bundled core or internal skills)
  for (const skill of input.skills) {
    if (CONSUMED_BUNDLED_SKILL_NAMES.has(skill.name)) continue;
    const slug = normalizePluginSlug(skill.name || skill.title) || skill.id;
    const existing = Array.from(bySlug.values()).find((item) => item.slug === slug);
    if (existing) {
      if (!existing.skills.some((s) => s.id === skill.id)) {
        existing.skills = [...existing.skills, skill];
      }
      continue;
    }

    const skillSource: PluginSource = skill.source === 'project' ? 'workspace' : 'personal';
    bySlug.set(`skill:${slug}`, {
      id: `skill:${skill.id}`,
      slug,
      name: skill.title || skill.name,
      description: skill.description || 'Workspace skill instructions.',
      source: skillSource,
      sourceLabel: getPluginSourceLabel(skillSource),
      iconKey: 'skill',
      installed: true,
      enabled: true,
      toggleable: false,
      featured: false,
      skills: [skill],
    });
  }

  return Array.from(bySlug.values()).sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    if (a.source === 'builtin' && b.source !== 'builtin') return -1;
    if (b.source === 'builtin' && a.source !== 'builtin') return 1;
    if (a.featured !== b.featured) return a.featured ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}
