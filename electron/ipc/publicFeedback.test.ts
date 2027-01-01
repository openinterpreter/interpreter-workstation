import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import official from '../../distribution/product.official.json';
import { distributionProductConfig as product } from '../../shared/productConfig';
import { feedbackBody, validFeedbackMessage } from '../../shared/publicFeedback';
import { APP_VERSION } from '../../shared/version';
import { sendPublicFeedback } from './publicFeedback';

const original = { id: product.id, publicFeedbackUrl: product.publicFeedbackUrl };
const runtime = { version: APP_VERSION, platform: 'darwin', arch: 'arm64' };
const message = 'Synthetic export problem';
const reviewed = feedbackBody(runtime, message)!;
const receipt = () => Response.json({ success: true, id: 'a'.repeat(32) }, { status: 201 });
const intercept = () => spyOn(globalThis, 'fetch').mockImplementation(async () => receipt());
let post: ReturnType<typeof intercept>;

beforeEach(() => {
  Object.assign(product, { id: official.distribution.id, publicFeedbackUrl: official.distribution.publicFeedbackUrl });
  post = intercept();
});
afterEach(() => {
  post.mockRestore();
  Object.assign(product, original);
});

test('only the exact five reviewed fields go to the fixed destination on supported desktops', async () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    for (const arch of ['arm64', 'x64']) {
      const current = { version: APP_VERSION, platform, arch };
      const body = feedbackBody(current, message)!;
      expect(JSON.parse(body)).toEqual({ origin: 'workstation', ...current, message });
      expect(await sendPublicFeedback(current, body, true)).toBe('sent');
      expect(post.mock.calls.at(-1)).toEqual(['https://www.openinterpreter.com/v0/feedback/public', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
        credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal),
      }]);
    }
  }
  expect(post).toHaveBeenCalledTimes(6);
});

test('rejects disabled or substituted destinations, extra fields and stale previews before fetch', async () => {
  for (const confirmed of [false, undefined, 'true']) {
    expect(await sendPublicFeedback(runtime, reviewed, confirmed)).toBe('rejected');
  }
  for (const field of ['email', 'logs', 'files', 'chat', 'passcode', 'installationId', 'url']) {
    const body = JSON.stringify({ ...JSON.parse(reviewed), [field]: 'unreviewed' }, null, 2);
    expect(await sendPublicFeedback(runtime, body, true)).toBe('rejected');
  }
  for (const bad of ['', '{}', null, reviewed.replace('workstation', 'website'), reviewed.replace('darwin', 'linux'),
    reviewed.replace(APP_VERSION, '9.9.9'), reviewed.replace('arm64', 'x64'), reviewed.replace(message, 'tiny')]) {
    expect(await sendPublicFeedback(runtime, bad, true)).toBe('rejected');
  }
  product.id = 'custom';
  expect(await sendPublicFeedback(runtime, reviewed, true)).toBe('rejected');
  product.id = 'official';
  for (const url of [undefined, '', '/v0/feedback/public', 'https://example.invalid/v0/feedback/public',
    official.distribution.publicFeedbackUrl + '?extra', official.distribution.publicFeedbackUrl + '/']) {
    product.publicFeedbackUrl = url;
    expect(await sendPublicFeedback(runtime, reviewed, true)).toBe('rejected');
  }
  expect(post).not.toHaveBeenCalled();
});

test('validates Unicode scalars, trimmed minimum, UTF-8 byte boundary and release versions', () => {
  for (const value of ['😀'.repeat(10), '界'.repeat(2730) + 'ab', 'x'.repeat(8192), 'ten\ncharacters\t✓']) {
    expect(validFeedbackMessage(value)).toBe(true);
  }
  for (const value of [' ' + '😀'.repeat(9), '界'.repeat(2731), 'x'.repeat(8193), message + '\0',
    message + '\ud800', message + '\x7f']) {
    expect(validFeedbackMessage(value)).toBe(false);
  }
  expect(feedbackBody({ ...runtime, version: '0.2.282-rc.1+test' }, message)).not.toBeNull();
  for (const bad of [{ version: 'dev' }, { platform: 'unknown' }, { arch: 'unknown' }]) {
    expect(feedbackBody({ ...runtime, ...bad }, message)).toBeNull();
  }
});

test('requires a valid 201 receipt, never replays or logs bodies, errors or redirects', async () => {
  const spies = (['error', 'warn', 'log', 'info', 'debug'] as const).map(key => spyOn(console, key).mockImplementation(() => {}));
  try {
    for (const status of [200, 302, 307, 403, 413, 429, 503]) {
      post.mockResolvedValueOnce(new Response('synthetic detail', { status, headers: { Location: 'https://example.invalid' } }));
      expect(await sendPublicFeedback(runtime, reviewed, true)).toBe(
        status === 429 ? 'limited' : status === 403 || status === 413 ? 'rejected' : 'unconfirmed');
    }
    for (const body of ['invalid', '{}', '{"success":true,"id":"short"}', '{"success":false}']) {
      post.mockResolvedValueOnce(new Response(body, { status: 201 }));
      expect(await sendPublicFeedback(runtime, reviewed, true)).toBe('unconfirmed');
    }
    post.mockRejectedValueOnce(new Error('synthetic transport detail'));
    expect(await sendPublicFeedback(runtime, reviewed, true)).toBe('unconfirmed');
    expect(post).toHaveBeenCalledTimes(12);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test('bounds a pending send, blocks a second window, allows a new deliberate attempt', async () => {
  const controller = new AbortController();
  const timeout = spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
  try {
    post.mockImplementationOnce((_, init) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('timeout')));
    }));
    const first = sendPublicFeedback(runtime, reviewed, true);
    expect(await sendPublicFeedback(runtime, reviewed, true)).toBe('rejected');
    expect(timeout).toHaveBeenCalledWith(10_000);
    controller.abort();
    expect(await first).toBe('unconfirmed');
    expect(post).toHaveBeenCalledTimes(1);
    expect(await sendPublicFeedback(runtime, reviewed, true)).toBe('sent');
    expect(post).toHaveBeenCalledTimes(2);
  } finally {
    timeout.mockRestore();
  }
});
