import express, { type Application, type ErrorRequestHandler } from 'express';
import { resolve } from 'node:path';
import { getWorkstationHostPolicy } from '../workstationConnection';
import { mountEnterpriseAdminRoutes } from './adminMount';
import { createOidcHttpRouter, cookie, exactOrigin } from './oidcHttp';
import { OidcIntegration, type OidcConfiguration } from './oidc';
import type { ServerDirectory } from './serverDirectory';
import type { PostgresEnterpriseLoginIngress } from './loginIngress';

// Same response for every denied exchange. No tenant, identity, provider or callback data.
const callbackDeniedDocument = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sign-in unsuccessful · Workstation</title>
  <link rel="stylesheet" href="/assets/sign-in-return.css">
</head>
<body>
  <main>
    <header>Workstation <span>/ Organization</span></header>
    <h1>We couldn’t sign you in</h1>
    <p>Try again with your work account. If you still can’t sign in, ask your administrator to check your access.</p>
    <a href="/organization" rel="noreferrer">Return to sign-in</a>
  </main>
</body>
</html>`;

/** Dedicated TLS listener. Never mount on the agent, desktop or remote IPC server. */
export function mountOrganization(app: Application, options: {
  config: OidcConfiguration; directory: ServerDirectory; ingress: Pick<PostgresEnterpriseLoginIngress, 'admit'>;
  assets: string; request?: typeof fetch;
}) {
  const { directory, ingress, assets } = options;
  const config = Object.freeze({ ...options.config });
  const { organizationId, issuer, accountDomain } = config;
  const origin = new URL(new URL(config.redirectUri).origin);
  if (config.allowInsecureLoopbackForTests || !accountDomain || !ingress ||
      config.redirectUri !== origin.origin + '/enterprise/callback' || origin.protocol !== 'https:' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(organizationId) || getWorkstationHostPolicy().remote) {
    throw new Error('Invalid organization host');
  }
  const oidc = createOidcHttpRouter({ config, integration: new OidcIntegration(config, directory, options.request),
    applicationOrigin: origin.origin, ingress, callbackDeniedDocument,
    successPath: '/organization', recoverySuccessPath: '/organization/recovery' });
  app.disable('x-powered-by');
  app.disable('etag');
  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
    });
    if (!exactOrigin(req, origin, false) || !req.originalUrl.startsWith('/') || req.originalUrl.startsWith('//') ||
        getWorkstationHostPolicy().remote || req.get('authorization')) return void res.status(403).end();
    next();
  });
  app.use(oidc);
  const verifySession = (token: string) => directory.verifyBoundSession(token, accountDomain);
  mountEnterpriseAdminRoutes(app, { enabled: true, applicationOrigin: origin.origin, organizationId, issuer,
    accountDomain, oidc: config, directory, verifySession, enableDomainSetup: true,
    enableWorkspaceAdministration: true, enablePagedAudit: true });
  app.post('/api/enterprise/organizations/:organizationId/enroll', express.json({ limit: '4kb' }), async (req, res) => {
    const token = cookie(req, '__Host-interpreter-enterprise-session');
    if (!token || req.get('origin') !== origin.origin || req.get('x-interpreter-csrf') !== '1' ||
        (req.get('sec-fetch-site') && req.get('sec-fetch-site') !== 'same-origin') ||
        req.params.organizationId !== organizationId || !req.is('application/json') || !req.body ||
        Object.keys(req.body).length !== 2 || typeof req.body.displayName !== 'string' ||
        typeof req.body.subject !== 'string') return void res.status(403).end();
    try {
      const actor = await verifySession(token);
      if (!actor || actor.organizationId !== organizationId || actor.issuer !== issuer) return void res.status(403).end();
      await directory.enrollMember(actor, req.body.subject, req.body.displayName);
      res.status(204).end();
    } catch { res.status(403).end(); }
  });
  app.get('/api/enterprise/session', async (req, res) => {
    if (req.originalUrl !== '/api/enterprise/session' || req.get('x-interpreter-csrf') !== '1' ||
        (req.get('origin') && req.get('origin') !== origin.origin) ||
        (req.get('sec-fetch-site') && req.get('sec-fetch-site') !== 'same-origin')) return void res.status(403).end();
    const token = cookie(req, '__Host-interpreter-enterprise-session');
    try {
      const actor = token ? await verifySession(token) : null;
      const access = actor && actor.organizationId === organizationId && actor.issuer === issuer
        ? await directory.ownAccess(actor) : null;
      const body = JSON.stringify({ organizationId, accountDomain, access });
      if (Buffer.byteLength(body) > 65536) throw new Error('Invalid access summary');
      res.type('json').send(body);
    } catch { res.status(503).end(); }
  });
  app.get(['/organization', '/organization/recovery'], (_req, res) =>
    res.sendFile(resolve(assets, 'index.html'), { cacheControl: false }));
  app.use('/assets', express.static(resolve(assets, 'assets'), { index: false, redirect: false, cacheControl: false }));
  app.use((_req, res) => { res.status(404).end(); });
  const fail: ErrorRequestHandler = (_error, _req, res, _next) => { res.status(503).end(); };
  app.use(fail);
}
