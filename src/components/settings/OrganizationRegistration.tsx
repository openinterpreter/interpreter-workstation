import { useState } from 'react';
import { organizationOrigin } from '../../../shared/organizationOrigin';

/** Public registration worksheet, not an authority grant. Nothing from this
 * form is submitted to a tenant or used to discover a provider. */
export function OrganizationRegistration({ origin }: { origin: string }) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState(false);
  const redirectUri = origin + '/enterprise/callback';
  return <details className="rounded-xl border border-border p-3 text-ui-sm">
    <summary className="font-medium">Register a new organization with IT</summary>
    <p className="my-3">Register this exact callback for authorization code with S256 PKCE. Use only public provider details. Never enter passwords or client secrets.</p>
    <code className="block select-text break-all rounded-lg bg-muted p-2">{redirectUri}</code>
    <div className="my-3 grid gap-2" onChange={() => { setDraft(''); setError(false); }}>
      {[
        ['organizationName', 'Organization name', 'Northstar Studio'],
        ['organizationId', 'Organization ID', 'northstar'],
        ['accountDomain', 'Work email domain', 'northstar.example'],
        ['issuer', 'OIDC issuer', 'https://id.example/tenant'],
        ['clientId', 'Public client ID', 'workstation'],
      ].map(([id, label, example]) => <label key={id}>{label}
        <input name={id} placeholder={example} maxLength={128} autoComplete="off" spellCheck={false}
          className="mt-1 block w-full rounded-lg border border-border bg-background p-2" /></label>)}
    </div>
    <button type="button" className="rounded-lg border border-border px-3 py-2" onClick={event => {
      const fields = new FormData(event.currentTarget.form!);
      const get = (field: string) => String(fields.get(field) ?? '').trim();
      const organizationId = get('organizationId');
      const organizationName = get('organizationName');
      const clientId = get('clientId');
      const accountDomain = get('accountDomain').toLowerCase();
      try {
        const issuer = new URL(get('issuer'));
        if (!organizationName || !clientId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(organizationId) ||
            ['constructor', 'prototype'].includes(organizationId) ||
            organizationOrigin(accountDomain) !== 'https://' + accountDomain || issuer.protocol !== 'https:' ||
            issuer.username || issuer.password || issuer.hash || issuer.search || issuer.origin !== organizationOrigin(issuer.origin)) throw new Error();
        setDraft(JSON.stringify({ organizationName, oidc: { organizationId, accountDomain,
          issuer: get('issuer'), clientId, redirectUri } }, null, 2));
      } catch { setError(true); }
    }}>Prepare registration</button>
    {error && <p role="alert">Check the name, ID, domain, HTTPS issuer and public client ID.</p>}
    {draft && <>
      <pre className="my-3 select-text whitespace-pre-wrap break-all rounded-lg bg-muted p-3">{draft}</pre>
      <p>Share this draft with your deployment administrator to verify the provider endpoints, bind the first admin and publish the DNS proof. When ready, connect below.</p>
    </>}
  </details>;
}
