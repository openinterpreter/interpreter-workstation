#!/usr/bin/env node
// Compares two runtime contract results (written by the runtime contract
// suite; see scripts/run-runtime-contract.mjs).
//
//   node scripts/compare-runtime-contract.mjs <baseline.json> <candidate.json>
//
// Exit 1 (gate failed) when:
// - the candidate has no usable result, timed out, or a group's setup failed;
// - a baseline name is absent from the candidate;
// - a baseline pass is not a pass in the candidate, unless its group was left
//   out on purpose: absent from the candidate's requestedGroups AND recorded
//   with the "not run: group not requested" reason.
// Every other difference (a changed fail reason, a new pass, a new name) is
// listed; it does not fail the gate.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const NOT_REQUESTED_REASON = 'not run: group not requested';

export function compareResults(baseline, candidate) {
  const blocking = [];
  const regressions = [];
  const changes = [];
  const filtered = [];

  if (!candidate || typeof candidate !== 'object' || !candidate.methods || candidate.error) {
    blocking.push(`candidate has no usable result${candidate?.error ? `: ${candidate.error}` : ''}`);
  }
  if (candidate?.timedOut) blocking.push('candidate run timed out');
  for (const [group, reason] of Object.entries(candidate?.setupFailures ?? {})) {
    blocking.push(`candidate setup failed for group ${group}: ${reason}`);
  }
  const requested = Array.isArray(candidate?.requestedGroups) ? new Set(candidate.requestedGroups) : null;

  const baseMethods = baseline?.methods ?? {};
  const candMethods = candidate?.methods ?? {};
  for (const [method, before] of Object.entries(baseMethods)) {
    const after = candMethods[method];
    if (!after) {
      regressions.push(`${method}: absent from the candidate result`);
      continue;
    }
    if (before.status === after.status && (before.reason ?? '') === (after.reason ?? '')) continue;
    const excused = after.status === 'skip'
      && after.reason === NOT_REQUESTED_REASON
      && requested !== null
      && !requested.has(after.group ?? before.group);
    if (excused) {
      filtered.push(method);
      continue;
    }
    const line = `${method}: ${before.status} -> ${after.status}${after.reason ? ` (${after.reason})` : ''}`;
    if (before.status === 'pass' && after.status !== 'pass') regressions.push(line);
    else changes.push(before.status === after.status
      ? `${method}: ${after.status}, reason changed: ${before.reason ?? ''} -> ${after.reason ?? ''}`
      : line);
  }
  for (const method of Object.keys(candMethods)) {
    if (!(method in baseMethods)) changes.push(`${method}: new in the candidate (${candMethods[method].status})`);
  }
  const exitCode = blocking.length || regressions.length ? 1 : 0;
  return { blocking, regressions, changes, filtered, exitCode };
}

function main() {
  const [baselinePath, candidatePath] = process.argv.slice(2);
  if (!baselinePath || !candidatePath) {
    console.error('Usage: node scripts/compare-runtime-contract.mjs <baseline.json> <candidate.json>');
    process.exit(2);
  }
  const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
  const baseline = read(baselinePath);
  let candidate;
  try {
    candidate = read(candidatePath);
  } catch (error) {
    candidate = { error: `unreadable: ${error instanceof Error ? error.message : String(error)}` };
  }
  console.log(`baseline:  ${baseline.runtime?.version ?? '?'} ${JSON.stringify(baseline.summary)}`);
  console.log(`candidate: ${candidate.runtime?.version ?? '?'} ${JSON.stringify(candidate.summary ?? null)}`);

  const { blocking, regressions, changes, filtered, exitCode } = compareResults(baseline, candidate);
  const section = (title, lines) => {
    if (!lines.length) return;
    console.log(`\n${title} (${lines.length}):`);
    for (const line of lines) console.log(`  ${line}`);
  };
  section('Run problems', blocking);
  section('Regressions', regressions);
  section('Other differences', changes);
  if (filtered.length) console.log(`\nGroups not requested in the candidate run: ${filtered.length} methods not compared.`);
  if (!blocking.length && !regressions.length && !changes.length) console.log('\nNo differences.');
  process.exit(exitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
