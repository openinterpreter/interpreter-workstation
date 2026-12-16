import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DiscoveredMcp, DiscoveredPluginSource, DiscoveredSkill } from '../../shared/types/mcpDiscovery';
import { addToolServer } from '../api';
import { mcpDiscovery, servers as serversIpc, skills as skillsIpc } from '../ipc';

export const PLUGIN_SOURCE_LABELS: Record<DiscoveredPluginSource, string> = {
  'claude-desktop': 'Claude Desktop',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
};

export interface PluginSelectableItem {
  key: string;
  name: string;
  sourceLabel: string;
  itemKind: 'connector' | 'skill' | 'plugin';
  description: string;
  alreadyInstalled: boolean;
  mcp?: DiscoveredMcp;
  skill?: DiscoveredSkill;
}

function buildConnectorItem(mcp: DiscoveredMcp, installed: Set<string>): PluginSelectableItem {
  const alreadyInstalled = installed.has(mcp.name.trim().toLowerCase());
  const transportSummary =
    mcp.transport === 'stdio'
      ? [mcp.command, ...(mcp.args ?? [])].filter(Boolean).join(' ')
      : mcp.url || mcp.transport;
  return {
    key: `mcp:${mcp.id}`,
    name: mcp.name,
    sourceLabel: PLUGIN_SOURCE_LABELS[mcp.source] || mcp.source,
    itemKind: 'connector',
    description: transportSummary || `${mcp.transport.toUpperCase()} MCP server`,
    alreadyInstalled,
    mcp,
  };
}

function buildSkillItem(skill: DiscoveredSkill, installed: Set<string>): PluginSelectableItem {
  const alreadyInstalled = installed.has(skill.name.trim().toLowerCase());
  const sourceLabel = PLUGIN_SOURCE_LABELS[skill.source] || skill.source;
  return {
    key: `skill:${skill.id}`,
    name: skill.name,
    sourceLabel,
    itemKind: skill.kind === 'plugin' ? 'plugin' : 'skill',
    description: skill.description || `Imported from ${sourceLabel}`,
    alreadyInstalled,
    skill,
  };
}

async function importSinglePlugin(item: PluginSelectableItem): Promise<void> {
  if (item.mcp) {
    const mcp = item.mcp;
    const base = { name: mcp.name, transport: mcp.transport, enabled: true };
    if (mcp.transport === 'stdio') {
      await addToolServer({ ...base, command: mcp.command, args: mcp.args ?? [], env: mcp.env ?? {} });
      return;
    }
    await addToolServer({
      ...base,
      url: mcp.url,
      headers: mcp.headers ?? {},
      ...(mcp.oauthResource ? { oauthResource: mcp.oauthResource } : {}),
    });
    return;
  }
  if (item.skill && item.skill.kind === 'skill' && typeof mcpDiscovery.importSkill === 'function') {
    await mcpDiscovery.importSkill(item.skill.path, item.skill.name);
  }
}

export function usePluginsOnboarding(onNext: () => void) {
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<PluginSelectableItem[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const [discovery, serversResp, skillsResp] = await Promise.all([
          mcpDiscovery.discover(),
          serversIpc.list().catch(() => ({ servers: [] })),
          typeof skillsIpc?.list === 'function'
            ? skillsIpc.list().catch(() => ({ skills: [] }))
            : Promise.resolve({ skills: [] }),
        ]);
        if (!active) return;

        const existingServers = new Set<string>(
          (serversResp?.servers ?? [])
            .map((s: { name?: string }) => s.name?.trim().toLowerCase())
            .filter((name: string | undefined): name is string => Boolean(name)),
        );
        const rawSkillsPayload = skillsResp as {
          skills?: Array<{ name?: string }>;
          data?: {
            global?: { skills?: Array<{ name?: string }> };
            project?: { skills?: Array<{ name?: string }> };
          };
        } | null | undefined;
        const skillEntries = [
          ...(rawSkillsPayload?.skills ?? []),
          ...(rawSkillsPayload?.data?.global?.skills ?? []),
          ...(rawSkillsPayload?.data?.project?.skills ?? []),
        ];
        const existingSkills = new Set<string>(
          skillEntries
            .map((s) => s.name?.trim().toLowerCase())
            .filter((name): name is string => Boolean(name)),
        );

        const nextItems = [
          ...(discovery.discovered ?? []).map((m) => buildConnectorItem(m, existingServers)),
          ...(discovery.discoveredSkills ?? [])
            .filter((s) => s.kind === 'skill')
            .map((s) => buildSkillItem(s, existingSkills)),
        ];
        setItems(nextItems);
        setSelectedKeys(new Set(nextItems.filter((i) => !i.alreadyInstalled).map((i) => i.key)));
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : 'Unable to scan local Claude and Codex plugins.');
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, []);

  const toggleItem = useCallback((key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const selectableItems = useMemo(
    () => items.filter((item) => !item.alreadyInstalled),
    [items],
  );

  const selectedItems = useMemo(
    () => selectableItems.filter((item) => selectedKeys.has(item.key)),
    [selectableItems, selectedKeys],
  );

  const allSelected =
    selectableItems.length > 0 && selectedItems.length === selectableItems.length;

  const selectAll = useCallback(() => {
    setSelectedKeys(new Set(selectableItems.map((item) => item.key)));
  }, [selectableItems]);

  const deselectAll = useCallback(() => {
    setSelectedKeys(new Set());
  }, []);

  const importAndContinue = useCallback(async () => {
    if (selectedItems.length === 0) {
      onNext();
      return;
    }
    setImporting(true);
    setError(null);
    try {
      for (const item of selectedItems) {
        await importSinglePlugin(item);
      }
      onNext();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import one or more plugins.');
    } finally {
      setImporting(false);
    }
  }, [onNext, selectedItems]);

  return {
    loading,
    importing,
    error,
    items,
    selectableItems,
    selectedKeys,
    selectedItems,
    allSelected,
    toggleItem,
    selectAll,
    deselectAll,
    importAndContinue,
  };
}
