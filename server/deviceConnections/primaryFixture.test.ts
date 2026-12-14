import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PrimarySequence, runPrimarySession } from '../../scripts/fixtures/primarySession';

const flow = [
  'A:open', 'A:observed', 'B:open', 'B:observed',
  'A:restore', 'A:restored', 'A:revoked', 'B:restore', 'B:restored',
] as const;

test('an early A reload after observed cannot be repaired by a normal B and restore sequence', () => {
  const sequence = new PrimarySequence();
  expect(sequence.record('A:open')).toBe(true);
  expect(sequence.record('A:observed')).toBe(true);
  expect(sequence.record('A:restore')).toBe(false);
  for (const event of flow.slice(2)) expect(sequence.record(event)).toBe(false);
  expect(sequence.complete()).toBe(false);
});

test('only the ordered first streams and A then B restores count, including after completion', () => {
  const control = new PrimarySequence();
  for (const event of flow) {
    expect(control.complete()).toBe(false);
    expect(control.record(event)).toBe(true);
  }
  expect(control.complete()).toBe(true);
  for (let i = 0; i <= flow.length; i++) {
    for (const extra of ['A:open', 'B:open', 'A:restore', 'B:restore'] as const) {
      const sequence = new PrimarySequence();
      for (const event of [...flow.slice(0, i), extra, ...flow.slice(i)]) sequence.record(event);
      expect(sequence.complete()).toBe(false);
    }
  }
  const reversed = new PrimarySequence();
  for (const event of [...flow.slice(0, 4), 'B:restore', ...flow.slice(5)] as const) reversed.record(event);
  expect(reversed.complete()).toBe(false);
});

test('stop during deferred startup suppresses A and readiness and still drains', async () => {
  const signals = new EventEmitter();
  const events: string[] = [];
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const run = runPrimarySession(async (deliver, cleanup) => {
    cleanup.push(async () => { events.push('drain'); });
    await waiting;
    deliver('A');
    return () => true;
  }, input => !!events.push(input), () => events.push('ready'), signals);
  signals.emit('SIGTERM');
  signals.emit('SIGINT');
  release();
  await expect(run).rejects.toThrow('Incomplete Primary fixture');
  expect(events).toEqual(['drain']);
  expect(signals.listenerCount('SIGTERM')).toBe(0);
  expect(signals.listenerCount('SIGINT')).toBe(0);
});

test('a deadline during startup has the same delivery boundary as a signal', async () => {
  const events: string[] = [];
  await expect(runPrimarySession(async deliver => {
    await new Promise(resolve => setTimeout(resolve, 15));
    deliver('A');
    return () => true;
  }, input => !!events.push(input), () => events.push('ready'), new EventEmitter(), 1))
    .rejects.toThrow('Incomplete Primary fixture');
  expect(events).toEqual([]);
});

test('a deferred claim during stop cannot deliver B; final clear follows drain even on repeated signals', async () => {
  const signals = new EventEmitter();
  const events: string[] = [];
  let late!: (input: string) => void;
  await expect(runPrimarySession(async (deliver, cleanup) => {
    late = deliver;
    deliver('A');
    cleanup.push(async () => {
      await Promise.resolve();
      if (signals.emit('SIGTERM')) events.push('second signal');
      deliver('B');
      events.push('drain');
    });
    return () => false;
  }, input => !!events.push(input || 'clear'), () => {
    events.push('ready');
    signals.emit('SIGINT');
  }, signals)).rejects.toThrow('Incomplete Primary fixture');
  late('B');
  expect(events).toEqual(['A', 'ready', 'second signal', 'drain', 'clear']);
  expect(signals.listenerCount('SIGTERM')).toBe(0);
  expect(signals.listenerCount('SIGINT')).toBe(0);
});

test('recheck the completed sequence after closing listeners', async () => {
  for (const reload of [false, true]) {
    const signals = new EventEmitter();
    const events: string[] = [];
    const run = runPrimarySession(async (deliver, cleanup) => {
      const sequence = new PrimarySequence();
      deliver('A');
      deliver('B');
      for (const event of flow) sequence.record(event);
      cleanup.push(async () => {
        if (reload) sequence.record('B:restore');
        events.push('drain');
      });
      return () => sequence.complete();
    }, input => !!events.push(input || 'clear'), () => signals.emit('SIGTERM'), signals);
    if (reload) await expect(run).rejects.toThrow('Incomplete Primary fixture');
    else await run;
    expect(events).toEqual(['A', 'B', 'drain', 'clear']);
  }
});

test('failed delivery stops startup and clears a possibly copied value after cleanup', async () => {
  const events: string[] = [];
  await expect(runPrimarySession(async (deliver, cleanup) => {
    cleanup.push(async () => { events.push('drain'); });
    deliver('A');
    deliver('B');
    return () => true;
  }, input => {
    events.push(input || 'clear');
    return !input;
  }, () => events.push('ready'), new EventEmitter())).rejects.toThrow('Incomplete Primary fixture');
  expect(events).toEqual(['A', 'drain', 'clear']);
});
