import { expect, test } from 'bun:test';
import { scheduleDefinitionMetadata, wakeClientId } from './wakeSources';
import { produceProjectWake, type ProjectRecords } from './projectWakeProducer';
import type { Projector } from './projectWakeCommand';

const supervisor = { computer: 'original-host', thread: '00000000-0000-0000-0000-000000000001' };
const host = 'worker-host';
const owner = '00000000-0000-0000-0000-000000000002';
const asOf = '2026-12-14T12:30Z';
const until = '2026-12-14T12:45Z';
const outputAt = '2026-12-14T12:00Z';
const unknown = 'projects-unknown-2026121412';
const due = 'projects-due-' + 'a'.repeat(64);
const action = { kind: 'refused' as const, id: 'decision-2', at: asOf, handled: false as const };

function sample(): ProjectRecords {
  const cut = { cut: 'cut-1', asOf, coverage: 'complete' as const, supervisor };
  const assignments = ['a', 'b'].map(key => ({ key, owner, host, assignmentId: 'input-' + key }));
  const source = { id: 'native-1', threadId: supervisor.thread, kind: 'schedule' as const,
    status: 'waiting' as const, sequence: 3, at: until, nextAt: until };
  const meta = scheduleDefinitionMetadata({ ...source, message: 'fixture' });
  if (!('sha256' in meta.definitionDigest)) throw new Error('Invalid fixture');
  return {
    assignments: { ...cut, rows: assignments },
    admissions: { ...cut, rows: assignments.map(a => ({ host, threadId: owner, sourceId: 'thread-input',
      status: 'admitted', eventId: a.assignmentId, turnId: 'shared-turn', sender: supervisor })) },
    outputs: { ...cut, rows: assignments.map(a => ({ ...a, state: 'open',
      latest: { id: 'output-' + a.key, at: outputAt } })) },
    dispositions: { ...cut, rows: [
      { ...assignments[0], signal: { kind: 'job', id: source.id, until, jobId: 'run-1',
        definitionSha256: meta.definitionDigest.sha256, sequence: 3 } },
      { ...assignments[1], signal: action },
    ] },
    schedules: { ...cut, rows: [{ ...source, ...meta }] },
  };
}

// Observe the sanitized boundary directly, not a replay of command delivery.
function read(records: ProjectRecords, minutes = 0) {
  let view: Parameters<Projector>[1] | undefined;
  const result = produceProjectWake(supervisor, records, Date.parse(asOf) + minutes * 60_000,
    (_, snapshot) => {
      view = snapshot;
      return snapshot.rows.some(r => r.key === 'b') ? [{ id: due, message: 'fixture' }] : [];
    });
  return { view, ids: result.events.map(e => e.id) };
}

test('original roster, same-turn inputs, output and supervisor wake are independently bound', () => {
  const s = sample();
  expect(read(s, 5)).toEqual({ ids: [due], view: { asOf, coverage: 'complete', rows: [
    { host, owner, key: 'a', state: 'open', lastEvidence: outputAt, signal: { kind: 'job', id: 'native-1', until } },
    { host, owner, key: 'b', state: 'open', lastEvidence: outputAt, signal: { kind: 'refused', id: 'decision-2', at: asOf } },
  ] } });
  expect(read(s, 6)).toEqual({ view: undefined, ids: [unknown] });
  expect(read(s, -1).ids).toEqual([unknown]);
  expect(read({ ...s, assignments: null }).ids).toEqual([unknown]);
  expect(read({ ...s, admissions: null }).ids).toEqual([unknown]);
});

test('equal counts cannot upgrade partial coverage or launder stale exports into the same cut', () => {
  for (const source of ['assignments', 'admissions', 'outputs', 'dispositions', 'schedules'] as const) {
    const s = sample();
    s[source]!.coverage = 'partial';
    expect(read(s).ids).toEqual([unknown, due]);
    for (const change of [{ cut: 'cut-2' }, { asOf: outputAt }, { supervisor: { ...supervisor, thread: owner } }]) {
      const torn = sample();
      Object.assign(torn[source]!, change);
      const { ids, view } = read(torn);
      if (source === 'schedules' || source === 'dispositions') {
        expect(ids).toEqual([unknown, due]);
        expect(view?.rows[0].signal).toBeNull();
        expect(view?.rows[0].lastEvidence).toBe(outputAt);
      } else expect(ids).toEqual([unknown]);
    }
  }
});

test('a compacted input needs its own exact sender watch, not its same-turn carrier', () => {
  const s = sample();
  const r = s.admissions!.rows[0];
  delete r.sender;
  expect(read(s).view?.rows.map(r => r.key)).toEqual(['b']);
  const watch = { sender: supervisor, threadId: owner, turnId: r.turnId!,
    clientUserMessageId: r.eventId, inputClientId: wakeClientId(r) };
  r.watch = watch;
  expect(read(s).ids).toEqual([due]);
  for (const change of [{ sender: { computer: supervisor.computer } }, { turnId: 'replaced' },
    { clientUserMessageId: 'input-b' }, { inputClientId: wakeClientId(s.admissions!.rows[1]) }]) {
    r.watch = { ...watch, ...change };
    expect(read(s).ids).toEqual([unknown, due]);
    expect(read(s).view?.rows.map(r => r.key)).toEqual(['b']);
  }
});

test('admission or output mismatch affects only the exact original assignment', () => {
  for (const change of [
    (s: ProjectRecords) => { s.admissions!.rows[0].status = 'offered'; },
    (s: ProjectRecords) => { s.admissions!.rows[0].host = 'other'; },
    (s: ProjectRecords) => { s.admissions!.rows[0].sourceId = 'other'; },
    (s: ProjectRecords) => { s.admissions!.rows[0].sender = { ...supervisor, thread: owner }; },
    (s: ProjectRecords) => { s.admissions!.rows.push(s.admissions!.rows[0]); },
    (s: ProjectRecords) => { s.outputs!.rows[0].assignmentId = 'input-b'; },
    (s: ProjectRecords) => { s.outputs!.rows[0].owner = supervisor.thread; },
    (s: ProjectRecords) => { Object.assign(s.outputs!.rows[0], { ownerActivity: asOf }); },
  ]) {
    const s = sample(); change(s);
    const { ids, view } = read(s);
    expect(ids).toEqual([unknown, due]);
    expect(view?.rows.map(r => r.key)).toEqual(['b']);
  }
  const s = sample();
  s.assignments!.rows[1].assignmentId = 'input-a';
  expect(read(s).view?.rows).toEqual([]);
});

test('one output or disposition cannot silently cover two projects of a shared owner', () => {
  const s = sample();
  s.outputs!.rows[0].latest = { id: 'output-b', at: asOf };
  expect(read(s).ids).toEqual([unknown, due]);
  expect(read(s).view?.rows.map(r => r.lastEvidence)).toEqual([null, null]);
  expect(read(s).view?.rows[1].signal?.kind).toBe('refused');
  s.dispositions!.rows[0].signal = { ...action };
  expect(read(s).view?.rows.map(r => r.signal)).toEqual([null, null]);
});

test('replaced, paused, errored or unrelated native schedule cannot suppress aging', () => {
  for (const change of [{ paused: true }, { stopped: 'operator_review' }, { threadId: owner },
    { kind: 'command' }, { id: 'other' }, { status: 'delivered' }, { everyMs: 60_000 },
    { sequence: 4 }, { nextAt: asOf }, { errorCategory: 'unclassified-native-error' },
    { definitionDigest: { version: 1, sha256: 'b'.repeat(64) } }]) {
    const s = sample();
    Object.assign(s.schedules!.rows[0], change);
    const { ids, view } = read(s);
    expect(ids).toEqual([unknown, due]);
    expect(view?.rows[0]).toMatchObject({ signal: null, lastEvidence: outputAt });
    expect(view?.rows[1].signal?.kind).toBe('refused');
  }
});

function atDeadline(): ProjectRecords {
  const s = sample();
  s.outputs!.rows[0].latest!.at = '2026-12-14T12:29Z';
  // Isolate the expiring job: neither project is old or otherwise due.
  s.outputs!.rows[1].latest!.at = asOf;
  s.dispositions!.rows[1].signal = null;
  const source = s.schedules!.rows[0];
  source.at = source.nextAt = asOf;
  const meta = scheduleDefinitionMetadata({ ...source, message: 'fixture' });
  const job = s.dispositions!.rows[0].signal;
  if (job?.kind !== 'job' || !('sha256' in meta.definitionDigest)) throw new Error('Invalid fixture');
  Object.assign(source, meta);
  job.until = asOf;
  job.definitionSha256 = meta.definitionDigest.sha256;
  return s;
}

test('the exact outstanding job reaches the projector at equality before fire, after fire and after delivery', () => {
  const s = atDeadline();
  const source = s.schedules!.rows[0];
  function check() {
    const result = produceProjectWake(supervisor, s, Date.parse(asOf), (_, snapshot, now) => {
      const signal = snapshot.rows[0]?.signal;
      return signal?.kind === 'job' && signal.id === 'native-1' && signal.until === now
        ? [{ id: due, message: 'expired-job' }] : [];
    });
    expect(result.events).toEqual([{ id: due, message: 'expired-job' }]);
  }
  check();
  source.sequence++;
  delete source.nextAt;
  check();
  source.status = 'delivered';
  check();
  for (const slice of Object.values(s)) slice!.asOf = '2026-12-14T12:31Z';
  expect(read(s, 1).view?.rows[0].signal).toEqual({ kind: 'job', id: 'native-1', until: asOf });
  // A later projection clock cannot legitimize a premature fire.
  for (const slice of Object.values(s)) slice!.asOf = '2026-12-14T12:29Z';
  s.outputs!.rows[1].latest!.at = '2026-12-14T12:29Z';
  expect(read(s).view?.rows[0].signal).toBeNull();
});

test('only the exact fired generation at or past its deadline survives', () => {
  for (const change of [{ sequence: 3 }, { sequence: 5 }, { nextAt: asOf }, { status: 'cancelled' },
    { paused: true }, { stopped: 'refusal' }, { threadId: owner }, { at: until },
    { definitionDigest: { version: 1, sha256: 'b'.repeat(64) } }]) {
    const s = atDeadline();
    const source = s.schedules!.rows[0];
    delete source.nextAt;
    Object.assign(source, { sequence: 4, status: 'delivered' }, change);
    expect(read(s).view?.rows[0].signal).toBeNull();
    expect(read(s).view?.coverage).toBe('partial');
  }
  for (const status of ['waiting', 'delivered'] as const) {
    const s = sample();
    const source = s.schedules!.rows[0];
    delete source.nextAt;
    source.sequence++;
    source.status = status;
    expect(read(s).view?.rows[0].signal).toBeNull();
  }
});

test('no job or handling inference from absence, duplicates, other assignments or terminal activity', () => {
  const s = sample();
  const a = s.dispositions!.rows[0];
  const b = s.dispositions!.rows[1];
  b.signal = { ...a.signal! };
  expect(read(s).view?.rows.map(r => r.signal)).toEqual([null, null]);
  b.signal = null;
  expect(read(s).ids).toEqual([due]);
  b.signal = action;
  b.assignmentId = 'input-a';
  expect(read(s).view?.rows[1].signal).toBeNull();
  b.assignmentId = 'input-b';
  b.signal = { ...action };
  Object.assign(b.signal, { handled: true });
  expect(read(s).view?.rows[1].signal).toBeNull();
  s.dispositions!.rows.pop();
  expect(read(s).ids).toEqual([unknown, due]);
});
