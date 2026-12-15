/** A real project capability, never a fabricated directory check or native IPC fallback. */
import { MAX_PROJECT_FILES, MAX_PROJECT_FILE_BYTES, projectFileName, type ProjectFiles } from './project';

export type BrowserProjectFiles = {
  isDirectory: (projectPath: string) => Promise<boolean>;
  /** Only a bound file store can supply inspection. Never expose writes or desktop paths. */
  inspect?: (projectPath: string) => Promise<{
    names: readonly string[];
    readText: (name: string) => Promise<string>;
  }>;
};

// Some stores (notably in-memory sessions) carry no intrinsic ID. Bind by
// identity before issuing any capability without keeping retired stores alive.
const boundProjects = new WeakMap<ProjectFiles, string>();

/** Adapt a bound OPFS/in-memory ProjectFiles instance without using desktop IPC. */
export function projectFilesWorkspaceCapability(projectId: string, files: ProjectFiles): BrowserProjectFiles {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(projectId) || typeof files?.list !== 'function' ||
      (files.projectId !== undefined && files.projectId !== projectId) ||
      (boundProjects.has(files) && boundProjects.get(files) !== projectId))
    throw new Error('Invalid browser project files capability');
  boundProjects.set(files, projectId);
  const boundPath = `browser-project:${projectId}`;
  return {
    isDirectory: async (path) => {
      if (path !== boundPath) return false;
      // A real operation against the bound project; storage failure propagates.
      await files.list();
      return true;
    },
    inspect: async path => {
      if (path !== boundPath) throw new Error('Browser project workspace mismatch');
      const entries = await files.list();
      if (entries.length > MAX_PROJECT_FILES) throw new Error('Project file limit exceeded');
      const names = Object.freeze(entries.map(projectFileName));
      return { names, readText: async name => {
        if (!names.includes(name)) throw new Error('Unknown project file');
        const file = await files.read(name);
        if (!file || new TextEncoder().encode(file.content).length > MAX_PROJECT_FILE_BYTES)
          throw new Error('Project file unavailable');
        return file.content;
      } };
    },
  };
}

export type BrowserProjectWorkspaceHost = Readonly<{
  workspacePath: string;
  projectFiles: BrowserProjectFiles;
}>;

/** Never resolve a different project or desktop path through a browser capability. */
export async function resolveBrowserProjectWorkspace(host: BrowserProjectWorkspaceHost,
  workspacePath: string | null | undefined): Promise<string> {
  if (workspacePath !== host.workspacePath || !/^browser-project:[a-zA-Z0-9_-]{1,64}$/.test(host.workspacePath))
    throw new Error('Browser project workspace does not match the active project');
  if (!(await host.projectFiles.isDirectory(host.workspacePath)))
    throw new Error('Browser project workspace is unavailable');
  return host.workspacePath;
}
