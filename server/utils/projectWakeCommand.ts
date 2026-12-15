/**
 * One pass of a trusted command, not a Workstation reader, watcher or registration.
 * Supply already authenticated, bounded local JSON projections. No path, argv,
 * worker activity or free-text event input. Missing/failed reads are null, never
 * a fresh empty export. The host, not the sample, supplies the clock.
 */
type Coverage = 'complete' | 'partial' | 'unavailable';
type Binding = { key: string; host: string; owner: string | null };
type Evidence = { state: 'open' | 'held' | 'closed'; lastEvidence: string | null };
type Signal = { kind: 'job'; id: string; until: string } |
  { kind: 'completed' | 'refused' | 'idle'; id: string; at: string } | null;
type Sample<T> = { coverage: Coverage; cut: string; asOf: string; rows: (Binding & T)[] };
export type ProjectInputs = {
  assignments: { coverage: Coverage; cut: string; asOf: string; bindings: Binding[] } | null;
  evidence: Sample<Evidence> | null;
  // One explicit row per project, including a confirmed absence (signal:null).
  // Jobs are backed by a native wake; terminal dispositions must be outstanding.
  dispositions: Sample<{ signal: Signal }> | null;
};
type Snapshot = { coverage: Coverage; asOf: string; rows: (Binding & Evidence & { signal: Signal })[] };
type Notice = { id: string; message: string };
export type Projector = (bindings: Binding[], snapshot: Snapshot, now: string) => Notice[];

const opaque = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const exact = (value: unknown, ...keys: string[]) => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).length === keys.length &&
  keys.every(k => Object.prototype.hasOwnProperty.call(value, k));
const matches = (value: unknown, pattern: RegExp) => typeof value === 'string' && pattern.test(value);
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 16) + 'Z';
function minute(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{3}-\d\d-\d\dT\d\d:\d\dZ$/.test(value) &&
    Number.isFinite(Date.parse(value)) && utc(Date.parse(value)) === value;
}

function validSignal(s: Signal, cut: string) {
  if (s === null) return true;
  if (!s || !matches(s.id, opaque)) return false;
  if (s.kind === 'job') return exact(s, 'kind', 'id', 'until') && minute(s.until);
  return exact(s, 'kind', 'id', 'at') && ['completed', 'refused', 'idle'].includes(s.kind) &&
    minute(s.at) && s.at <= cut;
}

// A malformed duplicate must still invalidate that key, even if the other
// row was well formed. Never join by thread alone (one owner can run many jobs).
function index<T extends Binding>(items: T[], gap: () => void) {
  const map = new Map<string, T | null>();
  if (!Array.isArray(items) || items.length > 1024) { gap(); return map; }
  for (const item of items) {
    if (!item || !matches(item.key, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/)) { gap(); continue; }
    map.set(item.key, map.has(item.key) ? null : item);
  }
  return map;
}

function capture({ assignments, evidence, dispositions }: ProjectInputs, now: string) {
  if (!assignments || !exact(assignments, 'coverage', 'cut', 'asOf', 'bindings') ||
      !['complete', 'partial'].includes(assignments.coverage) ||
      !evidence || !exact(evidence, 'coverage', 'cut', 'asOf', 'rows') ||
      !['complete', 'partial'].includes(evidence.coverage) || !matches(evidence.cut, opaque) ||
      assignments.cut !== evidence.cut || assignments.asOf !== evidence.asOf ||
      !minute(evidence.asOf) || evidence.asOf > now || Date.parse(now) - Date.parse(evidence.asOf) > 300_000)
    return null;

  const signals = dispositions && exact(dispositions, 'coverage', 'cut', 'asOf', 'rows') &&
    ['complete', 'partial'].includes(dispositions.coverage) &&
    dispositions.cut === evidence.cut && dispositions.asOf === evidence.asOf ? dispositions : null;
  const snapshot: Snapshot = { asOf: evidence.asOf, rows: [], coverage:
    assignments.coverage === 'complete' && evidence.coverage === 'complete' && signals?.coverage === 'complete'
      ? 'complete' : 'partial' };
  const gap = () => { snapshot.coverage = 'partial'; };
  const owners = index(assignments.bindings, gap);
  const observations = index(evidence.rows, gap);
  const actions = index(signals?.rows ?? [], gap);
  const bindings: Binding[] = [];
  const fields = ['key', 'host', 'owner'];
  for (const [key, binding] of owners) {
    const row = observations.get(key);
    const action = actions.get(key);
    observations.delete(key);
    actions.delete(key);
    if (!binding || !exact(binding, ...fields) || !matches(binding.host, /^[a-z0-9][a-z0-9-]{0,62}$/) ||
        (binding.owner !== null && !matches(binding.owner, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/))) {
      gap(); continue;
    }
    const { host, owner } = binding;
    bindings.push({ key, host, owner });
    if (!owner || !row || !exact(row, ...fields, 'state', 'lastEvidence') ||
        row.host !== host || row.owner !== owner || !['open', 'held', 'closed'].includes(row.state)) {
      gap(); continue;
    }
    let signal: Signal = null;
    if (action && exact(action, ...fields, 'signal') && action.host === host && action.owner === owner &&
        validSignal(action.signal, evidence.asOf)) signal = action.signal;
    else gap();
    const lastEvidence = minute(row.lastEvidence) && row.lastEvidence <= evidence.asOf ? row.lastEvidence : null;
    if (lastEvidence === null && (row.state !== 'closed' || row.lastEvidence !== null)) gap();
    snapshot.rows.push({ key, host, owner, state: row.state, lastEvidence, signal });
  }
  if (observations.size || actions.size || !bindings.length) gap();
  return { bindings, snapshot };
}

function notice(n: Notice) {
  return exact(n, 'id', 'message') && matches(n.id, /^[a-zA-Z0-9_-]{1,160}$/) &&
    typeof n.message === 'string' && n.message.trim() !== '' && n.message.length <= 32_000;
}

/** Synchronous trusted hook after fleet reads, before rotation. Envelope asOf
 * is projection time; snapshot.asOf and lastEvidence are NEVER refreshed.
 * The host binds this hook to the one supervisor command (--idle-minutes 30).
 * The existing composer owns the single stdout batch and the native reader
 * owns dedup. No project lookup can be inferred from a successful fleet read. */
export function projectWakeCommand(input: ProjectInputs, nowMs: number, project: Projector) {
  const now = utc(nowMs);
  const hour = now.slice(0, 13).replace(/[-T]/g, '');
  const unknown = { id: 'projects-unknown-' + hour, message: 'Project coverage incomplete. Check original assignments and signals; do not replay.' };
  try {
    const sample = capture(input, now);
    const incomplete = sample?.snapshot.coverage !== 'complete';
    const items = sample ? project(sample.bindings, sample.snapshot, now) : [];
    if (!Array.isArray(items) || items.length > 2 || items.some(n => !notice(n))) throw new Error();
    const gaps = items.filter(n => n.id === unknown.id);
    const due = items.filter(n => /^projects-due-[0-9a-f]{64}$/.test(n.id));
    if (gaps.length > 1 || due.length > 1 || gaps.length + due.length !== items.length) throw new Error();
    if (incomplete && !gaps.length) gaps.push(unknown);
    return { asOf: now, events: [...gaps, ...due] };
  } catch {
    return { asOf: now, events: [unknown] };
  }
}
