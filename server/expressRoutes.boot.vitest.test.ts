// Locked full-router boot test for the Express 5 / path-to-regexp 8 upgrade.
//
// It imports the production application exactly as the Electron main process
// and the standalone server do (`server/server.ts` builds and mounts every
// router at import time), so a route pattern the locked path matcher rejects
// fails here at registration. It then pins the request mapping of the routes
// that had to change form (unnamed `*` and `:path(*)` wildcards) to the
// behaviour they had under Express 4: which paths match, the decoded tail the
// handler sees, and every path refusal.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';

const sandbox = mkdtempSync(path.join(tmpdir(), 'express-boot-'));
const home = path.join(sandbox, 'home');
const workspace = path.join(sandbox, 'workspace');
// Under a dot-directory on purpose: Express 4 served absolute paths below a
// dot-directory; only a dot-file basename was refused.
const assetRoot = path.join(sandbox, '.cache', 'moonshine');
const ASSET = 'moonshine-asset-bytes';

let app: import('express').Express;
let bootError: unknown;
let listener: http.Server | undefined;

// Raw HTTP/1.1 over a TCP socket so the request target reaches the server
// byte for byte: URL-based clients (and the test suite's request
// interceptor) would resolve `%2e%2e` segments before sending them.
type RawResponse = { status: number; text: string; body: any };
async function raw(method: string, target: string, json?: unknown): Promise<RawResponse> {
  if (!listener) {
    listener = http.createServer(app);
    await new Promise<void>((resolve) => listener!.listen(0, '127.0.0.1', resolve));
  }
  const { port } = listener.address() as AddressInfo;
  const payload = json === undefined ? '' : JSON.stringify(json);
  const head = [
    `${method} ${target} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    'Connection: close',
    ...(json === undefined ? [] : ['Content-Type: application/json', `Content-Length: ${Buffer.byteLength(payload)}`]),
  ].join('\r\n');
  const response = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`${head}\r\n\r\n${payload}`));
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks)));
    socket.on('error', reject);
  });
  const split = response.indexOf('\r\n\r\n');
  const headers = response.subarray(0, split).toString();
  let bodyBytes = response.subarray(split + 4);
  if (/^transfer-encoding:\s*chunked/im.test(headers)) {
    const parts: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const lineEnd = bodyBytes.indexOf('\r\n', offset);
      const size = parseInt(bodyBytes.subarray(offset, lineEnd).toString(), 16);
      if (!size) break;
      parts.push(bodyBytes.subarray(lineEnd + 2, lineEnd + 2 + size));
      offset = lineEnd + 2 + size + 2;
    }
    bodyBytes = Buffer.concat(parts);
  }
  const text = bodyBytes.toString();
  let body: any;
  try { body = JSON.parse(text); } catch { body = undefined; }
  return { status: Number(headers.split(' ')[1]), text, body };
}
const upstreamCalls: Array<{ url: string; method: string }> = [];
const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };

beforeAll(async () => {
  mkdirSync(home, { recursive: true });
  mkdirSync(path.join(workspace, 'dir'), { recursive: true });
  writeFileSync(path.join(workspace, 'dir', 'f.txt'), 'workspace-file');
  writeFileSync(path.join(sandbox, 'outside.txt'), 'outside-secret');
  mkdirSync(path.join(assetRoot, 'a'), { recursive: true });
  writeFileSync(path.join(assetRoot, 'a', 'b.bin'), ASSET);
  writeFileSync(path.join(assetRoot, 'root.bin'), ASSET);
  writeFileSync(path.join(assetRoot, '.hidden'), 'dotfile');
  writeFileSync(path.join(sandbox, '.cache', 'secret.bin'), 'outside-asset-root');
  mkdirSync(path.join(assetRoot, 'a', '.git'), { recursive: true });
  writeFileSync(path.join(assetRoot, 'a', '.git', 'x.bin'), 'dotfile');
  mkdirSync(path.join(sandbox, 'outside-dir'));
  symlinkSync(path.join(sandbox, 'outside.txt'), path.join(workspace, 'link-to-outside.txt'));
  symlinkSync(path.join(sandbox, 'outside-dir'), path.join(workspace, 'linked-dir'));

  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.WORKSTATION_EXPLICIT_WORKSPACE = workspace;
  process.env.MOONSHINE_ASSET_DIR = assetRoot;
  process.env.INTERPRETER_DISABLE_FILE_WATCHER = '1';

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    upstreamCalls.push({ url: String(input), method: init?.method ?? 'GET' });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  try {
    ({ app } = await import('./server'));
  } catch (error) {
    bootError = error;
  }
}, 180_000);

afterAll(() => {
  listener?.close();
  globalThis.fetch = realFetch;
  process.env = savedEnv;
  rmSync(sandbox, { recursive: true, force: true });
});

describe('locked Express route registration', () => {
  test('the locked express and path matcher are the ones under test', () => {
    const require = createRequire(import.meta.url);
    expect(require('express/package.json').version).toMatch(/^5\./);
  });

  test('every production route registers under the locked versions', () => {
    // A rejected pattern throws while server.ts mounts its routers.
    expect(bootError).toBeUndefined();
    expect(app).toBeDefined();
    const stack = (app as unknown as { router: { stack: unknown[] } }).router.stack;
    expect(stack.length).toBeGreaterThan(20);
    // Express 4 query parsing (qs): `a[]=x` is an array, `a[b]=c` an object.
    expect(app.get('query parser')).toBe('extended');
  });
});

describe('/api/agent/groq-proxy/{*path} keeps the Express 4 upstream mapping', () => {
  // Expected values are the upstream URLs the Express 4 handler built
  // (`req.params[0]`, decoded once by the router, query string not forwarded).
  const table: Array<[string, string | null]> = [
    ['/api/agent/groq-proxy/chat/completions', 'https://api.groq.com/openai/v1/chat/completions'],
    ['/api/agent/groq-proxy/chat/completions?stream=true&x=%2F', 'https://api.groq.com/openai/v1/chat/completions'],
    ['/api/agent/groq-proxy/models', 'https://api.groq.com/openai/v1/models'],
    ['/api/agent/groq-proxy/', 'https://api.groq.com/openai/v1'],
    ['/api/agent/groq-proxy//', 'https://api.groq.com/openai/v1//'],
    ['/api/agent/groq-proxy/audio/', 'https://api.groq.com/openai/v1/audio/'],
    ['/api/agent/groq-proxy/a//b', 'https://api.groq.com/openai/v1/a//b'],
    ['/api/agent/groq-proxy/a%2Fb', 'https://api.groq.com/openai/v1/a/b'],
    ['/api/agent/groq-proxy/a%20b', 'https://api.groq.com/openai/v1/a b'],
    ['/api/agent/groq-proxy/%2e%2e/x', 'https://api.groq.com/openai/v1/../x'],
    ['/api/agent/groq-proxy/%252e%252e', 'https://api.groq.com/openai/v1/%2e%2e'],
    ['/API/AGENT/GROQ-PROXY/models', 'https://api.groq.com/openai/v1/models'],
    ['/api/agent/groq-proxy', null],
  ];
  for (const [url, upstream] of table) {
    test(`${url} -> ${upstream ?? 'no match'}`, async () => {
      upstreamCalls.length = 0;
      await raw('GET', url);
      expect(upstreamCalls.map((call) => call.url)).toEqual(upstream ? [upstream] : []);
    });
  }

  test('a malformed escape is refused before the handler, as before', async () => {
    upstreamCalls.length = 0;
    const res = await raw('GET', '/api/agent/groq-proxy/%E0%A4');
    expect(res.status).toBe(400);
    expect(upstreamCalls).toEqual([]);
  });
});

describe('/api/agent/voice/moonshine-assets/{*path}', () => {
  const get = (tail: string) => raw('GET', `/api/agent/voice/moonshine-assets${tail}`);

  test('serves nested, root-level and encoded-separator assets below a dot-directory root', async () => {
    for (const tail of ['/a/b.bin', '/root.bin', '/a%2Fb.bin']) {
      const res = await get(tail);
      expect(res.status).toBe(200);
      expect(res.text).toBe(ASSET);
    }
  });

  test('the bare prefix with a trailing slash reaches the handler with an empty path', async () => {
    const res = await get('/');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Missing Moonshine asset path.');
  });

  test('the bare prefix without a slash does not match the route', async () => {
    const res = await get('');
    expect(res.body?.error).not.toBe('Missing Moonshine asset path.');
    expect(res.text ?? '').not.toContain(ASSET);
  });

  const refused: Array<[string, string]> = [
    ['/..%2Fsecret.bin', 'dot segment through an encoded slash'],
    ['/%2e%2e/secret.bin', 'encoded dot segment'],
    ['/a/..%2F..%2Fsecret.bin', 'nested traversal'],
    ['/%252e%252e%252fsecret.bin', 'double-encoded traversal'],
    ['/..%5Csecret.bin', 'encoded backslash'],
    ['/%2Fetc%2Fpasswd', 'absolute path'],
    ['/a%00b.bin', 'null byte'],
    ['/%E0%A4', 'malformed escape'],
    ['/.hidden', 'dot-file basename'],
    ['/a/.git/x.bin', 'dot-directory below the asset root'],
    ['/a/%2Egit/x.bin', 'encoded dot-directory below the asset root'],
  ];
  for (const [tail, label] of refused) {
    test(`refuses ${label}`, async () => {
      const res = await get(tail);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.text ?? '').not.toContain('outside-asset-root');
      expect(res.text ?? '').not.toContain('dotfile');
    });
  }
});

describe('/api/files/{*path}', () => {
  test('reads nested and encoded-separator workspace paths', async () => {
    for (const tail of ['dir/f.txt', 'dir%2Ff.txt']) {
      const res = await raw('GET', `/api/files/${tail}`);
      expect(res.status).toBe(200);
      expect(res.body.content).toBe('workspace-file');
    }
  });

  test('the bare prefix with a trailing slash reaches the handler (workspace root is not a file)', async () => {
    const res = await raw('GET', '/api/files/');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Path is not a file');
  });

  test('refuses traversal out of the workspace, null bytes and malformed escapes', async () => {
    const outside = await raw('GET', '/api/files/..%2Foutside.txt');
    expect(outside.status).toBe(403);
    const dotted = await raw('GET', '/api/files/dir/%2e%2e/%2e%2e/outside.txt');
    expect(dotted.text).not.toContain('outside-secret');
    expect((await raw('GET', '/api/files/dir%2Ff.txt%00')).status).toBeGreaterThanOrEqual(400);
    expect((await raw('GET', '/api/files/%E0%A4')).status).toBe(400);
  });

  test('writes are refused outside the workspace', async () => {
    const cases: Array<[string, string]> = [
      ['/api/files/..%2Foutside.txt', path.join(sandbox, 'outside.txt')],
      ['/api/files/%252e%252e%252foutside.txt', path.join(sandbox, 'outside.txt')],
      ['/api/files/dir/%252e%252e%252f%252e%252e%252foutside-new.txt', path.join(sandbox, 'outside-new.txt')],
      ['/api/files/link-to-outside.txt', path.join(sandbox, 'outside.txt')],
      ['/api/files/linked-dir/new.txt', path.join(sandbox, 'outside-dir', 'new.txt')],
    ];
    for (const [target, outsideFile] of cases) {
      const res = await raw('PUT', target, { content: 'overwritten' });
      expect(res.status).toBe(403);
      if (existsSync(outsideFile)) expect(readFileSync(outsideFile, 'utf8')).toBe('outside-secret');
    }
    expect(existsSync(path.join(sandbox, 'outside-new.txt'))).toBe(false);
    expect(existsSync(path.join(sandbox, 'outside-dir', 'new.txt'))).toBe(false);
  });
});
