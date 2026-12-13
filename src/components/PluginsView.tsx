import { useCallback, useMemo, useState } from 'react';
import {
  Blocks,
  KeyRound,
  Plus,
  Search,
  Settings2,
  X,
} from 'lucide-react';
import type { CodexPluginMarketplace } from '../../shared/types/plugin';
import type { SkillOption, SkillsData } from '../../shared/types/skill';
import { globalTools, openExternal, plugins as pluginsIpc, providers, skills as skillsIpc } from '@/ipc';
import { addToolServer, startToolServerOAuth, toolServerNeedsAuth, type ToolServer } from '../api';
import { useToast } from '../contexts/ToastContext';
import { useToolServers } from '../contexts/ToolServersContext';
import { useLayoutActions } from '../hooks/useLayout';
import { useMcpServerForm } from '../hooks/useMcpServerForm';
import { useCodexPluginsSync, usePluginsSkills } from '../hooks/usePluginsSkills';
import { buildUnifiedPlugins, type UnifiedPlugin } from '../utils/pluginsCatalog';
import { AddPluginPanel } from './plugins/AddPluginPanel';
import { PluginDetailPanel } from './plugins/PluginDetailPanel';
import { PluginIcon } from './plugins/PluginIcon';
import { MCP_STORE_ENTRIES } from './tools/mcpStoreData';
import { Button } from './ui/button';
import { Switch } from './ui/switch';

type PluginFilter = 'all' | 'installed' | 'builtin' | 'marketplace';

function getPluginStatusText(plugin: UnifiedPlugin, needsAuth: boolean): string {
  const connector = plugin.connector;
  if (plugin.builtinCapabilities?.length) {
    return `${plugin.builtinCapabilities.length} capabilit${plugin.builtinCapabilities.length === 1 ? 'y' : 'ies'}`;
  }
  if (connector) {
    if (needsAuth) return 'Sign in required';
    if (connector.state.status === 'connected') {
      return connector.state.tools?.length ? `${connector.state.tools.length} tools` : 'Connected';
    }
    return connector.state.status;
  }
  if (plugin.codexPlugin) {
    return plugin.installed ? (plugin.enabled ? 'Enabled' : 'Disabled') : 'Available';
  }
  return plugin.installed ? 'Enabled' : 'Available';
}

export function PluginsView({ onAfterOpenSession }: { onAfterOpenSession?: () => void } = {}) {
  void onAfterOpenSession;
  const { servers, loading, deleteServer } = useToolServers();
  const { showToast } = useToast();
  const { openFile } = useLayoutActions();

  const [skillsData, setSkillsData] = useState<SkillsData | null>(null);
  const [codexMarketplaces, setCodexMarketplaces] = useState<CodexPluginMarketplace[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [filter, setFilter] = useState<PluginFilter>('all');
  const [showAddPlugin, setShowAddPlugin] = useState(false);
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [pendingActionId, setPendingActionId] = useState<string | null>(null);
  const [optimisticDisabled, setOptimisticDisabled] = useState<Map<string, boolean>>(new Map());
  const [optimisticCodexEnabled, setOptimisticCodexEnabled] = useState<Map<string, boolean>>(new Map());

  const loadSkills = useCallback(async () => {
    try {
      const result = await skillsIpc.list();
      if (result.success && result.data) {
        setSkillsData(result.data);
      }
    } catch {
      /* Skills IPC optional */
    }
  }, []);

  const loadCodexPlugins = useCallback(async (query?: string) => {
    try {
      const result = await pluginsIpc.list({ query: query || undefined });
      if (result.success && result.data) {
        setCodexMarketplaces(result.data.marketplaces);
      }
    } catch {
      /* Codex plugin service optional when disconnected */
    }
  }, []);

  usePluginsSkills(loadSkills);
  const debouncedQuery = useCodexPluginsSync(searchQuery, loadCodexPlugins);

  const mcpForm = useMcpServerForm({
    onError: (error, attempted) => {
      showToast(`${attempted?.name || 'Connector'} failed: ${error.message}`, 'error', 7000);
    },
    onSaveComplete: () => {
      setShowAddPlugin(false);
      setSelectedPluginId(null);
      setConfirmingDeleteId(null);
    },
  });

  const allSkills = useMemo<SkillOption[]>(() => {
    if (!skillsData) return [];
    return [...skillsData.project.skills, ...skillsData.global.skills];
  }, [skillsData]);

  const serverWithOptimistic = useMemo<ToolServer[]>(() => {
    return servers.map((server) => {
      if (!optimisticDisabled.has(server.id)) return server;
      return {
        ...server,
        globallyDisabled: optimisticDisabled.get(server.id),
      } as ToolServer;
    });
  }, [optimisticDisabled, servers]);

  const marketplacesWithOptimistic = useMemo<CodexPluginMarketplace[]>(() => {
    if (optimisticCodexEnabled.size === 0) return codexMarketplaces;
    return codexMarketplaces.map((mp) => ({
      ...mp,
      plugins: mp.plugins.map((plugin) =>
        optimisticCodexEnabled.has(plugin.id)
          ? { ...plugin, enabled: optimisticCodexEnabled.get(plugin.id)! }
          : plugin,
      ),
    }));
  }, [codexMarketplaces, optimisticCodexEnabled]);

  const plugins = useMemo(
    () =>
      buildUnifiedPlugins({
        servers: serverWithOptimistic,
        storeEntries: MCP_STORE_ENTRIES,
        skills: allSkills,
        codexMarketplaces: marketplacesWithOptimistic,
      }),
    [allSkills, marketplacesWithOptimistic, serverWithOptimistic],
  );

  const localMarketplaces = useMemo(
    () => marketplacesWithOptimistic.filter((mp) => !mp.isRemote),
    [marketplacesWithOptimistic],
  );

  const filteredPlugins = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return plugins.filter((plugin) => {
      if (filter === 'installed' && !plugin.installed) return false;
      if (filter === 'builtin' && plugin.source !== 'builtin') return false;
      if (filter === 'marketplace' && plugin.source !== 'marketplace' && plugin.source !== 'remote-catalog' && plugin.source !== 'catalog') {
        return false;
      }
      if (!query) return true;
      return (
        plugin.name.toLowerCase().includes(query)
        || plugin.description.toLowerCase().includes(query)
        || (plugin.category?.toLowerCase().includes(query) ?? false)
        || plugin.slug.includes(query)
      );
    });
  }, [filter, plugins, searchQuery]);

  const selectedPlugin = useMemo(
    () => (selectedPluginId ? plugins.find((p) => p.id === selectedPluginId) ?? null : null),
    [plugins, selectedPluginId],
  );

  const refreshAll = useCallback(async () => {
    await Promise.all([loadSkills(), loadCodexPlugins(debouncedQuery)]);
  }, [debouncedQuery, loadCodexPlugins, loadSkills]);

  const handleToggleEnabled = useCallback(async (plugin: UnifiedPlugin, nextEnabled: boolean) => {
    if (plugin.connector) {
      const serverId = plugin.connector.id;
      setOptimisticDisabled((prev) => {
        const next = new Map(prev);
        next.set(serverId, !nextEnabled);
        return next;
      });
      try {
        await globalTools.set(serverId, nextEnabled);
      } catch (error) {
        setOptimisticDisabled((prev) => {
          const next = new Map(prev);
          next.delete(serverId);
          return next;
        });
        showToast(error instanceof Error ? error.message : 'Failed to update plugin state.', 'error', 6000);
      }
      return;
    }

    if (plugin.codexPlugin) {
      const pluginId = plugin.codexPlugin.id;
      setOptimisticCodexEnabled((prev) => {
        const next = new Map(prev);
        next.set(pluginId, nextEnabled);
        return next;
      });
      try {
        await pluginsIpc.setEnabled({ pluginId, enabled: nextEnabled });
        await refreshAll();
      } catch (error) {
        setOptimisticCodexEnabled((prev) => {
          const next = new Map(prev);
          next.delete(pluginId);
          return next;
        });
        showToast(error instanceof Error ? error.message : 'Failed to update plugin state.', 'error', 6000);
      }
    }
  }, [refreshAll, showToast]);

  const handleInstall = useCallback(async (plugin: UnifiedPlugin) => {
    const actionKey = plugin.codexPlugin?.id ?? plugin.storeEntry?.id ?? plugin.id;
    setPendingActionId(actionKey);
    try {
      if (plugin.codexPlugin) {
        const res = await pluginsIpc.install({
          pluginName: plugin.codexPlugin.name,
          marketplacePath: plugin.codexPlugin.marketplacePath,
          remoteMarketplaceName: plugin.codexPlugin.marketplacePath ? null : plugin.codexPlugin.marketplaceName,
        });
        await refreshAll();
        const authUrl = res.data?.appsNeedingAuth?.find((app) => app.installUrl)?.installUrl;
        if (authUrl) {
          await openExternal(authUrl);
        }
        showToast(`${plugin.name} installed.`, 'success', 4000);
        return;
      }

      if (plugin.storeEntry) {
        const entry = plugin.storeEntry;
        if (entry.id === 'github') {
          const result = await providers.addGitHubMcpServerFromCliAuth();
          if (!result.success) {
            showToast(result.error || 'GitHub setup failed.', 'error', 7000);
          }
          return;
        }
        await addToolServer({
          name: entry.name,
          transport: entry.transport,
          url: entry.url,
          headers: entry.headers,
          oauthResource: entry.oauthResource,
          enabled: true,
        });
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : `Failed to install ${plugin.name}.`, 'error', 7000);
    } finally {
      setPendingActionId(null);
    }
  }, [refreshAll, showToast]);

  const handleUninstall = useCallback(async (plugin: UnifiedPlugin) => {
    if (!plugin.codexPlugin) return;
    setPendingActionId(plugin.id);
    try {
      await pluginsIpc.uninstall({ pluginId: plugin.codexPlugin.id });
      await refreshAll();
      setSelectedPluginId(null);
      showToast(`${plugin.name} uninstalled.`, 'success', 4000);
    } catch (error) {
      showToast(error instanceof Error ? error.message : `Failed to uninstall ${plugin.name}.`, 'error', 6000);
    } finally {
      setPendingActionId(null);
    }
  }, [refreshAll, showToast]);

  const handleConnectOAuth = useCallback(async (server: ToolServer) => {
    setPendingActionId(server.id);
    try {
      if (server.id === 'github') {
        const result = await providers.addGitHubMcpServerFromCliAuth();
        if (!result.success) {
          showToast(result.error || 'GitHub connection failed.', 'error', 7000);
        }
        return;
      }
      const { authorizationUrl } = await startToolServerOAuth(server.id);
      await openExternal(authorizationUrl);
    } catch (error) {
      showToast(error instanceof Error ? error.message : `Failed to connect ${server.name}.`, 'error', 7000);
    } finally {
      setPendingActionId(null);
    }
  }, [showToast]);

  const handleOpenDetail = useCallback((plugin: UnifiedPlugin) => {
    setShowAddPlugin(false);
    setConfirmingDeleteId(null);
    if (plugin.connector && !plugin.connector.id.startsWith('builtin-')) {
      mcpForm.startEditing(plugin.connector);
    } else {
      mcpForm.resetForm();
    }
    setSelectedPluginId(plugin.id);
  }, [mcpForm]);

  const handleCloseDetail = useCallback(() => {
    mcpForm.resetForm();
    setConfirmingDeleteId(null);
    setSelectedPluginId(null);
  }, [mcpForm]);

  const handleDeleteSelectedConnector = useCallback(async (serverId: string) => {
    if (confirmingDeleteId === serverId) {
      try {
        await deleteServer(serverId);
        handleCloseDetail();
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Failed to remove plugin.', 'error', 6000);
      }
    } else {
      setConfirmingDeleteId(serverId);
      setTimeout(() => setConfirmingDeleteId((curr) => (curr === serverId ? null : curr)), 3000);
    }
  }, [confirmingDeleteId, deleteServer, handleCloseDetail, showToast]);

  const handleAddMarketplace = useCallback(async (source: string, refName?: string) => {
    try {
      const res = await pluginsIpc.addMarketplace({ source, refName: refName ?? null });
      await refreshAll();
      const name = res.data?.marketplaceName || 'Marketplace';
      showToast(
        res.data?.alreadyAdded ? `${name} is already registered.` : `Added ${name} marketplace.`,
        'success',
        4500,
      );
      setShowAddPlugin(false);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to add marketplace.', 'error', 7000);
    }
  }, [refreshAll, showToast]);

  const handleUpgradeMarketplace = useCallback(async (marketplaceName?: string) => {
    try {
      await pluginsIpc.upgradeMarketplace({ marketplaceName: marketplaceName ?? null });
      await refreshAll();
      showToast('Marketplace updated.', 'success', 3500);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to refresh marketplace.', 'error', 6000);
    }
  }, [refreshAll, showToast]);

  const handleRemoveMarketplace = useCallback(async (marketplaceName: string) => {
    try {
      await pluginsIpc.removeMarketplace({ marketplaceName });
      await refreshAll();
      showToast(`Removed ${marketplaceName}.`, 'success', 3500);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to remove marketplace.', 'error', 6000);
    }
  }, [refreshAll, showToast]);

  if (selectedPlugin) {
    const needsAuth = selectedPlugin.connector ? toolServerNeedsAuth(selectedPlugin.connector) : false;
    return (
      <PluginDetailPanel
        plugin={selectedPlugin}
        mcpForm={mcpForm}
        confirmingDeleteId={confirmingDeleteId}
        pendingActionId={pendingActionId}
        needsAuth={needsAuth}
        onBack={handleCloseDetail}
        onOpenFile={openFile}
        onOpenExternal={openExternal}
        onToggleEnabled={handleToggleEnabled}
        onInstall={handleInstall}
        onUninstall={handleUninstall}
        onConnectOAuth={handleConnectOAuth}
        onDeleteServer={handleDeleteSelectedConnector}
      />
    );
  }

  return (
    <div
      className="mx-auto flex w-full max-w-[var(--oa-content-max)] flex-col gap-6 px-6 py-8"
      data-testid="plugins-view"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-ui-title font-semibold tracking-[-0.015em] text-foreground">
            Plugins
          </h1>
          <p className="mt-1 text-ui-sm text-muted-foreground">
            Bundled capabilities, marketplace plugins, and team integrations.
          </p>
        </div>

        <Button
          type="button"
          size="sm"
          onClick={() => {
            if (showAddPlugin) {
              mcpForm.resetForm();
              setShowAddPlugin(false);
            } else {
              mcpForm.startAdding();
              setShowAddPlugin(true);
            }
          }}
          data-testid="plugins-add-plugin-button"
        >
          {showAddPlugin ? <X className="size-3.5" /> : <Plus className="size-3.5" />}
          <span>{showAddPlugin ? 'Close' : 'Add plugin'}</span>
        </Button>
      </div>

      {/* Add plugin panel (Marketplace or Custom MCP) */}
      {showAddPlugin ? (
        <AddPluginPanel
          mcpForm={mcpForm}
          localMarketplaces={localMarketplaces}
          onAddMarketplace={handleAddMarketplace}
          onUpgradeMarketplace={handleUpgradeMarketplace}
          onRemoveMarketplace={handleRemoveMarketplace}
        />
      ) : null}

      {/* Search + filter pills */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative min-w-0 flex-1 max-w-[360px]">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search plugins..."
            aria-label="Search plugins"
            data-testid="plugins-search-input"
            className="h-[var(--oa-control-h-sm)] w-full rounded-[8px] pl-8 pr-8 text-ui-sm text-foreground placeholder:text-muted-foreground/65 focus:outline-none"
            style={{
              background: 'var(--oa-bg-subtle)',
              border: 'var(--border-width) solid var(--oa-border)',
            }}
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {([
            { id: 'all', label: 'All' },
            { id: 'installed', label: 'Installed' },
            { id: 'builtin', label: 'Built-in' },
            { id: 'marketplace', label: 'Marketplace' },
          ] as ReadonlyArray<{ id: PluginFilter; label: string }>).map((tab) => (
            <Button
              key={tab.id}
              type="button"
              variant={filter === tab.id ? 'secondary' : 'ghost'}
              size="sm"
              onClick={() => setFilter(tab.id)}
              data-testid={`plugins-filter-${tab.id}`}
              className={filter === tab.id ? 'bg-[var(--oa-bg-active)] font-medium text-foreground' : 'text-muted-foreground'}
            >
              {tab.label}
            </Button>
          ))}
        </div>
      </div>

      {/* Grid */}
      {loading && plugins.length === 0 ? (
        <div className="py-12 text-center text-ui-sm text-muted-foreground">
          Loading plugins...
        </div>
      ) : filteredPlugins.length === 0 ? (
        <div
          className="flex flex-col items-center justify-center gap-2 rounded-[12px] px-6 py-12 text-center"
          style={{
            background: 'var(--oa-bg-subtle)',
            border: 'var(--border-width) solid var(--oa-border)',
          }}
        >
          <Blocks className="size-5 text-muted-foreground/70" />
          <div className="text-ui-base font-medium text-foreground">No matching plugins</div>
          <p className="text-ui-sm text-muted-foreground">
            Try clearing your search or click Add plugin to register a marketplace or custom server.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {filteredPlugins.map((plugin) => {
            const connector = plugin.connector;
            const needsAuth = connector ? toolServerNeedsAuth(connector) : false;
            const actionKey = plugin.codexPlugin?.id ?? plugin.storeEntry?.id ?? plugin.id;
            const isPending = pendingActionId === actionKey || (connector ? pendingActionId === connector.id : false);
            const statusText = getPluginStatusText(plugin, needsAuth);

            return (
              <div
                key={plugin.id}
                data-testid={`plugin-card-${plugin.slug}`}
                className="flex flex-col justify-between gap-3 rounded-[12px] p-4 transition-colors"
                style={{
                  background: 'var(--oa-bg-subtle)',
                  border: 'var(--border-width) solid var(--oa-border)',
                }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-3">
                    <PluginIcon plugin={plugin} size="md" />
                    <div className="min-w-0">
                      <div className="truncate text-ui-base font-medium text-foreground">
                        {plugin.name}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-ui-xs text-muted-foreground">
                        <span>{plugin.sourceLabel}</span>
                        <span>·</span>
                        <span>{statusText}</span>
                      </div>
                    </div>
                  </div>

                  {plugin.toggleable ? (
                    <Switch
                      size="sm"
                      checked={plugin.enabled}
                      aria-label={`Toggle ${plugin.name}`}
                      onCheckedChange={(checked) => void handleToggleEnabled(plugin, checked)}
                    />
                  ) : plugin.installed && plugin.source === 'builtin' ? (
                    <span
                      className="shrink-0 rounded-[6px] px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
                      style={{
                        background: 'var(--oa-bg-input)',
                        border: 'var(--border-width) solid var(--oa-border)',
                      }}
                    >
                      Included
                    </span>
                  ) : null}
                </div>

                <p className="line-clamp-2 text-ui-sm leading-relaxed text-muted-foreground">
                  {plugin.description}
                </p>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {!plugin.installed ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={isPending}
                        onClick={() => void handleInstall(plugin)}
                        data-testid={`plugin-install-${plugin.slug}`}
                      >
                        <Plus className="size-3" />
                        <span>{isPending ? 'Installing...' : 'Install'}</span>
                      </Button>
                    ) : null}

                    {connector && needsAuth ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={isPending}
                        onClick={() => void handleConnectOAuth(connector)}
                      >
                        <KeyRound className="size-3" />
                        <span>{isPending ? 'Connecting...' : 'Connect'}</span>
                      </Button>
                    ) : null}

                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => handleOpenDetail(plugin)}
                      data-testid={`plugin-details-${plugin.slug}`}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <Settings2 className="size-3" />
                      <span>Details</span>
                    </Button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
