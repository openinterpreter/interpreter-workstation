import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { beforeEach, expect, test, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import { requireNativeLocal } from './nativeLocal';
import { localPreparation } from '../utils/localPreparation';
import { registerWindowSession, runWithWindowSessionOverride, unregisterWindowSession, updateWindowSessionWorkspace } from '../utils/windowSessions';
import { getRunningAgentIds, stopAgentAndDescendants } from '../utils/runningAgentRegistry';
import { nativeLocalRequest, observeDesktopProfiles } from '../../electron/ipc/nativeLocal';
import { LOCAL_PROGRESS, nativeLocalProfile } from '../../shared/nativeLocal';
import { profileToModelConfig } from '../../shared/types/profile';
import { CodexAppServerClient, type JsonRpcTransport } from '../../src/lib/codex/app-server-client';
import { buildAppManagedModelProviderId } from '../../src/lib/codex/profiles';
import { CodexService } from '../../src/lib/codex/service';
import { createDefaultModelConfigState, loadModelConfigState, saveModelConfigState } from '../modelConfigTomlStore';
import { normalizeStreamRequestBody } from '../routes/agentStreamRequest';
import {
  buildStructuredAgentRuntimeLogEvent, formatStructuredAgentRuntimeLogLine,
  resolveCodexProfileForStreamRequest, resolveCodexProfileFromModelConfig,
} from '../utils/codexRuntime';

const mocks = vi.hoisted(() => ({ getClient: vi.fn(), getProfile: vi.fn(), service: vi.fn() }));
vi.mock('../utils/codexServiceBridge', () => ({ getCodexClient: mocks.getClient }));
vi.mock('../configStore', () => ({
  getInterpreterAppDataDir: () => process.env.INTERPRETER_HOME,
  getProfile: mocks.getProfile, getCodexApprovalPolicy: () => 'on-request',
  getCodexNetworkAccess: () => false, getCodexSandboxMode: () => 'read-only',
  getCodexReadAccessMode: () => 'workspace-only', getCustomInstructions: () => '',
}));
vi.mock('../../src/lib/codex/service', async original => ({
  ...await original<typeof import('../../src/lib/codex/service')>(), getCodexService: mocks.service, currentDesktopClient: mocks.getClient,
}));
vi.mock('../utils/interpreterCliRuntime', async original => ({
  ...await original<typeof import('../utils/interpreterCliRuntime')>(), materializeInterpreterCliLauncher: () => '',
}));
vi.mock('../utils/serverPort', () => ({ getServerPort: () => 12345 }));
vi.mock('../overlaySessionManager', () => ({ overlaySessionManager: { getDebugSnapshotForAgent: () => null } }));
vi.mock('../utils/wakeSourcesRuntime', () => ({}));
vi.mock('../utils/outcomeReturnsRuntime', () => ({}));
vi.mock('../utils/acpProvider', () => ({}));
vi.mock('../services/whatsappBridge', () => ({}));
vi.mock('../tools/builtin-tools/tasks/taskStore', () => ({}));
vi.mock('../agentTaskService', () => ({}));
vi.mock('../approvalManager', () => ({}));
vi.mock('../handlers/agentThreads', () => ({}));
vi.mock('../simpleProjects', () => ({ getActiveSimpleProject: () => null }));
vi.mock('../utils/qwenAsrStream', () => ({}));
vi.mock('../utils/qwenAsr', () => ({}));
vi.mock('../utils/smartTurnService', () => ({}));
vi.mock('./providers', () => ({
  resolveLocalModelToolUseSupport: ({ modelProvider }: { modelProvider: string }) => {
    if (modelProvider !== 'local' && modelProvider !== buildAppManagedModelProviderId('openai-api')) throw Error('unexpected route');
    return { support: 'unknown', runtime: null };
  },
  formatLocalModelToolUseError: () => null,
}));
vi.mock('./interpreterCli', () => ({}));
vi.mock('../agentTabManager', () => ({ agentTabManager: { registerAgentRuntime() {}, bindThread() {}, getBindingForCallerToken: () => null, disposeBinding() {} } }));
vi.mock('../utils/mainAgentPrompt', () => ({ getMainAgentBaseInstructions: () => '', getMainAgentDeveloperPrompt: () => '' }));

const model = { id: 'sample/Exact:Q4', displayName: 'Example', sizeBytes: 1000, downloaded: false };
const offer = { engineAvailable: true, models: [model] };
const attempt = { model: model.id, downloadId: '12345678-1234-4111-8111-123456789abc' };

class Wire implements JsonRpcTransport {
  receive!: (line: string) => void;
  close!: () => void;
  methods: string[] = [];
  protectLocalDiagnostics = vi.fn();
  start = vi.fn(async () => {});
  stop() {}
  onMessage(handler: (line: string) => void) { this.receive = handler; }
  onClose(handler: () => void) { this.close = handler; }
  reply(id: number, result: unknown) { this.receive(JSON.stringify({ id, result })); }
  error(id: number, code: number) { this.receive(JSON.stringify({ id, error: { code, message: 'unavailable' } })); }
  progress(params: unknown) { this.receive(JSON.stringify({ method: 'interpreter/local/progress', params })); }
  pending = 0;
  legacy = false;
  catalog = offer;
  lists: { model?: string }[] = [];
  onList?: (id: number) => void;
  onTurnStart?: (id: number) => void;
  interrupted?: { threadId: string; turnId: string };
  preparations: { model: string | null; prefix?: string }[] = [];
  settings: Record<string, unknown> = {};
  version = 1;
  writeFailure?: 'before' | 'after';
  confirmStart = false;
  substitute = false;
  turnVerified = false;
  overrideLocal = false;
  readonly file = join(process.env.INTERPRETER_HOME!, 'synthetic-local.toml');
  startFields?: { model: string; provider: string; override?: string; provisioned: boolean; harness?: string };
  send(line: string) {
    const { method, id, params } = JSON.parse(line);
    this.methods.push(method);
    switch (method) {
      case 'initialize': return this.reply(id, {});
      case 'initialized': return;
      case 'interpreter/harness/list':
        expect(params).toEqual({ providerId: 'local', model: model.id });
        return this.reply(id, { data: ['codex', 'minimal', 'terminus'].map(configName => ({
          configName, id: configName === 'codex' ? null : configName, label: configName,
          description: 'Fixture', isRecommended: configName === 'minimal',
        })) });
      case 'interpreter/local/prepare':
        this.preparations.push(params);
        return this.reply(id, { ready: false });
      case 'interpreter/local/list':
        this.lists.push(params);
        if (this.onList) return this.onList(id);
        return this.legacy ? this.error(id, -32601) : this.reply(id, this.catalog);
      case 'interpreter/local/acquire':
        expect(params).toEqual(attempt);
        this.pending = id;
        return;
      case 'interpreter/local/cancel':
        expect(params).toEqual({ downloadId: attempt.downloadId });
        return this.reply(id, { cancelled: true });
      case 'config/batchWrite':
        if (params.expectedVersion !== String(this.version) || this.writeFailure === 'before') return this.error(id, -32000);
        this.version++;
        for (const edit of params.edits) this.settings[edit.keyPath] = edit.value;
        if (this.writeFailure === 'after') return this.error(id, -32000);
        return this.reply(id, { filePath: this.file, version: String(this.version) });
      case 'config/read':
        return this.reply(id, { config: this.overrideLocal ? { model_providers: { local: {} } } : {},
          layers: [{ name: { type: 'user', file: this.file }, version: String(this.version), config: this.settings }] });
      case 'skills/list': return this.reply(id, { data: [] });
      case 'turn/start':
        if (this.startFields?.provider === 'local') expect(this.protectLocalDiagnostics).toHaveBeenCalledOnce();
        this.turnVerified = params.threadId === 'fresh' && params.model === this.startFields?.model
          && params.input?.length === 1 && params.input[0].type === 'text' && params.input[0].text === 'synthetic'
          && !params.additionalContext && !params.clientUserMessageId;
        if (this.onTurnStart) return this.onTurnStart(id);
        return this.reply(id, { turn: { id: 'intentional', status: 'completed', items: [] } });
      case 'turn/interrupt':
        this.interrupted = params;
        return this.reply(id, {});
      case 'thread/read':
        return this.reply(id, { thread: { id: params.threadId, modelProvider: 'other', model: model.id } });
      case 'thread/start':
        this.startFields = {
          model: params.model, provider: params.modelProvider, override: params.config?.model_provider,
          provisioned: !!params.config?.model_providers, harness: params.config?.harness,
        };
        if (this.confirmStart) {
          const modelProvider = this.substitute ? 'alias' : params.modelProvider;
          return this.reply(id, { modelProvider, model: params.model, thread: { id: 'fresh', modelProvider, model: params.model } });
        }
        return this.error(id, -32000);
      default: return this.error(id, -32601);
    }
  }
}

function windowFixture(search = '') {
  const send = vi.fn();
  const sender = new EventEmitter();
  const event = { sender, senderFrame: { url: 'file:///index.html' + search, send } } as unknown as IpcMainInvokeEvent;
  return {
    sender, send,
    request: (method: string, ...body: unknown[]) => nativeLocalRequest(event, {
      method: 'POST', path: '/api/ipc/nativeLocal/' + method, body,
    }),
  };
}

let wire: Wire;
let client: CodexAppServerClient;
beforeEach(async () => {
  wire = new Wire();
  client = new CodexAppServerClient(wire, null, async () => ({
    sandboxMode: 'read-only', readAccessMode: 'workspace-only', networkAccess: false,
    macosTempAccess: false, macosScreenshotAccess: false,
  }));
  mocks.getClient.mockReturnValue(client);
  await client.ensureConnected();
  mocks.service.mockReturnValue(new CodexService(client));
});

test('legacy method-not-found, restricted frames, missing engine and unknown ids never acquire', async () => {
  wire.legacy = true;
  const owner = windowFixture();
  for (const search of ['?access=read-only', '?surface=workstation', '?surface=remote-workstation']) {
    expect((await windowFixture(search).request('list')).status).toBe(403);
  }
  expect((await owner.request('list')).data).toBeNull();
  expect((await owner.request('acquire', attempt)).ok).toBe(false);
  wire.legacy = false;
  wire.catalog = { ...offer, engineAvailable: false };
  await owner.request('list');
  expect((await owner.request('acquire', attempt)).ok).toBe(false);
  wire.catalog = offer;
  await owner.request('list');
  expect((await owner.request('acquire', { ...attempt, model: 'other' })).ok).toBe(false);
  expect((await owner.request('acquire', { ...attempt, downloadId: 'bad' })).ok).toBe(false);
  expect((await owner.request('acquire', { ...attempt, url: 'https://example.invalid' })).status).toBe(403);
  expect(wire.methods).not.toContain('interpreter/local/acquire');
});

test('pending acquire allows only owner cancellation and scoped, bounded progress', async () => {
  const owner = windowFixture();
  const other = windowFixture();
  expect((await owner.request('list')).data).toEqual(offer);
  expect(wire.lists).toEqual([{}]);
  const pending = owner.request('acquire', attempt);
  expect(wire.pending).toBeGreaterThan(0);
  expect((await owner.request('acquire', attempt)).ok).toBe(false);
  const update = { ...attempt, downloadedBytes: 500, totalBytes: 1000 };
  wire.progress({ ...update, model: 'wrong' });
  wire.progress({ ...update, downloadId: crypto.randomUUID() });
  wire.progress({ ...update, downloadedBytes: 1001 });
  wire.progress({ ...update, other: 'discard' });
  wire.progress(update);
  expect(owner.send).toHaveBeenCalledExactlyOnceWith(LOCAL_PROGRESS, update);
  expect(other.send).not.toHaveBeenCalled();
  expect((await other.request('cancel', { downloadId: attempt.downloadId })).data.cancelled).toBe(false);
  expect((await owner.request('cancel', { downloadId: attempt.downloadId })).data.cancelled).toBe(true);
  wire.error(wire.pending, -32000);
  expect((await pending).ok).toBe(false);
  wire.progress({ ...update, downloadedBytes: 1000 });
  expect(owner.send).toHaveBeenCalledOnce();
  expect(wire.methods.filter(m => m === 'interpreter/local/cancel')).toHaveLength(1);
  expect(owner.sender.listenerCount('destroyed')).toBe(0);
});

test('disconnect drops acquisition without reconnect, replay or stale progress', async () => {
  const owner = windowFixture();
  await owner.request('list');
  const pending = owner.request('acquire', attempt);
  wire.close();
  expect((await pending).ok).toBe(false);
  wire.progress({ ...attempt, downloadedBytes: 100, totalBytes: 1000 });
  expect(owner.send).not.toHaveBeenCalled();
  expect((await owner.request('list')).ok).toBe(false);
  expect(wire.start).toHaveBeenCalledOnce();
});

test('closing a window cancels only its active id, invalid receipt never reaches renderer', async () => {
  const owner = windowFixture();
  await owner.request('list');
  const pending = owner.request('acquire', attempt);
  owner.sender.emit('destroyed');
  expect(wire.methods.at(-1)).toBe('interpreter/local/cancel');
  wire.reply(wire.pending, { model: 'other', sizeBytes: 1000 });
  expect((await pending).ok).toBe(false);
});

test('profile survives OIX application settings roundtrip and reaches real thread/start without provisioning', async () => {
  const downloaded = { ...model, downloaded: true };
  wire.catalog = { engineAvailable: true, models: [downloaded] };
  const profile = nativeLocalProfile(downloaded);
  await saveModelConfigState({ ...createDefaultModelConfigState(), profiles: [profile], defaultProfileId: profile.id });
  const restored = await loadModelConfigState();
  expect(restored.defaultProfileId).toBe(profile.id);
  expect(restored.profiles).toEqual([profile]);
  expect(wire.settings).not.toHaveProperty('model_providers');
  mocks.getProfile.mockResolvedValue(restored.profiles[0]);
  const config = profileToModelConfig(restored.profiles[0]);
  const request = normalizeStreamRequestBody({
    profileId: config.profileId, model: config.modelId, codexProfileId: config.codexProfileId, threadId: null,
  });
  const resolved = await resolveCodexProfileForStreamRequest(request);
  expect(wire.lists).toEqual([{ model: model.id }]);
  expect(resolved.isChatGptProfile).toBe(false);
  expect(resolved.profile).toEqual(resolveCodexProfileFromModelConfig(config));
  const service = new CodexService(client);
  await service.ensureProvider(resolved.profile, true);
  await expect(service.runTurn({
    model: resolved.requestedModel!, modelProvider: resolved.profile.modelProvider,
    providerConfig: resolved.profile.providerConfig, message: '', onEvent: () => {},
  })).rejects.toThrow();
  expect(wire.startFields).toEqual({ model: model.id, provider: 'local', override: 'local', provisioned: false, harness: undefined });
  expect(wire.methods).not.toContain('turn/start');
  expect(wire.methods).not.toContain('interpreter/provider/set');
  expect(wire.methods).not.toContain('config/value/write');
  for (const patch of [{ model: 'substitute' }, { customEndpoint: 'https://example.invalid' },
    { codexProfileId: 'openai' }, { threadId: 'unrelated' }]) {
    await expect(resolveCodexProfileForStreamRequest({ ...request, ...patch })).rejects.toThrow();
  }
  mocks.getProfile.mockResolvedValueOnce({ ...profile, provider: 'api', codexProfileId: 'openai' });
  await expect(resolveCodexProfileForStreamRequest({ ...request, codexProfileId: undefined })).rejects.toThrow();
  wire.catalog = offer;
  await expect(resolveCodexProfileForStreamRequest(request)).rejects.toThrow();
  wire.legacy = true;
  await expect(resolveCodexProfileForStreamRequest(request)).rejects.toThrow();
});

test('an existing provider or stale default cannot be overwritten by a Local save', async () => {
  const store = await vi.importActual<typeof import('../configStore')>('../configStore');
  const verified = { ...model, downloaded: true };
  const native = nativeLocalProfile(verified);
  const other = { id: 'other', provider: 'api' as const, modelId: 'another', name: 'Other', isBuiltin: false };
  const selection = { profiles: [native], defaultProfileId: native.id, previousDefaultId: other.id, existingIds: [other.id] };
  store.setConfigOverride({ agents: {}, profiles: [other], defaultProfileId: other.id });
  try {
    await expect(store.saveSetupSelection(selection)).rejects.toThrow();
    expect(await store.getDefaultProfileId()).toBe(other.id);
    wire.catalog = { ...offer, models: [verified] };
    expect(await store.saveSetupSelection({ ...selection, previousDefaultId: null })).toBeNull();
    expect(await store.saveSetupSelection({ ...selection, profiles: [{ ...native, baseURL: 'https://example.invalid' }] })).toBeNull();
    expect(await store.getDefaultProfileId()).toBe(other.id);
    await store.saveSetupSelection(selection);
    expect(await store.getDefaultProfileId()).toBe(native.id);
    expect(await store.getProfile(native.id)).toEqual(native);
    expect(await store.getProfile(other.id)).toEqual(other);
    store.setConfigOverride({ agents: {}, profiles: [{ ...other, id: native.id }] });
    expect(await store.saveSetupSelection({ ...selection, existingIds: [native.id], previousDefaultId: null })).toBeNull();
  } finally {
    store.setConfigOverride(null);
  }
});

test('a Local selection cannot provision or inject a gateway into the app-server', async () => {
  const service = new CodexService(client);
  const providerConfig = { base_url: 'https://example.invalid', wire_api: 'chat' as const,
    name: 'Alias', requires_openai_auth: false };
  await expect(service.ensureProvider({ id: 'local', label: 'Alias', modelProvider: 'local', providerConfig })).rejects.toThrow();
  await expect(service.runTurn({ model: model.id, modelProvider: 'local',
    config: { model_providers: { local: providerConfig } }, onEvent: () => {} })).rejects.toThrow();
  expect(wire.methods).toEqual(['initialize', 'initialized']);
});

test('native Local skips the desktop transcript and session log sinks only for its own turns', () => {
  const event = { kind: 'thread' as const, threadId: 'synthetic' };
  for (const build of [buildStructuredAgentRuntimeLogEvent, formatStructuredAgentRuntimeLogLine]) {
    expect(build(event, { modelProvider: 'local' })).toBeNull();
    expect(build(event, { modelProvider: 'service' })).not.toBeNull();
  }
});

test('a cold capability check never initializes the transport', async () => {
  const cold = new Wire();
  mocks.getClient.mockReturnValue(new CodexAppServerClient(cold));
  expect((await windowFixture().request('list')).ok).toBe(false);
  expect(cold.start).not.toHaveBeenCalled();
  expect(cold.methods).toEqual([]);
});

test('a newer document listing supersedes an outstanding offer and navigation cancels its own download', async () => {
  const owner = windowFixture();
  const earlier = owner.request('list');
  const latest = owner.request('list');
  expect((await earlier).ok).toBe(false);
  expect((await latest).data).toEqual(offer);
  const pending = owner.request('acquire', attempt);
  owner.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  expect(wire.methods.at(-1)).toBe('interpreter/local/cancel');
  wire.progress({ ...attempt, downloadedBytes: 1000, totalBytes: 1000 });
  expect(owner.send).not.toHaveBeenCalled();
  wire.error(wire.pending, -32000);
  expect((await pending).ok).toBe(false);
});

test('explicit cancel before first byte leaves no verified selection', async () => {
  const owner = windowFixture();
  await owner.request('list');
  const pending = owner.request('acquire', attempt);
  expect((await owner.request('cancel', { downloadId: attempt.downloadId })).data.cancelled).toBe(true);
  wire.error(wire.pending, -32000);
  expect((await pending).ok).toBe(false);
  expect(owner.send).not.toHaveBeenCalled();
  expect(wire.methods).not.toContain('config/batchWrite');
});

const verified = { ...model, downloaded: true };
const local = nativeLocalProfile(verified);
const external = { id: 'external', name: 'External', provider: 'api' as const, modelId: 'external-model',
  codexProfileId: 'openai-api', baseURL: 'https://example.invalid/v1', wireApi: 'responses' as const, isBuiltin: false };

test.each(['before', 'after'] as const)('a lost receipt %s commit publishes only a durable selection', async failure => {
  await saveModelConfigState({ ...createDefaultModelConfigState(), profiles: [external], defaultProfileId: external.id });
  wire.writeFailure = failure;
  const pending = saveModelConfigState({ ...createDefaultModelConfigState(), profiles: [external, local], defaultProfileId: local.id });
  if (failure === 'before') await expect(pending).rejects.toThrow();
  else await pending;
  expect((await loadModelConfigState()).defaultProfileId).toBe(failure === 'before' ? external.id : local.id);
});

// Exercise the registered Express handler directly. No HTTP listener or provider.
const loopback = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };
async function fresh(profile = local, stored = profile, agentId = 'simple-primary-agent', stop?: (id: string) => void) {
  const { buildStreamRequestBody } = await import('../../src/hooks/use-chat');
  const { default: router } = await import('../routes/agent');
  const handler = router.stack.find(layer => layer.route?.path === '/chat/stream')!.route!.stack[0].handle;
  const workspacePath = join(process.env.INTERPRETER_HOME!, 'project');
  mkdirSync(workspacePath, { recursive: true });
  mocks.getProfile.mockResolvedValue(stored);
  wire.confirmStart = true;
  const events: string[] = [];
  const response = {
    setHeader(name: string, value: string) { if (name === 'X-Local-Stop') stop?.(value); },
    flushHeaders() {}, on() {}, end() {},
    write(line: string) { events.push(line.split('\n', 1)[0]); },
  };
  const config = profileToModelConfig(profile);
  const body = buildStreamRequestBody({
    profileId: config.profileId!, message: 'synthetic', threadId: null, attachments: [], skills: [],
    options: { model: config.modelId, codexProfileId: config.codexProfileId, workspacePath,
      agentId, callerToken: 'agtok_synthetic_fixture_001', customEndpoint: config.baseURL },
  });
  await Reflect.apply(handler, undefined, [{ ...loopback, body: JSON.parse(JSON.stringify(body)) }, response, () => {}]);
  return events;
}

test('restart restores native selection and the production chat route reaches one deliberate turn/start', async () => {
  wire.catalog = { ...offer, models: [verified] };
  await saveModelConfigState({ ...createDefaultModelConfigState(), profiles: [local], defaultProfileId: local.id });
  const first = wire;
  first.close();
  wire = new Wire();
  wire.catalog = first.catalog;
  wire.settings = structuredClone(first.settings);
  wire.version = first.version;
  const next = new CodexAppServerClient(wire, null, async () => ({ sandboxMode: 'read-only', readAccessMode: 'workspace-only',
    networkAccess: false, macosTempAccess: false, macosScreenshotAccess: false }));
  mocks.getClient.mockReturnValue(next);
  await next.ensureConnected();
  mocks.service.mockReturnValue(new CodexService(next));
  const snapshot = await loadModelConfigState();
  const profile = snapshot.profiles.find(p => p.id === snapshot.defaultProfileId)!;
  expect(profile).toEqual(local);
  expect(wire.methods).not.toContain('turn/start');
  const events = await fresh(profile);
  expect(wire.startFields).toEqual({ model: model.id, provider: 'local', override: 'local', provisioned: false, harness: undefined });
  expect(wire.turnVerified).toBe(true);
  expect(events).toContain('event: turn');
  expect(wire.methods.filter(m => /^(turn|thread|account)\/|provider\/set/.test(m))).toEqual(['thread/start', 'turn/start']);
});

test.each(['gateway', 'substitution', 'legacy', 'missing'] as const)('blocks %s before dispatch and keeps external setup usable', async mode => {
  wire.legacy = mode === 'legacy';
  wire.overrideLocal = mode === 'gateway';
  wire.substitute = mode === 'substitution';
  wire.catalog = { engineAvailable: mode !== 'missing', models: [verified] };
  expect(await fresh()).toContain('event: error');
  expect(wire.methods).not.toContain('turn/start');
  wire.substitute = false;
  expect(await fresh(external)).toContain('event: turn');
  expect(wire.startFields?.provider).toBe(buildAppManagedModelProviderId('openai-api'));
  expect(wire.turnVerified).toBe(true);
});

test('a stale Local request never routes to a replacement service or alias with the same saved id', async () => {
  wire.catalog = { ...offer, models: [verified] };
  for (const stored of [
    { ...local, codexProfileId: undefined },
    { ...local, codexProfileId: 'service', baseURL: 'http://127.0.0.1:1/v1' },
    { ...external, id: local.id },
  ]) {
    expect(await fresh(local, stored)).toContain('event: error');
  }
  expect(wire.methods.some(method => /^(thread|turn|account|interpreter\/provider)\//.test(method))).toBe(false);
});

test('first Local download cannot change saved threads, earlier choices or recovery state', async () => {
  const store = await vi.importActual<typeof import('../configStore')>('../configStore');
  const verified = { ...model, downloaded: true };
  wire.catalog = { ...offer, models: [verified] };
  const native = nativeLocalProfile(verified);
  const selection = { profiles: [native], defaultProfileId: native.id, previousDefaultId: null, existingIds: [], firstLocalDownload: true };
  try {
    for (const state of [{ simplePrimaryThreads: { synthetic: 'prior' } }, { profiles: [native] },
      { retiredSelections: { default: true as const } }, { fastProfileId: native.id }]) {
      store.setConfigOverride({ agents: {}, ...state });
      expect(await store.saveSetupSelection(selection)).toBeNull();
    }
    store.setConfigOverride({ agents: {}, profiles: [] });
    expect((await store.saveSetupSelection(selection))?.defaultProfileId).toBe(native.id);
  } finally {
    store.setConfigOverride(null);
  }
});

test('Local preflight distinguishes a missing engine, absent download and restricted catalog', async () => {
  wire.catalog = { engineAvailable: false, models: [] };
  await expect(requireNativeLocal(model.id)).rejects.toMatchObject({ category: 'local.missingEngine' });
  wire.catalog = offer;
  await expect(requireNativeLocal(model.id)).rejects.toMatchObject({ category: 'local.notInstalled' });
  wire.catalog = { engineAvailable: true, models: [] };
  await expect(requireNativeLocal(model.id)).rejects.not.toHaveProperty('category');
  expect(wire.lists).toEqual([targeted, targeted, targeted]);
});

test.each(['codex', 'minimal', 'terminus'])('a saved Local %s choice reaches the exact verified start route', async harness => {
  wire.catalog = { ...offer, models: [verified] };
  const saved = { ...local, harness };
  expect(resolveCodexProfileFromModelConfig(profileToModelConfig(saved)).harness).toBe(harness);
  expect(await fresh(saved)).toContain('event: turn');
  expect(wire.startFields).toEqual({ model: model.id, provider: 'local', override: 'local', provisioned: false, harness });
  expect(wire.methods).not.toContain('interpreter/local/acquire');
});

const second = { ...verified, id: 'sample/Other:Q4' };
const both = { engineAvailable: true, models: [second, verified] };
const targeted = { model: model.id };

test('Local admission targets one id while discovery still lists all installed models', async () => {
  wire.catalog = both;
  expect((await windowFixture().request('list')).data).toEqual(both);
  wire.catalog = { ...both, models: [verified] };
  expect((await requireNativeLocal(model.id)).catalog.models).toEqual([verified]);
  expect(wire.lists).toEqual([{}, targeted]);
});

test('an ignored filter admits only the exact id and never broadens a failed lookup', async () => {
  wire.catalog = both;
  expect((await requireNativeLocal(model.id)).catalog.models).toEqual([verified]);
  await expect(requireNativeLocal('sample/Unknown:Q4')).rejects.toThrow();
  await expect(requireNativeLocal('../invalid')).rejects.toThrow();
  wire.catalog = { ...both, models: [verified, verified] };
  await expect(requireNativeLocal(model.id)).rejects.toThrow();
  wire.catalog = { ...both, models: [verified, { ...second, sizeBytes: -1 }] };
  await expect(requireNativeLocal(model.id)).rejects.toThrow();
  expect(wire.lists).toEqual([targeted, { model: 'sample/Unknown:Q4' }, targeted, targeted]);
});

test('invalid params permits a single full list on the same connection, with unchanged history checks', async () => {
  wire.onList = id => wire.lists.length === 1 ? wire.error(id, -32602) : wire.reply(id, both);
  await expect(requireNativeLocal(model.id, 'unrelated')).rejects.toMatchObject({ category: 'local.historyBlocked' });
  expect(wire.lists).toEqual([targeted, {}]);
  expect(wire.methods.at(-1)).toBe('thread/read');
  wire.lists = [];
  expect((await requireNativeLocal(model.id)).catalog.models).toEqual([verified]);
  expect(wire.lists).toEqual([targeted, {}]);
  wire.lists = [];
  wire.onList = id => wire.error(id, -32602);
  await expect(requireNativeLocal(model.id)).rejects.toThrow();
  expect(wire.lists).toEqual([targeted, {}]);
});

test.each([-32601, -32603, -32000, -32800])('Local error %i never retries', async code => {
  wire.onList = id => wire.error(id, code);
  await expect(requireNativeLocal(model.id)).rejects.toThrow();
  expect(wire.lists).toEqual([targeted]);
});

test.each(['success', 'invalid params', 'transport loss', 'legacy reply'])(
  'a stale Local %s cannot admit a model or retry on a replacement', async kind => {
    wire.onList = id => {
      if (kind === 'legacy reply' && wire.lists.length === 1) return wire.error(id, -32602);
      if (kind === 'invalid params') wire.error(id, -32602);
      else if (kind !== 'transport loss') wire.reply(id, both);
      wire.close();
    };
    await expect(requireNativeLocal(model.id, 'synthetic')).rejects.toThrow();
    expect(wire.lists).toEqual(kind === 'legacy reply' ? [targeted, {}] : [targeted]);
    expect(wire.methods).not.toContain('thread/read');
    expect(wire.start).toHaveBeenCalledOnce();
  });

test('replacement client with the same generation cannot inherit the reply or the legacy retry', async () => {
  const replacement = new CodexAppServerClient(new Wire());
  await replacement.ensureConnected();
  expect(replacement.connectedRuntimeGeneration()).toBe(client.connectedRuntimeGeneration());
  for (const rejected of [false, true]) {
    mocks.getClient.mockReturnValue(client);
    wire.onList = id => {
      mocks.getClient.mockReturnValue(replacement);
      if (rejected) wire.error(id, -32602);
      else wire.reply(id, both);
    };
    await expect(requireNativeLocal(model.id)).rejects.toThrow();
  }
  expect(wire.lists).toEqual([targeted, targeted]);
});

// Exercise the real desktop observer and stream admission on one intercepted client.
// Select the release order of the two list replies without relying on wall time.
const warmModel = { ...verified, id: 'unsloth/Qwen3-1.7B-GGUF:Q4_K_M' };
const warmProfile = nativeLocalProfile(warmModel);
const installed = { engineAvailable: true, models: [warmModel, second] };
const hint = { model: warmModel.id, prefix: 'advanced-v1' };

async function handover() {
  localPreparation.retire();
  localPreparation.observeSettings({ agents: {}, advancedMode: true });
  registerWindowSession({ windowId: 1, sessionKey: 'origin', workspacePath: null });
  registerWindowSession({ windowId: 2, sessionKey: 'peer', workspacePath: null });
  const frame = { url: 'file:///index.html' };
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false });
  const win = Object.assign(new EventEmitter(), {
    id: 1, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
  });
  const observe = (profile = warmProfile) => observeDesktopProfiles(
    { senderFrame: frame, sender } as unknown as IpcMainInvokeEvent,
    win as unknown as Parameters<typeof observeDesktopProfiles>[1],
    Promise.resolve({ profiles: [profile], defaultProfileId: profile.id, fastProfileId: null }),
  );
  const select = async (profile = warmProfile) => {
    wire.catalog = installed;
    localPreparation.committed(await requireNativeLocal(profile.modelId));
    await observe(profile);
  };
  await select();
  await observe();
  expect(wire.preparations).toEqual([hint]);
  return {
    select, observe, win,
    cold() { updateWindowSessionWorkspace('origin', join(process.env.INTERPRETER_HOME!, 'project')); },
    send(session = 'origin', agent = 'agent-advanced') {
      return runWithWindowSessionOverride(session, () => fresh(warmProfile, warmProfile, agent));
    },
    close() {
      unregisterWindowSession(1);
      unregisterWindowSession(2);
      localPreparation.retire();
    },
  };
}

function holdList() {
  return new Promise<number>(resolve => {
    wire.onList = id => { wire.onList = undefined; resolve(id); };
  });
}

async function stopFresh(pendingLocalId: string, session = 'origin', callerToken = 'agtok_synthetic_fixture_001') {
  const { default: router } = await import('../routes/agent');
  const handler = router.stack.find(layer => layer.route?.path === '/chat/stop')!.route!.stack[0].handle;
  let status = 0;
  const response = { status(n: number) { status = n; return this; }, json() {} };
  const body = { pendingLocalId, agentId: 'sample', callerToken };
  await runWithWindowSessionOverride(session, async () =>
    Reflect.apply(handler, undefined, [{ ...loopback, body }, response, () => {}]));
  return status;
}

test('fresh Local Stop belongs to one window, caller and send, even when the same tab sends again', async () => {
  const ids: string[] = [];
  const send = () => runWithWindowSessionOverride('origin', () => fresh(local, local, 'sample', id => ids.push(id)));
  registerWindowSession({ windowId: 1, sessionKey: 'origin', workspacePath: null });
  registerWindowSession({ windowId: 2, sessionKey: 'peer', workspacePath: null });
  try {
    const firstList = holdList();
    const first = send();
    const firstId = await firstList;
    const secondList = holdList();
    const secondSend = send();
    const secondId = await secondList;
    expect(new Set(ids).size).toBe(2);
    expect(await stopFresh(ids[0], 'peer')).toBe(409);
    expect(await stopFresh(ids[0], 'origin', 'other')).toBe(409);
    expect(await stopFresh(ids[0])).toBe(200);
    expect(await stopFresh(ids[0])).toBe(409);
    wire.catalog = { ...offer, models: [verified] };
    wire.reply(firstId, wire.catalog);
    await first;
    expect(wire.methods).not.toContain('thread/start');
    wire.reply(secondId, wire.catalog);
    expect(await secondSend).toContain('event: turn');
    expect(await stopFresh(ids[1])).toBe(409);
    expect(wire.turnVerified).toBe(true);
    expect(wire.methods.filter(m => m.startsWith('turn/'))).toEqual(['turn/start']);
    expect(wire.preparations).toEqual([]);
  } finally {
    unregisterWindowSession(1);
    unregisterWindowSession(2);
  }
});

test.each(['inProgress', 'completed'])('Local Stop after dispatch waits for the exact %s receipt', async status => {
  registerWindowSession({ windowId: 1, sessionKey: 'origin', workspacePath: null });
  try {
    wire.catalog = { ...offer, models: [verified] };
    const receipt = new Promise<number>(resolve => { wire.onTurnStart = resolve; });
    let handle = '';
    const send = runWithWindowSessionOverride('origin', () =>
      fresh(local, local, 'sample', id => { handle = id; }));
    const id = await receipt;
    expect(await stopFresh(handle)).toBe(202);
    expect(wire.interrupted).toBeUndefined();
    wire.reply(id, { turn: { id: 'intentional', status, items: [] } });
    if (status === 'inProgress') {
      await vi.waitFor(() => expect(wire.interrupted).toEqual({ threadId: 'fresh', turnId: 'intentional' }));
      wire.receive(JSON.stringify({ method: 'turn/completed', params: {
        threadId: 'fresh', turn: { id: 'intentional', status: 'interrupted', items: [] },
      } }));
    }
    await send;
    expect(wire.methods.filter(m => m.startsWith('turn/'))).toEqual(
      status === 'inProgress' ? ['turn/start', 'turn/interrupt'] : ['turn/start']);
  } finally { unregisterWindowSession(1); }
});

test('foreground Send leaves active preparation alone', async () => {
  const f = await handover();
  try {
    wire.protectLocalDiagnostics.mockClear();
    expect(await f.send()).toContain('event: turn');
    expect(wire.lists).toEqual([{ model: warmModel.id }, { model: warmModel.id }]);
    expect(wire.preparations).toEqual([hint]);
    expect(wire.turnVerified).toBe(true);
    expect(wire.methods.filter(m => m === 'turn/start')).toHaveLength(1);
  } finally { f.close(); }
});

test.each(['same', 'changed', 'reselected', 'peer', 'other mode', 'other harness', 'permission', 'mode change',
  'hide', 'replacement', 'disconnect',
  'abort', 'abort after catalog', 'failure', 'failed after catalog', 'late catalog'])(
  'pending desktop preparation during foreground admission: %s', async scenario => {
    const f = await handover();
    try {
      f.cold();
      const background = holdList();
      const selected = scenario === 'other harness' ? { ...warmProfile, harness: 'minimal' as const } : warmProfile;
      const refresh = f.observe(selected);
      const first = await background;
      await f.observe(selected);
      const foreground = holdList();
      const send = f.send(scenario === 'peer' ? 'peer' : 'origin',
        scenario === 'other mode' ? 'simple-primary-agent' : 'agent-advanced');
      const target = await foreground;
      expect(wire.lists).toEqual([{ model: warmModel.id }, {}, { model: warmModel.id }]);
      const initial = [hint, { model: null }];
      expect(wire.preparations).toEqual(initial);
      expect(wire.methods).not.toContain('thread/start');
      if (scenario === 'changed') await f.select(nativeLocalProfile(second));
      if (scenario === 'reselected') await f.select();
      if (scenario === 'mode change') localPreparation.observeSettings({ agents: {}, advancedMode: false });
      if (scenario === 'permission') localPreparation.observeSettings({ agents: {}, advancedMode: true, codexNetworkAccess: false });
      if (scenario === 'hide') f.win.emit('hide');
      if (scenario === 'disconnect') {
        const original = client.connectedRuntimeGeneration();
        wire.close();
        await client.ensureConnected();
        expect(client.connectedRuntimeGeneration()).not.toBe(original);
      }
      if (scenario === 'replacement') {
        const replacement = new CodexAppServerClient(new Wire());
        await replacement.ensureConnected();
        expect(replacement.connectedRuntimeGeneration()).toBe(client.connectedRuntimeGeneration());
        mocks.getClient.mockReturnValue(replacement);
      }
      if (scenario === 'abort') {
        const ids = getRunningAgentIds();
        expect(ids).toHaveLength(1);
        await stopAgentAndDescendants(ids[0]);
      }
      const failFirst = scenario === 'failure';
      const releaseFirst = failFirst || scenario === 'late catalog';
      if (releaseFirst) {
        wire.protectLocalDiagnostics.mockClear();
        if (failFirst) wire.error(target, -32000);
        else wire.reply(target, installed);
        await send;
      }
      wire.reply(first, installed);
      await refresh;
      if (scenario === 'same' || scenario === 'failed after catalog') await f.observe();
      const afterCatalog = [...wire.preparations];
      if (scenario === 'abort after catalog') {
        const ids = getRunningAgentIds();
        expect(ids).toHaveLength(1);
        await stopAgentAndDescendants(ids[0]);
        await f.observe();
      }
      if (!releaseFirst) {
        wire.protectLocalDiagnostics.mockClear();
        if (scenario === 'abort' || scenario === 'abort after catalog' || scenario === 'failed after catalog') wire.error(target, -32800);
        else wire.reply(target, installed);
      }
      const refused = ['abort', 'abort after catalog', 'failure', 'failed after catalog', 'replacement', 'disconnect'].includes(scenario);
      expect(await send).toContain(refused ? 'event: error' : 'event: turn');
      expect(wire.methods.filter(m => /^(thread|turn|account)\/|interpreter\/local\/(acquire|cancel)/.test(m)))
        .toEqual(refused ? [] : ['thread/start', 'turn/start']);
      expect(wire.turnVerified).toBe(!refused);
      expect(wire.lists).toHaveLength(['changed', 'reselected', 'abort after catalog'].includes(scenario) ? 4 : 3);
      const ordinary = ['reselected', 'peer', 'other mode', 'other harness', 'abort', 'failure', 'late catalog'].includes(scenario);
      expect(afterCatalog).toEqual([...initial, ...(ordinary ? [hint]
        : scenario === 'changed' ? [{ model: second.id }] : [])]);
      expect(wire.preparations).toEqual(scenario === 'abort after catalog' ? [...initial, hint] : afterCatalog);
      if (scenario === 'failed after catalog' || scenario === 'same') {
        await f.observe();
        expect(wire.lists).toHaveLength(4);
        expect(wire.preparations).toEqual([...initial, hint]);
      }
    } finally { f.close(); }
  });
