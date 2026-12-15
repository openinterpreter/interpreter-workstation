import { sha256 } from '@noble/hashes/sha256';
import type { BrowserModelAsset } from './modelCatalog';
import { verifyModelBlob } from './modelIntegrity';

type ModelCache = {
  open(url: string): Promise<Blob | null>;
  getNameFromURL(url: string): Promise<string>;
  write(name: string, stream: ReadableStream<Uint8Array>, metadata: {
    originalURL: string; originalSize: number; etag: string; sha256: string;
  }): Promise<void>;
  delete(url: string): Promise<void>;
};
type ModelLock = { request<T>(key: string, options: { mode: 'exclusive' },
  callback: () => Promise<T>): Promise<T> };

/** A host-supplied, registered model/asset route; never an external asset URL. */
export type AuthenticatedGgufEndpoint = () => string | Promise<string>;

function authenticatedUrl(value: string, origin: string): string {
  const current = new URL(origin);
  // Require a root-relative route or an absolute URL on precisely this origin.
  if (!value.startsWith('/') || value.startsWith('//')) {
    if (!value.startsWith(`${current.origin}/`))
      throw new Error('Invalid authenticated browser model endpoint');
  }
  let url: URL;
  try { url = new URL(value, current.origin); }
  catch { throw new Error('Invalid authenticated browser model endpoint'); }
  if (url.origin !== current.origin || url.username || url.password || url.search ||
      url.hash || !url.pathname.startsWith('/') ||
      (globalThis.location && globalThis.location.origin !== current.origin))
    throw new Error('Invalid authenticated browser model endpoint');
  return url.href;
}

function aborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Browser model acquisition aborted', 'AbortError');
}

/** Stream bytes into wllama's OPFS cache with no JS-sized model buffer or ambient credentials. */
export async function acquireGgufAsset(asset: BrowserModelAsset, origin: string,
  signal?: AbortSignal, onProgress?: (completed: number, total: number) => void,
  suppliedCache?: ModelCache, suppliedLock?: ModelLock,
  authenticatedEndpoint?: AuthenticatedGgufEndpoint, mode: 'acquire' | 'cache-only' = 'acquire'): Promise<Blob> {
  const url = new URL(asset.url, origin);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && url.origin === origin)) ||
      url.username || url.password || url.hash)
    throw new Error('Invalid browser model asset URL');
  aborted(signal);
  const locks = suppliedLock ?? globalThis.navigator?.locks as ModelLock | undefined;
  if (!locks || typeof locks.request !== 'function')
    throw new Error('Browser cross-tab model lock capability unavailable');
  return locks.request(`workstation-gguf:${url.href}`, { mode: 'exclusive' }, async () => {
  aborted(signal);
  const cache = suppliedCache ?? new (await import('@wllama/wllama')).CacheManager();
  const cached = await cache.open(url.href);
  if (cached) {
    try {
      await verifyModelBlob(cached, asset.bytes, asset.sha256, signal);
      onProgress?.(asset.bytes, asset.bytes);
      return cached;
    } catch (error) {
      if (signal?.aborted || mode === 'cache-only') throw error;
      await cache.delete(url.href);
    }
  }
  if (mode === 'cache-only') throw new Error('Verified cached GGUF required');
  // The browser cannot validate an external redirect target before Fetch
  // follows it. Only a trusted host-side resolver may acquire an uncached
  // external GGUF; a verified OPFS asset remains usable without network.
  if (url.origin !== new URL(origin).origin && !authenticatedEndpoint)
    throw new Error('Trusted browser model download host unavailable');
  // Resolve only after the verified cache check, and validate before Fetch.
  // Browser Fetch never follows a redirect, so credentials cannot escape.
  const downloadUrl = authenticatedEndpoint
    ? authenticatedUrl(await authenticatedEndpoint(), origin) : url.href;
  let wrote = false;
  try {
    aborted(signal);
    const response = await fetch(downloadUrl, { signal,
      credentials: authenticatedEndpoint ? 'same-origin' : 'omit',
      redirect: 'error', cache: 'no-store' });
    const finalUrl = new URL(response.url || downloadUrl);
    if (response.redirected || finalUrl.href !== downloadUrl ||
        (response.status >= 300 && response.status < 400))
      throw new Error('Browser model asset redirect unavailable');
    if (!response.ok || !response.body) throw new Error('Browser model asset download failed');
    const length = response.headers.get('content-length');
    if (length && Number(length) !== asset.bytes)
      throw new Error('Browser model asset size mismatch');
    const hash = sha256.create();
    let completed = 0;
    const verified = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        aborted(signal);
        completed += chunk.byteLength;
        if (completed > asset.bytes) throw new Error('Browser model asset exceeds declared size');
        hash.update(chunk);
        onProgress?.(completed, asset.bytes);
        controller.enqueue(chunk);
      },
      flush() {
        aborted(signal);
        if (completed !== asset.bytes || Array.from(hash.digest() as Uint8Array,
          (byte: number) => byte.toString(16).padStart(2, '0')).join('') !== asset.sha256)
          throw new Error('Browser model asset digest or size mismatch');
      },
    }));
    const name = await cache.getNameFromURL(url.href);
    wrote = true;
    await cache.write(name, verified, {
      originalURL: url.href, originalSize: asset.bytes, etag: '', sha256: asset.sha256 });
    aborted(signal);
    const downloaded = await cache.open(url.href);
    if (!downloaded) throw new Error('Browser model asset was not stored');
    // The written file, not just the network stream, must match the pin.
    await verifyModelBlob(downloaded, asset.bytes, asset.sha256, signal);
    aborted(signal);
    wrote = false;
    onProgress?.(asset.bytes, asset.bytes);
    return downloaded;
  } catch (error) {
    if (wrote) await cache.delete(url.href).catch(() => {});
    if (error instanceof DOMException && error.name === 'QuotaExceededError')
      throw new Error('Insufficient browser storage for this local model');
    throw error;
  }
  });
}
