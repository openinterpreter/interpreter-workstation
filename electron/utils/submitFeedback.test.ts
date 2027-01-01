import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FeedbackSubmitRequest } from '../ipc/registry';
import { MAX_MESSAGE_BYTES, PUBLIC_FEEDBACK_URL } from '../../shared/feedback';
import { submitFeedback } from './submitFeedback';

const diagnosticsUrl = 'https://example.test/v0/feedback';
const publicUrl = diagnosticsUrl + '/public';
const id = 'a'.repeat(32);
const message = 'Export fails after a restart.';
const feedback = { kind: 'feedback', message } as const;
const diagnostics = {
  kind: 'diagnostics', message, email: 'person@example.test',
  includeLogs: false, reportPasscode: 'x'.repeat(12),
} as const;

function mockIntake(respond = () => Response.json({ success: true, id })) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let logReads = 0;
  const options = {
    diagnosticsUrl, publicUrl, version: '1.2.3',
    getLogPath: () => { logReads++; return null; },
    fetchImpl: (async (url: string | URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return respond();
    }) as typeof fetch,
  };
  return { calls, options, logReads: () => logReads };
}

describe('account-free feedback', () => {
  test('sends only disclosed JSON fields without credentials, redirects or log access', async () => {
    const { options, calls, logReads } = mockIntake();
    expect(await submitFeedback(feedback, options)).toEqual({ success: true, id });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(publicUrl);
    expect(calls[0].init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' });
    expect(calls[0].init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(calls[0].init.signal).toBeDefined();
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      origin: 'workstation', message, version: options.version, platform: process.platform, arch: process.arch,
    });
    expect(logReads()).toBe(0);
  });

  test('trims optional reply email and removes common sensitive text', async () => {
    const { options, calls } = mockIntake();
    const text = [message, 'Authorization: Bearer synthetic', 'api_key=synthetic',
      'https://example.test/path?value=synthetic', '/Users/synthetic/test', 'report_passcode: synthetic'].join('\n');
    await submitFeedback({ ...feedback, message: text, email: ' person@example.test ' }, options);
    const payload = JSON.parse(String(calls[0].init.body));
    expect(payload.message).toContain(message);
    expect(payload.message).not.toContain('synthetic');
    expect(payload.email).toBe(diagnostics.email);
  });

  test('fails closed on unset, protected, non-HTTPS or ambiguous addresses', async () => {
    const { options, calls } = mockIntake();
    expect(PUBLIC_FEEDBACK_URL).toBe('');
    for (const url of ['', diagnosticsUrl, publicUrl.replace('https:', 'http:'), publicUrl + '?x',
      publicUrl + '#x', publicUrl.replace('example', 'user@example'), 'bad-url']) {
      expect(await submitFeedback(feedback, { ...options, publicUrl: url })).toEqual({ success: false, error: 'unavailable' });
    }
    expect(calls).toHaveLength(0);
  });

  test('rejects malformed IPC and attempts to mix in diagnostic data', async () => {
    const { calls, options, logReads } = mockIntake();
    for (const data of [null, {}, { message }, { ...feedback, message: 'short' }, { ...feedback, email: 'invalid' },
      { ...feedback, email: 'x'.repeat(255) }, { ...feedback, message: '界'.repeat(2731) },
      { ...feedback, includeLogs: true }, { ...feedback, images: [] }, { ...feedback, reportPasscode: 'x'.repeat(16) },
      { ...feedback, url: diagnosticsUrl }, { ...feedback, kind: 'legacy' }]) {
      expect((await submitFeedback(data as FeedbackSubmitRequest, options)).success).toBe(false);
    }
    expect(calls).toHaveLength(0);
    expect(logReads()).toBe(0);
    expect((await submitFeedback({ ...feedback, message: 'a'.repeat(MAX_MESSAGE_BYTES) }, options)).success).toBe(true);
  });

  test('checks release metadata and ordinary input before making a request', async () => {
    const { calls, options, logReads } = mockIntake();
    for (const version of ['unknown', '0.2.100000', '1.2.3-' + 'a'.repeat(25), '1.2.3+' + 'a'.repeat(17)]) {
      expect(await submitFeedback(feedback, { ...options, version })).toEqual({ success: false, error: 'unavailable' });
    }
    for (const email of ['.a@example.test', 'a..b@example.test', 'ñ@example.test', 'x'.repeat(65) + '@example.test',
      'a@-example.test', 'a@a..test', 'a@' + 'x'.repeat(64) + '.test', 'a@a_.test']) {
      expect(await submitFeedback({ ...feedback, email }, options)).toEqual({ success: false, error: 'invalid' });
    }
    for (const character of ['\x00', '\x0b', '\x7f', '\ud800', '\udfff']) {
      expect(await submitFeedback({ ...feedback, message: message + character + 'x' }, options))
        .toEqual({ success: false, error: 'invalid' });
    }
    expect(calls).toHaveLength(0);
    expect(logReads()).toBe(0);
  });

  test('accepts Unicode and address boundaries and only includes the chosen contact', async () => {
    const { calls, options } = mockIntake(() => Response.json({ success: true, id }, { status: 201 }));
    const email = 'x'.repeat(64) + '@' + ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(61)].join('.');
    const version = '0.2.99999-' + 'a'.repeat(24) + '+' + 'b'.repeat(16);
    for (const text of ['😀'.repeat(10), '😀'.repeat(2048), 'Synthetic\tissue\r\nwith accents é']) {
      expect(await submitFeedback({ ...feedback, message: text, email }, { ...options, version }))
        .toEqual({ success: true, id });
    }
    const text = message + ' <unrelated@example.test> account=other+tag@example.test';
    await submitFeedback({ ...feedback, message: text, email: 'reply@example.test' }, options);
    expect(calls).toHaveLength(4);
    expect(JSON.parse(String(calls[3].init.body))).toMatchObject({
      email: 'reply@example.test', message: message + ' [EMAIL] [EMAIL]',
    });
  });

  test('exposes only safe errors and never reroutes a failed submission', async () => {
    for (const [status, error] of [[400, 'invalid'], [401, 'failed'], [403, 'failed'], [404, 'failed'],
      [413, 'tooLarge'], [422, 'invalid'], [429, 'rateLimited'], [503, 'failed'], [307, 'failed']] as const) {
      const { calls, options } = mockIntake(() => new Response('synthetic transport detail', { status }));
      expect(await submitFeedback(feedback, options)).toEqual({ success: false, error });
      expect(calls.map(call => call.url)).toEqual([publicUrl]);
    }
    for (const respond of [() => new Response('invalid'), () => Response.json(null),
      () => Response.json({ success: true, id, padding: 'x'.repeat(16 * 1024) }),
      () => Response.json({ success: false, id }), () => Response.json({ success: true, id: 'invalid' }),
      () => { throw new Error('synthetic transport detail'); },
      () => { throw new DOMException('request timed out', 'TimeoutError'); }]) {
      const { calls, options } = mockIntake(respond);
      expect(await submitFeedback(feedback, options)).toEqual({ success: false, error: 'failed' });
      expect(calls).toHaveLength(1);
    }
  });
});

describe('protected diagnostics', () => {
  test('checks destination, passcode bytes and consent before accessing logs', async () => {
    const { calls, options, logReads } = mockIntake();
    for (const reportPasscode of [undefined, '', 'x'.repeat(11), '界'.repeat(43)]) {
      const request = { ...diagnostics, includeLogs: true, reportPasscode } as FeedbackSubmitRequest;
      expect((await submitFeedback(request, options)).success).toBe(false);
    }
    for (const url of ['', publicUrl]) {
      expect((await submitFeedback({ ...diagnostics, includeLogs: true }, { ...options, diagnosticsUrl: url })).success).toBe(false);
    }
    expect(logReads()).toBe(0);
    expect(calls).toHaveLength(0);
    expect((await submitFeedback(diagnostics, options)).success).toBe(true);
    expect(logReads()).toBe(0);
    expect(calls[0].url).toBe(diagnosticsUrl);
    const body = calls[0].init.body as FormData;
    expect(body.get('report_passcode')).toBe(diagnostics.reportPasscode);
    expect(body.has('logs')).toBe(false);
  });

  test('attaches only a redacted current log after opt-in and fails if it is unavailable', async () => {
    const { calls, options } = mockIntake();
    const request = { ...diagnostics, includeLogs: true };
    expect((await submitFeedback(request, options)).success).toBe(false);
    expect(calls).toHaveLength(0);
    const dir = await mkdtemp(join(tmpdir(), 'feedback-'));
    try {
      const path = join(dir, 'synthetic.log');
      await writeFile(path, [
        'Sample line', 'Authorization: Bearer synthetic', 'session account+tag@example.test',
        'contact <other@example.test>', '{"email":"third@example.test"}',
      ].join('\n'));
      expect((await submitFeedback(request, { ...options, getLogPath: () => path })).success).toBe(true);
      const file = (calls[0].init.body as FormData).get('logs') as File;
      expect(file.name).toBe('session.log');
      expect(await file.text()).toBe('Sample line\n[REDACTED]\nsession [EMAIL]\ncontact [EMAIL]\n[EMAIL]');
      expect((calls[0].init.body as FormData).get('email')).toBe(diagnostics.email);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test('rejects excessive image counts and never proxies large originals on capability failure', async () => {
    const { calls, options } = mockIntake(() => new Response(null, { status: 404 }));
    const image = { name: 'sample.png', data: 'YQ==' };
    expect(await submitFeedback({ ...diagnostics, images: Array(17).fill(image) }, options))
      .toEqual({ success: false, error: 'tooLarge' });
    expect(calls).toHaveLength(0);
    const large = { ...image, data: Buffer.alloc(8 * 1024 * 1024).toString('base64') };
    expect((await submitFeedback({ ...diagnostics, images: [large] }, options)).success).toBe(false);
    expect(calls.map(call => call.url)).toEqual([diagnosticsUrl + '/uploads/capabilities']);
  });
});
