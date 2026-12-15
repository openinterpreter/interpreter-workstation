# Workstation organization host

An organization is a **separate HTTPS security origin**, not a mode that
elevates the local user. In onboarding select Team or organization, or open
Settings → Account (Settings in Simple). Choosing Personal makes no request
to a team. Enter the Workstation hostname supplied by the organization,
not the identity provider URL. Check the address before signing in.

The desktop opens an isolated, nonpersistent organization window without a
preload, agent bridge or account token. Browser clients use a separate tab.
Only the optional host shortcut is remembered on this device; changing the
shortcut is not sign-out. Sign out in each organization's window. The host
checks identity and membership again for protected requests. The member
view lists assigned workspaces and grants; these do not convert a local
folder into managed storage or authorize the desktop to run a managed job.
Do not use the remote desktop password as an organization login.

If Workstation cannot complete sign-in after your provider returns, use
**Return to sign-in** on the denial page instead of refreshing the callback.
This returns to the same organization without automatically trying SSO again.
If the problem persists, ask your administrator to check your access. Do not
share the callback address.

## Operator setup

Use a dedicated process, unshared origin and TLS listener. Do not proxy
plaintext to this process or enable remote Workstation access. One process
serves **one** operator-pinned tenant. Serve no other app on that origin.
Use a dedicated unprivileged service account with permission to bind the
HTTPS listener; do not run Workstation as root.

1. Provision a tenant role, its empty directory row, the domain-claim and
   append-only audit tables, and shared login ingress. Apply the RLS v2 audit
   migration offline before initialization, including empty rows. See
   `server/enterprise/postgresDirectoryStore.ts`, `rlsAuditMigration.ts` and
   `loginIngress.ts` for the schema and runtime privilege checks. The service
   account must neither own the tables nor bypass forced row security.
   The host does not create roles, grant privileges or run migrations.
2. In Set up an organization, enter the host, expand Register a new
   organization with IT and prepare the registration. This is a **draft**;
   verify the organization, issuer and initial admin independently.
   Register the exact callback `https://HOST/enterprise/callback` for code
   flow with S256 PKCE. Pin the discovery values, including the exact issuer
   path. The provider must return a signed verified email in the exact account
   domain and a stable subject. No email-based self-enrollment.
3. Supply a private JSON regular file outside this checkout, owned by the
   process user, mode 0600, no links. Required fields:

   - `listenAddress`: interface address; port is 443.
   - `tls`: PEM strings `cert` (certificate chain) and `key`.
   - `database`: `host`, numeric `port`, `database`, `user`, `password`,
     `caCertificate` (PEM). Use a hostname on the certificate.
   - `ingressKey`: a private random 32-byte key in lowercase hexadecimal,
     identical across hosts for this tenant.
   - `oidc`: verified `organizationId`, `issuer`, `clientId`, `accountDomain`,
     `redirectUri`, `authorizationEndpoint`, `tokenEndpoint` and `jwksUri`.
     For confidential clients set `tokenEndpointAuthMethod` to
     `client_secret_basic` and supply `clientSecret` here only.
   - For initialization only: `initialAdmin` with `organizationName`,
     `displayName`, and the exact provider `subject` for this client.

4. From the repository root run `pnpm organization:build`, then
   `pnpm organization:setup /absolute/private/config.json` in a private
   terminal. Publish the prompted DNS TXT proof for the account domain and
   confirm. If propagation takes too long, repeat setup before opening
   enrollment. This operator action is distinct from browser sign-in. The
   temporary setup session is not a browser credential.
5. Remove `initialAdmin` and run
   `pnpm organization:serve /absolute/private/config.json`. The HTTP
   desktop sidecar is not this server. Open the organization host from
   Workstation, sign in via SSO, check domain status, add a member by
   provider subject, create a workspace and explicitly grant access. New
   members have no grants. Enrollment invalidates in-flight logins. Restore
   does not restore an administrative role, old grants or revoked sessions.
   Renew DNS proof before expiration; after expiry use Recover as administrator
   and then sign in again. Never place credentials in the UI registration form.

## Acceptance and rollback

Build the client before running `node scripts/test-organization-ui.mjs`
(Chromium, synthetic intercepted responses). Run
`pnpm exec bash scripts/test-enterprise-postgres-local.sh` for disposable
TLS PostgreSQL, local HTTPS IdP and tenant-denial checks.

On Linux, build the desktop main process, preload, renderer and organization
client, then run `pnpm exec bash scripts/test-enterprise-postgres-local.sh --desktop`
with PostgreSQL server tools, OpenSSL and Xvfb available. The test drives
onboarding and isolated organization windows. It enrolls a member, grants
workspace access, signs out, joins as that member, verifies the grant and an
admin denial, and checks sign-out across reload. It then deactivates the
member and verifies that a fresh SSO callback returns 401 without a session.
It returns to sign-in in the same window without forwarding the callback
address, then reopens the organization and checks for signed-out access.
After restoration, the member signs in again without the old workspace grant
and still cannot read the admin overview. The operator bootstrap, DNS
answer and identity provider are synthetic. The production routes, cookie
exchange, directory, login admission and Electron bridge are not mocked.

The hosted Linux smoke job runs `--packaged` in a loopback-only network
namespace as a non-root user with no new privileges. It takes a read-only
snapshot of the unpacked build, checks Electron against the pinned executable
digest and compares the ASAR with the build (not a signature check). Because
the unpacked build has no deb install hook, the job adds the package's
AppArmor user namespace rule for just that staged executable. A collision
fails the job. Teardown removes only the rule it added and the temporary
snapshot. The test requires the packaged preload and that snapshot's ASAR
renderer; it cannot fall back to development Electron.

Neither compiled nor unpacked tests
establish acceptance for a real issuer, managed job execution, automatic
provisioning, or installed desktop binaries. Before rollout verify the actual
provider's redirect and embedded-window policies, domain, RLS, revocation,
backup and restore in an authorized environment. To withdraw access, end
organization sessions and take the dedicated listener offline. Preserve the
database, ledger and private pins. Do not downgrade the audit schema.
