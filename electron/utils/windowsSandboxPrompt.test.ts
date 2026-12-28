import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { createSandboxPrompt, isElevatedSetup } from './windowsSandboxPrompt';

class WindowStub extends EventEmitter {
  destroyed = false;
  visible = true;
  focused = true;
  minimized = false;
  restores = 0;
  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  isFocused() { return this.focused; }
  isMinimized() { return this.minimized; }
  minimize() { this.minimized = true; this.focused = false; }
  restore() {
    this.restores++;
    this.minimized = false;
    this.emit('restore');
  }
}

test('only the shipped Windows elevated setup click yields the window', () => {
  const setup = { method: 'POST', path: '/api/ipc/nativeTools/setupWindowsSandbox', body: ['elevated'] };
  expect(isElevatedSetup('win32', setup)).toBe(true);
  for (const platform of ['linux', 'darwin'] as const) expect(isElevatedSetup(platform, setup)).toBe(false);
  for (const change of [
    { method: 'GET' }, { path: '/api/ipc/nativeTools/getSandboxMode' },
    { body: ['unelevated'] }, { body: [] }, { body: ['elevated', 'extra'] }, { body: 'elevated' },
  ]) expect(isElevatedSetup('win32', { ...setup, ...change })).toBe(false);
});

test('yield before forwarding once, return the unchanged late result and restore only the initiator', async () => {
  const run = createSandboxPrompt<boolean>();
  const owner = new WindowStub();
  const other = new WindowStub();
  let calls = 0;
  let finish!: (ok: boolean) => void;
  const start = () => {
    calls++;
    expect(owner.minimized).toBe(true);
    return new Promise<boolean>(resolve => { finish = resolve; });
  };
  const pending = run(owner, start);
  const duplicate = run(owner, start);
  await expect(run(other, start)).rejects.toThrow('already in progress');
  expect(other.minimized).toBe(false);
  expect(owner.restores).toBe(0);
  finish(true);
  expect(await Promise.all([pending, duplicate])).toEqual([true, true]);
  expect(calls).toBe(1);
  expect(owner.restores).toBe(1);
  expect(owner.eventNames()).toEqual([]);
});

test('return and focus do not complete or restart a pending setup, or undo a later manual minimize', async () => {
  const run = createSandboxPrompt<boolean>();
  const owner = new WindowStub();
  let finish!: (ok: boolean) => void;
  let settled = false;
  const pending = run(owner, () => new Promise<boolean>(resolve => { finish = resolve; }))
    .finally(() => { settled = true; });
  owner.restore();
  owner.emit('focus');
  await Promise.resolve();
  expect(settled).toBe(false);
  owner.minimize();
  finish(false);
  expect(await pending).toBe(false);
  expect(owner.restores).toBe(1);
  expect(owner.minimized).toBe(true);
});

test('timeout propagates without success or replay, explicit subsequent call can proceed', async () => {
  const run = createSandboxPrompt<boolean>();
  const owner = new WindowStub();
  let attempts = 0;
  await expect(run(owner, async () => { attempts++; throw new Error('timeout'); })).rejects.toThrow('timeout');
  expect(attempts).toBe(1);
  expect(owner.restores).toBe(1);
  owner.focused = true;
  expect(await run(owner, async () => false)).toBe(false);
  expect(owner.eventNames()).toEqual([]);
});

test('do not reopen a closed or tray-hidden window on completion', async () => {
  for (const close of [true, false]) {
    const owner = new WindowStub();
    const run = createSandboxPrompt<boolean>();
    expect(await run(owner, async () => {
      if (close) owner.destroyed = true;
      else owner.emit('hide');
      return true;
    })).toBe(true);
    expect(owner.restores).toBe(0);
    expect(owner.eventNames()).toEqual([]);
  }
});

test('never start from a background or closed window', async () => {
  for (const state of [{ focused: false }, { visible: false }, { minimized: true }, { destroyed: true }]) {
    const owner = new WindowStub();
    Object.assign(owner, state);
    const run = createSandboxPrompt<boolean>();
    await expect(run(owner, async () => { throw new Error('unexpected setup'); })).rejects.toThrow('Return');
    expect(owner.eventNames()).toEqual([]);
  }
});
