import { describe, expect, test } from 'bun:test';
import {
  createLiveModelRegistryService,
  getLatestModelsForProvider,
  LIVE_MODEL_CATALOG_TTL_MS,
  selectLatestProviderModels,
} from './liveModelRegistry';

describe('selectLatestProviderModels', () => {
  test('deduplicates dated snapshot IDs and keeps flagship + fast latest models first', () => {
    const picked = selectLatestProviderModels(
      [
        { id: 'claude-opus-4-20250514', name: 'Claude Opus 4' },
        { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
        { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', isDefault: true },
        { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
        { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
      ],
      4,
    );

    expect(picked.map((m) => m.id)).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-opus-4-6',
    ]);
  });

  test('demotes specialized audio/image/healthcare variants behind general flagship models', () => {
    const picked = selectLatestProviderModels(
      [
        { id: 'gpt-6.2-sol-healthcare', name: 'GPT-6.2 Sol Healthcare' },
        { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
        { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', isDefault: true },
        { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
      ],
      3,
    );

    expect(picked.map((m) => m.id)).toEqual([
      'gpt-6.2-sol',
      'gpt-6.3-astra',
      'gpt-6-luna',
    ]);
  });
});

describe('createLiveModelRegistryService & getLatestModelsForProvider', () => {
  test('uses fresh 24h cache without network call and falls back cleanly on empty OIX list', async () => {
    let nowMs = 1_000_000;
    let fetchCalls = 0;
    let cached: any = {
      fetchedAt: nowMs - 60_000,
      providers: {
        google: [
          { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', releaseDate: '2026-08-01' },
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', releaseDate: '2026-11-01' },
        ],
      },
    };
    const service = createLiveModelRegistryService({
      now: () => nowMs,
      readCache: async () => cached,
      writeCache: async (next) => {
        cached = next;
      },
      fetchRemoteCatalog: async () => {
        fetchCalls += 1;
        return {
          google: {
            models: {
              'gemini-4.1-pro': { name: 'Gemini 4.1 Pro', tool_call: true, status: 'stable', release_date: '2026-12-01' },
              'gemini-4-neon': { name: 'Gemini 4 Neon', tool_call: true, status: 'stable', release_date: '2026-11-01' },
            },
          },
        };
      },
    });

    const fromCache = await getLatestModelsForProvider('gemini', [], { limit: 2, service });
    expect(fetchCalls).toBe(0);
    expect(fromCache.map((m) => m.id)).toEqual(['gemini-4-neon', 'gemini-3.8-flash']);

    nowMs += LIVE_MODEL_CATALOG_TTL_MS + 1000;
    const fromRemote = await getLatestModelsForProvider('gemini', [], { limit: 2, service });
    expect(fetchCalls).toBe(1);
    expect(fromRemote.map((m) => m.id)).toEqual(['gemini-4.1-pro', 'gemini-4-neon']);
  });
});

test('offline setup can populate the picker without contacting a catalog service', async () => {
  let fetched = false;
  const service = createLiveModelRegistryService({
    readCache: async () => null,
    fetchRemoteCatalog: async () => { fetched = true; return {}; },
  });
  const models = await getLatestModelsForProvider('openai', [], { service, offline: true });
  expect(models.length).toBeGreaterThan(0);
  expect(fetched).toBe(false);
});
