import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseWakeHumanMessage, wakeClientId } from '../utils/wakeSources';
import { openAddressedText, type TextBinding, type TextQueuePorts } from './addressedTextQueue';

const at = '2030-02-03T12:00:00.000Z';
const input = { id: 'sample-input', text: '  Exact body\nsecond line  ' };
const binding = {
  exchange: 'sample-exchange', subject: 'reader', from: 'sample-reader',
  recipient: 'sample-recipient', threadId: 'sample-thread', expiresAt: Date.parse(at) + 60_000,
};
const replyFields = {
  kind: 'addressed-reply', threadId: binding.threadId, inputId: input.id,
  turnId: 'consuming', from: binding.recipient, to: binding.subject, text: 'Only this reply',
} as const;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Single-process file fixture. No native owner, listener, account, credentials or real dispatch.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'addressed-test-'));
  roots.push(root);
  const file = join(root, 'row.json');
  const calls: Parameters<TextQueuePorts['submit']>[0][] = [];
  const env = {
    active: { ...binding } as TextBinding | 'revoked' | undefined,
    now: Date.parse(at), at,
  };
  const ports: TextQueuePorts = {
    read: () => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined,
    write(row) {
      if (row.revision !== (ports.read()?.revision ?? 0) + 1) throw new Error('stale write');
      writeFileSync(file + '.new', JSON.stringify(row), { mode: 0o600 });
      renameSync(file + '.new', file);
    },
    resolve: () => env.active,
    now: () => env.now,
    originalTimestamp: () => env.at,
    wakeClientId,
    async submit(wake) {
      calls.push(wake);
      // Mimic native same-key replay: return the original even on changed content.
      return { ...calls[0], contentSha256: 'a'.repeat(64) };
    },
  };
  function open() { return openAddressedText(ports)!; }
  async function queued() {
    const session = open();
    expect(session.client.confirm()).toEqual({ state: 'connected' });
    expect(await session.client.send(input)).toEqual({ state: 'queued' });
    return session;
  }
  const receipt = () => ({ kind: 'consumed' as const, threadId: binding.threadId,
    clientId: wakeClientId(calls[0]), turnId: 'consuming' });
  return { open, queued, ports, calls, env, receipt };
}

test('confirmation is not Send; exact retry after reopen submits once; consumption is not a reply', async () => {
  const f = fixture();
  const first = f.open();
  expect(first.client.destination()).toBe(binding.recipient);
  expect(await first.client.send(input)).toEqual({ state: 'confirm' });
  first.client.confirm();
  expect(f.calls).toHaveLength(0);
  expect(await first.client.send(input)).toEqual({ state: 'queued' });
  expect(parseWakeHumanMessage(f.calls[0].human)).toEqual({ from: binding.from, at, text: input.text });
  expect(f.calls[0].threadId).toBe(binding.threadId);
  expect(f.calls[0].sourceId).toBe('addressed-text');
  expect(f.calls[0].eventId).not.toBe(input.id);
  f.env.now += 500;
  const second = f.open();
  expect(await second.client.send({ ...input })).toEqual({ state: 'queued' });
  const reply = { ...replyFields, clientId: f.receipt().clientId };
  expect(second.evidence.reply(reply)).toBeFalse();
  const proof = f.receipt();
  expect(second.evidence.consume({ ...proof, clientId: input.id })).toBeFalse();
  expect(second.evidence.consume({ ...proof, threadId: 'other' })).toBeFalse();
  expect(second.evidence.consume({ ...proof, kind: 'offered' } as never)).toBeFalse();
  expect(second.client.view()).toEqual({ state: 'queued' });
  expect(second.evidence.consume(proof)).toBeTrue();
  const third = f.open();
  expect(await third.client.send(input)).toEqual({ state: 'consumed' });
  expect(third.evidence.consume(proof)).toBeTrue();
  for (const mismatch of [
    { kind: 'summary' }, { from: 'other' }, { to: 'other' }, { text: '  ' },
    { threadId: 'other' }, { turnId: 'offered' }, { inputId: 'other' }, { files: [] },
  ]) expect(third.evidence.reply({ ...reply, ...mismatch } as never)).toBeFalse();
  expect(third.client.view()).toEqual({ state: 'consumed' });
  expect(third.evidence.reply(reply)).toBeTrue();
  expect(third.evidence.reply({ ...reply, text: 'overwrite' })).toBeFalse();
  expect(await f.open().client.send(input)).toEqual({ state: 'answered', reply: reply.text });
  expect(f.calls).toHaveLength(1);
});

for (const key of ['subject', 'from', 'recipient', 'threadId', 'exchange', 'expiresAt'] as const) {
  test('reopen refuses changed binding: ' + key, async () => {
    const f = fixture();
    await f.queued();
    f.env.active = { ...binding, [key]: key === 'expiresAt' ? binding.expiresAt + 1 : 'changed' };
    expect(await f.open().client.send(input)).toEqual({ state: 'unavailable' });
    f.env.active = binding;
    expect(f.open().client.view()).toEqual({ state: 'unavailable' });
    expect(f.calls).toHaveLength(1);
  });
}

for (const change of ['whitespace', 'body', 'timestamp', 'different-id']) {
  test('immutable request after reopen: ' + change, async () => {
    const f = fixture();
    await f.queued();
    const next = { ...input };
    if (change === 'body') next.text = 'changed';
    if (change === 'whitespace') next.text = next.text.trim();
    if (change === 'timestamp') f.env.at = '2030-02-03T12:00:00.001Z';
    if (change === 'different-id') next.id = 'new-input';
    expect(await f.open().client.send(next)).toEqual({ state: 'held' });
    expect(await f.open().client.send(input)).toEqual({ state: 'held' });
    expect(f.calls).toHaveLength(1);
  });
}

test('no caller-selected recipient or sender; no unresolved destination', async () => {
  const f = fixture();
  f.env.active = undefined;
  expect(f.open()).toBeUndefined();
  f.env.active = binding;
  const s = f.open();
  s.client.confirm();
  expect(await s.client.send({ ...input, recipient: 'other', from: 'other' } as never)).toEqual({ state: 'held' });
  expect(f.calls).toHaveLength(0);
});

test('stale native row and ambiguous acknowledgment stay held without retry', async () => {
  for (const failure of ['old', 'missing']) {
    const f = fixture();
    const submit = f.ports.submit;
    f.ports.submit = async wake => {
      const row = await submit(wake);
      if (failure === 'missing') throw new Error('no receipt');
      return { ...row, human: { ...row.human, text: 'original' } };
    };
    const s = f.open();
    s.client.confirm();
    expect(await s.client.send(input)).toEqual({ state: 'held' });
    expect(await f.open().client.send(input)).toEqual({ state: 'held' });
    expect(f.calls).toHaveLength(1);
  }
});

test('reopen during an offer never submits again or promotes late completion', async () => {
  const f = fixture();
  const s = f.open();
  s.client.confirm();
  const pending = s.client.send(input);
  expect(await f.open().client.send(input)).toEqual({ state: 'held' });
  expect(await pending).toEqual({ state: 'held' });
  expect(f.open().client.view()).toEqual({ state: 'held' });
  expect(f.calls).toHaveLength(1);
});

test('one turn consuming two exchanges cannot share an addressed reply after reopen', async () => {
  const a = fixture();
  const b = fixture();
  b.env.active = { ...binding, exchange: 'different-exchange' };
  const first = await a.queued();
  const second = b.open();
  second.client.confirm();
  expect(await second.client.send({ ...input, text: 'different question' })).toEqual({ state: 'queued' });
  expect(a.receipt().clientId).not.toBe(b.receipt().clientId);
  expect(second.evidence.consume(a.receipt())).toBeFalse();
  expect(first.evidence.consume(a.receipt())).toBeTrue();
  expect(second.evidence.consume(b.receipt())).toBeTrue();
  expect(b.open().evidence.reply(replyFields as never)).toBeFalse();
  const forA = { ...replyFields, clientId: a.receipt().clientId };
  expect(a.open().evidence.reply(forA)).toBeTrue();
  expect(b.open().evidence.reply(forA)).toBeFalse();
  const reopened = b.open();
  expect(reopened.client.view()).toEqual({ state: 'consumed' });
  expect(reopened.evidence.reply({ ...replyFields, clientId: b.receipt().clientId, text: 'B only' })).toBeTrue();
  expect(b.open().client.view()).toEqual({ state: 'answered', reply: 'B only' });
  expect(a.calls.length + b.calls.length).toBe(2);
});

test('ambiguous consuming turn suppresses output', async () => {
  const f = fixture();
  const s = await f.queued();
  expect(s.evidence.consume(f.receipt())).toBeTrue();
  expect(s.evidence.consume({ ...f.receipt(), turnId: 'another' })).toBeFalse();
  expect(s.evidence.reply({ ...replyFields, clientId: f.receipt().clientId })).toBeFalse();
  expect(f.open().client.view()).toEqual({ state: 'held' });
});

for (const reason of ['expired', 'cancelled', 'revoked']) {
  test('suppress late returns and prior output on ' + reason, async () => {
    for (const answered of [true, false]) {
      const f = fixture();
      const s = await f.queued();
      expect(s.evidence.consume(f.receipt())).toBeTrue();
      const reply = { ...replyFields, clientId: f.receipt().clientId };
      if (answered) expect(s.evidence.reply(reply)).toBeTrue();
      if (reason === 'expired') f.env.now = binding.expiresAt;
      if (reason === 'cancelled') s.client.cancel();
      if (reason === 'revoked') f.env.active = 'revoked';
      expect(s.evidence.reply(reply)).toBeFalse();
      expect(s.client.view()).toEqual({ state: reason });
      expect(f.open().client.view()).toEqual({ state: reason });
      expect(f.calls).toHaveLength(1);
    }
  });
}
