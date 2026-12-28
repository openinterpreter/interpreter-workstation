import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import official from '../../distribution/product.official.json';
import { distributionProductConfig as product, newsletterEndpoint } from '../../shared/productConfig';
import { subscribeToNewsletter as subscribe } from './newsletter';

const config = { id: product.id, newsletterUrl: product.newsletterUrl };
const request = { email: '  demo+test@example.invalid  ', locale: 'zh-CN', consent: true } as const;
const endpoint = 'https://www.openinterpreter.com/v1/subscriptions';
const intercept = () => spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
let send: ReturnType<typeof intercept>;

beforeEach(() => {
  Object.assign(product, { id: official.distribution.id, newsletterUrl: official.distribution.newsletterUrl });
  send = intercept();
});
afterEach(() => {
  send.mockRestore();
  Object.assign(product, config);
});

test('the official product sends only the consent record to the pinned path and accepts an empty 204', async () => {
  const input = { ...request, url: 'https://example.invalid', version: 'ignored', installationId: 'ignored' };
  expect(await subscribe(input)).toBe('accepted');
  expect(send).toHaveBeenCalledTimes(1);
  const [url, init] = send.mock.calls[0];
  expect(url).toBe(endpoint);
  expect(init).toEqual({
    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'omit', redirect: 'error',
    signal: expect.any(AbortSignal),
    body: JSON.stringify({ email: 'demo+test@example.invalid', consent: true, locale: 'zh-CN', source: 'workstation', noticeVersion: 'v1' }),
  });
  expect(Buffer.byteLength(String(init?.body))).toBeLessThanOrEqual(1024);
});

test('refuses invalid consent and addresses, accepts 254 bytes and falls back to en', async () => {
  const max = 'a'.repeat(64) + '@' + ('b'.repeat(62) + '.').repeat(2) + 'c'.repeat(63);
  for (const email of ['x', 'a..b@example.invalid', 'a@-bad.invalid', 'a@b', 'a@b.c\nx', '💌@example.invalid',
    'a'.repeat(65) + '@b.c', max.replace('@', '@d')]) {
    expect(await subscribe({ ...request, email })).toBe('failed');
  }
  for (const consent of [false, 'true', undefined]) {
    expect(await subscribe({ ...request, consent: consent as true })).toBe('failed');
  }
  expect(send).not.toHaveBeenCalled();
  expect(await subscribe({ ...request, email: max, locale: 'bad-value' })).toBe('accepted');
  expect(JSON.parse(String(send.mock.calls[0][1]?.body)).locale).toBe('en');
});

test('no official fallback or redirect, no arbitrary errors and no automatic retry', async () => {
  for (const status of [200, 202, 302, 404, 429, 500]) {
    send.mockResolvedValueOnce(new Response('untrusted response', { status }));
    expect(await subscribe(request)).toBe(status === 429 ? 'limited' : status === 404 ? 'unavailable' : 'failed');
  }
  send.mockRejectedValueOnce(new Error('untrusted detail'));
  expect(await subscribe(request)).toBe('failed');
  product.newsletterUrl = 'https://other.invalid/subscribe';
  expect(await subscribe(request)).toBe('unavailable');
  expect(send).toHaveBeenCalledTimes(7);
});

test('one request at a time, bounded wait and a new deliberate attempt after timeout', async () => {
  const timeout = spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => AbortSignal.abort());
  try {
    send.mockImplementationOnce(async (_, init) => {
      init?.signal?.throwIfAborted();
      throw new Error('timeout expected');
    });
    const first = subscribe(request);
    expect(await subscribe(request)).toBe('failed');
    expect(await first).toBe('failed');
    expect(timeout).toHaveBeenCalledWith(8000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await subscribe(request)).toBe('accepted');
  } finally {
    timeout.mockRestore();
  }
});

test('custom distributions retain their own HTTPS email-only contract', async () => {
  product.id = 'community';
  for (const url of ['', 'invalid', 'http://example.invalid', endpoint]) {
    product.newsletterUrl = url;
    expect(newsletterEndpoint()).toBeUndefined();
  }
  product.newsletterUrl = 'https://example.invalid/subscribe';
  expect(await subscribe(request)).toBe('accepted');
  expect(send.mock.calls[0][0]).toBe(product.newsletterUrl);
  expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual({ email: request.email.trim() });
});
