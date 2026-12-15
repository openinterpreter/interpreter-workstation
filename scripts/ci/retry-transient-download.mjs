#!/usr/bin/env node
// Retry only a transient download failure. Assertion, build and authentication
// failures always retain their original nonzero result without another run.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const MAX_CAPTURE = 32 * 1024;
const MAX_ATTEMPTS = 3;
const ELECTRON = 'node_modules/electron/install.js';

export function isTransientDownloadFailure(output) {
  return /(?:HTTPError:\s*Response code|Response code|curl:\s*\(22\)\s*The requested URL returned error:)\s*(?:502|503|504)\b/i.test(output);
}

// Electron prints only the stack when Undici loses a response mid-transfer.
// Require that specific stack alone, not a generic fetch error or a signal.
function isInterruptedElectronDownload(script, result) {
  if (script !== ELECTRON || result.code !== 1) return false;
  const [message, ...stack] = (result.tail ?? '').trim().split(/\r?\n/);
  return message === 'TypeError: terminated'
    && stack[0]?.startsWith('    at Fetch.onAborted (node:internal/deps/undici/')
    && stack.every(line => line.startsWith('    at '))
    && stack.some(line => line.startsWith('    at TLSSocket.<anonymous> (node:internal/deps/undici/'));
}

export async function retryTransientDownload(script, args, options = {}) {
  const attempts = options.attempts ?? MAX_ATTEMPTS;
  const delay = options.delay ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const execute = options.execute ?? ((file, argv, env) => new Promise(resolve => {
    const child = spawn(process.execPath, [file, ...argv], { env, stdio: ['inherit', 'pipe', 'pipe'] });
    let tail = '';
    const collect = (chunk, output) => {
      output.write(chunk);
      tail = (tail + chunk.toString('utf8')).slice(-MAX_CAPTURE);
    };
    child.stdout.on('data', chunk => collect(chunk, process.stdout));
    child.stderr.on('data', chunk => collect(chunk, process.stderr));
    child.on('error', () => resolve({ code: 1, tail: '' }));
    child.on('close', (code, signal) => resolve({ code: code ?? 1, signal, tail }));
  }));
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > MAX_ATTEMPTS) {
    throw new Error('Invalid download attempt bound.');
  }
  for (let attempt = 1; attempt <= attempts; attempt++) {
    // @electron/get 5 reads cacheRoot, not the old force flag. Give each
    // retry an empty cache; keep the pinned installer and checksum checks.
    const cache = script === ELECTRON && attempt > 1
      ? await mkdtemp(path.join(tmpdir(), 'electron-retry-')) : undefined;
    let result;
    try {
      result = await execute(script, args, cache ? { ...process.env, electron_config_cache: cache } : process.env);
    } finally {
      if (cache) await rm(cache, { recursive: true, force: true, maxRetries: 3 });
    }
    if (result.code === 0 && !result.signal) return 0;
    if (result.signal || attempt === attempts
      || !(isTransientDownloadFailure(result.tail) || isInterruptedElectronDownload(script, result))) {
      return result.code || 1;
    }
    process.stderr.write(`[download] Transient download failure; retrying ${attempt + 1}/${attempts}.\n`);
    await delay(attempt * 2_000);
  }
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [script, ...args] = process.argv.slice(2);
  if (!script || ![ELECTRON, 'scripts/download-pdfcpu.mjs'].includes(script)) {
    process.stderr.write('Only pinned Electron or pdfcpu download scripts are supported.\n');
    process.exitCode = 2;
  } else {
    process.exitCode = await retryTransientDownload(script, args);
  }
}
