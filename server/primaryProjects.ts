import type { AppConfig } from './configStore';

type Config = Pick<AppConfig, 'simplePrimaryThreads' | 'simpleWorkspacePath' | 'primaryProjects' | 'conversationInterfaces'>;

// Before the first message, only a project selected under this workspace can
// be promoted. A legacy global path or a window hint is never ownership proof.
export function primaryKey(config: Config) {
  const workspace = config.simpleWorkspacePath;
  return workspace ? JSON.stringify([workspace, config.simplePrimaryThreads?.[workspace] ?? null]) : null;
}

export function primaryProject(config: Config): string | null {
  const key = primaryKey(config);
  const project = key && config.primaryProjects?.[key];
  if (!project || Object.values(config.conversationInterfaces ?? {}).includes(project) ||
      Object.entries(config.primaryProjects ?? {}).some(([owner, path]) => owner !== key && path === project)) return null;
  return project;
}

export function setPrimaryProject(config: Config, project: string) {
  const key = primaryKey(config);
  if (!key) return;
  const next = { ...config.primaryProjects, [key]: project };
  if (!primaryProject({ ...config, primaryProjects: next })) throw new Error('Interface belongs to another conversation');
  config.primaryProjects = next;
}

export function claimPrimary(config: AppConfig, workspace: string, id: string) {
  if (config.simpleWorkspacePath && config.simpleWorkspacePath !== workspace) throw new Error('Workspace changed');
  const oldKey = primaryKey(config);
  const pending = !config.simplePrimaryThreads?.[workspace] && primaryProject(config);
  config.simplePrimaryThreads = { ...config.simplePrimaryThreads, [workspace]: id };
  if (oldKey && pending && !primaryProject(config)) {
    const projects = { ...config.primaryProjects };
    delete projects[oldKey];
    config.primaryProjects = projects;
    setPrimaryProject(config, pending);
  }
  config.simpleProjectPath = primaryProject(config) ?? undefined;
}
