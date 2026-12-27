import { expect, mock, spyOn, test } from 'bun:test';
import { distributionProductConfig } from '../../shared/productConfig';

test('manual and scheduled checks require the configured provider, even after failure', async () => {
  const calls: unknown[] = [];
  let failSetup = true;
  const updater = {
    setFeedURL(options: unknown) {
      if (failSetup) throw new Error('synthetic provider failure');
      calls.push(options);
    },
    on() {},
    async checkForUpdates() {
      calls.push('check');
      throw new Error('offline');
    },
    channel: 'preview',
    requestHeaders: { 'x-example': 'preserved' },
    allowDowngrade: false,
  };
  mock.module('electron-updater', () => ({ autoUpdater: updater }));
  mock.module('electron', () => ({
    app: { isPackaged: true, getName: () => 'Example', getPath: () => 'example', getVersion: () => '1.2.3' },
    BrowserWindow: { getAllWindows: () => [] },
    Notification: class {},
  }));
  mock.module('../services/office-extension', () => ({ checkForOoEditorsUpdate: async () => {} }));

  const originalUpdates = distributionProductConfig.updates;
  const originalEnv = process.env.NODE_ENV;
  const timer = spyOn(globalThis, 'setInterval').mockImplementation(() => 0);
  try {
    process.env.NODE_ENV = 'production';
    const { initAutoUpdater, checkForUpdatesManually, installDownloadedUpdate } = await import('../autoUpdater');
    distributionProductConfig.updates = { ...originalUpdates, provider: 'generic', url: 'invalid' };
    expect(await checkForUpdatesManually()).toBe(false);
    initAutoUpdater();
    expect(await checkForUpdatesManually()).toBe(false);
    expect(calls).toEqual([]);

    const url = 'https://example.invalid/releases/';
    distributionProductConfig.updates = { ...originalUpdates, provider: 'generic', url };
    const timerCount = timer.mock.calls.length;
    expect(() => initAutoUpdater()).not.toThrow();
    // The document engine has its own timer even if app update setup fails.
    expect(timer.mock.calls.length).toBe(timerCount + 1);
    expect(await checkForUpdatesManually()).toBe(false);
    expect(calls).toEqual([]);

    failSetup = false;
    initAutoUpdater();
    expect(await checkForUpdatesManually()).toBe(false);
    // Only a configured provider should arm the periodic app check.
    const scheduledCheck = timer.mock.calls.at(-1)?.[0];
    if (typeof scheduledCheck !== 'function') throw new Error('Missing periodic check');
    scheduledCheck();
    expect(calls).toEqual([{ provider: 'generic', url, useMultipleRangeRequest: false }, 'check', 'check', 'check']);
    expect(updater.channel).toBe('preview');
    expect(updater.requestHeaders).toEqual({ 'x-example': 'preserved' });
    expect(updater.allowDowngrade).toBe(false);
    expect(installDownloadedUpdate()).toBe(false);
  } finally {
    timer.mockRestore();
    distributionProductConfig.updates = originalUpdates;
    if (originalEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnv;
  }
});
