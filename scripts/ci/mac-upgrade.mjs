// Old chats must survive an update. Drives the packaged app, unmodified, the
// way its own window does. A model server on this machine answers, so no
// account, key or outside service is involved.
// usage: node mac-upgrade.mjs create|check|again <app executable> <state.json>
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
  BRAVO: { ...common, id: 'upgrade-check-chat', name: 'Upgrade check chat', provider: 'api', apiFormat: 'openai',
    baseURL: URL_V1, apiKey: 'local', wireApi: 'chat', useResponsesApi: false },
  CHARLIE: { ...common, id: 'upgrade-check-responses', name: 'Upgrade check responses', provider: 'api',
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

const seen = (name, count) => reply(Array.from({ length: count }, (_, i) => 'CODE-' + name + '-' + (i + 1)).join());

function modelServer() {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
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
      res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'local' }] }));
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
  if (step === 'chat') {
    const response = await http('/api/agent/chat/stream', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(arg) });
    return { status: response.status, text: await response.text() };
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
  if (step === 'open') {
    const row = await wait('chat ' + arg.title, () => [...document.querySelectorAll('body *')]
      .findLast(e => e.textContent.trim().startsWith(arg.title) && !e.children.length && visible(e)), 30);
    row.click();
    await wait('old answer', () => document.body.innerText.includes(arg.answer), 30);
    await new Promise(r => setTimeout(r, 4000));
    return document.body.innerText.includes('Request failed') ? /Request failed[^]{0,120}/.exec(document.body.innerText)[0].replace(/\s+/g, ' ') : 'ok';
  }
  if (step === 'focus') {
    const box = await wait('message box', () => [...document.querySelectorAll('textarea, [contenteditable="true"]')].filter(visible).at(-1), 10);
    box.focus();
    return document.activeElement === box;
  }
  if (step === 'answered') {
    await wait(arg, () => document.body.innerText.includes(arg), 60);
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
    await work(page, picture, type);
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

function events(text) {
  return text.trim().split(/\r?\n\r?\n/).flatMap(block => {
    const found = /^event: (\w+)\r?\ndata: (.+)$/.exec(block);
    return found ? [{ event: found[1], data: JSON.parse(found[2]) }] : [];
  });
}

async function say(page, workspace, profile, message, threadId) {
  const result = await bounded(240_000, 'answer', page('chat', {
    profileId: profile, model: MODEL, workspacePath: workspace, message, clientUserMessageId: randomUUID(),
    ...(threadId ? { threadId } : {}),
  }));
  const all = events(result.text);
  const last = all.at(-1);
  check(result.status === 200 && last?.event === 'completed' && !last.data.error,
    'No answer: ' + result.status + ' ' + result.text.slice(-600));
  const final = all.findLast(e => e.event === 'final')?.data.text ?? '';
  return { thread: all.find(e => e.event === 'thread')?.data.threadId ?? threadId, final };
}

const server = await modelServer();
let code = 0;
try {
  if (mode === 'create') {
    const workspace = join(homedir(), 'upgrade-check');
    fs.mkdirSync(workspace, { recursive: true });
    const threads = [];
    await app(async (page, picture) => {
      await page('setup', Object.values(CHATS));
      for (const [name, { id: profile }] of Object.entries(CHATS)) {
        const first = await say(page, workspace, profile, 'Remember CODE-' + name + '-1.');
        check(first.final.includes('CODE-' + name + '-1'), 'Wrong first answer: ' + first.final);
        const second = await say(page, workspace, profile, 'And CODE-' + name + '-2.', first.thread);
        check(second.thread === first.thread && second.final.includes('CODE-' + name + '-1') &&
          second.final.includes('CODE-' + name + '-2'), 'Wrong second answer: ' + second.final);
        threads.push({ name, id: first.thread });
        console.log('Chat created: ' + name);
      }
      await picture(stateFile + '.png');
    });
    fs.writeFileSync(stateFile, JSON.stringify({ workspace, threads }));
  } else if (mode === 'check' || mode === 'again') {
    const count = mode === 'check' ? 2 : 3; // messages already in each chat
    const { workspace, threads } = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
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
          check(await page('focus') === true, 'No message box');
          await type('Now CODE-' + name + '-' + (count + 1) + '.');
          const answered = await bounded(90_000, 'answer', page('answered', seen(name, count + 1)));
          if (answered !== 'ok') problems.push(name + ': error after continuing. ' + answered);
          else console.log('Old chat continued: ' + name);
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
