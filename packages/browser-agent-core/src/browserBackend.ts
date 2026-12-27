import type { RequestMap } from '../../../src/lib/codex/protocol';
import { BrowserModelCatalogAppServer } from './appServer';
import { BrowserLocalModelCatalog, createBrowserModelDownload } from './modelCatalog';
import { IndexedDbPiTranscriptStore, type BrowserPiTranscript } from './piTranscript';

type SessionOptions = Omit<Parameters<BrowserLocalModelCatalog['openSession']>[0], 'projectId'>;

// Older projects share one thread across models. Only resume it when every
// user turn has a reply from this destination. Leave ambiguous journals intact.
function matchesModel(messages: BrowserPiTranscript['messages'], provider: string, model: string) {
  let pending = false;
  let matched = false;
  for (const message of messages) {
    if (message.role === 'user') {
      if (pending) return false;
      pending = true;
    } else if (message.role === 'assistant') {
      if (message.provider !== provider || message.model !== model) return false;
      pending = false;
      matched = true;
    }
  }
  return matched && !pending;
}

/** Catalogue and Pi session composition for the normal pre-session browser host. */
export class BrowserLocalProjectBackend {
  private readonly lists: BrowserModelCatalogAppServer;
  readonly downloadModel: ReturnType<typeof createBrowserModelDownload>;

  constructor(readonly projectId: string, readonly providerId: string,
    readonly catalog: BrowserLocalModelCatalog, private readonly sessionOptions: SessionOptions) {
    this.lists = new BrowserModelCatalogAppServer(catalog, providerId);
    this.downloadModel = createBrowserModelDownload(catalog, providerId, sessionOptions.runtimeSelection);
  }

  request<M extends keyof RequestMap>(method: M, params: RequestMap[M]['params']):
    Promise<RequestMap[M]['result']> {
    return this.lists.request(method, params);
  }

  async openSession(modelId: string, signal?: AbortSignal) {
    const entry = this.catalog.list().find(model => model.id === modelId);
    if (!entry) throw new Error('Browser model is not registered');
    const storage = this.sessionOptions.storage ?? new IndexedDbPiTranscriptStore();
    let { threadId } = this.sessionOptions;
    const prior = await storage.read(this.projectId, threadId).catch(() => {
      throw new Error('Browser conversation storage unavailable; reload before sending');
    });
    if (prior?.messages.length && !matchesModel(prior.messages, this.providerId, modelId)) {
      // The store already scopes thread IDs by project. Use a stable, bounded
      // key so switching back reopens this model's own conversation.
      const key = new TextEncoder().encode(JSON.stringify([threadId, this.providerId, modelId]));
      const digest = await crypto.subtle.digest('SHA-256', key);
      threadId = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    }
    // The catalogue verifies assets exactly once per opening, then selects
    // only after the model and transcript have opened successfully.
    const session = await this.catalog.openSession({ ...this.sessionOptions, storage, threadId,
      projectId: this.projectId, modelId, providerId: this.providerId, signal });
    return { projectId: this.projectId, threadId: session.threadId,
      model: { id: session.model.id, name: session.model.name },
      appServer: session.appServer, stream: session.stream.bind(session),
      dispose: () => session.dispose() };
  }
}
