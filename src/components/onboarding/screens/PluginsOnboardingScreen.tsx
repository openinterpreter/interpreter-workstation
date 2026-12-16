import { useTranslation } from 'react-i18next';
import { Check, Loader2, Plug, Sparkles } from 'lucide-react';

import { useOnboardingFooter } from '../../../hooks/useOnboardingFooter';
import { usePluginsOnboarding } from '../../../hooks/usePluginsOnboarding';
import { cn } from '../../../lib/utils';
import { OnboardingHeading, OnboardingScreenShell, OnboardingSection } from '../components/OnboardingScreenShell';

interface PluginsOnboardingScreenProps {
  onNext: () => void;
}

export function PluginsOnboardingScreen({ onNext }: PluginsOnboardingScreenProps) {
  const { t } = useTranslation();
  const {
    loading,
    importing,
    error,
    items,
    selectableItems,
    selectedKeys,
    selectedItems,
    toggleItem,
    selectAll,
    deselectAll,
    importAndContinue,
  } = usePluginsOnboarding(onNext);

  const count = selectedItems.length;
  const continueLabel = count > 0
    ? t('onboarding.plugins.importAndContinue', {
        count,
        defaultValue: count === 1 ? 'Import 1 plugin & Continue' : `Import ${count} plugins & Continue`,
      })
    : t('onboarding.nav.continue', 'Continue');

  useOnboardingFooter({
    continueLabel,
    continueLoading: importing,
    continueDisabled: importing,
    onContinue: importAndContinue,
  });

  return (
    <OnboardingScreenShell size="medium">
      <div className="mx-auto w-full max-w-[560px] space-y-5">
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
                  'You can install plugins anytime from the Plugins tab.',
                )}
              </p>
            </div>
          </OnboardingSection>
        ) : (
          <OnboardingSection tone="muted" padding="sm">
            {selectableItems.length > 0 ? (
              <div className="flex items-center justify-between border-b border-[var(--oa-border)] px-2 pb-2 mb-1">
                <span className="text-ui-xs text-[var(--oa-text-muted)]">
                  {selectedItems.length} of {selectableItems.length} selected
                </span>
                <button
                  type="button"
                  disabled={importing}
                  data-testid="plugins-bulk-toggle"
                  onClick={() => (selectedItems.length > 0 ? deselectAll() : selectAll())}
                  className="text-ui-xs font-medium text-[var(--oa-text-muted)] hover:text-[var(--oa-text-strong)] transition-colors disabled:opacity-50"
                >
                  {selectedItems.length > 0
                    ? t('onboarding.plugins.deselectAll', { defaultValue: 'Deselect all' })
                    : t('onboarding.plugins.selectAll', { defaultValue: 'Select all' })}
                </button>
              </div>
            ) : null}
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

        {error ? <p className="text-center text-ui-xs text-destructive">{error}</p> : null}
      </div>
    </OnboardingScreenShell>
  );
}
