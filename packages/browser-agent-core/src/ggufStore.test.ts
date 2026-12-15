import { expect, test } from 'bun:test';
import { acquireGgufAsset } from './ggufStore';
import { verifyModelBlob } from './modelIntegrity';
import { BrowserLocalModelCatalog } from './modelCatalog';

const origin = 'https://models.example';
const bytes = new TextEncoder().encode('verified local model');
const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
  byte => byte.toString(16).padStart(2, '0')).join('');
const asset = { path: 'weights.gguf', url: '/weights.gguf', bytes: bytes.length, sha256: digest };

const lock = { async request<T>(_key: string, _options: { mode: 'exclusive' },
  callback: () => Promise<T>): Promise<T> { return callback(); } };

function cache(initial?: Blob) {
  let stored = initial ?? null;
  const deleted: string[] = [];
  return { deleted,
    open: async () => stored,
    getNameFromURL: async () => 'pinned-model-key',
    write: async (_name: string, stream: ReadableStream<Uint8Array>) => {
      const chunks: Uint8Array[] = [];
      const reader = stream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
      } finally { stored = new Blob(chunks); reader.releaseLock(); }
    },
    delete: async (url: string) => { deleted.push(url); stored = null; },
  };
}

test('large pinned GGUF descriptor is admitted without allocating model bytes', () => {
  expect(new BrowserLocalModelCatalog([{ id: 'org/large-model', name: 'Local',
    revision: 'a'.repeat(40), assets: [{ ...asset, bytes: 1_282_439_264 }] }], origin).list())
    .toHaveLength(1);
  expect(() => new BrowserLocalModelCatalog([{ id: 'org/too-large', name: 'Local',
    revision: 'a'.repeat(40), assets: [{ ...asset, bytes: 2_147_483_649 }] }], origin))
    .toThrow('Invalid browser model asset');
  expect(() => new BrowserLocalModelCatalog([{ id: 'org/unpinned', name: 'Local',
    assets: [asset] }], origin)).toThrow('Invalid or duplicate browser model descriptor');
});

test('cache-only GGUF verifies the existing blob without resolving a download or mutating corrupt cache', async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error('unexpected fetch'); };
  let resolutions = 0;
  const endpoint = () => { resolutions++; return '/authenticated'; };
  try {
    const good = new Blob([bytes]);
    expect(await acquireGgufAsset(asset, origin, undefined, undefined, cache(good), lock, endpoint,
      'cache-only')).toBe(good);
    await expect(acquireGgufAsset(asset, origin, undefined, undefined, cache(), lock, endpoint,
      'cache-only')).rejects.toThrow('Verified cached GGUF required');
    const corrupt = cache(new Blob(['x'.repeat(bytes.length)]));
    await expect(acquireGgufAsset(asset, origin, undefined, undefined, corrupt, lock, endpoint,
      'cache-only')).rejects.toThrow();
    expect(corrupt.deleted).toEqual([]);
    expect([requests, resolutions]).toEqual([0, 0]);
  } finally { globalThis.fetch = originalFetch; }
});

test('verified OPFS Blob is reused; corrupt cache is deleted before a fresh download', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(bytes, { headers: { 'content-length': String(bytes.length) } });
  try {
  const good = cache(new Blob([bytes]));
  await acquireGgufAsset(asset, origin, undefined, undefined, good, lock);
  expect(good.deleted).toHaveLength(0);
  const corrupt = cache(new Blob(['x'.repeat(bytes.length)]));
  const progress: number[] = [];
  await acquireGgufAsset(asset, origin, undefined, value => progress.push(value), corrupt, lock);
  expect(corrupt.deleted).toEqual([`${origin}/weights.gguf`]);
  expect(progress.at(-1)).toBe(bytes.length);
  } finally { globalThis.fetch = originalFetch; }
});

test('download omits credentials and fails closed on browser storage exhaustion', async () => {
  const originalFetch = globalThis.fetch;
  const exhausted = cache();
  exhausted.write = async () => { throw new DOMException('Quota reached', 'QuotaExceededError'); };
  globalThis.fetch = async (_url, options) => {
    expect(options).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' });
    return new Response(bytes);
  };
  try {
    await expect(acquireGgufAsset(asset, origin, undefined, undefined, exhausted, lock))
      .rejects.toThrow('Insufficient browser storage');
    expect(exhausted.deleted).toEqual([`${origin}/weights.gguf`]);
  } finally { globalThis.fetch = originalFetch; }
});

test('abort discards partial download and cannot make it a trusted cached model', async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const abortedCache = cache();
  globalThis.fetch = async () => new Response(bytes);
  try {
    await expect(acquireGgufAsset(asset, origin, controller.signal,
      () => controller.abort(), abortedCache, lock)).rejects.toHaveProperty('name', 'AbortError');
  } finally { globalThis.fetch = originalFetch; }
  expect(abortedCache.deleted).toEqual([`${origin}/weights.gguf`]);
  await expect(verifyModelBlob(new Blob(['tampered']), bytes.length, digest))
    .rejects.toThrow('size mismatch');
});

test('digest mismatch removes the downloaded asset instead of marking it acquired', async () => {
  const originalFetch = globalThis.fetch;
  const wrong = cache();
  globalThis.fetch = async () => new Response('x'.repeat(bytes.length));
  try {
    await expect(acquireGgufAsset(asset, origin, undefined, undefined, wrong, lock))
      .rejects.toThrow('digest');
  } finally { globalThis.fetch = originalFetch; }
  expect(wrong.deleted).toEqual([`${origin}/weights.gguf`]);
  await expect(verifyModelBlob(new Blob(['x'.repeat(bytes.length)]), bytes.length, digest))
    .rejects.toThrow('digest');
});

test('a correct network digest cannot bless bytes corrupted after browser storage writes', async () => {
  const originalFetch = globalThis.fetch;
  const damaged = cache();
  const originalWrite = damaged.write;
  damaged.write = async (name, stream) => {
    await originalWrite(name, stream);
    // Simulate a post-stream storage mutation. The returned blob must be rehashed.
    damaged.open = async () => new Blob(['x'.repeat(bytes.length)]);
  };
  globalThis.fetch = async () => new Response(bytes);
  try {
    await expect(acquireGgufAsset(asset, origin, undefined, undefined, damaged, lock))
      .rejects.toThrow('digest');
    expect(damaged.deleted).toEqual([`${origin}/weights.gguf`]);
  } finally { globalThis.fetch = originalFetch; }
});

test('parallel tabs serialize one acquisition and never erase the verified winner', async () => {
  const serial = new Map<string, Promise<unknown>>();
  const exclusive = { async request<T>(key: string, _options: { mode: 'exclusive' },
    callback: () => Promise<T>): Promise<T> {
    const previous = serial.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(callback);
    serial.set(key, current);
    return current;
  } };
  const shared = cache();
  let downloads = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { downloads++; await new Promise(resolve => setTimeout(resolve, 10));
    return new Response(bytes); };
  try {
    const [first, second] = await Promise.all([
      acquireGgufAsset(asset, origin, undefined, undefined, shared, exclusive),
      acquireGgufAsset(asset, origin, undefined, undefined, shared, exclusive),
    ]);
    expect(first.size).toBe(bytes.length);
    expect(second.size).toBe(bytes.length);
    expect(downloads).toBe(1);
    expect(shared.deleted).toHaveLength(0);
  } finally { globalThis.fetch = originalFetch; }
});

test('a pre-write download failure does not delete another tab verified file', async () => {
  const shared = cache();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('network failed'); };
  try {
    await expect(acquireGgufAsset(asset, origin, undefined, undefined, shared, lock))
      .rejects.toThrow('network failed');
    expect(shared.deleted).toHaveLength(0);
  } finally { globalThis.fetch = originalFetch; }
});

test('missing cross-tab lock capability cannot read or mutate a cached model', async () => {
  const originalLocks = Object.getOwnPropertyDescriptor(globalThis.navigator, 'locks');
  const storage = cache(new Blob([bytes]));
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  Object.defineProperty(globalThis.navigator, 'locks', { configurable: true, value: undefined });
  globalThis.fetch = async () => { fetches++; return new Response(bytes); };
  try {
    await expect(acquireGgufAsset(asset, origin, undefined, undefined, storage))
      .rejects.toThrow('Browser cross-tab model lock capability unavailable');
    expect(fetches).toBe(0);
    expect(storage.deleted).toHaveLength(0);
  } finally {
    if (originalLocks) Object.defineProperty(globalThis.navigator, 'locks', originalLocks);
    else delete (globalThis.navigator as Navigator & { locks?: unknown }).locks;
    globalThis.fetch = originalFetch;
  }
});

test('uncached external GGUF is unavailable before any browser request, even with a final-host allow-list', async () => {
  const originalFetch = globalThis.fetch;
  const external = { ...asset, url: 'https://downloads.example/weights.gguf',
    redirectHosts: ['objects.example'] };
  let requests = 0;
  globalThis.fetch = async () => { requests++; return new Response(bytes); };
  try {
    const empty = cache();
    await expect(acquireGgufAsset(external, origin, undefined, undefined, empty, lock))
      .rejects.toThrow('Trusted browser model download host unavailable');
    expect(requests).toBe(0);
    expect(empty.deleted).toHaveLength(0);
  } finally { globalThis.fetch = originalFetch; }
});

test('verified external GGUF cache remains usable without a network request', async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error('network must remain unused'); };
  try {
    const verified = cache(new Blob([bytes]));
    const external = { ...asset, url: 'https://downloads.example/weights.gguf' };
    const result = await acquireGgufAsset(external, origin, undefined, undefined, verified, lock);
    expect(result.size).toBe(bytes.length);
    expect(requests).toBe(0);
    expect(verified.deleted).toHaveLength(0);
  } finally { globalThis.fetch = originalFetch; }
});

test('authenticated source uses only a same-origin endpoint and retains the pinned external cache identity', async () => {
  const originalFetch = globalThis.fetch;
  const external = { ...asset, url: 'https://downloads.example/weights.gguf' };
  const storage = cache();
  const calls: Array<{ url: string; options: RequestInit | undefined }> = [];
  globalThis.fetch = async (input, options) => {
    calls.push({ url: String(input), options });
    return new Response(bytes, { headers: { 'content-length': String(bytes.length) } });
  };
  try {
    const source = () => '/api/browser-model/org%2Fmodel/weights.gguf';
    const result = await acquireGgufAsset(external, origin, undefined, undefined, storage, lock, source);
    expect(result.size).toBe(bytes.length);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: `${origin}/api/browser-model/org%2Fmodel/weights.gguf`,
      options: { credentials: 'same-origin', redirect: 'error', cache: 'no-store' } });
    expect(storage.deleted).toHaveLength(0);
    // A verified download remains available when the authenticated host goes away.
    globalThis.fetch = async () => { throw new Error('offline'); };
    await acquireGgufAsset(external, origin, undefined, undefined, storage, lock,
      () => { throw new Error('host endpoint must not be resolved for a verified cache'); });
  } finally { globalThis.fetch = originalFetch; }
});

test('authenticated source abort and wrong digest discard only this attempted write', async () => {
  const originalFetch = globalThis.fetch;
  const external = { ...asset, url: 'https://downloads.example/weights.gguf' };
  const controller = new AbortController();
  const abortedStorage = cache();
  globalThis.fetch = async () => new Response(bytes);
  try {
    await expect(acquireGgufAsset(external, origin, controller.signal,
      () => controller.abort(), abortedStorage, lock, () => '/api/model'))
      .rejects.toHaveProperty('name', 'AbortError');
    expect(abortedStorage.deleted).toEqual([external.url]);
    const corrupt = cache();
    globalThis.fetch = async () => new Response('x'.repeat(bytes.length));
    await expect(acquireGgufAsset(external, origin, undefined, undefined,
      corrupt, lock, () => '/api/model')).rejects.toThrow('digest');
    expect(corrupt.deleted).toEqual([external.url]);
  } finally { globalThis.fetch = originalFetch; }
});

test('authenticated source rejects cross-origin, credentialed and redirecting responses without fallback', async () => {
  const originalFetch = globalThis.fetch;
  const external = { ...asset, url: 'https://downloads.example/weights.gguf' };
  let requests = 0;
  globalThis.fetch = async () => { requests++; return new Response(bytes); };
  try {
    for (const endpoint of ['https://downloads.example/weights.gguf',
      'https://models.example.evil.test/model', 'https://user:pass@models.example/model',
      '//downloads.example/model', '/model#fragment']) {
      await expect(acquireGgufAsset(external, origin, undefined, undefined,
        cache(), lock, () => endpoint)).rejects.toThrow('Invalid authenticated browser model endpoint');
    }
    expect(requests).toBe(0);
    globalThis.fetch = async () => { requests++;
      return Response.redirect('https://unlisted.example/model', 302); };
    const storage = cache();
    await expect(acquireGgufAsset(external, origin, undefined, undefined,
      storage, lock, () => '/model')).rejects.toThrow('redirect');
    expect(storage.deleted).toHaveLength(0);
    expect(requests).toBe(1);
  } finally { globalThis.fetch = originalFetch; }
});

test('unverified external cache is discarded without a network fallback', async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; return new Response(bytes); };
  try {
    const corrupt = cache(new Blob(['x'.repeat(bytes.length)]));
    const external = { ...asset, url: 'https://downloads.example/weights.gguf' };
    await expect(acquireGgufAsset(external, origin, undefined, undefined, corrupt, lock))
      .rejects.toThrow('Trusted browser model download host unavailable');
    expect(corrupt.deleted).toEqual([external.url]);
    expect(requests).toBe(0);
  } finally { globalThis.fetch = originalFetch; }
});

test('same-origin GGUF may download directly but never auto-follow a redirect', async () => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async (input, options) => {
    requests.push(String(input));
    if (options?.redirect === 'follow') requests.push('https://unlisted.example/weights.gguf');
    expect(options?.redirect).toBe('error');
    return Response.redirect('https://unlisted.example/weights.gguf', 302);
  };
  try {
    await expect(acquireGgufAsset(asset, origin, undefined, undefined, cache(), lock))
      .rejects.toThrow();
    expect(requests).toEqual([`${origin}/weights.gguf`]);
  } finally { globalThis.fetch = originalFetch; }
});

test('loopback redirect cannot request an unlisted destination before rejecting it', async () => {
  let unlistedRequests = 0;
  const unlisted = Bun.serve({ hostname: '127.0.0.1', port: 0,
    fetch() { unlistedRequests++; return new Response(bytes); } });
  try {
    const source = Bun.serve({ hostname: '127.0.0.1', port: 0,
      fetch(request) {
        if (new URL(request.url).pathname !== '/weights.gguf') return new Response('not found', { status: 404 });
        return Response.redirect(`http://127.0.0.1:${unlisted.port}/weights.gguf`, 302);
      } });
    try {
      await expect(acquireGgufAsset(asset, `http://127.0.0.1:${source.port}`,
        undefined, undefined, cache(), lock)).rejects.toThrow();
      expect(unlistedRequests).toBe(0);
    } finally { source.stop(true); }
  } finally { unlisted.stop(true); }
});
