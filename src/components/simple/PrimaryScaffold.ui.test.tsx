import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import ts from 'typescript';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
      const frame = new EventTarget() as EventTarget & { Interpreter?: object; parent?: object };
      const page = Object.assign(new EventTarget(), { hidden: false });
      const state = {
        get: () => readSimpleAppState(root),
        update(key: string, value: string, expected: unknown) {
          commits.push(value);
          const action = updateSimpleAppState(key, value, root, expected);
          actions.push(action.catch(() => {}));
          return action;
        },
      };
      if (phone) {
        const shell = 'https://shell.example.invalid';
        frame.parent = { postMessage: async (data: {
          id: string; type: string; protocol: string; key: string; value: string; expected: unknown;
        }, target: string) => {
          if (target !== shell) throw Error('wrong origin');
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
        new Function('window', 'addEventListener', primaryBridge(shell))(frame, frame.addEventListener.bind(frame));
        expect(Object.keys(frame.Interpreter!)).toEqual(['state']);
      } else frame.Interpreter = { state };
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
