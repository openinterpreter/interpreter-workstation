import { createHash } from 'node:crypto';

// Offline seam only. One server-allocated exchange, one writer, one immutable input.
// The resolver, original delivery stamp and evidence channel are trusted ports, NOT
// request fields. Only the client facet is intended for a confirmed subject.
export type TextBinding = Readonly<{
  exchange: string;
  subject: string;
  from: string;
  recipient: string;
  threadId: string;
  expiresAt: number;
  // Optional presentation terms committed with the original exchange.
  readonly consentSha256?: string;
}>;

type Closed = 'held' | 'cancelled' | 'revoked' | 'expired' | 'unavailable';
type Input = { id: string; text: string };
type Message = Input & { at: string };
type Wake = { threadId: string; sourceId: string; eventId: string; human: { from: string; at: string; text: string } };
type Receipt = Wake & { contentSha256: string };
type Stored = { input: Message; contentSha256: string };
type State =
  | { phase: 'confirm' | 'connected' }
  | { phase: 'offering'; input: Message }
  | (Stored & { phase: 'queued' })
  | (Stored & { phase: 'consumed'; turnId: string })
  | (Stored & { phase: 'answered'; turnId: string; reply: string })
  | { phase: Closed };
type RecordState = { revision: number; binding: TextBinding; state: State };
type Consumption = { kind: 'consumed'; threadId: string; clientId: string; turnId: string };
type Reply = {
  kind: 'addressed-reply'; threadId: string; inputId: string; turnId: string; clientId: string;
  from: string; to: string; text: string;
};
type View = { state: Exclude<State['phase'], 'offering' | 'answered'> } | { state: 'answered'; reply: string };

export interface TextQueuePorts {
  // One store for this exchange across reopen. write atomically accepts only
  // the next revision; stale or unavailable storage must throw, never reset.
  read(): RecordState | undefined;
  write(row: RecordState): void;
  resolve(): TextBinding | 'revoked' | undefined;
  now(): number;
  originalTimestamp(inputId: string): string;
  // Inject the native wakeClientId function, never an ID supplied by a client.
  wakeClientId(wake: Wake): string;
  // Return the row actually stored, not an echoed request.
  submit(wake: Wake): Promise<Receipt>;
  // Process-local permission to check this exact queued revision before dispatch.
  onQueued?(receipt: Receipt, current: () => boolean): void;
}

const exact = (value: object, keys: string[]) =>
  !!value && !Array.isArray(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
const id = (value: string) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export const isAddressedText = (value: string) => typeof value === 'string' && !!value.trim() && value.length <= 2000;
const timestamp = (value: string) => typeof value === 'string' && value.length === 24 &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const same = (a: TextBinding, b: TextBinding) => a.exchange === b.exchange &&
  a.subject === b.subject && a.from === b.from && a.recipient === b.recipient &&
  a.threadId === b.threadId && a.expiresAt === b.expiresAt && a.consentSha256 === b.consentSha256;

export function wakeFor(binding: TextBinding, input: Message): Wake {
  const eventId = createHash('sha256').update(JSON.stringify([binding.exchange, input.id])).digest('hex');
  return { threadId: binding.threadId, sourceId: 'addressed-text', eventId,
    human: { from: binding.from, at: input.at, text: input.text } };
}

export function openAddressedText(ports: TextQueuePorts) {
  const saved = ports.read();
  const current = ports.resolve();
  const binding = saved?.binding ?? (current && current !== 'revoked' ? { ...current } : undefined);
  if (!binding || ![binding.exchange, binding.subject, binding.recipient, binding.threadId].every(id) ||
      !Number.isSafeInteger(binding.expiresAt) || !id(binding.from)) return undefined;

  const bound: TextBinding = Object.freeze({ ...binding });
  let revision = saved?.revision ?? 0;
  let state: State = saved?.state ?? { phase: 'confirm' };
  function save(next: State) {
    // After any uncertain write this handle must not offer again.
    state = { phase: 'held' };
    ports.write({ revision: revision + 1, binding: bound, state: next });
    revision++;
    state = next;
  }
  function stop(reason: Closed): View {
    save({ phase: reason });
    return { state: reason };
  }
  function check(row = ports.read()): View | undefined {
    if (row?.revision !== revision) state = { phase: 'held' };
    switch (state.phase) {
      case 'cancelled': case 'revoked': case 'expired': case 'held': case 'unavailable':
        return { state: state.phase };
    }
    const active = ports.resolve();
    if (active === 'revoked') return stop('revoked');
    if (!active || !same(bound, active)) return stop('unavailable');
    const now = ports.now();
    if (!Number.isFinite(now) || now >= bound.expiresAt) return stop('expired');
  }
  function view(): View {
    const closed = check();
    if (closed) return closed;
    if (state.phase === 'answered') return { state: 'answered', reply: state.reply };
    return { state: state.phase === 'offering' ? 'held' : state.phase };
  }

  function bindQueued() {
    if (state.phase !== 'queued' || !ports.onQueued) return;
    const { input, contentSha256 } = state;
    const queuedRevision = revision;
    ports.onQueued({ ...wakeFor(bound, input), contentSha256 }, () => {
      const row = ports.read();
      if (!row || check(row) || state.phase !== 'queued' || revision !== queuedRevision) return false;
      return same(bound, row.binding) && row.state.phase === 'queued' &&
        row.state.contentSha256 === contentSha256 && row.state.input.id === input.id &&
        row.state.input.at === input.at && row.state.input.text === input.text;
    });
  }

  if (!saved) save(state);
  // A lost acknowledgment is not permission to submit again.
  if (state.phase === 'offering') stop('held');
  check();
  bindQueued();

  async function send(request: Input): Promise<View> {
    const closed = check();
    if (closed) return closed;
    if (state.phase === 'confirm') return view();
    if (!exact(request, ['id', 'text']) || !id(request.id) || !isAddressedText(request.text)) return stop('held');
    const input = { id: request.id, text: request.text, at: ports.originalTimestamp(request.id) };
    const wake = wakeFor(bound, input);
    if (!timestamp(input.at)) return stop('held');
    if ('input' in state) {
      const prior = state.input;
      if (prior.id !== input.id || prior.at !== input.at || prior.text !== input.text) return stop('held');
      return view();
    }
    if (state.phase !== 'connected') return stop('held');
    save({ phase: 'offering', input });
    const blocked = check();
    if (blocked) return blocked;
    let receipt: Receipt;
    try {
      receipt = await ports.submit(wake);
    } catch {
      return check() ?? stop('held');
    }
    const ended = check();
    if (ended) return ended;
    const expected = wakeFor(bound, input);
    const actual = receipt?.human;
    if (!actual || !exact(actual, ['from', 'at', 'text']) ||
        receipt.threadId !== expected.threadId || receipt.sourceId !== expected.sourceId ||
        receipt.eventId !== expected.eventId || actual.from !== bound.from || actual.at !== input.at ||
        actual.text !== input.text) return stop('held');
    if (typeof receipt.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.contentSha256)) return stop('held');
    save({ phase: 'queued', input, contentSha256: receipt.contentSha256 });
    bindQueued();
    return view();
  }

  return {
    client: {
      view,
      isOffering: () => state.phase === 'offering',
      destination: () => check() ? undefined : bound.recipient,
      confirm() {
        if (!check() && state.phase === 'confirm') save({ phase: 'connected' });
        return view();
      },
      send,
      cancel: () => check() ?? stop('cancelled'),
    },
    evidence: {
      hold() { return check() ?? stop('held'); },
      // Only the observed native client ID on the *consuming* turn counts.
      consume(proof: Consumption) {
        if (check() || !('input' in state) || state.phase === 'offering' ||
            !exact(proof, ['kind', 'threadId', 'clientId', 'turnId']) || proof.kind !== 'consumed' ||
            proof.threadId !== bound.threadId || !id(proof.turnId) ||
            proof.clientId !== ports.wakeClientId(wakeFor(bound, state.input))) return false;
        if (state.phase !== 'queued') {
          if (state.turnId === proof.turnId) return true;
          stop('held');
          return false;
        }
        save({ ...state, phase: 'consumed', turnId: proof.turnId });
        return true;
      },
      reply(event: Reply) {
        // A turn can consume two exchanges with the same caller-chosen input ID.
        // Only the native ID also binds this reply to the specific exchange.
        if (check() || state.phase !== 'consumed' ||
            !exact(event, ['kind', 'threadId', 'inputId', 'turnId', 'clientId', 'from', 'to', 'text']) ||
            event.kind !== 'addressed-reply' || event.threadId !== bound.threadId ||
            event.inputId !== state.input.id || event.turnId !== state.turnId ||
            event.clientId !== ports.wakeClientId(wakeFor(bound, state.input)) ||
            event.from !== bound.recipient || event.to !== bound.subject || !isAddressedText(event.text)) return false;
        save({ ...state, phase: 'answered', reply: event.text });
        return true;
      },
    },
  };
}
