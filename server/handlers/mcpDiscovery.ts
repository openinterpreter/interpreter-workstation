/**
 * Plugin & MCP Discovery Handler
 *
 * Scans local AI tool configurations for importable MCP connectors and skills:
 * - Claude Desktop: claude_desktop_config.json (per-platform app data directory)
 * - Claude Code: ~/.claude.json (user-scope and project-scope MCPs), ~/.claude/skills, ~/.claude/settings.json
 * - Codex: ~/.codex/config.toml ([mcp_servers.*]), ~/.codex/skills, ~/.agents/skills
 * - Cursor: ~/.cursor/mcp.json
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { cp, mkdir, readdir } from 'fs/promises';
import { homedir } from 'os';
import { basename, join, resolve } from 'path';
import { parse as parseToml } from 'smol-toml';
import type {
  DiscoveredMcp,
  DiscoveredPluginSource,
  DiscoveredSkill,
  McpDiscoveryResult,
} from '../../shared/types/mcpDiscovery';
import type { McpTransportType } from '../tools/mcpTypes';
import { getGlobalSkillsRoot } from '../utils/skillsPaths';
import { invalidateSkillsCache } from './skills';

export type {
  DiscoveredMcp,
  DiscoveredPluginSource,
  DiscoveredSkill,
  McpDiscoveryResult,
} from '../../shared/types/mcpDiscovery';

export interface DiscoverMcpsOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
  appDataDir?: string;
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      result[key] = entry;
    } else if (typeof entry === 'number' || typeof entry === 'boolean') {
      result[key] = String(entry);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function buildDiscoveredMcp(
  name: string,
  serverConfig: unknown,
  source: DiscoveredPluginSource,
  idPrefix: string = source,
): DiscoveredMcp | null {
  if (!serverConfig || typeof serverConfig !== 'object' || Array.isArray(serverConfig)) {
    return null;
  }
  const server = serverConfig as Record<string, unknown>;
  if (server.enabled === false) {
    return null;
  }

  const rawUrl = typeof server.url === 'string' ? server.url.trim() : '';
  const rawType = typeof server.type === 'string'
    ? server.type.toLowerCase()
    : typeof server.transport === 'string'
      ? server.transport.toLowerCase()
      : '';

  let transport: McpTransportType = 'stdio';
  if (rawType === 'sse') {
    transport = 'sse';
  } else if (rawType === 'http' || rawType === 'streamable-http' || rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
    transport = 'http';
  }

  const mcp: DiscoveredMcp = {
    id: `${idPrefix}-${name}`,
    name,
    source,
    transport,
  };

  if (transport === 'stdio') {
    const command = typeof server.command === 'string' ? server.command.trim() : '';
    if (!command) return null;
    mcp.command = command;
    mcp.args = toStringArray(server.args);
    mcp.env = toStringRecord(server.env) || {};
  } else {
    if (!rawUrl) return null;
    mcp.url = rawUrl;
    const headers = toStringRecord(server.http_headers) || toStringRecord(server.headers) || {};
    mcp.headers = headers;
    if (typeof server.oauthResource === 'string' && server.oauthResource.trim()) {
      mcp.oauthResource = server.oauthResource.trim();
    }
  }

  return mcp;
}

function collectMcpServersMap(
  mcpServers: unknown,
  source: DiscoveredPluginSource,
  idPrefix: string = source,
): DiscoveredMcp[] {
  if (!mcpServers || typeof mcpServers !== 'object' || Array.isArray(mcpServers)) {
    return [];
  }
  const result: DiscoveredMcp[] = [];
  for (const [name, serverConfig] of Object.entries(mcpServers as Record<string, unknown>)) {
    const parsed = buildDiscoveredMcp(name, serverConfig, source, idPrefix);
    if (parsed) {
      result.push(parsed);
    }
  }
  return result;
}

function resolveClaudeDesktopConfigPath(
  home: string,
  platform: NodeJS.Platform = process.platform,
  appDataDir?: string,
): string {
  if (platform === 'win32') {
    const appData = appDataDir || process.env.APPDATA || join(home, 'AppData', 'Roaming');
    return join(appData, 'Claude', 'claude_desktop_config.json');
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  return join(home, '.config', 'Claude', 'claude_desktop_config.json');
}

function parseClaudeDesktopConfig(configPath: string): DiscoveredMcp[] {
  try {
    if (!existsSync(configPath)) return [];
    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    return collectMcpServersMap(config?.mcpServers, 'claude-desktop');
  } catch (error) {
    console.error(`[Plugin Discovery] Error parsing Claude Desktop config at ${configPath}:`, error);
    return [];
  }
}

function parseClaudeCodeConfig(configPath: string): DiscoveredMcp[] {
  try {
    if (!existsSync(configPath)) return [];
    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    const collected: DiscoveredMcp[] = [];
    collected.push(...collectMcpServersMap(config?.mcpServers, 'claude-code'));

    if (config?.projects && typeof config.projects === 'object' && !Array.isArray(config.projects)) {
      for (const projectConfig of Object.values(config.projects as Record<string, unknown>)) {
        if (projectConfig && typeof projectConfig === 'object' && !Array.isArray(projectConfig)) {
          collected.push(
            ...collectMcpServersMap((projectConfig as Record<string, unknown>).mcpServers, 'claude-code'),
          );
        }
      }
    }
    return collected;
  } catch (error) {
    console.error(`[Plugin Discovery] Error parsing Claude Code config at ${configPath}:`, error);
    return [];
  }
}

function parseCodexConfig(configPath: string): DiscoveredMcp[] {
  try {
    if (!existsSync(configPath)) return [];
    const parsed = parseToml(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    return collectMcpServersMap(parsed?.mcp_servers, 'codex');
  } catch (error) {
    console.error(`[Plugin Discovery] Error parsing Codex config at ${configPath}:`, error);
    return [];
  }
}

function parseCursorConfig(configPath: string): DiscoveredMcp[] {
  try {
    if (!existsSync(configPath)) return [];
    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    return collectMcpServersMap(config?.mcpServers, 'cursor');
  } catch (error) {
    console.error(`[Plugin Discovery] Error parsing Cursor config at ${configPath}:`, error);
    return [];
  }
}

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseSkillFrontmatter(content: string, fallbackName: string): { name: string; description: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  let name = fallbackName;
  let description = '';

  if (match?.[1]) {
    for (const line of match[1].split(/\r?\n/)) {
      const nameMatch = /^name\s*:\s*(.+)$/.exec(line);
      if (nameMatch?.[1]) {
        const parsedName = stripWrappingQuotes(nameMatch[1]);
        if (parsedName) name = parsedName;
        continue;
      }
      const descMatch = /^description\s*:\s*(.+)$/.exec(line);
      if (descMatch?.[1]) {
        description = stripWrappingQuotes(descMatch[1]);
      }
    }
  }

  return { name, description };
}

function scanSkillsDirectory(
  skillsRoot: string,
  source: DiscoveredPluginSource,
): DiscoveredSkill[] {
  if (!existsSync(skillsRoot)) return [];
  const found: DiscoveredSkill[] = [];
  try {
    const entries = readdirSync(skillsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillDir = join(skillsRoot, entry.name);
      const skillFile = join(skillDir, 'SKILL.md');
      if (!existsSync(skillFile)) continue;
      try {
        const content = readFileSync(skillFile, 'utf-8');
        const meta = parseSkillFrontmatter(content, entry.name);
        found.push({
          id: `${source}:skill:${entry.name}`,
          name: meta.name,
          description: meta.description,
          source,
          path: skillDir,
          kind: 'skill',
        });
      } catch {
        // Ignore unreadable SKILL.md entries.
      }
    }
  } catch {
    return [];
  }
  return found;
}

function scanClaudeEnabledPlugins(settingsPath: string): DiscoveredSkill[] {
  if (!existsSync(settingsPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
    const enabledPlugins = parsed?.enabledPlugins;
    if (!enabledPlugins || typeof enabledPlugins !== 'object' || Array.isArray(enabledPlugins)) {
      return [];
    }
    const items: DiscoveredSkill[] = [];
    for (const [pluginKey, enabled] of Object.entries(enabledPlugins as Record<string, unknown>)) {
      if (enabled !== true) continue;
      const cleanName = pluginKey.split('@')[0]?.trim() || pluginKey.trim();
      if (!cleanName) continue;
      items.push({
        id: `claude-code:plugin:${pluginKey}`,
        name: cleanName,
        description: `Enabled in Claude Code (${pluginKey})`,
        source: 'claude-code',
        path: settingsPath,
        kind: 'plugin',
      });
    }
    return items;
  } catch {
    return [];
  }
}

function sanitizeSkillSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'imported-skill';
}

/**
 * Discover MCP connectors and skills from Claude Desktop, Claude Code, Codex, and Cursor.
 */
export async function discoverMcps(options: DiscoverMcpsOptions = {}): Promise<McpDiscoveryResult> {
  const home = options.homeDir || homedir();
  const platform = options.platform || process.platform;

  const claudeDesktopPath = resolveClaudeDesktopConfigPath(home, platform, options.appDataDir);
  const claudeCodePath = join(home, '.claude.json');
  const claudeSettingsPath = join(home, '.claude', 'settings.json');
  const codexConfigPath = join(home, '.codex', 'config.toml');
  const cursorPath = join(home, '.cursor', 'mcp.json');

  const claudeDesktopMcps = parseClaudeDesktopConfig(claudeDesktopPath);
  const claudeCodeMcps = parseClaudeCodeConfig(claudeCodePath);
  const codexMcps = parseCodexConfig(codexConfigPath);
  const cursorMcps = parseCursorConfig(cursorPath);

  const seenNames = new Set<string>();
  const discovered: DiscoveredMcp[] = [];
  for (const mcp of [...claudeDesktopMcps, ...claudeCodeMcps, ...codexMcps, ...cursorMcps]) {
    const key = mcp.name.trim().toLowerCase();
    if (!seenNames.has(key)) {
      seenNames.add(key);
      discovered.push(mcp);
    }
  }

  const rawSkills: DiscoveredSkill[] = [
    ...scanSkillsDirectory(join(home, '.claude', 'skills'), 'claude-code'),
    ...scanClaudeEnabledPlugins(claudeSettingsPath),
    ...scanSkillsDirectory(join(home, '.codex', 'skills'), 'codex'),
    ...scanSkillsDirectory(join(home, '.agents', 'skills'), 'codex'),
  ];

  const seenSkillKeys = new Set<string>();
  const discoveredSkills: DiscoveredSkill[] = [];
  for (const skill of rawSkills) {
    const key = `${skill.kind}:${skill.name.trim().toLowerCase()}`;
    if (!seenSkillKeys.has(key)) {
      seenSkillKeys.add(key);
      discoveredSkills.push(skill);
    }
  }

  return {
    discovered,
    discoveredSkills,
    sources: {
      claudeDesktop: {
        found: existsSync(claudeDesktopPath),
        path: claudeDesktopPath,
      },
      claudeCode: {
        found: existsSync(claudeCodePath) || existsSync(join(home, '.claude')),
        path: claudeCodePath,
      },
      codex: {
        found: existsSync(codexConfigPath) || existsSync(join(home, '.codex')) || existsSync(join(home, '.agents', 'skills')),
        path: codexConfigPath,
      },
      cursor: {
        found: existsSync(cursorPath),
        path: cursorPath,
      },
    },
  };
}

/**
 * Copy a discovered external skill folder into Interpreter's global skills directory.
 */
export async function importDiscoveredSkill(
  skillPath: string,
  name: string,
  targetRoot?: string,
): Promise<{ installedPath: string; name: string }> {
  const resolvedSource = resolve(skillPath);
  if (!existsSync(resolvedSource)) {
    throw new Error(`Skill directory does not exist: ${resolvedSource}`);
  }
  const sourceStat = statSync(resolvedSource);
  if (!sourceStat.isDirectory()) {
    throw new Error(`Skill path is not a directory: ${resolvedSource}`);
  }
  if (!existsSync(join(resolvedSource, 'SKILL.md'))) {
    throw new Error(`SKILL.md not found in ${resolvedSource}`);
  }

  const resolvedRoot = resolve(targetRoot || getGlobalSkillsRoot());
  const folderName = sanitizeSkillSlug(name || basename(resolvedSource));
  const destPath = resolve(resolvedRoot, folderName);
  if (!destPath.startsWith(resolvedRoot)) {
    throw new Error(`Invalid skill destination path: ${name}`);
  }

  await mkdir(resolvedRoot, { recursive: true });
  if (resolvedSource !== destPath) {
    await cp(resolvedSource, destPath, { recursive: true, force: true });
  }
  invalidateSkillsCache();

  return { installedPath: destPath, name: folderName };
}

/**
 * Deep scan specific folders for project-scope MCP configs.
 * Scans Documents, Downloads, and Desktop for .mcp.json and .cursor/mcp.json files.
 * This may trigger macOS permission dialogs.
 */
export async function deepScanForMcps(): Promise<{ discovered: DiscoveredMcp[]; scannedFolders: string[] }> {
  const home = homedir();
  const foldersToScan = [
    join(home, 'Documents'),
    join(home, 'Downloads'),
    join(home, 'Desktop'),
  ];

  const discovered: DiscoveredMcp[] = [];
  const seenNames = new Set<string>();
  const scannedFolders: string[] = [];

  async function scanDirectory(dirPath: string, depth: number = 0): Promise<void> {
    if (depth > 5) return;

    try {
      const entries = await readdir(dirPath, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = join(dirPath, entry.name);

        if (entry.name.startsWith('.') && entry.name !== '.cursor') {
          continue;
        }

        if (['node_modules', '.git', 'Library', '.Trash'].includes(entry.name)) {
          continue;
        }

        if (entry.isDirectory()) {
          const mcpJsonPath = join(fullPath, '.mcp.json');
          if (existsSync(mcpJsonPath)) {
            const mcps = parseClaudeCodeConfig(mcpJsonPath);
            for (const mcp of mcps) {
              mcp.id = `project-claude-${mcp.name}-${depth}`;
              const key = mcp.name.trim().toLowerCase();
              if (!seenNames.has(key)) {
                seenNames.add(key);
                discovered.push(mcp);
              }
            }
          }

          const cursorMcpPath = join(fullPath, '.cursor', 'mcp.json');
          if (existsSync(cursorMcpPath)) {
            const mcps = parseCursorConfig(cursorMcpPath);
            for (const mcp of mcps) {
              mcp.id = `project-cursor-${mcp.name}-${depth}`;
              const key = mcp.name.trim().toLowerCase();
              if (!seenNames.has(key)) {
                seenNames.add(key);
                discovered.push(mcp);
              }
            }
          }

          await scanDirectory(fullPath, depth + 1);
        }
      }
    } catch (error) {
      console.debug(`[Plugin Discovery] Skipping ${dirPath}:`, error);
    }
  }

  for (const folder of foldersToScan) {
    if (existsSync(folder)) {
      scannedFolders.push(folder);
      await scanDirectory(folder);
    }
  }

  return { discovered, scannedFolders };
}
