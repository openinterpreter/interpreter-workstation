// Hosted Ubuntu only. Run this driver as the ordinary runner, never as root.
// The dir target has no .deb post-install hook. Mirror the package's userns
// rule for one sealed executable only, without changing the host defaults.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyOrganizationPackage } from './verify-organization-package.mjs';

const parser = '/usr/sbin/apparmor_parser';
const drop = [
  '/usr/sbin/ip link set lo up',
  'exec /usr/bin/setpriv --reuid="$1" --regid="$2" --clear-groups --no-new-privs ' +
    '/usr/bin/env -i HOME="$3" PATH="$4" LANG=C.UTF-8 ENTERPRISE_TEST_PACKAGED_BIN="$5" ' +
    '/usr/bin/timeout --kill-after=15s 300s /bin/bash scripts/test-enterprise-postgres-local.sh --packaged',
].join('\n');

function execute(phase, args, { input, cwd, capture } = {}) {
  const result = spawnSync('/usr/bin/sudo', ['-n', ...args], {
    cwd, input, encoding: 'utf8',
    env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' },
    stdio: ['pipe', capture ? 'pipe' : 'inherit', 'inherit'],
  });
  if (result.error || result.status !== 0 || result.signal) throw new Error(phase + ' failed');
  return result.stdout;
}

export function runPackage({
  env = process.env, uid = process.getuid(), gid = process.getgid(),
  realpath = realpathSync, command = execute, verify = verifyOrganizationPackage,
} = {}) {
  assert(process.platform === 'linux' && process.arch === 'x64');
  assert(env.GITHUB_ACTIONS === 'true' && env.ORGANIZATION_RUNNER === 'github-hosted');
  assert(uid > 0 && gid > 0 && env.HOME && env.PATH);
  const source = resolve('dist/linux-unpacked');
  assert(env.GITHUB_WORKSPACE === process.cwd() && realpath(source) === source);
  const stage = command('create stage', ['/usr/bin/mktemp', '-d', '/var/lib/workstation-smoke.XXXXXXXXXXXX'],
    { capture: true }).trimEnd();
  assert.match(stage, /^\/var\/lib\/workstation-smoke\.[A-Za-z0-9]{12}$/);
  try {
    // Copy from the physical working directory, never follow source symlinks
    // or preserve ownership, hardlinks, ACLs, set-id bits or capabilities.
    command('snapshot', ['/usr/bin/cp', '-RP', '--reflink=auto', '--', '.', stage], { cwd: source });
    command('seal', ['/usr/bin/chmod', '-R', 'a=rX,ug-s', '--', stage]);
    const binary = verify(stage);
    assert(binary === stage + '/interpreter' || binary === stage + '/Interpreter');
    const input = 'abi <abi/4.0>,\nprofile ' + basename(stage) + ' "' + binary +
      '" flags=(unconfined) {\n  userns,\n}\n';
    // An existing profile is a hard failure, never replace or remove it.
    command('add package profile', [parser, '-K', '-a'], { input });
    try {
      command('isolated desktop', ['/usr/bin/unshare', '--net', '/bin/sh', '-ec', drop,
        'fixture', String(uid), String(gid), env.HOME, env.PATH, binary]);
    } finally {
      command('remove package profile', [parser, '-K', '-R'], { input });
    }
  } finally {
    command('remove stage', ['/usr/bin/rm', '-r', '--one-file-system', '--', stage]);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Keep the parent alive to unwind both finally blocks on job cancellation.
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
    process.on(signal, () => { process.exitCode = 1; });
  }
  runPackage();
}
