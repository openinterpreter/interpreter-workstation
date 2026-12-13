import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import {
  isSigningWithTimestamp,
  isTransientCodesignTimestampFailure,
  retryTransientCodesign,
} from './codesign-retry.mjs';

function captureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  return {
    stream,
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

test('classifies signing invocations that contact a remote timestamp server', () => {
  assert.equal(isSigningWithTimestamp(['--sign', 'ABC', '--timestamp', 'app']), true);
  assert.equal(isSigningWithTimestamp(['--sign', 'ABC', 'Interpreter.dmg']), true);
  assert.equal(isSigningWithTimestamp(['-s', 'ABC', 'app']), true);
  assert.equal(isSigningWithTimestamp(['--sign', 'ABC', '--timestamp=none', 'app']), false);
  assert.equal(isSigningWithTimestamp(['--verify', '--deep', '--strict', 'app']), false);
  assert.equal(isSigningWithTimestamp(['--display', '--entitlements', ':-', 'app']), false);
});

test('matches Apple RFC-3161 timestamp availability errors without matching signature errors', () => {
  assert.equal(
    isTransientCodesignTimestampFailure('/tmp/icudtl.dat: The timestamp service is not available.'),
    true,
  );
  assert.equal(
    isTransientCodesignTimestampFailure('/tmp/Interpreter.app: A timestamp was expected but was not found.'),
    true,
  );
  assert.equal(
    isTransientCodesignTimestampFailure('unable to communicate with the timestamp server'),
    true,
  );
  assert.equal(
    isTransientCodesignTimestampFailure('errSecInternalComponent'),
    false,
  );
  assert.equal(
    isTransientCodesignTimestampFailure('code object is not signed at all'),
    false,
  );
});

test('retries transient timestamp failures, cleans new .cstemp files, and preserves winning stdout', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'codesign-retry-test-'));
  try {
    const targetFile = path.join(tempDir, 'icudtl.dat');
    const preexistingTemp = path.join(tempDir, 'keep.cstemp');
    await writeFile(targetFile, 'icu');
    await writeFile(preexistingTemp, 'existing');

    const fakeCodesign = path.join(tempDir, 'fake-codesign.mjs');
    const stateFile = path.join(tempDir, 'attempts.txt');
    const leakedTemp = path.join(tempDir, 'icudtl.dat.cstemp');
    const scriptLines = [
      '#!/usr/bin/env node',
      "import { readFileSync, writeFileSync, existsSync } from 'node:fs';",
      `const stateFile = ${JSON.stringify(stateFile)};`,
      `const leakedTemp = ${JSON.stringify(leakedTemp)};`,
      "const count = existsSync(stateFile) ? Number(readFileSync(stateFile, 'utf8')) + 1 : 1;",
      'writeFileSync(stateFile, String(count));',
      'if (count < 3) {',
      "  writeFileSync(leakedTemp, 'partial');",
      "  process.stdout.write('noisy-failed-stdout');",
      `  process.stderr.write(${JSON.stringify('/dist/mac/icudtl.dat: The timestamp service is not available.\n')});`,
      '  process.exit(1);',
      '}',
      'if (existsSync(leakedTemp)) {',
      `  process.stderr.write(${JSON.stringify('leaked .cstemp was not cleaned before retry\n')});`,
      '  process.exit(9);',
      '}',
      "process.stdout.write('clean-signed-output');",
      'process.exit(0);',
    ];
    await writeFile(fakeCodesign, `${scriptLines.join('\n')}\n`);
    await chmod(fakeCodesign, 0o755);

    const out = captureStream();
    const err = captureStream();
    const waited = [];
    const code = await retryTransientCodesign(
      ['--sign', 'DEAD', '--force', '--timestamp', targetFile],
      {
        binary: fakeCodesign,
        delays: [10, 25, 50],
        delay: async (ms) => {
          waited.push(ms);
        },
        stdout: out.stream,
        stderr: err.stream,
      },
    );

    assert.equal(code, 0);
    assert.deepEqual(waited, [10, 25]);
    assert.equal(out.text(), 'clean-signed-output');
    assert.match(err.text(), /Transient Apple timestamp failure on attempt 1\/4/);
    assert.match(err.text(), /Transient Apple timestamp failure on attempt 2\/4/);
    const remaining = (await readdir(tempDir)).filter((entry) => entry.endsWith('.cstemp'));
    assert.deepEqual(remaining, ['keep.cstemp']);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('fails closed immediately on non-transient signing errors or verification calls', async () => {
  let calls = 0;
  const out = captureStream();
  const err = captureStream();
  const code = await retryTransientCodesign(
    ['--sign', 'DEAD', '--timestamp', '/tmp/Interpreter.app'],
    {
      delays: [10, 20],
      delay: async () => {
        throw new Error('must not delay on non-transient failure');
      },
      stdout: out.stream,
      stderr: err.stream,
      execute: async () => {
        calls += 1;
        return {
          code: 1,
          signal: null,
          spawnError: null,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from('/tmp/Interpreter.app: errSecInternalComponent\n'),
        };
      },
    },
  );
  assert.equal(code, 1);
  assert.equal(calls, 1);
  assert.match(err.text(), /errSecInternalComponent/);
});

test('PATH wrapper scripts/ci/codesign-bin/codesign is executable', async () => {
  const wrapper = path.resolve('scripts/ci/codesign-bin/codesign');
  const wrapperStat = await stat(wrapper);
  assert.notEqual(wrapperStat.mode & 0o111, 0, 'codesign wrapper must be executable');
  const result = spawnSync(wrapper, ['--verify', '/nonexistent-interpreter-codesign-check'], {
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
});
