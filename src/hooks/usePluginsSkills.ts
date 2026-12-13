import { useEffect, useState } from 'react';
import type { CodexPluginDetail, CodexPluginSummary } from '../../shared/types/plugin';
import { plugins as pluginsIpc } from '@/ipc';

export function usePluginsSkills(loadSkills: () => Promise<void>) {
  useEffect(() => {
    void loadSkills();
  }, [loadSkills]);
}

export function useCodexPluginsSync(
  searchQuery: string,
  loadCodexPlugins: (query?: string) => Promise<void>,
  onDebouncedQueryChange?: (query: string) => void,
) {
  const [debouncedQuery, setDebouncedQuery] = useState(() => searchQuery.trim());

  useEffect(() => {
    const trimmed = searchQuery.trim();
    const timer = setTimeout(() => {
      setDebouncedQuery(trimmed);
      onDebouncedQueryChange?.(trimmed);
    }, 200);
    return () => clearTimeout(timer);
  }, [onDebouncedQueryChange, searchQuery]);

  useEffect(() => {
    void loadCodexPlugins(debouncedQuery);
  }, [debouncedQuery, loadCodexPlugins]);

  return debouncedQuery;
}

export function useCodexPluginDetail(codexPlugin: CodexPluginSummary | undefined) {
  const [codexDetail, setCodexDetail] = useState<CodexPluginDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  useEffect(() => {
    let active = true;
    setCodexDetail(null);
    if (!codexPlugin) {
      setLoadingDetail(false);
      return;
    }

    setLoadingDetail(true);
    pluginsIpc.read({
      pluginName: codexPlugin.name,
      marketplacePath: codexPlugin.marketplacePath,
      remoteMarketplaceName: codexPlugin.marketplacePath ? null : codexPlugin.marketplaceName,
    })
      .then((res) => {
        if (active && res.success && res.data) {
          setCodexDetail(res.data);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingDetail(false);
      });

    return () => {
      active = false;
    };
  }, [codexPlugin]);

  return { codexDetail, loadingDetail };
}
