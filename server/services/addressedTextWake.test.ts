import { afterEach, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ADDRESSED_TEXT_CONTEXT, WakeSourceCancelledError, WakeSources, wakeClientId, type WakeNative,
} from '../utils/wakeSources';
import { wakeFor, type TextBinding } from './addressedTextQueue';
import { openTextWake } from './addressedTextWake';
import { createPhoneSlot } from './addressedTextPhone';

const at = '2030-02-03T12:00:00.000Z';
const binding = {
  exchange: 'exchange-a', subject: 'reader', from: 'sample-reader',
  recipient: 'recipient', threadId: 'thread', expiresAt: Date.parse(at) + 60_000,
};
const second = { ...binding, exchange: 'exchange-b' };
const input = { id: 'same-id', text: '  First line\nsecond line  ' };
const recipientTurn = () => ({ recipient: binding.recipient, threadId: binding.threadId, turnId: 'later' });
const commandFor = (clientId: string, inputId = input.id, text = 'Reply A') =>
  ({ kind: 'addressed-reply' as const, clientId, inputId, text });
const reply = (clientId: string, text = 'Reply A') => ({
  kind: 'addressed-reply' as const, threadId: binding.threadId, inputId: input.id,
  turnId: 'later', clientId, from: binding.recipient, to: binding.subject, text,
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

// Two independent on-disk ledgers. The only native peer is a scripted driver;
// no accounts, app-server, background ticks or thread history.
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'text-wake-'));
  const directory = mkdtempSync(join(root, 'records-'));
  const offers: Array<{ clientId: string; message: string; context?: string }> = [];
  const observed = { threadId: binding.threadId, clientTurns: [] as Array<{ clientId: string; turnId: string }> };
  const env = { now: Date.parse(at), stamp: at, revoked: false };
  const native: WakeNative = {
    async inspect() {
      return { activeTurnId: 'offered', messages: [], clientTurns: observed.clientTurns,
        clientIds: observed.clientTurns.map(item => item.clientId) };
    },
    async steer(_threadId, turn, message, clientId, context) {
      if (!clientId) throw new Error('No native ID');
      offers.push({ clientId, message, context });
      return turn;
    },
    async start() { throw new Error('Expected steer'); },
  };
  const make = () => new WakeSources(native, root, 30_000, { intervalMs: 0, followUpMs: 0 });
  let wakes = make();
  cleanups.push(async () => {
    try { await wakes.stop(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  await wakes.initialize();
  async function restart() {
    await wakes.stop();
    wakes = make();
    await wakes.initialize();
  }
  function open(selected: TextBinding = binding, mode: 'create' | 'reopen' = 'reopen', ledger = wakes) {
    return openTextWake({
      directory, exchange: selected.exchange, wakes: ledger,
      resolve: () => env.revoked ? 'revoked' : selected,
      now: () => env.now, originalTimestamp: () => env.stamp,
    }, mode)!;
  }
  async function enqueue(selected = binding, text = input.text) {
    const session = open(selected, 'create');
    expect(session.client.confirm().state).toBe('connected');
    expect((await session.client.send({ ...input, text })).state).toBe('queued');
    return session;
  }
  async function consume() {
    for (const { clientId } of offers) observed.clientTurns.push({ clientId, turnId: 'later' });
    await wakes.tick();
  }
  return { directory, open, restart, enqueue, consume, observed, offers, env, native, get wakes() { return wakes; } };
}

async function phoneFixture() {
  const f = await fixture();
  const slot = createPhoneSlot();
  const consent = { publicLabel: 'Sample Desk', scope: 'one-text-exchange' as const };
  const grant = { ...binding, ...consent };
  function attach(mode: 'create' | 'reopen', selected = grant) {
    return slot.open({
      directory: f.directory, exchange: selected.exchange, wakes: f.wakes,
      resolve: () => f.env.revoked ? 'revoked' : selected,
      now: () => f.env.now, originalTimestamp: () => f.env.stamp,
    }, mode);
  }
  function connect() {
    const session = attach('create');
    expect(session.phone.view()).toEqual({ state: 'confirm' });
    expect(session.phone.consent()).toEqual(consent);
    session.phone.confirm();
    expect(session.phone.view()).toEqual({ state: 'connected' });
    return session;
  }
  return { f, slot, grant, attach, connect };
}

test('phone: show scope, confirm, send once and project only the addressed reply across restart', async () => {
  const { f, attach } = await phoneFixture();
  const { phone, owner } = attach('create');
  const inputId = owner!.inputId;
  expect(Object.keys(phone).sort()).toEqual(['cancel', 'confirm', 'consent', 'send', 'view']);
  phone.confirm(); // No destination has been displayed yet.
  await phone.send(input.text);
  phone.confirm(); // A premature Send is not a display action.
  expect(phone.view()).toEqual({ state: 'confirm' });
  expect(phone.consent()).toEqual({ publicLabel: 'Sample Desk', scope: 'one-text-exchange' });
  await phone.send(input.text);
  phone.confirm();
  expect(phone.view()).toEqual({ state: 'connected' });
  expect(f.wakes.list(binding.threadId).events).toHaveLength(0);
  const pending = phone.send(input.text);
  expect(phone.view()).toEqual({ state: 'sending' });
  await phone.send('second tap');
  expect(await pending).toBeUndefined();
  expect(phone.view()).toEqual({ state: 'queued' });
  await f.restart();
  const next = attach('reopen');
  expect(next.owner!.inputId).toBe(inputId);
  await next.phone.send('not a second message');
  await f.wakes.tick();
  expect(f.offers).toHaveLength(1);
  const [{ clientId, message }] = f.offers;
  expect(message).toBe('Text from sample-reader\n' + at + '\n\n' + input.text);
  const addressed = commandFor(clientId, inputId);
  expect(await next.owner!.publish(recipientTurn, addressed)).toBeFalse();
  expect(await next.owner!.observe()).toBeFalse();
  expect(next.phone.view()).toEqual({ state: 'queued' });
  await f.consume();
  expect(await next.owner!.observe()).toBeTrue();
  expect(next.phone.view()).toEqual({ state: 'consumed' });
  const redirected = { ...addressed, to: 'someone-else' };
  expect(await next.owner!.publish(recipientTurn, redirected)).toBeFalse();
  expect(await next.owner!.publish(recipientTurn, commandFor(clientId))).toBeFalse();
  expect(await next.owner!.publish(recipientTurn, addressed)).toBeTrue();
  await f.restart();
  const last = attach('reopen');
  expect(last.phone.view()).toEqual({ state: 'answered', reply: 'Reply A' });
  f.env.revoked = true;
  expect(last.phone.view()).toEqual({ state: 'revoked' });
  expect(f.offers).toHaveLength(1);
});

test('phone: a same-label switch drops stale actions and the pending completion carries no view', async () => {
  const { f, slot, connect, attach, grant } = await phoneFixture();
  const { phone } = connect();
  const pending = phone.send(input.text);
  const replacement = attach('create', { ...grant, exchange: second.exchange });
  phone.confirm();
  phone.cancel();
  expect(await pending).toBeUndefined();
  expect(phone.view()).toEqual({ state: 'unavailable' });
  expect(phone.consent()).toBeUndefined();
  expect(replacement.phone.consent()).toEqual({ publicLabel: grant.publicLabel, scope: grant.scope });
  slot.clear();
  replacement.phone.confirm();
  await replacement.phone.send('stale');
  expect(replacement.phone.view()).toEqual({ state: 'unavailable' });
  expect(attach('reopen').phone.view()).toEqual({ state: 'queued' });
  await f.wakes.tick();
  expect(f.offers.map(item => item.message)).toEqual(['Text from sample-reader\n' + at + '\n\n' + input.text]);
});

for (const state of ['cancelled', 'expired', 'revoked'] as const) {
  test('phone: ' + state + ' during send suppresses late receipts even on reopen', async () => {
    const { f, connect, attach } = await phoneFixture();
    const { phone, owner } = connect();
    const inputId = owner!.inputId;
    const pending = phone.send(input.text);
    if (state === 'cancelled') phone.cancel();
    if (state === 'expired') f.env.now = binding.expiresAt;
    if (state === 'revoked') f.env.revoked = true;
    await pending;
    expect(phone.view()).toEqual({ state });
    f.env.revoked = false;
    f.env.now = Date.parse(at);
    await f.restart();
    await f.wakes.tick();
    expect(f.offers).toHaveLength(0);
    const next = attach('reopen');
    await f.wakes.tick();
    expect(f.offers).toHaveLength(0);
    expect(await next.owner!.observe()).toBeFalse();
    const clientId = wakeClientId(wakeFor(binding, { ...input, id: inputId, at }));
    expect(await next.owner!.publish(recipientTurn, commandFor(clientId, inputId))).toBeFalse();
    expect(next.phone.view()).toEqual({ state });
  });
}

for (const key of ['publicLabel', 'recipient', 'subject'] as const) {
  test('phone: changed ' + key + ' cannot inherit consent across reopen', async () => {
    const { f, connect, attach, grant } = await phoneFixture();
    connect();
    await f.restart();
    const rebound = attach('reopen', { ...grant, [key]: 'replacement' });
    await rebound.phone.send(input.text);
    expect(rebound.phone.view()).toEqual({ state: 'unavailable' });
    expect(attach('reopen').phone.view()).toEqual({ state: 'unavailable' });
    expect(f.wakes.list(binding.threadId).events).toHaveLength(0);
  });
}

test('phone: changed terms before confirmation and invalid labels cannot be displayed as consent', async () => {
  const { f, attach, grant } = await phoneFixture();
  for (const publicLabel of ['', binding.recipient, 'Bad\nName', 'Other\u202eDesk']) {
    expect(attach('create', { ...grant, publicLabel }).phone.view()).toEqual({ state: 'unavailable' });
  }
  const { phone } = attach('create');
  expect(phone.consent()?.publicLabel).toBe('Sample Desk');
  grant.publicLabel = 'Another Desk';
  phone.confirm();
  expect(phone.view()).toEqual({ state: 'unavailable' });
  expect(f.offers).toHaveLength(0);
});

test('phone: no fallback to an exchange created without display consent', async () => {
  const { f, attach } = await phoneFixture();
  f.open(binding, 'create').client.confirm();
  expect(attach('reopen').phone.view()).toEqual({ state: 'unavailable' });
});

test('phone: conflicting receipt removes a previously visible reply even after reopen', async () => {
  const { f, connect, attach } = await phoneFixture();
  const { phone, owner } = connect();
  await phone.send('😀'.repeat(1000));
  await f.wakes.tick();
  await f.consume();
  const { clientId } = f.offers[0];
  expect(await owner!.observe()).toBeTrue();
  expect(await owner!.publish(recipientTurn, commandFor(clientId, owner!.inputId))).toBeTrue();
  expect(phone.view()).toEqual({ state: 'answered', reply: 'Reply A' });
  f.observed.clientTurns.push({ clientId, turnId: 'contradiction' });
  expect(await owner!.observe()).toBeFalse();
  expect(phone.view()).toEqual({ state: 'held' });
  await f.restart();
  expect(attach('reopen').phone.view()).toEqual({ state: 'held' });
});

test('phone: lost acknowledgment never exposes the failure or retries after reopen', async () => {
  const { f, connect, attach } = await phoneFixture();
  const { phone } = connect();
  const ingest = f.wakes.ingestAddressedInput.bind(f.wakes);
  const fault = spyOn(f.wakes, 'ingestAddressedInput').mockImplementation(async (...args) => {
    await ingest(...args);
    throw new Error('private error');
  });
  try {
    await phone.send(input.text);
    expect(phone.view()).toEqual({ state: 'held' });
    await phone.send(input.text);
    expect(fault).toHaveBeenCalledTimes(1);
  } finally { fault.mockRestore(); }
  await f.restart();
  const reopened = attach('reopen');
  await reopened.phone.send(input.text);
  expect(reopened.phone.view()).toEqual({ state: 'held' });
  await f.wakes.tick();
  expect(f.offers).toHaveLength(0);
});

for (const [name, draft] of [['2001 UTF-16 units', '😀'.repeat(1000) + 'x'], ['blank', ' \t\n ']]) {
  test('phone: ' + name + ' holds immediately without submission or automatic retry', async () => {
    const { f, connect, attach } = await phoneFixture();
    const { phone } = connect();
    const pending = phone.send(draft);
    const immediate = phone.view();
    await pending;
    expect(immediate).toEqual({ state: 'held' });
    expect(phone.view()).toEqual({ state: 'held' });
    await f.restart();
    const next = attach('reopen');
    await next.phone.send(input.text);
    expect(next.phone.view()).toEqual({ state: 'held' });
    expect(f.wakes.list(binding.threadId).events).toHaveLength(0);
  });
}

test('phone: refused original timestamp never looks like an in-flight offer', async () => {
  const { f, connect } = await phoneFixture();
  const { phone } = connect();
  f.env.stamp = 'invalid';
  const pending = phone.send(input.text);
  expect(phone.view()).toEqual({ state: 'held' });
  await pending;
  expect(phone.view()).toEqual({ state: 'held' });
  expect(f.wakes.list(binding.threadId).events).toHaveLength(0);
});

test('phone: valid untrimmed text at the limit shows sending then queues exactly once', async () => {
  const { f, connect } = await phoneFixture();
  const { phone } = connect();
  const draft = ' ' + '😀'.repeat(999) + '\n';
  const pending = phone.send(draft);
  expect(phone.view()).toEqual({ state: 'sending' });
  await pending;
  expect(phone.view()).toEqual({ state: 'queued' });
  await f.wakes.tick();
  expect(f.offers.map(item => item.message)).toEqual(['Text from sample-reader\n' + at + '\n\n' + draft]);
});

test('bridge: only the exchange-specific native ID can address two inputs consumed together', async () => {
  const f = await fixture();
  const a = await f.enqueue();
  const b = await f.enqueue(second);
  await f.wakes.tick();
  await f.consume();
  const [left, right] = f.offers;
  expect(left.clientId).not.toBe(right.clientId);
  expect(await a.bridge.observe()).toBeTrue();
  expect(await b.bridge.observe()).toBeTrue();
  await f.restart();
  const reopened = f.open(second);
  const own = commandFor(right.clientId, input.id, '  Reply B\n');
  expect(await reopened.bridge.publish(recipientTurn, commandFor(left.clientId))).toBeFalse();
  for (const changed of [{ threadId: 'another' }, { recipient: 'another' }, { turnId: 'offered' }]) {
    expect(await reopened.bridge.publish(() => ({ ...recipientTurn(), ...changed }), own)).toBeFalse();
  }
  expect(reopened.client.view()).toEqual({ state: 'consumed' });
  const pending = reopened.bridge.publish(recipientTurn, own);
  own.text = 'Changed after dispatch';
  expect(await pending).toBeTrue();
  expect(await reopened.bridge.publish(recipientTurn, own)).toBeFalse();
  await f.restart();
  expect(f.open().client.view()).toEqual({ state: 'consumed' });
  expect(f.open(second).client.view()).toEqual({ state: 'answered', reply: '  Reply B\n' });
  expect(f.offers).toHaveLength(2);
});

test('bridge: no stale proof on reopen, busy inspection, missing exact match or failed read', async () => {
  const f = await fixture();
  const session = await f.enqueue();
  await f.wakes.tick();
  await f.consume();
  const { clientId, message } = f.offers[0];
  const command = commandFor(clientId);
  const notProof = { activeTurnId: 'later', messages: [message], messageTurnIds: ['later'], clientIds: [clientId] };
  const inspect = spyOn(f.native, 'inspect');
  try {
    inspect.mockResolvedValueOnce(notProof);
    expect(await session.bridge.observe()).toBeFalse();
    expect(session.client.view()).toEqual({ state: 'queued' });
    expect(await session.bridge.observe()).toBeTrue();
    await f.restart();
    const { bridge, client } = f.open();
    inspect.mockResolvedValueOnce(notProof);
    expect(await bridge.publish(recipientTurn, command)).toBeFalse();
    inspect.mockRejectedValueOnce(new Error('inspection unavailable'));
    expect(await bridge.publish(recipientTurn, command)).toBeFalse();
    const prior = bridge.observe();
    const concurrent = bridge.publish(recipientTurn, command);
    expect(await prior).toBeTrue();
    expect(await concurrent).toBeFalse();
    expect(client.view()).toEqual({ state: 'consumed' });
    expect(await bridge.publish(recipientTurn, command)).toBeTrue();
  } finally { inspect.mockRestore(); }
});

for (const reason of ['cancelled', 'revoked', 'expired', 'recipient changed', 'duplicate receipt']) {
  test('bridge: ' + reason + ' during inspection prevents a late reply across restart', async () => {
    const { f, connect, attach } = await phoneFixture();
    const { phone, owner } = connect();
    await phone.send(input.text);
    await f.wakes.tick();
    await f.consume();
    expect(await owner!.observe()).toBeTrue();
    const actor = recipientTurn();
    const { clientId } = f.offers[0];
    let finish!: () => void;
    const delayed = new Promise<void>(resolve => { finish = resolve; });
    const inspect = spyOn(f.native, 'inspect').mockImplementationOnce(async () => {
      await delayed;
      return { messages: [], clientTurns: f.observed.clientTurns };
    });
    try {
      const pending = owner!.publish(() => actor, commandFor(clientId, owner!.inputId));
      expect(inspect).toHaveBeenCalledTimes(1);
      if (reason === 'cancelled') phone.cancel();
      if (reason === 'revoked') f.env.revoked = true;
      if (reason === 'expired') f.env.now = binding.expiresAt;
      if (reason === 'recipient changed') actor.recipient = 'replacement';
      if (reason === 'duplicate receipt') f.observed.clientTurns.push({ clientId, turnId: 'later' });
      finish();
      expect(await pending).toBeFalse();
    } finally { finish(); inspect.mockRestore(); }
    f.env.revoked = false;
    f.env.now = Date.parse(at);
    await f.restart();
    const state = reason === 'recipient changed' ? 'consumed' : reason === 'duplicate receipt' ? 'held' : reason;
    expect(attach('reopen').phone.view()).toEqual({ state });
    expect(f.offers).toHaveLength(1);
  });
}

const reminder = { kind: 'schedule' as const, id: 'addressed-text', threadId: binding.threadId, message: 'reminder' };

for (const withdraw of [false, true]) {
  test('cancelled reminder before a new exchange: ' + (withdraw ? 'withdrawn' : 'authorized'), async () => {
    const f = await fixture();
    await f.wakes.put({ ...reminder, at: new Date(Date.now() + 3600_000).toISOString() });
    await f.wakes.cancel(binding.threadId, reminder.id);
    await f.restart();
    const wake = wakeFor(binding, { ...input, at });
    // Even identical fields do not make generic ingestion an owner submission.
    await expect(f.wakes.ingest(wake.threadId, reminder.id, 'ordinary', 'generic'))
      .rejects.toThrow(WakeSourceCancelledError);
    await expect(f.wakes.ingestBatch(wake.threadId, reminder.id, [
      { id: wake.eventId, message: ADDRESSED_TEXT_CONTEXT, human: wake.human },
    ])).rejects.toThrow(WakeSourceCancelledError);
    expect(f.wakes.list(binding.threadId).events).toHaveLength(0);
    await f.enqueue();
    expect(f.wakes.list(binding.threadId).events).toHaveLength(1);
    await f.restart();
    f.env.revoked = withdraw;
    const session = f.open();
    expect(session.client.view().state).toBe(withdraw ? 'revoked' : 'queued');
    await f.wakes.tick();
    await f.consume();
    expect(f.offers.map(o => o.clientId)).toEqual(withdraw ? [] : [wakeClientId(wake)]);
    expect(f.wakes.list(binding.threadId).sources[0].status).toBe('cancelled');
    await f.restart();
    f.env.revoked = false;
    expect(f.open().owner.reconcile(f.observed)).toBe(!withdraw);
    expect(f.open().client.view().state).toBe(withdraw ? 'revoked' : 'consumed');
    await f.wakes.tick();
    expect(f.offers).toHaveLength(withdraw ? 0 : 1);
  });
}

test('owner ingestion requires a human and exchange key and cannot dispatch on its own', async () => {
  const f = await fixture();
  const { threadId, eventId, human } = wakeFor(binding, { ...input, at });
  await expect(f.wakes.ingestAddressedInput(threadId, 'ordinary', human)).rejects.toThrow('Invalid wake event');
  await expect(f.wakes.ingestAddressedInput(threadId, eventId, { ...human, from: '' }))
    .rejects.toThrow('Invalid wake event');
  expect(f.wakes.list(threadId).events).toHaveLength(0);
  await f.wakes.ingestAddressedInput(threadId, eventId, human);
  await f.wakes.tick();
  await f.restart();
  await f.wakes.tick();
  expect(f.offers).toHaveLength(0);
  expect(f.wakes.list(threadId).events[0].status).toBe('pending');
});

test('restart: same-name schedule fires independently of withdrawn addressed input', async () => {
  const f = await fixture();
  await f.wakes.put({ ...reminder, at: new Date(Date.now() - 1000).toISOString() });
  (await f.enqueue()).client.cancel();
  await f.restart();
  await f.wakes.tick();
  await f.consume();
  expect(f.offers.map(o => o.clientId)).toEqual([wakeClientId({
    threadId: binding.threadId, sourceId: reminder.id, eventId: 'addressed-text-1',
  })]);
  expect(f.wakes.list(binding.threadId).sources[0].status).toBe('delivered');
  expect(f.open().client.view().state).toBe('cancelled');
});

test('restart: addressed admission does not consume a future same-name schedule', async () => {
  const f = await fixture();
  const future = new Date(Date.now() + 3600_000).toISOString();
  await f.wakes.put({ ...reminder, at: future });
  await f.enqueue();
  await f.restart();
  f.open();
  await f.wakes.tick();
  await f.consume();
  expect(f.offers).toHaveLength(1);
  expect(f.wakes.list(binding.threadId).sources[0]).toMatchObject({ status: 'waiting', nextAt: future, sequence: 0 });
});

test('restart: cancelling a same-name schedule cannot delete a queued addressed input', async () => {
  const f = await fixture();
  await f.wakes.put({ ...reminder, at: new Date(Date.now() + 3600_000).toISOString() });
  await f.enqueue();
  await f.wakes.cancel(binding.threadId, reminder.id);
  await f.restart();
  f.open();
  await f.wakes.tick();
  expect(f.offers.map(o => o.clientId)).toEqual([wakeClientId(wakeFor(binding, { ...input, at }))]);
});

test('restart: an ordinary wake sharing the source name still delivers alongside a withdrawn input', async () => {
  const f = await fixture();
  const session = await f.enqueue();
  session.client.cancel();
  const ordinary = { threadId: binding.threadId, sourceId: 'addressed-text', eventId: 'ordinary' };
  const hashed = { ...ordinary, eventId: 'a'.repeat(64) };
  // A human with a hash-shaped key and changed context is not an ordinary reminder.
  await f.wakes.ingest(ordinary.threadId, ordinary.sourceId, 'b'.repeat(64), 'different', undefined,
    { from: binding.from, at, text: input.text });
  await f.wakes.ingest(ordinary.threadId, ordinary.sourceId, ordinary.eventId, 'reminder');
  await f.wakes.ingest(hashed.threadId, hashed.sourceId, hashed.eventId, 'second reminder');
  await f.restart();
  await f.wakes.tick();
  expect(f.offers.map(o => o.clientId)).toEqual([wakeClientId(ordinary), wakeClientId(hashed)]);
  expect(f.offers[0].message).toEndWith('reminder');
  expect(f.open().client.view().state).toBe('cancelled');
});

test('restart: a same-label replacement cannot release the old input or block another wake', async () => {
  const { f, connect, attach, grant } = await phoneFixture();
  const first = connect();
  await first.phone.send(input.text);
  await f.restart();
  const other = attach('create', { ...grant, exchange: second.exchange });
  expect(other.phone.consent()?.publicLabel).toBe(grant.publicLabel);
  other.phone.confirm();
  await other.phone.send(input.text);
  await f.wakes.ingest(binding.threadId, 'ordinary', 'next', 'unrelated');
  await f.wakes.tick();
  expect(f.offers.map(o => o.clientId)).toEqual([
    wakeClientId(wakeFor(second, { ...input, id: other.owner!.inputId, at })),
    wakeClientId({ threadId: binding.threadId, sourceId: 'ordinary', eventId: 'next' }),
  ]);
  f.env.revoked = true;
  expect(attach('reopen').phone.view().state).toBe('revoked');
  f.env.revoked = false;
  await f.restart();
  expect(attach('reopen').phone.view().state).toBe('revoked');
  await f.wakes.tick();
  expect(f.offers).toHaveLength(2);
});

for (const route of ['start', 'steer'] as const) {
  test('restart: withdrawal during native ' + route + ' wait prevents handoff', async () => {
    const f = await fixture();
    await f.enqueue();
    await f.restart();
    const next = f.open();
    let waits = 0;
    async function dispatch(check?: () => void) {
      await Promise.resolve();
      waits++;
      f.env.revoked = true;
      check?.();
      f.offers.push({ clientId: 'unexpected', message: 'unexpected' });
      return 'unexpected';
    }
    if (route === 'start') {
      f.native.inspect = async () => ({ messages: [], clientIds: [] });
      f.native.start = (_thread, _message, _id, _context, check) => dispatch(check);
    } else {
      f.native.steer = (_thread, _turn, _message, _id, _context, check) => dispatch(check);
    }
    await f.wakes.tick();
    expect(waits).toBe(1);
    expect(f.offers).toHaveLength(0);
    expect(next.client.view().state).toBe('revoked');
    await f.restart();
    await f.wakes.tick();
    expect(waits).toBe(1);
  });
}

test('restart: an uncertain offer stays in custody for a late receipt, not a second send', async () => {
  const f = await fixture();
  const session = await f.enqueue();
  const steer = f.native.steer;
  f.native.steer = async (...args) => {
    await steer(...args);
    throw new Error('lost response');
  };
  await f.wakes.tick();
  expect(f.offers).toHaveLength(1);
  session.client.cancel();
  await f.restart();
  const next = f.open();
  await f.wakes.tick();
  expect(f.wakes.list(binding.threadId).events[0].status).toBe('offered');
  await f.consume();
  expect(f.wakes.list(binding.threadId).events[0].status).toBe('admitted');
  expect(next.client.view().state).toBe('cancelled');
  expect(f.offers).toHaveLength(1);
});

test('restart: the same key in a different ledger cannot release a changed human body', async () => {
  const a = await fixture();
  const b = await fixture();
  await a.enqueue();
  await b.enqueue(binding, 'Other body');
  await b.restart();
  a.open(binding, 'reopen', b.wakes);
  await b.wakes.tick();
  expect(b.offers).toHaveLength(0);
});

test('a queued human message survives restart; neither steer nor admission is a reply', async () => {
  const f = await fixture();
  const first = await f.enqueue();
  expect(f.offers).toHaveLength(0);
  await f.restart();
  await f.wakes.tick();
  expect(f.offers).toHaveLength(0);
  const next = f.open();
  expect(await next.client.send(input)).toEqual({ state: 'queued' });
  await f.wakes.tick();
  expect(f.offers).toHaveLength(1);
  const { clientId, message, context } = f.offers[0];
  expect(message).toBe('Text from sample-reader\n' + at + '\n\n' + input.text);
  expect(context).toStartWith('[Wake event addressed-text/');
  expect(context).not.toContain(input.text);
  const offered = { threadId: binding.threadId, clientTurns: [{ clientId, turnId: 'offered' }] };
  expect(next.owner.reconcile(offered)).toBeFalse();
  expect(next.owner.reply(reply(clientId))).toBeFalse();
  await f.consume();
  expect(next.owner.reconcile({ ...f.observed, threadId: 'another' })).toBeFalse();
  expect(next.owner.reconcile({ threadId: binding.threadId, clientTurns: [] })).toBeFalse();
  expect(next.client.view()).toEqual({ state: 'queued' });
  expect(next.owner.reconcile(f.observed)).toBeTrue();
  expect(first.client.view()).toEqual({ state: 'held' });
  await f.restart();
  const consumed = f.open();
  expect(consumed.client.view()).toEqual({ state: 'consumed' });
  expect(consumed.owner.reply({ ...reply(clientId), turnId: 'offered' })).toBeFalse();
  expect(consumed.owner.reply(reply(clientId))).toBeTrue();
  await f.restart();
  expect(await f.open().client.send(input)).toEqual({ state: 'answered', reply: 'Reply A' });
  expect(f.open().owner.reply(reply(clientId, 'Replacement'))).toBeFalse();
  await f.wakes.tick();
  expect(f.offers).toHaveLength(1);
  expect(f.wakes.list(binding.threadId).events).toHaveLength(1);
  f.env.revoked = true;
  expect(f.open().client.view()).toEqual({ state: 'revoked' });
  f.env.revoked = false;
  expect(f.open().client.view()).toEqual({ state: 'revoked' });
});

for (const body of [input.text, 'Different']) {
  test('same turn and caller ID; replies isolated with ' + (body === input.text ? 'equal' : 'different') + ' bodies', async () => {
    const f = await fixture();
    await f.enqueue();
    await f.enqueue(second, body);
    await f.wakes.tick();
    await f.wakes.tick();
    expect(f.offers).toHaveLength(2);
    const [a, b] = f.offers.map(item => item.clientId);
    expect(a).not.toBe(b);
    await f.consume();
    await f.restart();
    for (const selected of [binding, second]) expect(f.open(selected).owner.reconcile(f.observed)).toBeTrue();
    expect(f.open().owner.reply(reply(a))).toBeTrue();
    for (const id of [a, '', input.id]) expect(f.open(second).owner.reply(reply(id))).toBeFalse();
    expect(f.open(second).client.view()).toEqual({ state: 'consumed' });
    expect(f.open(second).owner.reply(reply(b, 'Reply B'))).toBeTrue();
    await f.restart();
    expect(f.open().client.view()).toEqual({ state: 'answered', reply: 'Reply A' });
    expect(f.open(second).client.view()).toEqual({ state: 'answered', reply: 'Reply B' });
    expect(f.offers).toHaveLength(2);
  });
}

test('changed retry cannot silently use an old native human record', async () => {
  const f = await fixture();
  const session = f.open(binding, 'create');
  session.client.confirm();
  const wake = wakeFor(binding, { ...input, at });
  await f.wakes.ingest(wake.threadId, wake.sourceId, wake.eventId,
    'One addressed text input. Only an explicitly addressed text reply can be returned.',
    undefined, { ...wake.human, text: 'original' });
  expect(await session.client.send(input)).toEqual({ state: 'held' });
  await f.restart();
  expect(await f.open().client.send(input)).toEqual({ state: 'held' });
  expect(f.wakes.list(binding.threadId).events).toHaveLength(1);
});

test('conflicting native turn evidence holds across reopen', async () => {
  const f = await fixture();
  const session = await f.enqueue();
  await f.wakes.tick();
  await f.consume();
  const { clientId } = f.offers[0];
  f.observed.clientTurns.push({ clientId, turnId: 'other' });
  expect(session.owner.reconcile(f.observed)).toBeFalse();
  expect(f.open().client.view()).toEqual({ state: 'held' });
  expect(f.open().owner.reply(reply(clientId))).toBeFalse();
});

for (const phase of ['consumed', 'answered']) {
  for (const proof of ['multiple', 'different', 'absent']) {
    test(phase + ' with an unavailable ledger and ' + proof + ' turn evidence', async () => {
      const f = await fixture();
      const session = await f.enqueue();
      await f.wakes.tick();
      await f.consume();
      const { clientId } = f.offers[0];
      expect(session.owner.reconcile(f.observed)).toBeTrue();
      if (phase === 'answered') expect(session.owner.reply(reply(clientId))).toBeTrue();
      const before = session.client.view();
      const unavailable = spyOn(f.wakes, 'storedInput').mockReturnValue(undefined);
      try {
        const clientTurns = proof === 'multiple' ? [...f.observed.clientTurns] : [];
        if (proof !== 'absent') clientTurns.push({ clientId, turnId: 'another' });
        expect(session.owner.reconcile({ threadId: binding.threadId, clientTurns })).toBeFalse();
      } finally { unavailable.mockRestore(); }
      await f.restart();
      const reopened = f.open();
      expect(reopened.client.view()).toEqual(proof === 'absent' ? before : { state: 'held' });
      if (proof !== 'absent') expect(reopened.owner.reply(reply(clientId))).toBeFalse();
      expect(f.offers).toHaveLength(1);
    });
  }
}

test('a visible rename cannot credit a reply until the directory sync succeeds', async () => {
  const f = await fixture();
  const session = await f.enqueue();
  await f.wakes.tick();
  await f.consume();
  expect(session.owner.reconcile(f.observed)).toBeTrue();
  const { clientId } = f.offers[0];
  const sync = fs.fsyncSync;
  const fault = spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error('directory not synced');
    sync(fd);
  });
  try {
    expect(() => session.owner.reply(reply(clientId))).toThrow('directory not synced');
    expect(() => f.open().client.view()).toThrow('directory not synced');
  } finally { fault.mockRestore(); }
  await f.restart();
  expect(f.open().client.view()).toEqual({ state: 'answered', reply: 'Reply A' });
  expect(f.open().owner.reply(reply(clientId, 'Another'))).toBeFalse();
  expect(f.offers).toHaveLength(1);
});

test('same native ID in a different ledger cannot confirm a changed human body after admission', async () => {
  const a = await fixture();
  const b = await fixture();
  await a.enqueue();
  await b.enqueue(binding, 'Other body');
  await b.wakes.tick();
  await b.consume();
  expect(b.open().owner.reconcile(b.observed)).toBeTrue();
  expect(a.open(binding, 'reopen', b.wakes).owner.reconcile(b.observed)).toBeFalse();
  expect(a.open().client.view()).toEqual({ state: 'held' });
});

test('missing, duplicated, interrupted and damaged records never start a fresh exchange', async () => {
  const f = await fixture();
  expect(() => f.open()).toThrow();
  await f.enqueue();
  expect(() => f.open(binding, 'create')).toThrow();
  const [name] = readdirSync(f.directory);
  const file = join(f.directory, name);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  writeFileSync(file + '.pending', 'incomplete');
  expect(() => f.open()).toThrow();
  rmSync(file + '.pending');
  writeFileSync(file, '{"data":"{}","checksum":"damaged"}');
  expect(() => f.open()).toThrow();
  expect(f.offers).toHaveLength(0);
});
