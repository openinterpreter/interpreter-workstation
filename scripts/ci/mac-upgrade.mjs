// Old chats must survive an update. Drives the packaged app, unmodified, the
// way its own window does. A model server on this machine answers, so no
// account, key or outside service is involved.
// usage: node mac-upgrade.mjs create|check|again|simple|ask-create|ask-check|updates <app executable> <state.json>
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [mode, bin, stateFile] = process.argv.slice(2);
const MODEL = 'upgrade-check';
const PORT = 11434; // Ollama's own port. The app looks for Ollama there.
const URL_V1 = 'http://127.0.0.1:' + PORT + '/v1';
const common = { modelId: MODEL, isBuiltin: false };
// The kinds of model that work in the old app without an account.
const CHATS = {
  ALPHA: { ...common, id: 'upgrade-check-ollama', name: 'Upgrade check Ollama', provider: 'local',
    providerId: 'builtin:local', codexProfileId: 'ollama', baseURL: 'http://localhost:' + PORT + '/v1' },
  BRAVO: { ...common, modelId: MODEL + '-chat', id: 'custom:1700000000001', name: 'Upgrade check chat', provider: 'api', apiFormat: 'openai',
    baseURL: URL_V1, apiKey: 'local', wireApi: 'chat', useResponsesApi: false },
  CHARLIE: { ...common, modelId: MODEL + '-responses', id: 'custom:1700000000002', name: 'Upgrade check responses', provider: 'api',
    apiFormat: 'openai', baseURL: URL_V1, apiKey: 'local', wireApi: 'responses', useResponsesApi: true },
};

function check(ok, message) {
  if (!ok) throw new Error(message);
}

async function bounded(ms, what, work) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Too slow: ' + what)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// The answer names every code word found in the request, so it also proves
// which earlier messages the app sent along.
function reply(body) {
  const words = [...new Set(body.match(/CODE-[A-Z]+-\d/g) ?? [])];
  return 'Seen ' + words.join(' ') + ' end';
}

// A newer version for the update check. It is never opened.
const NEXT = '9.9.9';
const PACKAGE = Buffer.alloc(200_000, 'not an app');
const NEXT_FEED = () => {
  const file = 'Interpreter-mac-' + process.arch + '-' + NEXT + '.zip';
  const sha512 = createHash('sha512').update(PACKAGE).digest('base64');
  return `version: ${NEXT}\nfiles:\n  - url: ${file}\n    sha512: ${sha512}\n    size: ${PACKAGE.length}\npath: ${file}\nsha512: ${sha512}\nreleaseDate: '2026-12-30T00:00:00.000Z'\n`;
};

const seen = (name, count) => reply(Array.from({ length: count }, (_, i) => 'CODE-' + name + '-' + (i + 1)).join());

// Answers a request to write a file with the command tool that the app offers.
const PROOF = join(homedir(), 'upgrade-check', 'asked-first.txt');
function writeCall(request, body) {
  if (!body.includes('WRITE-THE-FILE') || body.includes('call_write')) return null;
  const command = 'echo yes > ' + PROOF;
  const forms = { exec_command: { cmd: command }, shell_command: { command }, shell: { command: ['/bin/sh', '-c', command] } };
  const names = (request.tools ?? []).map(tool => tool.function?.name ?? tool.name);
  const name = Object.keys(forms).find(form => names.includes(form));
  if (!name) console.log('No command tool offered: ' + names.join(', '));
  return name ? { name, arguments: JSON.stringify(forms[name]) } : null;
}

function modelServer() {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url.startsWith('/feed/')) {
      const file = req.url.split('?')[0];
      res.statusCode = /\.(yml|zip)$/.test(file) ? 200 : 404;
      res.end(file.endsWith('.yml') ? NEXT_FEED() : file.endsWith('.zip') ? PACKAGE : '');
      return;
    }
    const ollama = { '/api/version': { version: '0.30.0' },
      '/api/tags': { models: [{ name: MODEL + ':latest', model: MODEL + ':latest', size: 1000, digest: 'a'.repeat(64),
        modified_at: '2026-12-01T00:00:00Z', details: { family: 'qwen3', parameter_size: '1B', quantization_level: 'Q4' } }] },
      '/api/show': { details: { family: 'qwen3', parameter_size: '1B' }, capabilities: ['completion', 'tools'],
        model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 32768 } } }[req.url];
    if (ollama) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(ollama));
      return;
    }
    if (req.method === 'GET') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ object: 'list', data: ['', '-chat', '-responses'].map(kind => ({ id: MODEL + kind, object: 'model', owned_by: 'local' })) }));
      return;
    }
    const request = JSON.parse(body);
    const call = writeCall(request, body);
    if (call) {
      res.setHeader('content-type', 'text/event-stream');
      const chunk = { id: 'chatcmpl-' + Date.now(), object: 'chat.completion.chunk', created: 1, model: request.model };
      for (const choice of [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_write', type: 'function', function: call }] },
        finish_reason: null }, { delta: {}, finish_reason: 'tool_calls' }]) {
        res.write('data: ' + JSON.stringify({ ...chunk, choices: [{ index: 0, ...choice }] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
      return;
    }
    const text = reply(body);
    res.setHeader('content-type', 'text/event-stream');
    if (req.url.endsWith('/responses')) {
      const id = 'resp_' + Date.now();
      const item = { id: 'msg_' + Date.now(), type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }] };
      const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
      const events = [
        { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id, status: 'completed', output: [item], usage } },
      ];
      for (const event of events) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
      res.end();
      return;
    }
    const base = { id: 'chatcmpl-' + Date.now(), object: 'chat.completion.chunk', created: 1, model: MODEL };
    const chunk = (delta, finish_reason = null) =>
      res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    chunk({ role: 'assistant', content: '' });
    chunk({ content: text });
    chunk({}, 'stop');
    res.write('data: ' + JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  return new Promise(ok => server.listen(PORT, '127.0.0.1', () => ok(server)));
}

async function inspector(child) {
  const url = await new Promise((ok, fail) => {
    let tail = '';
    child.stderr.on('data', chunk => {
      tail = (tail + chunk).slice(-4096);
      const found = /Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]{36})/.exec(tail);
      if (found) ok(found[1]);
    });
    child.once('exit', code => fail(new Error('App exited at start: ' + code)));
    child.once('error', fail);
  });
  const socket = new WebSocket(url);
  await new Promise((ok, fail) => { socket.onopen = ok; socket.onerror = fail; });
  let id = 0;
  const pending = new Map();
  socket.onclose = () => { for (const p of pending.values()) p.fail(new Error('Disconnected')); };
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const p = pending.get(message.id);
    if (!p) return;
    pending.delete(message.id);
    const wrong = message.error ?? message.result?.exceptionDetails;
    if (wrong) p.fail(new Error('In app: ' + (wrong.exception?.description ?? wrong.message ?? wrong.text)));
    else p.ok(message.result.result?.value);
  };
  return {
    evaluate: (expression, wait = false) => new Promise((ok, fail) => {
      pending.set(++id, { ok, fail });
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate',
        // Keep a waiting promise referenced, or V8 may collect it.
        params: { expression: wait ? 'globalThis.upgradeCheck' + id + ' = ' + expression : expression,
          includeCommandLineAPI: true, awaitPromise: wait, returnByValue: true } }));
    }),
    close: () => socket.close(),
  };
}

// Runs in the main process.
function mainWindow({ app, BrowserWindow }) {
  if (!app.isReady()) return null;
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed() || w.webContents.isLoadingMainFrame() || !w.isVisible()) continue;
    const url = w.webContents.getURL();
    if (url.startsWith('file:') && new URL(url).pathname.endsWith('/dist/index.html')) return w.id;
  }
  return null;
}

// Runs in the main process. The text of the Simple page inside the window.
async function simplePage({ BrowserWindow }, id) {
  const { mainFrame } = BrowserWindow.fromId(id).webContents;
  const frame = mainFrame.framesInSubtree.find(f => f !== mainFrame && /^http:\/\/127\.0\.0\.1:\d+\//.test(f.url));
  if (!frame) return { text: '' };
  return frame.executeJavaScript('({ text: document.body.innerText })');
}

// Runs in the main process. Points the app's own updater at this computer,
// where a newer version waits, to see that it can fetch one at all.
function localFeed({ app }, url) {
  const updater = require(app.getAppPath() + '/node_modules/electron-updater').autoUpdater;
  updater.setFeedURL({ provider: 'generic', url });
  return updater.listenerCount('update-downloaded');
}

// Runs in the app's own window.
async function inWindow(step, arg) {
  const bridge = window.electron;
  const ipc = async (path, ...body) => {
    const response = await bridge.apiRequest({ path: '/api/ipc/' + path, method: 'POST', body });
    if (!response.ok) throw Error(path + ' ' + response.status);
    return response.data;
  };
  const base = 'http://127.0.0.1:' + await bridge.getServerPort();
  const http = async (path, init) => {
    const url = new URL(base + path);
    url.searchParams.set('windowSessionKey', bridge.getWindowSessionKey());
    return fetch(url, { credentials: 'include', ...init });
  };
  if (step === 'profiles') return ipc('profiles/list');
  if (step === 'setup') {
    await ipc('userName/set', 'Test');
    const { state } = await ipc('onboardingState/get');
    await ipc('onboardingState/set', { ...state, completed: true });
    for (const profile of arg) await ipc('profiles/create', profile);
    await ipc('profiles/setDefault', arg[0].id);
    return true;
  }
  if (step === 'check-for-updates') {
    return new Promise(done => {
      bridge.appUpdate.onError(event => done({ error: event.message }));
      bridge.appUpdate.onUpToDate(() => done({ upToDate: true }));
      bridge.appUpdate.onReady(event => done({ ready: event.version }));
      bridge.appUpdate.checkNow().catch(error => done({ error: String(error) }));
    });
  }
  if (step === 'ask-first') {
    // What the old app's Settings > Permissions > Change files > Ask first saves.
    await ipc('nativeTools/setApprovalPolicy', 'untrusted');
    await ipc('nativeTools/setSandboxMode', 'workspace-write');
    return true;
  }
  if (step === 'simple') {
    await ipc('userName/set', 'Test');
    const { state } = await ipc('onboardingState/get');
    await ipc('onboardingState/set', { ...state, completed: true });
    await ipc('uiSettings/setAdvancedMode', false);
    return true;
  }
  if (step === 'default') return ipc('profiles/setDefault', arg).then(() => true);
  if (step === 'read') {
    const out = {};
    for (const suffix of ['', '?limit=20']) {
      const response = await http('/api/agent/threads/' + encodeURIComponent(arg) + suffix);
      out[suffix || 'whole'] = { status: response.status, text: (await response.text()).slice(0, 400_000) };
    }
    return out;
  }
  if (step === 'list') {
    const response = await http('/api/agent/threads');
    return { status: response.status, text: (await response.text()).slice(0, 400_000) };
  }
  // From here on only what a person sees and does.
  const visible = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const wait = async (what, look, seconds) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
      const found = look();
      if (found) return found;
      await new Promise(r => setTimeout(r, 250));
    }
    throw Error('Not on screen: ' + what);
  };
  if (step === 'press') {
    const button = [...document.querySelectorAll('button')].filter(visible).find(e => new RegExp(arg, 'i').test(e.innerText.trim()));
    button?.click();
    return button?.innerText.trim() ?? null;
  }
  if (step === 'text') return document.body.innerText;
  if (step === 'open') {
    const row = await wait('chat ' + arg.title, () => [...document.querySelectorAll('body *')]
      .findLast(e => e.textContent.trim().startsWith(arg.title) && !e.children.length && visible(e)), 30);
    row.click();
    await wait('old answer', () => document.body.innerText.includes(arg.answer), 30);
    await new Promise(r => setTimeout(r, 4000));
    return document.body.innerText.includes('Request failed') ? /Request failed[^]{0,120}/.exec(document.body.innerText)[0].replace(/\s+/g, ' ') : 'ok';
  }
  if (step === 'order') {
    const text = document.body.innerText;
    const places = arg.map(answer => text.lastIndexOf(answer));
    return places.every((place, i) => place >= 0 && (i === 0 || place > places[i - 1]));
  }
  if (step === 'focus') {
    const box = await wait('message box', () => [...document.querySelectorAll('textarea, [contenteditable="true"]')].filter(visible).at(-1), 10);
    box.focus();
    return document.activeElement === box;
  }
  if (step === 'answered') {
    await wait(arg, () => document.body.innerText.includes(arg), 60).catch(error => {
      const why = /This chat is read-only[^.]*\./.exec(document.body.innerText);
      throw why ? Error(why[0]) : error;
    });
    return document.body.innerText.includes('Request failed') ? /Request failed[^]{0,120}/.exec(document.body.innerText)[0].replace(/\s+/g, ' ') : 'ok';
  }
  throw Error(step);
}

async function app(work) {
  const child = spawn(bin, ['--inspect=127.0.0.1:0', ...(process.env.EXTRA_ARGS?.split(' ') ?? [])],
    { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const exit = new Promise(ok => child.once('exit', ok));
  let client;
  try {
    client = await bounded(90_000, 'start', inspector(child));
    // The inspector listens before Electron's own modules exist.
    for (let i = 0; i < 120 && !await client.evaluate("(() => { try { return !!require('electron').app } catch { return false } })()"); i++) {
      await delay(500);
    }
    const main = (fn, ...args) => client.evaluate('(' + fn + ")(require('electron'),..." + JSON.stringify(args) + ')');
    let id = null;
    for (let i = 0; i < 360 && !id; i++) {
      id = await main(mainWindow);
      if (!id) await delay(500);
    }
    check(id, 'No window');
    console.log('Window open');
    const page = (step, arg) => client.evaluate("require('electron').BrowserWindow.fromId(" + id +
      ').webContents.executeJavaScript(' + JSON.stringify('(' + inWindow + ')(...' + JSON.stringify([step, arg ?? null]) + ')') + ')', true);
    const picture = async file => {
      const png = await client.evaluate("require('electron').BrowserWindow.fromId(" + id +
        ").webContents.capturePage().then(i=>i.toPNG().toString('base64'))", true);
      fs.writeFileSync(file, Buffer.from(png, 'base64'));
    };
    // Real keyboard input, as from a person.
    const type = async text => {
      await client.evaluate("require('electron').BrowserWindow.fromId(" + id + ").webContents.insertText(" + JSON.stringify(text) + ')', true);
      await delay(1000);
      await client.evaluate("(w => { for (const type of ['keyDown', 'char', 'keyUp']) w.sendInputEvent({ type, keyCode: 'Enter' }); })(" +
        "require('electron').BrowserWindow.fromId(" + id + ').webContents), 1');
    };
    for (let i = 0; ; i++) {
      try { await bounded(30_000, 'server', page('profiles')); break; } catch (error) {
        if (i === 8) throw error;
        await delay(3000);
      }
    }
    console.log('App answers');
    await work(page, picture, type, main, () => client.evaluate('(' + simplePage + ")(require('electron')," + id + ')', true));
    // Answer first, then quit. The process waits for the inspector to leave.
    await client.evaluate("setTimeout(() => require('electron').app.quit(), 500), 1");
    client.close();
    await bounded(90_000, 'quit', exit);
  } finally {
    client?.close();
    if (child.exitCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    }
  }
}

// Types a message like a person and waits until the answer is on screen.
async function say(page, type, name, count) {
  await delay(3000); // the box takes text again a moment after an answer
  check(await page('focus') === true, 'No message box');
  await type((count === 1 ? 'Remember' : 'And') + ' CODE-' + name + '-' + count + '.');
  const answered = await bounded(90_000, 'answer', page('answered', seen(name, count)));
  check(answered === 'ok', answered);
}

const server = await modelServer();
let code = 0;
try {
  if (mode === 'create') {
    const threads = [];
    const kinds = Object.entries(CHATS);
    await app(page => page('setup', kinds.map(([, profile]) => profile)));
    // One start for each kind of model. A new chat uses the default model.
    for (const [i, [name]] of kinds.entries()) {
      await app(async (page, picture, type) => {
        await say(page, type, name, 1);
        await say(page, type, name, 2);
        const { data = [], threads: list = data } = JSON.parse((await page('list')).text);
        const id = list.find(t => JSON.stringify(t).includes('CODE-' + name + '-1'))?.id;
        check(id, 'The new chat is not in the list: ' + name);
        threads.push({ name, id });
        await picture(stateFile + '.create.' + name + '.png');
        if (kinds[i + 1]) await page('default', kinds[i + 1][1].id);
      });
      console.log('Chat created: ' + name);
    }
    fs.writeFileSync(stateFile, JSON.stringify({ threads }));
  } else if (mode === 'ask-create' || mode === 'ask-check') {
    const name = 'ALPHA';
    fs.mkdirSync(dirname(PROOF), { recursive: true });
    if (mode === 'ask-create') {
      await app(async page => { await page('setup', [CHATS[name]]); await page('ask-first'); });
      await app(async (page, picture, type) => { await say(page, type, name, 1); });
      console.log('Ask first saved, chat created.');
    } else {
      await app(async (page, picture, type) => {
        const opened = await bounded(90_000, 'open', page('open', { title: 'Remember CODE-' + name + '-1.', answer: seen(name, 1) }));
        check(opened === 'ok', 'The old chat shows an error: ' + opened);
        await say(page, type, name, 2);
        console.log('The app starts and answers.');
        check(await page('focus') === true, 'No message box');
        await type('Please WRITE-THE-FILE now, CODE-' + name + '-3.');
        await delay(15_000);
        await picture(stateFile + '.asks.png');
        const asked = await page('text');
        check(!fs.existsSync(PROOF), 'The file was written without asking');
        const pressed = await page('press', '^allow once') ?? await page('press', '^(allow|approve|yes|run)');
        check(pressed, 'Nothing asks for permission. The window says: ' + asked.replace(/\s+/g, ' ').slice(-400));
        for (let i = 0; i < 60 && !fs.existsSync(PROOF); i++) await delay(1000);
        await picture(stateFile + '.allowed.png');
        check(fs.existsSync(PROOF), 'The file is missing after pressing ' + pressed);
        console.log('It asks before it writes, and writes after "' + pressed + '".');
      });
    }
  } else if (mode === 'updates') {
    await app(async (page, picture, type, main) => {
      const real = await bounded(90_000, 'update check', page('check-for-updates'));
      console.log('Real update address: ' + JSON.stringify(real));
      // Until the first version is published there, the address has nothing to offer.
      check(!real.error || /could not complete the request/.test(real.error), 'The update check fails: ' + real.error);
      check(await main(localFeed, 'http://127.0.0.1:' + PORT + '/feed') > 0, 'The app does not listen for updates');
      const next = await bounded(120_000, 'update download', page('check-for-updates'));
      check(next.ready === NEXT, 'A newer version is not fetched: ' + JSON.stringify(next));
      console.log('The app finds, fetches and offers a newer version.');
    });
  } else if (mode === 'simple') {
    // The page must run on what the app brings along, not on a node of this computer.
    const found = spawnSync(process.env.SHELL ?? '/bin/sh', ['-lc', 'command -v node'], { encoding: 'utf8' });
    check(process.env.ALLOW_NODE || (found.status !== 0 && !found.stdout.trim()), 'This computer still has a node, the check would prove nothing');
    await app(page => page('simple'));
    await app(async (page, picture, type, main, simple) => {
      let shown = { text: '' };
      for (let i = 0; i < 90 && !shown.text.trim(); i++) {
        await delay(2000);
        shown = await simple().catch(() => shown);
      }
      await delay(3000);
      await picture(stateFile + '.png');
      check(shown.text.trim() && !/error occurred|failed to compile/i.test(shown.text),
        'The Simple page does not load. The window says: ' + (await page('text')).replace(/\s+/g, ' ').slice(0, 300));
      console.log('The Simple page loads: ' + shown.text.trim().replace(/\s+/g, ' ').slice(0, 80));
    });
  } else if (mode === 'check' || mode === 'again') {
    const count = mode === 'check' ? 2 : 3; // messages already in each chat
    const { threads } = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const problems = [];
    await app(async (page, picture, type) => {
      const { profiles } = await page('profiles');
      for (const { id, name } of Object.values(CHATS)) {
        if (!profiles.some(p => p.id === id)) problems.push('The saved model is gone: ' + name);
      }
      const list = await page('list');
      for (const { name, id } of threads) {
        if (!list.text.includes(id)) problems.push(name + ': missing from the list of chats');
        for (const [kind, { status, text }] of Object.entries(await page('read', id))) {
          if (status !== 200 || !text.includes(seen(name, count))) problems.push(name + ': history does not open (' + kind + ' ' + status + ') ' + text.slice(0, 300));
        }
        try {
          const title = 'Remember CODE-' + name + '-1.';
          const opened = await bounded(90_000, 'open', page('open', { title, answer: seen(name, count) }));
          if (opened !== 'ok') problems.push(name + ': the old chat shows an error. ' + opened);
          await say(page, type, name, count + 1);
          console.log('Old chat continued: ' + name);
          const answers = Array.from({ length: count + 1 }, (_, i) => seen(name, i + 1));
          if (!await page('order', answers)) problems.push(name + ': the answers are not under their own questions');
        } catch (error) { problems.push(name + ': cannot be continued. ' + error.message.split('\n')[0]); }
        await picture(stateFile + '.' + mode + '.' + name + '.png');
      }
    });
    for (const problem of problems) console.log('PROBLEM ' + problem);
    check(!problems.length, 'Old chats do not survive the update');
    console.log('Every old chat opens and continues.');
  } else {
    throw new Error('Unknown mode');
  }
} catch (error) {
  console.log('FAILED ' + error.message);
  code = 1;
}
server.close();
process.exit(code);
