// Only for an already-provisioned disposable simulator. No boot, trust, DNS,
// device creation, launch or test dispatch. Stop after the one UI test.
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { runPrimarySession } from './fixtures/primarySession';

async function run() {
  const [udid, certificate, key] = process.argv.slice(2);
  if (process.platform !== 'darwin' || process.argv.length !== 5 ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(udid)) throw Error();
  const simEnv = { ...process.env };
  const listed = spawnSync('/usr/bin/xcrun', ['simctl', 'list', 'devices', 'booted', '--json'], {
    encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (listed.status !== 0) throw Error();
  type Device = { name: string; udid: string; state: string };
  const devices: Record<string, Device[]> = JSON.parse(listed.stdout).devices;
  if (!Object.values(devices).flat().some(device => device.udid === udid &&
    device.state === 'Booted' && device.name.startsWith('Disposable-Primary-'))) throw Error();

  const cert = await readFile(certificate);
  const leaf = new X509Certificate(cert);
  if (leaf.ca || !(Date.parse(leaf.validFrom) <= Date.now() && Date.now() < Date.parse(leaf.validTo))) throw Error();
  for (const host of ['shell', 'preview']) {
    for (const pair of ['a', 'b']) {
      if (!leaf.checkHost(host + '.pair-' + pair + '.localhost', { subject: 'never', wildcards: false })) throw Error();
    }
  }
  await runPrimarySession(async (deliver, cleanup) => {
    const root = await mkdtemp(join(tmpdir(), 'paired-primary-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    Object.assign(process.env, { HOME: root, INTERPRETER_HOME: root, CODEX_HOME: root,
      XDG_CONFIG_HOME: root, NODE_ENV: 'test' });
    const { startFixture } = createRequire(import.meta.url)('./fixtures/primaryDesktop.ts') as
      typeof import('./fixtures/primaryDesktop');
    return startFixture(root, { cert, key: await readFile(key) }, deliver, cleanup);
  }, input => {
    const result = spawnSync('/usr/bin/xcrun', ['simctl', 'pbcopy', udid], {
      input, timeout: 10000, env: simEnv, stdio: ['pipe', 'ignore', 'ignore'],
    });
    return result.status === 0;
  }, () => console.info('Fixture ready: A delivered'));
  console.info('Primary fixture checks complete; listeners closed and disposable state removed');
}

run().catch(() => {
  console.error('Primary fixture unavailable or incomplete; check disposable setup and teardown');
  process.exitCode = 1;
});
