import { disableBrowserProjectNativeEvents, registerBrowserProjectIdentity } from '../../src/ipc';

// Set the browser boundary before evaluating the shared UI and its subscriptions.
const projectId = 'simple_web';

export async function startSimpleWeb(root: HTMLElement) {
  if (!window.isSecureContext || !window.crossOriginIsolated) {
    throw new Error('Simple Mode needs a secure, cross-origin isolated page.');
  }
  disableBrowserProjectNativeEvents();
  registerBrowserProjectIdentity(projectId);
  const { mountSimpleWeb } = await import('./mount');
  return mountSimpleWeb(root, projectId);
}
