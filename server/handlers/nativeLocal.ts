import { JSONRPCErrorCode, JSONRPCErrorException } from 'json-rpc-2.0';
import {
  validDownloadId, validLocalModelId, validProgress,
  type LocalCatalog, type LocalProgress,
} from '../../shared/nativeLocal';
import { localPreparation, type ForegroundAdmission } from '../utils/localPreparation';
import { getCodexClient } from '../utils/codexServiceBridge';

type Client = ReturnType<typeof getCodexClient>;
const unavailable = () => new Error('Local model unavailable');

export async function listNativeLocal(
  client: Client = getCodexClient(), params: { model?: string } = {},
): Promise<LocalCatalog> {
  if (!client.interpreterLocalList) throw unavailable();
  const result = await client.interpreterLocalList(params);
  if (typeof result?.engineAvailable !== 'boolean' || !Array.isArray(result.models)) throw unavailable();
  const seen = new Set<string>();
  const models = result.models.map(({ id, displayName, downloaded, sizeBytes }) => {
    if (!validLocalModelId(id) || seen.has(id) || typeof downloaded !== 'boolean'
      || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || typeof displayName !== 'string'
      || !displayName.trim() || displayName.length > 160 || /[\x00-\x1f\\]|:\/\//.test(displayName)) throw unavailable();
    seen.add(id);
    return { id, displayName, downloaded, sizeBytes };
  });
  return { engineAvailable: result.engineAvailable, models };
}

export class LocalPreflightError extends Error {
  constructor(readonly category: 'local.missingEngine' | 'local.notInstalled' | 'local.historyBlocked') {
    super('Local model unavailable');
  }
}

export async function requireNativeLocal(model: string, threadId?: string | null, foreground?: ForegroundAdmission) {
  if (!validLocalModelId(model)) throw unavailable();
  const client = getCodexClient();
  const generation = client.connectedRuntimeGeneration?.();
  if (generation === undefined) throw unavailable();
  const current = () => generation === client.connectedRuntimeGeneration?.() && client === getCodexClient();

  const finish = foreground && !threadId
    ? localPreparation.beginAdmission(client, generation, model, foreground) : undefined;
  // Only an older peer rejecting the optional field can warrant a full scan.
  // A missing entry, denied request or changed runtime must never broaden it.
  const catalog = await listNativeLocal(client, { model }).catch(error => {
    if (error instanceof JSONRPCErrorException && error.code === JSONRPCErrorCode.InvalidParams && current()) {
      return listNativeLocal(client);
    }
    throw error;
  }).catch(() => null);
  finish?.();
  if (!catalog || !current()) throw unavailable();
  if (!catalog.engineAvailable) throw new LocalPreflightError('local.missingEngine');
  const item = catalog.models.find(item => item.id === model);
  if (!item) throw unavailable(); // A restricted catalog does not establish installation state.
  if (!item.downloaded) throw new LocalPreflightError('local.notInstalled');
  if (threadId) {
    const { thread } = await client.threadRead({ threadId, includeTurns: false }, generation);
    if (!current()) throw unavailable();
    if (thread.id !== threadId || thread.modelProvider !== 'local' || thread.model !== model) {
      throw new LocalPreflightError('local.historyBlocked');
    }
  }
  // Legacy peers can ignore the filter. Only the exact validated model is admitted.
  return { client, generation, model, catalog: { ...catalog, models: [item] } };
}

// Multiple renderer windows share one stdio client. Keep both the offer and the
// pending download bound to the requesting document and that runtime generation.
export class NativeLocalBridge {
  private offers = new WeakMap<object, { client: Client; generation: number; catalog: LocalCatalog }>();
  private listing = new WeakMap<object, object>();
  private active?: { owner: object; id: string; stop: () => Promise<{ cancelled: boolean }> };

  async list(owner: object) {
    const client = getCodexClient();
    const generation = client.connectedRuntimeGeneration?.();
    if (generation === undefined || !client.interpreterLocalAcquire || !client.interpreterLocalCancel
      || !client.onLocalProgress) throw unavailable();
    const request = {};
    this.listing.set(owner, request);
    this.offers.delete(owner);
    try {
      const catalog = await listNativeLocal(client);
      if (this.listing.get(owner) !== request || generation !== client.connectedRuntimeGeneration?.()
        || client !== getCodexClient()) throw unavailable();
      localPreparation.checkOffer(client, generation, catalog);
      this.offers.set(owner, { client, generation, catalog });
      return catalog;
    } catch (error) {
      if ((error as { code?: number })?.code === -32601) return null;
      throw unavailable();
    }
  }

  async acquire(owner: object, input: unknown, send: (update: LocalProgress) => void) {
    const { model, downloadId } = (input ?? {}) as Record<string, unknown>;
    const offer = this.offers.get(owner);
    const item = offer?.catalog.models.find(m => m.id === model);
    if (this.active || !offer?.catalog.engineAvailable || !item || item.downloaded
      || !validDownloadId(downloadId) || !validLocalModelId(model)) throw unavailable();
    const { client, generation } = offer;
    const connected = () => client.connectedRuntimeGeneration?.() === generation && client === getCodexClient();
    if (!connected() || !client.onLocalProgress || !client.interpreterLocalAcquire) throw unavailable();
    const attempt = { model, downloadId };
    let stopping: Promise<{ cancelled: boolean }> | undefined;
    const active = {
      owner, id: downloadId,
      stop: async () => {
        if (!connected() || !client.interpreterLocalCancel) throw unavailable();
        stopping ??= client.interpreterLocalCancel({ downloadId });
        try {
          const result = await stopping;
          return { cancelled: result?.cancelled === true };
        } finally {
          stopping = undefined;
        }
      },
    };
    this.active = active;
    this.offers.delete(owner);
    let sentAt = -Infinity;
    let bytes = -1;
    const unsubscribe = client.onLocalProgress(update => {
      if (this.active !== active || !validProgress(update, attempt, item.sizeBytes)
        || update.downloadedBytes <= bytes || !connected()) return;
      const now = performance.now();
      if (now - sentAt < 100 && update.downloadedBytes !== item.sizeBytes) return;
      sentAt = now;
      bytes = update.downloadedBytes;
      send({ ...attempt, downloadedBytes: bytes, totalBytes: item.sizeBytes });
    });
    try {
      const receipt = await client.interpreterLocalAcquire(attempt);
      if (!connected() || receipt?.model !== model || receipt.sizeBytes !== item.sizeBytes) throw unavailable();
      return { model, sizeBytes: item.sizeBytes };
    } finally {
      unsubscribe();
      if (this.active === active) this.active = undefined;
    }
  }

  async cancel(owner: object, id: unknown) {
    if (!validDownloadId(id) || this.active?.owner !== owner || this.active.id !== id) return { cancelled: false };
    return this.active.stop();
  }
}
