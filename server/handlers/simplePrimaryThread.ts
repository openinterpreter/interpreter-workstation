/** A single durable OIX conversation per Simple workspace. No shadow transcript. */
import { loadConfig, saveConfig, type AppConfig } from '../configStore';
import { claimPrimary, primaryProject } from '../primaryProjects';
import { getSimpleWorkspacePath } from '../simpleWorkspace';
import { matchesNativeLocal } from '../../shared/nativeLocal';
import { destinationRevision } from './profileDestination';
import { isRetiredEndpoint, isRetiredProvider } from '../../shared/retiredModels';
import type { ClearPrimaryRequest, ConversationAction, ConversationTarget } from '../../shared/types/primaryPhone';
import { getWorkstationHostPolicy } from '../workstationConnection';

export type SimplePrimaryThreadBinding = { threadId: string | null };

type Persistence = {
  workspace: () => Promise<string>;
  load: () => Promise<AppConfig>;
  save: (config: AppConfig) => Promise<void>;
};

const persistence: Persistence = {
  workspace: getSimpleWorkspacePath,
  load: loadConfig,
  save: saveConfig,
};

let pending: Promise<void> = Promise.resolve();

/** Serialize read-modify-write across windows in this process. */
function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const result = pending.then(operation);
  pending = result.then(() => undefined, () => undefined);
  return result;
}

function validateThreadId(value: unknown): string {
  if (typeof value !== 'string' || !/^[\w-]{8,128}$/.test(value)) {
    throw new Error('Invalid primary conversation ID');
  }
  return value;
}

export async function getSimplePrimaryThread(
  deps: Persistence = persistence,
): Promise<SimplePrimaryThreadBinding> {
  const workspace = await deps.workspace();
  const config = await deps.load();
  return { threadId: config.simplePrimaryThreads?.[workspace] ?? null };
}

/** First claimant wins. A stale binding can be repaired only with an exact CAS. */
export async function bindSimplePrimaryThread(
  request: { threadId: string; expectedThreadId?: string | null },
  deps: Persistence = persistence,
): Promise<SimplePrimaryThreadBinding> {
  const threadId = validateThreadId(request?.threadId);
  if (request.expectedThreadId !== undefined && request.expectedThreadId !== null) {
    validateThreadId(request.expectedThreadId);
  }
  return serialize(async () => {
    const workspace = await deps.workspace();
    const config = await deps.load();
    const current = config.simplePrimaryThreads?.[workspace] ?? null;
    if (current === threadId) return { threadId };
    // An empty slot is always safe to claim. This also makes a provider-change
    // remount resilient when the old binding was cleared just before the new
    // AgentThread reports its identity.
    if (current !== null && current !== (request.expectedThreadId ?? null)) {
      throw new Error('Primary conversation changed in another window; reload and retry.');
    }
    claimPrimary(config, workspace, threadId);
    await deps.save(config);
    return { threadId };
  });
}

export async function interfaceOwner(path: string, deps: Persistence = persistence): Promise<string | null> {
  const config = await deps.load();
  const keys = Object.entries(config.conversationInterfaces ?? {}).filter(([, value]) => value === path);
  if (path === primaryProject(config)) {
    if (keys.length || !config.simpleWorkspacePath) throw new Error('Uncertain Primary interface');
    return validateThreadId(config.simplePrimaryThreads?.[config.simpleWorkspacePath]);
  }
  if (Object.values(config.primaryProjects ?? {}).includes(path)) throw new Error('Inactive Primary interface');
  if (!keys.length) return null;
  if (keys.length !== 1) throw new Error('Ambiguous interface');
  return validateThreadId(JSON.parse(keys[0][0])[1]);
}

/** Advanced opens a native session, never a transcript copy. No mode change. */
export async function resolveConversation(request: ConversationAction): Promise<ConversationTarget> {
  if (getWorkstationHostPolicy().access !== 'read-write') throw new Error('Read-only desktop');
  const { getCodexService } = await import('../../src/lib/codex/service');
  const { getActiveSimpleProject, listWorkspaceInterfaceProjects, createWorkspaceInterfaceProject } = await import('../simpleProjects');
  return openConversation(request, {
    ...persistence,
    create: workspace => getCodexService().createThread({ cwd: workspace }),
    shell: id => getCodexService().readThreadShell(id),
    primary: getActiveSimpleProject,
    list: listWorkspaceInterfaceProjects,
    scaffold: createWorkspaceInterfaceProject,
  });
}

type InterfaceRef = { path: string; metadata: { name: string } };
type ConversationDeps = Persistence & {
  create(workspace: string): Promise<string>;
  shell(id: string): Promise<{ id: string; cwd: string; archived?: boolean; ephemeral: boolean }>;
  primary(): Promise<InterfaceRef>;
  list(workspace: string): InterfaceRef[];
  scaffold(workspace: string, name: string): Promise<InterfaceRef>;
};

export function openConversation(request: ConversationAction, deps: ConversationDeps): Promise<ConversationTarget> {
  return serialize(async () => {
    const workspace = await deps.workspace();
    const config = await deps.load();
    let primary = config.simplePrimaryThreads?.[workspace];
    if (request.action === 'primary' && !primary) {
      const id = validateThreadId(await deps.create(workspace));
      const latest = await deps.load();
      if (latest.simpleWorkspacePath !== workspace || latest.simplePrimaryThreads?.[workspace]) {
        throw new Error('Workspace or Primary changed');
      }
      claimPrimary(latest, workspace, id);
      await deps.save(latest);
      primary = id;
    }
    const threadId = validateThreadId(request.action === 'primary' ? primary : request.threadId);
    if (threadId === primary) {
      const project = await deps.primary();
      const latest = await deps.load();
      if (latest.simplePrimaryThreads?.[workspace] !== threadId || latest.simpleWorkspacePath !== workspace ||
          primaryProject(latest) !== project.path) {
        throw new Error('Primary interface changed');
      }
      return { threadId, workspace, path: project.path, label: 'Primary' };
    }
    const shell = await deps.shell(threadId);
    if (shell.id !== threadId || !shell.cwd || shell.archived || shell.ephemeral) throw new Error('No durable workspace');
    const key = JSON.stringify([shell.cwd, threadId]);
    const path = config.conversationInterfaces?.[key];
    // Only accept the original workspace's real, enumerated interface folders.
    // Never change the active Simple project or silently replace a missing one.
    const project = path
      ? deps.list(shell.cwd).find(item => item.path === path)
      : await deps.scaffold(shell.cwd, 'Chat ' + threadId.slice(-8));
    if (!project || project.path === config.simpleProjectPath) throw new Error('Interface unavailable');
    const latest = await deps.load();
    if (Object.values(latest.primaryProjects ?? {}).includes(project.path) || latest.conversationInterfaces?.[key] !== path ||
        Object.entries(latest.conversationInterfaces ?? {}).some(([k, p]) => k !== key && p === project.path)) {
      throw new Error('Interface ownership changed');
    }
    if (!path) {
      latest.conversationInterfaces = { ...latest.conversationInterfaces, [key]: project.path };
      await deps.save(latest);
    }
    return { threadId, workspace: shell.cwd, path: project.path, label: project.metadata.name };
  });
}

async function verifyReplacement(request: ClearPrimaryRequest): Promise<void> {
  // Resolve with the same preset and managed ID rules as a real fresh send,
  // without resuming, provisioning a provider or creating a thread.
  const { resolveCodexProfileForStreamRequest } = await import('../utils/codexRuntime');
  const { getCodexClient } = await import('../utils/codexServiceBridge');
  const { profile } = await resolveCodexProfileForStreamRequest({
    selection: 'stored-profile', profileId: request.profileId, attachments: [], skills: [],
  });
  const id = profile.modelProvider;
  const endpoint = profile.providerConfig?.base_url;
  const unavailable = () => new Error('Choose a different verified model before starting a new chat.');
  if (!id || isRetiredProvider(id) || isRetiredEndpoint(endpoint) || (!endpoint && id !== 'openai' && id !== 'local')) throw unavailable();
  const { previewFreshPrimaryProject } = await import('../simpleProjects');
  const state = await loadConfig();
  const project = previewFreshPrimaryProject(state, request.expectedWorkspace);
  for (const cwd of new Set([request.expectedWorkspace, primaryProject(state), project])) {
    if (!cwd) continue;
    const { config } = await getCodexClient().configRead({ cwd });
    const table = config.model_providers;
    if (table === undefined) continue;
    if (!table || typeof table !== 'object' || Array.isArray(table)) throw unavailable();
    const entry = table[id];
    if (entry !== undefined && (id === 'local' || !entry || typeof entry !== 'object' || Array.isArray(entry)
        || !endpoint || entry.base_url !== endpoint)) throw unavailable();
  }
  const { loadConfigWithModelState } = await import('../configStore');
  const latest = await loadConfigWithModelState();
  const selected = latest.profiles?.find(candidate => candidate.id === request.profileId);
  if (previewFreshPrimaryProject(latest, request.expectedWorkspace) !== project
      || !selected || (id === 'local' && (!matchesNativeLocal(selected, request.profileId)
        || selected.modelId !== profile.model || profile.providerConfig))
      || latest.retiredSelections?.default || latest.defaultProfileId !== request.profileId
      || !request.destinationRevision || destinationRevision(selected, latest) !== request.destinationRevision)
    throw unavailable();
}

/** Clear the durable binding before intentionally changing model providers. */
export async function clearSimplePrimaryThread(
  request: ClearPrimaryRequest,
  deps: Persistence & { verifyReplacement: typeof verifyReplacement } = { ...persistence, verifyReplacement },
): Promise<SimplePrimaryThreadBinding> {
  const expectedThreadId = validateThreadId(request?.expectedThreadId);
  return serialize(async () => {
    const workspace = await deps.workspace();
    if (request.expectedWorkspace !== workspace || !request.profileId || !request.destinationRevision)
      throw new Error('Workspace or model changed. Reload and retry.');
    try {
      await deps.verifyReplacement(request);
    } catch {
      // Do not forward provider details or raw native diagnostics over IPC.
      throw new Error('Cannot verify the replacement model. Reload or choose a different model.');
    }
    // Use a fresh JSON snapshot after all native reads. Never save the
    // merged model snapshot or an old copy of the primary binding.
    if (await deps.workspace() !== workspace) throw new Error('Workspace changed. Reload and retry.');
    const config = await deps.load();
    if (config.simpleWorkspacePath && config.simpleWorkspacePath !== workspace)
      throw new Error('Workspace changed. Reload and retry.');
    const current = config.simplePrimaryThreads?.[workspace] ?? null;
    if (current === null) return { threadId: null };
    if (current !== expectedThreadId) throw new Error('Primary conversation changed in another window; reload and retry.');
    const next = { ...(config.simplePrimaryThreads ?? {}) };
    delete next[workspace];
    config.simplePrimaryThreads = next;
    config.simpleProjectPath = undefined;
    await deps.save(config);
    return { threadId: null };
  });
}
