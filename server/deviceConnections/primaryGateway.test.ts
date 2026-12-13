import { expect, test } from 'bun:test';
import { PNG } from 'pngjs';
import QRCode from 'qrcode';
import { DeviceRegistry, type PairedDevice, PAIRING_CODE_TTL_MS } from './deviceRegistry';
import { PrimaryGateway, type PrimarySource } from './primaryGateway';
import { phonePairScript, phoneScript } from './primaryPage';
import { bindSimplePrimaryThread, getSimplePrimaryThread, interfaceOwner, openConversation } from '../handlers/simplePrimaryThread';
import type { AppConfig } from '../configStore';

// Sample actual PNG pixels, not the companion clipboard string. Fixed synthetic
// hosts give a version 5-M byte symbol (two interleaved 43-byte data blocks).
function readQr(dataUrl: string) {
  const png = PNG.sync.read(Buffer.from(dataUrl.split(',')[1], 'base64'));
  const layout = QRCode.create('x', { version: 5 }).modules;
  const black = (i: number, j: number) => {
    const pos = (n: number) => Math.floor((n + 4.5) * png.width / 45);
    return png.data[(pos(i) * png.width + pos(j)) * 4] < 128 ? 1 : 0;
  };
  // M format bits 12:10, XOR the fixed format mask.
  const mask = ((black(8, 2) << 2) | (black(8, 3) << 1) | black(8, 4)) ^ 5;
  const bits: number[] = [];
  let up = true;
  for (let x = 36; x > 0; x -= 2) {
    if (x === 6) x--;
    for (let row = 0; row < 37; row++) {
      const i = up ? 36-row : row;
      for (const j of [x, x-1]) {
        if (layout.isReserved(i,j)) continue;
        const patterns = [(i+j)%2,i%2,j%3,(i+j)%3,(Math.floor(i/2)+Math.floor(j/3))%2,
          (i*j)%2+(i*j)%3, ((i*j)%2+(i*j)%3)%2, ((i*j)%3+(i+j)%2)%2];
        bits.push(black(i,j) ^ Number(patterns[mask] === 0));
      }
    }
    up = !up;
  }
  const words = [0,1].flatMap(k => Array.from({length:43}, (_,n) => bits.slice(16*n+8*k,16*n+8*k+8))).flat();
  const take = (n: number) => parseInt(words.splice(0,n).join(''),2);
  expect(take(4)).toBe(4);
  return String.fromCharCode(...Array.from({length:take(8)},()=>take(8)));
}

// These integration cases encode and sample real PNGs on a shared runner.
// Bound the fixture wall clock separately from all protocol timeouts.
const integrationTimeout = 20_000;

async function desktop(name: string) {
  let now = Date.now();
  let stored: PairedDevice[] = [];
  const origin = 'https://' + name + '.example.invalid';
  const registry = new DeviceRegistry({read:async()=>stored, write:async rows=>{stored=rows;}}, {now:()=>now});
  const target = {threadId:'primary-' + name, workspace:'workspace-' + name, project:'canvas-' + name};
  const actions: string[] = [];
  const listeners = new Set<() => void>();
  let text = 'first';
  const source: PrimarySource = {
    binding: async () => ({...target}),
    snapshot: async binding => ({messages:[{role:'assistant',text:binding.threadId + ':' + text}],running:true}),
    subscribe(_id, fn) {listeners.add(fn); return () => listeners.delete(fn);},
    async submit(binding,message,_id,check) {await check();actions.push(binding.threadId+':'+message);},
  };
  const gateway = new PrimaryGateway(origin,registry,source);
  const listener = await gateway.listen(0);
  const request = (path: string, cookie = '', method = 'GET', body?: object, override = origin) =>
    fetch('http://127.0.0.1:' + listener.port + path, { method, redirect:'manual',
      headers:{ cookie, origin: override, 'content-type':'application/json' }, body:JSON.stringify(body) });
  const claim = (code:string) => request('/primary/claim','','POST',{code});
  async function pair() {
    const invite = (await gateway.manage({action:'reveal'})).invitation!;
    const url = readQr(invite.image);
    expect(url === invite.url).toBe(true);
    expect(url.startsWith(origin + '/primary/pair#code=')).toBe(true);
    const code = new URL(url).hash.slice(6);
    const response = await claim(code);
    expect(response.status).toBe(204);
    const header = response.headers.get('set-cookie')!;
    expect(header.includes('Secure; HttpOnly; SameSite=Lax')).toBe(true);
    expect((await claim(code)).status).toBe(401);
    expect(JSON.stringify(stored).includes(code)).toBe(false);
    const cookie = header.split(';')[0];
    expect(JSON.stringify(stored).includes(cookie.split('.')[1])).toBe(false);
    return cookie;
  }
  return { pair, claim, gateway, source, target, actions, request, close:listener.close,
    advance:()=>{now+=PAIRING_CODE_TTL_MS;}, update:(value:string)=>{text=value;listeners.forEach(fn=>fn());} };
}

test('QR round trip, isolated sessions, exact authenticated reopen and no General deep links',async()=>{
  const a = await desktop('one'), b = await desktop('two');
  try {
    const ca = await a.pair(), cb = await b.pair();
    for (const [host, cookie] of [[a,ca],[b,cb],[a,ca]] as const) {
      const shell = await host.request('/primary/',cookie);
      expect(shell.status).toBe(200);
      expect(shell.headers.get('cache-control')).toBe('no-store');
      expect(shell.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect((await shell.text()).includes('Primary')).toBe(true);
    }
    expect((await a.request('/primary/',cb)).status).toBe(401);
    expect((await b.request('/primary/events',ca)).status).toBe(401);
    for (const path of ['/?surface=workstation','/pair','/api/agent/threads','/primary/?thread=other',
        '/primary/events?thread=other','/primary/interface/other','/api/ipc','/primary/message']) {
      expect((await a.request(path,ca)).status).toBe(403);
    }
    expect((await a.request('/primary/message',ca,'POST',{text:'oops',threadId:'other'})).status).toBe(403);
    expect((await a.request('/primary/message',ca,'POST',{text:'oops'},'https://other.invalid')).status).toBe(403);
    expect((await a.request('/primary/message',ca,'POST',{text:'hello'})).status).toBe(202);
    expect(a.actions).toEqual(['primary-one:hello']);
    expect(b.actions).toEqual([]);
    b.target.project = 'other';
    expect((await b.request('/primary/',cb)).status).toBe(409);
    expect((await b.request('/primary/message',cb,'POST',{text:'oops'})).status).toBe(409);
    expect((await a.request('/primary/session',ca,'DELETE')).status).toBe(204);
    expect((await a.request('/primary/',ca)).status).toBe(401);
    for (const script of [phonePairScript, phoneScript]) {
      expect(script).not.toMatch(/localStorage|sessionStorage|indexedDB|console\./);
      expect(()=>new Function(script)).not.toThrow();
    }
  } finally {await Promise.all([a.close(),b.close()]);}
}, integrationTimeout);

test('Advanced and Simple reopen one Primary while a phone streams; other chat owns a distinct interface', async () => {
  const a = await desktop('one');
  const { workspace, threadId, project } = a.target;
  let stored = { agents: {}, simpleWorkspacePath: workspace, simpleProjectPath: project,
    primaryProjects: { [JSON.stringify([workspace, null])]: project }, advancedMode: true } as AppConfig;
  let creates = 0;
  const interfaces: {path: string; metadata: {name: string}}[] = [];
  const deps = {
    workspace: async () => workspace,
    load: async () => structuredClone(stored),
    save: async (next: AppConfig) => { stored = structuredClone(next); },
    create: async () => { creates++; return threadId; },
    primary: async () => ({path: project, metadata: {name: 'Primary'}}),
    shell: async (id: string) => ({ id, cwd: workspace, ephemeral: false }),
    list: () => interfaces,
    scaffold: async (_workspace: string, name: string) => {
      const item = { path: 'second-interface', metadata: { name } };
      interfaces.push(item);
      return item;
    },
  };
  try {
    const primary = await openConversation({action:'primary'}, deps);
    a.source.binding = async () => {
      const id = (await getSimplePrimaryThread(deps)).threadId;
      return id ? { workspace, threadId: id, project: stored.simpleProjectPath! } : null;
    };
    const cookie = await a.pair();
    expect(stored.advancedMode).toBe(true);
    const reader = (await a.request('/primary/events', cookie)).body!.getReader();
    const next = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await next()).toContain(threadId + ':first');
    stored.advancedMode = false;
    expect((await getSimplePrimaryThread(deps)).threadId).toBe(primary.threadId);
    await bindSimplePrimaryThread({threadId: primary.threadId, expectedThreadId: null}, deps);
    await expect(bindSimplePrimaryThread({threadId:'different-chat', expectedThreadId:null}, deps)).rejects.toThrow();
    a.update('during simple');
    expect(await next()).toContain(threadId + ':during simple');
    stored.advancedMode = true;
    const secondary = { action: 'interface', threadId: 'different-chat' } as const;
    const other = await openConversation(secondary, deps);
    expect(await openConversation(secondary, deps)).toEqual(other);
    expect(await interfaceOwner(primary.path, deps)).toBe(threadId);
    expect(await interfaceOwner(other.path, deps)).toBe(secondary.threadId);
    expect(await openConversation({action:'primary'}, deps)).toEqual(primary);
    expect(creates).toBe(1);
    expect(interfaces).toHaveLength(1);
    a.update('back in advanced');
    expect(await next()).toContain(threadId + ':back in advanced');
    await reader.cancel();
    expect((await a.request('/primary/', cookie)).status).toBe(200);
    const reopened = (await a.request('/primary/events', cookie)).body!.getReader();
    expect(new TextDecoder().decode((await reopened.read()).value)).toContain(threadId + ':back in advanced');
    await reopened.cancel();
    interfaces.length = 0;
    await expect(openConversation(secondary, deps)).rejects.toThrow();
    expect(interfaces).toHaveLength(0);
    expect(stored.simpleProjectPath).toBe(project);
  } finally { await a.close(); }
}, integrationTimeout);

test('stream follows native updates including long text, refuses drift and closes on revocation',async()=>{
  const a = await desktop('one');
  try {
    const cookie = await a.pair();
    const reader = (await a.request('/primary/events',cookie)).body!.getReader();
    const next = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await next()).toContain('primary-one:first');
    a.update('x'.repeat(21000));
    let large = '';
    while (!large.includes('\n\n')) {
      const chunk = await next();
      if (!chunk) break;
      large += chunk;
    }
    expect(large).toContain('x'.repeat(21000));
    a.update('still running');
    expect(await next()).toContain('primary-one:still running');
    const id = (await a.gateway.manage({action:'status'})).phones[0].id;
    await a.gateway.manage({action:'revoke',id});
    expect((await reader.read()).done).toBe(true);
    const replacement = await a.pair();
    const old = (await a.request('/primary/events',replacement)).body!.getReader();
    await old.read();
    a.target.threadId = 'different';
    a.update('not authorized');
    expect((await old.read()).done).toBe(true);
  } finally {await a.close();}
}, integrationTimeout);

test('interface state uses only the paired project; no client routing or other bridge commands', async () => {
  const a = await desktop('one');
  try {
    const cookie = await a.pair();
    const call = (action: string, body = {}) => a.request('/primary/interface/' + action, cookie, 'POST', body);
    expect((await call('state-get')).status).toBe(403);
    const calls: unknown[] = [];
    expect((await a.request('/primary/', cookie)).headers.has('x-interpreter-primary-preview-subject')).toBe(false);
    a.source.preview = { origin: 'https://preview.example.invalid', ticket: async () => null };
    const shell = await a.request('/primary/', cookie);
    expect(shell.headers.get('content-security-policy')?.split('; ').filter(d => d.startsWith('frame-src'))).toEqual(['frame-src https://preview.example.invalid']);
    expect(shell.headers.get('x-interpreter-primary-preview-subject')).toBe(Buffer.from((await a.gateway.manage({action:'status'})).phones[0].id).toString('base64url'));
    expect((await a.request('/primary/pair')).headers.has('x-interpreter-primary-preview-subject')).toBe(false);
    a.source.state = async (binding, action, value, key, check) => {
      await check();
      calls.push([binding.project, action, key, value]);
      return { saved: true };
    };
    for (const action of ['run-agent', 'files-open', 'state-get?project=x', 'ui-state-delete']) {
      expect((await call(action)).status).toBe(403);
    }
    expect((await call('state-get', { project: 'another' })).status).toBe(403);
    expect((await call('state-update', { key: 'color', value: 'blue', threadId: 'other' })).status).toBe(403);
    expect((await call('state-update', { key: 'color', value: 'blue' })).status).toBe(403);
    expect((await call('ui-state-set', { value: {} })).status).toBe(403);
    expect(await (await call('state-update', { key: 'color', value: 'blue', expected: [] })).json()).toEqual({value:{saved:true}});
    expect(calls).toEqual([['canvas-one', 'state-update', 'color', 'blue']]);
    a.target.project = 'another';
    expect((await call('ui-state-set', { value: {} })).status).toBe(409);
    expect(calls).toHaveLength(1);
  } finally { await a.close(); }
}, integrationTimeout);

test('hidden, expired and wrong-workspace invitations never issue a session',async()=>{
  const a = await desktop('one');
  try {
    for (const action of ['hide','expire','switch']) {
      const invite = (await a.gateway.manage({action:'reveal'})).invitation!;
      if (action === 'hide') await a.gateway.manage({action:'hide',id:invite.id});
      if (action === 'expire') a.advance();
      if (action === 'switch') a.target.workspace = 'other';
      const result = await a.claim(new URL(invite.url).hash.slice(6));
      expect(result.status).toBe(action === 'switch' ? 409 : 401);
      expect(result.headers.has('set-cookie')).toBe(false);
    }
    expect((await a.gateway.manage({action:'status'})).phones).toEqual([]);
  } finally {await a.close();}
}, integrationTimeout);
