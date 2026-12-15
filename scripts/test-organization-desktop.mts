/// <reference lib="dom" />
// Invoked by test-enterprise-postgres-local.sh with a disposable TLS cluster.
// The IdP and DNS proof are synthetic; no renderer, IPC, session or API mocks.
import assert from 'node:assert/strict';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:https';
import { resolve } from 'node:path';
import express from 'express';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { networkInterfaces } from 'node:os';
import { chromium, type Browser, type Page } from 'playwright';
import { PostgresEnterpriseLoginIngress } from '../server/enterprise/loginIngress';
import { mountOrganization } from '../server/enterprise/organizationApp';
import { createEnterprisePostgresPool, TenantPostgresDirectoryStore } from '../server/enterprise/postgresDirectoryStore';
import { ServerDirectory } from '../server/enterprise/serverDirectory';

const packaged = process.argv[2] === '--packaged';
assert(packaged || process.argv[2] === '--desktop');
const fixture = process.env.ENTERPRISE_TEST_DB_FIXTURE!;
const home = fixture + '/home';
assert(fixture && process.env.HOME === home && process.env.NODE_ENV === 'test');
const tls = { key: readFileSync(fixture + '/server.key'), cert: readFileSync(fixture + '/server.pem') };
const pin = createHash('sha256').update(new X509Certificate(tls.cert).publicKey
  .export({ type: 'spki', format: 'der' })).digest('base64');
const host = 'work.northstar.test';
const origin = 'https://' + host;
const tenant = 'network-org';
const pool = createEnterprisePostgresPool({
  host: '127.0.0.1', port: Number(process.env.ENTERPRISE_TEST_DB_PORT), database: 'enterprise_fixture',
  user: 'enterprise_fixture_network', password: readFileSync(fixture + '/network-password', 'utf8'),
  caCertificate: readFileSync(fixture + '/ca.pem', 'utf8'),
});
const servers: ReturnType<typeof createServer>[] = [];
async function listen(app: express.Application) {
  const server = createServer(tls, app);
  servers.push(server);
  await new Promise<void>((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return address.port;
}

let subject = 'rin';
let memberTokensIssued = 0;
async function provision() {
  const idp = express();
  const idpPort = await listen(idp);
  const issuer = 'https://127.0.0.1:' + idpPort;
  const config = {
    organizationId: tenant, issuer, clientId: 'desktop-fixture', accountDomain: 'northstar.test',
    redirectUri: origin + '/enterprise/callback', authorizationEndpoint: 'https://id.northstar.test/authorize',
    tokenEndpoint: issuer + '/token', jwksUri: issuer + '/keys',
  };
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const key = { ...await exportJWK(publicKey), kid: 'fixture', use: 'sig', alg: 'RS256' };
  idp.get('/.well-known/openid-configuration', (_req, res) => res.json({
    issuer, authorization_endpoint: config.authorizationEndpoint, token_endpoint: config.tokenEndpoint,
    jwks_uri: config.jwksUri, response_types_supported: ['code'], id_token_signing_alg_values_supported: ['RS256'],
    token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
  }));
  idp.get('/keys', (_req, res) => res.json({ keys: [key] }));
  const codes = new Map<string, { nonce: string; challenge: string; sub: string }>();
  idp.get('/authorize', ({ query }, res) => {
    if (query.redirect_uri !== config.redirectUri || query.client_id !== config.clientId ||
        query.code_challenge_method !== 'S256' || typeof query.code_challenge !== 'string' ||
        typeof query.state !== 'string' || typeof query.nonce !== 'string') return void res.sendStatus(400);
    const code = randomBytes(32).toString('hex');
    codes.set(code, { nonce: query.nonce, challenge: query.code_challenge, sub: subject });
    res.redirect(config.redirectUri + '?' + new URLSearchParams({ code, state: query.state }));
  });
  idp.post('/token', express.urlencoded({ extended: false }), async ({ body }, res) => {
    const attempt = codes.get(body.code);
    codes.delete(body.code);
    if (!attempt || body.redirect_uri !== config.redirectUri || body.client_id !== config.clientId ||
        createHash('sha256').update(body.code_verifier).digest('base64url') !== attempt.challenge) {
      return void res.sendStatus(400);
    }
    const token = await new SignJWT({ nonce: attempt.nonce, email: attempt.sub + '@northstar.test', email_verified: true })
      .setProtectedHeader({ alg: 'RS256', kid: key.kid }).setSubject(attempt.sub).setIssuer(issuer)
      .setAudience(config.clientId).setIssuedAt().setExpirationTime('5m').sign(privateKey);
    if (attempt.sub === 'lee') memberTokensIssued++;
    res.json({ id_token: token });
  });

  const store = new TenantPostgresDirectoryStore(pool, tenant, 'rls-v2');
  const directory = new ServerDirectory(store);
  const ingress = await PostgresEnterpriseLoginIngress.connect(pool, tenant, randomBytes(32));
  await directory.bootstrap(tenant, 'Northstar Studio', issuer,
    { organizationId: tenant, displayName: 'Rin Ellis', subject, role: 'admin', active: true });
  const setup = await directory.createSession(issuer, tenant, subject, Date.now() + 60_000);
  const proof = await directory.beginDomainProof(setup.identity, config.accountDomain);
  await new ServerDirectory(store, async () => [[proof.value]]).confirmDomainProof(setup.identity, config.accountDomain);
  await directory.revokeSession(setup.identity);
  const app = express();
  mountOrganization(app, { config, directory, ingress, assets: 'dist-organization' });
  const orgPort = await listen(app);
  return 'MAP ' + host + ' 127.0.0.1:' + orgPort + ', MAP id.northstar.test 127.0.0.1:' + idpPort +
    ', MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1';
}

const click = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();
let child: ChildProcess | undefined;
let desktop: Browser | undefined;
let stage = 'fixture';
// Only fixed categories and process metadata may cross the fixture boundary.
// Never forward a child log line, URL, spawn arguments or exception message.
const launch = { cdp: false, renderer: false, hint: 'unknown' };
const launchHints = [
  ['sandbox', /No usable sandbox|SUID sandbox helper|Failed to move to new namespace|zygote_host_impl_linux/i],
  ['library', /error while loading shared libraries/i],
  ['display', /Missing X server|cannot open display|platform failed to initialize/i],
  ['renderer', /\[RendererLoadDebug\] did-fail-load|\[Main\] render-process-gone:/],
  ['main', /error occurred in the main process|cannot find module/i],
] as const;
let outputDrained: Promise<void> | undefined;
try {
  const rules = await provision();
  stage = 'launch';
  const executablePath = packaged
    ? process.env.ENTERPRISE_TEST_PACKAGED_BIN
    : createRequire(import.meta.url)('electron');
  assert(executablePath);
  if (packaged) {
    assert.match(executablePath, /^\/var\/lib\/workstation-smoke\.[a-zA-Z0-9]{12}\/[Ii]nterpreter$/);
    assert(process.getuid?.() !== 0 && process.getgid?.() !== 0);
    assert.match(readFileSync('/proc/self/status', 'utf8'), /^NoNewPrivs:\s+1$/m);
    assert(existsSync(resolve('dist/linux-unpacked/resources/app.asar')));
    assert(existsSync(resolve(executablePath, '../resources/app.asar')));
    assert(Object.values(networkInterfaces()).flat().every(address => address?.internal));
  }
  // Connect only to this process after its real renderer loads. No injected
  // Electron loader, Node inspector, modified preload or host profile.
  const app = spawn(executablePath, [
    ...(packaged ? [] : [resolve('dist-electron/electron/main.cjs')]),
    '--disable-gpu', '--disable-background-networking', '--no-proxy-server',
    '--remote-debugging-port=0', '--host-resolver-rules=' + rules, '--ignore-certificate-errors-spki-list=' + pin,
  ], {
    cwd: home,
    env: {
      HOME: home, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', NODE_ENV: 'test', SHOW_WINDOW: '1',
      INTERPRETER_DEBUG_RENDERER_LOAD: '1',
      DISPLAY: process.env.DISPLAY!, XAUTHORITY: process.env.XAUTHORITY!, XDG_CONFIG_HOME: home + '/config',
      INTERPRETER_USER_DATA_DIR: home + '/user', INTERPRETER_HOME: home + '/interpreter',
    },
  });
  child = app;
  outputDrained = new Promise<void>(done => app.once('close', () => done()));
  const endpoint = await new Promise<string>((done, reject) => {
    const deadline = setTimeout(() => reject(new Error('Renderer launch timed out')), 90_000);
    app.once('error', error => { clearTimeout(deadline); reject(error); });
    // Wait for stdio to drain: exit can race the last diagnostic or marker.
    app.once('close', () => { clearTimeout(deadline); reject(new Error('Early desktop close')); });
    let url = '';
    for (const input of [app.stdout, app.stderr]) {
      createInterface({ input }).on('line', line => {
        if (stage !== 'launch' && stage !== 'first window') return;
        if (launch.hint === 'unknown') {
          const prefix = line.slice(0, 1024);
          launch.hint = launchHints.find(([, pattern]) => pattern.test(prefix))?.[0] ?? 'unknown';
        }
        if (launch.cdp && launch.renderer) return;
        const match = line.match(/^DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[0-9a-f-]+)$/);
        if (match) { url = match[1]!; launch.cdp = true; }
        if (line.includes('[RendererLoadDebug] did-finish-load')) launch.renderer = true;
        if (launch.renderer && launch.cdp) { clearTimeout(deadline); done(url); }
      });
    }
  });
  stage = 'first window';
  desktop = await chromium.connectOverCDP(endpoint, { timeout: 25_000 });
  const context = desktop.contexts()[0]!;
  const main = context.pages().find(page => page.url().startsWith('file:') && page.url().includes('/dist/index.html'));
  assert(main);
  assert.equal(await main.evaluate(() =>
    (globalThis as unknown as { electron: { isPackaged(): boolean } }).electron.isPackaged()), packaged);
  main.setDefaultTimeout(25_000);
  stage = 'onboarding';
  const name = main.locator('input[name=name]');
  await name.fill('Rin');
  await name.press('Enter');
  if (packaged) {
    const expected = resolve(executablePath, '../resources/app.asar/dist/index.html');
    assert.equal(new URL(main.url()).pathname, expected);
  }
  await main.getByRole('button', { name: /Team or organization/ }).click();
  const section = main.getByRole('region', { name: 'Organization' });
  const open = async (setup: boolean) => {
    await section.getByRole('button', { name: setup ? /Set up an organization/ : /Open or switch team/ }).click();
    await section.getByLabel('Organization address').fill(host);
    const [page] = await Promise.all([
      context.waitForEvent('page', { timeout: 15_000 }),
      click(main, 'Open ' + origin),
    ]);
    page.setDefaultTimeout(15_000);
    await page.getByText(setup ? 'Set up your organization' : 'Sign in to your team', { exact: true }).waitFor();
    assert.equal(page.url(), origin + '/organization' + (setup ? '#setup' : ''));
    assert(await page.evaluate(() => !('electron' in globalThis) && !('require' in globalThis)));
    return page;
  };
  const signIn = async (page: Page, as: 'rin' | 'lee') => {
    subject = as;
    await page.getByRole('link', { name: 'Continue with SSO' }).click();
  };
  const signOut = async (page: Page, role: 'admin' | 'member') => {
    await click(page, 'Sign out');
    if (role === 'admin') await page.getByText(/Signed out of this organization session/).waitFor();
    else await page.getByText('Sign in to your team').waitFor();
    await page.reload();
    await page.getByText('Sign in to your team').waitFor();
  };
  const assertMemberOnly = async (page: Page) => {
    await page.getByText(/Lee Chen · Member · SSO verified/).waitFor();
    assert.equal(await page.getByText('Add a member').count(), 0);
    assert.equal(await page.evaluate(async () => (await fetch('/api/enterprise/organizations/network-org/overview',
      { headers: { 'X-Interpreter-CSRF': '1' } })).status), 403);
  };
  stage = 'admin setup';
  const admin = await open(true);
  stage = 'admin SSO';
  await signIn(admin, 'rin');
  await admin.getByText('Add a member', { exact: true }).click();
  await admin.getByLabel('Display name').fill('Lee Chen');
  await admin.getByLabel('OIDC subject').fill('lee');
  await click(admin, 'Add member');
  await admin.getByText(/Member added/).waitFor();
  stage = 'workspace grant';
  await admin.getByLabel('Workspace identifier').fill('studio');
  await admin.getByLabel('Workspace name').fill('Design Studio');
  await click(admin, 'Register workspace');
  await click(admin, 'Manage access');
  await admin.getByLabel('Grant member').selectOption('lee');
  await admin.getByLabel('Grant capability').selectOption('simple.execute');
  await click(admin, 'Review grant');
  await click(admin, 'Confirm grant');
  await admin.getByText(/Workspace access updated/).waitFor();
  stage = 'admin logout';
  await signOut(admin, 'admin');
  await admin.close();
  await section.getByRole('button', { name: 'Back' }).click();
  stage = 'member join';
  const team = await open(false);
  await signIn(team, 'lee');
  stage = 'member access';
  await assertMemberOnly(team);
  await team.getByText('Design Studio').waitFor();
  await team.getByText('simple.execute').waitFor();
  await signOut(team, 'member');

  stage = 'deactivate member';
  await signIn(team, 'rin');
  const row = team.getByRole('row').filter({ hasText: 'Lee Chen' });
  await row.getByRole('button', { name: 'Deactivate', exact: true }).click();
  await click(team, 'Confirm deactivation');
  await team.getByText('Member access deactivated.', { exact: true }).waitFor();
  await row.getByRole('button', { name: 'Restore as member' }).waitFor();
  await signOut(team, 'admin');

  // The issuer still authenticates Lee. Only the organization refuses access.
  stage = 'inactive member callback';
  const [denial] = await Promise.all([
    team.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().isNavigationRequest() && url.origin === origin && url.pathname === '/enterprise/callback';
    }),
    signIn(team, 'lee'),
  ]);
  assert.equal(denial.status(), 401);
  assert.equal(memberTokensIssued, 2);
  stage = 'return from denied sign-in';
  await team.getByRole('heading', { name: 'We couldn’t sign you in' }).waitFor();
  const back = team.getByRole('link', { name: 'Return to sign-in' });
  assert.equal(await back.getAttribute('href'), '/organization');
  assert(await back.evaluate(link => getComputedStyle(link).display === 'block'));
  assert(await team.evaluate(() => !document.scripts.length && !('electron' in globalThis) &&
    !('require' in globalThis) && !document.body.textContent?.includes('Lee Chen')));
  await back.click();
  await team.getByRole('heading', { name: 'Sign in to your team' }).waitFor();
  assert.equal(team.url(), origin + '/organization');
  assert(await team.evaluate(() => !document.referrer && !('electron' in globalThis) && !('require' in globalThis)));
  assert.equal(memberTokensIssued, 2);
  stage = 'inactive member session';
  // Reopen from onboarding in the same origin-scoped Electron session.
  await team.close();
  await section.getByRole('button', { name: 'Back' }).click();
  const reentry = await open(false);
  const sessionState = () => reentry.evaluate(async expectedTenant => {
    const response = await fetch('/api/enterprise/session', {
      headers: { 'X-Interpreter-CSRF': '1' }, cache: 'no-store', redirect: 'error',
    });
    const body: unknown = await response.json();
    if (response.status !== 200 || !body || typeof body !== 'object' ||
        !('organizationId' in body) || body.organizationId !== expectedTenant || !('access' in body)) return 'invalid';
    const access = body.access;
    if (access === null) return 'signed-out';
    return access && typeof access === 'object' && 'role' in access && access.role === 'member' &&
      'workspaces' in access && Array.isArray(access.workspaces) && access.workspaces.length === 0
      ? 'member-without-grants' : 'unexpected-access';
  }, tenant);
  assert.equal(await sessionState(), 'signed-out');

  stage = 'restore member';
  await signIn(reentry, 'rin');
  await reentry.getByRole('row').filter({ hasText: 'Lee Chen' }).getByRole('button', { name: 'Restore as member' }).click();
  await click(reentry, 'Confirm restoration');
  await reentry.getByText('Member access restored. A new sign-in is required.', { exact: true }).waitFor();
  await signOut(reentry, 'admin');
  stage = 'restored member fresh SSO';
  await signIn(reentry, 'lee');
  await assertMemberOnly(reentry);
  assert.equal(memberTokensIssued, 3);
  assert.equal(await sessionState(), 'member-without-grants');
  await reentry.getByText('No workspace access yet. Ask your administrator to assign access.').waitFor();
  assert.equal(await reentry.getByText('Design Studio').count(), 0);
  assert.equal(await reentry.getByText('simple.execute').count(), 0);
  await signOut(reentry, 'member');
  console.log('PASS', packaged ? 'packaged' : 'compiled',
    'desktop: setup, grant, member SSO, admin denial, inactive callback 401, same-window return, fresh member SSO without grants, logout');
} catch (error) {
  // Never print callback URLs, credentials or the Electron environment.
  if (stage === 'launch' || stage === 'first window') {
    // CDP attachment can fail before the crash line has drained. Do not
    // wait indefinitely on a live child or an inherited output descriptor.
    if (stage === 'first window' && outputDrained) {
      await Promise.race([outputDrained, new Promise<void>(done => setTimeout(done, 500))]);
    }
    console.error('Desktop launch state', JSON.stringify({
      ...launch, exit: child?.exitCode ?? null, signal: child?.signalCode ?? null,
    }));
  }
  console.error('Desktop check failed at', stage, error instanceof Error ? error.name : 'unknown');
  if (error instanceof Error) console.error(error.stack?.match(/test-organization-desktop\.mts:\d+:\d+/)?.[0]);
  process.exitCode = 1;
} finally {
  await desktop?.close();
  if (child?.pid && child.exitCode === null && !child.signalCode) {
    const exited = once(child, 'exit');
    const deadline = setTimeout(() => child?.kill('SIGKILL'), 15_000);
    child.kill('SIGTERM');
    try { await exited; } finally { clearTimeout(deadline); }
  }
  await pool.end();
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
}
