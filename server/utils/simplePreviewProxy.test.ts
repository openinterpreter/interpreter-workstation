import { afterEach, describe, expect, test } from 'bun:test';
import http from 'node:http';
import net from 'node:net';
import { createPrimaryPreviewLease, observePrimarySelection, selectedPreviewLease } from './primaryPreviewLease';
import type { AppConfig } from '../configStore';
import {
  createPrimaryPreviewTicket,
  withSimplePreviewTicket,
  parseSimplePreviewProxyPort,
  parseSimplePreviewPublicOrigin,
  resolveSimplePreviewRuntimeUrl,
  startSimplePreviewProxy,
  startSimplePreviewProxyFromEnvironment,
  type SimplePreviewProxyHandle,
} from './simplePreviewProxy';
import { getServerLocalOrigin, setServerHost, setServerPort } from './serverPort';

const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  setServerHost('127.0.0.1');
  setServerPort(0);
});

async function listen(server: http.Server | net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('No address');
  return address.port;
}

async function proxyTo(upstream: () => number | null): Promise<SimplePreviewProxyHandle> {
  const proxy = await startSimplePreviewProxy({
    port: 0,
    upstream: () => {
      const port = upstream();
      return port === null ? null : { port, cookieScope: 'testscope' };
    },
  });
  closers.push(() => proxy.close());
  return proxy;
}

function send(port: number, options: { method?: string; path?: string; headers?: Record<string, string>; body?: string }) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      method: options.method ?? 'GET',
      path: options.path ?? '/',
      headers: options.headers,
      agent: false,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', reject);
    request.end(options.body);
  });
}

describe('Simple preview proxy', () => {
  test('restricted preview rechecks project and subject before forwarding static reads only', async () => {
    const primaryScope = 'a'.repeat(24);
    let scope = primaryScope, active = true, reads = 0;
    const lease = createPrimaryPreviewLease();
    const port = await listen(http.createServer((_req, res) => {
      reads++;
      if (_req.headers['x-interpreter-preview-challenge'] === lease.challenge) {
        res.setHeader('x-interpreter-preview-proof', lease.proof);
      }
      res.setHeader('Content-Type', 'text/html');
      res.setHeader('X-Interpreter-Primary-Preview-Exchange', 'untrusted');
      res.end('canvas');
    }));
    const publicOrigin = 'https://preview.example.invalid';
    const signingKey = 'synthetic-test-key';
    const proxy = await startSimplePreviewProxy({
      port: 0, publicOrigin, frameAncestorOrigin: 'https://phone.example.invalid',
      upstream: () => ({ port, cookieScope: scope, lease }),
      access: {
        onRevoke: () => () => {},
        signingKey, isSubjectActive: subject => active && subject === 'phone',
        allowProject: async (subject, project) => subject === 'phone' && project === primaryScope ? Date.now() + 60_000 : null,
      },
    });
    closers.push(() => proxy.close());
    const ticket = () => createPrimaryPreviewTicket('phone', signingKey, { port, cookieScope: primaryScope, lease });
    const path = new URL(withSimplePreviewTicket(publicOrigin, ticket())).search;
    const exchange = await send(proxy.port, { path: '/' + path });
    expect(exchange.status).toBe(302);
    expect(exchange.headers.location).toBe('/');
    expect(exchange.headers['cache-control']).toBe('no-store');
    const cookie = exchange.headers['set-cookie']![0].split(';')[0];
    const headers = { cookie };
    for (const suffix of [path, path + 'x', path + '&extra=1', '?interpreter_preview_ticket=']) {
      const replay = await send(proxy.port, { path: '/' + suffix, headers });
      expect(replay.status).toBe(401);
      expect(replay.headers.location).toBeUndefined();
    }
    const bridge = await send(proxy.port, {path: '/__interpreter/bridge.js', headers});
    expect(bridge.headers['cache-control']).toBe('no-store');
    expect(bridge.body).toContain('window.Interpreter');
    expect(bridge.body).not.toContain('sendMessage');
    expect(bridge.body).not.toContain('fetch(');
    const ok = await send(proxy.port, { headers });
    expect(ok.body).toBe('canvas');
    expect(ok.headers['x-interpreter-preview-proof']).toBeUndefined();
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.headers['x-interpreter-primary-preview-exchange']).toBe(path.split('.')[3]);
    expect((await send(proxy.port, { headers })).status).toBe(401);
    const asset = await send(proxy.port, { headers, path: '/_next/static/chunk.js' });
    expect(asset.status).toBe(200);
    expect(asset.headers['x-interpreter-primary-preview-exchange']).toBeUndefined();
    expect(ok.headers['content-security-policy']).toContain('frame-ancestors https://phone.example.invalid');
    for (const path of ['/_next/static/chunks/%5Broot%5D.js', '/_next/static/chunks/[app]@2.js']) {
      expect((await send(proxy.port, { path, headers })).status).toBe(200);
    }
    for (const path of ['/api/agent', '/_next/static/../data', '/_next/static/%2e%2e/data', '/_next/static/a%2Fb', '/other']) {
      expect((await send(proxy.port, { path, headers })).status).not.toBe(200);
    }
    expect((await send(proxy.port, { headers, method: 'POST' })).status).not.toBe(200);
    expect((await send(proxy.port, { headers: { cookie, 'sec-fetch-dest': 'document' } })).status).not.toBe(200);
    scope = 'b'.repeat(24);
    const fresh = () => '/' + new URL(withSimplePreviewTicket(publicOrigin, ticket())).search;
    expect((await send(proxy.port, { path: fresh(), headers })).status).toBe(401);
    expect((await send(proxy.port, { path: '/__interpreter/bridge.js', headers })).status).toBe(401);
    expect((await send(proxy.port, { headers })).status).not.toBe(200);
    scope = primaryScope;
    active = false;
    expect((await send(proxy.port, { path: fresh(), headers })).status).toBe(401);
    expect((await send(proxy.port, { path: '/__interpreter/bridge.js', headers })).status).toBe(401);
    expect((await send(proxy.port, { headers })).status).not.toBe(200);
    expect(reads).toBe(4);
  });

  test('restricted clean navigation cannot outlive its exchange, revocation or project', async () => {
    let now = Date.now(), active = true, scope = 'a'.repeat(24);
    let duringRead = () => {};
    const lease = createPrimaryPreviewLease();
    const port = await listen(http.createServer((_req, res) => {
      duringRead();
      res.setHeader('x-interpreter-preview-proof', lease.proof);
      res.setHeader('Content-Type', 'text/html');
      res.end('canvas');
    }));
    const publicOrigin = 'https://preview.example.invalid';
    const signingKey = 'synthetic-exchange';
    const proxy = await startSimplePreviewProxy({
      port: 0, publicOrigin, frameAncestorOrigin: 'https://phone.example.invalid',
      upstream: () => ({ port, cookieScope: scope, lease }),
      access: {
        onRevoke: () => () => {},
        signingKey, now: () => now, isSubjectActive: () => active,
        allowProject: async (_subject, project) => project === 'a'.repeat(24) ? Date.now() + 60_000 : null,
      },
    });
    closers.push(() => proxy.close());
    for (const invalidate of [() => { now += 30_000; }, () => { active = false; }, () => { scope = 'b'.repeat(24); }]) {
      active = true;
      const ticket = createPrimaryPreviewTicket('phone', signingKey, { port, cookieScope: scope, lease }, now);
      const path = '/' + new URL(withSimplePreviewTicket(publicOrigin, ticket)).search;
      const exchange = await send(proxy.port, { path });
      expect(exchange.status).toBe(302);
      const cookie = exchange.headers['set-cookie']![0].split(';')[0];
      duringRead = invalidate;
      const response = await send(proxy.port, { headers: { cookie } });
      expect(response.status).toBe(401);
      expect(response.headers['x-interpreter-primary-preview-exchange']).toBeUndefined();
      expect(response.body).toBe('');
    }
  });

  test('selection retirement is synchronous, including away and back on a warm runner', () => {
    const config = { simpleWorkspacePath: '/a', simplePrimaryThreads: { '/a': 't' },
      primaryProjects: { '["/a","t"]': '/p' } } as unknown as AppConfig;
    const runner = createPrimaryPreviewLease();
    const first = selectedPreviewLease(runner, config, '/p')!;
    expect(selectedPreviewLease(runner, { ...config }, '/p')).toBe(first);
    observePrimarySelection({ ...config, simpleWorkspacePath: '/b' });
    expect(first.signal.aborted).toBe(true);
    const second = selectedPreviewLease(runner, config, '/p')!;
    expect(second).not.toBe(first);
    runner.retire();
    expect(second.signal.aborted).toBe(true);
    expect(selectedPreviewLease(runner, config, '/p')).toBeNull();
  });

  test('tickets, assets and bridge cannot move across launches; challenge echo is not proof', async () => {
    const lease = createPrimaryPreviewLease();
    const port = await listen(http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.setHeader('x-interpreter-preview-proof', req.headers['x-interpreter-preview-challenge']!);
      res.end('unconfirmed');
    }));
    const target = { port, cookieScope: 'project1', lease };
    const publicOrigin = 'https://preview.example.invalid';
    const signingKey = 'synthetic';
    const proxy = await startSimplePreviewProxy({
      port: 0, publicOrigin, frameAncestorOrigin: 'https://phone.example.invalid', upstream: () => target,
      access: { signingKey, onRevoke: () => () => {}, isSubjectActive: () => true, allowProject: async () => Date.now() + 60_000 },
    });
    closers.push(() => proxy.close());
    const issue = () => '/' + new URL(withSimplePreviewTicket(publicOrigin,
      createPrimaryPreviewTicket('phone', signingKey, target))).search;
    const pending = issue();
    const exchange = await send(proxy.port, { path: issue() });
    const headers = { cookie: exchange.headers['set-cookie']![0].split(';')[0] };
    const refused = await send(proxy.port, { headers });
    expect(refused.status).toBe(401);
    expect(refused.body).toBe('');
    expect(refused.headers['x-interpreter-primary-preview-exchange']).toBeUndefined();
    target.lease = createPrimaryPreviewLease();
    expect((await send(proxy.port, { path: pending })).status).toBe(401);
    for (const path of ['/assets/a', '/__interpreter/bridge.js']) {
      expect((await send(proxy.port, { path, headers })).status).toBe(401);
    }
  });

  test('final subject and project waits cannot outlive the selected target', async () => {
    const lease = createPrimaryPreviewLease();
    let returning = false;
    const port = await listen(http.createServer((_, res) => {
      returning = true;
      res.setHeader('Content-Type', 'text/html');
      res.setHeader('x-interpreter-preview-proof', lease.proof);
      res.end('withhold');
    }));
    const target = { port, cookieScope: 'project1', lease };
    let drift = '';
    const publicOrigin = 'https://preview.example.invalid';
    const signingKey = 'synthetic';
    const proxy = await startSimplePreviewProxy({
      port: 0, publicOrigin, upstream: () => target,
      access: { signingKey, onRevoke: () => () => {},
        isSubjectActive: async () => {
          if (returning && drift === 'subject') target.port++;
          return true;
        },
        allowProject: async () => {
          if (returning && drift === 'project') target.cookieScope = 'project2';
          return Date.now() + 60_000;
        },
      },
    });
    closers.push(() => proxy.close());
    for (drift of ['subject', 'project']) {
      returning = false;
      target.port = port;
      const ticket = createPrimaryPreviewTicket('phone', signingKey, target);
      const exchange = await send(proxy.port, { path: '/' + new URL(withSimplePreviewTicket(publicOrigin, ticket)).search });
      const headers = { cookie: exchange.headers['set-cookie']![0].split(';')[0] };
      const result = await send(proxy.port, { headers });
      expect(returning).toBe(true);
      expect(result.status).toBe(401);
      expect(result.headers['x-interpreter-primary-preview-exchange']).toBeUndefined();
      expect(result.body).toBe('');
    }
  });

  test('subject expiry across the final target read withholds exchange and body', async () => {
    const lease = createPrimaryPreviewLease();
    let returning = false;
    const port = await listen(http.createServer((_req, res) => {
      returning = true;
      res.writeHead(200, { 'content-type': 'text/html', 'x-interpreter-preview-proof': lease.proof });
      res.end('withhold');
    }));
    let now = Date.now();
    const deadline = now + 1000;
    const target = { port, cookieScope: 'project1', lease };
    const signingKey = 'synthetic';
    const publicOrigin = 'https://preview.example.invalid';
    const proxy = await startSimplePreviewProxy({
      port: 0, publicOrigin, upstream: async () => {
        if (returning) now = deadline;
        return target;
      },
      access: { signingKey, now: () => now, onRevoke: () => () => {},
        isSubjectActive: () => now < deadline, allowProject: async () => deadline },
    });
    closers.push(() => proxy.close());
    const ticket = createPrimaryPreviewTicket('phone', signingKey, target, now);
    const exchange = await send(proxy.port, { path: '/' + new URL(withSimplePreviewTicket(publicOrigin, ticket)).search });
    const headers = { cookie: exchange.headers['set-cookie']![0].split(';')[0] };
    const result = await send(proxy.port, { headers });
    expect(returning).toBe(true);
    expect(result.status).toBe(401);
    expect(result.headers['x-interpreter-primary-preview-exchange']).toBeUndefined();
    expect(result.body).toBe('');
  });

  test('natural session expiry tears down an open response without a revoke event', async () => {
    const lease = createPrimaryPreviewLease();
    let signalClosed!: (event: string) => void;
    const closed = new Promise<string>(resolve => { signalClosed = resolve; });
    // Observe the actual TCP peer, not an HTTP implementation's finish event.
    const port = await listen(net.createServer(socket => {
      socket.once('end', () => signalClosed('end'));
      socket.once('close', () => signalClosed('close'));
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\n' +
          'X-Interpreter-Preview-Proof: ' + lease.proof + '\r\n\r\n6\r\nprefix\r\n');
        const fallback = setTimeout(() => { signalClosed('timeout'); socket.end('4\r\ntail\r\n0\r\n\r\n'); }, 1800);
        socket.once('close', () => clearTimeout(fallback));
      });
    }));
    const target = { port, cookieScope: 'project1', lease };
    const signingKey = 'synthetic';
    const publicOrigin = 'https://preview.example.invalid';
    const deadline = Date.now() + 550;
    const proxy = await startSimplePreviewProxy({
      port: 0, publicOrigin, upstream: () => target,
      access: { signingKey, onRevoke: () => () => {},
        isSubjectActive: () => Date.now() < deadline, allowProject: async () => deadline },
    });
    closers.push(() => proxy.close());
    const ticket = createPrimaryPreviewTicket('phone', signingKey, target);
    const exchange = await send(proxy.port, { path: '/' + new URL(withSimplePreviewTicket(publicOrigin, ticket)).search });
    const headers = { cookie: exchange.headers['set-cookie']![0].split(';')[0] };
    let body = '';
    await new Promise<void>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: proxy.port, headers }, res => {
        res.on('data', chunk => { body += chunk; });
        res.once('close', resolve);
      }).once('error', reject);
    });
    expect(body).toBe('prefix');
    // The client and upstream sockets may close in either order.
    expect(await closed).not.toBe('timeout');
  });

  test('binds loopback and forwards a request with the upstream Host and Origin', async () => {
    let seen: { method?: string; url?: string; host?: string; origin?: string; body?: string } = {};
    const upstream = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        seen = {
          method: request.method,
          url: request.url,
          host: request.headers.host,
          origin: request.headers.origin,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        response.writeHead(201, { 'Content-Type': 'text/plain', 'X-Upstream': 'project' });
        response.end('from project');
      });
    });
    const upstreamPort = await listen(upstream);
    const proxy = await proxyTo(() => upstreamPort);

    expect(proxy.host).toBe('127.0.0.1');
    const response = await send(proxy.port, {
      method: 'POST',
      path: '/api/health?x=1',
      headers: { Host: 'preview.example', Origin: 'https://preview.example', 'Content-Type': 'text/plain' },
      body: 'hello',
    });

    expect(response.status).toBe(201);
    expect(response.headers['x-upstream']).toBe('project');
    expect(response.body).toBe('from project');
    expect(seen).toEqual({
      method: 'POST',
      url: '/api/health?x=1',
      host: `127.0.0.1:${upstreamPort}`,
      origin: `http://127.0.0.1:${upstreamPort}`,
      body: 'hello',
    });
  });

  // WebSocket upgrades are covered in simplePreviewProxy.vitest.test.ts, which
  // runs on Node, the runtime the standalone sidecar uses for this proxy.
  test('answers 503 when no project server is running', async () => {
    const proxy = await proxyTo(() => null);
    const response = await send(proxy.port, { path: '/' });
    expect(response.status).toBe(503);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.body).toContain('not running');
  });

  test('starts only when the port variable is set and validates both variables', async () => {
    await expect(startSimplePreviewProxyFromEnvironment(() => null, {})).resolves.toBeNull();
    await expect(startSimplePreviewProxyFromEnvironment(() => null, {
      INTERPRETER_SIMPLE_PREVIEW_PUBLIC_ORIGIN: 'https://preview.example',
    })).rejects.toThrow('requires INTERPRETER_SIMPLE_PREVIEW_PROXY_PORT');
    expect(() => parseSimplePreviewProxyPort('80a')).toThrow();
    expect(() => parseSimplePreviewProxyPort('70000')).toThrow();
    expect(parseSimplePreviewProxyPort('5178')).toBe(5178);
    expect(() => parseSimplePreviewPublicOrigin('http://preview.example')).toThrow();
    expect(() => parseSimplePreviewPublicOrigin('https://preview.example/app')).toThrow();
    expect(parseSimplePreviewPublicOrigin('https://preview.example/')).toBe('https://preview.example');
  });
});

describe('Simple preview runtime URL', () => {
  const runtimeUrl = 'http://127.0.0.1:43811';
  const both = {
    INTERPRETER_SIMPLE_PREVIEW_PROXY_PORT: '5178',
    INTERPRETER_SIMPLE_PREVIEW_PUBLIC_ORIGIN: 'https://preview.example',
  };

  test('is rewritten only for a non-loopback Host when both variables are set', () => {
    expect(resolveSimplePreviewRuntimeUrl(runtimeUrl, { host: 'shell.example' }, both)).toBe('https://preview.example');
    expect(resolveSimplePreviewRuntimeUrl(runtimeUrl, { host: '127.0.0.1:5177', forwardedHost: 'shell.example' }, both))
      .toBe('https://preview.example');
    for (const host of ['127.0.0.1:5177', 'localhost:5177', '[::1]:5177', undefined]) {
      expect(resolveSimplePreviewRuntimeUrl(runtimeUrl, { host }, both)).toBe(runtimeUrl);
    }
    expect(resolveSimplePreviewRuntimeUrl(runtimeUrl, { host: 'shell.example' }, {
      INTERPRETER_SIMPLE_PREVIEW_PROXY_PORT: '5178',
    })).toBe(runtimeUrl);
    expect(resolveSimplePreviewRuntimeUrl(runtimeUrl, { host: 'shell.example' }, {
      INTERPRETER_SIMPLE_PREVIEW_PUBLIC_ORIGIN: 'https://preview.example',
    })).toBe(runtimeUrl);
    expect(resolveSimplePreviewRuntimeUrl(null, { host: 'shell.example' }, both)).toBeNull();
  });

  test('preserves the path and query the runtime URL carried', () => {
    expect(resolveSimplePreviewRuntimeUrl(`${runtimeUrl}/app?windowSessionKey=ws_1#top`, { host: 'shell.example' }, both))
      .toBe('https://preview.example/app?windowSessionKey=ws_1#top');
  });
});

describe('sidecar local origin', () => {
  test('is derived from the listening address, not from a request', () => {
    setServerPort(5177);
    expect(getServerLocalOrigin()).toBe('http://127.0.0.1:5177');
    setServerHost('0.0.0.0');
    expect(getServerLocalOrigin()).toBe('http://127.0.0.1:5177');
    setServerHost('::');
    expect(getServerLocalOrigin()).toBe('http://[::1]:5177');
    setServerHost('10.0.0.5');
    expect(getServerLocalOrigin()).toBe('http://10.0.0.5:5177');
  });
});
