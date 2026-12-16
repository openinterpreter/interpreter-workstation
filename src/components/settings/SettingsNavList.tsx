import type { ComponentType, MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AudioLines,
  Footprints,
  Globe,
  MessageSquare,
  Monitor,
  Palette,
  Settings,
  Shield,
  Volume2,
} from 'lucide-react';
import { SETTINGS_TAB_ID } from '../../../shared/element-ids';
import {
  SETTINGS_TABS,
  WORKSPACE_SETTINGS_TAB_IDS,
  type SettingsTabId,
} from '../../../shared/settingsCatalog';

export const SETTINGS_TAB_ICONS: Record<SettingsTabId, ComponentType<{ className?: string }>> = {
  general: Settings,
  models: MessageSquare,
  permissions: Shield,
  browser: Globe,
  textToSpeech: AudioLines,
  sounds: Volume2,
  overlay: Monitor,
  inbox: Footprints,
  style: Palette,
};

interface SettingsNavListProps {
  activeTab: SettingsTabId;
  onSelectTab: (tabId: SettingsTabId) => void;
  overlayVisible: boolean;
  tabRefs?: MutableRefObject<Partial<Record<SettingsTabId, HTMLButtonElement | null>>>;
  testIdPrefix?: string;
}

export function SettingsNavList({
  activeTab,
  onSelectTab,
  overlayVisible,
  tabRefs,
  testIdPrefix,
}: SettingsNavListProps) {
  const { t } = useTranslation();
  const visibleTabKeys = SETTINGS_TABS.map((tab) => tab.id).filter(
    (key) => key !== 'overlay' || overlayVisible,
  );
  const tabCatalogById = Object.fromEntries(SETTINGS_TABS.map((tab) => [tab.id, tab])) as Record<
    SettingsTabId,
    (typeof SETTINGS_TABS)[number]
  >;
  const workspaceTabKeys = visibleTabKeys.filter((key) => WORKSPACE_SETTINGS_TAB_IDS.has(key));
  const capabilityTabKeys = visibleTabKeys.filter((key) => !WORKSPACE_SETTINGS_TAB_IDS.has(key));

  const renderNavTab = (key: SettingsTabId) => {
    const Icon = SETTINGS_TAB_ICONS[key];
    const isActive = activeTab === key;
    const tabCatalog = tabCatalogById[key];

    return (
      <button
        key={key}
        ref={(el) => {
          if (tabRefs) tabRefs.current[key] = el;
        }}
        type="button"
        onClick={() => onSelectTab(key)}
        data-testid={testIdPrefix ? `${testIdPrefix}-${key}` : SETTINGS_TAB_ID(key)}
        data-help-title={t(tabCatalog.titleKey, { defaultValue: tabCatalog.defaultLabel })}
        data-help-description={t(tabCatalog.descriptionKey, { defaultValue: tabCatalog.defaultLabel })}
        className={[
          'relative flex w-full items-center gap-2.5 rounded-[8px] px-2.5 py-1.5 text-left text-ui-sm leading-5 transition-[background-color,color,opacity] duration-150',
          isActive
            ? 'bg-foreground/[0.07] font-medium text-foreground'
            : 'text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground',
        ].join(' ')}
      >
        <Icon className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">
          {t(tabCatalog.titleKey, { defaultValue: tabCatalog.defaultLabel })}
        </span>
      </button>
    );
  };

  return (
    <nav className="space-y-4">
      <div>
        <div className="mb-1 px-2.5 text-ui-xs font-medium text-muted-foreground/70">
          Workspace
        </div>
        <div className="space-y-0.5">{workspaceTabKeys.map(renderNavTab)}</div>
      </div>
      {capabilityTabKeys.length > 0 ? (
        <div>
          <div className="mb-1 px-2.5 text-ui-xs font-medium text-muted-foreground/70">
            Capabilities
          </div>
          <div className="space-y-0.5">{capabilityTabKeys.map(renderNavTab)}</div>
        </div>
      ) : null}
    </nav>
  );
}
