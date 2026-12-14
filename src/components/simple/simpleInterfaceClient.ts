import { apiRequest, appendWindowSessionKey, getApiUrl } from '@/ipc';
import { isWorkstationReadOnly } from '../../remote/workstationConnection';
import { isSimpleInterfaceProblemKind, type SimpleInterfaceProblemKind } from '../../../shared/simpleInterfaceProblem';
export class SimpleInterfaceRequestError extends Error {
  constructor(readonly problemKind: SimpleInterfaceProblemKind | null) {
    super('Interface request failed');
  }
}
import type { FrameRequest, PrimaryFrame } from '../../../shared/types/primaryFrame';
export type SimpleAppStatus = {
  primaryFrame?: PrimaryFrame;
  revision: string;
  sourceRevision: string;
  assetRevision?: number;
  diagnostic: string | null;
  problemKind?: SimpleInterfaceProblemKind | null;
  ready: boolean;
  runtimeUrl?: string | null;
};
export type SimpleProject = {
  path: string;
  metadata: { version: 1; id: string; name: string; createdAt: string };
  legacy: boolean;
};
export type SimplePresentation = {
  id: string;
  kind: 'text' | 'image' | 'progress' | 'result';
  title: string;
  text: string | null;
  asset: string | null;
  createdAt: string;
};
export type SimpleResolvedPath = { path: string; name: string; directory: boolean };

async function request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const response = await apiRequest({ method, path: `/api/simple-interface${path}`, body });
  if (!response.ok) {
    if (path === '' || path === '/promote') {
      const kind = response.data && typeof response.data === 'object' && 'problemKind' in response.data
        ? (response.data as { problemKind: unknown }).problemKind : null;
      throw new SimpleInterfaceRequestError(isSimpleInterfaceProblemKind(kind) ? kind : null);
    }
    const error = response.data && typeof response.data === 'object' && 'error' in response.data
      ? String((response.data as { error: unknown }).error)
      : `Interface request failed (${response.status})`;
    throw new Error(error);
  }
  return response.data as T;
}

function withProjectQuery(path: string, projectPath?: string): string {
  if (!projectPath) return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}projectPath=${encodeURIComponent(projectPath)}`;
}

export type WorkspaceInterfaceCreatedResponse = {
  project: SimpleProject;
  appFile: string;
  stylesFile: string;
  skillFile: string;
  agentsFile: string;
};

export const simpleInterfaceClient = {
  read: (projectPath?: string) => request<SimpleAppStatus>('GET', withProjectQuery('', projectPath)),
  refresh: (projectPath?: string, primaryKey?: string) => isWorkstationReadOnly()
    ? request<SimpleAppStatus>('GET', primaryKey !== undefined ? '?primaryKey=' + encodeURIComponent(primaryKey) : withProjectQuery('', projectPath))
    : request<SimpleAppStatus>('POST', '/promote', primaryKey !== undefined ? { primaryKey } : projectPath ? { projectPath } : undefined),
  primaryState: (frame: PrimaryFrame, action: FrameRequest) => {
    if (action.type === 'state-get' || action.type === 'ui-state-get') {
      const query = new URLSearchParams({ frame: JSON.stringify(frame), type: action.type });
      return request<Record<string, unknown>>('GET', '/app/primary-state?' + query);
    }
    if (isWorkstationReadOnly()) return Promise.reject(new Error('Read-only interface'));
    return request<{ success: true }>('POST', '/app/primary-state', { frame, action });
  },
  appState: (projectPath?: string) => request<Record<string, unknown>>('GET', withProjectQuery('/app/state', projectPath)),
  setAppState: (value: Record<string, unknown>, projectPath?: string, expected: unknown = {}) =>
    request<{ success: true }>('POST', withProjectQuery('/app/state/replace', projectPath), { value, expected }),
  updateAppState: (key: string, value: unknown, projectPath?: string, expected?: unknown) =>
    request<{ success: true }>('POST', '/app/state/update', { key, value, expected, ...(projectPath ? { projectPath } : {}) }),
  appUiState: (projectPath?: string) => request<Record<string, unknown>>('GET', withProjectQuery('/app/ui-state', projectPath)),
  setAppUiState: (value: Record<string, unknown>, projectPath?: string) =>
    request<{ success: true }>('POST', withProjectQuery('/app/ui-state', projectPath), value),
  resolvePath: (path: string, projectPath?: string) =>
    request<SimpleResolvedPath>('POST', '/app/resolve-path', { path, ...(projectPath ? { projectPath } : {}) }),
  runtimeError: (message: string, projectPath?: string) =>
    request<{ success: true }>('POST', '/app/runtime-error', { message, ...(projectPath ? { projectPath } : {}) }),
  projects: () => request<{ active: SimpleProject; recent: SimpleProject[] }>('GET', '/projects'),
  listWorkspaceInterfaces: (workspacePath?: string) =>
    request<{ interfaces: SimpleProject[] }>('GET', workspacePath ? `/workspace-interfaces?workspacePath=${encodeURIComponent(workspacePath)}` : '/workspace-interfaces'),
  createWorkspaceInterface: (workspacePath?: string, name?: string) =>
    request<WorkspaceInterfaceCreatedResponse>('POST', '/workspace-interfaces/new', {
      ...(workspacePath ? { workspacePath } : {}),
      ...(name ? { name } : {}),
    }),
  createProject: (path: string, options?: { activate?: boolean }) => request<SimpleProject>('POST', '/projects/new', { path, ...options }),
  openProject: (path: string, options?: { activate?: boolean }) => request<SimpleProject>('POST', '/projects/open', { path, ...options }),
  presentation: () => request<SimplePresentation | null>('GET', '/presentation'),
  clearPresentation: () => request<{ success: true }>('POST', '/presentation/clear'),
  tabCaptures: () => request<{ captures: Array<{ captureId: string; tabId: number; title: string; offerSdp: string; createdAt: number }> }>('GET', '/app/tab-captures'),
  answerTabCapture: (captureId: string, answerSdp: string) => request<{ success: true }>('POST', `/app/tab-captures/${encodeURIComponent(captureId)}/answer`, { answerSdp }),
  stopTabCapture: (captureId: string) => request<{ success: true }>('POST', `/app/tab-captures/${encodeURIComponent(captureId)}/stop`, {}),
  appUrl: async (runtimeUrl: string) => appendWindowSessionKey(runtimeUrl),
  assetUrl: (asset: string) => getApiUrl(`/api/simple-interface/assets/${encodeURIComponent(asset)}`),
};
