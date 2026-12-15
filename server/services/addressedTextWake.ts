import { wakeClientId, type WakeSources } from '../utils/wakeSources';
import { isAddressedText, openAddressedText, wakeFor, type TextQueuePorts } from './addressedTextQueue';
import { addressedTextStore } from './addressedTextStore';

const context = 'One addressed text input. Only an explicitly addressed text reply can be returned.';
type Owner = Pick<TextQueuePorts, 'now' | 'originalTimestamp' | 'resolve'> & {
  directory: string;
  exchange: string;
  wakes: WakeSources;
};
type ReceiptSet = { threadId: string; clientTurns: ReadonlyArray<{ clientId: string; turnId: string }> };
type ReplyCommand = { kind: 'addressed-reply'; clientId: string; inputId: string; text: string };
type RecipientTurn = { recipient: string; threadId: string; turnId: string };

// No registration or background dispatch. The owner supplies a verified
// binding and exact native receipt observations, never a transcript. Only
// client can be exposed to the bound subject; owner is a separate trust domain.
export function openTextWake(owner: Owner, mode: 'create' | 'reopen') {
  const { directory, exchange, wakes } = owner;
  const store = addressedTextStore(directory, exchange, mode);
  const queue = openAddressedText({
    ...store,
    now: () => owner.now(),
    originalTimestamp: id => owner.originalTimestamp(id),
    resolve() {
      const active = owner.resolve();
      if (active && active !== 'revoked' && active.exchange !== exchange) return;
      return active;
    },
    wakeClientId,
    onQueued(receipt, current) {
      wakes.bindAddressedInput(receipt, context, current);
    },
    async submit(input) {
      if (wakes.receiptFormat() !== 1) throw new Error('Wake store unavailable');
      const event = await wakes.ingest(input.threadId, input.sourceId, input.eventId, context, undefined, input.human);
      // A source may return its old row on ID reuse. Require the actual
      // human record (also compared field-for-field by the queue).
      if (!event.human || event.sender || event.message !== context || !event.contentSha256 ||
          (event.status !== 'pending' && event.status !== 'offered')) {
        throw new Error('Unverified human input');
      }
      return { ...event, human: event.human, contentSha256: event.contentSha256 };
    },
  });
  if (!queue) return;
  const { client, evidence } = queue;

  function reconcile(observed: ReceiptSet): boolean {
    const phase = client.view().state;
    if (phase !== 'queued' && phase !== 'consumed' && phase !== 'answered') return false;
    const row = store.read();
    if (!row || !('contentSha256' in row.state) || observed.threadId !== row.binding.threadId) return false;
    const wake = wakeFor(row.binding, row.state.input);
    const clientId = wakeClientId(wake);
    const matches = observed.clientTurns.filter(item => item.clientId === clientId);
    // Positive contradictions invalidate even a saved reply. An unrelated
    // in-flight ledger write must not hide them; absence alone proves nothing.
    if (matches.length > 1 || (matches.length === 1 && 'turnId' in row.state &&
        row.state.turnId !== matches[0].turnId)) {
      evidence.hold();
      return false;
    }
    const event = wakes.storedInput(wake.threadId, wake.sourceId, wake.eventId, context);
    if (!event || wakes.receiptFormat() !== 1) return false;
    if (event.contentSha256 !== row.state.contentSha256 ||
        event.status === 'held' || event.status === 'refused') {
      evidence.hold();
      return false;
    }
    if (event.status !== 'admitted' || !event.turnId || !matches.length) return false;
    if (event.turnId !== matches[0].turnId) {
      evidence.hold();
      return false;
    }
    return evidence.consume({ kind: 'consumed', threadId: wake.threadId, clientId, turnId: event.turnId });
  }

  async function inspect(): Promise<ReceiptSet | undefined> {
    const phase = client.view().state;
    if (phase !== 'queued' && phase !== 'consumed' && phase !== 'answered') return;
    const row = store.read();
    if (!row || !('contentSha256' in row.state)) return;
    const { threadId, sourceId, eventId } = wakeFor(row.binding, row.state.input);
    // A busy or timed-out read supplies no proof. Still reconcile any
    // negative evidence in the durable ledger, without retrying the read.
    const clientTurns = await wakes.inspectInputTurns(threadId, sourceId, eventId).catch(() => []);
    return { threadId, clientTurns };
  }

  async function observe() {
    const receipts = await inspect();
    return !!receipts && reconcile(receipts);
  }

  // current is the trusted recipient's execution context, not command data.
  // No target selection by latest turn, speaker text, or phone-supplied ID.
  async function publish(current: () => RecipientTurn | undefined, command: ReplyCommand) {
    if (!command || Array.isArray(command) || Object.keys(command).length !== 4 ||
        !['kind', 'clientId', 'inputId', 'text'].every(key => Object.prototype.hasOwnProperty.call(command, key))) return false;
    const { kind, inputId, clientId, text } = command;
    if (kind !== 'addressed-reply' || !isAddressedText(text) || client.view().state !== 'consumed') return false;
    const row = store.read();
    if (!row || row.state.phase !== 'consumed' || inputId !== row.state.input.id ||
        clientId !== wakeClientId(wakeFor(row.binding, row.state.input))) return false;
    const { threadId, recipient: from, subject: to } = row.binding;
    const { turnId } = row.state;
    const matches = (turn: RecipientTurn | undefined) => turn?.recipient === from &&
      turn.threadId === threadId && turn.turnId === turnId;
    if (!matches(current())) return false;
    const receipts = await inspect();
    if (!receipts || !reconcile(receipts) || !matches(current())) return false;
    return evidence.reply({ kind, inputId, clientId, threadId, turnId, from, to, text });
  }

  return { client, owner: { reconcile, reply: evidence.reply }, bridge: { observe, publish } };
}
