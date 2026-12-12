#!/usr/bin/env node
// Runs the runtime contract suite (src/lib/codex/runtime-contract) against one
// runtime binary. Opt-in: it never runs as part of `pnpm run test:unit`.
//
//   pnpm run test:runtime-contract -- --runtime /path/to/interpreter \
//     [--result contract-result.json] [--group providers-and-models]... \
//     [--timeout-ms 900000] [--allow-network]
//
// INTERPRETER_CONTRACT_RUNTIME and INTERPRETER_CONTRACT_RESULT may be used
// instead of --runtime and --result. The suite runs in a private network
// namespace with only loopback (Linux, unprivileged user namespaces, `unshare`
// and `ip`); where that is unavailable the runner refuses unless
// --allow-network is given. The whole run has a time limit; when it expires
// the run is killed and every check that had not reported is recorded as
// failed with reason "run timed out". Temporary files live in a directory of
// this run and are removed in every case.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUITE = 'src/lib/codex/runtime-contract/runtime-contract.contract.test.ts';
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

function parseArgs(argv) {
  const options = { groups: [], allowNetwork: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (!next) throw new Error(`${arg} needs a value`);
      index += 1;
      return next;
    };
    if (arg === '--runtime') options.runtime = value();
    else if (arg === '--result') options.result = value();
    else if (arg === '--group') options.groups.push(value());
    else if (arg === '--timeout-ms') options.timeoutMs = Number(value());
    else if (arg === '--allow-network') options.allowNetwork = true;
    else if (arg === '--') continue;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function canIsolateNetwork() {
  if (process.platform !== 'linux') return false;
  const probe = spawnSync('unshare', ['-rn', 'sh', '-c', 'ip link set lo up'], { stdio: 'ignore' });
  return probe.status === 0;
}

/** Makes the result file tell the truth about an interrupted run. */
export function finalizeResult(resultPath, { timedOut }) {
  if (!existsSync(resultPath)) {
    writeFileSync(resultPath, `${JSON.stringify({
      schema: 2,
      error: timedOut ? 'run timed out before the suite wrote a result' : 'the suite wrote no result',
      timedOut,
      methods: {},
    }, null, 2)}\n`);
    return;
  }
  if (!timedOut) return;
  const result = JSON.parse(readFileSync(resultPath, 'utf8'));
  for (const entry of Object.values(result.methods ?? {})) {
    if (entry.recorded === false && entry.status === 'fail') entry.reason = 'run timed out';
  }
  result.timedOut = true;
  const statuses = Object.values(result.methods ?? {}).map((entry) => entry.status);
  result.summary = {
    total: statuses.length,
    pass: statuses.filter((status) => status === 'pass').length,
    fail: statuses.filter((status) => status === 'fail').length,
    skip: statuses.filter((status) => status === 'skip').length,
  };
  writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const runtimeArg = options.runtime ?? process.env.INTERPRETER_CONTRACT_RUNTIME;
  if (!runtimeArg) {
    console.error('Set --runtime /path/to/interpreter or INTERPRETER_CONTRACT_RUNTIME.');
    process.exit(2);
  }
  const runtime = path.resolve(runtimeArg);
  if (!existsSync(runtime)) {
    console.error(`Runtime binary not found: ${runtime}`);
    process.exit(2);
  }
  const timeoutMs = options.timeoutMs ?? Number(process.env.INTERPRETER_CONTRACT_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000) {
    console.error('--timeout-ms must be an integer of at least 10000.');
    process.exit(2);
  }

  const isolated = canIsolateNetwork();
  if (!isolated && !options.allowNetwork) {
    console.error('[runtime-contract] cannot isolate the network here (needs Linux user namespaces, `unshare` and `ip`).');
    console.error('[runtime-contract] refusing to run with real network access; pass --allow-network to run anyway.');
    process.exit(2);
  }

  const runDir = mkdtempSync(path.join(tmpdir(), 'runtime-contract-run-'));
  const requested = options.result ?? process.env.INTERPRETER_CONTRACT_RESULT;
  const resultPath = requested ? path.resolve(requested) : path.join(runDir, 'result.json');
  rmSync(resultPath, { force: true });
  const cleanup = () => rmSync(runDir, { recursive: true, force: true });

  const env = {
    ...process.env,
    INTERPRETER_CONTRACT_RUNTIME: runtime,
    INTERPRETER_CONTRACT_RESULT: resultPath,
    INTERPRETER_CONTRACT_NETWORK: isolated ? 'isolated' : 'open',
    // Every temporary directory of the suite and the runtime lands here.
    TMPDIR: runDir,
  };
  // The suite selects the binary itself; an inherited override must not leak in.
  delete env.INTERPRETER_OIX_PATH;
  if (options.groups.length) env.INTERPRETER_CONTRACT_GROUPS = options.groups.join(',');
  else delete env.INTERPRETER_CONTRACT_GROUPS;

  const bunArgs = ['test', SUITE];
  let command = 'bun';
  let args = bunArgs;
  if (isolated) {
    command = 'unshare';
    args = ['-rn', 'sh', '-c', `ip link set lo up && exec bun ${bunArgs.join(' ')}`];
    console.log('[runtime-contract] running in a private network namespace (loopback only)');
  } else {
    console.warn('[runtime-contract] running WITH network access (--allow-network)');
  }

  // A process group of its own, so a timeout kills the runtime processes too.
  const child = spawn(command, args, { cwd: ROOT, env, stdio: 'inherit', detached: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    console.error(`[runtime-contract] run timed out after ${timeoutMs} ms; killing it`);
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }, timeoutMs);
  const interrupt = () => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);

  child.on('exit', (code, signal) => {
    clearTimeout(timer);
    let exitCode = code ?? (signal ? 1 : 0);
    try {
      finalizeResult(resultPath, { timedOut });
      if (requested) console.log(`[runtime-contract] result: ${resultPath}`);
    } finally {
      cleanup();
    }
    if (timedOut) exitCode = 1;
    process.exit(exitCode);
  });
  child.on('error', (error) => {
    clearTimeout(timer);
    console.error(error.message);
    cleanup();
    process.exit(1);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
