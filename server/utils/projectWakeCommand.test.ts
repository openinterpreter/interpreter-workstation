import { expect, setSystemTime, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { projectWakeCommand, type Projector, type ProjectInputs } from './projectWakeCommand';
import { WakeSources, wakeInput, type WakeNative } from './wakeSources';

const asOf = '2026-12-14T12:30Z';
const now = Date.parse(asOf);
const stale = '2026-12-14T12:00Z';
const binding = { host: 'host-1', owner: '00000000-0000-0000-0000-000000000001' };
const due = 'projects-due-' + 'a'.repeat(64);
const unknown = 'projects-unknown-2026121412';
const other = { id: 'other', message: 'Independent fleet alert' };

for (const mode of [undefined, 'isolated'] as const) {
  test.skipIf(process.platform === 'win32')(`fleet upgrade ${mode ?? 'normal'}: only command-origin pending alerts may be offered`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'fleet-upgrade-'));
    const file = path.join(dir, 'wake-sources.json');
    const sourceId = 'fleet-stalled';
    const argv = ['/bin/echo', JSON.stringify(other)];
    const legacy = (threadId: string) => ({ threadId, sourceId, eventId: 'old', message: 'legacy',
      status: 'pending', createdAt: new Date().toISOString() });
    const receipt = { ...legacy('settled'), status: 'offered', turnId: 'accepted' };
    const offers: string[] = [];
    const open = () => new WakeSources({
      inspect: async id => ({ activeTurnId: id === 'absent' ? undefined : 'active',
        messages: id === 'settled' ? [wakeInput(receipt)] : [] }),
      start: async id => { offers.push(id); return 'started'; },
      steer: async id => { offers.push(id); return 'active'; },
    }, dir, 30_000, { intervalMs: 0, followUpMs: 0 });
    let w = open();
    try {
      await w.initialize();
      await w.put({ id: sourceId, threadId: 'valid', kind: 'command', argv });
      await w.tick(); await Promise.all(w['commandTasks']);
      expect(w.list('valid').events[0].status).toBe('pending');
      await w.stop();
      const disk = JSON.parse(await readFile(file, 'utf8'));
      // Previous versions allowed inbound rows even alongside a real command.
      disk.sources.push({ ...disk.sources[0], threadId: 'ambiguous' },
        { kind: 'schedule', threadId: 'scheduled', id: sourceId, sequence: 1, status: 'delivered' });
      disk.events.push(legacy('absent'), legacy('ambiguous'), legacy('scheduled'), receipt);
      await writeFile(file, JSON.stringify(disk));
      w = open(); await w.initialize(mode);
      if (mode) { await w.tick(); expect(offers).toEqual([]); w.releaseIsolation(); }
      await w.tick();
      expect(offers).toEqual(['valid']);
      for (const id of ['absent', 'ambiguous', 'scheduled']) expect(w.list(id).events[0].status).toBe('held');
      expect(w.list('settled').events[0].status).toBe('admitted');
      expect(w.list('ambiguous').sources[0].stopped).toBeUndefined();
    } finally { await w.stop(); await rm(dir, { recursive: true, force: true }); }
  }, 30000);
}

test('bound offers require the queued generation; reports never hand off a Goal even on deferred reopen', async () => {
  for (const mode of ['replaced', 'cold', 'after-save', 'ok']) {
    const dir = await mkdtemp(path.join(tmpdir(), 'project-offer-'));
    const file = path.join(dir, 'wake-sources.json');
    const argv = ['/fixture/blue', 'agents', 'overview', '--wake-stalled', '--idle-minutes', '30'];
    const dest = destination(argv);
    const { threadId, sourceId } = dest;
    const messages: string[] = [];
    const goals: string[] = [];
    const send = (message: string) => { messages.push(message); return 'active'; };
    const replace = () => { dest.current = () => ({ computer: dest.computer, generation: 'replacement' }); };
    const open = () => new WakeSources({
      inspect: async () => ({ activeTurnId: mode === 'cold' ? undefined : 'active',
        messages: [...messages], messageTurnIds: messages.map(() => 'active') }),
      start: async (_, msg) => send(msg), steer: async (_, _turn, msg) => send(msg),
      onGoalInput: async a => { goals.push(a.eventId); return true; },
    }, dir, 30_000, { intervalMs: 0, followUpMs: 0, retryMs: 0 }, dest,
    async () => [due, unknown, other.id].map(id => JSON.stringify({ id, message: id })).join('\n'));
    let w = open();
    try {
      await w.initialize();
      await w.put({ kind: 'command', id: sourceId, threadId, argv });
      await w.tick(); await Promise.all(w['commandTasks']);
      expect(w.list(threadId).events.map(e => e.status)).toEqual(['pending', 'pending', 'pending']);
      if (mode === 'cold') { await w.stop(); replace(); w = open(); await w.initialize(); }
      if (mode === 'replaced') replace();
      if (mode === 'after-save') {
        const save = w['saveTransition'].bind(w);
        w['saveTransition'] = async () => {
          await save();
          if (w.list(threadId).events.some(e => e.status === 'offered')) replace();
        };
      }
      await w.tick(); await w.tick();
      await w.stop();
      if (mode !== 'ok') {
        expect(messages).toEqual([]);
        expect(w.list(threadId).events.map(e => e.status)).toEqual(['held', 'held', 'held']);
        continue;
      }
      expect(messages.length).toBe(3);
      expect(goals).toEqual([other.id]);
      const persisted = JSON.parse(await readFile(file, 'utf8'));
      for (const e of persisted.events.slice(0, 2)) {
        expect(e.status).toBe('admitted');
        e.goalInputPending = true;
        e.goalInputRevisionRetry = { attemptCount: 1, nextAttemptAt: 1, deadlineAt: Date.now() + 60000 };
      }
      await writeFile(file, JSON.stringify(persisted));
      w = open(); await w.initialize(); await w.tick(); await w.stop();
      expect(goals).toEqual([other.id]);
      expect(messages.length).toBe(3);
      for (const e of JSON.parse(await readFile(file, 'utf8')).events.slice(0, 2)) {
        expect(e.goalInputPending).toBeFalsy();
        expect(e.goalInputRevisionRetry).toBeUndefined();
      }
    } finally { await w.stop(); await rm(dir, { recursive: true, force: true }); }
  }
});
function input(): ProjectInputs {
  const bindings = ['p1', 'p2'].map(key => ({ key, ...binding }));
  const cut = { cut: 'sample-1', asOf, coverage: 'complete' as const };
  return {
    assignments: { ...cut, bindings },
    evidence: { ...cut, rows: bindings.map(b => ({ ...b, state: 'open', lastEvidence: stale })) },
    dispositions: { ...cut, rows: [
      { ...bindings[0], signal: { kind: 'job', id: 'wake-1', until: '2026-12-14T12:31Z' } },
      { ...bindings[1], signal: null },
    ] },
  };
}

// Contract doubles, not an alternative age or reminder policy.
const project: Projector = () => [{ id: due, message: 'Review p2' }];
function ids(s: ProjectInputs, fn: Projector = project, clock = now) {
  return projectWakeCommand(s, clock, fn).events.map(item => item.id);
}

test('only verified project rows at one cut, no owner-wide job suppression and unchanged sample time', () => {
  const s = input();
  let observed: unknown;
  const result = projectWakeCommand(s, now + 300_000, (bindings, snapshot, at) => {
    observed = { bindings, snapshot, at };
    return project(bindings, snapshot, at);
  });
  expect(result).toEqual({ asOf: '2026-12-14T12:35Z', events: [{ id: due, message: 'Review p2' }] });
  expect(observed).toEqual({ bindings: s.assignments!.bindings, at: '2026-12-14T12:35Z',
    snapshot: { asOf, coverage: 'complete', rows: s.evidence!.rows.map((r, i) =>
      ({ ...r, signal: s.dispositions!.rows[i].signal })) } });
  expect(ids(s, project, now + 360_000)).toEqual([unknown]);
  expect(ids(s, project, now - 60_000)).toEqual([unknown]);
});

test('no assignment source, lost evidence, zero rows or projection failure cannot silently wait', () => {
  for (const change of [{ assignments: null }, { evidence: null },
    { assignments: { ...input().assignments!, coverage: 'unavailable' as const } }]) {
    let calls = 0;
    expect(ids({ ...input(), ...change }, () => { calls++; return []; })).toEqual([unknown]);
    expect(calls).toBe(0);
  }
  const s = input();
  s.assignments!.bindings = []; s.evidence!.rows = []; s.dispositions!.rows = [];
  expect(ids(s, () => [])).toEqual([unknown]);
  expect(ids(input(), () => { throw new Error('private'); })).toEqual([unknown]);
  expect(ids(input(), () => [other])).toEqual([unknown]);
});

test('equal counts never upgrade partial coverage, even for a shared owner', () => {
  for (const source of ['assignments', 'dispositions', 'evidence'] as const) {
    const s = input();
    s[source]!.coverage = 'partial';
    let sample: unknown;
    expect(ids(s, (b, v, t) => { sample = v; return project(b, v, t); }))
      .toEqual([unknown, due]);
    expect(sample).toMatchObject({ coverage: 'partial', asOf });
  }
});

test('missing, torn, duplicate, wrong-host or unbounded dispositions cannot suppress aging', () => {
  for (const change of [
    (s: ProjectInputs) => { s.dispositions = null; },
    (s: ProjectInputs) => { s.dispositions!.coverage = 'unavailable'; },
    (s: ProjectInputs) => { s.dispositions!.cut = 'other'; },
    (s: ProjectInputs) => { s.dispositions!.asOf = stale; },
    (s: ProjectInputs) => { s.dispositions!.rows.shift(); },
    (s: ProjectInputs) => { s.dispositions!.rows.push(s.dispositions!.rows[0]); },
    (s: ProjectInputs) => { s.dispositions!.rows[0].host = 'other'; },
    (s: ProjectInputs) => { s.dispositions!.rows[0].signal = { kind: 'job', id: 'wake', until: 'never' }; },
    (s: ProjectInputs) => { s.dispositions!.rows[0].signal = { kind: 'idle', id: 'evt', at: '2026-12-14T12:31Z' }; },
  ]) {
    const s = input(); change(s);
    let sample: unknown;
    expect(ids(s, (b, v, t) => { sample = v; return project(b, v, t); }))
      .toEqual([unknown, due]);
    expect(sample).toEqual({ coverage: 'partial', asOf, rows: s.evidence!.rows.map(r => ({ ...r, signal: null })) });
  }
});

test('ambiguous project, owner activity or prose is isolated; independent terminal survives without refreshing evidence', () => {
  for (const change of [
    (s: ProjectInputs) => { s.assignments!.bindings[0].owner = null; },
    (s: ProjectInputs) => { s.assignments!.bindings.push(s.assignments!.bindings[0]); },
    (s: ProjectInputs) => { s.evidence!.rows[0].owner = binding.owner.replace(/1$/, '2'); },
    (s: ProjectInputs) => { s.evidence!.rows.push(s.evidence!.rows[0]); },
    (s: ProjectInputs) => { Object.assign(s.evidence!.rows[0], { message: 'private', ownerActivity: asOf }); },
  ]) {
    const s = input(); change(s);
    const signal = { kind: 'refused' as const, id: 'evt-23', at: asOf };
    s.dispositions!.rows[1].signal = signal;
    let sample: unknown;
    expect(ids(s, (b, v, t) => { sample = v; return project(b, v, t); }))
      .toEqual([unknown, due]);
    expect(sample).toEqual({ coverage: 'partial', asOf, rows: [{ ...binding, key: 'p2', state: 'open', lastEvidence: stale, signal }] });
  }
});

test('malformed or ambiguous projection output cannot supply arbitrary notices', () => {
  for (const notices of [
    [{ id: due, message: '' }], [{ id: unknown, message: 'private', extra: true }],
    [{ id: due, message: 'one' }, { id: due, message: 'two' }],
    [{ id: 'projects-unknown-2026121411', message: 'stale' }],
  ]) expect(ids(input(), () => notices)).toEqual([unknown]);
});

function destination(argv: string[]) {
  return {
    computer: 'original-host', threadId: 'supervisor', sourceId: 'fleet-stalled', idleMinutes: 30 as const,
    argvSha256: createHash('sha256').update(JSON.stringify(argv)).digest('hex'),
    current: (): { computer: string; generation: string } | null =>
      ({ computer: 'original-host', generation: 'generation-1' }),
  };
}

test('project command checks the stored recipient, not ambient thread hints, before launching', async () => {
  const saved = process.env.CODEX_THREAD_ID;
  try {
    for (const hint of ['supervisor', undefined]) {
      if (hint === undefined) delete process.env.CODEX_THREAD_ID;
      else process.env.CODEX_THREAD_ID = hint;
      await refused('wrong-thread', false);
    }
  } finally {
    if (saved === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = saved;
  }
});

test('host, source, runner and argv mismatches refuse before launch without subprocess fallback', async () => {
  for (const mode of ['foreign', 'other-source', 'argv', 'unavailable', 'missing', 'threshold', 'duplicate'])
    await refused(mode, false);
});

test('no unbound or revoked mixed batch survives to persistence or replay', async () => {
  for (const mode of ['unbound', 'revoked', 'replaced', 'throws', 'waiting', 'rejected']) await refused(mode, true);
});

async function refused(mode: string, launched: boolean) {
  const dir = await mkdtemp(path.join(tmpdir(), 'project-refuse-'));
  const ran = path.join(dir, 'ran');
  const file = path.join(dir, 'output');
  const argv = ['/bin/sh', '-c', 'echo ran >> "$1"; cat "$2"', 'fixture', ran, file,
    '--idle-minutes', mode === 'threshold' ? '60' : '30'];
  if (mode === 'duplicate') argv.push('--idle-minutes=60');
  const binding = destination(argv);
  let reads = 0;
  binding.current = () => {
    reads++;
    if (mode === 'unavailable' || (reads > 1 && ['revoked', 'waiting'].includes(mode))) return null;
    if (reads > 1 && mode === 'throws') throw new Error('fixture-private-detail');
    return { computer: mode === 'foreign' ? 'different-host' : binding.computer,
      generation: reads > 1 && mode === 'replaced' ? 'generation-2' : 'generation-1' };
  };
  const threadId = mode === 'wrong-thread' ? 'different-thread' : binding.threadId;
  const id = mode === 'other-source' ? 'different-source' : binding.sourceId;
  let offers = 0;
  let calls = 0;
  const offer = async () => { offers++; return 'unexpected'; };
  const open = () => new WakeSources({ inspect: async () => ({ messages: [] }), start: offer, steer: offer },
    dir, 30_000, { intervalMs: 0, followUpMs: 0 }, mode === 'unbound' ? undefined : binding,
    mode === 'missing' ? undefined : async () => {
      calls++;
      if (mode === 'rejected') throw new Error('fixture-private-detail');
      return mode === 'waiting' ? '{"status":"waiting"}' : readFile(file, 'utf8');
    });
  let w = open();
  try {
    await writeFile(file, [other, { id: mode === 'revoked' ? unknown : due, message: 'fixture-private-detail' }]
      .map(row => JSON.stringify(row)).join('\n'));
    await w.initialize();
    await w.put({ threadId, id, kind: 'command', argv: mode === 'argv' ? [...argv, 'extra'] : argv });
    for (let i = 0; i < 2; i++) {
      if (i) { await w.stop(); w = open(); await w.initialize(); }
      await w.tick(Date.now() + 600_000);
      await Promise.all(w['commandTasks']);
      const bytes = await readFile(path.join(dir, 'wake-sources.json'), 'utf8');
      expect(JSON.parse(bytes).events).toEqual([]);
      expect(bytes).not.toContain('fixture-private-detail');
      expect(w.list(threadId).events).toEqual([]);
      expect(w.list(threadId).sources[0].stopped).toBe('operator_review');
      expect(offers).toBe(0);
      expect(calls).toBe(launched && mode !== 'unbound' ? 1 : 0);
      expect(await readFile(ran, 'utf8').catch(() => '')).toBe(mode === 'unbound' ? 'ran\n' : '');
    }
  } finally { await w.stop(); await rm(dir, { recursive: true, force: true }); }
}

test('cancel and drain abort the host runner and discard a late success', async () => {
  for (const action of ['cancel', 'drain']) {
    const dir = await mkdtemp(path.join(tmpdir(), 'project-drain-'));
    const argv = ['/fixture/blue', 'agents', 'overview', '--wake-stalled', '--idle-minutes', '30'];
    const binding = destination(argv);
    let started!: (s: AbortSignal) => void;
    const running = new Promise<AbortSignal>(resolve => { started = resolve; });
    let late!: (s: string) => void;
    const result = new Promise<string>(resolve => { late = resolve; });
    const w = new WakeSources({ inspect: async () => ({ messages: [] }),
      start: async () => 'unexpected', steer: async () => 'unexpected' },
      dir, 30_000, { intervalMs: 0, followUpMs: 0 }, binding,
      async (_, __, signal) => { started(signal); return result; });
    try {
      await w.initialize();
      await w.put({ threadId: binding.threadId, id: binding.sourceId, kind: 'command', argv });
      await w.tick();
      const signal = await running;
      if (action === 'cancel') await w.cancel(binding.threadId, binding.sourceId);
      await w.stop();
      expect(signal.aborted).toBe(true);
      late(JSON.stringify({ id: due, message: 'too late' }));
      await result;
      expect(JSON.parse(await readFile(path.join(dir, 'wake-sources.json'), 'utf8')).events).toEqual([]);
    } finally {
      late('');
      await w.stop();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('direct and mixed admission cannot reserve project IDs or claim the bound command source', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'project-ingest-'));
  const policy = destination(['/bin/false']);
  const { sourceId, threadId } = policy;
  const open = () => new WakeSources({ inspect: async () => ({ messages: [] }),
    start: async () => 'unexpected', steer: async () => 'unexpected' },
    dir, 30_000, { intervalMs: 0, followUpMs: 0 }, policy);
  let w = open();
  try {
    await w.initialize();
    await expect(w.ingest(threadId, sourceId, other.id, 'untrusted')).rejects.toThrow('Invalid wake event');
    for (const id of [unknown, due]) {
      await expect(w.ingest(threadId, sourceId, id, 'untrusted')).rejects.toThrow('Invalid wake event');
      await expect(w.ingest('other-thread', 'unrelated', id, 'untrusted')).rejects.toThrow('Invalid wake event');
      await expect(w.ingest(threadId, 'thread-input', id, 'untrusted')).rejects.toThrow('Invalid wake event');
      await expect(w.ingestBatch(threadId, 'unrelated', [other, { id, message: 'untrusted' }]))
        .rejects.toThrow('Invalid wake event');
    }
    const ordinary = await w.ingest(threadId, 'unrelated', other.id, other.message);
    expect(ordinary.message).toBe(other.message);
    await expect(w.ingestBatch(threadId, 'unrelated', [other, { id: due, message: 'untrusted' }]))
      .rejects.toThrow('Invalid wake event');
    await w.stop();
    w = open();
    await w.initialize();
    expect(w.list(threadId).events).toEqual([ordinary]);
    expect(w.list('other-thread').events).toEqual([]);
    expect(await w.ingest(threadId, 'unrelated', other.id, 'repeated')).toEqual(ordinary);
  } finally { await w.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('a schedule cannot occupy the project source or generate project notice IDs, even across policy installation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'project-schedule-'));
  const policy = destination(['/bin/false']);
  const { sourceId, threadId } = policy;
  const schedule = { kind: 'schedule' as const, threadId, message: 'fixture', at: new Date().toISOString() };
  const open = (bound: boolean) => new WakeSources({ inspect: async () => ({ messages: [] }),
    start: async () => 'unexpected', steer: async () => 'unexpected' },
    dir, 30_000, { intervalMs: 0, followUpMs: 0 }, bound ? policy : undefined);
  let w = open(false);
  try {
    await w.initialize();
    await expect(w.put({ ...schedule, id: sourceId })).rejects.toThrow('Reserved wake source ID');
    await w.stop();
    // Model a file written by the previous reader, before reservation.
    await writeFile(path.join(dir, 'wake-sources.json'), JSON.stringify({
      sources: [{ ...schedule, id: sourceId, sequence: 0, status: 'waiting', nextAt: schedule.at }], events: [],
    }));
    w = open(true);
    await w.initialize();
    await w.tick();
    expect(w.list(threadId).events).toEqual([]);
    expect(w.list(threadId).sources[0].status).toBe('error');
    for (const id of [sourceId, 'projects-unknown', 'projects-due'])
      await expect(w.put({ ...schedule, id })).rejects.toThrow('Reserved wake source ID');
    await w.put({ ...schedule, id: 'ordinary' });
    await w.tick();
    expect(w.list(threadId).events.map(e => e.eventId)).toEqual(['ordinary-1']);
  } finally { await w.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('bound runner admits once; untrusted producers cannot dedup against hot or compacted command receipts', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'project-wake-'));
  const file = path.join(dir, 'sample');
  const thread = 'supervisor';
  const source = 'fleet-stalled';
  const messages: string[] = [];
  const history: string[] = [];
  const native: WakeNative = {
    onGoalInput: async () => true,
    inspect: async () => ({ messages: history, activeTurnId: messages.length ? 'uncertain' : undefined }),
    start: async (_, message) => { messages.push(message); return 'uncertain'; },
    steer: async (_, turn, message) => { messages.push(message); return turn; },
  };
  const argv = ['/fixture/blue', 'agents', 'overview', '--wake-stalled', '--idle-minutes', '30'];
  const create = () => new WakeSources(native, dir, 30_000, { intervalMs: 0, followUpMs: 0 }, destination(argv),
    async (actual, policy, signal) => {
      expect(actual).toEqual({ id: source, threadId: thread, argv, generation: 'generation-1' });
      expect(Object.isFrozen(actual.argv)).toBe(true);
      expect(policy.idleMinutes).toBe(30);
      expect(signal.aborted).toBe(false);
      return readFile(file, 'utf8');
    });
  let w = create();
  const state = () => w.list(thread);
  async function poll() {
    await w.tick(Date.now() + 120_000);
    // The source can already say waiting while the atomic save is in flight.
    await Promise.all(w['commandTasks']);
    expect(state().sources[0].status).toBe('waiting');
  }
  try {
    await w.initialize();
    const s = input(); s.dispositions = null;
    // Fixture stands in for the external composer reserving two slots.
    const { events } = projectWakeCommand(s, now, project);
    await writeFile(file, [...events, other].map(n => JSON.stringify(n) + '\n').join(''));
    await w.put({ id: source, threadId: thread, kind: 'command', argv });
    expect(w.view(thread).sources[0].argv).toEqual(argv);
    await poll();
    const disk = JSON.parse(await readFile(path.join(dir, 'wake-sources.json'), 'utf8'));
    expect(disk.events.map((e: { eventId: string }) => e.eventId)).toEqual([unknown, due, other.id]);
    await expect(w.ingest(thread, source, due, 'untrusted')).rejects.toThrow('Invalid wake event');
    expect(messages).toEqual([]);
    await poll();
    expect(new Set(messages).size).toBe(3);
    await w.stop();
    w = create();
    await w.initialize();
    await poll();
    expect(messages.length).toBe(3);
    expect(state().events.map(e => e.status)).toEqual(['offered', 'offered', 'offered']);
    history.push(...messages);
    await poll();
    await poll();
    expect(state().events.map(e => e.status)).toEqual(['admitted', 'admitted', 'admitted']);
    expect(messages.length).toBe(3);
    expect(state().events.map(e => e.eventId)).toEqual([unknown, due, other.id]);
    expect(w.list('other').events).toEqual([]);
    await w.stop();
    setSystemTime(Date.now() + 8 * 86_400_000);
    w = create();
    await w.initialize();
    expect(state().events).toEqual([]);
    const index = path.join(dir, 'wake-sources.json.receipts');
    const before = await readFile(index);
    for (const id of [unknown, due, other.id]) {
      expect(w.find(thread, source, id)?.status).toBe('admitted');
      expect(() => w.storedInput(thread, source, id, 'untrusted')).toThrow('Invalid wake event');
      await expect(w.ingest(thread, source, id, 'untrusted')).rejects.toThrow('Invalid wake event');
    }
    await expect(w.ingestBatch(thread, source, [{ id: 'new', message: 'untrusted' }, other]))
      .rejects.toThrow('Invalid wake event');
    await poll();
    expect(state().events).toEqual([]);
    expect(messages.length).toBe(3);
    expect(await readFile(index)).toEqual(before);
  } finally {
    setSystemTime();
    await w.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
