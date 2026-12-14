// Local-only paired UI fixture. Native history/config are synthetic; the gateway,
// preview exchange, scoped bridge, React state hook and file CAS are production.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { build } from 'esbuild';
import { DeviceRegistry } from '../../server/deviceConnections/deviceRegistry';
import { nativeSource, phoneBinding, phonePersistence } from '../../server/deviceConnections/primaryDesktop';
import { PrimaryGateway } from '../../server/deviceConnections/primaryGateway';
import type { AppConfig } from '../../server/configStore';
import { getSimplePrimaryThread, openConversation } from '../../server/handlers/simplePrimaryThread';
import { seedSimpleApp, readSimpleAppState, writeSimpleAppState, updateSimpleAppState } from '../../server/handlers/simpleApp';
import { simplePreviewCookieScope } from '../../server/handlers/simpleProjectRuntime';
import { SIMPLE_INTERFACE_RUNTIME_MODULE } from '../../server/simpleInterfaceRuntime';
import { createPrimaryPreviewTicket, startSimplePreviewProxy, withSimplePreviewTicket } from '../../server/utils/simplePreviewProxy';
import { createPrimaryPreviewLease, type PrimaryPreviewLease } from '../../server/utils/primaryPreviewLease';
import { readQr } from './primaryQr';
import { PrimarySequence } from './primarySession';

function requireFixture(ok: unknown): asserts ok {
  if (!ok) throw Error('Synthetic Primary precondition failed');
}

type Pair = 'A' | 'B';
type Cleanup = Array<() => Promise<void>>;
type TLS = { key: Buffer; cert: Buffer };

async function listen(server: http.Server | https.Server, port: number, cleanup: Cleanup) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  cleanup.push(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  requireFixture(address && typeof address === 'object');
  return address.port;
}

async function ingress(origin: URL, tls: TLS, upstream: number, cleanup: Cleanup, claimed?: () => void) {
  const server = https.createServer(tls, (req, res) => {
    if (req.headers.host !== origin.host || !req.url?.startsWith('/') || req.url.startsWith('//')) {
      req.resume();
      res.writeHead(403).end();
      return;
    }
    const proxy = http.request({
      hostname: '127.0.0.1', port: upstream, path: req.url, method: req.method,
      headers: req.headers, agent: false,
    }, response => {
      if (req.method === 'POST' && req.url === '/primary/claim' && response.statusCode === 204) claimed?.();
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    proxy.on('error', () => res.destroy());
    res.on('close', () => proxy.destroy());
    req.on('error', () => proxy.destroy());
    req.pipe(proxy);
  });
  await listen(server, Number(origin.port), cleanup);
}

// The UI never receives a session token or invitation. It calls only the
// same state-only bridge as a generated interface. Synced is read, never set.
async function runner(pair: Pair, cleanup: Cleanup, lease: PrimaryPreviewLease) {
  const result = await build({
    stdin: { resolveDir: process.cwd(), loader: 'jsx', contents: SIMPLE_INTERFACE_RUNTIME_MODULE + `
      import { createRoot } from 'react-dom/client';
      function Fixture() {
        const [note, change, ready] = usePersistentState('note', '');
        const [busy, setBusy] = React.useState(false);
        const [failed, fail] = React.useState(false);
        const [confirmed, confirm] = React.useState(false);
        // busy exists only in the instance where the phone edit was tapped.
        React.useEffect(() => {
          if (ready && !busy && note === 'Synced ${pair}') {
            void window.Interpreter.state.get().then(s => confirm(s.observed === true), () => fail(true));
          }
          if (busy && note === 'Synced ${pair}') {
            void window.Interpreter.state.update('observed', true, []).then(() => confirm(true), () => fail(true));
          }
        }, [busy, note, ready]);
        async function edit() {
          setBusy(true);
          try {
            const state = window.Interpreter.state;
            await state.get();
            await state.update('n', 0);
            await state.update('n', 1);
            await state.update('n', 2);
            change('Phone ${pair}');
          } catch { fail(true); }
        }
        return <main style={{textAlign:'center', paddingTop:'18vh', font:'22px system-ui'}}>
          <p>{failed ? 'State refused' : ready && (!note.startsWith('Synced') || confirmed) ? note : 'Loading'}</p>
          {ready && note === 'Ready ${pair}' && <button disabled={busy} onClick={edit}>Edit ${pair}</button>}
          {ready && note === 'Synced A' && <button onClick={() => change('Revoke A')}>Revoke A</button>}
        </main>;
      }
      createRoot(document.getElementById('fixture')).render(<Fixture />);
    ` },
    bundle: true, platform: 'browser', write: false, minify: true, logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  return listen(http.createServer((req, res) => {
    if (req.headers['x-interpreter-preview-challenge'] === lease.challenge) {
      res.setHeader('x-interpreter-preview-proof', lease.proof);
    }
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
        '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<style>button{font:inherit;padding:16px}</style><div id="fixture"></div>' +
        '<script src="/__interpreter/bridge.js"></script><script src="/assets/fixture.js"></script>');
    } else if (req.url === '/assets/fixture.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(result.outputFiles[0].contents);
    } else res.writeHead(404).end();
  }), 0, cleanup);
}

async function desktop(pair: Pair, root: string, tls: TLS, cleanup: Cleanup,
  claimed: () => void, sequence: PrimarySequence) {
  const suffix = pair.toLowerCase();
  const shell = new URL('https://shell.pair-' + suffix + '.localhost:' + (pair === 'A' ? 55674 : 55679));
  const preview = new URL('https://preview.pair-' + suffix + '.localhost:' + (Number(shell.port) + 1));
  const workspace = join(root, pair);
  const project = join(workspace, 'Primary');
  const threadId = 'primary-' + pair;
  await mkdir(join(project, '.interpreter'), { recursive: true });
  await writeFile(join(project, '.interpreter/project.json'), JSON.stringify({
    version: 1, name: 'Primary', id: randomUUID(), createdAt: new Date().toISOString(),
  }));
  await seedSimpleApp(project);
  const initial = { note: 'Ready ' + pair, n: 0 };
  await writeSimpleAppState(initial, project, {});
  const config: AppConfig = { agents: {}, advancedMode: true, simpleWorkspacePath: workspace, simpleProjectPath: project,
    simplePrimaryThreads: { [workspace]: threadId },
    primaryProjects: { [JSON.stringify([workspace, threadId])]: project } };
  const forbidden = async (): Promise<never> => { throw Error('Unavailable in fixture'); };
  const deps = {
    workspace: async () => workspace, load: async () => structuredClone(config),
    primary: async () => ({ path: project, metadata: { name: 'Primary' } }),
    save: forbidden, create: forbidden, shell: forbidden, list: () => [], scaffold: forbidden,
  };
  const advanced = () => openConversation({ action: 'primary' }, deps);
  requireFixture((await advanced()).threadId === threadId);
  const items = [{ type: 'agentMessage', text: 'Stream ' + pair }];
  const native = { id: threadId, cwd: workspace, parentThreadId: null, ephemeral: false,
    status: { type: 'active' }, turns: [{ id: 'turn-' + pair, status: 'inProgress', items }] };
  const source = nativeSource(async () => phoneBinding(config), () => ({
    readThread: async id => { requireFixture(id === threadId); return native as never; },
    startExistingThreadTurn: forbidden, steer: forbidden,
  }));
  const listeners = new Set<() => void>();
  let connections = 0;
  source.subscribe = (id, refresh) => {
    requireFixture(id === threadId);
    connections++;
    // Record before returning to the gateway. Do not throw from subscribe:
    // the server must still install its close handler for a rejected run.
    sequence.record(connections === 1 ? `${pair}:open` : `${pair}:restore`);
    listeners.add(refresh);
    return () => listeners.delete(refresh);
  };
  const registry = new DeviceRegistry(phonePersistence(workspace));
  const gateway = new PrimaryGateway(shell.origin, registry, source);
  const signingKey = randomBytes(32).toString('hex');
  const authorize = async (id: string) => gateway.authorizeSession(await registry.get(id)).catch(() => null);
  const lease = createPrimaryPreviewLease();
  const target = { port: await runner(pair, cleanup, lease), cookieScope: simplePreviewCookieScope(project), lease };
  const proxy = await startSimplePreviewProxy({
    port: 0, upstream: () => target, publicOrigin: preview.origin, frameAncestorOrigin: shell.origin,
    access: {
      signingKey, isSubjectActive: async id => !!await authorize(id),
      onRevoke: listener => registry.onRevoke(listener),
      allowProject: async (id, scope) => {
        const session = await authorize(id);
        return scope === target.cookieScope && session?.binding.project === project ? session.expiresAt : null;
      },
    },
  });
  cleanup.push(proxy.close);
  source.preview = { origin: preview.origin, async ticket(binding, id) {
    requireFixture(binding.project === project && binding.threadId === threadId);
    return withSimplePreviewTicket(preview.href, createPrimaryPreviewTicket(id, signingKey, target));
  } };
  let editing: (() => void) | undefined;
  let observed = false;
  let restored = false;
  function assertOriginal() {
    requireFixture(connections === 1 && editing && listeners.has(editing));
  }
  source.state = async (binding, action, value, key, check, expected) => {
    requireFixture(binding.project === project && binding.workspace === workspace && binding.threadId === threadId);
    const atStart = connections;
    await check();
    if (action === 'state-get') {
      const state = await readSimpleAppState(project);
      if (!restored && observed && atStart === 2 && connections === 2 && listeners.size === 1) {
        requireFixture(state.observed === true && state.note === 'Synced ' + pair && state.n === 2);
        requireFixture(sequence.record(`${pair}:restored`));
        restored = true;
        console.info(pair, 'restored interface state on new stream');
      }
      return state;
    }
    requireFixture(action === 'state-update');
    if (key === 'n') {
      requireFixture(!editing && (value === 0 || value === 1 || value === 2));
      return updateSimpleAppState(key, value, project, expected, check);
    }
    if (key === 'observed') {
      requireFixture(!observed && value === true);
      assertOriginal();
      const saved = await readSimpleAppState(project);
      assertOriginal();
      requireFixture(saved.note === 'Synced ' + pair && saved.n === 2);
      const result = await updateSimpleAppState(key, true, project, expected, async () => {
        await check();
        assertOriginal();
      });
      assertOriginal();
      requireFixture(sequence.record(`${pair}:observed`));
      observed = true;
      console.info(pair, 'same mounted interface observed desktop return on original stream');
      return result;
    }
    requireFixture(key === 'note');
    if (pair === 'A' && value === 'Revoke A') {
      requireFixture(restored && connections === 2 && listeners.size === 1);
      await updateSimpleAppState(key, value, project, expected, check);
      const phones = await registry.list();
      requireFixture(phones.length === 1);
      await gateway.manage({ action: 'revoke', id: phones[0].id });
      requireFixture(sequence.record('A:revoked'));
      console.info(pair, 'restored session revoked');
      return { success: true };
    }

    requireFixture(!editing && value === 'Phone ' + pair && connections === 1 && listeners.size === 1);
    editing = [...listeners][0];
    const result = await updateSimpleAppState(key, value, project, expected, check);
    const saved = await readSimpleAppState(project);
    requireFixture(saved.note === value && saved.n === 2);
    const assertRunning = async () => {
      const snapshot = await source.snapshot(binding);
      requireFixture(snapshot.running && snapshot.messages[0]?.text === 'Stream ' + pair &&
        editing && listeners.has(editing) && connections === 1);
    };
    requireFixture(config.advancedMode);
    await assertRunning();
    config.advancedMode = false;
    requireFixture((await getSimplePrimaryThread(deps)).threadId === threadId &&
      phoneBinding(config)?.project === project);
    await assertRunning();
    const stale = await updateSimpleAppState(key, 'Stale', project, [initial.note], check)
      .then(() => false, error => error instanceof Error && error.message === 'Stale interface state');
    requireFixture(stale && (await readSimpleAppState(project)).note === value);
    config.advancedMode = true;
    const reopened = await advanced();
    requireFixture(reopened.threadId === threadId && reopened.path === project && reopened.workspace === workspace);
    await assertRunning();
    await updateSimpleAppState(key, 'Synced ' + pair, project, [value], check);
    assertOriginal();
    items.push({ type: 'agentMessage', text: 'Resumed ' + pair });
    editing();
    console.info(pair, 'running Advanced/Simple/Advanced binding retained; stale refused; desktop CAS committed');
    return result;
  };

  const listener = await gateway.listen(0);
  cleanup.push(listener.close);
  await ingress(preview, tls, proxy.port, cleanup);
  await ingress(shell, tls, listener.port, cleanup, claimed);
  return {
    async invite() {
      const { invitation } = await gateway.manage({ action: 'reveal' });
      requireFixture(invitation);
      const decoded = readQr(invitation.image);
      requireFixture(decoded === invitation.url);
      return pair === 'B' ? decoded : invitation.url;
    },
  };
}

export async function startFixture(root: string, tls: TLS, deliver: (input: string) => void, cleanup: Cleanup) {
  const sequence = new PrimarySequence();
  const b = await desktop('B', root, tls, cleanup, () => deliver(''), sequence);
  let next = await b.invite();
  const a = await desktop('A', root, tls, cleanup, () => {
    if (!next) return;
    console.info('B decoded QR selected after A claim');
    deliver(next);
    next = '';
  }, sequence);
  deliver(await a.invite());
  return () => sequence.complete();
}
