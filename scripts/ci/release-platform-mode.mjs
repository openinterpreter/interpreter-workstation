import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { appendFileSync, readFileSync } from 'node:fs';

const names = ['Build macos-arm64', 'Build macos-x64', 'Build windows-x64', 'Build linux-x64'];

export function decidePlatformMode(jobs, { runId, sha, attempt, requestedMode = 'all', macOutcomes }) {
  assert.ok(Array.isArray(jobs) && jobs.length <= 100, 'Unexpected release job inventory');
  assert.ok(requestedMode === 'all' || requestedMode === 'windows-linux', 'Unknown requested release mode');
  if (requestedMode === 'windows-linux') {
    assert.equal(jobs.filter(job => names.slice(0, 2).includes(job.name)).length, 0,
      'Windows/Linux release unexpectedly scheduled macOS signing');
  }
  const selected = (requestedMode === 'all' ? names : names.slice(2)).map((name) => {
    const matching = jobs.filter((job) => job.name === name);
    assert.equal(matching.length, 1, `Expected exactly one ${name} job`);
    const [job] = matching;
    assert.equal(job.run_id, Number(runId), `${name} belongs to another run`);
    assert.equal(job.head_sha, sha, `${name} belongs to another commit`);
    assert.equal(job.run_attempt ?? Number(attempt), Number(attempt), `${name} belongs to another attempt`);
    assert.equal(job.status, 'completed', `${name} is not complete`);
    return job;
  });
  const [windows, linux] = selected.slice(-2);
  assert.equal(windows.conclusion, 'success', 'Windows signing/verification job failed');
  assert.equal(linux.conclusion, 'success', 'Linux package verification job failed');
  if (requestedMode === 'windows-linux') return 'windows-linux';
  if (selected[0].conclusion === 'success' && selected[1].conclusion === 'success') return 'all';
  for (const job of selected.slice(0, 2)) {
    assert.equal(job.conclusion, 'failure', 'Unresolved macOS job status');
    assert.ok(Array.isArray(job.steps), 'Unknown macOS build steps');
    const certificate = job.steps.filter((step) => step.name === 'Prepare the passwordless macOS signing certificate');
    const packageStep = job.steps.filter((step) => step.name === 'Build signed and notarized macOS package');
    assert.ok(certificate.length <= 1 && packageStep.length <= 1, 'Duplicate macOS build steps');
    const reportedFailures = job.steps.filter((step) => step.conclusion === 'failure');
    if (macOutcomes) {
      const receipt = macOutcomes[job.name];
      assert.ok(receipt && typeof receipt === 'object', 'Missing macOS runner outcome');
      assert.deepEqual(Object.keys(receipt).sort(), ['attempt', 'certificate', 'name', 'package', 'runId', 'sha'].sort(),
        'Unexpected macOS runner outcome fields');
      assert.equal(receipt.name, job.name, 'macOS runner name mismatch');
      assert.equal(receipt.runId, Number(runId), 'macOS runner belongs to another run');
      assert.equal(receipt.attempt, Number(attempt), 'macOS runner belongs to another attempt');
      assert.equal(receipt.sha, sha, 'macOS runner belongs to another commit');
      assert.equal(receipt.certificate, 'success', 'macOS runner certificate preparation failed');
      assert.equal(receipt.package, 'failure', 'macOS runner failure is outside packaging');
      if (certificate.length && certificate[0].conclusion != null) {
        assert.equal(certificate[0].conclusion, receipt.certificate, 'macOS certificate projection contradicts runner');
      }
      if (packageStep.length && packageStep[0].conclusion != null) {
        assert.equal(packageStep[0].conclusion, receipt.package, 'macOS package projection contradicts runner');
      }
      assert.ok(reportedFailures.every((step) => packageStep.includes(step)), 'Another macOS build step failed');
    } else {
      assert.equal(certificate.length, 1, 'Unknown macOS certificate preparation step');
      assert.equal(packageStep.length, 1, 'Unknown macOS package step');
      assert.ok(Number.isInteger(certificate[0].number) && Number.isInteger(packageStep[0].number)
        && certificate[0].number < packageStep[0].number, 'Unexpected macOS step order');
      assert.equal(certificate[0].conclusion, 'success', 'macOS certificate preparation failed');
      assert.equal(packageStep[0].conclusion, 'failure', 'macOS failure is outside packaging');
      assert.deepEqual(reportedFailures, packageStep, 'Another macOS build step failed');
    }
  }
  return 'windows-linux';
}

async function main() {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: runId,
    GITHUB_RUN_ATTEMPT: attempt, GITHUB_SHA: sha, GITHUB_OUTPUT: output,
    GITHUB_REF: ref, GITHUB_EVENT_NAME: event, GITHUB_ACTOR: actor,
    RELEASE_PLATFORM_REQUEST: requestedMode } = process.env;
  assert.equal(repository, 'openinterpreter/interpreter-workstation');
  assert.equal(ref, 'refs/heads/main');
  assert.equal(event, 'workflow_dispatch');
  assert.equal(actor, 'interpreterwork-automation[bot]');
  assert.match(sha ?? '', /^[a-f0-9]{40}$/);
  assert.match(runId ?? '', /^[1-9]\d*$/);
  assert.match(attempt ?? '', /^[1-9]\d*$/);
  assert.ok(requestedMode === 'all' || requestedMode === 'windows-linux', 'Release selection is unavailable');
  assert.ok(token && output, 'Current-run authority is unavailable');
  const response = await fetch(`https://api.github.com/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28' },
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200, 'Current-run job inventory unavailable');
  const body = await response.json();
  assert.ok(body.total_count <= 100 && body.jobs?.length === body.total_count, 'Paginated job inventory is unsupported');
  const macOutcomes = requestedMode === 'all' ? Object.fromEntries(['Build macos-arm64', 'Build macos-x64'].map((name) => [
    name, JSON.parse(readFileSync(`release-outcomes/release-outcome-${name.slice(6)}.json`, 'utf8')),
  ])) : undefined;
  const mode = decidePlatformMode(body.jobs, { runId, sha, attempt, requestedMode, macOutcomes });
  appendFileSync(output, `mode=${mode}\n`);
  console.log(`Verified release platform mode: ${mode}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
