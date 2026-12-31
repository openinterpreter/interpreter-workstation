// Stock packaged application only. Run on an ephemeral, single-user Mac.
// The only publishable results are status.json and a checked app-window PNG.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { get } from 'node:https';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { openChrome } from './mac-chrome.mjs';

const VERSION = process.env.MAC_APP_VERSION;
const ENGINE = 'codex-resources/llama.cpp/llama-server';
// Local provider in OI codex-rs/provider-catalog/provider_catalog.json.
// Use the application cache layout and the same HTTPS redirect set as gguf-cache.
const REPO = 'unsloth/Qwen3.5-2B-GGUF';
const MODEL = REPO + ':Q4_K_M';
const FILE = 'Qwen3.5-2B-Q4_K_M.gguf';
const REV = 'f6d5376be1edb4d416d56da11e5397a961aca8ae';
const ORIGIN = 'https://huggingface.co/' + REPO + '/resolve/' + REV + '/' + FILE;
const SIZE = 1280835840;
const SHA = 'aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223';
const CDN = new Set(['cas-bridge.xethub.hf.co', 'cdn-lfs.hf.co', 'cdn-lfs.huggingface.co',
  'us.gcp.cdn.hf.co', 'us.aws.cdn.hf.co', 'cdn-lfs-us-1.hf.co', 'cdn-lfs-eu-1.hf.co']);

function check(ok) {
  if (!ok) throw new Error('Smoke check failed');
}

async function bounded(ms, work) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Deadline')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

function regular(file) {
  const st = fs.lstatSync(file);
  check(st.isFile() && st.size > 0 && fs.realpathSync(file) === file);
  return st;
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function archive(zip, arch, expected) {
  const name = 'Interpreter-mac-' + arch + '-' + VERSION + '.zip';
  check(['arm64', 'x64'].includes(arch) && basename(zip) === name && /^[a-f0-9]{64}$/.test(expected));
  const sums = join(dirname(zip), 'SHA256SUMS');
  check(regular(sums).size < 4096);
  const line = expected + '  ' + name;
  check([line, line + '\n', line + '\r\n'].includes(fs.readFileSync(sums, 'utf8')));
  const size = regular(zip).size;
  check(await digest(zip) === expected);
  return size;
}

function verifiedModel(size, digest) {
  check(size === SIZE && digest === SHA);
}

function redirect(location, from) {
  check(location);
  const u = new URL(location, from);
  check(u.protocol === 'https:' && CDN.has(u.hostname) && !u.username && !u.password && !u.port && !u.hash);
  return u;
}

async function download(home) {
  const dir = join(home, 'models/huggingface', REPO);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, FILE);
  const signal = AbortSignal.timeout(15 * 60_000);
  let url = new URL(ORIGIN);
  for (let hops = 0; hops <= 5; hops++) {
    const res = await new Promise((ok, fail) => {
      get(url, { signal, headers: { 'accept-encoding': 'identity' } }, ok).on('error', fail);
    });
    if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
      res.destroy();
      url = redirect(res.headers.location, url);
      continue;
    }
    if (res.statusCode !== 200 || (res.headers['content-length'] && Number(res.headers['content-length']) !== SIZE)) {
      res.destroy();
      throw new Error('Model unavailable');
    }
    let bytes = 0;
    const hash = createHash('sha256');
    await pipeline(res, async function* (chunks) {
      for await (const chunk of chunks) {
        bytes += chunk.length;
        check(bytes <= SIZE);
        hash.update(chunk);
        yield chunk;
      }
    }, fs.createWriteStream(file + '.partial', { flags: 'wx', mode: 0o600 }), { signal });
    verifiedModel(bytes, hash.digest('hex'));
    check(regular(file + '.partial').size === SIZE);
    fs.renameSync(file + '.partial', file);
    return;
  }
  throw new Error('Model redirects');
}

function system(bin, args, timeout = 10_000) {
  return execFileSync(bin, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 4 * 1024 * 1024 }).trim();
}

function executable(file, arch) {
  check(regular(file).mode & 0o111);
  fs.accessSync(file, fs.constants.X_OK);
  check(system('/usr/bin/lipo', ['-archs', file]) === (arch === 'arm64' ? 'arm64' : 'x86_64'));
}

function checkManifest(meta, arch) {
  check(/^0\.0\.\d+$/.test(meta.version) && meta.variant === 'open-interpreter' &&
    meta.target === (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-apple-darwin' &&
    meta.entrypoint === 'bin/interpreter' && meta.llamaServer === ENGINE &&
    /^[a-f0-9]{64}$/.test(meta.llamaServerSha256));
}

// Use the same main-process inspector API as Playwright's packaged Electron
// driver. No browser debug listener, preload, test mode or permission grant.
async function inspector(child) {
  const url = await new Promise((ok, fail) => {
    let tail = '';
    function parse(chunk) {
      tail += chunk.toString();
      const lines = tail.split('\n');
      tail = lines.pop().slice(-256);
      for (const line of lines) {
        const found = /^Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]{36})$/.exec(line.trim());
        if (found) {
          child.stderr.off('data', parse);
          child.stderr.resume();
          ok(found[1]);
          return;
        }
      }
    }
    child.stderr.on('data', parse);
    child.once('exit', () => fail(new Error('Exited')));
    child.once('error', fail);
  });
  const socket = new WebSocket(url);
  await new Promise((ok, fail) => {
    socket.onopen = ok;
    socket.onerror = fail;
    socket.onclose = fail;
  });
  let id = 0;
  const pending = new Map();
  socket.onclose = socket.onerror = () => {
    for (const { fail } of pending.values()) fail(new Error('Disconnected'));
    pending.clear();
  };
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const p = pending.get(message.id);
    if (!p) return;
    pending.delete(message.id);
    if (message.error || message.result?.exceptionDetails) p.fail(new Error('Inspector error'));
    else p.ok(message.result.result?.value);
  };
  function evaluate(expression, wait = true) {
    return new Promise((ok, fail) => {
      pending.set(++id, { ok, fail });
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate',
        // Keep a waiting promise referenced, or V8 may collect it.
        params: { expression: wait ? 'globalThis.smokeCheck' + id + ' = ' + expression : expression,
          includeCommandLineAPI: true, awaitPromise: wait, returnByValue: true } }));
    });
  }
  return { evaluate, close: () => socket.close() };
}

// These functions execute in the actual main and renderer contexts. No
// application functions are replaced. Only the packaged document is eligible.
async function findWindow({ app, BrowserWindow }, expected) {
  await app.whenReady();
  if (!app.isPackaged || process.arch !== expected.arch || app.getVersion() !== expected.version ||
      process.versions.electron !== '42.11.16' || process.execPath !== expected.bin ||
      app.getPath('userData') !== expected.data || app.getAppPath() !== expected.asar) throw Error();
  // Look again and again. A load event can come before the loading state changes.
  for (;;) {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed() || !w.isVisible() || w.isMinimized() || w.webContents.isLoadingMainFrame()) continue;
      const url = new URL(w.webContents.getURL() || 'about:blank');
      if (url.protocol === 'file:' && !url.host && decodeURIComponent(url.pathname) === expected.page) return w.id;
    }
    await new Promise(again => setTimeout(again, 250));
  }
}

async function render({ BrowserWindow }, id, page, script) {
  const w = BrowserWindow.fromId(id);
  const url = new URL(w.webContents.getURL());
  if (!w.isVisible() || w.isMinimized() || url.protocol !== 'file:' || url.host ||
      decodeURIComponent(url.pathname) !== page) throw Error();
  if (script) return w.webContents.executeJavaScript(script);
  const image = await w.webContents.capturePage();
  const { width, height } = image.getSize();
  if (image.isEmpty() || width < 320 || height < 240) throw Error();
  const pixels = image.toBitmap();
  const colors = new Set();
  for (let i = 0; i < pixels.length; i += 64) colors.add(pixels.readUInt32LE(i));
  if (colors.size < 16) throw Error();
  return image.toPNG().toString('base64');
}

async function desktop(step, model, size, workspace) {
  const bridge = window.electron;
  async function ipc(path, ...body) {
    const response = await bridge.apiRequest({ path: '/api/ipc/' + path, method: 'POST', body });
    if (!response.ok || response.status !== 200) throw Error();
    return response.data;
  }
  // The app offers a coding tool it finds on the computer as a terminal. That is no model.
  const chosen = list => list.filter(p => p.provider !== 'terminal');
  const profileId = 'onboarding:native-local:' + encodeURIComponent(model);
  if (step === 'ready') {
    await new Promise(done => {
      const observer = new MutationObserver(visible);
      function visible() {
        const root = document.getElementById('root');
        if (document.visibilityState === 'visible' && root?.innerText.trim() &&
            [...root.querySelectorAll('button, input, textarea, [role="button"], [contenteditable="true"]')]
              .some(el => el.getClientRects().length > 0)) {
          observer.disconnect();
          document.removeEventListener('visibilitychange', visible);
          done();
        }
      }
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      document.addEventListener('visibilitychange', visible);
      visible();
    });
    const profiles = await ipc('profiles/list');
    if (chosen(profiles.profiles).length || profiles.defaultProfileId || profiles.fastProfileId || profiles.retiredSelections) throw Error();
    if ((await ipc('providers/getOAuthStatus', 'openai')).isConnected !== false) throw Error();
    // The window is there before the engine behind this list is.
    let catalog;
    for (const end = Date.now() + 90_000; !catalog;) {
      catalog = await ipc('nativeLocal/list').catch(error => { if (Date.now() > end) throw error; });
      if (!catalog) await new Promise(next => setTimeout(next, 1000));
    }
    const matches = catalog.models.filter(m => m.id === model && m.sizeBytes === size && m.downloaded === true);
    if (catalog.engineAvailable !== true || matches.length !== 1) throw Error();
    return true;
  }
  if (step === 'select') {
    const profile = { id: profileId, name: 'Qwen3.5 2B (Local)', provider: 'local',
      codexProfileId: 'local', modelId: model, wireApi: 'chat', useResponsesApi: false, isBuiltin: false };
    if (await ipc('providers/saveSetupSelection', { profiles: [profile], defaultProfileId: profileId,
      previousDefaultId: null,
      existingIds: (await ipc('profiles/list')).profiles.map(p => p.id) }) !== 'saved') throw Error();
    const saved = await ipc('profiles/list');
    const [p, ...others] = chosen(saved.profiles);
    return others.length === 0 && saved.defaultProfileId === profileId && p.id === profileId &&
      p.provider === 'local' && p.modelId === model && p.codexProfileId === 'local' && !p.baseURL && !p.providerId;
  }
  if (step !== 'chat') throw Error();
  const port = await bridge.getServerPort();
  const key = bridge.getWindowSessionKey();
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !key || key === 'window-unknown') throw Error();
  const url = new URL('http://127.0.0.1:' + port + '/api/agent/chat/stream');
  url.searchParams.set('windowSessionKey', key);
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profileId, model, codexProfileId: 'local', agentId: 'simple-primary-agent',
      workspacePath: workspace, message: 'What is 7 plus 5? Reply with only the decimal integer. Do not use tools.' }),
  });
  if (response.status !== 200 || !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type'))) throw Error();
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return text;
    text += chunk.value;
    if (text.length > 2_000_000) { await reader.cancel(); throw Error(); }
  }
}

// Only the final assistant message counts. Ignore reasoning, prompt echoes
// and token fragments. Require the same completed turn and the Local identity.
function answer(text) {
  let thread, turn, final, done = false;
  for (const block of text.trim().split(/\r?\n\r?\n/)) {
    const [, event, json] = /^event: (\w+)\r?\ndata: (.+)$/.exec(block) ?? [];
    const data = JSON.parse(json);
    check(!done && !['error', 'retrying', 'toolInput'].includes(event));
    if (event === 'thread') {
      check(!thread && data.threadId);
      thread = data.threadId;
    } else if (event === 'turn') {
      check(thread && !turn && data.threadId === thread && data.turnId);
      turn = data.turnId;
    } else if (event === 'tool') {
      check(data.type === 'reasoning');
    } else if (event === 'final') {
      check(turn && !final && typeof data.text === 'string' && /^12[.!]?$/.test(data.text.trim()));
      final = true;
    } else if (event === 'completed') {
      const context = data.turnErrorContext;
      check(turn && final && data.turnId === turn && data.status === 'completed' && !data.error && !data.localFailure &&
        context?.modelProvider === 'local' && context.modelId === MODEL && context.isChatGptProfile === false);
      done = true;
    }
  }
  check(done);
}

function processTree(pid) {
  // Only numeric relationships are collected. No command lines or environments.
  const rows = system('/bin/ps', ['-axo', 'pid=,ppid=,pgid=']).split('\n').map(row => row.trim().split(/\s+/).map(Number));
  const owned = new Set([pid]);
  for (const [child, , group] of rows) if (group === pid) owned.add(child);
  for (const parent of owned) {
    for (const [child, ppid] of rows) if (ppid === parent) owned.add(child);
  }
  return rows.filter(([p]) => owned.has(p)).map(([p]) => p);
}

// Each entry lists the places a program may run from.
async function waitRunning(remember, programs) {
  for (let tries = 0; ; tries++) {
    const pids = remember();
    // lsof also reports 1 when a single process has nothing to show.
    const { stdout } = spawnSync('/usr/sbin/lsof', ['-nP', '-a', '-p', pids.join(','), '-d', 'txt', '-Fn'],
      { encoding: 'utf8', timeout: 20_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const open = new Set((stdout ?? '').split('\n'));
    if (pids.length > 1 && programs.every(places => places.some(file => open.has('n' + file)))) return;
    check(tries < 30);
    await delay(1000);
  }
}

// A failed answer needs its reason. The caller encrypts the result directory.
// Then ask the packaged engine itself, without the app's own rules in between.
async function explain(result, said, oi, engine) {
  const save = (name, text) => fs.writeFileSync(join(result, name), text, { flag: 'wx', mode: 0o600 });
  save('answer.txt', said.slice(0, 200_000));
  const sessions = join(oi, 'sessions');
  const lines = fs.existsSync(sessions) ? fs.readdirSync(sessions, { recursive: true })
    .filter(name => name.endsWith('.jsonl')).flatMap(name => fs.readFileSync(join(sessions, name), 'utf8').split('\n')) : [];
  save('reason.txt', lines.filter(line => line.includes('"error"')).join('\n').slice(0, 20_000));
  save('memory.txt', spawnSync('/usr/bin/vm_stat', { encoding: 'utf8' }).stdout ?? '');
  const port = 18080;
  const child = spawn(engine, ['--model', join(oi, 'models/huggingface', REPO, FILE), '--host', '127.0.0.1',
    '--port', String(port), '--jinja', '--no-webui', '--ctx-size', '4096'], { stdio: 'ignore' });
  let reply = 'The engine did not start.';
  try {
    for (let i = 0; i < 120; i++) {
      await delay(1000);
      if (child.exitCode !== null || child.signalCode) { reply = 'The engine stopped: ' + (child.signalCode ?? child.exitCode); break; }
      const ready = await fetch('http://127.0.0.1:' + port + '/health').catch(() => null);
      if (!ready?.ok) continue;
      const response = await fetch('http://127.0.0.1:' + port + '/v1/chat/completions', { method: 'POST',
        headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(180_000),
        body: JSON.stringify({ max_tokens: 20, chat_template_kwargs: { enable_thinking: false },
          messages: [{ role: 'user', content: 'What is 7 plus 5? Reply with only the integer.' }] }) });
      reply = (await response.text()).slice(0, 4000);
      break;
    }
  } catch (error) {
    reply = String(error);
  } finally {
    child.kill('SIGKILL');
  }
  save('engine.txt', reply);
  console.log('Mac smoke: engine alone ' + (/"content":"12/.test(reply) ? 'answers' : 'does not answer'));
}

async function smoke(stage, dir, zip, arch, result) {
  const folder = join(dir, 'unpacked');
  const home = join(dir, 'home');
  const workspace = join(home, 'project');
  const data = join(home, 'userData');
  const oi = join(home, '.openinterpreter');
  const tmp = join(dir, 'tmp');
  for (const sub of [folder, home, workspace, data, oi, tmp]) fs.mkdirSync(sub, { mode: 0o700 });
  stage('extract');
  system('/usr/bin/ditto', ['-x', '-k', zip, folder], 300_000);
  const contents = join(folder, 'Interpreter.app/Contents');
  const bin = join(contents, 'MacOS/Interpreter');
  const resources = join(contents, 'Resources');
  const asar = join(resources, 'app.asar');
  const page = join(asar, 'dist/index.html');
  const pkg = join(resources, 'oix');
  stage('architecture');
  regular(asar);
  const manifest = join(pkg, 'codex-package.json');
  check(regular(manifest).size < 1_000_000);
  const meta = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  checkManifest(meta, arch);
  const release = join(oi, 'packages/standalone/releases', meta.version + '-' + meta.target);
  const cli = join(pkg, meta.entrypoint);
  const engine = join(pkg, ENGINE);
  for (const file of [bin, cli, engine]) executable(file, arch);
  const cliHash = await digest(cli);
  check(await digest(engine) === meta.llamaServerSha256);
  stage('model');
  await download(oi);

  stage('launch');
  const child = spawn(bin, ['--inspect=127.0.0.1:0', '--user-data-dir=' + data], {
    detached: true, cwd: workspace, stdio: ['ignore', 'ignore', 'pipe'],
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, CFFIXED_USER_HOME: home, TMPDIR: tmp,
      SHELL: '/bin/zsh', LANG: 'en_US.UTF-8', INTERPRETER_HOME: oi, INTERPRETER_USER_DATA_DIR: data },
  });
  const exit = new Promise(resolveExit => {
    child.once('error', () => resolveExit(null));
    child.once('exit', (code, signal) => resolveExit(signal ? null : code));
  });
  let client, png, chrome;
  const seen = new Set();
  let quitting = false;
  try {
    client = await bounded(90_000, inspector(child));
    // The inspector listens before Electron's own modules exist, and an early
    // promise does not outlive the start. Ask plain questions until a window exists.
    await bounded(60_000, (async () => {
      while (!await client.evaluate("(() => { try { const e = require('electron'); return e.app.isReady() && e.BrowserWindow.getAllWindows().length > 0; } catch { return false; } })()", false)) await delay(250);
    })());
    const main = (fn, ...args) => client.evaluate('(' + fn + ")(require('electron'),..." + JSON.stringify(args) + ')');
    stage('window');
    const id = await bounded(150_000, main(findWindow, { bin, arch, asar, data, page, version: VERSION }));
    check(Number.isInteger(id) && id > 0);
    const invoke = step => main(render, id, page, '(' + desktop + ')(...' +
      JSON.stringify([step, MODEL, SIZE, workspace]) + ')');
    stage('signed-out-server');
    check(await bounded(150_000, invoke('ready')) === true);
    const managed = [join(release, meta.entrypoint), join(release, ENGINE)];
    for (const [index, file] of managed.entries()) {
      regular(file);
      check(await digest(file) === [cliHash, meta.llamaServerSha256][index]);
    }
    const remember = () => {
      const pids = processTree(child.pid);
      for (const pid of pids) seen.add(pid);
      return pids;
    };
    await waitRunning(remember, [[managed[0], cli]]);
    stage('screenshot');
    png = Buffer.from(await bounded(30_000, main(render, id, page)), 'base64');
    check(png.length > 1024 && png.length < 16_000_000 && png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a');
    stage('selection');
    check(await bounded(120_000, invoke('select')) === true);
    // Most people have a browser open. The built-in model must still answer.
    stage('browser');
    chrome = await openChrome('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    for (const url of ['https://en.wikipedia.org/wiki/Main_Page', 'https://github.com/', 'https://www.google.com/']) await chrome.open(url);
    await delay(15_000);
    const memory = () => spawnSync('/bin/sh', ['-c', '/usr/sbin/sysctl hw.memsize vm.swapusage; /usr/bin/vm_stat; /usr/bin/memory_pressure -Q'],
      { encoding: 'utf8' }).stdout ?? '';
    const before = memory();
    stage('answer');
    const start = Date.now();
    const said = await bounded(12 * 60_000, invoke('chat'));
    fs.writeFileSync(join(result, 'memory-with-browser.txt'), 'Before the answer\n' + before + '\nAfter ' + (Date.now() - start) + ' ms\n' + memory(),
      { flag: 'wx', mode: 0o600 });
    try {
      answer(said);
    } catch (error) {
      await explain(result, said, oi, engine);
      throw error;
    }
    stage('engine');
    await waitRunning(remember, [[managed[0], cli], [managed[1], engine]]);
    stage('quit');
    quitting = true;
    check(await bounded(15_000, main(({ app }) => {
      let requested = false;
      app.once('before-quit', () => { requested = true; });
      app.quit();
      return requested;
    })) === true);
    client.close();
    check(await bounded(90_000, exit) === 0);
    await delay(3000);
    stage('process-exit');
    check(processTree(child.pid).length === 0);
    for (const pid of seen) {
      try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') continue; throw error; }
      throw new Error('Child remained');
    }
    return { png, cliHash, engineHash: meta.llamaServerSha256 };
  } catch (error) {
    // A failed probe must never pass through forced cleanup. Limit any
    // emergency shutdown to this launch's new process group.
    if (client && !quitting && child.exitCode === null) {
      await bounded(5000, client.evaluate("require('electron').app.quit()")).catch(() => {});
      client.close();
    }
    if (child.pid) {
      await bounded(15_000, exit).catch(() => {});
      if (processTree(child.pid).length) {
        try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      }
    }
    throw error;
    } finally {
    await chrome?.close();
  }
}

async function run() {
  const [input, output, arch] = process.argv.slice(2);
  const expected = process.env.MAC_APP_ZIP_SHA256;
  check(/^\d+\.\d+\.\d+$/.test(VERSION) && process.argv.length === 5 && process.platform === 'darwin' && process.getuid() !== 0 &&
    process.arch === arch && ['x64', 'arm64'].includes(arch) && typeof WebSocket === 'function');
  const zip = join(fs.realpathSync(dirname(resolve(input))), basename(input));
  const result = join(fs.realpathSync(dirname(resolve(output))), basename(resolve(output)));
  fs.mkdirSync(result, { mode: 0o700 });
  const status = { arch, version: VERSION, ok: false, started: new Date().toISOString(), stages: [] };
  const stage = name => {
    status.stages.push({ name, utc: new Date().toISOString() });
    console.log('Mac smoke: ' + name);
  };
  try {
    stage('receipt');
    status.bytes = await archive(zip, arch, expected);
    status.sha256 = expected;
    stage('host');
    check(system('/usr/bin/uname', ['-m']) === (arch === 'arm64' ? 'arm64' : 'x86_64'));
    check(system('/usr/sbin/sysctl', ['-in', 'sysctl.proc_translated']) !== '1');
    const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'interpreter-smoke-'));
    const { png, cliHash, engineHash } = await smoke(stage, dir, zip, arch, result);
    status.cliSha256 = cliHash;
    status.engineSha256 = engineHash;
    stage('result');
    fs.writeFileSync(join(result, 'screenshot.png'), png, { flag: 'wx', mode: 0o600 });
    status.screenshotSha256 = createHash('sha256').update(png).digest('hex');
    status.modelSha256 = SHA;
    status.ok = true;
  } finally {
    status.finished = new Date().toISOString();
    fs.writeFileSync(join(result, 'status.json'), JSON.stringify(status) + '\n', { flag: 'wx', mode: 0o600 });
  }
}

process.umask(0o077);
run().then(() => process.exit(0), () => {
  console.error('Mac smoke failed. Check the last gate. No private diagnostics exported.');
  process.exit(1);
});
