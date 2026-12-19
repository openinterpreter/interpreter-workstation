import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CodexService, type CodexClient } from '../../src/lib/codex/service';
import { THREAD_INPUT_SOURCE, WakeSources, type WakeNative } from './wakeSources';
import { inspectThread } from './wakeSourcesRuntime';

function gate() {
  let done!: () => void;
  const wait = new Promise<void>(resolve => { done = resolve; });
  return { done, wait };
}

const thread = 'private-thread';
const manual = { intervalMs: 0, followUpMs: 0, retryMs: 0 };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

// Keep the real inspection, shell race, pagination and scheduler.
async function withClock(run: (advance: (ms: number, fire?: boolean) => void, log: Record<string, unknown>[]) => Promise<void>) {
  let now = 1_000_000;
  const log: Record<string, unknown>[] = [];
  const timers = new Map<number, { at: number; fn: () => void }>();
  let token = 0;
  const warn = console.warn, set = globalThis.setTimeout, clear = globalThis.clearTimeout;
  const original = Object.getOwnPropertyDescriptor(performance, 'now');
  try {
    Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      timers.set(++token, { at: now + ms, fn });
      return token;
    }) as unknown as typeof set;
    globalThis.clearTimeout = ((id: number) => { timers.delete(id); }) as unknown as typeof clear;
    console.warn = (tag, line) => {
      if (tag === '[Wake inspection]') log.push(JSON.parse(line));
    };
    await run((ms, fire = true) => {
      now += ms;
      if (!fire) return;
      for (const [id, { at, fn }] of timers) if (at <= now) { timers.delete(id); fn(); }
    }, log);
    expect(timers.size).toBe(0);
    expect(JSON.stringify(log)).not.toContain('private');
    for (const row of log) expect(Object.keys(row).sort()).toEqual(
      ['deferred', 'elapsedMs', 'event', 'joins', 'pages', 'shellMs', 'stage', 'stageMs', 'timeouts']);
  } finally {
    console.warn = warn;
    globalThis.setTimeout = set;
    globalThis.clearTimeout = clear;
    if (original) Object.defineProperty(performance, 'now', original);
    else Reflect.deleteProperty(performance, 'now');
  }
}

function adapter(read: () => Promise<unknown>, page: () => Promise<unknown>, send: () => Promise<string>): WakeNative {
  const service = new CodexService({ subscribe: () => () => {}, onDisconnect: () => () => {},
    threadRead: read, threadTurnsList: page } as unknown as CodexClient);
  return { inspect: (id, since, check, step) => inspectThread(id, since, service, check, step),
    start: send, steer: send };
}

for (const winner of ['page-check', 'timers', 'transport'] as const) {
  test('one deadline outcome per covered waiter: ' + winner, () => withClock(async (advance, log) => {
    advance(120_000);
    const entered = gate(), release = gate();
    const transport = new Error('Native inspect timeout'); // Same message, not our deadline.
    let pages = 0, sends = 0;
    const wake = new WakeSources(adapter(async () => ({ thread: { id: thread } }), async () => {
      pages++;
      entered.done();
      await release.wait;
      if (winner === 'transport') throw transport;
      return { data: [{ id: 'private-turn', itemsView: 'full', items: [] }], nextCursor: 'private-next' };
    }, async () => { sends++; return 'unexpected'; }), os.tmpdir(), 30_000, manual);
    const first = wake['inspectWithDeadline'](thread);
    await entered.wait;
    const outcomes = Promise.allSettled([first, wake['inspectWithDeadline'](thread)]);
    advance(30_000, winner === 'timers');
    if (winner === 'timers') {
      await outcomes;
      expect(wake['nativeInspections'].size).toBe(1);
    }
    release.done();
    for (const result of await outcomes) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') {
        expect(result.reason.message).toBe('Native inspect timeout');
        if (winner === 'transport') expect(result.reason).toBe(transport);
      }
    }
    await flush();
    expect([pages, sends, wake['nativeInspections'].size]).toEqual([1, 0, 0]);
    expect(log.filter(row => row.event === 'settled')).toHaveLength(1);
    expect(log[log.length - 1]).toMatchObject({
      event: winner === 'page-check' ? 'waiters-drained' : 'settled',
      timeouts: winner === 'transport' ? 0 : 2, pages: 1, joins: 1,
    });
  }));
}

test('completed adapter does not admit a result past the shared deadline', () =>
  withClock(async (advance, log) => {
    advance(120_000);
    const raw = gate();
    let reads = 0;
    const wake = new WakeSources({
      async inspect() { reads++; await raw.wait; return { messages: [] }; },
      async start() { throw Error(); }, async steer() { throw Error(); },
    }, os.tmpdir(), 30_000, manual);
    const results = Promise.allSettled([wake['inspectWithDeadline'](thread), wake['inspectWithDeadline'](thread)]);
    advance(30_001, false);
    raw.done();
    expect((await results).map(v => v.status)).toEqual(['rejected', 'rejected']);
    expect([reads, wake['nativeInspections'].size]).toEqual([1, 0]);
    expect(log[log.length - 1]).toMatchObject({ event: 'waiters-drained', timeouts: 2, joins: 1 });
  }));

for (const failure of [false, true]) {
  test('shell timeout is not raw settlement; late rejection=' + failure, () => withClock(async (advance, log) => {
    const raw = gate();
    let calls = 0, pages = 0;
    const wake = new WakeSources(adapter(async () => {
      calls++;
      await raw.wait;
      if (failure) throw Error('private-transport');
      return { thread: { id: thread } };
    }, async () => { pages++; }, async () => { throw Error(); }), os.tmpdir(), 30_000, manual);
    const pending = wake['inspectWithDeadline'](thread);
    advance(10_000);
    await expect(pending).rejects.toThrow('Native thread read timed out');
    expect(log.map(x => x.event)).toEqual(['shell-timeout']);
    expect(log[0]).toMatchObject({ stage: 'shell', elapsedMs: 10_000, pages: 0 });
    expect(wake['nativeInspections'].size).toBe(0); // The service deadline ends the wrapper.
    advance(900);
    raw.done();
    await flush();
    expect(log[1]).toMatchObject({ event: failure ? 'shell-late-error' : 'shell-late-ok', elapsedMs: 10_900 });
    expect([calls, pages]).toEqual([1, 0]);
  }));
}

test('43 waits share one blocked page and deadline, scheduler deferrals are not joins', () =>
  withClock(async (advance, log) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'inspection-'));
    const file = path.join(root, 'wake-sources.json');
    const entered = gate(), raw = gate();
    let shells = 0, pages = 0, sends = 0;
    const wake = new WakeSources(adapter(async () => {
      shells++;
      advance(7);
      return { thread: { id: thread } };
    }, async () => {
      if (++pages === 1) { entered.done(); await raw.wait; }
      return { data: [{ id: 'private-turn', itemsView: 'full', items: [] }],
        nextCursor: pages === 1 ? 'private-cursor' : null };
    }, async () => { sends++; return 'unexpected'; }), root, 30_000, manual);
    const timestamp = new Date().toISOString();
    const input = { threadId: thread, sourceId: THREAD_INPUT_SOURCE, createdAt: timestamp, message: 'private-message' };
    const events = [
      { ...input, eventId: 'head', status: 'offered', offeredAt: timestamp, admissionPending: true, offerAttempts: 1 },
      { ...input, eventId: 'peer', status: 'pending' },
    ];
    try {
      await writeFile(file, JSON.stringify({ sources: [], events }));
      await wake.initialize();
      const first = wake.tick();
      await entered.wait;
      const entry = wake['nativeInspections'].get(thread)!;
      await expect(wake['inspectWithDeadline'](thread, entry.since, true)).rejects.toThrow('busy');
      await expect(wake['inspectWithDeadline'](thread)).rejects.toThrow('busy');
      advance(29_993);
      await first;
      for (let i = 0; i < 42; i++) {
        const join = wake['inspectWithDeadline'](thread, entry.since);
        advance(0);
        await expect(join).rejects.toThrow('timeout');
      }
      for (let i = 0; i < 43; i++) await wake.tick();
      expect([shells, pages, sends]).toEqual([1, 1, 0]);
      expect(wake['nativeInspections'].get(thread)).toBe(entry);
      expect(log[0]).toMatchObject({ event: 'timeouts', stage: 'page', pages: 1, shellMs: 7,
        stageMs: 29_993, elapsedMs: 30_000 });
      expect(log.some(x => x.event === 'joins')).toBe(true);
      expect(log.some(x => x.event === 'deferred')).toBe(true);
      expect(log.some(x => x.event === 'settled')).toBe(false);
      advance(50_000);
      raw.done();
      await flush();
      expect(log[log.length - 1]).toMatchObject({ event: 'settled', pages: 1, elapsedMs: 80_000,
        joins: 42, deferred: 43, timeouts: 43 });
      expect(log.length).toBeLessThanOrEqual(7);
      expect(wake['nativeInspections'].size).toBe(0);
      expect([shells, pages, sends]).toEqual([1, 1, 0]); // No page two, replay or automatic replacement.
      const lines = log.length;
      await wake.tick();
      expect([shells, pages, sends]).toEqual([2, 2, 0]);
      expect(log.length).toBe(lines);
      expect(JSON.parse(await readFile(file, 'utf8')).events).toEqual(events);
    } finally {
      raw.done();
      await wake.stop();
      await rm(root, { recursive: true, force: true });
    }
  }));

test('a second page that rejects late keeps its owner; suppression does not affect cleanup', () =>
  withClock(async (advance, log) => {
    advance(120_000);
    const entered = gate(), raw = gate();
    let calls = 0;
    const wake = new WakeSources(adapter(async () => ({ thread: { id: thread } }), async () => {
      if (++calls === 1) {
        advance(80);
        return { data: [{ id: 'private-turn', itemsView: 'full', items: [] }], nextCursor: 'private-cursor' };
      }
      entered.done();
      await raw.wait;
      throw Error('private-transport');
    }, async () => { throw Error(); }), os.tmpdir(), 30_000, manual);
    const wait = wake['inspectWithDeadline'](thread);
    await entered.wait;
    advance(29_920);
    await expect(wait).rejects.toThrow('timeout');
    expect(log[0]).toMatchObject({ stage: 'page', pages: 2, stageMs: 29_920 });
    expect(wake['nativeInspections'].size).toBe(1);
    advance(12);
    raw.done();
    await flush();
    expect(log[1]).toMatchObject({ event: 'settled', pages: 2, elapsedMs: 30_012 });
    expect(wake['nativeInspections'].size).toBe(0);
    expect(calls).toBe(2);

    const batch = gate();
    const stalled = new WakeSources(adapter(async () => {
      await batch.wait;
      return { thread: { id: thread } };
    }, async () => { throw Error(); }, async () => { throw Error(); }), os.tmpdir(), 30_000, manual);
    const waits = Array.from({ length: 30 }, (_, i) => stalled['inspectWithDeadline'](thread + i));
    advance(10_000);
    expect((await Promise.allSettled(waits)).every(x => x.status === 'rejected')).toBe(true);
    batch.done();
    await flush();
    expect(log.length).toBe(24);
    expect(stalled['nativeInspections'].size).toBe(0);
  }));
