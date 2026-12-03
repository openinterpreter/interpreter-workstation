/** Establish the browser-native boundary before loading the actual UI component graph. */
import { disableBrowserProjectNativeEvents, registerBrowserProjectIdentity } from '../src/ipc';

const projectId = 'composition_fixture';
let nativeRequests = 0;
const fetchBefore = window.fetch.bind(window);
window.fetch = (input, init) => {
  if (new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    location.href).pathname.startsWith('/api/')) nativeRequests++;
  return fetchBefore(input, init);
};
const NativeEventSource = window.EventSource;
window.EventSource = class extends NativeEventSource {
  constructor(url: string | URL, options?: EventSourceInit) {
    if (new URL(String(url), location.href).pathname.startsWith('/api/')) nativeRequests++;
    super(url, options);
  }
};
disableBrowserProjectNativeEvents();
registerBrowserProjectIdentity(projectId);
void import('./browser-project-composition').then(module => module.mountBrowserProjectComposition(
  projectId, () => nativeRequests)).catch(error => {
  const root = document.getElementById('root');
  if (root) root.textContent = error instanceof Error ? error.message : String(error);
});
