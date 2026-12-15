import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { isTransientDownloadFailure, retryTransientDownload } from './retry-transient-download.mjs';

test('retry transport 502/503/504 but not assertions or auth failures', async () => {
  for (const text of ['HTTPError: Response code 504 (Gateway Time-out)',
    'curl: (22) The requested URL returned error: 503', 'Response code 502']) {
    assert.equal(isTransientDownloadFailure(text), true);
  }
  for (const text of ['Assertion failed: expected 504', 'Response code 401',
    'curl: (6) DNS resolution failed', 'test failed']) {
    assert.equal(isTransientDownloadFailure(text), false);
  }
  let calls = 0;
  const result = await retryTransientDownload('fixture', [], { delay: async () => {}, execute: async () => {
    calls++;
    return calls === 1 ? { code: 22, tail: 'curl: (22) The requested URL returned error: 504' }
      : { code: 0, tail: '' };
  } });
  assert.equal(result, 0);
  assert.equal(calls, 2);
  calls = 0;
  assert.equal(await retryTransientDownload('fixture', [], { execute: async () => {
    calls++;
    return { code: 17, tail: 'test assertion failed' };
  } }), 17);
  assert.equal(calls, 1);
  calls = 0;
  assert.equal(await retryTransientDownload('fixture', [], { delay: async () => {}, execute: async () => {
    calls++;
    return { code: 22, tail: 'Response code 504' };
  } }), 22);
  assert.equal(calls, 3);
});

test('retry a terminated Electron response body only on the Undici socket path', async () => {
  const script = 'node_modules/electron/install.js';
  const diagnostic = [
    'TypeError: terminated',
    '    at Fetch.onAborted (node:internal/deps/undici/undici:11322:53)',
    '    at Fetch.emit (node:events:531:35)',
    '    at TLSSocket.<anonymous> (node:internal/deps/undici/undici:6433:16)',
  ].join('\n');
  async function run(file, result, successOn = Infinity) {
    let calls = 0;
    const waits = [];
    const caches = [];
    const code = await retryTransientDownload(file, [], {
      delay: async ms => { waits.push(ms); },
      execute: async (entry, args, env) => {
        assert.equal(entry, file);
        assert.deepEqual(args, []);
        if (calls === 0 || entry !== script) {
          assert.ok(env === process.env);
        } else {
          assert.ok(env !== process.env);
          assert.ok(env.electron_config_cache && env.electron_config_cache !== process.env.electron_config_cache);
          assert.deepEqual(readdirSync(env.electron_config_cache), []);
          assert.ok(!caches.includes(env.electron_config_cache));
          caches.push(env.electron_config_cache);
          assert.equal(env.electron_use_remote_checksums, process.env.electron_use_remote_checksums);
        }
        return ++calls === successOn ? { code: 0 } : result;
      },
    });
    assert.ok(caches.every(cache => !existsSync(cache)));
    return { calls, waits, code };
  }
  const failure = { code: 1, tail: diagnostic };
  assert.deepEqual(await run(script, failure, 2), { calls: 2, waits: [2000], code: 0 });
  assert.deepEqual(await run(script, failure), { calls: 3, waits: [2000, 4000], code: 1 });
  const once = { calls: 1, waits: [], code: 1 };
  assert.deepEqual(await run('scripts/download-pdfcpu.mjs', failure), once);
  assert.deepEqual(await run('scripts/download-pdfcpu.mjs', { code: 22, tail: 'Response code 502' }, 2),
    { calls: 2, waits: [2000], code: 0 });
  assert.deepEqual(await run(script, { ...failure, signal: 'SIGTERM' }), once);
  assert.deepEqual(await run(script, { ...failure, code: 17 }), { ...once, code: 17 });
  for (const tail of [
    'TypeError: terminated', diagnostic.replace('Fetch.onAborted', 'Fetch.fetch'),
    diagnostic.replace('TLSSocket', 'Socket'), 'Response code 403\n' + diagnostic,
    diagnostic + '\nError: checksum mismatch', 'AssertionError: terminated',
  ]) {
    assert.deepEqual(await run(script, { code: 1, tail }), once);
  }
});
