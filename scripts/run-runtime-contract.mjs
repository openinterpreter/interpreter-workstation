#!/usr/bin/env node
// Runs the runtime contract suite (src/lib/codex/runtime-contract) against one
// runtime binary. Opt-in: it never runs as part of `pnpm run test:unit`.
//
//   pnpm run test:runtime-contract -- --runtime /path/to/interpreter \
//     [--result contract-result.json] [--group providers-and-models]... \
//     [--allow-network]
//
// INTERPRETER_CONTRACT_RUNTIME and INTERPRETER_CONTRACT_RESULT may be used
// instead of --runtime and --result. On Linux the suite runs in a private
// network namespace with only loopback, so the runtime cannot reach any
// service; elsewhere (or with --allow-network) it relies on the suite's
// loopback-only configuration.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUITE = 'src/lib/codex/runtime-contract/runtime-contract.contract.test.ts';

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

const options = parseArgs(process.argv.slice(2));
const runtime = path.resolve(options.runtime ?? process.env.INTERPRETER_CONTRACT_RUNTIME ?? '');
if (!options.runtime && !process.env.INTERPRETER_CONTRACT_RUNTIME) {
  console.error('Set --runtime /path/to/interpreter or INTERPRETER_CONTRACT_RUNTIME.');
  process.exit(2);
}
if (!existsSync(runtime)) {
  console.error(`Runtime binary not found: ${runtime}`);
  process.exit(2);
}

const env = { ...process.env, INTERPRETER_CONTRACT_RUNTIME: runtime };
// The suite selects the binary itself; an inherited override must not leak in.
delete env.INTERPRETER_OIX_PATH;
const result = options.result ?? process.env.INTERPRETER_CONTRACT_RESULT;
if (result) env.INTERPRETER_CONTRACT_RESULT = path.resolve(result);

const bunArgs = ['test', SUITE];
if (options.groups.length) {
  // Bun matches against "<describe> <test>"; a group name followed by a space
  // selects that describe block.
  bunArgs.push('-t', `(${options.groups.map((group) => group.replace(/[^\w-]/g, '')).join('|')}) `);
}

let command = 'bun';
let args = bunArgs;
if (!options.allowNetwork) {
  if (canIsolateNetwork()) {
    const quoted = bunArgs.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
    command = 'unshare';
    args = ['-rn', 'sh', '-c', `ip link set lo up && exec bun ${quoted}`];
    console.log('[runtime-contract] running in a private network namespace (loopback only)');
  } else {
    console.warn('[runtime-contract] network isolation unavailable here; the suite configures only loopback endpoints');
  }
}

const child = spawn(command, args, { cwd: ROOT, env, stdio: 'inherit' });
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
child.on('error', (error) => {
  console.error(error.message);
  process.exit(1);
});
