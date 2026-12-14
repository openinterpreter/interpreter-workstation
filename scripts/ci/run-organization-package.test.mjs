import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { runPackage } from './run-organization-package.mjs';

const stage = '/var/lib/workstation-smoke.Abc123Def456';
const binary = stage + '/interpreter';
const env = {
  GITHUB_ACTIONS: 'true', ORGANIZATION_RUNNER: 'github-hosted', GITHUB_WORKSPACE: process.cwd(),
  HOME: '/home/runner', PATH: '/usr/bin:/bin', GITHUB_TOKEN: 'not-for-the-fixture',
};

function fixture(fail) {
  const calls = [];
  const step = (phase, args, options) => {
    calls.push({ phase, args, options });
    if (fail === phase) throw new Error('injected: ' + phase);
  };
  const run = (changes = {}) => runPackage({
    env, uid: 1001, gid: 1002, realpath: name => name,
    command(phase, args, options) {
      step(phase, args, options);
      if (phase === 'create stage') return stage + '\n';
    },
    verify(path) {
      assert.equal(path, stage);
      step('verify');
      return binary;
    },
    ...changes,
  });
  return { run, calls, phases: () => calls.map(c => c.phase) };
}

const order = ['create stage', 'snapshot', 'seal', 'verify', 'add package profile',
  'isolated desktop', 'remove package profile', 'remove stage'];

const prepare = path => spawnSync('/usr/bin/python3',
  ['-I', '-S', 'scripts/ci/prepare-organization-cleanup.py', path]).status;
const mode = path => statSync(path).mode & 0o777;

test('only unseals disposable home directories, never link targets or files', t => {
  const root = mkdtempSync('/tmp/enterprise-pg.AA');
  const home = root + '/home';
  const modules = home + '/runtime/node_modules';
  const other = root + '/outside';
  t.after(() => {
    for (const dir of [other, home + '/runtime', modules]) {
      if (existsSync(dir)) chmodSync(dir, 0o700);
    }
    rmSync(root, { recursive: true });
  });
  mkdirSync(modules, { recursive: true });
  mkdirSync(other);
  writeFileSync(other + '/asset', 'immutable', { mode: 0o400 });
  linkSync(other + '/asset', modules + '/asset');
  symlinkSync(other, modules + '/link');
  symlinkSync('/nonexistent', modules + '/dangling');
  for (const dir of [other, modules, home + '/runtime']) chmodSync(dir, 0o555);
  assert.equal(prepare(root), 0);
  assert.equal(mode(other), 0o555);
  assert.equal(mode(other + '/asset'), 0o400);
  assert.equal(mode(modules), 0o755);
  assert.equal(mode(home + '/runtime'), 0o755);
  rmSync(home, { recursive: true });
  assert.equal(mode(other), 0o555);
});

test('rejects a linked home and a non-private fixture before changing modes', t => {
  const root = mkdtempSync('/tmp/enterprise-pg.AA');
  const other = root + '/outside';
  t.after(() => rmSync(root, { recursive: true }));
  mkdirSync(other, { mode: 0o500 });
  symlinkSync(other, root + '/home');
  assert.equal(prepare(root), 1);
  assert.equal(mode(other), 0o500);
  rmSync(root + '/home');
  mkdirSync(root + '/home', { mode: 0o500 });
  chmodSync(root, 0o755);
  assert.equal(prepare(root), 1);
  assert.equal(mode(root + '/home'), 0o500);
});

test('limits namespace permission to the sealed executable and drops privileges before launch', () => {
  const { run, calls, phases } = fixture();
  run();
  assert.deepEqual(phases(), order);
  const [create, copy, seal, , add, launch, remove, clean] = calls;
  assert.deepEqual(create.args, ['/usr/bin/mktemp', '-d', '/var/lib/workstation-smoke.XXXXXXXXXXXX']);
  assert.equal(copy.options.cwd, resolve('dist/linux-unpacked'));
  assert.deepEqual(copy.args, ['/usr/bin/cp', '-RP', '--reflink=auto', '--', '.', stage]);
  assert.deepEqual(seal.args, ['/usr/bin/chmod', '-R', 'a=rX,ug-s', '--', stage]);
  assert.deepEqual(add.args, ['/usr/sbin/apparmor_parser', '-K', '-a']);
  assert.equal(add.options.input, 'abi <abi/4.0>,\nprofile workstation-smoke.Abc123Def456 "' +
    binary + '" flags=(unconfined) {\n  userns,\n}\n');
  assert.deepEqual(remove.args, ['/usr/sbin/apparmor_parser', '-K', '-R']);
  assert.deepEqual(remove.options, add.options);
  assert.deepEqual(launch.args.slice(0, 4), ['/usr/bin/unshare', '--net', '/bin/sh', '-ec']);
  const script = launch.args[4];
  assert(script.startsWith('/usr/sbin/ip link set lo up\nexec /usr/bin/setpriv --reuid="$1" --regid="$2" ' +
    '--clear-groups --no-new-privs /usr/bin/env -i '));
  assert(script.includes('ENTERPRISE_TEST_PACKAGED_BIN="$5"'));
  assert(script.endsWith('/bin/bash scripts/test-enterprise-postgres-local.sh --packaged'));
  assert.deepEqual(launch.args.slice(5), ['fixture', '1001', '1002', env.HOME, env.PATH, binary]);
  assert.deepEqual(clean.args, ['/usr/bin/rm', '-r', '--one-file-system', '--', stage]);
  assert(!JSON.stringify(calls).includes(env.GITHUB_TOKEN));
});

for (const [reason, changes] of [
  ['root', { uid: 0 }], ['root group', { gid: 0 }],
  ['local shell', { env: { ...env, GITHUB_ACTIONS: '' } }],
  ['self-hosted runner', { env: { ...env, ORGANIZATION_RUNNER: 'self-hosted' } }],
  ['different checkout', { env: { ...env, GITHUB_WORKSPACE: '/' } }],
  ['linked source', { realpath: () => '/other' }],
]) {
  test('no privileged call for ' + reason, () => {
    const { run, phases } = fixture();
    assert.throws(() => run(changes), assert.AssertionError);
    assert.deepEqual(phases(), []);
  });
}

test('does not touch invalid stage names or insert arbitrary targets into policy', () => {
  const { run, phases } = fixture();
  for (const invalid of ['/tmp/app', stage + '/..', stage + '"', stage + '*']) {
    assert.throws(() => run({ command: () => invalid }), assert.AssertionError);
  }
  assert.deepEqual(phases(), []);
  assert.throws(() => run({ verify: () => resolve('dist/linux-unpacked/interpreter') }), assert.AssertionError);
  assert.deepEqual(phases(), ['create stage', 'snapshot', 'seal', 'remove stage']);
});

for (const [i, phase] of order.entries()) {
  test('propagates failure at ' + phase + ' and releases only acquired resources', () => {
    const { run, phases } = fixture(phase);
    assert.throws(run, { message: 'injected: ' + phase });
    const expected = order.slice(0, i + 1);
    // Addition refused (e.g. a collision): never unload the existing rule.
    if (phase === 'isolated desktop') expected.push('remove package profile');
    if (phase !== 'create stage' && phase !== 'remove stage') expected.push('remove stage');
    assert.deepEqual(phases(), expected);
  });
}
