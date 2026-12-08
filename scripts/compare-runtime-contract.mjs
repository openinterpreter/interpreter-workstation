#!/usr/bin/env node
// Compares two runtime contract results (written by the runtime contract
// suite through INTERPRETER_CONTRACT_RESULT or --result).
//
//   node scripts/compare-runtime-contract.mjs <baseline.json> <candidate.json>
//
// Exits 1 when a method that passes in the baseline does not pass in the
// candidate. Methods the candidate run did not execute (a filtered run) are
// counted, not treated as regressions. Every other change is listed.
import { readFileSync } from 'node:fs';

const [baselinePath, candidatePath] = process.argv.slice(2);
if (!baselinePath || !candidatePath) {
  console.error('Usage: node scripts/compare-runtime-contract.mjs <baseline.json> <candidate.json>');
  process.exit(2);
}

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const baseline = read(baselinePath);
const candidate = read(candidatePath);
const methods = [...new Set([...Object.keys(baseline.methods), ...Object.keys(candidate.methods)])];

console.log(`baseline:  ${baseline.runtime?.version ?? '?'} ${JSON.stringify(baseline.summary)}`);
console.log(`candidate: ${candidate.runtime?.version ?? '?'} ${JSON.stringify(candidate.summary)}`);

const regressions = [];
const changes = [];
const notRun = [];
for (const method of methods) {
  const before = baseline.methods[method];
  const after = candidate.methods[method];
  if (!before || !after) {
    changes.push(`${method}: ${before ? 'removed from' : 'added to'} the suite`);
    continue;
  }
  if (before.status === after.status && (before.reason ?? '') === (after.reason ?? '')) continue;
  if (after.status === 'skip' && (after.reason ?? '').startsWith('not run')) {
    notRun.push(method);
    continue;
  }
  const line = `${method}: ${before.status} -> ${after.status}${after.reason ? ` (${after.reason})` : ''}`;
  if (before.status === 'pass' && after.status !== 'pass') regressions.push(line);
  else changes.push(line);
}

if (regressions.length) {
  console.log(`\nRegressions (${regressions.length}):`);
  for (const line of regressions) console.log(`  ${line}`);
}
if (changes.length) {
  console.log(`\nOther changes (${changes.length}):`);
  for (const line of changes) console.log(`  ${line}`);
}
if (notRun.length) console.log(`\nNot run in the candidate result: ${notRun.length} methods.`);
if (!regressions.length && !changes.length) console.log('\nNo differences in the methods that ran.');
process.exit(regressions.length ? 1 : 0);
