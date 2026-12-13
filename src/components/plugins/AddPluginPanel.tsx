import { useState } from 'react';
import { FolderGit2, Plug, RefreshCw, Trash2 } from 'lucide-react';
import type { CodexPluginMarketplace } from '../../../shared/types/plugin';
import type { useMcpServerForm } from '../../hooks/useMcpServerForm';
import { McpServerForm } from '../tools';
import { Button } from '../ui/button';
import { cn } from '@/lib/utils';

type AddPluginTab = 'marketplace' | 'mcp';

export interface AddPluginPanelProps {
  mcpForm: ReturnType<typeof useMcpServerForm>;
  localMarketplaces: readonly CodexPluginMarketplace[];
  onAddMarketplace: (source: string, refName?: string) => Promise<void>;
  onUpgradeMarketplace: (marketplaceName?: string) => Promise<void>;
  onRemoveMarketplace: (marketplaceName: string) => Promise<void>;
}

export function AddPluginPanel({
  mcpForm,
  localMarketplaces,
  onAddMarketplace,
  onUpgradeMarketplace,
  onRemoveMarketplace,
}: AddPluginPanelProps) {
  const [activeTab, setActiveTab] = useState<AddPluginTab>('marketplace');
  const [source, setSource] = useState('');
  const [refName, setRefName] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmitMarketplace = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = source.trim();
    if (!trimmed) return;
    setSubmitting(true);
    try {
      await onAddMarketplace(trimmed, refName.trim() || undefined);
      setSource('');
      setRefName('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="rounded-[12px] p-4 space-y-4"
      style={{
        background: 'var(--oa-bg-subtle)',
        border: 'var(--border-width) solid var(--oa-border)',
      }}
      data-testid="add-plugin-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 rounded-control bg-muted p-1">
          <Button
            type="button"
            size="sm"
            variant={activeTab === 'marketplace' ? 'secondary' : 'ghost'}
            onClick={() => setActiveTab('marketplace')}
            className={cn(activeTab === 'marketplace' ? 'text-foreground' : 'text-muted-foreground')}
            data-testid="add-plugin-tab-marketplace"
          >
            <FolderGit2 className="size-3.5" />
            <span>Marketplace</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant={activeTab === 'mcp' ? 'secondary' : 'ghost'}
            onClick={() => setActiveTab('mcp')}
            className={cn(activeTab === 'mcp' ? 'text-foreground' : 'text-muted-foreground')}
            data-testid="add-plugin-tab-mcp"
          >
            <Plug className="size-3.5" />
            <span>Custom MCP</span>
          </Button>
        </div>
      </div>

      {activeTab === 'marketplace' ? (
        <div className="space-y-4">
          <form onSubmit={(e) => void handleSubmitMarketplace(e)} className="space-y-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="sm:col-span-2">
                <label className="mb-1 block text-ui-xs font-medium text-foreground">
                  Git repository URL or local folder path
                </label>
                <input
                  type="text"
                  value={source}
                  onChange={(e) => setSource(e.target.value)}
                  placeholder="https://github.com/org/plugins.git or /path/to/marketplace"
                  data-testid="marketplace-source-input"
                  className="h-[var(--oa-control-h-sm)] w-full rounded-[8px] px-3 text-ui-sm text-foreground placeholder:text-muted-foreground/65 focus:outline-none"
                  style={{
                    background: 'var(--oa-bg-input)',
                    border: 'var(--border-width) solid var(--oa-border)',
                  }}
                />
              </div>
              <div>
                <label className="mb-1 block text-ui-xs font-medium text-foreground">
                  Branch or tag (optional)
                </label>
                <input
                  type="text"
                  value={refName}
                  onChange={(e) => setRefName(e.target.value)}
                  placeholder="main"
                  data-testid="marketplace-ref-input"
                  className="h-[var(--oa-control-h-sm)] w-full rounded-[8px] px-3 text-ui-sm text-foreground placeholder:text-muted-foreground/65 focus:outline-none"
                  style={{
                    background: 'var(--oa-bg-input)',
                    border: 'var(--border-width) solid var(--oa-border)',
                  }}
                />
              </div>
            </div>
            <div className="flex items-center justify-end">
              <Button
                type="submit"
                size="sm"
                disabled={submitting || !source.trim()}
                data-testid="marketplace-submit-button"
              >
                <span>{submitting ? 'Adding...' : 'Add marketplace'}</span>
              </Button>
            </div>
          </form>

          {localMarketplaces.length > 0 ? (
            <div className="space-y-2 border-t pt-3" style={{ borderColor: 'var(--oa-border)' }}>
              <div className="text-ui-xs font-medium text-muted-foreground">
                Registered Marketplaces ({localMarketplaces.length})
              </div>
              <div className="space-y-1.5">
                {localMarketplaces.map((mp) => (
                  <div
                    key={mp.name}
                    className="flex items-center justify-between gap-2 rounded-[8px] px-3 py-2"
                    style={{
                      background: 'var(--oa-bg-input)',
                      border: 'var(--border-width) solid var(--oa-border)',
                    }}
                  >
                    <div className="min-w-0">
                      <div className="truncate text-ui-sm font-medium text-foreground">
                        {mp.displayName || mp.name}
                      </div>
                      <div className="truncate text-ui-xs text-muted-foreground">
                        {mp.totalPluginCount} plugin{mp.totalPluginCount === 1 ? '' : 's'}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Refresh ${mp.displayName || mp.name}`}
                        onClick={() => void onUpgradeMarketplace(mp.name)}
                      >
                        <RefreshCw className="size-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Remove ${mp.displayName || mp.name}`}
                        className="text-muted-foreground hover:text-destructive"
                        onClick={() => void onRemoveMarketplace(mp.name)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <McpServerForm form={mcpForm} isNew={true} autoFocus={true} />
      )}
    </div>
  );
}
