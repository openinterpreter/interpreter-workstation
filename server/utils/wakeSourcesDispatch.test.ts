import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { THREAD_INPUT_SOURCE, WakeSources, wakeClientId, type WakeEvent, type WakeNative } from './wakeSources';

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

const id = (threadId: string, eventId: string) => wakeClientId({ threadId, sourceId: THREAD_INPUT_SOURCE, eventId });
const put = (w: WakeSources, thread: string, key: string) => w.ingest(thread, THREAD_INPUT_SOURCE, key, key);
const manual = { intervalMs: 0, followUpMs: 0, retryMs: 0 };

for (const phase of ['inspect', 'start', 'steer'] as const) {
  test(`dispatch: B progresses during A ${phase}, including later ticks; A retains FIFO`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'wake-peers-'));
    const entered = gate(), release = gate();
    const sent: string[] = [], landed: string[] = [], durable: boolean[] = [];
    const send = async (op: 'start' | 'steer', thread: string, clientId: string) => {
      const { events }: { events: WakeEvent[] } = JSON.parse(await readFile(path.join(root, 'wake-sources.json'), 'utf8'));
      durable.push(events.some(e => wakeClientId(e) === clientId && e.status === 'offered' && e.admissionPending));
      sent.push(clientId);
      if (op === phase && clientId === id('A', 'A1')) { entered.open(); await release.wait; }
      landed.push(clientId);
      return 'turn-' + thread;
    };
    const native: WakeNative = {
      async inspect(thread) {
        if (thread === 'A' && phase === 'inspect') { entered.open(); await release.wait; }
        const active = (thread === 'A' && phase === 'steer') || landed.includes(id(thread, thread + '1'));
        return { messages: [], clientIds: [...landed], activeTurnId: active ? 'turn-' + thread : undefined };
      },
      start: (thread, _msg, cid) => send('start', thread, cid!),
      steer: (thread, _turn, _msg, cid) => send('steer', thread, cid!),
    };
    const wake = new WakeSources(native, root, 30_000, manual);
    const passes: Promise<void>[] = [];
    try {
      await wake.initialize();
      await put(wake, 'A', 'A1');
      await put(wake, 'B', 'B1');
      passes.push(wake.tick());
      await entered.wait;
      await put(wake, 'A', 'A2');
      await put(wake, 'B', 'B2');
      await put(wake, 'C', 'C1');
      for (let i = 0; i < 6; i++) passes.push(wake.tick());
      expect((await wake.whenSettled('B', THREAD_INPUT_SOURCE, 'B1', 1500))?.status).toBe('admitted');
      passes.push(wake.tick());
      expect((await wake.whenSettled('C', THREAD_INPUT_SOURCE, 'C1', 1500))?.status).toBe('admitted');
      expect(wake.find('A', THREAD_INPUT_SOURCE, 'A2')?.status).toBe('pending');
      release.open();
      await Promise.all(passes);
      await wake.tick();
      for (const t of ['A', 'B']) {
        const expected = [id(t, t + '1'), id(t, t + '2')];
        expect(sent.filter(k => expected.includes(k))).toEqual(expected);
        expect(wake.find(t, THREAD_INPUT_SOURCE, t + '2')?.status).toBe('admitted');
      }
      expect(sent).toHaveLength(5);
      expect(durable).toEqual([true, true, true, true, true]);
    } finally {
      release.open();
      await Promise.allSettled(passes);
      await wake.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('dispatch: four silent sends keep their slots; older deferred peers win each freed slot', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wake-cap-'));
  const ids = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
  const releases = new Map(ids.map(t => [t, gate()]));
  const sent: string[] = [], visible: string[] = [];
  let raw = 0, peak = 0;
  const wake = new WakeSources({
    inspect: async () => ({ messages: [], clientIds: [...visible] }),
    start: async thread => {
      peak = Math.max(peak, ++raw);
      sent.push(thread);
      await releases.get(thread)!.wait;
      raw--;
      return 'late';
    },
    steer: async () => { throw Error('unexpected steer'); },
  }, root, 60, manual);
  try {
    await wake.initialize();
    for (const thread of ids.slice(0, 6)) await put(wake, thread, 'first');
    await wake.tick();
    expect(sent).toEqual(['A', 'B', 'C', 'D']);
    // A positive receipt is actionable, but does not retire the raw send.
    visible.push(id('A', 'first'));
    await put(wake, 'A', 'second');
    await put(wake, 'G', 'first');
    await wake.tick();
    expect(wake.find('A', THREAD_INPUT_SOURCE, 'first')?.status).toBe('admitted');
    expect(wake.find('A', THREAD_INPUT_SOURCE, 'second')?.status).toBe('pending');
    expect(sent).toHaveLength(4);
    for (const [i, owner] of ['A', 'B', 'C'].entries()) {
      releases.get(owner)!.open();
      await new Promise<void>(resolve => setImmediate(resolve));
      await wake.tick();
      expect(sent).toEqual(ids.slice(0, 5 + i));
    }
    expect(peak).toBe(4);
    expect(wake.find('B', THREAD_INPUT_SOURCE, 'first')).toMatchObject({ status: 'offered', admissionPending: true });
  } finally {
    for (const release of releases.values()) release.open();
    await wake.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('dispatch: stalled reads retain capacity; a late result is not a receipt or a new tick', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wake-read-cap-'));
  const held = ['A', 'B', 'C', 'D'];
  const releases = new Map(held.map(t => [t, gate()]));
  const reads: string[] = [], sent: string[] = [];
  const wake = new WakeSources({
    inspect: async thread => {
      const first = !reads.includes(thread);
      reads.push(thread);
      const gate = releases.get(thread);
      if (first && gate) {
        await gate.wait;
        return { messages: [], clientIds: [id(thread, 'first')] };
      }
      return { messages: [], clientIds: [] };
    },
    start: async thread => { sent.push(thread); return 'turn-' + thread; },
    steer: async () => { throw Error('unexpected steer'); },
  }, root, 100, manual);
  try {
    await wake.initialize();
    for (const thread of [...held, 'E']) await put(wake, thread, 'first');
    const now = Date.now();
    await wake.tick(now);
    await wake.tick(now + 70_000);
    expect(reads).toEqual(held);
    expect(sent).toEqual([]);
    expect(wake.find('E', THREAD_INPUT_SOURCE, 'first')?.failure).toBeUndefined();
    releases.get('A')!.open();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(reads).toEqual(held);
    expect(wake.find('A', THREAD_INPUT_SOURCE, 'first')?.status).toBe('pending');
    await wake.tick(now + 71_000);
    expect(reads).toEqual([...held, 'E', 'A']);
    expect(sent).toEqual(['E', 'A']);
  } finally {
    for (const release of releases.values()) release.open();
    await wake.stop();
    await rm(root, { recursive: true, force: true });
  }
});

const beat = () => new Promise<void>(resolve => setImmediate(resolve));

for (const receipt of [false, true]) {
  test(`dispatch: share saturated waits through ${receipt ? 'four sends plus four receipt reads' : 'four reads'}`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'wake-waits-'));
    const owners = ['A', 'B', 'C', 'D'];
    const sends = new Map(owners.map(t => [t, gate()]));
    const reads = new Map(owners.map(t => [t, gate()]));
    const allReading = gate();
    const started: string[] = [];
    let observing = !receipt, outstanding = 0, reading = 0;
    const wake = new WakeSources({
      async inspect(t) {
        const hold = reads.get(t);
        if (observing && hold) {
          outstanding++;
          if (++reading === 4) allReading.open();
          await hold.wait;
          outstanding--;
        }
        return { messages: [], clientIds: [] };
      },
      async start(t) {
        started.push(t);
        const hold = sends.get(t);
        if (hold) { outstanding++; await hold.wait; outstanding--; }
        return 'turn-' + t;
      },
      async steer() { throw Error('unexpected steer'); },
    }, root, 500, manual);
    const calls: Promise<void>[] = [];
    const scheduler = wake as unknown as { ticking: number; waiting: Map<string, unknown> };
    try {
      await wake.initialize();
      for (const t of owners) await put(wake, t, t);
      if (receipt) { await wake.tick(); observing = true; }
      const before = wake.tick();
      calls.push(before);
      await allReading.wait;
      await put(wake, 'E', 'E');
      let returned = 0;
      const counts: number[] = [];
      for (let i = 1; i <= 256; i++) {
        const tick = wake.tick();
        calls.push(tick);
        void tick.then(() => { returned++; });
        await beat();
        if (i === 16 || i === 128 || i === 256) counts.push(scheduler.ticking);
      }
      // Bound real joins, not just a counter. A returned promise can still have
      // one observer per caller. Its work must not return before its owners.
      const unique = new Set(calls.slice(1)).size;
      expect(returned).toBe(0);
      expect(scheduler.waiting.size).toBeLessThanOrEqual(5);
      expect(outstanding).toBe(receipt ? 8 : 4);
      await Promise.all(calls);
      expect(returned).toBe(256);
      expect(scheduler.ticking).toBe(0);
      expect(outstanding).toBe(receipt ? 8 : 4);
      expect(wake.find('E', THREAD_INPUT_SOURCE, 'E')?.status).toBe('pending');
      if (receipt) {
        sends.get('B')!.open();
        await beat(); await wake.tick();
        expect(outstanding).toBe(7);
        expect(started).toEqual(owners);
      }
      reads.get('B')!.open();
      await beat();
      expect(started.includes('E')).toBe(false);
      await wake.tick();
      expect(started).toEqual(receipt ? [...owners, 'E'] : ['E']);
      expect(counts).toEqual([2, 2, 2]);
      expect(unique).toBeLessThanOrEqual(2);
    } finally {
      for (const g of [...reads.values(), ...sends.values()]) g.open();
      await Promise.allSettled(calls);
      await wake.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('dispatch: pause waits for preceding work, not the next unrelated receipt pass', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wake-cut-'));
  const first = gate(), later = gate(), release = gate(), finish = gate();
  let reads = 0, drained = false;
  const wake = new WakeSources({
    async inspect() {
      if (++reads === 1) { first.open(); await release.wait; }
      else { later.open(); await finish.wait; }
      return { messages: [], clientIds: [] };
    },
    async start() { return 'turn-A'; },
    async steer() { throw Error('unexpected steer'); },
  }, root, 5000, manual);
  const schedule = (threadId: string) => wake.put({ threadId, id: 'later', kind: 'schedule',
    message: 'later', at: new Date(Date.now() + 3_600_000).toISOString() });
  try {
    await wake.initialize();
    await schedule('Z');
    await put(wake, 'A', 'first');
    const preceding = wake.tick();
    await first.wait;
    const pause = wake.pause('Z', 'later').then(result => { drained = result.drain.drained; });
    await schedule('Y'); // exclusive write after durable pause
    expect(drained).toBe(false);
    const future = wake.tick();
    await beat();
    release.open();
    await preceding;
    await later.wait;
    await beat();
    expect(drained).toBe(true);
    finish.open();
    await Promise.all([future, pause]);
  } finally {
    release.open(); finish.open();
    await wake.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('dispatch: a queued thread keeps each preceding input cut through repeated arrivals', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wake-prefix-'));
  const keys = ['A1', 'A2', 'A3', 'A4'];
  const entered = keys.map(gate), release = keys.map(gate);
  const sent: string[] = [], completed: string[] = [];
  const send = async (clientId: string) => {
    const i = sent.length;
    sent.push(clientId);
    entered[i]!.open();
    await release[i]!.wait;
    return 'turn-A';
  };
  const wake = new WakeSources({
    async inspect() {
      return { messages: [], clientIds: [...sent], activeTurnId: sent.length ? 'turn-A' : undefined };
    },
    start: (_thread, _msg, cid) => send(cid!),
    steer: (_thread, _turn, _msg, cid) => send(cid!),
  }, root, 5000, manual);
  const schedule = (threadId: string) => wake.put({ threadId, id: 'later', kind: 'schedule',
    message: 'later', at: new Date(Date.now() + 3_600_000).toISOString() });
  const ticks: Promise<void>[] = [];
  let drained = false, stopped = false;
  try {
    await wake.initialize();
    await schedule('Z');
    await put(wake, 'A', 'A1');
    ticks.push(wake.tick());
    await entered[0]!.wait;
    ticks.push(wake.tick()); // queue a successor containing only A1
    await beat();
    for (const key of keys) {
      if (key === 'A3') await wake.cancel('A', 'later');
      if (key !== 'A1') await put(wake, 'A', key);
      if (key === 'A2') {
        // A3 will replace this cancelled tail at the same queue index. The
        // wait for A2 must still end at A2, not include its replacement.
        await schedule('A');
        await wake.ingest('A', 'later', 'tail', 'cancel before dispatch');
      }
      const tick = wake.tick();
      expect(wake.tick()).toBe(tick); // identical demand still shares one wait
      ticks.push(tick.then(() => { completed.push(key); }));
      if (key === 'A1') {
        ticks.push(wake.pause('Z', 'later').then(result => { drained = result.drain.drained; }));
        await schedule('Y'); // exclusive write after the durable pause
      }
    }
    await beat();
    expect(drained).toBe(false);
    expect(completed).toEqual([]);
    for (let i = 1; i < keys.length; i++) {
      release[i - 1]!.open();
      await entered[i]!.wait;
      await schedule('X' + i); // allow the final custody recheck to run
      await beat();
      expect(wake.find('A', THREAD_INPUT_SOURCE, 'A1')?.status).toBe('admitted');
      expect(drained).toBe(true);
      expect(completed).toEqual(keys.slice(0, i));
    }
    const stop = wake.stop().then(() => { stopped = true; });
    await beat();
    expect(stopped).toBe(false);
    release.at(-1)!.open();
    await Promise.all([...ticks, stop]);
    expect(completed).toEqual(keys);
    expect(sent).toEqual(keys.map(key => id('A', key)));
  } finally {
    for (const g of release) g.open();
    await Promise.allSettled(ticks);
    await wake.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('dispatch: sharing a saturated wait neither loses a later peer nor extends the original cut', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wake-arrival-'));
  const owners = ['A', 'B', 'C', 'D'];
  const held = new Map(owners.map(t => [t, gate()]));
  const full = gate(), entered = gate(), release = gate();
  const sent: string[] = [];
  let reads = 0, laterDone = false;
  const wake = new WakeSources({
    async inspect(t) {
      if (++reads === 4) full.open();
      if (t === 'F') { entered.open(); await release.wait; }
      await held.get(t)?.wait;
      return { messages: [], clientIds: sent.map(k => id(k, k)) };
    },
    async start(t) { sent.push(t); return 'turn-' + t; },
    async steer() { throw Error('unexpected steer'); },
  }, root, 5000, manual);
  try {
    await wake.initialize();
    for (const t of owners) await put(wake, t, t);
    const first = wake.tick();
    await full.wait;
    await put(wake, 'E', 'E');
    const earlier = wake.tick();
    await beat();
    const shared = wake.tick();
    expect(wake.tick()).toBe(shared);
    await put(wake, 'F', 'F');
    const later = wake.tick().then(() => { laterDone = true; });
    held.get('A')!.open();
    await entered.wait;
    expect(sent).toEqual(['A', 'E']);
    for (const g of held.values()) g.open();
    await Promise.all([first, earlier, shared]);
    expect(laterDone).toBe(false);
    release.open();
    await later;
    expect(sent.filter(t => t === 'E' || t === 'F')).toEqual(['E', 'F']);
  } finally {
    for (const g of held.values()) g.open();
    release.open();
    await wake.stop();
    await rm(root, { recursive: true, force: true });
  }
});
