import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import type { PhoneCommand, PhoneStatus } from '../../shared/types/primaryPhone';
import { DEVICE_SESSION_SECONDS, parseDeviceGatewayPublicOrigin } from './deviceGateway';
import { DeviceRegistry, type DeviceSummary } from './deviceRegistry';
import { phonePage, phonePairPage, phonePairScript, phoneScript } from './primaryPage';

const COOKIE = '__Host-interpreter_primary_session';
const COOKIE_OPTIONS = '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=';
export type PrimaryBinding = { workspace: string; threadId: string; project: string };
export type PrimarySnapshot = {
  messages: { role: 'user' | 'assistant'; text: string }[];
  running: boolean;
};
const actions = ['state-get', 'state-set', 'state-update'] as const;
type InterfaceAction = typeof actions[number];
export type PrimarySource = {
  state?(binding: PrimaryBinding, action: InterfaceAction, value: unknown, key: unknown,
    check: () => Promise<void>, expected: unknown): Promise<unknown>;
  binding(): Promise<PrimaryBinding | null>;
  snapshot(binding: PrimaryBinding): Promise<PrimarySnapshot>;
  subscribe(threadId: string, changed: () => void): () => void;
  submit(binding: PrimaryBinding, text: string, id: string, check: () => Promise<void>): Promise<void>;
  preview?: { origin: string; ticket(binding: PrimaryBinding, deviceId: string): Promise<string | null> };
};

class Refusal extends Error {
  constructor(readonly status: number) { super('Primary connection unavailable'); }
}

function credential(req: IncomingMessage) {
  const values = (req.headers.cookie ?? '').split(';').map(s => s.trim()).filter(s => s.startsWith(COOKIE + '='));
  return values.length === 1 ? values[0].slice(COOKIE.length + 1) : null;
}

async function body(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new Refusal(403);
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw new Refusal(413);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* never echo request data */ }
  throw new Refusal(403);
}

async function field(req: IncomingMessage, key: string) {
  const value = await body(req, 32_768);
  if (Object.keys(value).length !== 1 || typeof value[key] !== 'string') throw new Refusal(403);
  return value[key];
}

// A separate listener and registry by design. There is no upstream, general
// session, caller-supplied target, redirect destination or catch-all route.
export class PrimaryGateway {
  private streams = new Map<ServerResponse, string>();
  private readonly unsubscribe: () => void;
  constructor(
    private readonly origin: string,
    private readonly registry: DeviceRegistry,
    private readonly source: PrimarySource,
  ) {
    const preview = source.preview?.origin;
    if (parseDeviceGatewayPublicOrigin(origin) !== origin ||
        (preview && (parseDeviceGatewayPublicOrigin(preview) !== preview ||
          new URL(preview).hostname === new URL(origin).hostname))) throw new Refusal(503);
    this.unsubscribe = registry.onRevoke(id => {
      for (const [stream, owner] of this.streams) if (owner === id) stream.end();
    });
  }

  private label(binding: PrimaryBinding) {
    return createHash('sha256').update(JSON.stringify([this.origin, binding.workspace,
      binding.threadId, binding.project])).digest('hex');
  }

  async manage(command: PhoneCommand): Promise<PhoneStatus> {
    if (command.action === 'hide') this.registry.cancelPairingCode(command.id);
    if (command.action === 'revoke') await this.registry.revoke(command.id);
    const phones = (await this.registry.list()).map(({ id, createdAt, lastSeenAt }) => ({ id, createdAt, lastSeenAt }));
    const binding = await this.source.binding();
    if (!binding) return { state: 'noPrimary', phones };
    if (command.action !== 'reveal') return { state: 'ready', phones };
    const { id, code, expiresAt } = this.registry.createPairingCode({ label: this.label(binding) });
    try {
      const url = this.origin + '/primary/pair#code=' + code;
      const image = await QRCode.toDataURL([{ data: Buffer.from(url, 'utf8'), mode: 'byte' }], { width: 320, margin: 4, errorCorrectionLevel: 'M' });
      return { state: 'ready', phones, invitation: { id, url, image, expiresAt } };
    } catch {
      this.registry.cancelPairingCode(id);
      throw new Refusal(503);
    }
  }

  async authorize(device: DeviceSummary | null) {
    return (await this.authorizeSession(device)).binding;
  }

  async authorizeSession(device: DeviceSummary | null) {
    if (!device) throw new Refusal(401);
    const expiresAt = Date.parse(device.createdAt) + DEVICE_SESSION_SECONDS * 1000;
    if (!(expiresAt > Date.now())) throw new Refusal(401);
    const binding = await this.source.binding();
    if (!binding || this.label(binding) !== device.label) throw new Refusal(409);
    if (!(await this.registry.get(device.id)) || !(expiresAt > Date.now())) throw new Refusal(401);
    return { binding, expiresAt };
  }

  private async route(req: IncomingMessage, res: ServerResponse) {
    const path = req.url;
    const method = req.method;
    const site = req.headers['sec-fetch-site'];
    const entry = method === 'GET' && path === '/primary/pair';
    const origin = req.headers.origin;
    if ((origin && origin !== this.origin) || (method !== 'GET' && origin !== this.origin) ||
        ((site === 'same-site' || site === 'cross-site') && !(entry &&
          req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document'))) throw new Refusal(403);

    const send = (text: string, type = 'text/html') => {
      res.setHeader('Content-Type', type + '; charset=utf-8');
      res.end(text);
    };
    if (entry) return send(phonePairPage);
    if (method === 'GET' && path === '/primary/pair.js') return send(phonePairScript, 'text/javascript');
    if (method === 'POST' && path === '/primary/claim') {
      if (this.registry.isClaimRateLimited()) throw new Refusal(429);
      const code = await field(req, 'code');
      if (!/^[a-zA-Z0-9_-]{24}$/.test(code)) throw new Refusal(401);
      const claim = await this.registry.claim(code);
      if (!claim) throw new Refusal(401);
      try { await this.authorize(claim.device); }
      catch (error) { await this.registry.revoke(claim.device.id); throw error; }
      res.setHeader('Set-Cookie', COOKIE + '=' + claim.credential + COOKIE_OPTIONS + DEVICE_SESSION_SECONDS);
      res.writeHead(204).end();
      return;
    }
    const device = await this.registry.authenticate(credential(req));
    if (!device) throw new Refusal(401);
    if (method === 'DELETE' && path === '/primary/session') {
      await this.registry.revoke(device.id);
      res.setHeader('Set-Cookie', COOKIE + '=' + COOKIE_OPTIONS + '0');
      res.writeHead(204).end();
      return;
    }
    const binding = await this.authorize(device);
    if (method === 'GET' && path === '/primary/') {
      if (this.source.preview) {
        res.setHeader('X-Interpreter-Primary-Preview-Subject', Buffer.from(device.id, 'utf8').toString('base64url'));
      }
      return send(phonePage);
    }
    if (method === 'GET' && path === '/primary/app.js') return send(phoneScript, 'text/javascript');
    if (method === 'GET' && path === '/primary/events') return this.stream(res, device, binding);
    if (method === 'POST' && path?.startsWith('/primary/interface/')) {
      const action = actions.find(name => path === '/primary/interface/' + name);
      if (!action || !this.source.preview || !this.source.state) throw new Refusal(403);
      const input = await body(req, 1_049_600);
      const expected = action === 'state-get' ? [] : action === 'state-update' ? ['key', 'value', 'expected'] : ['value', 'expected'];
      if (Object.keys(input).length !== expected.length ||
          !expected.every(key => Object.prototype.hasOwnProperty.call(input, key))) throw new Refusal(403);
      const check = async () => { await this.authorize(device); };
      await check();
      const result = await this.source.state(binding, action, input.value, input.key, check, input.expected);
      await check();
      return send(JSON.stringify({ value: result }), 'application/json');
    }
    if (method === 'POST' && path === '/primary/message') {
      const text = (await field(req, 'text')).trim();
      if (!text || text.length > 8000) throw new Refusal(403);
      const check = async () => { await this.authorize(device); };
      await check();
      await this.source.submit(binding, text, randomUUID(), check);
      res.writeHead(202).end();
      return;
    }
    throw new Refusal(403);
  }

  private stream(res: ServerResponse, device: DeviceSummary, binding: PrimaryBinding) {
    if (this.streams.size >= 32) throw new Refusal(429);
    this.streams.set(res, device.id);
    let reading = false, dirty = false, preview: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop = () => {};
    const closed = () => res.destroyed || res.writableEnded;
    const refresh = () => {
      if (closed()) return;
      dirty = true;
      if (reading || timer) return;
      timer = setTimeout(async () => {
        timer = undefined;
        reading = true;
        dirty = false;
        try {
          await this.authorize(device);
          const snapshot = await this.source.snapshot(binding);
          if (!preview && this.source.preview) {
            preview = await this.source.preview.ticket(binding, device.id);
            if (preview && new URL(preview).origin !== this.source.preview.origin) throw new Refusal(403);
          }
          await this.authorize(device);
          if (!closed()) {
            if (res.writableNeedDrain) res.end();
            else res.write('data: ' + JSON.stringify({ ...snapshot, preview }) + '\n\n');
          }
        } catch { res.end(); }
        finally { reading = false; if (dirty) refresh(); }
      }, 100);
    };
    const heartbeat = setInterval(() => {
      void this.authorize(device).then(() => {
        if (!closed() && !res.write(': connected\n\n')) res.end();
        if (!preview && this.source.preview) refresh();
      }).catch(() => res.end());
    }, 15_000);
    res.once('close', () => {
      this.streams.delete(res);
      clearInterval(heartbeat);
      clearTimeout(timer);
      stop();
    });
    stop = this.source.subscribe(binding.threadId, refresh);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    refresh();
  }

  async listen(port: number) {
    const server = http.createServer({requestTimeout: 15_000}, (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; frame-src " + (this.source.preview?.origin ?? "'none'"));
      void this.route(req, res).catch(error => {
        req.resume();
        if (!res.headersSent) res.writeHead(error instanceof Refusal ? error.status : 503);
        res.end();
      });
    });
    server.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Refusal(503);
    return {
      port: address.port,
      close: () => {
        this.unsubscribe();
        for (const stream of this.streams.keys()) stream.end();
        return new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
      },
    };
  }
}
