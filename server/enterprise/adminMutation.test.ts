import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import express from 'express';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerDirectory } from './serverDirectory';
import { createEnterpriseAdminMutationRouter, createEnterpriseBrowserRouter, createEnterpriseLogoutRouter, createEnterpriseWorkspaceRouter } from './oidcHttp';
import { enterpriseTargetPath } from '../../shared/enterpriseTarget';

const origin = 'http://127.0.0.1:39394';
const issuer = 'https://idp.example/tenant';
// Denials coalesce in fixed ten-minute UTC windows, not ten minutes from the first request.
const auditBoundary = Date.parse('2026-12-15T13:20:00Z');
const paths: string[] = [];
afterEach(async () => {
  setSystemTime();
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), 'enterprise-admin-'));
  paths.push(parent);
  const directory = new ServerDirectory(join(parent, 'private', 'directory.json'));
  await directory.bootstrap('org-a', 'Acme', issuer,
    { organizationId: 'org-a', subject: 'alice', displayName: 'Alice', role: 'admin', active: true });
  await directory.bootstrap('org-b', 'Beta', issuer,
    { organizationId: 'org-b', subject: 'bob', displayName: 'Bob', role: 'admin', active: true });
  const { token: admin, identity } = await directory.createSession(issuer, 'org-a', 'alice', Date.now() + 60_000);
  await directory.setMember(identity,
    { organizationId: 'org-a', subject: 'carol', displayName: 'Carol', role: 'member', active: true });
  const { token: member } = await directory.createSession(issuer, 'org-a', 'carol', Date.now() + 60_000);
  const app = express();
  const options = { applicationOrigin: origin, allowInsecureLoopbackForTests: true,
    verifySession: (token: string) => directory.verifySession(token), directory };
  app.use('/api/enterprise', createEnterpriseBrowserRouter(options));
  app.use('/api/enterprise', createEnterpriseAdminMutationRouter(options));
  app.use('/api/enterprise', createEnterpriseWorkspaceRouter(options));
  app.use('/api/enterprise', createEnterpriseLogoutRouter(options));
  const path = '/api/enterprise/organizations/org-a/members/carol/deactivate';
  const post = (url = path, token = admin, body: object = {}) => request(app).post(url).set('Host', '127.0.0.1:39394')
    .set('Origin', origin).set('Sec-Fetch-Site', 'same-origin').set('X-Interpreter-CSRF', '1')
    .set('Cookie', `interpreter-enterprise-session=${token}`).set('Content-Type', 'application/json').send(body);
  return { directory, app, admin, member, identity, path, post, file: join(parent, 'private', 'directory.json') };
}

describe('opaque enterprise targets', () => {
  for (const subject of ['.', '..']) test(`round trips ${subject} through grant, revoke, session termination and restore`, async () => {
    const { directory, admin, member, identity, app, post, file } = await fixture();
    const root = '/api/enterprise/organizations/org-a';
    const url = (kind: string, id: string, action: string) =>
      new URL(`${root}/${kind}/${enterpriseTargetPath(id)}/${action}`, origin).pathname;
    const target = (action: string) => url('members', subject, action);
    const grants = url('workspaces', subject, 'grants');
    const read = () => request(app).get(grants).set('Host', '127.0.0.1:39394')
      .set('Cookie', `interpreter-enterprise-session=${admin}`);
    expect((await post(root + '/workspaces', admin, { id: subject, name: 'Reserved' })).status).toBe(403);
    expect(await directory.listWorkspaces(identity)).toEqual([]);
    // Seed an inventory created before the reserved-ID check. Existing
    // entries still need to be manageable, including grant removal.
    const snapshot = JSON.parse(await readFile(file, 'utf8'));
    snapshot.organizations['org-a'].workspaces = { [subject]: { id: subject, name: 'Previous', active: true } };
    await writeFile(file, JSON.stringify(snapshot));
    await directory.enrollMember(identity, subject, 'Opaque');
    const session = await directory.createSession(issuer, 'org-a', subject, Date.now() + 60_000, 1);
    const grant = { subject, action: 'simple.execute', granted: true };
    expect((await post(grants, member, grant)).status).toBe(403);
    expect((await post(grants, admin, grant)).status).toBe(204);
    expect((await read()).body).toEqual({ organizationId: 'org-a', workspaceId: subject,
      grants: [{ subject, actions: [grant.action] }] });
    expect((await post(grants, admin, { ...grant, granted: false })).status).toBe(204);
    expect((await read()).body.grants).toEqual([]);
    expect((await post(root + '/members/opaque/2f/revoke-sessions')).status).toBe(403);
    expect((await post(target('revoke-sessions'), member)).status).toBe(403);
    expect(await directory.verifySession(session.token)).not.toBeNull();
    expect((await post(target('revoke-sessions'))).status).toBe(204);
    expect(await directory.verifySession(session.token)).toBeNull();
    expect((await post(target('deactivate'))).status).toBe(204);
    const suspended = await directory.getMember('org-a', subject);
    expect(suspended?.active).toBe(false);
    expect((await post(target('restore')).set('If-Match', `"${suspended?.deactivationId}"`)).status).toBe(204);
    expect((await directory.getMember('org-a', subject))?.active).toBe(true);
    expect(await directory.verifySession(session.token)).toBeNull();
    expect(await directory.verifySession(member)).not.toBeNull();
    expect((await post(url('workspaces', subject, 'deactivate'))).status).toBe(204);
    expect(await directory.listWorkspaces(identity)).toEqual([{ id: subject, name: 'Previous', active: false }]);
  });

  test('opaque aliases never shadow literal subjects', async () => {
    const { directory, identity, post } = await fixture();
    for (const subject of ['.', 'opaque/2e', '%2e', '2e', 'opaque']) {
      await directory.setMember(identity, { organizationId: 'org-a', subject, displayName: 'Test', role: 'member', active: true });
    }
    const path = (id: string) => new URL('/api/enterprise/organizations/org-a/members/' +
      enterpriseTargetPath(id) + '/deactivate', origin).pathname;
    for (const id of ['opaque/2e', '%2e', '2e', 'opaque']) {
      expect((await post(path(id))).status).toBe(204);
      expect((await directory.getMember('org-a', id))?.active).toBe(false);
      expect((await directory.getMember('org-a', '.'))?.active).toBe(true);
    }
  });
});

describe('unmounted same-origin member deactivation', () => {
  test('only a current tenant admin can undo one specific deactivation, with no privilege or cookie revival', async () => {
    const { directory, admin, member, identity, post, app } = await fixture();
    const base = '/api/enterprise/organizations/org-a/members';
    const path = base + '/dave/restore';
    const foreign = (await directory.auditSummary('org-b')).eventCount;
    await directory.setMember(identity, { organizationId: 'org-a', subject: 'dave',
      displayName: 'Dave', role: 'admin', active: true });
    await directory.createWorkspace(identity, 'ops', 'Operations');
    await directory.setRuntimeGrant(identity, 'ops', 'dave', 'agent.execute', true);
    const old = await directory.createSession(issuer, 'org-a', 'dave', Date.now() + 60_000);
    expect((await post(base + '/dave/deactivate')).status).toBe(204);
    const listed = await request(app).get(base).set('Host', '127.0.0.1:39394')
      .set('Cookie', `interpreter-enterprise-session=${admin}`);
    expect(listed.status).toBe(200);
    const id = listed.body.members.find((m: { subject: string }) => m.subject === 'dave').deactivationId;
    expect(id).toMatch(/^[a-f0-9]{32}$/);
    const restore = (token = admin, url = path) => post(url, token).set('If-Match', `"${id}"`);
    expect((await post(path)).status).toBe(403);
    expect((await post(path).set('If-Match', '*')).status).toBe(403);
    expect((await restore().unset('Origin')).status).toBe(403);
    expect((await restore().unset('X-Interpreter-CSRF')).status).toBe(403);
    expect((await restore(member)).status).toBe(403);
    expect((await restore(old.token)).status).toBe(403);
    expect((await restore(admin, path.replace('org-a', 'org-b'))).status).toBe(403);
    expect((await restore(admin, base + '/unknown/restore')).status).toBe(403);
    await directory.setMember(identity, { organizationId: 'org-a', subject: 'external',
      displayName: 'Externally disabled', role: 'member', active: false });
    expect((await restore(admin, base + '/external/restore')).status).toBe(403);
    expect((await directory.getMember('org-a', 'external'))?.active).toBe(false);
    expect((await restore(admin, base + '/alice/restore')).status).toBe(403);
    expect((await directory.getMember('org-a', 'dave'))?.active).toBe(false);
    expect((await restore()).status).toBe(204);
    expect((await restore()).status).toBe(403);
    expect(await directory.getMember('org-a', 'dave')).toEqual({ organizationId: 'org-a',
      subject: 'dave', displayName: 'Dave', role: 'member', active: true });
    expect(await directory.listWorkspaceGrants(identity, 'ops')).toEqual([]);
    expect(await directory.verifySession(old.token)).toBeNull();
    expect(await directory.verifySession(member)).not.toBeNull();
    const fresh = await directory.createSession(issuer, 'org-a', 'dave', Date.now() + 60_000, 1);
    expect(await directory.readAdmin(fresh.identity, 'overview')).toBeNull();
    expect((await post(base + '/dave/deactivate')).status).toBe(204);
    expect((await restore()).status).toBe(403); // Stale admin tab cannot undo the second suspension.
    expect((await directory.getMember('org-a', 'dave'))?.active).toBe(false);
    expect((await directory.auditSummary('org-b')).eventCount).toBe(foreign);
    const events = (await directory.listAudit(identity)).filter((e) => e.action === 'organization.member.restore');
    expect(events.filter((e) => e.outcome === 'allowed')).toMatchObject([{ subject: 'alice', targetSubject: 'dave' }]);
    expect(events.find((e) => e.subject === 'carol')).toMatchObject({ outcome: 'denied' });
    expect(JSON.stringify(events)).not.toContain(id);
  });
  test('opaque OIDC subjects survive encoded admin URLs without crossing tenant or prototype boundaries', async () => {
    const { directory, identity, post } = await fixture();
    const foreignBefore = (await directory.auditSummary('org-b')).eventCount;
    const subjects = ['auth0|dave', 'org/team', '__proto__', 'S'.repeat(255), ' ', 'zero\u0000byte', 'quote"slash\\'];
    for (const subject of subjects) {
      await directory.setMember(identity, { organizationId: 'org-a', subject,
        displayName: 'Synthetic member', role: 'member', active: true });
      const session = await directory.createSession(issuer, 'org-a', subject, Date.now() + 60_000);
      expect((await post(`/api/enterprise/organizations/org-a/members/${encodeURIComponent(subject)}/deactivate`)).status)
        .toBe(204);
      expect((await directory.getMember('org-a', subject))?.active).toBe(false);
      expect(await directory.verifySession(session.token)).toBeNull();
    }
    const scoped = await directory.listAudit(identity);
    expect(scoped.filter((event) => event.action === 'organization.member.deactivate' &&
      event.outcome === 'allowed').map((event) => event.targetSubject))
      .toEqual(subjects);
    expect((await directory.auditSummary('org-b')).eventCount).toBe(foreignBefore);
  });

  test('administrator demotion preserves a recoverable admin, revokes sessions and audits only the actor tenant', async () => {
    setSystemTime(auditBoundary - 1);
    const { directory, admin, member, identity, post } = await fixture();
    const path = '/api/enterprise/organizations/org-a/members/dave/demote';
    const before = (await directory.auditSummary('org-a')).eventCount;
    const foreign = (await directory.auditSummary('org-b')).eventCount;
    expect((await post('/api/enterprise/organizations/org-a/members/alice/demote')).status).toBe(403);
    expect((await post('/api/enterprise/organizations/org-a/members/carol/demote', member)).status).toBe(403);
    await directory.setMember(identity, { organizationId: 'org-a', subject: 'dave',
      displayName: 'Dave', role: 'admin', active: true });
    const second = await directory.createSession(issuer, 'org-a', 'dave', Date.now() + 60_000);
    expect((await post(path).unset('Origin')).status).toBe(403);
    expect((await post(path).unset('X-Interpreter-CSRF')).status).toBe(403);
    expect((await post(path, member)).status).toBe(403);
    expect((await post('/api/enterprise/organizations/org-b/members/bob/demote')).status).toBe(403);
    expect((await directory.auditSummary('org-b')).eventCount).toBe(foreign);
    expect((await post(path)).status).toBe(204);
    expect((await directory.getMember('org-a', 'dave'))?.role).toBe('member');
    expect((await directory.getMember('org-a', 'dave'))?.active).toBe(true);
    expect(await directory.verifySession(second.token)).toBeNull();
    expect(await directory.verifySession(admin)).not.toBeNull();
    // Two denied member demotions count in one window; successful demotion
    // remains a separate committed audit event.
    expect((await directory.auditSummary('org-a')).eventCount).toBe(before + 6);
    const events = await directory.listAudit(identity);
    expect(events.find((event) => event.subject === 'carol' && event.action === 'organization.member.demote'))
      .toMatchObject({ outcome: 'denied', count: 2 });
    expect(events.at(-1)).toMatchObject({ action: 'organization.member.demote',
      subject: 'alice', targetSubject: 'dave', outcome: 'allowed' });
    const subsequent = await directory.createSession(issuer, 'org-a', 'dave', Date.now() + 60_000);
    expect((await directory.verifySession(subsequent.token))?.subject).toBe('dave');
    expect((await post(path)).status).toBe(403); // Cannot silently repeat or promote.
  });
  test('active member and last-admin mutation denials commit to the actor tenant only', async () => {
    const { directory, admin, member, identity, path, post } = await fixture();
    const before = (await directory.auditSummary('org-a')).eventCount;
    const foreign = (await directory.auditSummary('org-b')).eventCount;
    expect((await post(path, member)).status).toBe(403);
    expect((await post('/api/enterprise/organizations/org-a/members/alice/deactivate', admin)).status).toBe(403);
    expect((await post('/api/enterprise/organizations/org-a/members/alice/revoke-sessions', admin)).status).toBe(403);
    expect((await directory.auditSummary('org-a')).eventCount).toBe(before + 3);
    expect((await directory.auditSummary('org-b')).eventCount).toBe(foreign);
    const events = await directory.listAudit(identity);
    expect(events.slice(-3).map((event) => [event.subject, event.targetSubject, event.outcome]))
      .toEqual([['carol', undefined, 'denied'], ['alice', 'alice', 'denied'], ['alice', 'alice', 'denied']]);
    expect(events.at(-3)?.targetDigest).toBe(`member:${createHash('sha256').update('carol').digest('hex').slice(0, 16)}`);
    await directory.revokeSession(identity);
    const after = (await directory.auditSummary('org-a')).eventCount;
    expect((await post(path, admin)).status).toBe(403);
    expect((await directory.auditSummary('org-a')).eventCount).toBe(after);
  });
  test('repeatable member HTTP denials cannot starve an administrator mutation or write into another tenant', async () => {
    setSystemTime(auditBoundary - 1);
    const { directory, admin, member, identity, path, post } = await fixture();
    const before = (await directory.auditSummary('org-a')).eventCount;
    const foreignBefore = (await directory.auditSummary('org-b')).eventCount;
    for (let i = 0; i < 128; i++) expect((await post(path, member)).status).toBe(403);
    expect((await directory.auditSummary('org-a')).eventCount).toBe(before + 1);
    expect((await directory.auditSummary('org-b')).eventCount).toBe(foreignBefore);
    const events = await directory.listAudit(identity);
    const denial = events.find((event) => event.action === 'organization.member.deactivate' &&
      event.subject === 'carol' && event.outcome === 'denied');
    expect(denial).toMatchObject({
        count: 128,
        targetDigest: `member:${createHash('sha256').update('carol').digest('hex').slice(0, 16)}`,
      });
    expect(denial?.targetSubject).toBeUndefined();
    // The next denial closes the previous window without losing or double-counting it.
    setSystemTime(auditBoundary);
    expect((await post(path, member)).status).toBe(403);
    // The first listAudit also committed one successful administrator read.
    expect((await directory.auditSummary('org-a')).eventCount).toBe(before + 3);
    const afterRollover = await directory.listAudit(identity);
    expect(afterRollover.filter((event) => event.action === 'organization.audit.read')).toEqual([
      expect.objectContaining({ subject: 'alice', outcome: 'allowed' }),
    ]);
    const windows = afterRollover.filter((event) =>
      event.action === 'organization.member.deactivate' && event.subject === 'carol' && event.outcome === 'denied');
    expect(windows.map(({ firstAt, count }) => [firstAt, count])).toEqual([
      [new Date(auditBoundary - 1).toISOString(), 128],
      [new Date(auditBoundary).toISOString(), 1],
    ]);
    expect((await post(path, admin)).status).toBe(204);
    expect((await directory.getMember('org-a', 'carol'))?.active).toBe(false);
    expect(await directory.verifySession(member)).toBeNull();
    expect((await directory.auditSummary('org-b')).eventCount).toBe(foreignBefore);
  }, 60_000);
  test('cross-tenant admin URL probes are denied and audited only to an active actor tenant', async () => {
    const { directory, app, admin, identity, post } = await fixture();
    const before = (await directory.auditSummary('org-a')).eventCount;
    const foreignBefore = (await directory.auditSummary('org-b')).eventCount;
    for (const path of ['overview', 'activity', 'activity/export']) {
      expect((await request(app).get(`/api/enterprise/organizations/org-b/${path}`)
        .set('Host', '127.0.0.1:39394').set('Cookie', `interpreter-enterprise-session=${admin}`)).status).toBe(403);
    }
    for (const path of ['members/bob/deactivate', 'members/bob/revoke-sessions', 'session/logout']) {
      expect((await post(`/api/enterprise/organizations/org-b/${path}`)).status).toBe(403);
    }
    expect((await directory.auditSummary('org-a')).eventCount).toBe(before + 6);
    expect((await directory.auditSummary('org-b')).eventCount).toBe(foreignBefore);
    const scoped = await directory.listAudit(identity);
    // The caller-chosen foreign identifier is recorded only as a marked digest.
    const foreignDigest = `organization:${createHash('sha256').update('org-b').digest('hex').slice(0, 16)}`;
    expect(scoped.slice(-6).map((event) => [event.organizationId, event.targetOrganizationId, event.targetDigest, event.outcome]))
      .toEqual(Array.from({ length: 6 }, () => ['org-a', undefined, foreignDigest, 'denied']));
    await expect(directory.recordTenantDenial({ ...identity, organizationId: 'org-b' }, 'org-a', 'overview'))
      .rejects.toThrow('Access denied');
    await directory.revokeSession(identity);
    const after = (await directory.auditSummary('org-a')).eventCount;
    expect((await request(app).get('/api/enterprise/organizations/org-b/overview')
      .set('Host', '127.0.0.1:39394').set('Cookie', `interpreter-enterprise-session=${admin}`)).status).toBe(403);
    expect((await directory.auditSummary('org-a')).eventCount).toBe(after);
  });
  test('full audit export is tenant-scoped, attachment-only and committed before download', async () => {
    const { directory, app, admin, member } = await fixture();
    const url = '/api/enterprise/organizations/org-a/activity/export';
    const get = (path: string, token: string) => request(app).get(path)
      .set('Host', '127.0.0.1:39394').set('Cookie', `interpreter-enterprise-session=${token}`);
    const before = (await directory.auditSummary('org-a')).eventCount;
    expect((await get(url, member)).status).toBe(403);
    expect((await get('/api/enterprise/organizations/org-b/activity/export', admin)).status).toBe(403);
    expect((await get(url, admin).set('Origin', 'http://untrusted.test')).status).toBe(403);
    expect((await get(url, admin).set('Authorization', `Bearer ${admin}`)).status).toBe(403);
    const downloaded = await get(url, admin);
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers['content-disposition']).toBe('attachment; filename="organization-audit.json"');
    expect(downloaded.headers['cache-control']).toBe('no-store');
    expect(downloaded.headers['x-content-type-options']).toBe('nosniff');
    expect(downloaded.body.organizationId).toBe('org-a');
    expect(downloaded.body.events).toHaveLength(before + 2); // Member and cross-tenant denials commit before export.
    expect(downloaded.body.events.every((event: { organizationId: string }) => event.organizationId === 'org-a')).toBe(true);
    expect((await directory.auditSummary('org-a')).eventCount).toBe(before + 3);
    const again = await get(url, admin);
    expect(again.body.events.at(-1)).toMatchObject({ action: 'organization.audit.export', outcome: 'allowed' });
    await directory.revokeSession((await directory.verifySession(admin))!);
    expect((await get(url, admin)).status).toBe(403);
  });
  test('admin ends all existing member sessions atomically without deactivating membership', async () => {
    const { directory, admin, member, post } = await fixture();
    const second = await directory.createSession(issuer, 'org-a', 'carol', Date.now() + 60_000);
    const before = await directory.auditSummary('org-a');
    const path = '/api/enterprise/organizations/org-a/members/carol/revoke-sessions';
    expect((await post(path).unset('Origin')).status).toBe(403);
    expect((await post(path).unset('X-Interpreter-CSRF')).status).toBe(403);
    expect((await post(path, member)).status).toBe(403);
    expect((await post('/api/enterprise/organizations/org-b/members/bob/revoke-sessions')).status).toBe(403);
    expect((await post('/api/enterprise/organizations/org-a/members/alice/revoke-sessions')).status).toBe(403);
    expect((await post(path)).status).toBe(204);
    expect(await directory.verifySession(member)).toBeNull();
    expect(await directory.verifySession(second.token)).toBeNull();
    expect(await directory.verifySession(admin)).not.toBeNull();
    expect((await directory.getMember('org-a', 'carol'))?.active).toBe(true);
    expect((await directory.auditSummary('org-a')).eventCount).toBe(before.eventCount + 4); // Three denied attempts and the successful kill.
    expect((await directory.listAudit((await directory.verifySession(admin))!)).some((event) =>
      event.action === 'organization.member.sessions.revoke' && event.subject === 'alice' && event.targetSubject === 'carol')).toBe(true);
    const newLogin = await directory.createSession(issuer, 'org-a', 'carol', Date.now() + 60_000);
    expect(await directory.verifySession(newLogin.token)).not.toBeNull(); // Session kill is not deprovisioning.
  });

  test('session-kill audit outage cannot report success or revoke any session', async () => {
    const { directory, member, post } = await fixture();
    const original = directory.revokeMemberSessions.bind(directory);
    directory.revokeMemberSessions = async () => { throw new Error('audit unavailable'); };
    expect((await post('/api/enterprise/organizations/org-a/members/carol/revoke-sessions')).status).toBe(503);
    directory.revokeMemberSessions = original;
    expect(await directory.verifySession(member)).not.toBeNull();
  });
  test('organization-wide kill is admin-only, tenant-scoped, audited and ends its own caller session', async () => {
    const { directory, app, admin, member, identity, post } = await fixture();
    const second = await directory.createSession(issuer, 'org-a', 'carol', Date.now() + 60_000);
    const foreign = await directory.createSession(issuer, 'org-b', 'bob', Date.now() + 60_000);
    const path = '/api/enterprise/organizations/org-a/sessions/revoke-all';
    const before = (await directory.auditSummary('org-a')).eventCount;
    const foreignBefore = (await directory.auditSummary('org-b')).eventCount;
    expect((await post(path).unset('Origin')).status).toBe(403);
    expect((await post(path).unset('X-Interpreter-CSRF')).status).toBe(403);
    expect((await post(path).send({ organizationId: 'org-b' })).status).toBe(403);
    expect((await post(path, member)).status).toBe(403);
    expect((await post('/api/enterprise/organizations/org-b/sessions/revoke-all')).status).toBe(403);
    expect((await directory.auditSummary('org-a')).eventCount).toBe(before + 2);
    const committed = await post(path);
    expect(committed.status).toBe(204);
    expect(committed.headers['set-cookie'][0]).toContain('interpreter-enterprise-session=;');
    expect(await directory.verifySession(admin)).toBeNull();
    expect(await directory.verifySession(member)).toBeNull();
    expect(await directory.verifySession(second.token)).toBeNull();
    expect(await directory.verifySession(foreign.token)).not.toBeNull();
    expect((await directory.getMember('org-a', 'carol'))?.active).toBe(true);
    expect((await directory.auditSummary('org-a')).eventCount).toBe(before + 3);
    expect((await directory.auditSummary('org-b')).eventCount).toBe(foreignBefore);
    expect((await post(path)).status).toBe(403);
    expect((await request(app).get('/api/enterprise/organizations/org-a/overview')
      .set('Host', '127.0.0.1:39394').set('Cookie', `interpreter-enterprise-session=${admin}`)).status).toBe(403);
    await expect(directory.revokeOrganizationSessions(identity)).rejects.toThrow('Access denied');
    const fresh = await directory.createSession(issuer, 'org-a', 'alice', Date.now() + 60_000, 1);
    const events = await directory.listAudit(fresh.identity);
    expect(events.filter((event) => event.action.includes('revoke-all')).map((event) => [event.action, event.outcome])).toEqual([
      ['organization.sessions.revoke-all', 'denied'],
      ['organization.revoke-all-sessions.cross-tenant', 'denied'],
      ['organization.sessions.revoke-all', 'allowed'],
    ]);
  });
  test('organization-wide kill storage outage leaves every session and cookie intact', async () => {
    const { directory, admin, member, post } = await fixture();
    const original = directory.revokeOrganizationSessions.bind(directory);
    directory.revokeOrganizationSessions = async () => { throw new Error('audit unavailable'); };
    const response = await post('/api/enterprise/organizations/org-a/sessions/revoke-all');
    expect(response.status).toBe(503);
    expect(response.headers['set-cookie']).toBeUndefined();
    directory.revokeOrganizationSessions = original;
    expect(await directory.verifySession(admin)).not.toBeNull();
    expect(await directory.verifySession(member)).not.toBeNull();
  });
  test('self logout durably revokes only this tenant session and clears the cookie after the audit commits', async () => {
    const { directory, admin, member, post } = await fixture();
    const logout = '/api/enterprise/organizations/org-a/session/logout';
    const before = await directory.auditSummary('org-a');
    expect((await post(logout).unset('Origin')).status).toBe(403);
    expect((await post(logout).unset('X-Interpreter-CSRF')).status).toBe(403);
    expect((await post(logout).set('Origin', 'http://untrusted.test')).status).toBe(403);
    expect((await post('/api/enterprise/organizations/org-b/session/logout')).status).toBe(403);
    expect((await post(logout).send({ subject: 'carol' })).status).toBe(403);
    expect((await post(logout, '').unset('Cookie')).status).toBe(401);
    const confirmed = await post(logout);
    expect(confirmed.status).toBe(204);
    expect(confirmed.headers['set-cookie'][0]).toContain('interpreter-enterprise-session=;');
    expect(await directory.verifySession(admin)).toBeNull();
    expect(await directory.verifySession(member)).not.toBeNull();
    expect((await directory.auditSummary('org-a')).eventCount).toBe(before.eventCount + 2); // Foreign-target denial and logout.
    expect((await post(logout)).status).toBe(403);
  });

  test('logout storage outage does not clear the cookie or claim revocation', async () => {
    const { directory, admin, post } = await fixture();
    const original = directory.revokeSession.bind(directory);
    directory.revokeSession = async () => { throw new Error('storage unavailable'); };
    const result = await post('/api/enterprise/organizations/org-a/session/logout');
    expect(result.status).toBe(503);
    expect(result.headers['set-cookie']).toBeUndefined();
    directory.revokeSession = original;
    expect(await directory.verifySession(admin)).not.toBeNull();
  });
  test('parallel dashboard reads serialize without losing any audit event', async () => {
    const { directory, app, admin } = await fixture();
    const before = await directory.auditSummary('org-a');
    const urls = ['overview', 'members', 'overview', 'members'];
    const responses = await Promise.all(urls.map((view) => request(app)
      .get(`/api/enterprise/organizations/org-a/${view}`)
      .set('Host', '127.0.0.1:39394').set('Cookie', `interpreter-enterprise-session=${admin}`)));
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200]);
    expect((await directory.auditSummary('org-a')).eventCount).toBe(before.eventCount + 4);
  });

  test('admin deactivation atomically revokes member sessions and records scoped audit', async () => {
    const { directory, app, admin, member, post } = await fixture();
    expect((await post()).status).toBe(204);
    expect(await directory.verifySession(member)).toBeNull();
    expect((await directory.getMember('org-a', 'carol'))?.active).toBe(false);
    const overview = await request(app).get('/api/enterprise/organizations/org-a/overview')
      .set('Host', '127.0.0.1:39394').set('Cookie', `interpreter-enterprise-session=${admin}`);
    expect(overview.status).toBe(200);
    expect(overview.body.users).toMatchObject({ total: 2, active: 1, admins: 1 });
    expect((await directory.listAudit((await directory.verifySession(admin))!)).some((event) =>
      event.action === 'organization.member.deactivate' && event.subject === 'alice' && event.targetSubject === 'carol')).toBe(true);
  });

  test('rejects CSRF, cross-tenant, member actor, last admin and replay without mutation', async () => {
    const { directory, member, admin, identity, post, path } = await fixture();
    expect((await post().unset('Origin')).status).toBe(403);
    expect((await post().unset('X-Interpreter-CSRF')).status).toBe(403);
    expect((await post().set('Origin', 'http://untrusted.test')).status).toBe(403);
    expect((await post().set('Sec-Fetch-Site', 'cross-site')).status).toBe(403);
    expect((await post().send({ active: true })).status).toBe(403);
    expect((await post(path, member)).status).toBe(403);
    expect((await post('/api/enterprise/organizations/org-b/members/bob/deactivate')).status).toBe(403);
    expect((await post('/api/enterprise/organizations/org-a/members/alice/deactivate')).status).toBe(403);
    expect((await directory.getMember('org-a', 'carol'))?.active).toBe(true);
    expect((await post()).status).toBe(204);
    expect((await post()).status).toBe(403);
    await directory.revokeSession(identity);
    expect((await post(path, admin)).status).toBe(403);
    expect((await directory.getMember('org-b', 'bob'))?.active).toBe(true);
  });

  test('directory outage fails closed before any successful response', async () => {
    const { directory, post } = await fixture();
    const original = directory.deactivateMember.bind(directory);
    directory.deactivateMember = async () => { throw new Error('storage unavailable'); };
    expect((await post()).status).toBe(503);
    directory.deactivateMember = original;
    expect((await directory.getMember('org-a', 'carol'))?.active).toBe(true);
  });
});
