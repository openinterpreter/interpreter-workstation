import type { IpcMainInvokeEvent } from 'electron';
import { NativeLocalBridge } from '../../server/handlers/nativeLocal';
import { LOCAL_PROGRESS } from '../../shared/nativeLocal';
import type { ApiRequestParams, ApiRequestResponse } from './registry';

const bridge = new NativeLocalBridge();

// Called only from the existing trusted, registered desktop API_REQUEST path.
// Do not publish download operations on the browser/paired-device HTTP router.
export async function nativeLocalRequest(event: IpcMainInvokeEvent, params: ApiRequestParams): Promise<ApiRequestResponse> {
  const frame = event.senderFrame;
  const denied = { ok: false, status: 403, data: null };
  if (!frame || params.method !== 'POST' || !Array.isArray(params.body)) return denied;
  const url = new URL(frame.url);
  if (url.searchParams.get('access') === 'read-only' || ['workstation', 'remote-workstation'].includes(
    url.searchParams.get('surface') ?? '')) return denied;
  const [input] = params.body;
  const hasOnly = (...keys: string[]) => params.body.length === 1 && input && typeof input === 'object'
    && Object.keys(input).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(input, key));
  const ok = (data: unknown) => ({ ok: true, status: 200, data });
  try {
    switch (params.path) {
      case '/api/ipc/nativeLocal/list': return params.body.length ? denied : ok(await bridge.list(frame));
      case '/api/ipc/nativeLocal/cancel':
        return hasOnly('downloadId') ? ok(await bridge.cancel(frame, input.downloadId)) : denied;
      case '/api/ipc/nativeLocal/acquire': {
        if (!hasOnly('model', 'downloadId')) return denied;
        const stop = () => { void bridge.cancel(frame, input?.downloadId).catch(() => {}); };
        const sender = event.sender;
        sender.once('destroyed', stop);
        sender.once('render-process-gone', stop);
        let departed = false;
        const navigation = (event: Electron.WebContentsDidStartNavigationEventParams) => {
          if (event.isMainFrame && !event.isSameDocument) {
            departed = true;
            stop();
          }
        };
        sender.on('did-start-navigation', navigation);
        try {
          return ok(await bridge.acquire(frame, input, update => {
            if (departed) return;
            try { frame.send(LOCAL_PROGRESS, update); } catch { stop(); }
          }));
        } finally {
          sender.off('destroyed', stop);
          sender.off('render-process-gone', stop);
          sender.off('did-start-navigation', navigation);
        }
      }
      default: return denied;
    }
  } catch {
    return { ok: false, status: 503, data: null };
  }
}
