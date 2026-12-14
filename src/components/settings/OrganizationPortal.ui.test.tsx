import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { OrganizationPortal } from './OrganizationPortal';
import { OrganizationConnection } from './OrganizationConnection';
import { openOrganization } from '../../ipc';

vi.mock('../../ipc', () => ({ openOrganization: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); localStorage.clear(); });

test('personal stays local; team setup opens only the confirmed secure host, never grants a role', async () => {
  const next = vi.fn();
  render(<OrganizationConnection onNext={next} />);
  fireEvent.click(screen.getByText('Personal'));
  expect(next).toHaveBeenCalledOnce();
  expect(openOrganization).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Team or organization'));
  fireEvent.click(screen.getByText('Set up an organization'));
  const field = screen.getByLabelText('Organization address');
  for (const value of ['http://host.test', 'https://admin@host.test', 'localhost', '127.0.0.1', 'org.test/other', 'org.test?role=admin']) {
    fireEvent.change(field, { target: { value } });
    expect(screen.getByText('Connect organization').closest('button')).toBeDisabled();
  }
  fireEvent.change(field, { target: { value: 'Work.Example.com' } });
  fireEvent.click(screen.getByText('Register a new organization with IT'));
  for (const [label, value] of [['Organization name', 'Test Org'], ['Organization ID', 'test'],
    ['Work email domain', 'example.com'], ['OIDC issuer', 'https://id.example.com'], ['Public client ID', 'public']]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByText('Prepare registration'));
  expect(screen.getByText(/Share this draft/)).toBeInTheDocument();
  expect(openOrganization).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Open https://work.example.com'));
  expect(await screen.findByRole('status')).toHaveTextContent('Complete sign-in');
  expect(openOrganization).toHaveBeenCalledWith('https://work.example.com', true);
  expect(screen.queryByText('Session verified')).toBeNull();
  fireEvent.click(screen.getByText('Back'));
  fireEvent.click(screen.getByText('Open or switch team'));
  fireEvent.click(screen.getByText('Open https://work.example.com'));
  expect(openOrganization).toHaveBeenLastCalledWith('https://work.example.com', false);
});

const access = { name: 'Northstar Studio', displayName: 'Rin', role: 'member', expiresAt: Date.now() + 600000,
  workspaces: [{ name: 'Design', actions: ['simple.execute'] }] };
const reply = (value: unknown) => new Response(JSON.stringify(value));
const session = (value: unknown) => reply({ organizationId: 'studio', accountDomain: 'northstar.test', access: value });

test('anonymous user can start pinned sign-in, not see workspace or directory', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => session(null)));
  render(<OrganizationPortal />);
  expect(await screen.findByText('Continue with SSO')).toHaveAttribute('href', '/organizations/studio/login');
  expect(screen.queryByText('Directory')).toBeNull();
});

test('member sees only own grants, not admin endpoints, and loses access on failed revalidation', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(session(access)).mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetcher);
  render(<OrganizationPortal />);
  expect(await screen.findByText('Design')).toBeVisible();
  expect(screen.queryByText('Directory')).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
  fireEvent(document, new Event('visibilitychange'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not verify');
  expect(screen.queryByText('Design')).toBeNull();
});

function adminRoutes(extra?: (path: string, init?: RequestInit) => Response, revoked = () => false) {
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/session')) return session(revoked() ? null : { ...access, role: 'admin' });
    if (path.endsWith('/overview')) return reply({ organization: { id: 'studio', name: access.name },
      users: { total: 1, active: 1, admins: 1 }, audit: { eventCount: 1 }, identity: { subject: 'rin', issuer: 'https://id.test' },
      controls: { policy: 'active' } });
    if (path.endsWith('/members')) return reply({ organizationId: 'studio', members: [] });
    if (path.endsWith('/workspaces')) return reply({ organizationId: 'studio', workspaces: [] });
    if (extra) return extra(path, init);
    throw new Error('Unexpected request');
  }));
}

test('admin sees workspace, domain, enrollment and audit controls only after verified directory reads', async () => {
  adminRoutes();
  render(<OrganizationPortal />);
  expect(await screen.findByText('Directory')).toBeVisible();
  expect(screen.getByText('Domain setup')).toBeVisible();
  expect(screen.getByText('Add a member')).toBeVisible();
  expect(screen.getByText('Audit events')).toBeVisible();
});

test.each(['pending', 'expired', 'revoked'])('DNS return after tab switch: %s', async state => {
  const domain = 'northstar.test';
  const value = 'interpreter-workstation-verification=' + 'a'.repeat(43);
  const expiresAt = Date.now() + 120_000;
  const requests: string[] = [];
  let returned = false;
  let verified = false;
  adminRoutes((path, init) => {
    requests.push(path.split('/domains/')[1]!);
    if (path.endsWith('/challenge')) return reply({ name: '_interpreter-workstation.' + domain, value, expiresAt });
    if (path.endsWith('/status?domain=' + domain)) return reply({ domain,
      // Status omits elapsed deadlines. Success extends the proof lease
      // without deleting a challenge whose original deadline is still live.
      challengeExpiresAt: state === 'expired' ? null : expiresAt,
      verifiedUntil: verified ? Date.now() + 24 * 60 * 60_000 : null });
    if (path.endsWith('/verify') && init?.body === JSON.stringify({ domain })) {
      verified = true;
      return new Response(null, { status: 204 });
    }
    throw new Error('Unexpected domain request');
  }, () => returned && state === 'revoked');
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const enter = () => fireEvent.change(screen.getByLabelText('Organization domain'), { target: { value: domain } });
  const click = async (text: string) => act(async () => { fireEvent.click(screen.getByText(text)); });
  try {
    await act(async () => { render(<OrganizationPortal />); });
    enter();
    await click('Create DNS challenge');
    expect(screen.getByText(value)).toBeInTheDocument();
    hidden.mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    expect(screen.queryByText('Directory')).toBeNull();
    expect(screen.queryByText(value)).toBeNull();
    returned = true;
    hidden.mockReturnValue(false);
    await act(async () => { fireEvent(document, new Event('visibilitychange')); });
    expect(screen.queryByText(value)).toBeNull();
    expect(screen.queryByText('Verify DNS record')).toBeNull();
    if (state === 'revoked') {
      expect(screen.getByText('Continue with SSO')).toBeInTheDocument();
      expect(screen.queryByText('Domain setup')).toBeNull();
      expect(requests).toEqual(['challenge']);
      return;
    }
    enter();
    await click('Refresh DNS status');
    expect(screen.queryByText(value)).toBeNull();
    const status = 'status?domain=' + domain;
    if (state === 'expired') {
      expect(screen.getByText(/No current DNS confirmation/)).toBeInTheDocument();
      expect(screen.queryByText('Verify DNS record')).toBeNull();
      expect(requests).toEqual(['challenge', status]);
      return;
    }
    await click('Verify DNS record');
    expect(screen.getByText(/DNS proof observed/)).toBeInTheDocument();
    expect(screen.queryByText(value)).toBeNull();
    expect(requests).toEqual(['challenge', status, 'verify', status]);
  } finally { hidden.mockRestore(); }
});

test.each(['owner', 'expired'])('invalid session %s fails closed', async value => {
  vi.stubGlobal('fetch', vi.fn(async () => session(value === 'expired' ? { ...access, expiresAt: 1 } : { ...access, role: value })));
  render(<OrganizationPortal />);
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(screen.queryByText('Design')).toBeNull();
});
