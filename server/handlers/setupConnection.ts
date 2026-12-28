import {
  SETUP_KEY_ENDPOINTS, setupDestinations, setupEndpoint,
  type SetupCheckResult, type SetupConnection,
} from '../../shared/types/setupConnection';
import { localRuntimeModelIdsMatch } from '../../shared/types/provider';

const pending = new Map<string, AbortController>();

export function cancelSetupConnection(id: string): void {
  pending.get(id)?.abort();
}

async function inspectCatalog(input: SetupConnection, signal: AbortSignal): Promise<SetupCheckResult> {
  const { modelId, environmentKey, runtime } = input;
  const endpoint = setupEndpoint(input.baseURL);
  const [catalogUrl, metadataUrl] = setupDestinations(input);
  if (!endpoint || !catalogUrl) return 'endpoint';
  const base = endpoint.href.replace(/\/+$/, '');
  if (!modelId?.trim()) return 'missing';
  const headers: Record<string, string> = {};
  if (runtime) {
    // Match the local preset and discovery handler, never a host API key.
    if (runtime === 'lmstudio') headers.Authorization = 'Bearer lm-studio';
  } else {
    if (environmentKey && SETUP_KEY_ENDPOINTS.get(environmentKey) !== base) return 'endpoint';
    const token = (input.apiKey || (environmentKey && process.env[environmentKey]))?.trim();
    if (!token || /[\r\n]/.test(token)) return 'credentials';
    if (input.apiFormat === 'anthropic') {
      headers['x-api-key'] = token;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers.Authorization = `Bearer ${token}`;
    }
  }

  const options = { headers, signal, redirect: 'error' } as const;
  const response = await fetch(catalogUrl, options);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) return 'credentials';
    if (response.status === 429) return 'limited';
    return response.status >= 500 ? 'unavailable' : 'catalog';
  }
  const catalog = await response.json() as { data?: { id?: string }[] };
  if (!Array.isArray(catalog?.data)) return 'catalog';
  if (!catalog.data.some(entry => entry?.id === modelId)) return 'missing';

  // Recheck the selected model, independent of discovery caches. These are
  // metadata endpoints only. Never start a turn, download or load a model.
  if (runtime === 'ollama') {
    const show = await fetch(metadataUrl, {
      ...options, method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId }),
    });
    if (!show.ok) return show.status === 404 ? 'missing' : 'unavailable';
    const info = await show.json() as { capabilities?: string[]; remote_model?: string; remote_host?: string };
    if (info.remote_model || info.remote_host || !Array.isArray(info.capabilities) || !info.capabilities.includes('tools')) {
      return 'unsupported';
    }
  }
  if (runtime === 'lmstudio') {
    const management = await fetch(metadataUrl, options);
    if (!management.ok) return 'unavailable';
    type Entry = { key?: string; id?: string; capabilities?: { trained_for_tool_use?: boolean } };
    const info = await management.json() as { models?: Entry[]; data?: Entry[] };
    const models = info.models ?? info.data;
    if (!Array.isArray(models)) return 'catalog';
    const match = models.find(entry => localRuntimeModelIdsMatch(entry.key ?? entry.id ?? '', modelId));
    if (!match) return 'missing';
    if (match.capabilities?.trained_for_tool_use !== true) return 'unsupported';
  }
  return 'ok';
}

// Only fixed result codes cross IPC. Fetch errors and upstream error bodies
// can contain keys, request URLs or other sensitive provider data.
export async function checkSetupConnection(id: string, input: SetupConnection): Promise<SetupCheckResult> {
  if (!id || pending.has(id)) return 'cancelled';
  const controller = new AbortController();
  pending.set(id, controller);
  const timeout = AbortSignal.timeout(8000);
  const signal = AbortSignal.any([timeout, controller.signal]);
  try {
    return await inspectCatalog(input, signal);
  } catch (error) {
    if (timeout.aborted) return 'timeout';
    if (controller.signal.aborted) return 'cancelled';
    if (error instanceof SyntaxError) return 'catalog';
    // Node fetch wraps transport errors in a TypeError. Only classify known
    // codes, never the message (which may contain the request destination).
    const failure = error as { cause?: { code?: unknown }; code?: unknown } | null;
    switch (failure?.cause?.code ?? failure?.code) {
      case 'ECONNREFUSED':
        return 'refused';
      case 'ENETDOWN':
      case 'ENETUNREACH':
      case 'EHOSTUNREACH':
        return 'network';
      case 'ENOTFOUND':
      case 'EAI_AGAIN':
        return 'dns';
      case 'ETIMEDOUT':
      case 'UND_ERR_CONNECT_TIMEOUT':
        return 'timeout';
      default:
        return 'unavailable';
    }
  } finally {
    pending.delete(id);
  }
}
