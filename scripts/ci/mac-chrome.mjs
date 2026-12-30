// Shows whether the installed Google Chrome on this Mac accepts an extension
// from a folder and starts the extension's own helper program. The browser
// profile, the extension and the helper are made here and thrown away.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const [chrome, ...extra] = process.argv.slice(2);
const root = mkdtempSync(path.join(tmpdir(), 'chrome-check-'));
const profile = path.join(root, 'profile');
const extension = path.join(root, 'extension');
const hosts = path.join(profile, 'NativeMessagingHosts');
const helper = path.join(root, 'helper.sh');
const seen = path.join(root, 'seen.txt');
mkdirSync(hosts, { recursive: true });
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

const browser = spawn(
  chrome,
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

function send(method, params = {}, sessionId) {
  const id = ++last;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method}: no answer`)), 30_000);
    waiting.set(id, (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(`${method}: ${message.error.message}`));
      else resolve(message.result);
    });
    browser.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  });
}

let failed = false;
try {
  console.log('browser', (await send('Browser.getVersion')).product, process.arch);
  const { id } = await send('Extensions.loadUnpacked', { path: extension });
  console.log('extension loaded', id);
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
  let worker;
  for (let i = 0; i < 40 && !worker; i++) {
    const { targetInfos } = await send('Target.getTargets');
    worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(id));
    if (!worker) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!worker) throw new Error('The extension did not start');
  const { sessionId } = await send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  const { result, exceptionDetails } = await send(
    'Runtime.evaluate',
    {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const tab = await chrome.tabs.create({ url: 'data:text/html,<title>before</title>' });
        while ((await chrome.tabs.get(tab.id)).status !== 'complete') await new Promise((next) => setTimeout(next, 100));
        await chrome.debugger.attach({ tabId: tab.id }, '1.3');
        await chrome.debugger.sendCommand({ tabId: tab.id }, 'Runtime.evaluate', { expression: 'document.title = "after"' });
        const title = await chrome.debugger.sendCommand({ tabId: tab.id }, 'Runtime.evaluate', { expression: 'document.title' });
        const tabs = (await chrome.tabs.query({})).length;
        const answer = await chrome.runtime.sendNativeMessage('com.interpreter.check', {});
        return { tabs, title: title.result.value, answer };
      })()`,
    },
    sessionId,
  );
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? 'The extension failed');
  console.log('extension result', JSON.stringify(result.value));
  if (result.value.title !== 'after' || result.value.answer?.ok !== true) throw new Error('Unexpected result');
  console.log('PASS');
} catch (error) {
  failed = true;
  console.log('NOT PASSED', error.message);
} finally {
  if (existsSync(seen)) console.log('helper started by', readFileSync(seen, 'utf8').trim());
  const ended = new Promise((resolve) => browser.once('exit', resolve));
  if (browser.exitCode === null) browser.kill();
  await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  if (browser.exitCode === null && browser.signalCode === null) browser.kill('SIGKILL');
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // The runner is thrown away after this job.
  }
}
process.exit(failed ? 1 : 0);
