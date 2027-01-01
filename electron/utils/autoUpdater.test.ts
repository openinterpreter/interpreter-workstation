import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import official from '../../distribution/product.official.json';
import { distributionProductConfig, resolveUpdateFeed } from '../../shared/productConfig';
import * as errors from './transientNetworkErrors';
import * as checks from './updateCheck';

// Each simulated app gets its own module state, clock and console. Never load
// Electron, start a real timer, read packaged configuration or open a socket.
const source = ts.transpileModule(readFileSync(path.join(import.meta.dir, '../autoUpdater.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const canary = 'synthetic-private-detail';
const feed = {
  ...distributionProductConfig.updates, provider: 'generic' as const,
  url: `https://${canary}.invalid/releases/`, endpoint: 'https://internal.invalid',
  bucket: 'example', internalPath: 'review', region: 'local',
};

function fixture(internal = false) {
  const product = { updates: { ...feed } as typeof distributionProductConfig.updates };
  const timers = new Set<() => void>();
  const messages: { channel: string; message?: string; version?: string }[] = [];
  const notices: string[] = [];
  const logs: string[] = [];
  const record = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  const calls = { office: 0, access: 0, setup: 0, checks: 0, installs: 0 };
  const fail = { access: false, setup: false };
  const updater = Object.assign(new EventEmitter(), {
    channel: 'preview', requestHeaders: { 'x-example': canary }, allowDowngrade: false,
    logger: { error: record }, autoDownload: false, autoInstallOnAppQuit: true,
    setFeedURL(options: unknown) {
      calls.setup++;
      if (fail.setup) throw new Error(canary);
      this.feed = options;
    },
    feed: undefined as unknown,
    async checkForUpdates(): Promise<checks.UpdateCheckResult | null> {
      calls.checks++;
      if (!this.feed) throw new Error('unexpected packaged provider');
      return { isUpdateAvailable: false };
    },
    quitAndInstall() { calls.installs++; },
  });
  // Model the pinned updater's own error listener, which uses its logger.
  updater.on('error', error => updater.logger?.error(error));
  const app = { isPackaged: true, getName: () => 'Example', getPath: () => internal ? 'Example Internal' : 'Example' };
  const env = { NODE_ENV: 'production' };
  const imports: Record<string, unknown> = {
    'electron-updater': { get autoUpdater() {
      calls.access++;
      if (fail.access) throw new Error(canary);
      return updater;
    } },
    electron: {
      app,
      BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: {
        send: (channel: string, payload: object) => messages.push({ channel, ...payload }),
      } }] },
      Notification: class {
        constructor(private options: { body: string }) {}
        show() { notices.push(this.options.body); }
      },
    },
    'node:path': path, child_process: {}, './utils/macUpdateInstall': {},
    './services/office-extension': { checkForOoEditorsUpdate: async () => { calls.office++; } },
    './ipc/registry': { IPC_CHANNELS: {
      APP_UPDATE_CHECKING: 'checking', APP_UPDATE_ERROR: 'error',
      APP_UPDATE_READY: 'ready', APP_UPDATE_UP_TO_DATE: 'current',
    } },
    './utils/updateCheck': checks, './utils/transientNetworkErrors': errors,
    '../shared/productConfig': { distributionProductConfig: product, resolveUpdateFeed },
  };
  const api = {} as typeof import('../autoUpdater');
  runInNewContext(source, {
    exports: api, Error, process: { env, platform: 'win32' }, console: { log: record, warn: record, error: record },
    require(name: string) {
      if (!Object.hasOwn(imports, name)) throw new Error('Unexpected dependency');
      return imports[name];
    },
    setInterval(fn: () => void, delay: number) {
      expect(delay).toBe(30 * 60 * 1000);
      timers.add(fn);
      return fn;
    },
    clearInterval: (fn: () => void) => timers.delete(fn),
  });
  const assertPrivate = () => expect(JSON.stringify({ logs, messages, notices }).includes(canary)).toBe(false);
  return { api, app, env, product, updater, calls, fail, timers, notices, logs, messages, assertPrivate };
}

test('an inactive official build explains manual checks across restarts and only schedules Office', async () => {
  for (const internal of [false, true]) {
    for (let launch = 0; launch < 2; launch++) {
      const { api, product, calls, timers, messages } = fixture(internal);
      product.updates = { ...official.distribution.updates } as typeof product.updates;
      api.initAutoUpdater();
      for (const tick of timers) tick();
      expect(await api.checkForUpdatesManually()).toBe(false);
      expect(messages).toEqual([{ channel: 'error', message: 'Automatic updates are unavailable for this configuration.' }]);
      expect(calls).toEqual({ office: 2, access: 0, setup: 0, checks: 0, installs: 0 });
      expect(timers.size).toBe(1);
    }
  }
});

test('only a successful provider setup arms checks, with one independent Office timer', async () => {
  const { api, product, calls, fail, timers, updater, messages, assertPrivate } = fixture();
  expect(await api.checkForUpdatesManually()).toBe(false);
  product.updates.url = 'invalid';
  api.initAutoUpdater();
  expect(calls.access).toBe(0);
  product.updates.url = feed.url;
  fail.access = true;
  api.initAutoUpdater();
  expect(calls.access).toBe(1);
  expect(await api.checkForUpdatesManually()).toBe(false);
  fail.access = false;
  fail.setup = true;
  api.initAutoUpdater();
  expect(calls.setup).toBe(1);
  expect(await api.checkForUpdatesManually()).toBe(false);
  expect(messages.at(-1)?.message).toContain('configuration');
  expect(timers.size).toBe(1);
  expect(calls.checks).toBe(0);
  expect(calls.office).toBe(1);

  fail.setup = false;
  api.initAutoUpdater();
  expect(updater.feed).toEqual({ provider: 'generic', url: feed.url, useMultipleRangeRequest: false });
  expect(updater.channel).toBe('preview');
  expect(updater.requestHeaders['x-example'] === canary).toBe(true);
  expect(updater.allowDowngrade).toBe(false);
  expect(updater.autoInstallOnAppQuit).toBe(false);
  expect(updater.autoDownload).toBe(true);
  expect(timers.size).toBe(2);
  expect(await api.checkForUpdatesManually()).toBe(true);
  expect(messages.slice(-2).map(m => m.channel)).toEqual(['checking', 'current']);
  for (const tick of timers) tick();
  expect(calls.checks).toBe(3);
  expect(calls.office).toBe(2);
  expect(api.installDownloadedUpdate()).toBe(false);
  assertPrivate();
});

test('dev and test never construct the updater and only dev checks Office', () => {
  const { api, app, env, calls, timers } = fixture();
  env.NODE_ENV = 'test';
  api.initAutoUpdater();
  expect(timers.size).toBe(0);
  env.NODE_ENV = 'development';
  app.isPackaged = false;
  api.initAutoUpdater();
  api.initAutoUpdater();
  expect(calls.office).toBe(1);
  expect(timers.size).toBe(1);
  expect(calls.access).toBe(0);
});

for (const replacement of ['disabled', 'invalid', 'throwing', 'valid', 'unchanged']) {
  test(`retiring a provider requires restart even when replacement is ${replacement}`, async () => {
    const { api, updater, product, fail, timers, calls, messages, notices, assertPrivate } = fixture();
    let unrelated = 0;
    updater.on('update-downloaded', () => unrelated++);
    api.initAutoUpdater();
    const [office, scheduled] = [...timers];
    const late = updater.listeners('update-downloaded').at(-1)!;
    const info = { version: '1.2.3+' + canary };
    updater.emit('update-available', info);
    updater.emit('update-downloaded', info);
    expect(notices).toHaveLength(1);
    expect(messages.at(-1)?.version).toBe('1.2.3');
    if (replacement === 'disabled') product.updates.provider = 'none';
    if (replacement === 'invalid') product.updates.url = 'invalid';
    if (replacement === 'valid') product.updates.url = 'https://other.invalid/';
    if (replacement === 'throwing') fail.setup = true;
    api.initAutoUpdater();
    api.initAutoUpdater();
    expect([...timers]).toEqual([office]);
    expect(updater.autoDownload).toBe(false);
    expect(calls.setup).toBe(1);
    expect(updater.listenerCount('update-downloaded')).toBe(1);
    expect(updater.listenerCount('update-available')).toBe(0);
    expect(await api.checkForUpdatesManually()).toBe(false);
    expect(messages.at(-1)?.message).toContain('Restart');
    const count = messages.length;
    scheduled();
    office();
    late(info);
    updater.emit('update-available', info);
    updater.emit('update-downloaded', info);
    updater.emit('error', new Error(canary));
    expect(api.installDownloadedUpdate()).toBe(false);
    expect(calls.installs).toBe(0);
    expect(calls.checks).toBe(1);
    expect(calls.office).toBe(2);
    expect(unrelated).toBe(2);
    expect(notices).toHaveLength(1);
    expect(messages).toHaveLength(count);
    assertPrivate();
  });
}

for (const outcome of ['resolve', 'reject']) {
  test(`late manual ${outcome} and unrelated events cannot complete a retired request`, async () => {
    const { api, updater, product, calls, messages, assertPrivate } = fixture(true);
    product.updates.url = 'invalid';
    api.initAutoUpdater();
    expect(updater.feed).toMatchObject({ provider: 's3', path: 'review' });
    expect(calls.checks).toBe(1);
    const pending = Promise.withResolvers<checks.UpdateCheckResult>();
    updater.checkForUpdates = () => pending.promise;
    const manual = api.checkForUpdatesManually();
    updater.emit('update-not-available', {});
    updater.emit('error', new Error(canary));
    expect(await api.checkForUpdatesManually()).toBe(false);
    expect(messages.map(m => m.channel)).toEqual(['checking']);
    api.initAutoUpdater();
    expect(messages.at(-1)?.message).toContain('Restart');
    const count = messages.length;
    if (outcome === 'reject') pending.reject(new Error(canary));
    else pending.resolve({ isUpdateAvailable: false });
    expect(await manual).toBe(false);
    expect(messages).toHaveLength(count);
    assertPrivate();
  });
}

test('scheduled, manual and download errors only expose fixed categories', async () => {
  const { api, updater, messages, logs, assertPrivate } = fixture();
  updater.checkForUpdates = async () => {
    const error = new Error(canary);
    updater.emit('error', error);
    throw error;
  };
  api.initAutoUpdater();
  await Promise.resolve();
  expect(messages).toHaveLength(0);
  expect(logs.length).toBeGreaterThan(0);
  for (const [prefix, category] of [
    ['ENOSPC: ', 'disk space'], ['net::ERR_FAILED ', 'network'], ['HTTP 404 ', 'server'], ['', 'try again'],
  ]) {
    updater.checkForUpdates = async () => {
      const error = new Error(prefix + canary);
      updater.emit('error', error);
      throw error;
    };
    expect(await api.checkForUpdatesManually()).toBe(false);
    expect(messages.at(-1)?.message?.toLowerCase()).toContain(category);
  }
  updater.checkForUpdates = async () => null;
  expect(await api.checkForUpdatesManually()).toBe(false);
  expect(messages.at(-1)?.message).toContain('configuration');
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true, downloadPromise: Promise.reject(new Error(canary)) });
  expect(await api.checkForUpdatesManually()).toBe(true);
  expect(messages.at(-1)?.channel).toBe('error');
  assertPrivate();
});

test('partial listener setup is rolled back and late errors always have a safe handler', async () => {
  const { api, updater, timers, calls, assertPrivate } = fixture();
  const original = updater.on.bind(updater);
  updater.on = (name, callback) => {
    if (name === 'update-downloaded') throw new Error(canary);
    return original(name, callback);
  };
  api.initAutoUpdater();
  expect(timers.size).toBe(1);
  expect(updater.listenerCount('update-available')).toBe(0);
  expect(await api.checkForUpdatesManually()).toBe(false);
  expect(calls.checks).toBe(0);
  updater.emit('error', new Error(canary));
  updater.on = original;
  api.initAutoUpdater();
  expect(calls.checks).toBe(1);
  expect(updater.listenerCount('error')).toBe(2);
  assertPrivate();
});

test('a detached download can finish after retirement without notifying or restoring readiness', async () => {
  const { api, updater, messages, assertPrivate } = fixture();
  const download = Promise.withResolvers<void>();
  api.initAutoUpdater();
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true, downloadPromise: download.promise });
  expect(await api.checkForUpdatesManually()).toBe(true);
  api.initAutoUpdater();
  const count = messages.length;
  download.reject(new Error(canary));
  await Promise.resolve();
  updater.emit('update-downloaded', { version: '1.0.1' });
  expect(messages).toHaveLength(count);
  expect(api.installDownloadedUpdate()).toBe(false);
  assertPrivate();
});
