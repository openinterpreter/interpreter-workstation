import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { EnterpriseAdminDashboard } from './EnterpriseAdminDashboard';

afterEach(() => vi.unstubAllGlobals());

const overview = { organization: { id: 'org-a', name: 'Acme' }, users: { total: 1, active: 1, admins: 1 },
  audit: { eventCount: 3, latestAt: null }, identity: { issuer: 'https://idp.example/tenant', subject: 'alice', status: 'verified session' },
  controls: { policy: 'not enforced', provisioning: 'not configured', modelRegistry: 'not configured' } };
const auditResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('admin dashboard shell', () => {
  test.each([['.', '2e'], ['..', '2e2e']])('routes reserved target %s without browser normalization', async (subject, hex) => {
    const paths: string[] = [];
    const base = '/api/enterprise/organizations/org-a';
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, 'https://org.example').pathname;
      if (init?.method === 'POST') { paths.push(path); return { status: 204 }; }
      if (path.endsWith('/grants')) {
        paths.push(path);
        return { status: 200, json: async () => ({ organizationId: 'org-a', workspaceId: subject, grants: [] }) };
      }
      return { ok: true, status: 200, json: async () => path.endsWith('/workspaces')
        ? { organizationId: 'org-a', workspaces: [{ id: subject, name: 'Existing', active: true }] }
        : path.endsWith('/members') ? { organizationId: 'org-a', members: [
          { subject: 'alice', displayName: 'Alice', role: 'admin', active: true },
          { subject, displayName: 'Other', role: 'member', active: true },
        ] } : { ...overview, users: { total: 2, active: 2, admins: 1 } } };
    }));
    const click = async (text: string) => act(async () => { fireEvent.click(screen.getByText(text)); });
    await act(async () => { render(<EnterpriseAdminDashboard organizationId="org-a" workspaceAdministrationEnabled />); });
    await click('Manage access');
    expect(screen.getByText('No execution grants for this workspace.')).toBeInTheDocument();
    await click('Close access');
    await click('End sessions');
    await click('Confirm end sessions');
    expect(paths).toEqual([base + '/workspaces/opaque/' + hex + '/grants', base + '/members/opaque/' + hex + '/revoke-sessions']);
  });

  test.each([204, 403, 503])('restoration confirms a specific suspension and refreshes or hides the directory (%i)', async (status) => {
    let restored = false;
    const id = 'a'.repeat(32);
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.endsWith('/members/team%2Fdave/restore')) {
        restored = status === 204;
        return { status };
      }
      return { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [
          { subject: 'alice', displayName: 'Alice', role: 'admin', active: true },
          { subject: 'inactive', displayName: 'Unmanaged', role: 'member', active: false },
          { subject: 'team/dave', displayName: 'Dave', role: restored ? 'member' : 'admin',
            active: restored, deactivationId: restored ? undefined : id },
        ] } : { ...overview, users: { total: 3, active: restored ? 2 : 1, admins: 1 } } };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore as member' }));
    expect(screen.getByText(/Pending sign-ins across this organization/)).toHaveTextContent('team/dave');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Restore as member' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm restoration' })); });
    expect(fetchMock.mock.calls[2]).toMatchObject(['/api/enterprise/organizations/org-a/members/team%2Fdave/restore',
      { method: 'POST', credentials: 'same-origin', body: '{}',
        headers: { 'X-Interpreter-CSRF': '1', 'If-Match': `"${id}"` } }]);
    if (status === 204) {
      expect(screen.getByRole('button', { name: 'Deactivate' })).toBeInTheDocument();
      expect(screen.getByText(/A new sign-in is required/)).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(5);
    } else {
      expect(screen.getByRole('alert')).toHaveTextContent('change was not confirmed');
      expect(screen.queryByText('Dave')).not.toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: 'Restore as member' })).not.toBeInTheDocument();
  });
  test('an administrator can end another admin session without silently demoting them or ending their own', async () => {
    let revoked = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/members/dave/revoke-sessions')) {
        expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', body: '{}' });
        expect(init?.headers).toMatchObject({ 'X-Interpreter-CSRF': '1' });
        revoked = true;
        return { status: 204 };
      }
      return { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [
          { subject: 'alice', displayName: 'Alice', role: 'admin', active: true },
          { subject: 'dave', displayName: 'Dave', role: 'admin', active: true },
        ] } : { ...overview, users: { total: 2, active: 2, admins: 2 },
          audit: { eventCount: revoked ? 4 : 3, latestAt: null } } };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'End sessions' }));
    expect(screen.getByText(/End Dave's current sessions/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm end sessions' }));
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument());
    expect(screen.getByText(/Sessions ended\. This person can sign in again/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Demote admin' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'End sessions' })).toBeInTheDocument();
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('/members/alice/revoke-sessions');
  });
  test('another administrator can be deactivated in one confirmed action without stranding the last admin', async () => {
    let deactivated = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/members/dave/deactivate')) {
        expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', body: '{}' });
        expect(init?.headers).toMatchObject({ 'X-Interpreter-CSRF': '1' });
        deactivated = true;
        return { status: 204 };
      }
      return { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [
          { subject: 'alice', displayName: 'Alice', role: 'admin', active: true },
          { subject: 'dave', displayName: 'Dave', role: 'admin', active: !deactivated },
        ] } : { ...overview, users: { total: 2, active: deactivated ? 1 : 2,
          admins: deactivated ? 1 : 2 }, audit: { eventCount: deactivated ? 4 : 3, latestAt: null } } };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Deactivate admin' }));
    expect(screen.getByText(/Deactivate administrator Dave and end their sessions/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm deactivation' }));
    await waitFor(() => expect(screen.getByText('Inactive')).toBeInTheDocument());
    expect(screen.getByText('Dave')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deactivate admin' })).not.toBeInTheDocument();
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('/members/alice/deactivate');
  });
  test('confirmed admin demotion refetches authority, never offers self or last-admin demotion', async () => {
    let demoted = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/members/dave/demote')) {
        expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', body: '{}' });
        expect(init?.headers).toMatchObject({ 'X-Interpreter-CSRF': '1' });
        demoted = true;
        return { status: 204 };
      }
      return { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [
          { subject: 'alice', displayName: 'Alice', role: 'admin', active: true },
          { subject: 'dave', displayName: 'Dave', role: demoted ? 'member' : 'admin', active: true },
        ] }
        : { ...overview, users: { total: 2, active: 2, admins: demoted ? 1 : 2 },
          audit: { eventCount: demoted ? 4 : 3, latestAt: null } } };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Demote admin' }));
    expect(screen.getByText(/Remove Dave's administrator role and end their sessions/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm demotion' }));
    await waitFor(() => expect(screen.getByText(/Administrator role removed and existing sessions ended/)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Demote admin' })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
  test('unconfirmed administrator demotion hides stale tenant data and reports no role change', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/members/dave/demote') ? { status: 503 } :
      { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [
          { subject: 'alice', displayName: 'Alice', role: 'admin', active: true },
          { subject: 'dave', displayName: 'Dave', role: 'admin', active: true },
        ] } : { ...overview, users: { total: 2, active: 2, admins: 2 } } }));
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Demote admin' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm demotion' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The change was not confirmed');
    expect(screen.queryByText('Dave')).not.toBeInTheDocument();
    expect(screen.queryByText(/Administrator role removed/)).not.toBeInTheDocument();
  });
  test('opt-in workspace mutation refetches the organization audit summary', async () => {
    let count = 3;
    const workspaces: { id: string; name: string; active: boolean }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/workspaces') && init?.method === 'POST') {
        workspaces.push({ ...JSON.parse(String(init.body)), active: true }); count++;
        return { status: 204 };
      }
      return { status: 200, ok: true, json: async () => url.endsWith('/workspaces')
        ? { organizationId: 'org-a', workspaces: structuredClone(workspaces) }
        : url.endsWith('/members') ? { organizationId: 'org-a', members: [] }
          : { ...overview, audit: { eventCount: count, latestAt: null } } };
    }));
    render(<EnterpriseAdminDashboard organizationId="org-a" workspaceAdministrationEnabled />);
    expect(await screen.findByText('No workspaces registered.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Workspace identifier'), { target: { value: 'research' } });
    fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: 'Research' } });
    fireEvent.click(screen.getByRole('button', { name: 'Register workspace' }));
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument());
    expect(await screen.findByText('research · Active registry entry')).toBeInTheDocument();
  });
  test('workspace inventory outage hides the rest of the organization dashboard', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/workspaces') ? { status: 503 }
      : { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [] } : overview }));
    render(<EnterpriseAdminDashboard organizationId="org-a" workspaceAdministrationEnabled />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Organization data is hidden');
    expect(screen.queryByText('Acme')).not.toBeInTheDocument();
  });
  test('loads only tenant-scoped recent audit on request, never an export or bearer', async () => {
    const fetchMock = vi.fn(async (url: string) => ({ ok: true, json: async () =>
      url.endsWith('/activity') ? { organizationId: 'org-a', events: [{ organizationId: 'org-a', subject: 'alice',
        action: 'organization.member.sessions.revoke', outcome: 'allowed', at: '2026-11-08T10:00:00Z' },
      { organizationId: 'org-a', subject: 'alice', targetDomain: 'acme.example',
        action: 'organization.domain.verify', outcome: 'allowed', at: '2026-11-08T10:00:30Z' },
      { organizationId: 'org-a', subject: 'alice', targetOrganizationId: 'org-b',
        action: 'organization.overview.cross-tenant', outcome: 'denied', at: '2026-11-08T10:01:00Z' }] } :
        url.endsWith('/members') ? { organizationId: 'org-a', members: [] } : overview }));
    vi.stubGlobal('fetch', fetchMock);
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    expect(await screen.findByText('Acme')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'View recent activity' }));
    expect(await screen.findByText(/organization.member.sessions.revoke/)).toBeInTheDocument();
    expect(screen.getByText(/attempted org-b/)).toBeInTheDocument();
    expect(screen.getByText('Domain: acme.example')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenCalledWith('/api/enterprise/organizations/org-a/activity',
      expect.objectContaining({ credentials: 'same-origin', cache: 'no-store' }));
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('Authorization');
    expect(screen.getByText(/Full export is a sensitive JSON file/)).toBeInTheDocument();
  });

  test('a mismatched activity tenant clears the stale directory', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true, json: async () =>
      url.endsWith('/activity') ? { organizationId: 'org-b', events: [] } :
        url.endsWith('/members') ? { organizationId: 'org-a', members: [] } : overview })));
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    expect(await screen.findByText('Acme')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View recent activity' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Access was not granted');
    expect(screen.queryByText('Acme')).not.toBeInTheDocument();
  });
  test('session kill requires confirmation, preserves member access and refetches the audit count', async () => {
    let ended = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/revoke-sessions')) {
        expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', body: '{}' });
        expect(init?.headers).toMatchObject({ 'X-Interpreter-CSRF': '1' });
        ended = true;
        return { status: 204 };
      }
      return { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [{ subject: 'carol', displayName: 'Carol', role: 'member', active: true }] }
        : { ...overview, audit: { eventCount: ended ? 4 : 3, latestAt: null } } };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'End sessions' }));
    expect(screen.getByText(/They can sign in again/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'End sessions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm end sessions' }));
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument());
    expect(screen.getByText(/Sessions ended\. This person can sign in again/)).toBeInTheDocument();
    expect(screen.getAllByText('Active')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'End sessions' })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
  test('sign out hides tenant data immediately and confirms server-side revocation', async () => {
    let resolveLogout!: (value: { status: number }) => void;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/session/logout')) {
        expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', body: '{}' });
        expect(init?.headers).toMatchObject({ 'X-Interpreter-CSRF': '1' });
        return new Promise<{ status: number }>((resolve) => { resolveLogout = resolve; });
      }
      return { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [{ subject: 'alice', displayName: 'Alice', role: 'admin', active: true }] } : overview };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(screen.queryByText('Alice')).not.toBeInTheDocument();
    resolveLogout({ status: 204 });
    expect(await screen.findByRole('alert')).toHaveTextContent('Signed out');
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument();
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('Authorization');
  });

  test('a late tenant-A sign-out cannot replace tenant-B directory or notice', async () => {
    let resolveLogout!: (value: { status: number }) => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/org-a/session/logout')) {
        return new Promise<{ status: number }>((resolve) => { resolveLogout = resolve; });
      }
      const second = url.includes('/org-b/');
      return { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: second ? 'org-b' : 'org-a', members: [{ subject: second ? 'bob' : 'alice',
          displayName: second ? 'Bob' : 'Alice', role: 'admin', active: true }] }
        : { ...overview, identity: { ...overview.identity, subject: second ? 'bob' : 'alice' },
          organization: { id: second ? 'org-b' : 'org-a', name: second ? 'Beta' : 'Acme' } } };
    }));
    const dashboard = render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    dashboard.rerender(<EnterpriseAdminDashboard organizationId="org-b" />);
    expect(await screen.findByText('Beta')).toBeInTheDocument();
    expect(screen.getByText('Bob')).toBeInTheDocument();
    await act(async () => { resolveLogout({ status: 204 }); });
    expect(screen.getByText('Beta')).toBeInTheDocument();
    expect(screen.getByText('Bob')).toBeInTheDocument();
    expect(screen.queryByText('Alice')).not.toBeInTheDocument();
    expect(screen.queryByText(/Signed out of this organization session/)).not.toBeInTheDocument();
  });

  test('failed sign out never claims the session was revoked', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/session/logout') ? { status: 503 } :
      { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [] } : overview }));
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be confirmed');
    expect(screen.queryByText('Signed out of this organization session.')).not.toBeInTheDocument();
  });
  test('organization session kill requires confirmation and hides data while revoking its caller', async () => {
    let resolveKill!: (value: { status: number }) => void;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/sessions/revoke-all')) {
        expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', body: '{}' });
        expect(init?.headers).toMatchObject({ 'X-Interpreter-CSRF': '1' });
        return new Promise<{ status: number }>((resolve) => { resolveKill = resolve; });
      }
      return { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [{ subject: 'alice', displayName: 'Alice', role: 'admin', active: true }] } : overview };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'End all organization sessions' }));
    expect(screen.getByText(/End every current organization session/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel organization action' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'End all organization sessions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm end all sessions' }));
    expect(screen.queryByText('Alice')).not.toBeInTheDocument();
    resolveKill({ status: 204 });
    expect(await screen.findByText(/All current organization sessions ended, including yours/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('can sign in again');
    expect(screen.queryByText('Checking organization access…')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'End all organization sessions' })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(3); // Never refetch on a revoked session.
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('Authorization');
  });
  test('organization session kill outage cannot claim revocation or show stale directory', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/sessions/revoke-all') ? { status: 503 } :
      { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [{ subject: 'alice', displayName: 'Alice', role: 'admin', active: true }] } : overview }));
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'End all organization sessions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm end all sessions' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be confirmed');
    expect(screen.queryByText('Alice')).not.toBeInTheDocument();
    expect(screen.queryByText('All current organization sessions ended')).not.toBeInTheDocument();
  });
  test('shows real scoped directory payload and explicit unshipped controls', async () => {
    const fetchMock = vi.fn(async (url: string) => ({ ok: true, json: async () => url.endsWith('/members')
      ? { organizationId: 'org-a', members: [{ subject: 'alice', displayName: 'Alice', role: 'admin', active: true }] } : overview }));
    vi.stubGlobal('fetch', fetchMock);
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    expect(await screen.findByText('Acme')).toBeInTheDocument();
    expect(screen.getByText('Session verified')).toBeInTheDocument();
    expect(screen.queryByText('Verified organization session required')).not.toBeInTheDocument();
    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('not enforced')).toBeInTheDocument();
    expect(screen.getByText(/SCIM is not available/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/organizations/org-a/overview'), expect.objectContaining({ credentials: 'same-origin', cache: 'no-store' }));
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('opaque-local-fixture');
  });

  test('cross-org payload and failed API clear data rather than show stale tenant', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true, json: async () => url.endsWith('/members')
      ? { organizationId: 'org-b', members: [] } : overview })));
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Access was not granted');
    expect(screen.queryByText('Acme')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Alice')).not.toBeInTheDocument());
  });

  test('exports only a verified tenant audit and refetches the export event', async () => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const createObjectURL = vi.fn(() => 'blob:approved-test');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
    let exports = 0;
    const fetchMock = vi.fn(async (url: string) => url.endsWith('/activity/export')
      ? (() => {
        exports++;
        return auditResponse({ organizationId: 'org-a', events: [{ organizationId: 'org-a', subject: 'alice',
          action: 'organization.audit.read', outcome: 'allowed', at: '2026-11-08T10:00:00Z' }] });
      })() : { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [] } : { ...overview, audit: { eventCount: 3 + exports, latestAt: null } } });
    vi.stubGlobal('fetch', fetchMock);
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Export audit JSON' }));
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument());
    expect(download).toHaveBeenCalledTimes(1);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:approved-test'), { timeout: 2000 });
    expect(fetchMock).toHaveBeenCalledWith('/api/enterprise/organizations/org-a/activity/export',
      expect.objectContaining({ credentials: 'same-origin', cache: 'no-store' }));
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('Authorization');
    download.mockRestore();
  });

  test('paged timeline navigates a stable tenant cursor and refreshes from the start without legacy reads', async () => {
    const pageRequests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/activity/page?')) {
        pageRequests.push(url);
        const second = url.includes('after=1');
        return auditResponse({ organizationId: 'org-a',
          upperId: second ? 3 : pageRequests.length === 1 ? 3 : 4, nextId: second ? null : 1,
          pendingCount: 0, events: [{ id: second ? 3 : 1, event: { organizationId: 'org-a', subject: 'alice',
            action: second ? 'second.audit' : 'first.audit', outcome: 'allowed', at: '2026-11-28T10:00:00Z' } }] });
      }
      return { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [] } : overview };
    }));
    render(<EnterpriseAdminDashboard organizationId="org-a" pagedAuditEnabled />);
    fireEvent.click(await screen.findByRole('button', { name: 'View recent activity' }));
    expect(await screen.findByText(/first.audit/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next audit page' }));
    expect(await screen.findByText(/second.audit/)).toBeInTheDocument();
    expect(pageRequests[1]).toContain('after=1&limit=20&purpose=view&upper=3');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh activity' }));
    await waitFor(() => expect(pageRequests).toHaveLength(3));
    expect(pageRequests[2]).toContain('after=0&limit=20&purpose=view');
    expect(pageRequests[2]).not.toContain('upper=');
    expect(pageRequests.every((url) => !url.endsWith('/activity'))).toBe(true);
  });

  test('paged full export downloads only a complete bounded same-tenant snapshot, never a prefix', async () => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.stubGlobal('URL', Object.assign(class extends URL {}, {
      createObjectURL: vi.fn(() => 'blob:enterprise-test'), revokeObjectURL: vi.fn(),
    }));
    const queries: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/activity/page?')) {
        queries.push(url);
        const next = url.includes('after=1');
        return auditResponse({ organizationId: 'org-a',
          upperId: 2, nextId: next ? null : 1, pendingCount: 0,
          events: [{ id: next ? 2 : 1, event: { organizationId: 'org-a', subject: 'alice',
            action: next ? 'second' : 'first', outcome: 'allowed', at: '2026-11-28T10:00:00Z' } }] });
      }
      return { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [] } : overview };
    }));
    render(<EnterpriseAdminDashboard organizationId="org-a" pagedAuditEnabled />);
    fireEvent.click(await screen.findByRole('button', { name: 'Export audit JSON' }));
    await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    expect(queries[1]).toContain('after=1&limit=100&purpose=export&upper=2');
    download.mockRestore();
  });

  for (const failure of ['pending', 'foreign', 'outage'] as const) test(`paged export ${failure} never downloads or retains stale tenant data`, async () => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('/activity/page?')
      ? auditResponse({ organizationId: failure === 'foreign' ? 'org-b' : 'org-a',
        upperId: 2, nextId: null, pendingCount: failure === 'pending' ? 1 : 0, events: [{ id: 1, event: { organizationId: 'org-a',
          subject: 'foreign', action: 'denied', outcome: 'denied', at: '2026-11-28T10:00:00Z' } }] }, failure === 'outage' ? 503 : 200)
      : { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [] } : overview }));
    render(<EnterpriseAdminDashboard organizationId="org-a" pagedAuditEnabled />);
    fireEvent.click(await screen.findByRole('button', { name: 'Export audit JSON' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be verified');
    expect(screen.queryByText('Acme')).not.toBeInTheDocument();
    expect(download).not.toHaveBeenCalled();
    download.mockRestore();
  });

  test('a cross-tenant or failed audit export never downloads and hides stale directory', async () => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/activity/export')
      ? auditResponse({ organizationId: 'org-b', events: [] })
      : { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [] } : overview }));
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Export audit JSON' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be verified');
    expect(screen.queryByText('Acme')).not.toBeInTheDocument();
    expect(download).not.toHaveBeenCalled();
    download.mockRestore();
  });

  for (const scenario of ['denied', 'declared oversize', 'stream overflow'] as const) {
    test(`legacy export ${scenario} denies before a stalled body cancellation settles`, async () => {
      const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      const cancel = vi.fn();
      let releaseCancel: (() => void) | undefined;
      let cancellationSettled = false;
      vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/activity/export')
        ? new Response(new ReadableStream<Uint8Array>({ start(controller) {
          controller.enqueue(new Uint8Array(scenario === 'stream overflow' ? 9_000_001 : 1));
        }, cancel() {
          cancel();
          return new Promise<void>((resolve) => { releaseCancel = () => { cancellationSettled = true; resolve(); }; });
        } }), { status: scenario === 'denied' ? 403 : 200,
          headers: scenario === 'declared oversize' ? { 'content-length': '9000001' } : {} })
        : { ok: true, json: async () => url.endsWith('/members')
          ? { organizationId: 'org-a', members: [] } : overview }));
      try {
        render(<EnterpriseAdminDashboard organizationId="org-a" />);
        fireEvent.click(await screen.findByRole('button', { name: 'Export audit JSON' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('could not be verified');
        expect(screen.queryByText('Acme')).not.toBeInTheDocument();
        expect(download).not.toHaveBeenCalled();
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(cancellationSettled).toBe(false);
      } finally {
        releaseCancel?.();
        download.mockRestore();
      }
    });
  }

  test('paged activity without Content-Length rejects an oversized body and hides stale data', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('/activity/page?')
      ? new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new Uint8Array(2_000_001));
        controller.close();
      } }), { status: 200 })
      : { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [] } : overview }));
    render(<EnterpriseAdminDashboard organizationId="org-a" pagedAuditEnabled />);
    fireEvent.click(await screen.findByRole('button', { name: 'View recent activity' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Access was not granted');
    expect(screen.queryByText('Acme')).not.toBeInTheDocument();
  });

  test('confirms deactivation, sends no bearer, and refetches the authoritative directory', async () => {
    let active = true;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/deactivate')) {
        expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', body: '{}' });
        expect(init?.headers).toMatchObject({ 'X-Interpreter-CSRF': '1' });
        active = false;
        return { status: 204 };
      }
      return { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [{ subject: 'carol', displayName: 'Carol', role: 'member', active }] }
        : { ...overview, users: { total: 1, active: active ? 1 : 0, admins: 0 } } };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Deactivate' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Deactivate' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm deactivation' }));
    await waitFor(() => expect(screen.getByText('Inactive')).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('Authorization');
  });

  test('failed mutation clears stale organization data and shows a denial', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/deactivate') ? { status: 403 } :
      { ok: true, json: async () => url.endsWith('/members')
        ? { organizationId: 'org-a', members: [{ subject: 'carol', displayName: 'Carol', role: 'member', active: true }] }
        : overview }));
    render(<EnterpriseAdminDashboard organizationId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Deactivate' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm deactivation' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('change was not confirmed');
    expect(screen.queryByText('Carol')).not.toBeInTheDocument();
  });
});
