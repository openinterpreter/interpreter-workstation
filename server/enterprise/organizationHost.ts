import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import express from 'express';
import { organizationOrigin } from '../../shared/organizationOrigin';
import { mountOrganization } from './organizationApp';
import { createEnterprisePostgresPool, TenantPostgresDirectoryStore } from './postgresDirectoryStore';
import { PostgresEnterpriseLoginIngress } from './loginIngress';
import { ServerDirectory } from './serverDirectory';
import type { OidcConfiguration } from './oidc';

type HostConfig = {
  oidc: OidcConfiguration; database: Parameters<typeof createEnterprisePostgresPool>[0];
  tls: { cert: string; key: string }; ingressKey: string; listenAddress: string;
  initialAdmin?: { subject: string; displayName: string; organizationName: string };
};

function readConfig(path: string): HostConfig {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 131072 || stat.uid !== process.getuid?.() ||
        stat.nlink !== 1 || (stat.mode & 0o077)) throw new Error('Private configuration required');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}

async function main() {
  const [, , command, path] = process.argv;
  if (!path || !['setup', 'serve'].includes(command)) throw new Error('Expected private configuration');
  const options = readConfig(path);
  const { organizationId, issuer, accountDomain, redirectUri } = options.oidc;
  const origin = new URL(redirectUri).origin;
  if (!accountDomain || origin !== organizationOrigin(origin) || !options.listenAddress ||
      !options.tls.cert || !options.tls.key || !/^[0-9a-f]{64}$/.test(options.ingressKey)) throw new Error('Invalid pins');
  const pool = createEnterprisePostgresPool(options.database);
  let started = false;
  try {
    const directory = new ServerDirectory(new TenantPostgresDirectoryStore(pool, organizationId, 'rls-v2'));
    const ingress = await PostgresEnterpriseLoginIngress.connect(pool, organizationId, Buffer.from(options.ingressKey, 'hex'));
    const app = express();
    const assets = resolve('dist-organization');
    mountOrganization(app, { config: options.oidc, directory, ingress, assets });
    const server = createServer({ cert: options.tls.cert, key: options.tls.key, minVersion: 'TLSv1.2' }, app);
    if (command === 'setup') {
      const admin = options.initialAdmin;
      if (!admin || !process.stdin.isTTY || !process.stdout.isTTY || !admin.displayName.trim() ||
          admin.displayName.length > 128 || admin.organizationName.length > 128) throw new Error('Operator required');
      // Never take the initial identity or issuer from an anonymous browser.
      if (!await directory.organization(organizationId)) {
        await directory.bootstrap(organizationId, admin.organizationName, issuer, {
          organizationId, displayName: admin.displayName, subject: admin.subject, role: 'admin', active: true,
        });
      }
      const { identity } = await directory.createSession(issuer, organizationId, admin.subject, Date.now() + 600_000);
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const proof = await directory.beginDomainProof(identity, accountDomain);
        await prompt.question('Publish TXT ' + proof.name + ' = ' + proof.value + '\nPress Enter to verify: ',
          { signal: AbortSignal.timeout(590_000) });
        await directory.confirmDomainProof(identity, accountDomain);
        console.log('Domain verified. Remove initialAdmin from the serving configuration.');
      } finally { prompt.close(); await directory.revokeSession(identity); }
      return;
    }
    if (options.initialAdmin || !await directory.organization(organizationId)) throw new Error('Setup incomplete');
    readFileSync(resolve(assets, 'index.html'));
    server.on('error', () => { console.error('Organization listener unavailable'); process.exitCode = 1; void pool.end(); });
    server.listen(443, options.listenAddress);
    started = true;
  } finally { if (!started) await pool.end(); }
}

void main().catch(() => {
  console.error('Organization host unavailable. Check private configuration, tenant provisioning, domain proof and TLS.');
  process.exitCode = 1;
});
