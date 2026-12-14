import { useState } from 'react';
import { useOrganizationSession, type Access } from '../../hooks/useOrganizationSession';
import { Building2, ShieldCheck } from 'lucide-react';
import { EnterpriseAdminDashboard } from './EnterpriseAdminDashboard';
import { EnterpriseDomainSetup } from './EnterpriseDomainSetup';

const link = 'inline-flex rounded-xl bg-foreground px-5 py-3 text-sm font-medium text-background';

function MemberHome({ access, organizationId }: { access: Access; organizationId: string }) {
  const [status, setStatus] = useState('');
  async function signOut() {
    setStatus('Signing out…');
    try {
      const result = await fetch('/api/enterprise/organizations/' + encodeURIComponent(organizationId) + '/session/logout', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-Interpreter-CSRF': '1' }, body: '{}',
      });
      if (result.status !== 204) throw new Error();
      window.location.replace('/organization');
    } catch { setStatus('Sign-out could not be confirmed. Close this window and contact your administrator.'); }
  }
  if (status) return <p role="status">{status}</p>;
  return <section className="space-y-5 rounded-2xl border border-border bg-background p-6">
    <div className="flex flex-wrap items-center justify-between gap-4">
      <div><h1 className="text-2xl font-semibold">{access.name}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{access.displayName} · Member · SSO verified</p></div>
      <button className="rounded-lg border border-border px-4 py-2 text-sm" onClick={signOut}>Sign out</button>
    </div>
    <h2 className="border-t border-border pt-5 font-semibold">Your workspace access</h2>
    {access.workspaces.length === 0 && <p>No workspace access yet. Ask your administrator to assign access.</p>}
    {access.workspaces.map((workspace, index) => <article key={index} className="rounded-xl bg-muted/50 p-4">
      <h3 className="font-medium">{workspace.name}</h3>
      <p className="mt-1 text-sm text-muted-foreground">{workspace.actions.join(' · ')}</p>
    </article>)}
    <p className="text-sm text-muted-foreground">These permissions apply to your organization, not local files or personal sessions.</p>
  </section>;
}

export function OrganizationPortal() {
  const { session, error } = useOrganizationSession();
  const login = session ? '/organizations/' + encodeURIComponent(session.organizationId) : '';
  const setup = window.location.hash === '#setup';
  return <main className="h-dvh overflow-auto bg-muted/30 text-foreground">
    <div className="mx-auto max-w-5xl space-y-6 px-5 py-8">
      <header className="flex items-center gap-3 text-sm font-medium"><Building2 size={20} />
        Workstation <span className="text-muted-foreground">/ Organization</span></header>
      {error ? <p role="alert">Could not verify organization access. <a className="underline" href="/organization">Try again</a></p>
        : !session ? <p role="status">Checking your session…</p>
        : session.access?.role === 'admin' ? <EnterpriseAdminDashboard organizationId={session.organizationId}
          domainSetupEnabled workspaceAdministrationEnabled pagedAuditEnabled />
        : session.access ? <MemberHome organizationId={session.organizationId} access={session.access} />
        : window.location.pathname === '/organization/recovery' ?
          <EnterpriseDomainSetup organizationId={session.organizationId} recoveryDomain={session.accountDomain} />
        : <section className="mx-auto mt-20 max-w-lg space-y-5 rounded-2xl border border-border bg-background p-8 shadow-sm">
          <ShieldCheck size={32} />
          <h1 className="text-2xl font-semibold tracking-tight">{setup ? 'Set up your organization' : 'Sign in to your team'}</h1>
          <p className="break-words text-muted-foreground">Use your <strong>{session.accountDomain}</strong> work account.
            Your organization verifies your role at sign-in.</p>
          {setup && <ol className="list-inside list-decimal space-y-2 text-sm">
            <li>Sign in with the registered administrator account.</li>
            <li>Check domain verification and create your workspace.</li>
            <li>Add members and assign permissions.</li>
          </ol>}
          <a className={link} href={login + '/login'}>Continue with SSO</a>
          <p className="border-t border-border pt-4 text-sm text-muted-foreground">Domain verification expired?{' '}
            <a className="underline" href={login + '/domain-recovery/login'}>Recover as administrator</a></p>
        </section>}
    </div>
  </main>;
}
