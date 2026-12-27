import { useCallback, useEffect, useRef, useState } from 'react';

import { legacyWireAllows, readHarnessCatalog, type HarnessCatalog } from '../../shared/interpreterHarness';
import { providers as providersIpc } from '../ipc';
import type { SupportedOpenAIOAuthModel } from '../../shared/types/provider';
import type { v2 } from '../../server/handlers/codex-generated-types/index';

/**
 * use-interpreter-models.ts
 *
 * Shared hooks for fetching dynamic provider and model lists from the
 * Interpreter app-server. Both onboarding and settings consume these so the
 * lists shown to users always come from the runtime, never a hardcoded array.
 *
 * Mirrors the exact pattern and guarantees of use-hosted-model-catalog.ts:
 * - useState for data/loading/error
 * - requestId race guard to ignore stale async responses
 * - NO hardcoded fallback on failure; setData(null) + setError(message)
 * - expose refresh() for explicit retry
 */

export interface InterpreterProvidersState {
  data: v2.InterpreterProvider[] | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

export interface InterpreterModelsState {
  data: SupportedOpenAIOAuthModel[] | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

export interface InterpreterHarnessesState {
  data: HarnessCatalog | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

/**
 * Fetch the Interpreter provider list from the app-server.
 *
 * @param includeUnconfigured - if true, also list bundled quick-add presets so
 *   the user can browse providers before pasting a key.
 *
 * On failure the data stays null and `error` is set (no silent hardcoded
 * fallback); callers surface the error and offer retry via `refresh`.
 */
export function useInterpreterProviders(
  includeUnconfigured?: boolean,
): InterpreterProvidersState {
  const [data, setData] = useState<v2.InterpreterProvider[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const { providers } = await providersIpc.listInterpreterProviders(includeUnconfigured);
      if (requestId !== requestIdRef.current) return;
      setData(providers);
    } catch (err) {
      if (requestId !== requestIdRef.current) return;
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[interpreter-models] listInterpreterProviders failed: ${message}`);
      setData(null);
      setError(message);
    }

    if (requestId === requestIdRef.current) {
      setLoading(false);
    }
  }, [includeUnconfigured]);

  useEffect(() => {
    void load();
  }, [load]);

  return { data, loading, error, refresh: () => void load() };
}

/**
 * Fetch the Interpreter model list for a provider from the app-server.
 *
 * @param providerId - optional; if omitted, lists the active provider's models.
 * @param includeHidden - optional; if true, include hidden models.
 *
 * On failure the data stays null and `error` is set (no silent hardcoded
 * fallback); callers surface the error and offer retry via `refresh`.
 */
export function useInterpreterModels(
  providerId?: string,
  includeHidden?: boolean,
): InterpreterModelsState {
  const [data, setData] = useState<SupportedOpenAIOAuthModel[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const { models } = await providersIpc.listInterpreterModels(providerId, includeHidden);
      if (requestId !== requestIdRef.current) return;
      setData(models);
    } catch (err) {
      if (requestId !== requestIdRef.current) return;
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[interpreter-models] listInterpreterModels(${providerId ?? 'active'}) failed: ${message}`);
      setData(null);
      setError(message);
    }

    if (requestId === requestIdRef.current) {
      setLoading(false);
    }
  }, [providerId, includeHidden]);

  useEffect(() => {
    void load();
  }, [load]);

  return { data, loading, error, refresh: () => void load() };
}

export async function fetchHarnesses(providerId: string, model?: string, wireApi?: string): Promise<HarnessCatalog> {
  const { harnesses, source } = await providersIpc.listInterpreterHarnesses(providerId, model?.trim() || undefined);
  if (!source) throw new Error('Missing runtime identity for harness discovery.');
  const catalog = readHarnessCatalog(harnesses, source);
  if (providerId === 'local' && catalog.legacy) throw new Error('Built-in Local is unavailable.');
  if (!catalog.legacy || !wireApi) return catalog;
  return { ...catalog, choices: catalog.choices.filter(row => legacyWireAllows(row.configName, wireApi)) };
}

/** Never expose the previous model's choices, even before the next effect runs. */
export function useInterpreterHarnesses(providerId?: string, model?: string, wireApi?: string): InterpreterHarnessesState {
  const [revision, setRevision] = useState(0);
  const key = JSON.stringify([providerId, model, wireApi, revision]);
  const [result, setResult] = useState<{ key: string; data: HarnessCatalog | null }>();
  useEffect(() => {
    if (!providerId) return;
    let current = true;
    setResult(undefined);
    void fetchHarnesses(providerId, model, wireApi).then(
      data => { if (current) setResult({ key, data }); },
      () => { if (current) setResult({ key, data: null }); },
    );
    return () => { current = false; };
  }, [key, providerId, model, wireApi]);
  return {
    data: result?.key === key ? result.data : null,
    loading: !!providerId && result?.key !== key,
    error: result?.key === key && !result.data ? 'Compatible harnesses could not be verified.' : null,
    refresh: () => setRevision(value => value + 1),
  };
}
