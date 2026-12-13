import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getInterpreterAppDataDir, loadConfig } from '../configStore';
import { primaryProject } from '../primaryProjects';
import { peekSelectedSimpleProject } from '../simpleProjects';
import { getWorkstationHostPolicy } from '../workstationConnection';
import { sanitizePublicThreadText } from '../utils/publicThreadSnapshot';
import { getPrimaryPreviewTarget, simplePreviewCookieScope } from '../handlers/simpleProjectRuntime';
import { readSimpleAppState, writeSimpleAppState, updateSimpleAppState, readSimpleAppUiState, writeSimpleAppUiState } from '../handlers/simpleApp';
import { createSimplePreviewTicket, startSimplePreviewProxy, withSimplePreviewTicket } from '../utils/simplePreviewProxy';
import { extractNotificationThreadId, getCodexService, subscribeCodexNotifications } from '../../src/lib/codex/service';
import type { PhoneCommand, PhoneStatus } from '../../shared/types/primaryPhone';
import { DeviceRegistry, type DevicePersistence } from './deviceRegistry';
import { parseDeviceGatewayPort, parseDeviceGatewayPublicOrigin } from './deviceGateway';
import { PrimaryGateway, type PrimaryBinding, type PrimarySource, type PrimarySnapshot } from './primaryGateway';

// Not connectedDevices: a Primary credential must never authenticate to the general gateway.
export function phonePersistence(dir: string): DevicePersistence {
  const file = join(dir, 'primary-phones.json');
  return {
    async read() {
      try {
        const devices = JSON.parse(await readFile(file, 'utf8'));
        if (!Array.isArray(devices)) throw new Error('Invalid phone registry');
        return devices;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    },
    async write(devices) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temp = file + '.' + randomUUID();
      try {
        await writeFile(temp, JSON.stringify(devices), { mode: 0o600, flag: 'wx', flush: true });
        await rename(temp, file);
      } finally { await rm(temp, { force: true }); }
    },
  };
}

async function binding(): Promise<PrimaryBinding | null> {
  if (getWorkstationHostPolicy().access !== 'read-write') return null;
  const target = phoneBinding(await loadConfig());
  return target && (await peekSelectedSimpleProject(null))?.path === target.project ? target : null;
}

export function phoneBinding(config: Pick<Awaited<ReturnType<typeof loadConfig>>,
  'simpleWorkspacePath' | 'simplePrimaryThreads' | 'primaryProjects' | 'simpleProjectPath' | 'conversationInterfaces'>): PrimaryBinding | null {
  const workspace = config.simpleWorkspacePath;
  const threadId = workspace && config.simplePrimaryThreads?.[workspace];
  const project = primaryProject(config);
  if (!workspace || !threadId || !project) return null;
  return { workspace, threadId, project };
}

type Service = Pick<ReturnType<typeof getCodexService>, 'readThread' | 'steer' | 'startExistingThreadTurn'>;

export function nativeSource(readBinding = binding, service: () => Service = getCodexService): PrimarySource {
  async function read(target: PrimaryBinding) {
    const thread = await service().readThread(target.threadId);
    if (thread.id !== target.threadId || thread.cwd !== target.workspace || thread.ephemeral ||
        thread.parentThreadId || thread.status.type === 'systemError') throw new Error('Primary unavailable');
    return thread;
  }
  return {
    binding: readBinding,
    async snapshot(target) {
      const thread = await read(target);
      const messages: PrimarySnapshot['messages'] = [];
      for (const turn of thread.turns) {
        for (const item of turn.items) {
          if (item.type === 'agentMessage') messages.push({ role: 'assistant', text: sanitizePublicThreadText(item.text, 100_000) });
          if (item.type === 'userMessage') {
            const text = item.content.map(part => part.type === 'text' ? part.text : '').join('');
            if (text) messages.push({ role: 'user', text: sanitizePublicThreadText(text, 100_000) });
          }
        }
      }
      return { messages, running: thread.status.type === 'active' };
    },
    subscribe(threadId, changed) {
      return subscribeCodexNotifications(event => {
        if (extractNotificationThreadId(event) === threadId) changed();
      });
    },
    async submit(target, text, id, check) {
      const thread = await read(target);
      const active = thread.turns.filter(turn => turn.status === 'inProgress');
      const client = service();
      await check();
      if (thread.status.type === 'active' && active.length === 1) {
        await client.steer(target.threadId, { turnId: active[0].id, message: text, clientUserMessageId: id });
      } else if (!active.length && (thread.status.type === 'idle' || thread.status.type === 'notLoaded')) {
        await client.startExistingThreadTurn(target.threadId, text, undefined, undefined, id);
      } else throw new Error('Primary state uncertain');
    },
  };
}

let running: { gateway: PrimaryGateway; close: () => Promise<void> } | undefined;

export async function managePhone(command: PhoneCommand): Promise<PhoneStatus> {
  if (!running) return { state: 'offline', phones: [] };
  return running.gateway.manage(command);
}

export async function startPrimaryDesktop(env = process.env) {
  if (running || !env.INTERPRETER_PRIMARY_PORT || getWorkstationHostPolicy(env).access !== 'read-write') return;
  const port = parseDeviceGatewayPort(env.INTERPRETER_PRIMARY_PORT);
  const origin = parseDeviceGatewayPublicOrigin(env.INTERPRETER_PRIMARY_PUBLIC_ORIGIN);
  const previewPort = parseDeviceGatewayPort(env.INTERPRETER_PRIMARY_PREVIEW_PORT);
  const preview = parseDeviceGatewayPublicOrigin(env.INTERPRETER_PRIMARY_PREVIEW_PUBLIC_ORIGIN);
  if (!port || !origin || !!previewPort !== !!preview) throw new Error('Missing Primary origin or port');
  const hosts = [origin, preview, env.INTERPRETER_DEVICE_GATEWAY_PUBLIC_ORIGIN, env.INTERPRETER_SIMPLE_PREVIEW_PUBLIC_ORIGIN]
    .filter((value): value is string => !!value).map(value => new URL(value).hostname.replace(/\.$/, ''));
  if (new Set(hosts).size !== hosts.length) throw new Error('Primary needs dedicated hosts');
  const registry = new DeviceRegistry(phonePersistence(getInterpreterAppDataDir()));
  const source = nativeSource();
  const gateway = new PrimaryGateway(origin, registry, source);
  const signingKey = randomBytes(32).toString('hex');
  const authorized = async (id: string) => gateway.authorize(await registry.get(id)).catch(() => null);
  const proxy = preview && previewPort ? await startSimplePreviewProxy({
    port: previewPort, upstream: getPrimaryPreviewTarget, publicOrigin: preview, frameAncestorOrigin: origin,
    access: {
      signingKey,
      isSubjectActive: async id => !!await authorized(id),
      allowProject: async (id, scope) => {
        const target = await authorized(id);
        return !!target && scope === simplePreviewCookieScope(target.project);
      },
    },
  }) : null;
  if (proxy && preview) {
    source.state = async ({ project }, action, value, key, check) => {
      const upstream = await getPrimaryPreviewTarget();
      if (upstream?.cookieScope !== simplePreviewCookieScope(project)) throw new Error('No Primary interface');
      await check();
      switch (action) {
        case 'state-get': return readSimpleAppState(project);
        case 'state-set': return writeSimpleAppState(value, project);
        case 'state-update': return updateSimpleAppState(key, value, project);
        case 'ui-state-get': return readSimpleAppUiState(project);
        case 'ui-state-set': return writeSimpleAppUiState(value, project);
      }
    };
    source.preview = { origin: preview, async ticket(target, id) {
      const upstream = await getPrimaryPreviewTarget();
      if (upstream?.cookieScope !== simplePreviewCookieScope(target.project)) return null;
      return withSimplePreviewTicket(preview + '/', createSimplePreviewTicket(id, signingKey));
    } };
  }
  try {
    const listener = await gateway.listen(port);
    running = { gateway, close: async () => { await Promise.all([listener.close(), proxy?.close()]); } };
  } catch (error) {
    await proxy?.close();
    throw error;
  }
}

export async function stopPrimaryDesktop() {
  const current = running;
  running = undefined;
  await current?.close();
}
