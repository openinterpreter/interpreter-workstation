import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Loader2, Plug, Sparkles } from 'lucide-react';

import type { DiscoveredMcp, DiscoveredPluginSource, DiscoveredSkill } from '../../../../shared/types/mcpDiscovery';
import { addToolServer } from '../../../api';
import { mcpDiscovery, servers as serversIpc, skills as skillsIpc } from '../../../ipc';
import { cn } from '../../../lib/utils';
import { OnboardingHeading, OnboardingScreenShell, OnboardingSection } from '../components/OnboardingScreenShell';
import { useOnboarding } from '../OnboardingContext';

interface PluginsOnboardingScreenProps {
  onNext: () => void;
}

const SOURCE_LABELS: Record<DiscoveredPluginSource, string> = {
  'claude-desktop': 'Claude Desktop',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
};

interface PluginSelectableItem {
  key: string;
  name: string;
  sourceLabel: string;
  itemKind: 'connector' | 'skill' | 'plugin';
  description: string;
  alreadyInstalled: boolean;
  mcp?: DiscoveredMcp;
  skill?: DiscoveredSkill;
}

export function PluginsOnboardingScreen({ onNext }: PluginsOnboardingScreenProps) {
  const { t } = useTranslation();
  const { currentStep, setFooterConfig } = useOnboarding();
  const stepRef = useRef(currentStep);

  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<PluginSelectableItem[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());

  useEffect(() => {
    let active = true;
    async function loadDiscoveredPlugins() {
      setLoading(true);
      setError(null);
      try {
        const [discovery, existingServersResp, existingSkillsResp] = await Promise.all([
          mcpDiscovery.discover(),
          serversIpc.list().catch(() => ({ servers: [] })),
          typeof skillsIpc?.list === 'function'
            ? skillsIpc.list().catch(() => ({ skills: [] }))
            : Promise.resolve({ skills: [] }),
        ]);
        if (!active) return;

        const existingServerNames = new Set(
          (existingServersResp?.servers ?? [])
            .map((s: { name?: string }) => s.name?.trim().toLowerCase())
            .filter((name: string | undefined): name is string => Boolean(name)),
        );
        const existingSkillNames = new Set(
          (existingSkillsResp?.skills ?? [])
            .map((s: { name?: string }) => s.name?.trim().toLowerCase())
            .filter((name: string | undefined): name is string => Boolean(name)),
        );

        const nextItems: PluginSelectableItem[] = [];
        for (const mcp of discovery.discovered ?? []) {
          const alreadyInstalled = existingServerNames.has(mcp.name.trim().toLowerCase());
          const transportSummary =
            mcp.transport === 'stdio'
              ? [mcp.command, ...(mcp.args ?? [])].filter(Boolean).join(' ')
              : mcp.url || mcp.transport;
          nextItems.push({
            key: `mcp:${mcp.id}`,
            name: mcp.name,
            sourceLabel: SOURCE_LABELS[mcp.source] || mcp.source,
            itemKind: 'connector',
            description: transportSummary || `${mcp.transport.toUpperCase()} MCP server`,
            alreadyInstalled,
            mcp,
          });
        }

        for (const skill of discovery.discoveredSkills ?? []) {
          const alreadyInstalled = existingSkillNames.has(skill.name.trim().toLowerCase());
          nextItems.push({
            key: `skill:${skill.id}`,
            name: skill.name,
            sourceLabel: SOURCE_LABELS[skill.source] || skill.source,
            itemKind: skill.kind === 'plugin' ? 'plugin' : 'skill',
            description: skill.description || `Imported from ${SOURCE_LABELS[skill.source] || skill.source}`,
            alreadyInstalled,
            skill,
          });
        }

        setItems(nextItems);
        setSelectedKeys(
          new Set(nextItems.filter((item) => !item.alreadyInstalled).map((item) => item.key)),
        );
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to scan local Claude and Codex plugins.');
      } finally {
        if (active) setLoading(false);
      }
    }
    void loadDiscoveredPlugins();
    return () => {
      active = false;
    };
  }, []);

  const toggleItem = useCallback((key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const selectedItems = useMemo(
    () => items.filter((item) => selectedKeys.has(item.key) && !item.alreadyInstalled),
    [items, selectedKeys],
  );

  const handleImportAndContinue = useCallback(async () => {
    if (selectedItems.length === 0) {
      onNext();
      return;
    }

    setImporting(true);
    setError(null);
    try {
      for (const item of selectedItems) {
        if (item.mcp) {
          const mcp = item.mcp;
          await addToolServer({
            name: mcp.name,
            transport: mcp.transport,
            enabled: true,
            ...(mcp.transport === 'stdio'
              ? {
                  command: mcp.command,
                  args: mcp.args ?? [],
                  env: mcp.env ?? {},
                }
              : {
                  url: mcp.url,
                  headers: mcp.headers ?? {},
                  ...(mcp.oauthResource ? { oauthResource: mcp.oauthResource } : {}),
                }),
          });
        } else if (item.skill && item.skill.kind === 'skill' && typeof mcpDiscovery.importSkill === 'function') {
          await mcpDiscovery.importSkill(item.skill.path, item.skill.name);
        }
      }
      onNext();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import one or more plugins.');
    } finally {
      setImporting(false);
    }
  }, [onNext, selectedItems]);

  const handleImportRef = useRef(handleImportAndContinue);
  handleImportRef.current = handleImportAndContinue;
  const count = selectedItems.length;
  const continueLabel = count > 0
    ? t('onboarding.plugins.importAndContinue', {
        count,
        defaultValue: count === 1 ? 'Import 1 plugin & Continue' : `Import ${count} plugins & Continue`,
      })
    : t('onboarding.nav.continue', 'Continue');

  useEffect(() => {
    setFooterConfig({
      step: stepRef.current,
      continueLabel,
      continueLoading: importing,
      continueDisabled: importing,
      continueAction: () => {
        void handleImportRef.current();
      },
    });
  }, [continueLabel, importing, setFooterConfig]);

  return (
    <OnboardingScreenShell size="medium" align="top">
      <div className="mx-auto w-full max-w-[600px] space-y-5">
        <OnboardingHeading
          title={t('onboarding.plugins.title', 'Plugins')}
          description={t(
            'onboarding.plugins.description',
            'Import your existing connectors and skills from Claude Desktop, Claude Code, Codex, and Cursor so you can pick up right where you left off.',
          )}
          align="center"
        />

        {loading ? (
          <OnboardingSection tone="muted" padding="md">
            <div className="flex items-center justify-center gap-2.5 py-6 text-ui-sm text-[var(--oa-text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span>{t('onboarding.plugins.scanning', 'Scanning Claude and Codex plugins...')}</span>
            </div>
          </OnboardingSection>
        ) : items.length === 0 ? (
          <OnboardingSection tone="muted" padding="md">
            <div className="py-5 text-center space-y-1.5">
              <p className="text-ui-sm font-medium text-[var(--oa-text-strong)]">
                {t('onboarding.plugins.emptyTitle', 'No plugins detected on this computer')}
              </p>
              <p className="text-ui-xs text-[var(--oa-text-muted)]">
                {t(
                  'onboarding.plugins.emptyDescription',
                  'You can add connectors and skills anytime from Settings → Plugins.',
                )}
              </p>
            </div>
          </OnboardingSection>
        ) : (
          <OnboardingSection tone="muted" padding="sm">
            <div className="divide-y divide-[var(--oa-border)] max-h-[340px] overflow-y-auto px-1">
              {items.map((item) => {
                const checked = item.alreadyInstalled || selectedKeys.has(item.key);
                const kindLabel =
                  item.itemKind === 'connector'
                    ? t('onboarding.plugins.connectorBadge', 'Connector')
                    : item.itemKind === 'plugin'
                      ? t('onboarding.plugins.pluginBadge', 'Plugin')
                      : t('onboarding.plugins.skillBadge', 'Skill');
                return (
                  <button
                    key={item.key}
                    type="button"
                    disabled={item.alreadyInstalled || importing}
                    onClick={() => toggleItem(item.key)}
                    data-testid={`plugin-import-row-${item.key}`}
                    className={cn(
                      'flex w-full items-center justify-between gap-3 px-2 py-2.5 text-left transition-colors rounded-[10px]',
                      !item.alreadyInstalled && 'hover:bg-foreground/[0.03]',
                    )}
                  >
                    <div className="flex min-w-0 items-start gap-3">
                      <div
                        className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px]"
                        style={{
                          border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 58%, transparent)',
                          backgroundColor: 'color-mix(in srgb, var(--oa-bg-app) 75%, var(--oa-bg-subtle) 25%)',
                        }}
                      >
                        {item.mcp ? (
                          <Plug className="h-4 w-4 text-[var(--oa-text-muted)]" aria-hidden="true" />
                        ) : (
                          <Sparkles className="h-4 w-4 text-[var(--oa-text-muted)]" aria-hidden="true" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-ui-sm font-medium text-[var(--oa-text-strong)]">
                            {item.name}
                          </span>
                          <span className="rounded-full border border-[var(--oa-border)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--oa-text-muted)]">
                            {item.sourceLabel}
                          </span>
                          <span className="rounded-full bg-foreground/[0.05] px-1.5 py-0.5 text-[10px] font-medium text-[var(--oa-text-muted)]">
                            {kindLabel}
                          </span>
                        </div>
                        <p className="mt-0.5 truncate text-ui-xs text-[var(--oa-text-muted)]">
                          {item.description}
                        </p>
                      </div>
                    </div>

                    <span
                      className={cn(
                        'flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] border transition-colors',
                        checked
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-[var(--oa-border)] bg-transparent',
                      )}
                      aria-hidden="true"
                    >
                      {checked ? <Check className="h-3.5 w-3.5" /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </OnboardingSection>
        )}

        {error ? (
          <p className="text-center text-ui-xs text-destructive">{error}</p>
        ) : null}
      </div>
    </OnboardingScreenShell>
  );
}
