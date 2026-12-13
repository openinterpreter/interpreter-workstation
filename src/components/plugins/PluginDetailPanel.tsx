import {
  ArrowLeft,
  ExternalLink,
  FileText,
  KeyRound,
  Plus,
  Trash2,
} from 'lucide-react';
import type { ToolServer } from '../../api';
import type { useMcpServerForm } from '../../hooks/useMcpServerForm';
import { useCodexPluginDetail } from '../../hooks/usePluginsSkills';
import type { UnifiedPlugin } from '../../utils/pluginsCatalog';
import { McpServerForm, ToolDetailView } from '../tools';
import { Button } from '../ui/button';
import { Switch } from '../ui/switch';
import { PluginIcon } from './PluginIcon';
import { cn } from '@/lib/utils';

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
            value === mode ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
          )}
          onClick={() => onChange(mode)}
        >
          {mode}
        </Button>
      ))}
    </div>
  );
}

export interface PluginDetailPanelProps {
  plugin: UnifiedPlugin;
  mcpForm: ReturnType<typeof useMcpServerForm>;
  confirmingDeleteId: string | null;
  pendingActionId: string | null;
  needsAuth: boolean;
  onBack: () => void;
  onOpenFile: (filePath: string) => void;
  onOpenExternal: (url: string) => Promise<void>;
  onToggleEnabled: (plugin: UnifiedPlugin, checked: boolean) => Promise<void>;
  onInstall: (plugin: UnifiedPlugin) => Promise<void>;
  onUninstall: (plugin: UnifiedPlugin) => Promise<void>;
  onConnectOAuth: (server: ToolServer) => Promise<void>;
  onDeleteServer: (serverId: string) => Promise<void>;
}

export function PluginDetailPanel({
  plugin,
  mcpForm,
  confirmingDeleteId,
  pendingActionId,
  needsAuth,
  onBack,
  onOpenFile,
  onOpenExternal,
  onToggleEnabled,
  onInstall,
  onUninstall,
  onConnectOAuth,
  onDeleteServer,
}: PluginDetailPanelProps) {
  const codexPlugin = plugin.codexPlugin;
  const { codexDetail, loadingDetail } = useCodexPluginDetail(codexPlugin);

  const connector = plugin.connector;
  const isBuiltinServer = connector?.id.startsWith('builtin-') ?? false;
  const isPending = pendingActionId === plugin.id
    || (connector ? pendingActionId === connector.id : false)
    || (plugin.storeEntry ? pendingActionId === plugin.storeEntry.id : false);

  const longDescription = codexDetail?.description
    || codexPlugin?.interface?.longDescription
    || plugin.description;
  const websiteUrl = codexPlugin?.interface?.websiteUrl;
  const capabilities = plugin.builtinCapabilities ?? [];
  const codexSkills = codexDetail?.skills ?? [];
  const codexMcpServers = codexDetail?.mcpServers ?? [];
  const codexApps = codexDetail?.apps ?? [];

  return (
    <div
      className="mx-auto flex w-full max-w-[var(--oa-content-max)] flex-col gap-6 px-6 py-8"
      data-testid="plugins-detail-view"
    >
      {/* Back navigation */}
      <div>
        <Button type="button" variant="ghost" size="sm" onClick={onBack} className="-ml-2 text-muted-foreground">
          <ArrowLeft className="size-3.5" />
          <span>Back to Plugins</span>
        </Button>
      </div>

      {/* Plugin Header */}
      <div
        className="flex flex-wrap items-start justify-between gap-4 rounded-[12px] p-5"
        style={{
          background: 'var(--oa-bg-subtle)',
          border: 'var(--border-width) solid var(--oa-border)',
        }}
      >
        <div className="flex min-w-0 items-start gap-3.5">
          <PluginIcon plugin={plugin} size="lg" />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-ui-title font-semibold tracking-[-0.015em] text-foreground">
                {plugin.name}
              </h1>
              <span
                className="rounded-[6px] px-1.5 py-0.5 text-ui-xs font-medium text-foreground/80"
                style={{
                  background: 'var(--oa-bg-input)',
                  border: 'var(--border-width) solid var(--oa-border)',
                }}
              >
                {plugin.sourceLabel}
              </span>
              {plugin.category ? (
                <span className="text-ui-xs text-muted-foreground">{plugin.category}</span>
              ) : null}
            </div>
            {plugin.developerName ? (
              <div className="text-ui-xs text-muted-foreground">By {plugin.developerName}</div>
            ) : null}
            <p className="pt-1 text-ui-sm leading-relaxed text-muted-foreground">
              {longDescription}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {plugin.toggleable ? (
            <Switch
              size="sm"
              checked={plugin.enabled}
              aria-label={`Toggle ${plugin.name}`}
              onCheckedChange={(checked) => void onToggleEnabled(plugin, checked)}
            />
          ) : null}

          {!plugin.installed ? (
            <Button
              type="button"
              size="sm"
              disabled={isPending}
              onClick={() => void onInstall(plugin)}
              data-testid={`plugin-detail-install-${plugin.slug}`}
            >
              <Plus className="size-3.5" />
              <span>{isPending ? 'Installing...' : 'Install'}</span>
            </Button>
          ) : null}

          {connector && needsAuth ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isPending}
              onClick={() => void onConnectOAuth(connector)}
            >
              <KeyRound className="size-3.5" />
              <span>{isPending ? 'Connecting...' : 'Connect'}</span>
            </Button>
          ) : null}

          {codexPlugin?.installed ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isPending}
              onClick={() => void onUninstall(plugin)}
              className="text-muted-foreground hover:text-destructive"
              data-testid={`plugin-detail-uninstall-${plugin.slug}`}
            >
              <Trash2 className="size-3.5" />
              <span>{isPending ? 'Removing...' : 'Uninstall'}</span>
            </Button>
          ) : null}

          {websiteUrl ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void onOpenExternal(websiteUrl)}
            >
              <ExternalLink className="size-3.5" />
              <span>Website</span>
            </Button>
          ) : null}
        </div>
      </div>

      {/* Built-in capabilities */}
      {capabilities.length > 0 ? (
        <section className="space-y-2.5">
          <h2 className="text-ui-sm font-medium text-foreground">Included Capabilities</h2>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {capabilities.map((cap) => (
              <div
                key={cap.id}
                className="rounded-[10px] p-3"
                style={{
                  background: 'var(--oa-bg-subtle)',
                  border: 'var(--border-width) solid var(--oa-border)',
                }}
              >
                <div className="text-ui-sm font-medium text-foreground">{cap.label}</div>
                <p className="mt-0.5 text-ui-xs text-muted-foreground">{cap.description}</p>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* Codex plugin details (skills, MCP servers, apps) */}
      {codexPlugin ? (
        <div className="space-y-4">
          {loadingDetail ? (
            <div className="text-ui-sm text-muted-foreground">Loading plugin details...</div>
          ) : null}

          {codexSkills.length > 0 ? (
            <section className="space-y-2">
              <h2 className="text-ui-sm font-medium text-foreground">
                Skills ({codexSkills.length})
              </h2>
              <div className="space-y-1.5">
                {codexSkills.map((skill) => (
                  <div
                    key={skill.path ?? skill.name}
                    className="flex items-start justify-between gap-3 rounded-[10px] p-3"
                    style={{
                      background: 'var(--oa-bg-subtle)',
                      border: 'var(--border-width) solid var(--oa-border)',
                    }}
                  >
                    <div className="min-w-0">
                      <div className="text-ui-sm font-medium text-foreground">{skill.name}</div>
                      <p className="mt-0.5 text-ui-xs text-muted-foreground">
                        {skill.shortDescription || skill.description}
                      </p>
                    </div>
                    {skill.path ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => onOpenFile(skill.path!)}
                      >
                        <FileText className="size-3" />
                        <span>Open</span>
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {codexMcpServers.length > 0 || codexApps.length > 0 ? (
            <section className="space-y-2">
              <h2 className="text-ui-sm font-medium text-foreground">Bundled Integrations</h2>
              <div className="flex flex-wrap gap-2">
                {codexMcpServers.map((srv) => (
                  <span
                    key={srv}
                    className="rounded-[8px] px-2.5 py-1 text-ui-xs text-foreground"
                    style={{
                      background: 'var(--oa-bg-subtle)',
                      border: 'var(--border-width) solid var(--oa-border)',
                    }}
                  >
                    MCP: {srv}
                  </span>
                ))}
                {codexApps.map((app) => (
                  <span
                    key={app.id}
                    className="rounded-[8px] px-2.5 py-1 text-ui-xs text-foreground"
                    style={{
                      background: 'var(--oa-bg-subtle)',
                      border: 'var(--border-width) solid var(--oa-border)',
                    }}
                  >
                    App: {app.name}
                  </span>
                ))}
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      {/* Custom/Workspace skill markdown viewer */}
      {!codexPlugin && !capabilities.length && plugin.skills.length > 0 ? (
        <section className="space-y-2">
          <h2 className="text-ui-sm font-medium text-foreground">Skill Definition</h2>
          <div className="space-y-1.5">
            {plugin.skills.map((skill) => (
              <div
                key={skill.id}
                className="flex items-center justify-between gap-3 rounded-[10px] p-3"
                style={{
                  background: 'var(--oa-bg-subtle)',
                  border: 'var(--border-width) solid var(--oa-border)',
                }}
              >
                <div className="min-w-0">
                  <div className="truncate text-ui-sm font-medium text-foreground">{skill.title}</div>
                  <div className="truncate text-ui-xs text-muted-foreground">{skill.filePath}</div>
                </div>
                <Button type="button" variant="outline" size="xs" onClick={() => onOpenFile(skill.filePath)}>
                  <FileText className="size-3" />
                  <span>Open SKILL.md</span>
                </Button>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* Attached ToolServer / MCP configuration */}
      {connector ? (
        <ToolDetailView
          tool={connector}
          onBack={onBack}
          renderContent={
            !isBuiltinServer
              ? () => (
                  <McpServerForm
                    form={mcpForm}
                    isNew={false}
                    onDelete={() => void onDeleteServer(connector.id)}
                    confirmingDelete={confirmingDeleteId === connector.id}
                    autoFocus={false}
                  />
                )
              : undefined
          }
          renderToolControls={
            !isBuiltinServer
              ? (toolName) => (
                  <ToolApprovalPicker
                    value={
                      mcpForm.formState.toolApprovalModes[toolName]
                      ?? mcpForm.formState.defaultToolsApprovalMode
                    }
                    onChange={(mode) => mcpForm.setToolApprovalMode(toolName, mode)}
                  />
                )
              : undefined
          }
        />
      ) : null}
    </div>
  );
}
