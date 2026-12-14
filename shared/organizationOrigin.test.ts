import { describe, expect, test } from 'bun:test';
import { organizationOrigin } from './organizationOrigin';

describe('organization navigation', () => {
  test('canonical HTTPS host only', () => {
    expect(organizationOrigin('   NORTHSTAR.example ')).toBe('https://northstar.example');
    expect(organizationOrigin('https://work.northstar.example/')).toBe('https://work.northstar.example');
  });
  test('never accept a login token, local host, script, redirect or role hint', () => {
    for (const input of ['https://localhost', 'https://127.0.0.1', 'example.local', 'example.internal',
      'https://127.1', 'https://[::1]', 'javascript:alert(1)', 'org.example:443', 'https://example.test//',
      'https://bad.example@ok.test', 'xn--fake.example', 'https://example.test/path', 'org.example#setup',
      'data:text/plain,foo', 'workspace.test?role=admin', 'file:///ok.test', 'https://org.example\\@foreign.test']) {
      expect(organizationOrigin(input)).toBeNull();
    }
  });
});
