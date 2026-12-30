// Starts a Chrome with an empty profile and loads an extension from a folder.
// Run by itself it shows whether the installed Google Chrome accepts that, and
// whether it starts the extension's own helper program. Everything is made here
// and thrown away.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function openChrome(program, extra = []) {
  const profile = mkdtempSync(path.join(tmpdir(), 'chrome-check-'));
  const browser = spawn(
    program,
    [
      `--user-data-dir=${profile}`,
      '--remote-debugging-pipe',
      '--enable-unsafe-extension-debugging',
      '--no-first-run',
      '--no-default-browser-check',
      '--use-mock-keychain',
      ...extra,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  );
  browser.on('error', () => {});
  const waiting = new Map();
  let buffer = '';
  let last = 0;
  browser.stdio[3].on('error', () => {});
  browser.stdio[4].on('data', (chunk) => {
    buffer += chunk;
    const parts = buffer.split('\0');
    buffer = parts.pop();
    for (const part of parts) {
      const message = JSON.parse(part);
      waiting.get(message.id)?.(message);
    }
  });
  const send = (method, params = {}, sessionId) => {
    const id = ++last;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method}: no answer`)), 30_000);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        waiting.delete(id);
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result);
      });
      browser.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  };
  const worker = async (id) => {
    for (let i = 0; i < 40; i++) {
      const { targetInfos } = await send('Target.getTargets');
      const found = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(id));
      if (found) return found.targetId;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('The extension did not start');
  };
  return {
    profile,
    version: async () => (await send('Browser.getVersion')).product,
    load: async (folder) => (await send('Extensions.loadUnpacked', { path: folder })).id,
    open: (url) => send('Target.createTarget', { url }),
    // Runs in the extension's own worker.
    async evaluate(id, expression) {
      const { sessionId } = await send('Target.attachToTarget', { targetId: await worker(id), flatten: true });
      const { result, exceptionDetails } = await send(
        'Runtime.evaluate',
        { awaitPromise: true, returnByValue: true, expression },
        sessionId,
      );
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? 'The extension failed');
      return result.value;
    },
    async close() {
      const ended = new Promise((resolve) => browser.once('exit', resolve));
      if (browser.exitCode === null && browser.signalCode === null) {
        browser.kill();
        await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 10_000))]);
      }
      if (browser.exitCode === null && browser.signalCode === null) browser.kill('SIGKILL');
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
      } catch {
        // The runner is thrown away after this job.
      }
    },
  };
}

async function probe(program, extra) {
  const root = mkdtempSync(path.join(tmpdir(), 'chrome-probe-'));
  const extension = path.join(root, 'extension');
  const helper = path.join(root, 'helper.sh');
  const seen = path.join(root, 'seen.txt');
  mkdirSync(extension);
  writeFileSync(
    path.join(extension, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'Check',
      version: '1.0',
      permissions: ['nativeMessaging', 'tabs', 'debugger'],
      background: { service_worker: 'worker.js' },
    }),
  );
  writeFileSync(path.join(extension, 'worker.js'), '');
  // Reads nothing, answers {"ok":true} and notes which program started it.
  writeFileSync(
    helper,
    `#!/bin/bash\n/bin/ps -o comm= -p $PPID > '${seen}'\nprintf '\\x0b\\x00\\x00\\x00{"ok":true}'\nsleep 1\n`,
  );
  chmodSync(helper, 0o755);
  const chrome = await openChrome(program, extra);
  try {
    console.log('browser', await chrome.version(), process.arch);
    const id = await chrome.load(extension);
    console.log('extension loaded', id);
    const hosts = path.join(chrome.profile, 'NativeMessagingHosts');
    mkdirSync(hosts, { recursive: true });
    writeFileSync(
      path.join(hosts, 'com.interpreter.check.json'),
      JSON.stringify({
        name: 'com.interpreter.check',
        description: 'Check',
        path: helper,
        type: 'stdio',
        allowed_origins: [`chrome-extension://${id}/`],
      }),
    );
    const result = await chrome.evaluate(
      id,
      `(async () => {
        const tab = await chrome.tabs.create({ url: 'data:text/html,<title>before</title>' });
        while ((await chrome.tabs.get(tab.id)).status !== 'complete') await new Promise((next) => setTimeout(next, 100));
        await chrome.debugger.attach({ tabId: tab.id }, '1.3');
        await chrome.debugger.sendCommand({ tabId: tab.id }, 'Runtime.evaluate', { expression: 'document.title = "after"' });
        const title = await chrome.debugger.sendCommand({ tabId: tab.id }, 'Runtime.evaluate', { expression: 'document.title' });
        const tabs = (await chrome.tabs.query({})).length;
        const answer = await chrome.runtime.sendNativeMessage('com.interpreter.check', {});
        return { tabs, title: title.result.value, answer };
      })()`,
    );
    console.log('extension result', JSON.stringify(result));
    if (result.title !== 'after' || result.answer?.ok !== true) throw new Error('Unexpected result');
    console.log('PASS');
  } finally {
    if (existsSync(seen)) console.log('helper started by', readFileSync(seen, 'utf8').trim());
    await chrome.close();
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [program, ...extra] = process.argv.slice(2);
  try {
    await probe(program, extra);
  } catch (error) {
    console.log('NOT PASSED', error.message);
    process.exitCode = 1;
  }
}
