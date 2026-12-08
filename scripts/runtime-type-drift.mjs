#!/usr/bin/env node
// Reports drift between the app-server protocol types a runtime generates and
// the types Workstation is built against, limited to the type names
// Workstation's source actually uses.
//
//   node scripts/runtime-type-drift.mjs --runtime /path/to/candidate/interpreter \
//     [--reference-runtime /path/to/reference/interpreter | --reference-dir <dir>] [--json out.json]
//
// The reference defaults to server/handlers/codex-generated-types, which
// `pnpm run ensure:codex-generated-types` generates from the pinned runtime.
// Types come from `<runtime> app-server generate-ts --out <dir>` (the same
// command scripts/generate-codex-schemas.ts runs). Exit status: 0 no drift,
// 1 drift found, 2 usage or generation error.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_REFERENCE = path.join(ROOT, 'server', 'handlers', 'codex-generated-types');
const SOURCE_DIRS = ['src', 'server', 'shared', 'agent', 'electron', 'packages', 'apps'];
const SKIP_DIRS = new Set(['node_modules', 'codex-generated-types', 'dist', 'dist-electron', '.git']);

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      if (!argv[index + 1]) throw new Error(`${arg} needs a value`);
      index += 1;
      return argv[index];
    };
    if (arg === '--runtime') options.runtime = next();
    else if (arg === '--reference-runtime') options.referenceRuntime = next();
    else if (arg === '--reference-dir') options.referenceDir = next();
    else if (arg === '--json') options.json = next();
    else if (arg === '--') continue;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

/** Generates TS types from a runtime into a fresh directory, with a throwaway
 * home so the runtime reads no user configuration. */
function generate(binary) {
  const out = mkdtempSync(path.join(tmpdir(), 'runtime-types-'));
  const home = mkdtempSync(path.join(tmpdir(), 'runtime-types-home-'));
  try {
    execFileSync(binary, ['app-server', 'generate-ts', '--out', out], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { PATH: process.env.PATH ?? '', HOME: home, CODEX_HOME: home, INTERPRETER_HOME: home, OPEN_INTERPRETER_HOME: home },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return out;
}

function sourceFiles(dir, files = []) {
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, files);
    else if (/\.(ts|tsx|mts|cts)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) files.push(full);
  }
  return files;
}

/** Generated type files Workstation's application code (not its tests) references, as paths relative to the
 * generated root (for example `v2/Thread.ts` or `ServerNotification.ts`). */
export function usedTypeFiles(root = ROOT) {
  const used = new Map();
  const note = (file, where) => {
    if (!used.has(file)) used.set(file, new Set());
    used.get(file).add(where);
  };
  for (const file of SOURCE_DIRS.flatMap((dir) => sourceFiles(path.join(root, dir)))) {
    const text = readFileSync(file, 'utf8');
    const where = path.relative(root, file);
    for (const match of text.matchAll(/\bv2\.([A-Z][A-Za-z0-9_]*)/g)) note(`v2/${match[1]}.ts`, where);
    const importPattern = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]*codex-generated-types(?:\/[^'"]*)?)['"]/g;
    for (const match of text.matchAll(importPattern)) {
      const sub = match[2].replace(/^.*codex-generated-types\/?/, '').replace(/\.(ts|js)$/, '');
      const names = match[1].split(',').map((name) => name.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]).filter(Boolean);
      if (sub && sub !== 'index' && sub !== 'v2/index') {
        note(`${sub}.ts`, where);
        continue;
      }
      const prefix = sub === 'v2/index' ? 'v2/' : '';
      for (const name of names) if (name !== 'v2') note(`${prefix}${name}.ts`, where);
    }
  }
  return used;
}

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function splitTopLevel(body, separator) {
  const parts = [];
  let depth = 0;
  let current = '';
  let quote = null;
  for (const char of body) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if ('{[(<'.includes(char)) depth += 1;
    else if ('}])>'.includes(char)) depth -= 1;
    if (char === separator && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** A comparable shape for one generated type: object fields, union members,
 * or the normalized declaration text. */
function describe(file) {
  if (!existsSync(file)) return null;
  const text = stripComments(readFileSync(file, 'utf8')).replace(/^import .*$/gm, '');
  const match = /export type \w+\s*=\s*([\s\S]*);\s*$/.exec(text.trim());
  const body = (match ? match[1] : text).replace(/\s+/g, ' ').trim();
  if (/^\{.*\}$/.test(body) && !splitTopLevel(body, '|').some((part, _i, all) => all.length > 1)) {
    const fields = {};
    for (const field of splitTopLevel(body.slice(1, -1), ',')) {
      const colon = field.indexOf(':');
      if (colon > 0) fields[field.slice(0, colon).trim()] = field.slice(colon + 1).trim();
    }
    return { kind: 'object', fields };
  }
  const members = splitTopLevel(body, '|');
  if (members.length > 1) return { kind: 'union', members: members.map((member) => member.replace(/\s+/g, ' ')) };
  return { kind: 'text', text: body };
}

function compare(reference, candidate) {
  if (!reference && !candidate) return ['missing in both the reference and the candidate (the application imports a type neither generates)'];
  if (!candidate) return ['missing in the candidate runtime'];
  if (!reference) return ['missing in the reference types (new in the candidate)'];
  if (reference.kind !== candidate.kind) return [`shape changed from ${reference.kind} to ${candidate.kind}`];
  const lines = [];
  if (reference.kind === 'object') {
    for (const [name, type] of Object.entries(reference.fields)) {
      if (!(name in candidate.fields)) lines.push(`- ${name}: ${type}`);
      else if (candidate.fields[name] !== type) lines.push(`~ ${name}: ${type}  =>  ${candidate.fields[name]}`);
    }
    for (const [name, type] of Object.entries(candidate.fields)) {
      if (!(name in reference.fields)) lines.push(`+ ${name}: ${type}`);
    }
  } else if (reference.kind === 'union') {
    const before = new Set(reference.members);
    const after = new Set(candidate.members);
    for (const member of before) if (!after.has(member)) lines.push(`- ${member.slice(0, 240)}`);
    for (const member of after) if (!before.has(member)) lines.push(`+ ${member.slice(0, 240)}`);
  } else if (reference.text !== candidate.text) {
    lines.push(`~ ${reference.text.slice(0, 240)}  =>  ${candidate.text.slice(0, 240)}`);
  }
  return lines.length ? lines : null;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.runtime) {
    console.error('Usage: node scripts/runtime-type-drift.mjs --runtime <binary> [--reference-runtime <binary> | --reference-dir <dir>] [--json out.json]');
    process.exit(2);
  }
  const cleanup = [];
  try {
    const candidateDir = generate(path.resolve(options.runtime));
    cleanup.push(candidateDir);
    let referenceDir = options.referenceDir ? path.resolve(options.referenceDir) : DEFAULT_REFERENCE;
    if (options.referenceRuntime) {
      referenceDir = generate(path.resolve(options.referenceRuntime));
      cleanup.push(referenceDir);
    }
    if (!existsSync(referenceDir)) {
      console.error(`Reference types not found at ${referenceDir}; run \`pnpm run ensure:codex-generated-types\` or pass --reference-runtime.`);
      process.exit(2);
    }

    const used = usedTypeFiles();
    const report = [];
    for (const [file, users] of [...used.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const diff = compare(describe(path.join(referenceDir, file)), describe(path.join(candidateDir, file)));
      if (diff) report.push({ type: file.replace(/\.ts$/, ''), usedIn: [...users].sort().slice(0, 5), changes: diff });
    }

    console.log(`Workstation uses ${used.size} generated protocol types; ${report.length} differ.`);
    for (const entry of report) {
      console.log(`\n${entry.type}  (used in ${entry.usedIn.join(', ')}${entry.usedIn.length === 5 ? ', ...' : ''})`);
      for (const line of entry.changes) console.log(`  ${line}`);
    }
    if (options.json) {
      writeFileSync(path.resolve(options.json), `${JSON.stringify({ usedTypes: used.size, drift: report }, null, 2)}\n`);
    }
    process.exitCode = report.length ? 1 : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  } finally {
    for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
