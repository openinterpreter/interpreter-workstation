import { createHash } from 'node:crypto';
import { isAddressedText, type TextBinding } from './addressedTextQueue';
import { openTextWake } from './addressedTextWake';

const scope = 'one-text-exchange';
type Grant = TextBinding & { publicLabel: string; scope: typeof scope };
const inputFor = (exchange: string) =>
  createHash('sha256').update(JSON.stringify(['phone-input', exchange])).digest('hex');
type Wake = NonNullable<ReturnType<typeof openTextWake>>;
type QueueView = ReturnType<Wake['client']['view']>;
export type PhoneView =
  | { state: Exclude<QueueView['state'], 'answered'> | 'sending' }
  | { state: 'answered'; reply: string };
type Ports = Omit<Parameters<typeof openTextWake>[0], 'resolve'> & {
  // Trusted owner only: verified subject, approved public name and server ID.
  // Never resolve an intent, pasted string or caller-selected destination here.
  resolve(): Grant | 'revoked' | undefined;
};

function bindingFor(grant: Grant): TextBinding | undefined {
  const { publicLabel, exchange, subject, from, recipient, threadId, expiresAt } = grant;
  const inputId = inputFor(exchange);
  if (grant.scope !== scope || typeof publicLabel !== 'string' || !publicLabel || publicLabel.length > 80 ||
      publicLabel.trim() !== publicLabel || /[\p{C}\p{Zl}\p{Zp}]/u.test(publicLabel) ||
      [exchange, subject, from, recipient, threadId, inputId].includes(publicLabel)) return;
  const consentSha256 = createHash('sha256').update(JSON.stringify([scope, publicLabel, inputId])).digest('hex');
  return { exchange, subject, from, recipient, threadId, expiresAt, consentSha256 };
}

// Offline single-writer adapter. Only the phone facet goes to the confirmed
// subject. A screen owns its handle: switching screens invalidates old actions.
// No async callback carries content; read the current view after completion.
export function createPhoneSlot() {
  let current: symbol | undefined;
  function open(ports: Ports, mode: 'create' | 'reopen') {
    const token = Symbol();
    current = token;
    let grant: Grant | undefined;
    let wake: Wake | undefined;
    let shown = false;
    let pending = false;
    let failed = false;
    try {
      wake = openTextWake({
        directory: ports.directory, exchange: ports.exchange, wakes: ports.wakes,
        now: () => ports.now(), originalTimestamp: id => ports.originalTimestamp(id),
        resolve() {
          const active = ports.resolve();
          if (!active || active === 'revoked') return active;
          grant = { ...active };
          return bindingFor(grant);
        },
      }, mode);
    } catch { failed = true; }

    function view(): PhoneView {
      if (current !== token) return { state: 'unavailable' };
      if (failed) return { state: 'held' };
      if (!wake) return { state: 'unavailable' };
      try {
        const result = wake.client.view();
        // The queue maps a persisted, unacknowledged offer to held on
        // restart. Distinguish a live call from that ambiguous outcome.
        if (pending && result.state === 'held' && wake.client.isOffering()) return { state: 'sending' };
        if (result.state === 'answered') return { state: 'answered', reply: result.reply };
        return { state: result.state };
      } catch {
        failed = true;
        return { state: 'held' };
      }
    }

    const phone = {
      view,
      consent() {
        if (view().state !== 'confirm' || !grant) return;
        shown = true;
        return { publicLabel: grant.publicLabel, scope } as const;
      },
      confirm() {
        if (current !== token || !shown || failed) return;
        try { wake?.client.confirm(); } catch { failed = true; }
      },
      async send(text: string) {
        if (current !== token || pending || failed || !wake || !grant) return;
        try {
          if (wake.client.view().state !== 'connected') return;
          // Let the queue persist a hold for invalid drafts without ever
          // presenting them as in flight. Do not normalize valid text.
          pending = isAddressedText(text);
          await wake.client.send({ id: inputFor(grant.exchange), text });
        } catch { failed = true; }
        finally { pending = false; }
      },
      cancel() {
        if (current !== token || failed) return;
        // Suppress later results, not a recall of already offered input.
        try { wake?.client.cancel(); } catch { failed = true; }
      },
    };
    return { phone, owner: wake && { ...wake.bridge, inputId: inputFor(ports.exchange) } };
  }
  return { open, clear() { current = undefined; } };
}
