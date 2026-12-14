import { BrowserWindow, session } from 'electron';
import { createHash } from 'node:crypto';
import { organizationOrigin } from '../../shared/organizationOrigin';

// No Workstation preload, agent browser, sidecar token or persistent cookie jar.
export async function openOrganizationWindow(origin: string, setup: boolean) {
  if (organizationOrigin(origin) !== origin || typeof setup !== 'boolean') throw new Error('Invalid organization');
  const partition = 'org-' + createHash('sha256').update(origin).digest('hex');
  const isolated = session.fromPartition(partition, { cache: false });
  isolated.setPermissionRequestHandler((_wc, _permission, respond) => respond(false));
  isolated.setPermissionCheckHandler(() => false);
  const accepts = (target: string) => {
    try {
      const url = new URL(target);
      return url.protocol === 'https:' && organizationOrigin(url.origin) === url.origin && !url.username && !url.password;
    } catch { return false; }
  };
  isolated.webRequest.onBeforeRequest((request, respond) => {
    respond({ cancel: !accepts(request.url) });
  });
  const child = new BrowserWindow({
    title: origin, width: 1080, height: 820, autoHideMenuBar: true,
    webPreferences: { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false },
  });
  child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  child.webContents.on('will-navigate', event => { if (!accepts(event.url)) event.preventDefault(); });
  child.webContents.on('will-redirect', event => { if (!accepts(event.url)) event.preventDefault(); });
  child.on('page-title-updated', event => event.preventDefault());
  child.webContents.on('did-start-navigation', event => {
    if (event.isMainFrame && accepts(event.url)) child.setTitle('Workstation  ·  ' + new URL(event.url).origin);
  });
  try {
    await child.loadURL(origin + '/organization' + (setup ? '#setup' : ''));
  } catch {
    if (!child.isDestroyed()) child.destroy();
    throw new Error('Could not connect to organization');
  }
}
