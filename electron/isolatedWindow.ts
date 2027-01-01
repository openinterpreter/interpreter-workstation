import type { WebContents } from 'electron';

// AppImage uses its existing platform-specific startup policy.
export const linuxSandbox = process.platform === 'linux' && !process.env.APPIMAGE;

export function documentArgument(url: string) {
  return '--interpreter-document=' + encodeURIComponent(new URL(url).href);
}

// Main-process loadFile/loadURL is the only source of privileged documents.
export function protectDocument(contents: WebContents) {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-redirect', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
}
