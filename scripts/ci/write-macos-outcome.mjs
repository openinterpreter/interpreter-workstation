import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';

const { GITHUB_REPOSITORY: repository, GITHUB_REF: ref, GITHUB_SHA: sha,
  GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, MATRIX_ID: id,
  CERTIFICATE_OUTCOME: certificate, PACKAGE_OUTCOME: packageOutcome } = process.env;

assert.equal(repository, 'openinterpreter/interpreter-workstation');
assert.equal(ref, 'refs/heads/main');
assert.match(sha ?? '', /^[a-f0-9]{40}$/);
assert.match(runId ?? '', /^[1-9]\d*$/);
assert.match(attempt ?? '', /^[1-9]\d*$/);
assert.ok(['macos-arm64', 'macos-x64'].includes(id), 'Unknown macOS build identity');
assert.ok(['success', 'failure', 'skipped', 'cancelled'].includes(certificate), 'Unknown certificate outcome');
assert.ok(['success', 'failure', 'skipped', 'cancelled'].includes(packageOutcome), 'Unknown package outcome');

mkdirSync('release-outcomes', { recursive: true });
writeFileSync(`release-outcomes/release-outcome-${id}.json`, `${JSON.stringify({
  name: `Build ${id}`, runId: Number(runId), attempt: Number(attempt), sha,
  certificate, package: packageOutcome,
})}\n`, { encoding: 'utf8', flag: 'wx' });
