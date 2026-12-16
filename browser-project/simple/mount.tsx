import { createRoot } from 'react-dom/client';
import { BrowserLocalModelCatalog, BrowserLocalProjectBackend, DEFAULT_BROWSER_GGUF_MODEL,
  type BrowserModelAuthenticatedSource } from '../../packages/browser-agent-core/src/index';
import { AppSimpleBrowserProject } from '../../src/browser-project/AppSimpleBrowserProject';
import { OpfsProjectFiles } from '../../src/browser-project/project';
import { projectFilesWorkspaceCapability } from '../../src/browser-project/workspace';
import { LowerLeftNoticeProvider } from '../../src/contexts/LowerLeftNoticesContext';
import { ToastProvider } from '../../src/contexts/ToastContext';
import '../../src/i18n';
import '../../src/index.css';

// Only an embedding host that authorizes this exact asset should opt in.
// The catalogue checks the verified local cache before resolving any endpoint.
export const authenticatedModels: BrowserModelAuthenticatedSource = {
  endpoint(modelId, key) {
    if (modelId !== DEFAULT_BROWSER_GGUF_MODEL.id || key !== DEFAULT_BROWSER_GGUF_MODEL.assets[0].path)
      throw new Error('Unregistered local model asset');
    return `/api/browser-model/${encodeURIComponent(modelId)}/${encodeURIComponent(key)}`;
  },
};

export async function mountSimpleWeb(root: HTMLElement, projectId: string) {
  const files = await OpfsProjectFiles.open(projectId);
  const mode = (import.meta as ImportMeta & { readonly env: { readonly MODE: string } }).env.MODE;
  const catalog = new BrowserLocalModelCatalog(undefined, undefined,
    mode === 'authenticated-models' ? authenticatedModels : undefined);
  // ModelSetupScreen uses the local provider for both acquisition and profiles.
  const backend = new BrowserLocalProjectBackend(projectId, 'local', catalog, {
    threadId: 'simple_main',
    systemPrompt: 'You are Interpreter, running locally in this browser. No desktop tools are available.',
    tools: [],
  });
  const projectFiles = projectFilesWorkspaceCapability(backend.projectId, files);
  const app = createRoot(root);
  // SimpleShell owns its drawer; there is no outer desktop settings or feedback window.
  app.render(<LowerLeftNoticeProvider><ToastProvider>
    <AppSimpleBrowserProject backend={backend} projectFiles={projectFiles} canvas={null}
      onOpenSettings={() => {}} onCloseSettings={() => {}} onLeaveFeedback={() => {}} />
  </ToastProvider></LowerLeftNoticeProvider>);
  return app;
}
