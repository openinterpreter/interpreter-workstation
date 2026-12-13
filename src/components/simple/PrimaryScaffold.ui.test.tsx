import React from 'react';
import { DESKTOP_BRIDGE } from '../../../server/desktopBridge';
import { act, render, waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import ts from 'typescript';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { primaryBridge } from '../../../server/deviceConnections/primaryBridge';
import { SIMPLE_INTERFACE_RUNTIME_MODULE } from '../../../server/simpleInterfaceRuntime';
import { seedSimpleApp, readSimpleAppState, updateSimpleAppState } from '../../../server/handlers/simpleApp';

// Execute only the shipped templates. Separate module instances model two
// mounted documents. No browser profile, user project, network or Next build.
function compile(source: string) {
  const { outputText } = ts.transpileModule(source, {
    fileName: 'fixture.jsx',
    compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  return new Function('window', 'document', 'require', 'exports', outputText + '\nreturn exports;');
}



function isolatedPage() {
  return Object.assign(new EventTarget(), {
    documentElement: document.documentElement, querySelectorAll: document.querySelectorAll.bind(document),
    getElementById: () => document.body, hidden: false,
  });
}

function installBridge(phone: boolean, frame: EventTarget, page: EventTarget) {
  new Function('window', 'document', 'addEventListener', 'requestAnimationFrame', 'MutationObserver',
    phone ? primaryBridge('https://shell.example.invalid') : DESKTOP_BRIDGE)(frame, page, frame.addEventListener.bind(frame),
    (cb: () => void) => cb(), class { observe() {} });
}

function bridgeFixture(phone: boolean, store: { state: Record<string, unknown> } = { state: {} }) {
  const shell = 'https://shell.example.invalid';
  const writes: string[] = [];
  // Apply writes in dispatch order but allow arbitrary reply order.
  const holds: Array<(reply: () => void) => void> = [];
  function holdNextAck() {
    let deliver!: () => void;
    holds.push(reply => { deliver = reply; });
    return () => deliver();
  }
  let restore!: () => void;
  const frame = Object.assign(new EventTarget(), { location: window.location, scrollTo() {}, parent: {
    postMessage(data: { id: string; type: string; protocol: string; key: string; value: unknown; expected: unknown }) {
      const reply = (ok: boolean, value?: unknown) => frame.dispatchEvent(new MessageEvent('message', {
        origin: shell, source: frame.parent as unknown as Window,
        data: { id: data.id, protocol: data.protocol, type: 'response', ok, value },
      }));
      const { state } = store;
      if (data.type === 'ui-state-get') {
        restore = () => reply(true, { controls: { note: { value: 'old desktop', scrollLeft: 12 } } });
      } else if (data.type === 'state-get') reply(true, structuredClone(state));
      else if (data.type === 'state-set' || data.type === 'state-update') {
        writes.push(data.type);
        const prior = data.type === 'state-set' ? state : Object.prototype.hasOwnProperty.call(state, data.key) ? [state[data.key]] : [];
        if (!isDeepStrictEqual(prior, data.expected)) { reply(false); return; }
        store.state = structuredClone(data.type === 'state-set' ? data.value as Record<string, unknown> : { ...state, [data.key]: data.value });
        const acknowledge = () => reply(true, { success: true });
        const hold = holds.shift();
        if (hold) hold(acknowledge); else acknowledge();
      }
    },
  } });
  const page = isolatedPage();
  installBridge(phone, frame, page);
  const api = compile(SIMPLE_INTERFACE_RUNTIME_MODULE)(frame, page, () => ({default: React}), {});
  return { api, holdNextAck, direct: (frame as unknown as Window & { Interpreter: { state: {
    get(options?: {observe: boolean}): Promise<unknown>; set(value: object): Promise<unknown>;
    update(key: string, value: unknown): Promise<unknown>;
  } } }).Interpreter.state, writes, restore: () => restore(), read: () => store.state, compete(n: number) { store.state.n = n; } };
}

for (const phone of [false, true]) {
  const name = phone ? 'phone' : 'desktop';
  for (const first of ['a', 'b']) {
    test(name + ' retains both disjoint updates when ' + first + ' acknowledges first', async () => {
      const { direct, holdNextAck, writes, read } = bridgeFixture(phone);
      await direct.get();
      const ackA = holdNextAck(), ackB = holdNextAck();
      const a = direct.update('a', 1), b = direct.update('b', 2);
      if (first === 'a') { ackA(); await a; ackB(); }
      else { ackB(); await b; ackA(); }
      await Promise.all([a, b]);
      await direct.update(first === 'a' ? 'b' : 'a', 3);
      await direct.set({ complete: true });
      expect(read()).toEqual({ complete: true });
      expect(writes).toEqual(['state-update', 'state-update', 'state-update', 'state-set']);
    });
  }

  for (const kind of ['update', 'set']) {
    for (const order of ['in order', 'reversed']) {
      test(name + ' retains the change overlapping a no-op ' + kind + ' with replies ' + order, async () => {
        // Object member order is not part of the server's JSON precondition.
        for (const [initial, equivalent] of [[0, 0], [{ a: [0, null], b: 1 }, { b: 1, a: [0, null] }]]) {
          const { direct, holdNextAck, writes, read, compete } = bridgeFixture(phone, { state: { n: initial } });
          await direct.get();
          const ackNoop = holdNextAck(), ackChange = holdNextAck();
          const noop = kind === 'set' ? direct.set({ n: equivalent }) : direct.update('n', equivalent);
          const change = direct.update('n', 1);
          if (order === 'in order') { ackNoop(); await noop; ackChange(); }
          else { ackChange(); await change; ackNoop(); }
          await Promise.all([noop, change]);
          await direct.update('n', 2);
          expect(read()).toEqual({ n: 2 });
          // A locally unchanged write must still reach CAS and fail if stale.
          compete(3);
          await expect(kind === 'set' ? direct.set({ n: 2 }) : direct.update('n', 2)).rejects.toThrow();
          expect(read()).toEqual({ n: 3 });
          expect(writes).toEqual(['state-' + kind, 'state-update', 'state-update', 'state-' + kind]);
        }
      });
    }
  }

  for (const boundary of ['read', 'set', 'same-key update']) {
    test(name + ' ignores an old key acknowledgement after a newer ' + boundary, async () => {
      const store = { state: {} as Record<string, unknown> };
      const { direct, holdNextAck, writes } = bridgeFixture(phone, store);
      await direct.get();
      const ack = holdNextAck();
      const pending = direct.update('a', 1);
      // A competing writer supersedes the committed value before its reply.
      if (boundary === 'read') {
        store.state = { a: 2 };
        await direct.get();
      } else {
        store.state = {};
        if (boundary === 'set') await direct.set({ a: 2 });
        else await direct.update('a', 2);
      }
      ack();
      await pending;
      await direct.update('a', 3);
      store.state.a = 4;
      const count = writes.length;
      await expect(direct.update('a', 5)).rejects.toThrow();
      await expect(direct.set({ a: 6 })).rejects.toThrow();
      expect(writes.slice(count)).toEqual(['state-update', 'state-set']);
      expect(store.state).toEqual({ a: 4 });
    });
  }

  test(name + ' advances only confirmed direct snapshots and refuses competing edits', async () => {
    const { api, direct, compete, read } = bridgeFixture(phone);
    expect(await api.readState()).toEqual({});
    await api.writeState({ n: 1 });
    await api.writeState({ n: 2 });
    await direct.update('n', 3);
    await direct.update('n', 4);
    expect(read()).toEqual({ n: 4 });
    compete(5);
    await direct.get({ observe: true });
    await expect(direct.update('n', 6)).rejects.toThrow();
    await expect(direct.set({ n: 7 })).rejects.toThrow();
    expect(read()).toEqual({ n: 5 });
    await direct.get();
    await direct.update('n', 8);
    expect(read()).toEqual({ n: 8 });
  });
  test(name + ' updates before get only if absent', async () => {
    const { direct, compete, read } = bridgeFixture(phone);
    compete(1);
    await expect(direct.update('n', 2)).rejects.toThrow();
    await direct.update('missing', null);
    await direct.update('missing', 3);
    expect(read()).toEqual({ n: 1, missing: 3 });
  });
}

test('reopening with a late desktop UI snapshot cannot write over hydrated phone input', async () => {
  const store = { state: { note: 'old desktop' } };
  const phone = bridgeFixture(true, store);
  await phone.api.readState();
  await phone.api.writeState({note: 'new phone'});
  const { api, writes, restore, read } = bridgeFixture(false, store);
  function Editor() {
    const [note, setNote] = api.usePersistentState('note', '');
    return <input name="note" value={note} onChange={e => setNote(e.target.value)} />;
  }
  const view = render(<Editor />);
  const input = await view.findByDisplayValue('new phone') as HTMLInputElement;
  await act(async () => { restore(); });
  expect(input.scrollLeft).toBe(12);
  expect(input.value).toBe('new phone');
  expect(read()).toEqual({ note: 'new phone' });
  expect(writes).toEqual([]);
  view.unmount();
});

test('mounted desktop and restricted scaffold sync both ways; stale edits do not overwrite or replay', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'primary-scaffold-')));
  let dispose = () => {};
  try {
    mkdirSync(join(root, '.interpreter'));
    writeFileSync(join(root, '.interpreter/project.json'), JSON.stringify({
      version: 1, name: 'fixture', id: crypto.randomUUID(), createdAt: new Date().toISOString(),
    }));
    await seedSimpleApp(root);
    const runtime = compile(SIMPLE_INTERFACE_RUNTIME_MODULE);
    const starter = compile(readFileSync(join(root, 'src/App.jsx'), 'utf8'));
    const modules: Record<string, unknown> = {
      react: { default: React }, 'react-markdown': {}, 'remark-gfm': {},
      '@interpreter/motion': {
        AnimatePresence: ({children}: React.PropsWithChildren) => <>{children}</>,
        motion: { div: ({children}: React.PropsWithChildren) => <div>{children}</div> },
      },
    };
    const commits: string[] = [];
    const actions: Promise<unknown>[] = [];
    function mountClient(phone: boolean) {
      const frame = Object.assign(new EventTarget(), { location: window.location }) as EventTarget & { Interpreter?: object; parent?: object };
      const page = isolatedPage();
      const state = {
        get: () => readSimpleAppState(root),
        update(key: string, value: string, expected: unknown) {
          commits.push(value);
          const action = updateSimpleAppState(key, value, root, expected);
          actions.push(action.catch(() => {}));
          return action;
        },
      };
      {
        const shell = 'https://shell.example.invalid';
        frame.parent = { postMessage: async (data: {
          id: string; type: string; protocol: string; key: string; value: string; expected: unknown;
        }, target: string) => {
          if (target !== (phone ? shell : '*')) throw Error('wrong origin');
          const respond = (ok: boolean, value?: unknown) => frame.dispatchEvent(new MessageEvent('message', {
            origin: shell, data: { id: data.id, protocol: data.protocol, type: 'response', ok, value },
            source: frame.parent as Window,
          }));
          try {
            if (data.type === 'state-get') respond(true, await state.get());
            else if (data.type === 'state-update') respond(true, await state.update(data.key, data.value, data.expected));
            else respond(false);
          } catch { respond(false); }
        } };
        installBridge(phone, frame, page);
        if (phone) expect(Object.keys(frame.Interpreter!)).toEqual(['state']);
      }
      const api = runtime(frame, page, (id: string) => modules[id], {});
      const App = starter(frame, page, (id: string) => id === '@interpreter/interface' ? api : modules[id], {}).default;
      let change!: (next: string) => void;
      function View() {
        const [note, setNote, ready] = api.usePersistentState('note', 'empty');
        change = setNote;
        return <><App /><output data-testid={phone ? 'phone' : 'desktop'}>{ready ? note : 'loading'}</output></>;
      }
      return { View, page, update: (value: string) => change(value),
        refresh: () => frame.dispatchEvent(new Event('focus')) };
    }
    const a = mountClient(false), b = mountClient(true);
    const view = render(<React.StrictMode><a.View /><b.View /></React.StrictMode>);
    dispose = view.unmount;
    const synced = (text: string) => waitFor(() => {
      for (const id of ['phone', 'desktop']) expect(view.getByTestId(id).textContent).toBe(text);
    }, { timeout: 5000 });
    await synced('empty');
    expect(view.getAllByText('Drop something here, or ask Interpreter.')).toHaveLength(2);
    const mounted = view.getByTestId('phone');
    act(() => a.update('from desktop'));
    await synced('from desktop');
    act(() => b.update('from phone'));
    await synced('from phone');
    // Suspend refreshes while both surfaces retain the same prior value.
    b.page.hidden = true;
    act(() => a.update('winner'));
    await waitFor(async () => expect((await readSimpleAppState(root)).note).toBe('winner'));
    act(() => { b.update('stale'); b.update('dependent'); });
    await waitFor(() => expect(commits).toContain('stale'));
    b.page.hidden = false;
    act(() => { b.refresh(); });
    await synced('winner');
    expect(view.getByTestId('phone')).toBe(mounted);
    expect(commits).toEqual(['from desktop', 'from phone', 'winner', 'stale']);
    expect((await readSimpleAppState(root)).note).toBe('winner');
    await Promise.all(actions);
  } finally {
    dispose();
    rmSync(root, { recursive: true, force: true });
  }
}, 25000);
