import { useCallback, useMemo, useState } from 'react';
import { usePluginsSkills } from '../hooks/usePluginsSkills';
import {
  FileText,
  KeyRound,
  Play,
  Plug,
  Plus,
  Search,
  Settings2,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useToolServers } from '../contexts/ToolServersContext';
import { useToast } from '../contexts/ToastContext';
import { useMcpServerForm } from '../hooks/useMcpServerForm';
import { useLayoutActions } from '../hooks/useLayout';
import { addToolServer, startToolServerOAuth, toolServerNeedsAuth, type ToolServer } from '../api';
import { globalTools, openExternal, providers, skills as skillsIpc } from '@/ipc';
import type { SkillOption, SkillsData } from '../../shared/types/skill';
import { serializeSkillMentionToken } from '../../shared/utils/skillMentions';
import { AGENT_SEED_COMPOSER_EVENT, enqueuePendingAgentComposerSeed } from '../../shared/agentEvents';
import { McpServerForm, ToolDetailView } from './tools';
import { MCP_STORE_ENTRIES, type McpStoreEntry } from './tools/mcpStoreData';
import {
  buildUnifiedPlugins,
  getPluginCapabilityLabel,
  getPluginSourceLabel,
  type UnifiedPlugin,
} from '../utils/pluginsCatalog';
import { Button } from './ui/button';
import { Switch } from './ui/switch';
import { TooltipWrapper } from './ui/tooltip-wrapper';
import { cn } from '@/lib/utils';

type PluginFilter = 'all' | 'installed' | 'connectors' | 'skills' | 'builtin' | 'bundled';
type ApprovalMode = 'auto' | 'prompt' | 'approve';

function ToolApprovalPicker({
  value,
  onChange,
}: {
  value: ApprovalMode;
  onChange: (value: ApprovalMode) => void;
}) {
  return (
    <div className="flex shrink-0 gap-1 rounded-control bg-muted p-1">
      {(['auto', 'prompt', 'approve'] as const).map((mode) => (
        <Button
          key={mode}
          type="button"
          size="sm"
          variant={value === mode ? 'secondary' : 'ghost'}
          className={cn(
            'h-7 px-2 text-ui-xs capitalize',
            value === mode
              ? 'text-foreground'
              : 'text-muted-foreground hover:text-foreground',
          )}
          onClick={() => onChange(mode)}
        >
          {mode}
        </Button>
      ))}
    </div>
  );
}

export function PluginsView({ onAfterOpenSession }: { onAfterOpenSession?: () => void }) {
  const { servers, loading, deleteServer } = useToolServers();
  const { showToast } = useToast();
  const { openFile, openNewTab, openSeededAgentTab } = useLayoutActions();

  const [skillsData, setSkillsData] = useState<SkillsData | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [filter, setFilter] = useState<PluginFilter>('all');
  const [showAddConnector, setShowAddConnector] = useState(false);
  const [selectedServerId, setSelectedServerId] = useState<string | null>(null);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [pendingEntryId, setPendingEntryId] = useState<string | null>(null);
  const [optimisticDisabled, setOptimisticDisabled] = useState<Map<string, boolean>>(new Map());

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

  usePluginsSkills(loadSkills);

  const mcpForm = useMcpServerForm({
    onError: (error, attempted) => {
      showToast(`${attempted?.name || 'Connector'} failed: ${error.message}`, 'error', 7000);
    },
    onSaveComplete: () => {
      setShowAddConnector(false);
      setSelectedServerId(null);
      setConfirmingDeleteId(null);
    },
  });

  const allSkills = useMemo<SkillOption[]>(() => {
    if (!skillsData) return [];
    return [...skillsData.project.skills, ...skillsData.global.skills];
  }, [skillsData]);

  const skillCreator = useMemo(
    () => allSkills.find((s) => s.name === 'skill-creator') ?? null,
    [allSkills],
  );

  const serverWithOptimistic = useMemo<ToolServer[]>(() => {
    return servers.map((server) => {
      if (!optimisticDisabled.has(server.id)) return server;
      return {
        ...server,
        globallyDisabled: optimisticDisabled.get(server.id),
      } as ToolServer;
    });
  }, [optimisticDisabled, servers]);

  const plugins = useMemo(
    () =>
      buildUnifiedPlugins({
        servers: serverWithOptimistic,
        storeEntries: MCP_STORE_ENTRIES,
        skills: allSkills,
      }),
    [allSkills, serverWithOptimistic],
  );

  const hasBundled = useMemo(
    () => plugins.some((p) => p.capabilities.includes('connector') && p.capabilities.includes('skill')),
    [plugins],
  );

  const filteredPlugins = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return plugins.filter((plugin) => {
      if (filter === 'installed' && !plugin.installed) return false;
      if (filter === 'connectors' && !plugin.capabilities.includes('connector')) return false;
      if (filter === 'skills' && !plugin.capabilities.includes('skill')) return false;
      if (filter === 'builtin' && plugin.source !== 'builtin') return false;
      if (filter === 'bundled' && plugin.capabilities.length < 2) return false;
      if (!query) return true;
      return (
        plugin.name.toLowerCase().includes(query)
        || plugin.description.toLowerCase().includes(query)
        || plugin.slug.includes(query)
      );
    });
  }, [filter, plugins, searchQuery]);

  const handleToggleConnector = useCallback(async (server: ToolServer, nextEnabled: boolean) => {
    setOptimisticDisabled((prev) => {
      const next = new Map(prev);
      next.set(server.id, !nextEnabled);
      return next;
    });
    try {
      await globalTools.set(server.id, nextEnabled);
    } catch (error) {
      setOptimisticDisabled((prev) => {
        const next = new Map(prev);
        next.delete(server.id);
        return next;
      });
      showToast(error instanceof Error ? error.message : 'Failed to update connector state.', 'error', 6000);
    }
  }, [showToast]);

  const handleInstallCatalogEntry = useCallback(async (entry: McpStoreEntry) => {
    setPendingEntryId(entry.id);
    try {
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
    } catch (error) {
      showToast(error instanceof Error ? error.message : `Failed to install ${entry.name}.`, 'error', 7000);
    } finally {
      setPendingEntryId(null);
    }
  }, [showToast]);

  const handleConnectOAuth = useCallback(async (server: ToolServer) => {
    setPendingEntryId(server.id);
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
      setPendingEntryId(null);
    }
  }, [showToast]);

  const handleDeleteConnector = useCallback(async (plugin: UnifiedPlugin) => {
    if (!plugin.connector) return;
    try {
      await deleteServer(plugin.connector.id);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to remove connector.', 'error', 6000);
    }
  }, [deleteServer, showToast]);

  const selectedConnector = useMemo(
    () => (selectedServerId ? serverWithOptimistic.find((s) => s.id === selectedServerId) ?? null : null),
    [selectedServerId, serverWithOptimistic],
  );

  const handleOpenConnectorDetail = useCallback((connector: ToolServer) => {
    setShowAddConnector(false);
    setConfirmingDeleteId(null);
    if (!connector.id.startsWith('builtin-')) {
      mcpForm.startEditing(connector);
    } else {
      mcpForm.resetForm();
    }
    setSelectedServerId(connector.id);
  }, [mcpForm]);

  const handleCloseConnectorDetail = useCallback(() => {
    mcpForm.resetForm();
    setConfirmingDeleteId(null);
    setSelectedServerId(null);
  }, [mcpForm]);

  const handleDeleteSelectedConnector = useCallback(async (serverId: string) => {
    if (confirmingDeleteId === serverId) {
      try {
        await deleteServer(serverId);
        handleCloseConnectorDetail();
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Failed to remove connector.', 'error', 6000);
      }
    } else {
      setConfirmingDeleteId(serverId);
      setTimeout(() => setConfirmingDeleteId((curr) => (curr === serverId ? null : curr)), 3000);
    }
  }, [confirmingDeleteId, deleteServer, handleCloseConnectorDetail, showToast]);

  const handleRunSkill = useCallback((skill: SkillOption) => {
    const token = serializeSkillMentionToken({
      id: skill.id,
      label: skill.title,
      name: skill.name,
      path: skill.filePath,
    });
    openSeededAgentTab(`${token}\n\nFollow this skill.`);
    onAfterOpenSession?.();
  }, [onAfterOpenSession, openSeededAgentTab]);

  const handleCreateSkill = useCallback(() => {
    if (!skillCreator) {
      openSeededAgentTab('Help me create a new reusable workspace skill (SKILL.md).');
      onAfterOpenSession?.();
      return;
    }
    const tabId = openNewTab();
    const token = serializeSkillMentionToken({
      id: skillCreator.id,
      label: skillCreator.title,
      name: skillCreator.name,
      path: skillCreator.filePath,
    });
    const detail = { agentId: tabId, prompt: `${token} `, autoSend: false };
    enqueuePendingAgentComposerSeed(detail);
    window.dispatchEvent(new CustomEvent(AGENT_SEED_COMPOSER_EVENT, { detail }));
    onAfterOpenSession?.();
  }, [onAfterOpenSession, openNewTab, openSeededAgentTab, skillCreator]);

  if (selectedConnector) {
    const isBuiltin = selectedConnector.id.startsWith('builtin-');
    return (
      <div
        className="mx-auto flex w-full max-w-[var(--oa-content-max)] flex-col gap-6 px-6 py-8"
        data-testid="plugins-detail-view"
      >
        <ToolDetailView
          tool={selectedConnector}
          onBack={handleCloseConnectorDetail}
          renderContent={
            !isBuiltin ? () => (
              <McpServerForm
                form={mcpForm}
                isNew={false}
                onDelete={() => void handleDeleteSelectedConnector(selectedConnector.id)}
                confirmingDelete={confirmingDeleteId === selectedConnector.id}
                autoFocus={false}
              />
            ) : undefined
          }
          renderToolControls={
            !isBuiltin ? (toolName) => (
              <ToolApprovalPicker
                value={mcpForm.formState.toolApprovalModes[toolName] ?? mcpForm.formState.defaultToolsApprovalMode}
                onChange={(mode) => mcpForm.setToolApprovalMode(toolName, mode)}
              />
            ) : undefined
          }
        />
      </div>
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
            Connectors, skills, and bundled capabilities available to your sessions.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleCreateSkill}
          >
            <Sparkles className="size-3.5" />
            <span>Create skill</span>
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              if (showAddConnector) {
                mcpForm.resetForm();
                setShowAddConnector(false);
              } else {
                mcpForm.startAdding();
                setShowAddConnector(true);
              }
            }}
            data-testid="plugins-add-connector-button"
          >
            {showAddConnector ? <X className="size-3.5" /> : <Plus className="size-3.5" />}
            <span>{showAddConnector ? 'Close' : 'Add connector'}</span>
          </Button>
        </div>
      </div>

      {/* Custom connector form */}
      {showAddConnector ? (
        <div
          className="rounded-[12px] p-4"
          style={{
            background: 'var(--oa-bg-subtle)',
            border: 'var(--border-width) solid var(--oa-border)',
          }}
        >
          <McpServerForm form={mcpForm} isNew={true} autoFocus={true} />
        </div>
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
            { id: 'connectors', label: 'Connectors' },
            { id: 'skills', label: 'Skills' },
            { id: 'builtin', label: 'Built-in' },
            ...(hasBundled ? [{ id: 'bundled', label: 'Skill + Connector' }] as const : []),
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
          <Plug className="size-5 text-muted-foreground/70" />
          <div className="text-ui-base font-medium text-foreground">No matching plugins</div>
          <p className="text-ui-sm text-muted-foreground">
            Try clearing your search or add a new connector or skill.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {filteredPlugins.map((plugin) => {
            const connector = plugin.connector;
            const skill = plugin.skill;
            const storeEntry = plugin.storeEntry;
            const needsAuth = connector ? toolServerNeedsAuth(connector) : false;
            const isBuiltin = plugin.source === 'builtin';
            const isPending = pendingEntryId === (storeEntry?.id ?? connector?.id);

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
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-ui-base font-medium text-foreground">
                        {plugin.name}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-ui-xs text-muted-foreground">
                        <span
                          className="rounded-[6px] px-1.5 py-0.5 font-medium text-foreground/80"
                          style={{
                            background: 'var(--oa-bg-input)',
                            border: 'var(--border-width) solid var(--oa-border)',
                          }}
                        >
                          {getPluginCapabilityLabel(plugin.capabilities)}
                        </span>
                        <span>{getPluginSourceLabel(plugin.source)}</span>
                        {connector ? (
                          <span>
                            ·{' '}
                            {needsAuth
                              ? 'Sign in required'
                              : connector.state.status === 'connected'
                                ? `${connector.state.tools?.length ? `${connector.state.tools.length} tools` : 'Connected'}`
                                : connector.state.status}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {connector ? (
                      <Switch
                        size="sm"
                        checked={plugin.enabled}
                        aria-label={`Toggle ${plugin.name}`}
                        onCheckedChange={(checked) => void handleToggleConnector(connector, checked)}
                      />
                    ) : null}
                  </div>

                  <p className="line-clamp-2 text-ui-sm leading-relaxed text-muted-foreground">
                    {plugin.description}
                  </p>
                </div>

                {/* Actions footer */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {skill ? (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => handleRunSkill(skill)}
                        >
                          <Play className="size-3" />
                          <span>Run</span>
                        </Button>
                        <TooltipWrapper tooltip="Open SKILL.md" tooltipSide="top">
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={() => openFile(skill.filePath)}
                          >
                            <FileText className="size-3" />
                            <span>Open</span>
                          </Button>
                        </TooltipWrapper>
                      </>
                    ) : null}

                    {connector ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => handleOpenConnectorDetail(connector)}
                        data-testid={`plugin-configure-${plugin.slug}`}
                      >
                        <Settings2 className="size-3" />
                        <span>{isBuiltin ? 'Details' : 'Configure'}</span>
                      </Button>
                    ) : null}

                    {!plugin.installed && storeEntry ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={isPending}
                        onClick={() => void handleInstallCatalogEntry(storeEntry)}
                      >
                        <Plus className="size-3" />
                        <span>{isPending ? 'Adding...' : 'Add connector'}</span>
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
                  </div>

                  {connector && !isBuiltin ? (
                    <TooltipWrapper tooltip={`Remove ${plugin.name}`} tooltipSide="top">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => void handleDeleteConnector(plugin)}
                        aria-label={`Remove ${plugin.name}`}
                        className="text-muted-foreground hover:bg-[var(--oa-danger-soft)] hover:text-destructive"
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </TooltipWrapper>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
