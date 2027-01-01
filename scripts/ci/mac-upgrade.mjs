// Old chats must survive an update. Drives the packaged app, unmodified, the
// way its own window does. A model server on this machine answers, so no
// account, key or outside service is involved.
// usage: node mac-upgrade.mjs create|check|again|simple|ask-create|ask-check|updates|chrome|next|old-macos|local <app executable> <state.json>
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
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
// The file is inside the chat's own folder. The app refuses other places by itself.
let PROOF;
function writeCall(request, body) {
  if (body.includes('WHICH-SHELL') && !body.includes('call_write')) return commandCall(request, 'ps -o comm= -p $$; echo $0; command -v zsh');
  if (!body.includes('WRITE-THE-FILE') || body.includes('call_write')) return null;
  return commandCall(request, 'echo yes > "' + PROOF + '"');
}

let calls = 0;
function commandCall(request, command) {
  const forms = { exec_command: { cmd: command }, shell_command: { command }, shell: { command: ['/bin/sh', '-c', command] } };
  const names = (request.tools ?? []).map(tool => tool.function?.name ?? tool.name);
  const name = Object.keys(forms).find(form => names.includes(form));
  if (!name) console.log('No command tool offered: ' + names.join(', '));
  return name ? { name, arguments: JSON.stringify(forms[name]) } : null;
}

// Stands in for a model that controls Chrome. A plan asks for one command after
// the other and sees what came back, exactly what a real model would see.
const SITE = 'http://127.0.0.1:8099';
const tool = (name, args) => 'interpreter-app tools builtin-interpreter ' + name + " --json '" + JSON.stringify(args) + "'";
const listTabs = () => tool('interpreter_whole_computer_state_get', { chrome: true });
const look = tab => tool('interpreter_browser_page_inspect', { tab_ref: tab });
const act = (action, args) => tool('interpreter_browser_page_click', { action, ...args });

// Reads the tabs until one shows what the plan needs. New pages take a moment.
async function* findPage(wanted) {
  for (let i = 0; i < 6; i++) {
    const { tabs = [] } = (yield listTabs()) ?? {};
    for (const { tab_ref } of tabs) {
      const page = yield look(tab_ref);
      if (page?.kind === 'read' && wanted(page)) return { ...page, tab_ref };
    }
    await delay(1500);
  }
  return null;
}
const heading = text => page => page.text?.some(line => line.includes(text));
const named = (page, name) => page?.elements.find(e => e.name.includes(name));
const plans = {
  // Read the hours on one page, open the form by its address, type them there,
  // then open a third page by its address and press its button.
  async* HOURS() {
    const shop = yield* findPage(heading('Opening hours'));
    const hours = shop && /Opening hours:? *(\d\d:\d\d to \d\d:\d\d)/.exec(shop.text.join(' '))?.[1];
    if (!hours) return;
    yield act('open', { tab_ref: shop.tab_ref, url: SITE + '/form' });
    const form = yield* findPage(page => heading('Listing form')(page) && named(page, 'Hours')?.writable);
    if (!form) return;
    yield act('type', { tab_ref: form.tab_ref, ref_id: named(form, 'Hours').ref_id, text: hours });
    yield act('open', { tab_ref: form.tab_ref, url: SITE + '/done' });
    const done = yield* findPage(page => heading('Last step')(page) && named(page, 'Add one'));
    if (done) yield act('click', { tab_ref: done.tab_ref, ref_id: named(done, 'Add one').ref_id });
  },
  // Presses until somebody stops it.
  async* PRESS() {
    const page = yield* findPage(page => heading('Last step')(page) && named(page, 'Add one'));
    for (let i = 0; page && i < 200; i++) {
      const now = yield look(page.tab_ref);
      const button = named(now?.elements ? now : null, 'Add one');
      if (!button) return;
      yield act('click', { tab_ref: page.tab_ref, ref_id: button.ref_id });
    }
  },
};

function answerOf(item) {
  const raw = item.content ?? item.output;
  let text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  while (text.includes('\\"')) text = text.replaceAll('\\"', '"');
  const from = text.indexOf('{"kind"');
  if (from < 0) return null;
  for (let to = text.lastIndexOf('}'); to > from; to = text.lastIndexOf('}', to - 1)) {
    try { return JSON.parse(text.slice(from, to + 1)); } catch {}
  }
  return null;
}

// Requests can repeat, so each command is kept under its place in the turn.
const runs = new Map();
let pressAsked;
async function chromeCall(request) {
  const items = request.messages ?? [];
  const start = items.findLastIndex(item => item.role === 'user' && /CONTROL-CHROME-[A-Z]+-\d+/.test(JSON.stringify(item)));
  if (start < 0) return null;
  const [key, kind] = /CONTROL-CHROME-([A-Z]+)-\d+/.exec(JSON.stringify(items[start]));
  const results = items.slice(start).filter(item => item.role === 'tool');
  if (!runs.has(key)) runs.set(key, { plan: plans[kind](), given: [] });
  const { plan, given } = runs.get(key);
  if (results.length === given.length) {
    const last = results.length ? answerOf(results.at(-1)) : undefined;
    if (results.length) console.log('Returned: ' + JSON.stringify(last ?? results.at(-1).content).slice(0, 300));
    given.push((await plan.next(last)).value ?? null);
    if (given.at(-1)?.includes('"click"')) pressAsked = { at: Date.now(), command: given.at(-1) };
    if (given.at(-1)) console.log('Asked: ' + given.at(-1).split('builtin-interpreter ')[1]);
  }
  return given[results.length] ?? null;
}

function serve(res, file) {
  if (!/\.(yml|zip)$/.test(file) || !fs.existsSync(file)) {
    res.statusCode = 404;
    res.end();
    return;
  }
  console.log('Fetched: ' + basename(file));
  res.setHeader('content-length', fs.statSync(file).size);
  fs.createReadStream(file).pipe(res);
}

function modelServer() {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url.startsWith('/feed/')) {
      const file = req.url.split('?')[0];
      // A real newer app, prepared by the caller.
      if (mode === 'next') return serve(res, join(process.argv[5], basename(file)));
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
    const result = [...(request.messages ?? []), ...(Array.isArray(request.input) ? request.input : [])]
      .findLast(item => (item.tool_call_id ?? item.call_id) === 'call_write' && (item.role === 'tool' || 'output' in item));
    if (result) console.log('The command came back with: ' + JSON.stringify(result.content ?? result.output).slice(0, 300));
    if (mode === 'old-macos' && body.includes('WHICH-SHELL') && request.tools?.length) {
      const last = (request.messages ?? []).at(-1);
      if (last?.role === 'tool') console.log((oldMacos ?? '') + ' shell: ' + JSON.stringify(last.content).slice(0, 400));
    }
    const control = mode === 'chrome' && request.tools?.length ? await chromeCall(request) : null;
    const call = control ? commandCall(request, control) : writeCall(request, body);
    if (call) console.log('The model asks for ' + call.name);
    if (call) {
      res.setHeader('content-type', 'text/event-stream');
      const chunk = { id: 'chatcmpl-' + Date.now(), object: 'chat.completion.chunk', created: 1, model: request.model };
      for (const choice of [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: mode === 'chrome' ? 'call_' + ++calls : 'call_write', type: 'function', function: call }] },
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

// macOS versions around each switch, with the kernel version of each.
const OLD = { '12.7.6': '21.6.0', '13.2.1': '22.3.0', '13.4.1': '22.5.0', '13.6.9': '22.6.0', '14.7.2': '23.6.0' };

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
  let stopped;
  const pending = new Map();
  socket.onclose = () => { for (const p of pending.values()) p.fail(new Error('Disconnected')); };
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Debugger.paused') stopped?.(message.params.callFrames[0].callFrameId);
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
    async pretend(version) {
      const command = (method, params = {}) => new Promise((ok, fail) => {
        pending.set(++id, { ok, fail });
        socket.send(JSON.stringify({ id, method, params }));
      });
      const paused = new Promise(ok => { stopped = ok; });
      await command('Debugger.enable');
      await command('Runtime.runIfWaitingForDebugger');
      const frame = await bounded(30_000, 'first line', paused);
      // The window asks Node for the kernel version instead, so it gets a matching one.
      const kernel = OLD[version];
      const preload = join(tmpdir(), 'old-macos-' + process.pid + '.cjs');
      fs.writeFileSync(preload, "require('os').release = () => " + JSON.stringify(kernel) + ';\n');
      await command('Debugger.evaluateOnCallFrame', { callFrameId: frame, expression: '(' + ((product, release, file) => {
        process.getSystemVersion = () => product;
        require('os').release = () => release;
        require('electron').app.on('session-created', session => session.registerPreloadScript({ type: 'frame', filePath: file }));
      }) + ')(...' + JSON.stringify([version, kernel, preload]) + ')' });
      await command('Debugger.disable');
    },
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
  if (step === 'localchat') {
    // One turn straight to the chat stream, so the raw error key, the turn
    // error context (model id) and any token usage are visible, not just the
    // on-screen sentence. For diagnosing an admitted-but-failed Local turn.
    const key = bridge.getWindowSessionKey();
    const port = await bridge.getServerPort();
    const url = new URL('http://127.0.0.1:' + port + '/api/agent/chat/stream');
    url.searchParams.set('windowSessionKey', key);
    const body = { profileId: arg.profileId, model: arg.model, codexProfileId: 'local',
      agentId: 'simple-primary-agent', workspacePath: arg.workspace, message: 'What is 7 plus 5? Reply with only the number.' };
    const started = Date.now();
    let firstEventMs, admittedMs, firstOutputMs, errorKey, errorInfo, usage, turnStatus, modelReadyMs;
    try {
      const res = await http('/api/agent/chat/stream', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (res.status !== 200) return { httpStatus: res.status };
      // SSE blocks are "event: NAME\\ndata: {json}".
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      let modelId;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        firstEventMs ??= Date.now() - started;
        buf += value;
        let cut;
        while ((cut = buf.indexOf('\\n\\n')) >= 0) {
          const block = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          const name = /^event: (\\S+)/m.exec(block)?.[1];
          const data = /\\ndata: ([^]*)$/.exec(block)?.[1] ?? /^data: ([^]*)$/.exec(block)?.[1];
          let d; try { d = data && JSON.parse(data); } catch { d = null; }
          if (!name) continue;
          if (name === 'turn') modelReadyMs ??= Date.now() - started;
          if (name === 'admitted') admittedMs ??= Date.now() - started;
          if (name === 'delta' || name === 'final') firstOutputMs ??= Date.now() - started;
          if (name === 'error' && d?.errorInfo) { errorKey = d.errorInfo.key ?? d.errorInfo.kind; errorInfo = JSON.stringify(d.errorInfo).slice(0, 200); }
          if (name === 'completed') { turnStatus = d?.status; errorKey ??= d?.localFailure; if (d?.turnErrorContext) { modelId = d.turnErrorContext.modelId; turnStatus = (d.status || '') + (d.localFailure ? ' ' + d.localFailure : ''); } }
          if (d?.usage) usage = JSON.stringify(d.usage).slice(0, 200);
        }
      }
      if (modelId) usage = (usage ? usage + ' ' : '') + 'model=' + modelId;
    } catch (e) { return { streamError: String(e.message ?? e) }; }
    return { totalMs: Date.now() - started, firstEventMs, admittedMs, modelReadyMs, firstOutputMs, errorKey, errorInfo, usage, turnStatus };
  }
  if (step === 'setup') {
    await ipc('userName/set', 'Test');
    const { state } = await ipc('onboardingState/get');
    await ipc('onboardingState/set', { ...state, completed: true });
    for (const profile of arg) await ipc('profiles/create', profile);
    await ipc('profiles/setDefault', arg[0].id);
    return true;
  }
  if (step === 'setup-local') {
    // What the setup saves when a person picks the built-in model.
    await ipc('userName/set', 'Test');
    // The window is there before the engine is.
    for (const end = Date.now() + 90_000; ;) {
      const list = await ipc('nativeLocal/list').catch(() => null);
      if (list?.models?.some(model => model.id === arg.modelId && model.downloaded)) break;
      if (Date.now() > end) throw Error('The model is not in the list: ' + JSON.stringify(list));
      await new Promise(r => setTimeout(r, 1000));
    }
    const existingIds = (await ipc('profiles/list')).profiles.map(p => p.id);
    const saved = await ipc('providers/saveSetupSelection', { profiles: [arg], defaultProfileId: arg.id, previousDefaultId: null, existingIds });
    if (saved !== 'saved') throw Error('Setup says ' + JSON.stringify(saved));
    const { state } = await ipc('onboardingState/get');
    await ipc('onboardingState/set', { ...state, completed: true });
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
  if (step === 'folder') {
    return (await wait('folder', () => document.querySelector('button[data-help-title="Work in a folder"][data-path]'), 10)).dataset.path;
  }
  if (step === 'settings') {
    // Every page of the settings, as a person would click through them.
    const open = [...document.querySelectorAll('button')].filter(visible).find(e => /^settings/i.test(e.innerText.trim()));
    if (!open) throw Error('No settings button');
    open.click();
    await wait('settings', () => [...document.querySelectorAll('aside button')].filter(visible).length > 3, 15);
    const pages = {};
    const names = [...new Set([...document.querySelectorAll('aside button')].filter(visible).map(e => e.innerText.trim()).filter(Boolean))];
    for (const name of names) {
      const button = [...document.querySelectorAll('aside button')].filter(visible).find(e => e.innerText.trim() === name);
      if (!button) continue;
      button.click();
      await new Promise(r => setTimeout(r, 1200));
      pages[name] = document.body.innerText;
    }
    return pages;
  }
  if (step === 'models') return (await ipc('nativeLocal/list')).models?.slice(0, 4).map(model => model.id);
  if (step === 'system') return window.electron.getOsRelease?.() ?? null;
  if (step === 'stop') {
    const button = [...document.querySelectorAll('button[data-help-title="Stop"]')].find(visible);
    const at = Date.now();
    button?.click();
    return button ? at : null;
  }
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

let oldMacos;
let launched;
let windowAt;
async function app(work, closesItself = false) {
  // With OLD_MACOS the app believes it runs on that version. It stops before its
  // first line, so nothing of it can have looked at the real version yet.
  const pretend = process.env.OLD_MACOS ?? oldMacos;
  const child = spawn(bin, [(pretend ? '--inspect-brk' : '--inspect') + '=127.0.0.1:0', ...(process.env.EXTRA_ARGS?.split(' ') ?? [])],
    { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  launched = Date.now();
  const exit = new Promise(ok => child.once('exit', (code, signal) => ok(signal ?? code)));
  let client;
  try {
    client = await bounded(90_000, 'start', inspector(child));
    if (pretend) await client.pretend(pretend);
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
    windowAt = Date.now();
    console.log('Window open after ' + (Date.now() - launched) + ' ms');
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
    console.log('App answers after ' + (Date.now() - launched) + ' ms');
    await work(page, picture, type, main, () => client.evaluate('(' + simplePage + ")(require('electron')," + id + ')', true));
    // Answer first, then quit. The process waits for the inspector to leave.
    if (!closesItself) await client.evaluate("(app => setTimeout(() => app.quit(), 500))(require('electron').app), 1");
    else await delay(2000);
    client.close();
    const ended = await bounded(90_000, 'quit', exit);
    // Anything else is a crash while quitting, and the next start asks about it.
    check(ended === 0, 'The app ended with ' + ended);
  } finally {
    client?.close();
    if (child.exitCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    }
  }
}

// Three plain pages. The hours are different every time, so nobody can know
// them without reading the page. Every change is noted with its time.
function pages(hours, notes) {
  const page = (name, body) => `<!doctype html><meta charset=utf-8><title>${name}</title><body style="font:18px sans-serif;margin:40px">
<h1>${name}</h1>${body}<script>const n=document.getElementById('n');const s=t=>navigator.sendBeacon('/log',Date.now()+' ${name}: '+t)</script>`;
  const site = createServer(async (req, res) => {
    if (req.url === '/log') {
      let body = '';
      for await (const chunk of req) body += chunk;
      // The time is the page's own, from the moment it changed. Same clock as everything here.
      const [, at, text] = /^(\d+) ([^]*)$/.exec(body.slice(0, 200)) ?? [];
      if (at) notes.push({ at: Number(at), text });
      return res.end();
    }
    res.setHeader('content-type', 'text/html');
    res.end({
      '/shop': page('Corner shop', `<p>Bread, milk and newspapers since 1974.</p><p>Opening hours: ${hours}</p><p>Closed on Sundays.</p>`),
      '/form': page('Listing form', `<p><label>Hours <input type=text id=h oninput="s('hours '+this.value)"></label></p>
<p><label>Password <input type=password oninput="s('password changed')"></label></p>`),
      '/done': page('Last step', `<p><button onclick="n.textContent=+n.textContent+1;s('press '+n.textContent)">Add one</button> Count: <span id=n>0</span></p>`),
    }[req.url] ?? '');
  });
  return new Promise(ok => site.listen(8099, '127.0.0.1', () => ok(site)));
}

// The real Google Chrome with the test extension. Nothing in Chrome is pressed.
async function controlChrome(extension) {
  const { openChrome } = await import('./mac-chrome.mjs');
  const notes = [];
  const two = n => String(n).padStart(2, '0');
  const hours = two(6 + Math.floor(Math.random() * 5)) + ':' + two(Math.floor(Math.random() * 60)) + ' to ' +
    two(16 + Math.floor(Math.random() * 7)) + ':' + two(Math.floor(Math.random() * 60));
  const site = await pages(hours, notes);
  const seenOn = (name, what) => notes.filter(note => note.text.startsWith(name + ': ' + what)).length;
  const typed = () => notes.filter(note => note.text === 'Listing form: hours ' + hours).length;
  const until = async (what, done, seconds) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await delay(500)) if (await done()) return;
    throw new Error('Did not happen: ' + what);
  };
  let chrome, id;
  // The MV3 service worker can idle, so a probe may transiently throw before it
  // is awake and connected. Treat any error as not-yet and keep polling.
  const connected = () => until('Chrome connects to the app by itself',
    async () => {
      try { return /^Disconnect/.test(await chrome.evaluate(id, 'chrome.action.getTitle({})')); }
      catch { try { await chrome.open(SITE + '/shop'); } catch {} return false; }
    }, 120);
  let turn = 0;
  const step = (name, work) => app(async (page, picture, type) => {
    const question = () => page('text').then(text => /don.t allow/i.test(text) && /control chrome/i.test(text));
    const ask = async kind => {
      await delay(3000);
      check(await page('focus') === true, 'No message box');
      await type('Please CONTROL-CHROME-' + kind + '-' + ++turn + '.');
    };
    // A long question first has to be read to its end.
    const allow = async () => {
      if (await page('press', '^review in full')) console.log('The question does not fit, it opens in full.');
      for (let i = 0; i < 10 && await page('press', '^review next section'); i++) await delay(500);
      await delay(500);
      check(await page('press', '^allow once'), 'No way to allow');
    };
    try {
      await work({ page, picture, question, ask, allow });
    } catch (error) {
      await picture(stateFile + '.' + name + '.failed.png').catch(() => {});
      console.log('The window says: ' + String(await page('text').catch(() => '')).replace(/\s+/g, ' ').slice(-600));
      if (chrome) console.log('The extension says: ' + await chrome.evaluate(id, 'chrome.action.getTitle({})').catch(String));
      throw error;
    }
  });
  // One question for the whole task, however many tabs it uses.
  const task = async ({ picture, question, ask, allow }, name) => {
    const [before, pressed] = [typed(), seenOn('Last step', 'press')];
    await ask('HOURS');
    await until('the app asks', question, 90);
    await picture(stateFile + '.' + name + '.question.png');
    await allow();
    let more = 0;
    await until('the hours are in the form and the last page is pressed', async () => {
      if (await question()) { more++; await allow(); }
      return typed() > before && seenOn('Last step', 'press') > pressed;
    }, 180);
    await delay(3000);
    await picture(stateFile + '.' + name + '.done.png');
    check(!more, 'Asked ' + more + ' more times');
  };
  try {
    // The welcome screen goes away with the next start.
    await app(page => page('setup', [CHATS.ALPHA]));
    await step('first', async one => {
      // The app itself has to register its helper with Chrome.
      const file = join('NativeMessagingHosts', 'com.interpreter.chrome_control.json');
      const registered = join(homedir(), 'Library/Application Support/Google/Chrome', file);
      await until('the app registers its Chrome helper', () => fs.existsSync(registered), 60);
      console.log('PASS registered: ' + fs.readFileSync(registered, 'utf8').trim());
      chrome = await openChrome('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
      fs.mkdirSync(join(chrome.profile, 'NativeMessagingHosts'), { recursive: true });
      fs.copyFileSync(registered, join(chrome.profile, file));
      await chrome.open(SITE + '/shop');
      id = await chrome.load(extension);
      console.log('Extension ' + id + ' ' + JSON.parse(fs.readFileSync(join(extension, 'manifest.json'), 'utf8')).version + ' in ' + await chrome.version());
      check(fs.readFileSync(registered, 'utf8').includes('chrome-extension://' + id + '/'), 'The app expects another extension');
      await connected();
      console.log('PASS Chrome connected by itself');

      await one.ask('HOURS');
      await until('the app asks', one.question, 90);
      check(!notes.length, 'Something changed before the answer');
      check(await one.page('press', "^don.t allow"), 'No way to refuse');
      await delay(10_000);
      check(!notes.length && !await one.question(), 'Something changed after a refusal');
      console.log('PASS refused, nothing changed');
      await task(one, 'first');
      console.log('PASS one question, hours read, form opened by address, typed, third page opened and pressed');
    });
    await step('again', async one => {
      await connected();
      await task(one, 'again');
      console.log('PASS the same after quitting and opening the app');

      // Stop while a press is on its way, at different moments. A Stop with
      // nothing pending proves nothing, so each round says what was pending.
      const rounds = [];
      for (const wait of [0, 40, 80, 120, 200, 300, 450, 700]) {
        const start = seenOn('Last step', 'press');
        await one.ask('PRESS');
        await until('two presses', async () => {
          if (await one.question()) await one.allow();
          return seenOn('Last step', 'press') >= start + 2;
        }, 120);
        const before = pressAsked;
        await until('the next press command', () => pressAsked !== before, 60);
        const asked = pressAsked;
        await delay(wait);
        const stopped = await one.page('stop');
        check(stopped, 'No stop button');
        await delay(12_000);
        const presses = notes.filter(note => note.text.startsWith('Last step: press'));
        // This press had landed before Stop if the page changed between the command and Stop.
        const landed = presses.some(note => note.at >= asked.at && note.at <= stopped);
        rounds.push({ wait, commandToStop: stopped - asked.at, pending: !landed, late: presses.filter(note => note.at > stopped).map(note => note.at - stopped) });
        console.log('Stop round: ' + JSON.stringify(rounds.at(-1)));
      }
      const late = rounds.filter(round => round.late.length);
      console.log('Stops with a press pending: ' + rounds.filter(round => round.pending).length + ' of ' + rounds.length);
      check(rounds.some(round => round.pending), 'No Stop met a pending press');
      check(!late.length, 'Pressed after Stop: ' + JSON.stringify(late));
      console.log('PASS nothing after Stop');
    });
    check(!seenOn('Listing form', 'password'), 'The password field changed');
    console.log('PASS password field untouched');
  } finally {
    console.log('Pages saw: ' + JSON.stringify(notes));
    await chrome?.close();
    site.close();
    site.closeAllConnections();
  }
}

// Types a message like a person and waits until the answer is on screen.
async function say(page, type, name, count) {
  await delay(3000); // the box takes text again a moment after an answer
  check(await page('focus') === true, 'No message box');
  const sent = Date.now();
  await type((count === 1 ? 'Remember' : 'And') + ' CODE-' + name + '-' + count + '.');
  const answered = await bounded(90_000, 'answer', page('answered', seen(name, count)));
  console.log('Message sent ' + (sent - launched) + ' ms after the start, answer on screen ' + (Date.now() - sent) + ' ms later');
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
        PROOF = join(await page('folder'), 'asked-first.txt');
        fs.rmSync(PROOF, { force: true });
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
  } else if (mode === 'local') {
    // Built-in Local with a browser open, five starts of the app. The model file
    // is already where the app keeps it. The first start is a fresh setup.
    const [browser, times = '5'] = process.argv.slice(5);
    const model = 'unsloth/Qwen3.5-2B-GGUF:Q4_K_M';
    const { openChrome } = await import('./mac-chrome.mjs');
    const chrome = await openChrome(browser);
    const read = (file, args) => spawnSync(file, args, { encoding: 'utf8' }).stdout ?? '';
    const memory = () => {
      const stat = read('/usr/bin/vm_stat', []);
      const size = Number(/page size of (\d+)/.exec(stat)?.[1]);
      const gib = names => Number((names.reduce((sum, name) => sum + Number(new RegExp(name + ':\\s+(\\d+)').exec(stat)?.[1]), 0) * size / 2 ** 30).toFixed(2));
      return { counted: gib(['Pages free', 'Pages speculative', 'Pages inactive']), pressure: read('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']).trim(),
        swap: /used = (\S+)/.exec(read('/usr/sbin/sysctl', ['-n', 'vm.swapusage']))?.[1] };
    };
    const refused = [];
    try {
      for (const url of ['https://en.wikipedia.org/wiki/Main_Page', 'https://github.com/', 'https://www.google.com/']) await chrome.open(url);
      await delay(15_000);
      await app(page => page('setup-local', { isBuiltin: false, id: 'onboarding:native-local:' + encodeURIComponent(model), name: 'Qwen3.5 2B (Local)', provider: 'local',
        codexProfileId: 'local', modelId: model, wireApi: 'chat', useResponsesApi: false }));
      for (let i = 1; i <= Number(times); i++) {
        await app(async (page, picture, type) => {
          const result = { start: i, windowMs: windowAt - launched };
          await delay(3000);
          check(await page('focus') === true, 'No message box');
          result.before = memory();
          const sent = Date.now();
          result.sentMs = sent - launched;
          await type('What is 7 plus 5? Reply with only the number.');
          let slowest = 0;
          let text = '';
          while (Date.now() - sent < 300_000) {
            await delay(500);
            const asked = Date.now();
            text = (await page('text')).split('Reply with only the number.').at(-1);
            slowest = Math.max(slowest, Date.now() - asked);
            result.context ??= /--ctx-size (\d+)/.exec(read('/bin/ps', ['-axww', '-o', 'args=']))?.[1];
            if (/not enough memory|close other apps|could not finish|request failed/i.test(text)) { result.refused = text.replace(/\s+/g, ' ').slice(0, 200); break; }
            if (/(^|\s)12(\s|$)/.test(text)) { result.answered = true; break; }
          }
          result.ms = Date.now() - sent;
          result.slowestWindowMs = slowest;
          result.after = memory();
          await picture(stateFile + '.' + i + '.png');
          console.log(JSON.stringify(result));
          if (!result.answered) { refused.push(i); result.diagnostic = await page('localchat', { profileId: 'onboarding:native-local:' + encodeURIComponent(model), model, workspace: process.env.HOME }).catch(e => String(e)); }
        });
      }
    } finally {
      await chrome.close();
    }
    check(!refused.length, 'No answer in start ' + refused.join(', '));
    console.log('Local answered in every start.');
  } else if (mode === 'old-macos') {
    // The line a person must find, and from which version on it must be gone.
    const lines = {
      'Built-in Local needs macOS 13.3': '13.3', 'press the shortcut to open the overlay, then type': '13.5',
      'Voice input and spoken replies need macOS 14': '14.0', 'Computer Use needs macOS 14': '14.0' };
    const older = (a, b) => a.localeCompare(b, 'en', { numeric: true }) < 0;
    const wrong = [];
    for (const version of Object.keys(OLD)) {
      oldMacos = version;
      try {
        await app(async page => {
          if (version === Object.keys(OLD)[0]) await page('setup', [CHATS.ALPHA]);
          check(await page('system') === OLD[version], 'The window does not believe the version: ' + await page('system'));
        });
        await app(async (page, picture, type, main) => {
          await say(page, type, 'ALPHA', 1);
          check(await page('focus') === true, 'No message box');
          await type('Please WHICH-SHELL now.');
          await delay(12_000);
          for (let i = 0; i < 3 && await page('press', '^allow once'); i++) await delay(4000);
          const pages = await page('settings');
          await picture(stateFile + '.' + version + '.png');
          const all = Object.values(pages).join('\n');
          console.log(version + ' settings pages: ' + Object.keys(pages).join(', '));
          for (const [line, from] of Object.entries(lines)) {
            const shown = all.includes(line);
            console.log(version + (shown ? ' shows: ' : ' does not show: ') + line);
            if (shown !== older(version, from)) wrong.push(version + ': ' + line);
          }
          const loaded = await main(() => process.report.getReport().sharedObjects.filter(file => file.includes('.app/Contents/Resources')));
          const extra = loaded.map(file => file.split('/').at(-1)).filter(name => /libnut|onnxruntime/.test(name) && older(version, '14.0') || /uiohook/.test(name) && older(version, '13.5'));
          if (extra.length) wrong.push(version + ' loaded ' + extra.join(', '));
          const programs = spawnSync('/bin/ps', ['-axo', 'comm='], { encoding: 'utf8' }).stdout.split('\n').filter(line => /cua-driver|llama-server/.test(line));
          if (programs.length && older(version, '13.0')) wrong.push(version + ' runs ' + programs.join(', '));
        });
      } catch (error) {
        wrong.push(version + ': ' + error.message);
      }
    }
    check(!wrong.length, wrong.join(' | '));
    console.log('Every switched-off feature says so, and nothing newer is loaded.');
  } else if (mode === 'chrome') {
    await controlChrome(process.argv[5]);
  } else if (mode === 'updates') {
    await app(async (page, picture, type, main) => {
      // The app lists its suggestion for this computer first.
      console.log('Local models offered: ' + JSON.stringify(await page('models').catch(String)));
      const real = await bounded(90_000, 'update check', page('check-for-updates'));
      console.log('Real update address: ' + JSON.stringify(real));
      // Until the first version is published there, the address has nothing to offer.
      check(!real.error || /could not complete the request/.test(real.error), 'The update check fails: ' + real.error);
      check(await main(localFeed, 'http://127.0.0.1:' + PORT + '/feed') > 0, 'The app does not listen for updates');
      const next = await bounded(120_000, 'update download', page('check-for-updates'));
      check(next.ready === NEXT, 'A newer version is not fetched: ' + JSON.stringify(next));
      console.log('The app finds, fetches and offers a newer version.');
    });
  } else if (mode === 'next') {
    // A person presses the button of the update message. The app then quits,
    // replaces itself and opens again without this script.
    await app(async (page, picture, type, main) => {
      check(await main(localFeed, 'http://127.0.0.1:' + PORT + '/feed') > 0, 'The app does not listen for updates');
      const next = await bounded(600_000, 'update download', page('check-for-updates'));
      check(next.ready, 'The newer version is not offered: ' + JSON.stringify(next));
      console.log('Offered: ' + next.ready);
      await delay(3000);
      await picture(stateFile + '.offer.png');
      const pressed = await page('press', '^restart').catch(error => /context was destroyed|disconnected/i.test(error.message) ? 'Restart, and the window closed at once' : null);
      check(pressed, 'No button to update. The window says: ' + (await page('text')).replace(/\s+/g, ' ').slice(-400));
      console.log('Pressed: ' + pressed);
    }, true);
    console.log('The app closed itself to update.');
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
