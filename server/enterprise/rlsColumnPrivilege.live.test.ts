import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { createEnterprisePostgresPool, TenantPostgresDirectoryStore } from './postgresDirectoryStore';

// Private disposable loopback fixture only. No customer tenant or production grant.
const fixture = process.env.ENTERPRISE_F4_TEST_FIXTURE;
describe.skipIf(!fixture)('real PostgreSQL tenant privilege drift preflight', () => {
  test('column-level audit rewrite, TRUNCATE and foreign-role membership each fail closed', async () => {
    const pool = createEnterprisePostgresPool({ host: '127.0.0.1', port: 55439,
      database: 'enterprise_f4_fixture', user: 'enterprise_f4_a',
      password: readFileSync(`${fixture}/pass-0`, 'utf8'),
      caCertificate: readFileSync(`${fixture}/ca.pem`, 'utf8') });
    const operator = new pg.Client({ host: fixture, port: 55439, user: 'killianlucas',
      database: 'enterprise_f4_fixture' });
    const store = new TenantPostgresDirectoryStore(pool, 'f4-a', 'rls');
    await operator.connect();
    try {
      expect((await store.read()).version).toBe(1);
      const drifts = [
        ['GRANT UPDATE(content) ON public.interpreter_enterprise_rls_audit TO enterprise_f4_a',
          'REVOKE UPDATE(content) ON public.interpreter_enterprise_rls_audit FROM enterprise_f4_a'],
        ['GRANT TRUNCATE ON public.interpreter_enterprise_rls_audit TO enterprise_f4_a',
          'REVOKE TRUNCATE ON public.interpreter_enterprise_rls_audit FROM enterprise_f4_a'],
        ['GRANT enterprise_f4_b TO enterprise_f4_a', 'REVOKE enterprise_f4_b FROM enterprise_f4_a'],
      ] as const;
      for (const [grant, revoke] of drifts) {
        await operator.query(grant);
        try { await expect(store.read()).rejects.toThrow('Enterprise tenant database boundary is unsafe'); }
        finally { await operator.query(revoke); }
        expect((await store.read()).version).toBe(1);
      }
    } finally {
      await Promise.allSettled([pool.end(), operator.end()]);
    }
  });
});
