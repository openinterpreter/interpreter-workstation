import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { compareResults, NOT_REQUESTED_REASON } from './compare-runtime-contract.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'compare-runtime-contract.mjs');
const NOT_RECORDED = 'not recorded: the run ended before this check reported';

function result(methods, extra = {}) {
  return {
    schema: 2,
    requestedGroups: ['a', 'b'],
    completedGroups: ['a', 'b'],
    setupFailures: {},
    timedOut: false,
    methods,
    ...extra,
  };
}

const baseline = result({
  'a/one': { group: 'a', status: 'pass', recorded: true },
  'a/two': { group: 'a', status: 'fail', reason: 'old reason', recorded: true },
  'b/one': { group: 'b', status: 'pass', recorded: true },
});

test('identical results pass the gate', () => {
  const outcome = compareResults(baseline, structuredClone(baseline));
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual([...outcome.regressions, ...outcome.changes, ...outcome.blocking], []);
});

test('a name missing from the candidate fails the gate', () => {
  const candidate = structuredClone(baseline);
  delete candidate.methods['b/one'];
  const outcome = compareResults(baseline, candidate);
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.regressions.join('\n'), /b\/one: absent/);
});

test('a pass that was never recorded is a regression, not "not run"', () => {
  const candidate = structuredClone(baseline);
  candidate.methods['a/one'] = { group: 'a', status: 'fail', reason: NOT_RECORDED, recorded: false };
  const outcome = compareResults(baseline, candidate);
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.regressions.join('\n'), /a\/one: pass -> fail/);
});

test('a pass that became a skip for another reason is a regression', () => {
  const candidate = structuredClone(baseline);
  candidate.methods['a/one'] = { group: 'a', status: 'skip', reason: 'some other reason', recorded: true };
  assert.equal(compareResults(baseline, candidate).exitCode, 1);
});

test('the not-requested reason alone does not excuse a requested group', () => {
  const candidate = structuredClone(baseline);
  candidate.methods['b/one'] = { group: 'b', status: 'skip', reason: NOT_REQUESTED_REASON, recorded: false };
  assert.equal(compareResults(baseline, candidate).exitCode, 1);
});

test('a group left out in both the request and the record is not compared', () => {
  const candidate = structuredClone(baseline);
  candidate.requestedGroups = ['a'];
  candidate.completedGroups = ['a'];
  candidate.methods['b/one'] = { group: 'b', status: 'skip', reason: NOT_REQUESTED_REASON, recorded: false };
  const outcome = compareResults(baseline, candidate);
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(outcome.filtered, ['b/one']);
});

test('an all-skip candidate fails the gate', () => {
  const candidate = result({
    'a/one': { group: 'a', status: 'skip', reason: 'not run: whatever', recorded: false },
    'a/two': { group: 'a', status: 'skip', reason: 'not run: whatever', recorded: false },
    'b/one': { group: 'b', status: 'skip', reason: 'not run: whatever', recorded: false },
  });
  assert.equal(compareResults(baseline, candidate).exitCode, 1);
});

test('setup failure, timeout and an empty result fail the gate', () => {
  assert.equal(compareResults(baseline, { ...structuredClone(baseline), setupFailures: { a: 'boom' } }).exitCode, 1);
  assert.equal(compareResults(baseline, { ...structuredClone(baseline), timedOut: true }).exitCode, 1);
  assert.equal(compareResults(baseline, { schema: 2, error: 'the suite wrote no result', methods: {} }).exitCode, 1);
});

test('a changed fail reason is reported without failing the gate', () => {
  const candidate = structuredClone(baseline);
  candidate.methods['a/two'].reason = 'new reason';
  const outcome = compareResults(baseline, candidate);
  assert.equal(outcome.exitCode, 0);
  assert.match(outcome.changes.join('\n'), /a\/two: fail, reason changed: old reason -> new reason/);
});

test('the command line exits 1 on a regression', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'compare-contract-'));
  try {
    const candidate = structuredClone(baseline);
    candidate.methods['a/one'].status = 'fail';
    writeFileSync(path.join(dir, 'base.json'), JSON.stringify(baseline));
    writeFileSync(path.join(dir, 'cand.json'), JSON.stringify(candidate));
    const run = spawnSync(process.execPath, [SCRIPT, path.join(dir, 'base.json'), path.join(dir, 'cand.json')], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /Regressions \(1\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
