// Run after pnpm organization:build. Exercise the shipped UI, not a dashboard
// replica. Every request is intercepted; no live host, IdP or account is used.
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';

const output = 'output/playwright/organization';
await mkdir(output, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  const origin = 'https://work.northstar.test';
  let role = null;
  const organizationId = 'studio';
  const name = 'Northstar Studio';
  const admin = { subject: 'rin', displayName: 'Rin Ellis', role: 'admin', active: true };
  const member = { subject: 'lee', displayName: 'Lee Chen', role: 'member', active: true };
  const denied = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.name));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { denied.push('unexpected origin'); return route.abort(); }
    const path = url.pathname;
    if (path === '/organization') return route.fulfill({ path: 'dist-organization/index.html' });
    if (/^\/assets\/[\w.-]+$/.test(path)) return route.fulfill({ path: 'dist-organization' + path });
    if (path === '/api/enterprise/session') return route.fulfill({ json: { organizationId, accountDomain: 'northstar.test',
      access: role ? { name, role, displayName: role === 'admin' ? admin.displayName : member.displayName,
        expiresAt: Date.now() + 300000, workspaces: [{ name: 'Design', actions: ['simple.execute'] }] } : null } });
    if (role !== 'admin') { denied.push(path); return route.fulfill({ status: 403 }); }
    const base = '/api/enterprise/organizations/studio/';
    if (path === base + 'overview') return route.fulfill({ json: { organization: { id: organizationId, name },
      users: { total: 2, active: 2, admins: 1 }, audit: { eventCount: 24 },
      identity: { subject: 'rin', issuer: 'https://id.northstar.test', status: 'Verified session' },
      controls: { policy: 'Workspace grants', provisioning: 'Manual' } } });
    if (path === base + 'members') return route.fulfill({ json: { organizationId, members: [admin, member] } });
    if (path === base + 'workspaces') return route.fulfill({ json: { organizationId,
      workspaces: [{ id: 'design', name: 'Design', active: true }] } });
    denied.push(path);
    await route.fulfill({ status: 403 });
  });
  for (const mode of ['setup', 'admin', 'member', 'revoked']) {
    role = ['member', 'admin'].includes(mode) ? mode : null;
    await page.goto(origin + '/organization' + (mode === 'setup' ? '#setup' : ''));
    await page.getByText(mode === 'admin' ? 'Directory' : role ? 'Your workspace access' : 'Continue with SSO',
      { exact: true }).waitFor();
    assert.equal(await page.getByText('Directory', { exact: true }).count(), mode === 'admin' ? 1 : 0);
    if (mode === 'admin') {
      await page.getByText('Design', { exact: true }).first().waitFor();
      await page.getByText('Add a member').click();
      await page.getByLabel('OIDC subject').waitFor();
    }
    if (mode !== 'admin') assert.equal(await page.getByText('Rin Ellis', { exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: output + '/' + mode + '.png' });
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(denied, []);
  console.log('PASS: synthetic organization setup, admin, member and revoked views');
} finally { await browser.close(); }
