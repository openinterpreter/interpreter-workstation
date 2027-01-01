import { afterEach, describe, expect, test } from 'bun:test';
import type { RequestOptions } from 'node:http';
import type { AppUpdater } from 'electron-updater';
import { createClient } from 'electron-updater/out/providerFactory';
import type { ProviderPlatform, ProviderRuntimeOptions } from 'electron-updater/out/providers/Provider';
import official from '../../distribution/product.official.json';
import {
  distributionProductConfig,
  hasUpdateFeed,
  resolveUpdateFeed,
  type DistributionProductConfig,
} from '../../shared/productConfig';

type Updates = DistributionProductConfig['updates'];
const base = 'https://downloads.openinterpreter.com/releases/';
const storage: Updates = {
  provider: 's3', bucket: 'example', endpoint: 'https://storage.invalid',
  path: 'stable', internalPath: 'review', region: 'example-region', acl: '',
};
const publicUpdates = {
  ...storage,
  // Only this intercepted transport exercises the proposed public channel.
  provider: 'generic',
  url: official.distribution.updates.url,
} as Updates;

// Exercise the pinned provider's URL, header and checksum handling. No Electron
// instance, on-disk updater configuration, network transport or download.
function offlineClient(platform: ProviderPlatform, channel: string | null = null, updates = publicUpdates) {
  const feed = resolveUpdateFeed(updates, false);
  if (!feed) throw new Error('Expected a configured feed');
  const requests: RequestOptions[] = [];
  const executor = {
    async request(options: RequestOptions) {
      requests.push(options);
      throw new Error('offline');
    },
  };
  const client = createClient(feed, { channel, isAddNoCacheQuery: true } as unknown as AppUpdater, {
    platform, executor: executor as unknown as ProviderRuntimeOptions['executor'],
    isUseMultipleRangeRequest: true,
  });
  return { client, requests };
}

describe('Workstation update address', () => {
  const previousArch = process.env.TEST_UPDATER_ARCH;
  afterEach(() => {
    if (previousArch === undefined) delete process.env.TEST_UPDATER_ARCH;
    else process.env.TEST_UPDATER_ARCH = previousArch;
  });

  for (const [platform, manifest, artifact] of [
    ['win32', 'latest.yml', 'Interpreter-win-x64-1.2.3.exe'],
    ['darwin', 'latest-mac.yml', 'Interpreter-mac-arm64-1.2.3.zip'],
    ['darwin', 'latest-mac.yml', 'Interpreter-mac-x64-1.2.3.zip'],
    ['linux', 'latest-linux.yml', 'Interpreter-linux-x86_64-1.2.3.AppImage'],
  ] as const) {
    test(`${manifest} and ${artifact} stay on the official base when offline`, async () => {
      if (platform === 'linux') process.env.TEST_UPDATER_ARCH = 'x64';
      const { client, requests } = offlineClient(platform);
      const headers = { 'x-user-staging-id': 'synthetic', 'x-example': 'preserved' };
      client.setRequestHeaders(headers);
      await expect(client.getLatestVersion()).rejects.toThrow('offline');
      expect(requests).toHaveLength(1);
      const [request] = requests;
      expect(request.protocol).toBe('https:');
      expect(request.hostname).toBe('downloads.openinterpreter.com');
      expect(request.path?.split('?')[0]).toBe('/releases/' + manifest);
      expect(request.path).toContain('?noCache=');
      expect(request.headers).toEqual(headers);
      expect(client.fileExtraDownloadHeaders).toBeNull();
      expect(client.isUseMultipleRangeRequest).toBe(false);

      const file = { url: artifact, sha512: 'synthetic-digest' };
      const [resolved] = client.resolveFiles({ files: [file] });
      expect(resolved.url.href).toBe(base + artifact);
      expect(resolved.info.sha512).toBe(file.sha512);
      const maps = await client.getBlockMapFiles(resolved.url, '1.2.2', '1.2.3');
      expect(maps.map(url => url.href)).toEqual([
        base + artifact.replace('1.2.3', '1.2.2') + '.blockmap',
        base + artifact + '.blockmap',
      ]);
      expect(() => client.resolveFiles({ files: [{ url: artifact }] })).toThrow('checksum');
    });
  }

  test('keeps explicit channel selection and adds no public request headers', async () => {
    const { client, requests } = offlineClient('darwin', 'preview');
    await expect(client.getLatestVersion()).rejects.toThrow('offline');
    expect(requests[0].path?.split('?')[0]).toBe('/releases/preview-mac.yml');
    expect(requests[0].headers).toBeUndefined();
  });

  test('uses the separate internal path and preserves explicit local S3 profiles', async () => {
    expect(resolveUpdateFeed(publicUpdates, true)).toEqual({
      provider: 's3', bucket: storage.bucket, region: storage.region,
      endpoint: storage.endpoint, path: storage.internalPath, acl: undefined,
    });
    const local = { ...storage, endpoint: 'http://127.0.0.1:8123', url: base };
    const { client, requests } = offlineClient('win32', null, local);
    await expect(client.getLatestVersion()).rejects.toThrow('offline');
    expect(requests[0].hostname).toBe('127.0.0.1');
    expect(requests[0].port).toBe('8123');
    expect(requests[0].path?.split('?')[0]).toBe('/example/stable/latest.yml');
  });

  test('official updates stay disabled on both channels with the new address staged', () => {
    const updates = official.distribution.updates as Updates;
    expect(updates.url).toBe(base);
    expect(updates.provider).toBe('none');
    expect(resolveUpdateFeed(updates, false)).toBeNull();
    expect(resolveUpdateFeed(updates, true)).toBeNull();
  });

  test('community and disabled or incomplete profiles cannot start an update', () => {
    expect(resolveUpdateFeed(distributionProductConfig.updates, false)).toBeNull();
    expect(resolveUpdateFeed({ ...publicUpdates, provider: 'none' }, false)).toBeNull();
    expect(resolveUpdateFeed({ ...storage, endpoint: '' }, false)).toBeNull();
    expect(resolveUpdateFeed({ ...storage, endpoint: 'invalid' }, false)).toBeNull();
    expect(resolveUpdateFeed({ ...publicUpdates, internalPath: '' }, true)).toBeNull();
  });

  test('availability follows the selected channel independently of the other path', () => {
    const original = distributionProductConfig.updates;
    try {
      distributionProductConfig.updates = { ...publicUpdates, internalPath: '' };
      expect(hasUpdateFeed()).toBe(true);
      expect(hasUpdateFeed(true)).toBe(false);

      distributionProductConfig.updates = { ...publicUpdates, url: undefined, path: '' };
      expect(hasUpdateFeed()).toBe(false);
      expect(hasUpdateFeed(true)).toBe(true);
    } finally {
      distributionProductConfig.updates = original;
    }
  });

  test('a missing or invalid public URL never falls through to a populated S3 profile', () => {
    for (const url of [undefined, '', 'bad address', 'http://example.invalid/', 'file:///tmp/',
      'https://name@example.invalid/', base + '?extra', base + '#extra']) {
      expect(resolveUpdateFeed({ ...publicUpdates, url }, false)).toBeNull();
    }
  });
});
