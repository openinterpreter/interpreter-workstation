import { wakeClientId, THREAD_INPUT_SOURCE, type WakeEvent, type WakeSource } from './wakeSources';
import type { OutcomeReturn } from './outcomeReturns';
import { projectWakeCommand, type ProjectInputs, type Projector } from './projectWakeCommand';

type Supervisor = { computer: string; thread: string };
type Assignment = { key: string; host: string; owner: string | null; assignmentId: string };
type Output = { state: 'open' | 'held' | 'closed'; latest: { id: string; at: string } | null };
type Action =
  | { kind: 'job'; jobId: string; id: string; until: string; sequence: number; definitionSha256: string }
  | { kind: 'completed' | 'refused' | 'idle'; id: string; at: string; handled: false };
type Cut<T> = { supervisor: Supervisor; coverage: 'complete' | 'partial' | 'unavailable';
  asOf: string; cut: string; rows: T[] } | null;

// Only content-free fields of durable, admitted thread inputs and the original
// supervisor's wake definitions. No command argv, message, history or payload.
type Admission = Pick<WakeEvent, 'threadId' | 'sourceId' | 'eventId' | 'status' | 'turnId' | 'sender'> & {
  host: string;
  watch?: Pick<OutcomeReturn, 'threadId' | 'turnId' | 'clientUserMessageId' | 'inputClientId' | 'sender'>;
};
type Schedule = Pick<WakeSource, 'id' | 'threadId' | 'kind' | 'status' | 'sequence' | 'at' | 'nextAt' |
  'paused' | 'stopped' | 'dailyAt' | 'everyMs' | 'timeZone'> &
  { definitionDigest: { version: 1; sha256?: string }; errorCategory: string };

export type ProjectRecords = {
  assignments: Cut<Assignment>;
  admissions: Cut<Admission>;
  outputs: Cut<Assignment & Output>;
  dispositions: Cut<Assignment & { signal: Action | null }>;
  schedules: Cut<Schedule>;
};

const nativeId = (s: unknown) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(s);
const eventId = (s: unknown) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(s);
const fields = (v: object, ...keys: string[]) => !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(v, k));
const only = (v: object, ...keys: string[]) => !Array.isArray(v) && Object.keys(v).every(k => keys.includes(k));
const assignmentKeys = ['key', 'host', 'owner', 'assignmentId'];
const tuple = (host: string, owner: string | null, id: string) => JSON.stringify([host, owner, id]);

function same(a: Assignment, b: Assignment) {
  return a.key === b.key && a.host === b.host && a.owner === b.owner && a.assignmentId === b.assignmentId;
}

// Cold wake receipts omit sender. Only the durable watch of this precise
// wake input (not the turn's carrier, reply or delivery status) can witness it.
function admitted(r: Admission, bound: (s?: Partial<Supervisor>) => boolean) {
  if (!only(r, 'host', 'threadId', 'sourceId', 'eventId', 'status', 'turnId', 'sender', 'watch') ||
      r.status !== 'admitted' || r.sourceId !== THREAD_INPUT_SOURCE || !nativeId(r.turnId)) return false;
  if (r.sender !== undefined && !bound(r.sender)) return false;
  const w = r.watch;
  if (w === undefined) return !!r.sender;
  return !!w && fields(w, 'threadId', 'turnId', 'clientUserMessageId', 'inputClientId', 'sender') &&
    w.threadId === r.threadId && w.turnId === r.turnId &&
    w.clientUserMessageId === r.eventId && w.inputClientId === wakeClientId(r) && bound(w.sender);
}

function matchesJobWake(job: Extract<Action, { kind: 'job' }>, source: Schedule | null | undefined,
  supervisor: Supervisor, asOf: string) {
  // A name and sequence alone survive a schedule edit. Pin its definition too.
  // Support only an explicit one-shot on the original supervisor, not a poller.
  if (!(fields(job, 'kind', 'jobId', 'id', 'until', 'sequence', 'definitionSha256') &&
    eventId(job.jobId) && nativeId(job.id) && source && source.threadId === supervisor.thread &&
    only(source, 'threadId', 'id', 'kind', 'status', 'sequence', 'at', 'nextAt', 'definitionDigest',
      'paused', 'stopped', 'dailyAt', 'everyMs', 'timeZone', 'errorCategory') &&
    source.kind === 'schedule' &&
    (source.paused === undefined || source.paused === false) && source.stopped === undefined &&
    source.everyMs === undefined && source.dailyAt === undefined && source.timeZone === undefined &&
    source.errorCategory === 'none' && source.definitionDigest?.version === 1 &&
    fields(source.definitionDigest, 'version', 'sha256') &&
    typeof job.definitionSha256 === 'string' && /^[0-9a-f]{64}$/.test(job.definitionSha256) &&
    source.definitionDigest.sha256 === job.definitionSha256 && Number.isSafeInteger(job.sequence) &&
    job.sequence >= 0 && job.sequence < Number.MAX_SAFE_INTEGER &&
    typeof source.at === 'string' && typeof job.until === 'string' &&
    Date.parse(source.at) === Date.parse(job.until))) return false;

  // Only the original armed generation can justify waiting. At or after
  // expiry the same outstanding job is due, even if its one-shot has fired.
  // Use the authenticated cut, not a later read time, to validate the fire.
  if (source.sequence === job.sequence)
    return source.status === 'waiting' && source.nextAt === source.at;
  return Date.parse(asOf) >= Date.parse(job.until) && source.sequence === job.sequence + 1 &&
    source.nextAt === undefined && (source.status === 'waiting' || source.status === 'delivered');
}

/**
 * Producer for a single trusted supervisor command. The host pins the original
 * supervisor independently and authenticates each export, including the remote
 * host of each admission. A cut identifies a collection, not a clock bucket.
 * Missing sources are null. Never generate a cut, timestamp or roster on read.
 * The caller supplies only the project-scoped slices, not an entire wake store.
 */
export function produceProjectWake(supervisor: Supervisor, records: ProjectRecords, nowMs: number,
  project: Projector) {
  const unknown = () => projectWakeCommand({ assignments: null, evidence: null, dispositions: null }, nowMs, project);
  try {
    const roster = records.assignments;
    if (!roster || typeof supervisor.computer !== 'string' || !/^[a-z][a-z0-9-]{1,62}$/.test(supervisor.computer) ||
        typeof supervisor.thread !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(supervisor.thread))
      return unknown();
    const { cut, asOf } = roster;
    const bound = (s?: Partial<Supervisor>) => s?.computer === supervisor.computer &&
      s.thread === supervisor.thread && fields(s, 'computer', 'thread');
    let partial = false;
    function rows<T>(source: Cut<T>): T[] {
      if (!source || !fields(source, 'supervisor', 'coverage', 'cut', 'asOf', 'rows') ||
          !bound(source.supervisor) || source.cut !== cut || source.asOf !== asOf ||
          (source.coverage !== 'complete' && source.coverage !== 'partial') ||
          !Array.isArray(source.rows) || source.rows.length > 1024) {
        partial = true;
        return [];
      }
      if (source.coverage !== 'complete') partial = true;
      return source.rows;
    }
    function unique<T>(items: T[], key: (item: T) => string) {
      const map = new Map<string, T | null>();
      for (const item of items) {
        if (!item) { partial = true; continue; }
        const id = key(item);
        if (map.has(id)) { partial = true; map.set(id, null); }
        else map.set(id, item);
      }
      return map;
    }

    const assignments = rows(roster);
    const claims = unique(assignments, a => tuple(a.host, a.owner, a.assignmentId));
    const admissions = unique(rows(records.admissions), r => tuple(r.host, r.threadId, r.eventId));
    const outputRows = rows(records.outputs);
    const outputs = unique(outputRows, r => r.key);
    const byOutput = unique(outputRows.filter(r => r?.latest), r => tuple(r.host, r.owner, r.latest!.id));
    const actions = rows(records.dispositions);
    const signals = unique(actions, r => r.key);
    const byEvent = unique(actions.filter(r => r?.signal && r.signal.kind !== 'job'),
      r => tuple(r.host, r.owner, r.signal!.id));
    const jobs = actions.flatMap(r => r?.signal?.kind === 'job' ? [r.signal] : []);
    const byWake = unique(jobs, j => j.id);
    const byJob = unique(jobs, j => j.jobId);
    const schedules = unique(jobs.length ? rows(records.schedules) : [], s => s.id);

    const bindings: NonNullable<ProjectInputs['assignments']>['bindings'] = [];
    const evidence: NonNullable<ProjectInputs['evidence']>['rows'] = [];
    const dispositions: NonNullable<ProjectInputs['dispositions']>['rows'] = [];
    for (const a of assignments) {
      if (!a) continue;
      const { key, host, owner, assignmentId } = a;
      const id = tuple(host, owner, assignmentId);
      const admission = admissions.get(id);
      const output = outputs.get(key);
      const disposition = signals.get(key);
      admissions.delete(id);
      outputs.delete(key);
      signals.delete(key);
      // Preserve the original inventory even when a read or admission fails.
      const b = { key, host, owner };
      bindings.push(b);
      if (!fields(a, ...assignmentKeys) || !nativeId(assignmentId) || claims.get(id) !== a ||
          !admission || !admitted(admission, bound) || !output || !same(a, output) ||
          !fields(output, ...assignmentKeys, 'latest', 'state')) {
        partial = true;
        continue;
      }
      let latest = output.latest;
      if (latest !== null && (!latest || !fields(latest, 'id', 'at') || !eventId(latest.id) ||
          typeof latest.at !== 'string' || byOutput.get(tuple(host, owner, latest.id)) !== output)) {
        partial = true;
        // Do not discard an independently bound terminal signal with the output.
        latest = null;
      }
      evidence.push({ ...b, state: output.state, lastEvidence: latest === null ? null : latest.at });

      if (!disposition || !same(a, disposition) || !fields(disposition, ...assignmentKeys, 'signal')) {
        partial = true;
        continue;
      }
      const s = disposition.signal;
      if (s === null) dispositions.push({ ...b, signal: null });
      else if (s?.kind === 'job') {
        if (byJob.get(s.jobId) === s && byWake.get(s.id) === s && matchesJobWake(s, schedules.get(s.id), supervisor, asOf))
          dispositions.push({ ...b, signal: { kind: 'job', id: s.id, until: s.until } });
        else partial = true;
      } else if (s && fields(s, 'kind', 'id', 'at', 'handled') && s.handled === false &&
          byEvent.get(tuple(host, owner, s.id)) === disposition) {
        dispositions.push({ ...b, signal: { kind: s.kind, id: s.id, at: s.at } });
      } else partial = true;
    }
    if (admissions.size || outputs.size || signals.size) partial = true;
    const stamp = { cut, asOf, coverage: partial ? 'partial' as const : 'complete' as const };
    return projectWakeCommand({ assignments: { ...stamp, bindings }, evidence: { ...stamp, rows: evidence },
      dispositions: { ...stamp, rows: dispositions } }, nowMs, project);
  } catch {
    return unknown();
  }
}
