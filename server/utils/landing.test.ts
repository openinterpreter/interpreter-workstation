import { expect, test } from 'bun:test';
import { spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CodexAppServerClient, StdioJsonRpcTransport, type JsonRpcTransport } from '../../src/lib/codex/app-server-client';
import { parseCliOptions } from '../standaloneOptions';
import { THREAD_INPUT_SOURCE, WakeSources, type WakeNative } from './wakeSources';
import { runLanding } from './landing';

type Channel = Parameters<typeof runLanding>[0];
const tuple = { runtimeInstanceId: '7e2ac649-d390-4c71-b461-2c55b32eb997', initializedOwnerGeneration: 0,
  wakeReceiptFormat: 1 as const, profileId: 'fixture', profileVersion: '1.0.0', profileSha256: '1'.repeat(64) };

test.skipIf(process.platform !== 'linux')('real fd 3; SIGKILL before release and recover with a new owner', () => {
  const result = spawnSync('python3', ['-I', '-B', 'server/__tests__/landing_socket.py', process.execPath],
    { timeout: 30_000, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('interrupted + released');
}, 35_000);

function supervisor(change = (line: string) => line) {
  const frames: string[] = [];
  let pending: Buffer | undefined;
  let commits = 0;
  const io: Channel = {
    prepare: async () => () => { commits++; },
    observe: () => tuple,
    read(buffer) {
      if (!pending) return undefined;
      const count = pending.copy(buffer, 0, 0, Math.min(7, pending.length));
      pending = pending.subarray(count);
      return count;
    },
    write(frame) {
      const msg = JSON.parse(frame.toString());
      frames.push(msg.type);
      if (msg.type === 'READY') {
        const { nonce, runtimeInstanceId, initializedOwnerGeneration } = msg;
        pending = Buffer.from(change(JSON.stringify({ type: 'RELEASE', nonce, runtimeInstanceId, initializedOwnerGeneration }) + '\n'));
      }
    },
  };
  return { io, frames, commits: () => commits };
}

test('landing is a single explicit persistent mode', () => {
  const args = ['--landing-fd', '3', '--worker-profile', '/fixture'];
  expect(parseCliOptions(args).landingFd).toBe(3);
  for (const more of [['--message', 'test'], ['--home', '/tmp'], ['--landing-fd', '3'], ['--full-access']]) {
    expect(() => parseCliOptions([...args, ...more])).toThrow();
  }
  expect(() => parseCliOptions(['--landing-fd', '3'])).toThrow();
  expect(() => parseCliOptions(['--landing-fd', '4', '--worker-profile', '/fixture'])).toThrow();
});

test('one fragmented exact echo and EOF binds generation zero', async () => {
  const s = supervisor();
  await runLanding(s.io, performance.now() + 1000);
  expect(s.frames).toEqual(['READY', 'ACK']);
  expect(s.commits()).toBe(1);
});
test('EOF, extra bytes, replay, mismatch, prebuffer, reader loss and owner drift never release', async () => {
  for (const change of [() => '', (s: string) => s.slice(0, -1), (s: string) => s + '\0',
    (s: string) => s + s, (s: string) => s.replace('nonce":"', 'nonce":"x'),
    (s: string) => s.replace(':0}', ':1}')]) {
    const s = supervisor(change);
    await expect(runLanding(s.io, performance.now() + 1000)).rejects.toThrow();
    expect(s.frames).toEqual(['READY']);
    expect(s.commits()).toBe(0);
  }
  for (const drift of [{ initializedOwnerGeneration: 1 }, { wakeReceiptFormat: null },
    { runtimeInstanceId: 'replacement' }, { initializedOwnerGeneration: null }, { profileSha256: '2'.repeat(64) }]) {
    const s = supervisor();
    s.io.observe = () => s.frames.length ? { ...tuple, ...drift } : tuple;
    await expect(runLanding(s.io, performance.now() + 1000)).rejects.toThrow();
    expect(s.commits()).toBe(0);
  }
  const s = supervisor();
  s.io.read = () => 1;
  await expect(runLanding(s.io, performance.now() + 1000)).rejects.toThrow();
  expect(s.frames).toEqual([]);
});
test('deadline covers setup and partial release; late completion has no authority', async () => {
  for (const pending of [false, true]) {
    const s = supervisor();
    let finish = () => {};
    let aborted = false;
    const original = s.io.prepare;
    s.io.prepare = async signal => {
      signal.addEventListener('abort', () => { aborted = true; });
      if (pending) await new Promise<void>(resolve => { finish = resolve; });
      return original(signal);
    };
    const read = s.io.read;
    s.io.read = buf => read(buf) || undefined;
    await expect(runLanding(s.io, performance.now() + 60)).rejects.toThrow();
    finish();
    await Bun.sleep(30);
    expect(aborted).toBe(true);
    expect(s.frames).toEqual(pending ? [] : ['READY']);
    expect(s.commits()).toBe(0);
  }
});

test('initialize-only owner validates response, retires late RPC and never logs in or reconnects', async () => {
  for (const mode of ['valid', 'late', 'malformed', 'disconnect']) {
    const calls: string[] = [];
    let deliver = (_line: string) => {};
    let close = () => {};
    let stops = 0;
    const controller = new AbortController();
    const transport: JsonRpcTransport = {
      start: async () => {},
      onMessage(fn) { deliver = fn; },
      onClose(fn) { close = fn; },
      stop() { stops++; },
      send(line, written) {
        const { id, method } = JSON.parse(line);
        calls.push(method);
        written?.();
        if (method !== 'initialize') return;
        const result = { userAgent: 'test', codexHome: '/fixture', platformOs: 'linux', platformFamily: 'unix' };
        if (mode === 'late') controller.abort();
        queueMicrotask(() => deliver(JSON.stringify({ id, result: mode === 'malformed' ? {} : result })));
      },
    };
    const owner = new CodexAppServerClient(transport);
    const init = owner.initializeForLanding(controller.signal);
    if (mode === 'late' || mode === 'malformed') {
      await expect(init).rejects.toThrow();
      expect(stops).toBe(1);
      expect(calls).toEqual(['initialize']);
      expect(owner.connectedRuntimeGeneration()).toBeUndefined();
    } else {
      const activate = await init;
      expect(calls).toEqual(['initialize', 'initialized']);
      expect(owner.connectedRuntimeGeneration()).toBe(0);
      if (mode === 'disconnect') {
        close();
        expect(owner.connectedRuntimeGeneration()).toBeUndefined();
      } else {
        activate();
        controller.abort();
        expect(stops).toBe(0);
      }
    }
  }
});

test('stdio loss before release refuses activation even when child close is withheld', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'landing-pipe-'));
  try {
    for (const failure of ['write', 'stdin', 'stdout', 'exit', 'ok']) {
      const calls: string[] = [];
      const stdout = new PassThrough();
      const broken = Object.assign(Error('fixture pipe'), { code: 'EPIPE' });
      let written = false;
      let stops = 0;
      let activated = false;
      const stdin = new Writable({
        write(chunk, _encoding, done) {
          const { id, method } = JSON.parse(chunk.toString());
          calls.push(method);
          if (method === 'initialize') {
            const result = { userAgent: 'test', codexHome: '/fixture', platformOs: 'linux', platformFamily: 'unix' };
            stdout.write(JSON.stringify({ id, result }) + '\n');
            done();
          } else setImmediate(() => {
            written = true;
            done(failure === 'write' ? broken : undefined);
          });
        },
      });
      const child = Object.assign(new EventEmitter(), {
        stdin, stdout, stderr: new PassThrough(), kill() { stops++; return true; },
      });
      const transport = new StdioJsonRpcTransport((_cmd, _args, env) => {
        expect(env.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED).toBe('1');
        queueMicrotask(() => child.emit('spawn'));
        return child as unknown as ChildProcessWithoutNullStreams;
      }, home);
      Object.assign(transport, {
        resolveCodexHome: async () => home,
        resolveInterpreterCliBinary: async () => path.join(home, 'inert'),
        installBundledSkills: async () => {},
      });
      const owner = new CodexAppServerClient(transport);
      const s = supervisor(line => {
        expect(written).toBe(true);
        if (failure === 'stdin') stdin.emit('error', broken);
        if (failure === 'stdout') stdout.emit('end');
        if (failure === 'exit') child.emit('exit', 1);
        return line;
      });
      s.io.prepare = async signal => {
        const activate = await owner.initializeForLanding(signal);
        return () => { activate(); activated = true; };
      };
      s.io.observe = () => ({ ...tuple, initializedOwnerGeneration: owner.connectedRuntimeGeneration() ?? null });
      try {
        const outcome = runLanding(s.io, performance.now() + 3000);
        if (failure === 'ok') {
          await outcome;
          expect(s.frames).toEqual(['READY', 'ACK']);
          expect(activated).toBe(true);
          owner.shutdown();
        } else {
          await expect(outcome).rejects.toThrow();
          expect(s.frames).toEqual(failure === 'write' ? [] : ['READY']);
          expect(activated).toBe(false);
          expect(owner.connectedRuntimeGeneration()).toBeUndefined();
        }
        expect(stops).toBe(1);
        expect(calls).toEqual(['initialize', 'initialized']);
      } finally { child.emit('close', 0); }
    }
  } finally { await rm(home, { recursive: true, force: true }); }
}, 20_000);

test.skipIf(process.platform !== 'linux')('pre-READY crash leaves a whole owner or none; competing starters cannot both win', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'landing-owner-'));
  const file = path.join(root, 'wake-sources.json');
  const lock = file + '.owner';
  const record = path.join(lock, 'owner.json');
  const pending = { threadId: 't', eventId: 'queued', sourceId: 'thread-input', status: 'pending',
    message: 'queued', createdAt: '2026-01-01T00:00:00.000Z' };
  const initial = JSON.stringify({ events: [pending], sources: [] });
  const refused = async (): Promise<never> => { throw Error('unexpected dispatch'); };
  const fresh = () => new WakeSources({ inspect: refused, start: refused, steer: refused }, root);
  try {
    await writeFile(file, initial);
    for (const fault of ['stage', 'reclaim']) {
      const stale = JSON.stringify({ pid: 99999999, owner: 'prior' });
      if (fault === 'reclaim') {
        await mkdir(lock);
        await writeFile(record, stale);
      }
      const child = spawnSync(process.execPath, ['server/__tests__/landing_owner.fixture.ts', root, fault],
        { timeout: 8000, encoding: 'utf8', env: { HOME: root, INTERPRETER_USER_DATA_DIR: root, NODE_ENV: 'test' } });
      expect(child.signal, child.stderr).toBe('SIGKILL');
      if (fault === 'stage') expect(await Bun.file(record).exists()).toBe(false);
      else expect(await readFile(record, 'utf8')).toEqual(stale);
      expect(await readFile(file, 'utf8')).toBe(initial);
      const contenders = [fresh(), fresh(), fresh()];
      const results = await Promise.allSettled(contenders.map(w => w.initialize('isolated')));
      const owners = contenders.filter((_w, i) => results[i].status === 'fulfilled');
      expect(owners).toHaveLength(1);
      const winner = owners[0];
      const committed = await readFile(record, 'utf8');
      await expect(fresh().initialize('isolated')).rejects.toThrow('Another Workstation');
      expect(await readFile(record, 'utf8')).toEqual(committed);
      expect(winner.list('t').events).toMatchObject([pending]);
      await winner.stop();
      await writeFile(file, initial);
    }
    // An unknown legacy lock is an operator problem, not permission to evict.
    await mkdir(lock);
    await expect(fresh().initialize('isolated')).rejects.toThrow();
    await writeFile(record, '{');
    await expect(fresh().initialize('isolated')).rejects.toThrow();
    expect(await readFile(record, 'utf8')).toEqual('{');
    await writeFile(record, JSON.stringify({ pid: 99999999, owner: 'prior' }));
    await mkdir(lock + '.recovery');
    await expect(fresh().initialize('isolated')).rejects.toThrow('Unresolved legacy');
    expect(await readFile(file, 'utf8')).toBe(initial);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 25_000);

test.skipIf(process.platform !== 'linux')('retirement between owner read and PID check cannot admit a competing first claim', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'landing-retire-'));
  const file = path.join(root, 'wake-sources.json');
  const record = path.join(file + '.owner', 'owner.json');
  await writeFile(file, JSON.stringify({ events: [], sources: [] }));
  const refuse = async (): Promise<never> => { throw Error('unexpected dispatch'); };
  const fresh = () => new WakeSources({ inspect: refuse, start: refuse, steer: refuse }, root);
  const a = Bun.spawn([process.execPath, 'server/__tests__/landing_owner.fixture.ts', root, 'retire'], {
    env: { HOME: root, INTERPRETER_USER_DATA_DIR: root, NODE_ENV: 'test' },
    stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
  });
  const timeout = setTimeout(() => a.kill('SIGKILL'), 8000);
  const b = fresh();
  try {
    const ready = await a.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toBe('READY\n');
    const original = await readFile(record, 'utf8');
    const barrier = b as unknown as { assertOwnerGone(bytes: string): Promise<void> };
    const check = barrier.assertOwnerGone.bind(b);
    let observed = false;
    barrier.assertOwnerGone = async bytes => {
      expect(bytes).toBe(original);
      expect(JSON.parse(bytes).pid).toBe(a.pid);
      a.stdin.write('retire\n');
      await a.stdin.end();
      expect(await a.exited).toBe(0);
      expect(await Bun.file(record).exists()).toBe(false);
      // C sees an empty pathname, but B still owns the publication lock.
      await expect(fresh().initialize('isolated')).rejects.toThrow('Another Workstation');
      expect(await Bun.file(record).exists()).toBe(false);
      observed = true;
      await check(bytes);
    };
    await b.initialize('isolated');
    expect(observed).toBe(true);
    const committed = await readFile(record, 'utf8');
    expect(JSON.parse(committed).pid).toBe(process.pid);
    expect(JSON.parse(committed).owner).not.toBe(JSON.parse(original).owner);
    await expect(fresh().initialize('isolated')).rejects.toThrow('Another Workstation');
    expect(await readFile(record, 'utf8')).toBe(committed);
  } finally {
    clearTimeout(timeout);
    if (a.exitCode === null) a.kill('SIGKILL');
    await a.exited;
    await b.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test('interrupted isolated compaction keeps pending input and cold dedup for the next compatible owner', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'landing-'));
  const calls: string[] = [];
  const messages: string[] = [];
  const native: WakeNative = {
    inspect: async () => { calls.push('inspect'); return { messages }; },
    start: async (_t, msg) => { calls.push('start:' + msg); messages.push(msg); return 'turn'; },
    steer: async () => { throw Error('unexpected steer'); },
    onGoalInput: async () => { calls.push('goal'); return true; },
  };
  const fresh = () => new WakeSources(native, root, 30_000, { intervalMs: 0, followUpMs: 0 });
  const input = (w: WakeSources, id: string) => w.ingest('t', THREAD_INPUT_SOURCE, id, id);
  let current = fresh();
  try {
    await expect(current.initialize('isolated')).rejects.toThrow();
    current = fresh();
    await current.initialize();
    await input(current, 'old');
    await current.tick();
    await current.tick();
    for (let i = 0; i < 200 && current.find('t', THREAD_INPUT_SOURCE, 'old')?.goalInputPending; i++) {
      await Bun.sleep(5);
    }
    await input(current, 'queued');
    await current.stop();
    const file = path.join(root, 'wake-sources.json');
    const raw = JSON.parse(await readFile(file, 'utf8'));
    expect(raw.events[0]).toMatchObject({ eventId: 'old', status: 'admitted', goalInputPending: false });
    raw.events[0].admittedAt = new Date(Date.now() - 10 * 86400_000).toISOString();
    await writeFile(file, JSON.stringify(raw));
    calls.length = 0;

    for (const interrupted of [true, false]) {
      current = fresh();
      const s = supervisor(line => interrupted ? '' : line);
      s.io.prepare = async () => {
        await current.initialize('isolated');
        return () => current.releaseIsolation();
      };
      s.io.observe = () => ({ ...tuple, wakeReceiptFormat: current.receiptFormat() });
      const outcome = runLanding(s.io, performance.now() + 3000);
      if (interrupted) {
        await expect(outcome).rejects.toThrow();
        expect(s.frames).toEqual(['READY']);
        await expect(input(current, 'not-admitted')).rejects.toThrow();
        await current.tick();
        expect(calls).toEqual([]);
        expect(current.list('t').events.map(e => e.eventId)).toEqual(['queued']);
        await current.stop();
      } else {
        await outcome;
        expect(calls).toEqual([]);
        expect(s.frames).toEqual(['READY', 'ACK']);
      }
    }
    await input(current, 'old');
    await current.tick();
    await current.tick();
    await current.stop();
    current = fresh();
    await current.initialize('isolated');
    current.releaseIsolation();
    await input(current, 'queued');
    await input(current, 'old');
    await current.tick();
    expect(calls.filter(c => c.startsWith('start:'))).toHaveLength(1);
    expect(calls.find(c => c.startsWith('start:'))).toContain('queued');
  } finally {
    await current.stop();
    await rm(root, { recursive: true, force: true });
  }
});
