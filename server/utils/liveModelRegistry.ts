import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ANTHROPIC_MODEL_OPTIONS,
  DEEPSEEK_MODEL_OPTIONS,
  GOOGLE_MODEL_OPTIONS,
  GROQ_MODEL_OPTIONS,
  OPENAI_MODEL_OPTIONS,
  OPENROUTER_MODEL_OPTIONS,
} from '../../shared/generated/modelCatalog';
import { resolveInterpreterHome } from '../../shared/interpreterHome';
import type { SupportedOpenAIOAuthModel } from '../../shared/types/provider';

const MODELS_DEV_URL = 'https://models.dev/api.json';
const LIVE_MODEL_CATALOG_CACHE_FILENAME = 'models-dev-catalog.json';
export const LIVE_MODEL_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

export interface LiveRegistryModelEntry extends SupportedOpenAIOAuthModel {
  releaseDate?: string;
}

interface ModelsDevApiModel {
  id?: string;
  name?: string;
  status?: string;
  tool_call?: boolean;
  release_date?: string;
}

interface ModelsDevApiProvider {
  models?: Record<string, ModelsDevApiModel>;
}

type ModelsDevApiResponse = Record<string, ModelsDevApiProvider>;

interface LiveModelCatalogCacheFile {
  fetchedAt: number;
  providers: Record<string, LiveRegistryModelEntry[]>;
}

export interface LiveModelRegistryServiceDeps {
  now: () => number;
  readCache: () => Promise<LiveModelCatalogCacheFile | null>;
  writeCache: (cache: LiveModelCatalogCacheFile) => Promise<void>;
  fetchRemoteCatalog: () => Promise<ModelsDevApiResponse>;
}

export interface LiveModelRegistryService {
  listProviderModels(
    providerId: string,
    options?: { forceRefresh?: boolean },
  ): Promise<LiveRegistryModelEntry[]>;
}

function getCacheFilePath(): string {
  return path.join(resolveInterpreterHome(), LIVE_MODEL_CATALOG_CACHE_FILENAME);
}

export function mapProviderToModelsDevKey(providerId: string): string {
  const normalized = providerId.trim().toLowerCase();
  switch (normalized) {
    case 'gemini':
    case 'google':
    case 'google-gemini':
      return 'google';
    case 'openai-oauth':
    case 'chatgpt':
    case 'openai':
      return 'openai';
    default:
      return normalized;
  }
}

function getBundledFallbackModels(providerKey: string): LiveRegistryModelEntry[] {
  switch (providerKey) {
    case 'anthropic':
      return ANTHROPIC_MODEL_OPTIONS.map((m, idx) => ({ ...m, isDefault: idx === 0 }));
    case 'openai':
      return OPENAI_MODEL_OPTIONS.map((m, idx) => ({ ...m, isDefault: idx === 0 }));
    case 'google':
      return GOOGLE_MODEL_OPTIONS.map((m, idx) => ({ ...m, isDefault: idx === 0 }));
    case 'groq':
      return GROQ_MODEL_OPTIONS.map((m, idx) => ({ ...m, isDefault: idx === 0 }));
    case 'openrouter':
      return OPENROUTER_MODEL_OPTIONS.map((m, idx) => ({ ...m, isDefault: idx === 0 }));
    case 'deepseek':
      return DEEPSEEK_MODEL_OPTIONS.map((m, idx) => ({ ...m, isDefault: idx === 0 }));
    default:
      return [];
  }
}

function normalizeModelsDevResponse(payload: ModelsDevApiResponse): Record<string, LiveRegistryModelEntry[]> {
  const providers: Record<string, LiveRegistryModelEntry[]> = {};
  for (const [providerKey, providerData] of Object.entries(payload)) {
    const rawModels = providerData?.models;
    if (!rawModels || typeof rawModels !== 'object') continue;
    const entries: LiveRegistryModelEntry[] = [];
    for (const [modelKey, raw] of Object.entries(rawModels)) {
      if (!raw || raw.tool_call !== true) continue;
      if ((raw.status ?? 'stable') === 'deprecated') continue;
      const id = (raw.id || modelKey || '').trim();
      if (!id) continue;
      entries.push({
        id,
        name: raw.name?.trim() || id,
        isDefault: false,
        releaseDate: typeof raw.release_date === 'string' && raw.release_date.trim()
          ? raw.release_date.trim()
          : undefined,
      });
    }
    if (entries.length > 0) {
      providers[providerKey.toLowerCase()] = entries;
    }
  }
  return providers;
}

async function readDiskCache(): Promise<LiveModelCatalogCacheFile | null> {
  try {
    const raw = await readFile(getCacheFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<LiveModelCatalogCacheFile>;
    if (
      typeof parsed.fetchedAt !== 'number'
      || !parsed.providers
      || typeof parsed.providers !== 'object'
    ) {
      return null;
    }
    return {
      fetchedAt: parsed.fetchedAt,
      providers: parsed.providers as Record<string, LiveRegistryModelEntry[]>,
    };
  } catch {
    return null;
  }
}

async function writeDiskCache(cache: LiveModelCatalogCacheFile): Promise<void> {
  const cachePath = getCacheFilePath();
  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(cachePath, JSON.stringify(cache, null, 2), 'utf8');
}

async function fetchModelsDevRemoteCatalog(): Promise<ModelsDevApiResponse> {
  const response = await fetch(MODELS_DEV_URL, {
    method: 'GET',
    headers: {
      'User-Agent': 'Interpreter-Workstation/1.0',
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch models.dev catalog: HTTP ${response.status}`);
  }
  return (await response.json()) as ModelsDevApiResponse;
}

export function createLiveModelRegistryService(
  customDeps?: Partial<LiveModelRegistryServiceDeps>,
): LiveModelRegistryService {
  const deps: LiveModelRegistryServiceDeps = {
    now: customDeps?.now ?? (() => Date.now()),
    readCache: customDeps?.readCache ?? readDiskCache,
    writeCache: customDeps?.writeCache ?? writeDiskCache,
    fetchRemoteCatalog: customDeps?.fetchRemoteCatalog ?? fetchModelsDevRemoteCatalog,
  };
  let inflightRefresh: Promise<Record<string, LiveRegistryModelEntry[]> | null> | null = null;

  async function refreshFromRemote(): Promise<Record<string, LiveRegistryModelEntry[]> | null> {
    if (inflightRefresh) {
      return inflightRefresh;
    }
    inflightRefresh = (async () => {
      try {
        const remote = await deps.fetchRemoteCatalog();
        const providers = normalizeModelsDevResponse(remote);
        await deps.writeCache({
          fetchedAt: deps.now(),
          providers,
        }).catch(() => {});
        return providers;
      } catch {
        return null;
      } finally {
        inflightRefresh = null;
      }
    })();
    return inflightRefresh;
  }

  return {
    async listProviderModels(providerId: string, options?: { forceRefresh?: boolean }) {
      const providerKey = mapProviderToModelsDevKey(providerId);
      const cached = await deps.readCache();
      const nowMs = deps.now();
      const cacheFresh = cached !== null && (nowMs - cached.fetchedAt) < LIVE_MODEL_CATALOG_TTL_MS;

      if (!options?.forceRefresh && cacheFresh) {
        const cachedModels = cached.providers[providerKey];
        if (cachedModels && cachedModels.length > 0) {
          return cachedModels;
        }
      }

      const remoteProviders = await refreshFromRemote();
      if (remoteProviders?.[providerKey]?.length) {
        return remoteProviders[providerKey]!;
      }

      if (cached?.providers[providerKey]?.length) {
        return cached.providers[providerKey]!;
      }

      return getBundledFallbackModels(providerKey);
    },
  };
}

export const liveModelRegistry = createLiveModelRegistryService();

const DATED_SNAPSHOT_RE = /-(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{2}-\d{4}|(?:preview|latest)(?:-\d{2}-\d{4})?)$/i;
const SPECIALIZED_DEMOTED_RE = /(?:deep-research|image|audio|realtime|tts|transcribe|embedding|moderation|gemma|healthcare|safeguard)/i;

function canonicalModelKey(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{2}-\d{4})$/, '')
    .replace(/-chat-latest$/i, '')
    .replace(/-latest$/i, '');
}

function extractVersionScore(id: string): number {
  const match = id.match(/(\d+)(?:\.(\d+)|-(\d{1,2})(?=$|-))?/);
  if (!match) return 0;
  const major = Number.parseInt(match[1] ?? '0', 10);
  const minor = Number.parseInt(match[2] ?? match[3] ?? '0', 10);
  if (!Number.isFinite(major)) return 0;
  return major * 100 + (Number.isFinite(minor) && minor < 100 ? minor : 0);
}

function extractReleaseDateScore(releaseDate?: string): number {
  if (!releaseDate) return 0;
  const parsed = Date.parse(releaseDate);
  if (!Number.isFinite(parsed)) return 0;
  // Normalize days since 2024-01-01
  return Math.max(0, Math.round((parsed - Date.parse('2024-01-01')) / 86_400_000));
}

function tierPreferenceBonus(id: string): number {
  const lower = id.toLowerCase();
  let bonus = 0;
  if (SPECIALIZED_DEMOTED_RE.test(lower)) bonus -= 1_000_000;
  if (DATED_SNAPSHOT_RE.test(lower)) bonus -= 40;
  if (/preview|exp/i.test(lower)) bonus -= 25;
  if (/(?:opus|sonnet|pro|sol|astra|fable|terra|neon|carbon|max)/i.test(lower)) bonus += 30;
  if (/(?:mini|flash|haiku|luna|hydrogen|nano)/i.test(lower)) bonus += 15;
  if (/latest$/i.test(lower)) bonus += 5;
  return bonus;
}

export function selectLatestProviderModels(
  models: SupportedOpenAIOAuthModel[],
  limit = 4,
  releaseDates?: ReadonlyMap<string, string>,
): SupportedOpenAIOAuthModel[] {
  if (models.length === 0) return [];

  // Deduplicate exact IDs and prefer canonical non-dated IDs over dated snapshots of the same alias
  const byCanonical = new Map<string, SupportedOpenAIOAuthModel>();
  for (const raw of models) {
    const id = raw.id.trim();
    if (!id) continue;
    const candidate: SupportedOpenAIOAuthModel = {
      ...raw,
      id,
      name: raw.name?.trim() || id,
    };
    const key = canonicalModelKey(id);
    const existing = byCanonical.get(key);
    if (!existing) {
      byCanonical.set(key, candidate);
      continue;
    }
    const existingIsDated = DATED_SNAPSHOT_RE.test(existing.id);
    const candidateIsDated = DATED_SNAPSHOT_RE.test(candidate.id);
    if (candidate.isDefault && !existing.isDefault) {
      byCanonical.set(key, candidate);
    } else if (existingIsDated && !candidateIsDated && !existing.isDefault) {
      byCanonical.set(key, candidate);
    }
  }

  const deduped = Array.from(byCanonical.values());
  const scored = deduped.map((model, index) => {
    const releaseDate = releaseDates?.get(model.id) ?? releaseDates?.get(model.id.toLowerCase());
    const versionScore = extractVersionScore(model.id) * 100;
    const releaseScore = extractReleaseDateScore(releaseDate) * 10;
    const tierScore = tierPreferenceBonus(model.id);
    return {
      model,
      index,
      score: versionScore + releaseScore + tierScore,
    };
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, Math.max(1, limit)).map((entry) => entry.model);
}

function mergeProviderCatalogModels(
  registryModels: LiveRegistryModelEntry[],
  oixModels: SupportedOpenAIOAuthModel[],
): SupportedOpenAIOAuthModel[] {
  if (oixModels.length === 0) return registryModels;
  if (registryModels.length === 0) return oixModels;

  const byKey = new Map<string, SupportedOpenAIOAuthModel>();
  for (const reg of registryModels) {
    const id = reg.id.trim();
    if (!id) continue;
    byKey.set(canonicalModelKey(id), {
      ...reg,
      id,
      name: reg.name?.trim() || id,
    });
  }

  for (const oix of oixModels) {
    const id = oix.id.trim();
    if (!id) continue;
    const key = canonicalModelKey(id);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        ...oix,
        id,
        name: oix.name?.trim() || id,
      });
      continue;
    }
    byKey.set(key, {
      ...oix,
      ...existing,
      id: existing.id,
      name: existing.name || oix.name,
      isDefault: Boolean(oix.isDefault || existing.isDefault),
      supportedReasoningEfforts: oix.supportedReasoningEfforts ?? existing.supportedReasoningEfforts,
      defaultReasoningEffort: oix.defaultReasoningEffort ?? existing.defaultReasoningEffort,
    });
  }

  return Array.from(byKey.values());
}

export async function getLatestModelsForProvider(
  providerId: string,
  oixModels: SupportedOpenAIOAuthModel[],
  options?: {
    limit?: number;
    service?: LiveModelRegistryService;
    forceRefresh?: boolean;
  },
): Promise<SupportedOpenAIOAuthModel[]> {
  const limit = options?.limit ?? 4;
  const service = options?.service ?? liveModelRegistry;
  const registryModels = await service.listProviderModels(providerId, {
    forceRefresh: options?.forceRefresh,
  });

  const releaseDates = new Map<string, string>();
  for (const item of registryModels) {
    if (item.releaseDate) {
      releaseDates.set(item.id, item.releaseDate);
      releaseDates.set(item.id.toLowerCase(), item.releaseDate);
    }
  }

  const baseModels = mergeProviderCatalogModels(registryModels, oixModels);
  return selectLatestProviderModels(baseModels, limit, releaseDates);
}
