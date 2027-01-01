import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { currentDesktopClient } from '../../src/lib/codex/service';
import { getWindowSessionByWindowId } from '../../server/utils/windowSessions';
import { localPreparation } from '../../server/utils/localPreparation';
import { NativeLocalBridge, listNativeLocal } from '../../server/handlers/nativeLocal';
import { LOCAL_PROGRESS } from '../../shared/nativeLocal';
import type { ApiRequestParams, ApiRequestResponse } from './registry';

const bridge = new NativeLocalBridge();

function localDocument(url: URL) {
  return url.searchParams.get('access') !== 'read-only'
    && !['workstation', 'remote-workstation'].includes(url.searchParams.get('surface') ?? '');
}

// The registered main frame already reads persisted profiles on open and after
// changes. Observe the host result, never a renderer-supplied model or catalog.
export async function observeDesktopProfiles(
  event: IpcMainInvokeEvent, window: BrowserWindow | null,
  profiles: ReturnType<typeof import('../../server/handlers/profiles').listProfiles>,
) {
  const frame = event.senderFrame;
  if (!window || !frame || !localDocument(new URL(frame.url))) return;
  const session = getWindowSessionByWindowId(window.id);
  if (!session) return;
  const sender = event.sender;
  const current = () => {
    if (window.isDestroyed() || !window.isVisible() || window.isMinimized() || sender.isDestroyed()
      || sender.mainFrame !== frame || !localDocument(new URL(frame.url))) return false;
    const now = getWindowSessionByWindowId(window.id);
    return now?.sessionKey === session.sessionKey && now.workspacePath === session.workspacePath
      && now.simpleProjectPath === session.simpleProjectPath;
  };
  if (!current()) return;
  await localPreparation.observe({
    session: session.sessionKey, current,
    onInactive(stop) {
      const navigation = (info: Electron.WebContentsDidStartNavigationEventParams) => {
        if (info.isMainFrame && !info.isSameDocument) stop();
      };
      window.once('hide', stop);
      window.once('minimize', stop);
      window.once('closed', stop);
      sender.once('render-process-gone', stop);
      sender.on('did-start-navigation', navigation);
      return () => {
        window.off('hide', stop);
        window.off('minimize', stop);
        window.off('closed', stop);
        sender.off('render-process-gone', stop);
        sender.off('did-start-navigation', navigation);
      };
    },
  }, profiles, currentDesktopClient, listNativeLocal);
}

// Called only from the existing trusted, registered desktop API_REQUEST path.
// Do not publish download operations on the browser/paired-device HTTP router.
export async function nativeLocalRequest(event: IpcMainInvokeEvent, params: ApiRequestParams): Promise<ApiRequestResponse> {
  const frame = event.senderFrame;
  const denied = { ok: false, status: 403, data: null };
  if (!frame || params.method !== 'POST' || !Array.isArray(params.body)) return denied;
  const url = new URL(frame.url);
  if (!localDocument(url)) return denied;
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
