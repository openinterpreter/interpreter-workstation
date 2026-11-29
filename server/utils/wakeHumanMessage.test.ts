import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WakeSources, humanMessageText, parseWakeHumanMessage, wakeClientId, wakeContext, wakeInput,
  type WakeNative } from './wakeSources';
import { WAKE_CONTEXT_KEY, wakeNativeInput } from './wakeSourcesRuntime';

const MANUAL = { intervalMs: 0, followUpMs: 0 };
const BODY = '  Leading spaces\n\nsecond paragraph\twith a tab  \n trailing line   ';
const HUMAN = { from: '+15551234567', at: '2026-11-29T10:15:30.123Z', text: BODY };
const MACHINE = '{"envelope":{"status":"safe","read":"provider read e1"}}';

type Offer = { kind: 'start' | 'steer'; message: string; clientId?: string; context?: string };

async function fixture(options: { clientIds?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wake-human-'));
  const offers: Offer[] = [];
  const clientIds: string[] = [];
  let active: string | undefined;
  const native: WakeNative = {
    inspect: async () => ({ activeTurnId: active, messages: offers.map(offer => offer.message),
      ...(options.clientIds !== false && { clientIds: [...clientIds],
        clientTurns: clientIds.map(clientId => ({ clientId, turnId: 'turn-1' })) }) }),
    start: async (_thread, message, clientId, context) => {
      offers.push({ kind: 'start', message, clientId, context });
      if (clientId) clientIds.push(clientId);
      active = 'turn-1';
      return 'turn-1';
    },
    steer: async (_thread, turnId, message, clientId, context) => {
      offers.push({ kind: 'steer', message, clientId, context });
      if (clientId) clientIds.push(clientId);
      return turnId;
    },
  };
  const wake = new WakeSources(native, root, 30_000, MANUAL);
  await wake.initialize();
  const admitAll = async (threadId: string) => {
    for (let i = 0; i < 10 && wake.list(threadId).events.some(e => e.status !== 'admitted'); i++) await wake.tick();
  };
  return { root, wake, offers, admitAll, cleanup: async () => { await wake.stop(); await rm(root, { recursive: true, force: true }); } };
}

async function settle(done: () => boolean, attempts = 500): Promise<void> {
  for (let i = 0; i < attempts && !done(); i++) await new Promise(resolve => setTimeout(resolve, 10));
}

describe('human message wake inputs', () => {
  test('the human object is strictly validated', () => {
    expect(parseWakeHumanMessage(HUMAN)).toEqual(HUMAN);
    expect(parseWakeHumanMessage({ ...HUMAN, at: '2026-11-29T10:15:30-08:00' })).toBeDefined();
    expect(parseWakeHumanMessage({ ...HUMAN, at: '2026-11-29T10:15Z' })).toBeDefined();
    // An attachment-only message has an empty body.
    expect(parseWakeHumanMessage({ ...HUMAN, text: '' })).toBeDefined();
    const rejected: unknown[] = [
      null, 'text', [HUMAN], {},
      { from: HUMAN.from, at: HUMAN.at },
      { ...HUMAN, extra: 'x' },
      { ...HUMAN, from: '' }, { ...HUMAN, from: ' +15551234567' }, { ...HUMAN, from: '+1555\n1234567' },
      { ...HUMAN, from: 'x'.repeat(201) }, { ...HUMAN, from: 15551234567 },
      { ...HUMAN, at: 'yesterday' }, { ...HUMAN, at: '2026-11-29' }, { ...HUMAN, at: '2026-13-45T99:99:99Z' },
      { ...HUMAN, at: '2026-11-29T10:15:30Z\nInjected' }, { ...HUMAN, at: 1_764_411_330_000 },
      { ...HUMAN, text: 'x'.repeat(32_001) }, { ...HUMAN, text: null },
    ];
    for (const value of rejected) expect([value, parseWakeHumanMessage(value)]).toEqual([value, undefined]);
  });

  test('the user text is provenance, provider time, an empty line and the exact body', () => {
    const event = { sourceId: 'provider', eventId: 'e1', message: MACHINE, human: HUMAN };
    expect(humanMessageText(HUMAN)).toBe(`Text from +15551234567\n2026-11-29T10:15:30.123Z\n\n${BODY}`);
    expect(wakeInput(event)).toBe(humanMessageText(HUMAN));
    expect(wakeInput(event)).not.toContain('Wake event');
    expect(wakeInput(event)).not.toContain(MACHINE);
    expect(wakeContext(event)).toBe(`[Wake event provider/e1]\n${MACHINE}`);
    // Any other input is unchanged and has no separate context.
    const plain = { sourceId: 'provider', eventId: 'e1', message: MACHINE };
    expect(wakeInput(plain)).toBe(`[Wake event provider/e1]\n${MACHINE}`);
    expect(wakeContext(plain)).toBeUndefined();
  });

  test('the runtime receives verbatim text and the context as application additional context', () => {
    expect(wakeNativeInput(undefined)).toBeUndefined();
    expect(wakeNativeInput('ctx')).toEqual({ verbatim: true,
      additionalContext: { [WAKE_CONTEXT_KEY]: { kind: 'application', value: 'ctx' } } });
  });

  test('a command record with human reaches the thread as clean user text with its context beside it', async () => {
    const f = await fixture();
    try {
      const file = path.join(f.root, 'out.ndjson');
      await writeFile(file, [
        JSON.stringify({ id: 'e1', message: MACHINE, human: HUMAN }),
        JSON.stringify({ id: 'e2', message: 'An ordinary input' }),
        JSON.stringify({ id: 'e3', message: `${MACHINE} 3`, human: { ...HUMAN, text: 'Second text' } }),
      ].join('\n') + '\n');
      await f.wake.put({ id: 'provider', threadId: 'thread-1', kind: 'command', argv: ['/bin/cat', file] });
      await f.wake.tick();
      await settle(() => f.wake.list('thread-1').events.length === 3);
      const stored = f.wake.list('thread-1').events;
      expect(stored.map(e => [e.eventId, e.human])).toEqual([['e1', HUMAN], ['e2', undefined],
        ['e3', { ...HUMAN, text: 'Second text' }]]);
      await f.admitAll('thread-1');
      // Order and admission IDs are those of every other wake input.
      expect(f.offers).toEqual([
        { kind: 'start', message: humanMessageText(HUMAN), clientId: wakeClientId(stored[0]!),
          context: `[Wake event provider/e1]\n${MACHINE}` },
        { kind: 'steer', message: '[Wake event provider/e2]\nAn ordinary input', clientId: wakeClientId(stored[1]!),
          context: undefined },
        { kind: 'steer', message: humanMessageText({ ...HUMAN, text: 'Second text' }),
          clientId: wakeClientId(stored[2]!), context: `[Wake event provider/e3]\n${MACHINE} 3` },
      ]);
      expect(f.wake.list('thread-1').events.map(e => e.status)).toEqual(['admitted', 'admitted', 'admitted']);
      // A settled input keeps neither its message nor its human text, on disk too.
      expect(f.wake.list('thread-1').events.some(e => e.message || e.human)).toBe(false);
      expect(await readFile(path.join(f.root, 'wake-sources.json'), 'utf8')).not.toContain('Leading spaces');
    } finally { await f.cleanup(); }
  });

  test('a malformed human object rejects the whole command run', async () => {
    const f = await fixture();
    try {
      const good = JSON.stringify({ id: 'ok', message: MACHINE });
      const cases: Record<string, string> = {
        'human-null': JSON.stringify({ id: 'h', message: MACHINE, human: null }),
        'human-extra-key': JSON.stringify({ id: 'h', message: MACHINE, human: { ...HUMAN, sender: 'x' } }),
        'human-bad-time': JSON.stringify({ id: 'h', message: MACHINE, human: { ...HUMAN, at: 'now' } }),
        'human-multiline-from': JSON.stringify({ id: 'h', message: MACHINE, human: { ...HUMAN, from: 'a\nb' } }),
        'human-and-unknown': JSON.stringify({ id: 'h', message: MACHINE, human: HUMAN, extra: 1 }),
        'human-blank-message': JSON.stringify({ id: 'h', message: ' ', human: HUMAN }),
      };
      for (const [thread, line] of Object.entries(cases)) {
        const file = path.join(f.root, `${thread}.ndjson`);
        await writeFile(file, `${good}\n${line}\n`);
        await f.wake.put({ id: 'provider', threadId: thread, kind: 'command', argv: ['/bin/cat', file] });
      }
      await f.wake.tick();
      const threads = Object.keys(cases);
      await settle(() => threads.every(thread => f.wake.list(thread).sources[0]?.status === 'error'));
      for (const thread of threads) {
        const { sources, events } = f.wake.list(thread);
        expect([thread, sources[0]?.status, events.length]).toEqual([thread, 'error', 0]);
      }
      // Direct ingestion validates it too, and a thread input cannot carry one.
      await expect(f.wake.ingest('direct', 'peer', 'x', MACHINE, undefined, { ...HUMAN, at: 'now' }))
        .rejects.toThrow('Invalid wake event');
      await expect(f.wake.ingest('direct', 'thread-input', 'x', MACHINE, undefined, HUMAN))
        .rejects.toThrow('Invalid wake event');
      expect(f.wake.list('direct').events).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  test('a repeated event ID keeps its stored human message', async () => {
    const f = await fixture();
    try {
      const first = await f.wake.ingest('thread-1', 'peer', 'same', MACHINE, undefined, HUMAN);
      const again = await f.wake.ingest('thread-1', 'peer', 'same', MACHINE, undefined, { ...HUMAN, text: 'edited' });
      expect(again.human).toEqual(first.human);
      expect(f.wake.list('thread-1').events).toHaveLength(1);
    } finally { await f.cleanup(); }
  });

  test('identical human text is never a receipt: two events, one native message, no client IDs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'wake-human-dup-'));
    // Native history holds one user message with the shared text and no client IDs.
    const messages: string[] = [];
    let active: string | undefined;
    const record = (message: string) => { if (!messages.includes(message)) messages.push(message); };
    const native: WakeNative = {
      inspect: async () => ({ activeTurnId: active, messages: [...messages],
        messageTurnIds: messages.map(() => 'turn-1') }),
      start: async (_thread, message) => { record(message); active = 'turn-1'; return 'turn-1'; },
      steer: async (_thread, turnId, message) => { record(message); return turnId; },
    };
    const wake = new WakeSources(native, root, 30_000, MANUAL);
    try {
      await wake.initialize();
      await wake.ingestBatch('thread-1', 'provider',
        [{ id: 'e1', message: MACHINE, human: HUMAN }, { id: 'e2', message: `${MACHINE} 2`, human: HUMAN }]);
      for (let i = 0; i < 6; i++) await wake.tick();
      expect(messages).toEqual([humanMessageText(HUMAN)]);
      // Neither is admitted on text alone: each stays an unconfirmed offer.
      expect(wake.list('thread-1').events.map(e => [e.eventId, e.status])).toEqual([['e1', 'offered'], ['e2', 'offered']]);
    } finally { await wake.stop(); await rm(root, { recursive: true, force: true }); }
  });
});
