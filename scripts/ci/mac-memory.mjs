// Measures the packaged local engine on this Mac: how much memory it takes at a
// given context, how fast it answers, and whether the computer stays usable.
// usage: node mac-memory.mjs <engine> <model.gguf> <result.json>
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { openChrome } from './mac-chrome.mjs';

const [engine, model, out, browser = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] = process.argv.slice(2);
const MIB = 1024 * 1024;
const run = (file, args) => spawnSync(file, args, { encoding: 'utf8', timeout: 20_000 });
const number = (text, pattern) => Number(pattern.exec(text ?? '')?.[1] ?? NaN);
const sysctl = (name) => run('/usr/sbin/sysctl', ['-n', name]).stdout?.trim();

// Everything here is read as the ordinary user.
function system() {
  const stat = run('/usr/bin/vm_stat', []).stdout;
  const page = number(stat, /page size of (\d+)/);
  const pages = (name) => Math.round((number(stat, new RegExp(`${name}:\\s+(\\d+)`)) * page) / MIB);
  return {
    freeAndInactive: pages('Pages free') + pages('Pages speculative') + pages('Pages inactive'),
    fileCache: pages('File-backed pages'),
    wired: pages('Pages wired down'),
    compressed: pages('Pages occupied by compressor'),
    swapUsed: number(sysctl('vm.swapusage'), /used = ([\d.]+)M/),
    swapouts: number(stat, /Swapouts:\s+(\d+)/),
    level: Number(sysctl('kern.memorystatus_level')),
    pressure: Number(sysctl('kern.memorystatus_vm_pressure_level')),
  };
}

function engineMemory(pid) {
  const text = run('/usr/bin/footprint', ['-p', String(pid)]).stdout ?? '';
  const size = (label) => {
    const [, value, unit] = new RegExp(`${label}:\\s+([\\d.]+)\\s*(KB|MB|GB)`, 'i').exec(text) ?? [];
    return value ? Math.round(Number(value) * { KB: 1 / 1024, MB: 1, GB: 1024 }[unit.toUpperCase()]) : null;
  };
  return {
    resident: Math.round(Number(run('/bin/ps', ['-o', 'rss=', '-p', String(pid)]).stdout) / 1024),
    footprint: size('phys_footprint') ?? size('Footprint'),
    footprintPeak: size('phys_footprint_peak'),
  };
}

const report = { ram: Number(sysctl('hw.memsize')) / MIB, arch: process.arch, macos: run('/usr/bin/sw_vers', ['-productVersion']).stdout?.trim(), runs: [] };
const chrome = await openChrome(browser);
// How long the open browser needs for a small piece of work. It stalls when the computer does.
async function browserAnswers() {
  const start = Date.now();
  await chrome.version();
  return Date.now() - start;
}

// About 1,300 tokens, like the instructions the app sends along.
const long = Array.from({ length: 90 }, (_, i) => `Rule ${i + 1}: keep the notes of day ${i + 1} short and exact.`).join('\n');

async function measure(context) {
  const result = { context, samples: [], errors: [] };
  report.runs.push(result);
  let phase = 'idle';
  let bad = 0;
  let stop = '';
  let child;
  const sample = async () => {
    const s = { t: Date.now(), phase, ...system(), ...(child ? engineMemory(child.pid) : {}), browser: await browserAnswers().catch(() => 30_000) };
    result.samples.push(s);
    bad = s.pressure > 1 || s.browser > 3000 ? bad + 1 : 0;
    if (bad >= 5) stop = s.pressure > 1 ? 'sustained memory pressure' : 'the browser stalls';
    return s;
  };
  for (let i = 0; i < 3; i++) await sample();
  const port = 18081;
  phase = 'load';
  const begun = Date.now();
  child = spawn(engine, ['--model', model, '--host', '127.0.0.1', '--port', String(port), '--jinja', '--no-webui',
    '--ctx-size', String(context), '--batch-size', '256', '--ubatch-size', '128', '--threads', '3', '--threads-batch', '3'],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  let tail = '';
  child.stderr.on('data', (chunk) => { tail = (tail + chunk).slice(-3000); });
  let watching = true;
  const watcher = (async () => { while (watching && child.exitCode === null && !child.signalCode) { await sample(); await delay(1000); } })();
  try {
    for (;;) {
      if (child.exitCode !== null || child.signalCode) throw new Error('The engine stopped: ' + (child.signalCode ?? child.exitCode));
      if (Date.now() - begun > 120_000) throw new Error('The engine does not get ready');
      if ((await fetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.ok) break;
      await delay(250);
    }
    result.loadMs = Date.now() - begun;
    phase = 'prompt';
    const abort = new AbortController();
    const start = Date.now();
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: abort.signal,
      body: JSON.stringify({ stream: true, max_tokens: 400, chat_template_kwargs: { enable_thinking: false },
        messages: [{ role: 'system', content: long }, { role: 'user', content: 'Write a story of about 500 words about a lighthouse.' }] }),
    });
    const text = new TextDecoder();
    let chunks = 0;
    let answer = '';
    let buffer = '';
    for await (const part of response.body) {
      buffer += text.decode(part, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const content = line.startsWith('data: {') ? JSON.parse(line.slice(6)).choices?.[0]?.delta?.content : null;
        if (!content) continue;
        if (!chunks++) { result.firstTokenMs = Date.now() - start; phase = 'answer'; }
        answer += content;
      }
      if (stop) { abort.abort(); throw new Error('Stopped: ' + stop); }
    }
    result.answerMs = Date.now() - start - result.firstTokenMs;
    result.tokens = chunks;
    result.answerStart = answer.slice(0, 160);
  } catch (error) {
    result.errors.push(String(error.message ?? error), tail.slice(-1200));
  } finally {
    watching = false;
    await watcher;
    child.kill('SIGKILL');
    child = undefined;
    phase = 'after';
    await delay(3000);
    await sample();
  }
  return !stop && !result.errors.length;
}

const peak = (samples, key) => Math.max(...samples.map((s) => s[key]).filter(Number.isFinite));
const least = (samples, key) => Math.min(...samples.map((s) => s[key]).filter(Number.isFinite));
try {
  for (const url of ['https://en.wikipedia.org/wiki/Main_Page', 'https://github.com/', 'https://www.google.com/']) await chrome.open(url);
  await delay(15_000);
  for (const context of [4096, 8192]) if (!await measure(context)) break;
} finally {
  await chrome.close();
  fs.writeFileSync(out, JSON.stringify(report));
}
for (const { context, samples, errors, ...rest } of report.runs) {
  console.log(JSON.stringify({ context, ...rest, errors }));
  for (const phase of ['idle', 'load', 'prompt', 'answer', 'after']) {
    const of = samples.filter((s) => s.phase === phase);
    if (of.length) console.log(phase.padEnd(7), JSON.stringify({ samples: of.length, leastFreeAndInactive: least(of, 'freeAndInactive'), leastLevel: least(of, 'level'),
      worstPressure: peak(of, 'pressure'), mostCompressed: peak(of, 'compressed'), swapUsed: peak(of, 'swapUsed'), resident: peak(of, 'resident'),
      footprint: peak(of, 'footprint'), footprintPeak: peak(of, 'footprintPeak'), slowestBrowserMs: peak(of, 'browser') }));
  }
}
