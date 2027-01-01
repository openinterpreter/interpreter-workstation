// @vitest-environment node
import { afterEach, expect, test, vi } from 'vitest';
import { cancelSetupConnection, checkSetupConnection } from './setupConnection';
import { SETUP_LOOPBACK } from '../../shared/types/setupConnection';

const input = { baseURL: 'https://example.invalid/v1', apiKey: 'synthetic', modelId: 'chat' };
const models = () => Response.json({ data: [{ id: 'chat' }] });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('reads only the selected endpoint catalog and never follows redirects', async () => {
  const request = vi.fn().mockResolvedValue(models());
  vi.stubGlobal('fetch', request);
  expect(await checkSetupConnection('api', input)).toBe('ok');
  expect(request).toHaveBeenCalledTimes(1);
  const [url, options] = request.mock.calls[0];
  expect(url).toBe('https://example.invalid/v1/models');
  expect(options.redirect).toBe('error');
  expect(options.body).toBeUndefined();
  expect(options.headers.Authorization === 'Bearer synthetic').toBe(true);
});

test('restricts host keys to the matching preset and uses the authenticated OpenRouter catalog', async () => {
  const request = vi.fn().mockResolvedValue(models());
  vi.stubGlobal('fetch', request);
  vi.stubEnv('OPENROUTER_API_KEY', 'synthetic');
  const env = { ...input, apiKey: undefined, environmentKey: 'OPENROUTER_API_KEY' };
  expect(await checkSetupConnection('env', env)).toBe('endpoint');
  expect(await checkSetupConnection('env', { ...env, environmentKey: 'UNRELATED' })).toBe('endpoint');
  expect(request).not.toHaveBeenCalled();
  expect(await checkSetupConnection('env', { ...env, baseURL: 'https://openrouter.ai/api/v1' })).toBe('ok');
  expect(request.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/models/user');
});

test.each(['http://example.invalid', 'https://user@example.invalid', 'https://example.invalid/?query=x'])(
  'rejects unsafe base URL %s before sending', async baseURL => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    expect(await checkSetupConnection('unsafe', { ...input, baseURL })).toBe('endpoint');
    expect(request).not.toHaveBeenCalled();
  },
);

test('maps invalid credentials, missing models and unavailable servers without forwarding upstream details', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(new Response('private upstream text', { status: 401 }))
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'chat-large' }] }))
    .mockRejectedValueOnce(new Error('private upstream text'))
    .mockResolvedValueOnce(new Response('<html>wrong path</html>'));
  vi.stubGlobal('fetch', request);
  for (const expected of ['credentials', 'missing', 'unavailable', 'catalog']) {
    expect(await checkSetupConnection('retry', input)).toBe(expected);
  }
});

test.each([
  ['ECONNREFUSED', 'refused'],
  ['ENETUNREACH', 'network'],
  ['ENETDOWN', 'network'],
  ['EHOSTUNREACH', 'network'],
  ['ENOTFOUND', 'dns'],
  ['EAI_AGAIN', 'dns'],
  ['ETIMEDOUT', 'timeout'],
  ['UND_ERR_CONNECT_TIMEOUT', 'timeout'],
  ['UNKNOWN', 'unavailable'],
] as const)('classifies %s without returning private details or probing another endpoint', async (code, result) => {
  const cause = Object.assign(new Error('synthetic detail'), { code });
  const request = vi.fn()
    .mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause }))
    .mockRejectedValueOnce(cause);
  vi.stubGlobal('fetch', request);
  expect(await checkSetupConnection('check', input)).toBe(result);
  expect(request).toHaveBeenCalledOnce();
  expect(await checkSetupConnection('check', input)).toBe(result);
  expect(request.mock.calls.map(([url]) => url)).toEqual(Array(2).fill('https://example.invalid/v1/models'));
});

test.each(['cancelled', 'timeout'])('aborts the actual request on %s and allows retry', async expected => {
  const timeout = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
  const request = vi.fn().mockImplementationOnce((_, { signal }) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
  ).mockResolvedValueOnce(models());
  vi.stubGlobal('fetch', request);
  const result = checkSetupConnection('pending', input);
  if (expected === 'timeout') timeout.abort();
  else cancelSetupConnection('pending');
  expect(await result).toBe(expected);
  expect(request.mock.calls[0][1].signal.aborted).toBe(true);
  vi.restoreAllMocks();
  expect(await checkSetupConnection('pending', input)).toBe('ok');
});

test.each(['ollama', 'lmstudio'] as const)('requires inference visibility and fresh tool metadata for %s', async runtime => {
  const local = { runtime, baseURL: SETUP_LOOPBACK[runtime], modelId: 'chat' };
  const request = vi.fn()
    .mockResolvedValueOnce(models())
    .mockResolvedValueOnce(Response.json(runtime === 'ollama' ? { capabilities: ['tools'] } : {
      models: [{ key: 'chat', capabilities: { trained_for_tool_use: true } }],
    }))
    .mockResolvedValueOnce(Response.json({ data: [] }));
  vi.stubGlobal('fetch', request);
  expect(await checkSetupConnection('local', local)).toBe('ok');
  expect(await checkSetupConnection('local', local)).toBe('missing');
  expect(request.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/v1/models', runtime === 'ollama' ? '/api/show' : '/api/v1/models', '/v1/models',
  ]);
  for (const [url, options] of request.mock.calls) {
    expect(new URL(url).hostname).toBe('127.0.0.1');
    expect(options.redirect).toBe('error');
    expect(options.headers.Authorization).toBe(runtime === 'lmstudio' ? 'Bearer lm-studio' : undefined);
  }
});

test('uses Anthropic headers without adding credentials to the URL', async () => {
  const request = vi.fn().mockResolvedValue(models());
  vi.stubGlobal('fetch', request);
  expect(await checkSetupConnection('anthropic', { ...input, apiFormat: 'anthropic' })).toBe('ok');
  const [url, options] = request.mock.calls[0];
  expect(url).toBe('https://example.invalid/v1/models');
  expect(options.headers['x-api-key'] === input.apiKey).toBe(true);
  expect(options.headers.Authorization).toBeUndefined();
  expect(options.headers['anthropic-version']).toBeDefined();
});

test.each([
  [401, 'credentials'], [403, 'credentials'], [404, 'catalog'], [429, 'limited'], [503, 'unavailable'],
] as const)('OpenRouter HTTP %i never falls back to the unauthenticated model list', async (status, result) => {
  const request = vi.fn().mockResolvedValueOnce(new Response('fixture detail', { status }))
    .mockResolvedValueOnce(models());
  vi.stubGlobal('fetch', request);
  const profile = { ...input, baseURL: 'https://OpenRouter.ai/api/v1/' };
  expect(await checkSetupConnection('router', profile)).toBe(result);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/models/user');
  expect(request.mock.calls[0][1].headers.Authorization === 'Bearer synthetic').toBe(true);
  expect(request.mock.calls[0][1].redirect).toBe('error');
  expect(await checkSetupConnection('router', profile)).toBe('ok');
});

test('OpenRouter checks the exact requested model and rejects malformed or ambiguous endpoints', async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ data: [{ id: 'vendor/chat:free' }] }));
  vi.stubGlobal('fetch', request);
  for (const baseURL of [
    'https://openrouter.ai/v1', 'https://openrouter.ai/api/v1/models',
    'https://openrouter.ai/api/v1?', 'https://openrouter.ai/api/v1#',
    'https://example.invalid/synt%68etic/v1',
  ]) {
    expect(await checkSetupConnection('unsafe', { ...input, baseURL })).toBe('endpoint');
  }
  expect(request).not.toHaveBeenCalled();
  expect(await checkSetupConnection('router', {
    ...input, baseURL: 'https://openrouter.ai/api/v1', modelId: 'vendor/chat',
  })).toBe('missing');
});
