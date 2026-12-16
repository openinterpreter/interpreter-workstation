import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IDBFactory } from '../packages/browser-agent-core/node_modules/fake-indexeddb';
import { createAssistantMessageEventStream } from '../packages/browser-agent-core/node_modules/@earendil-works/pi-ai';
import { BrowserLocalProjectBackend, BrowserModelCatalogAppServer, BrowserProjectAppServer,
  DEFAULT_BROWSER_GGUF_MODEL as model } from '../packages/browser-agent-core/src/index';
import { acquireGgufAsset } from '../packages/browser-agent-core/src/ggufStore';
import { createWllamaRuntime } from '../packages/browser-agent-core/src/wllamaEngine';
import { MAIN_COMPOSER_INPUT_ID, ONBOARDING_CONTINUE_BUTTON_ID } from '../shared/element-ids';
import { startSimpleWeb } from '../browser-project/simple/main';
import { authenticatedModels } from '../browser-project/simple/mount';

vi.mock('../src/index.css', () => ({})); // jsdom does not parse Tailwind.
// Substitute only model bytes and inference, not the catalog, Pi, IPC, app-server or chat.
vi.mock('../packages/browser-agent-core/src/ggufStore', () => ({ acquireGgufAsset: vi.fn() }));
vi.mock('../packages/browser-agent-core/src/wllamaEngine', () => ({ createWllamaRuntime: vi.fn() }));

const root = document.createElement('div');
let app: Awaited<ReturnType<typeof startSimpleWeb>> | undefined;
beforeEach(() => {
  document.body.append(root);
  document.elementFromPoint = () => screen.queryByTestId(MAIN_COMPOSER_INPUT_ID);
  Range.prototype.getClientRects = () => ({ length: 1, item: () => new DOMRect(),
    [Symbol.iterator]: function* () { yield new DOMRect(); }, 0: new DOMRect() }) as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('crossOriginIsolated', true);
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network request'); }));
  vi.stubGlobal('EventSource', vi.fn(() => { throw new Error('Unexpected native events'); }));
  const project = { async *[Symbol.asyncIterator]() {} };
  const projects = { getDirectoryHandle: vi.fn(async () => project) };
  const storage = { getDirectory: vi.fn(async () => ({ getDirectoryHandle: async () => projects })) };
  Object.defineProperties(navigator, {
    storage: { configurable: true, value: storage },
    locks: { configurable: true, value: {
      request: (_key: string, _options: unknown, run: (lock: object) => Promise<unknown>) => run({}),
    } },
  });
});

async function close() {
  act(() => app?.unmount());
  app = undefined;
  await new Promise(resolve => setTimeout(resolve, 0));
}

afterEach(async () => {
  await close();
  root.remove();
  root.replaceChildren();
  localStorage.clear();
  Reflect.deleteProperty(navigator, 'storage');
  Reflect.deleteProperty(navigator, 'locks');
  vi.unstubAllGlobals();
});

test('Simple web requires isolation before opening storage or acquiring a model', async () => {
  vi.stubGlobal('crossOriginIsolated', false);
  await expect(startSimpleWeb(root)).rejects.toThrow('isolated');
  expect(navigator.storage.getDirectory).not.toHaveBeenCalled();
  expect(acquireGgufAsset).not.toHaveBeenCalled();
});

test('the optional same-origin asset route accepts only the registered model and asset', () => {
  const { path } = model.assets[0];
  expect(authenticatedModels.endpoint(model.id, path)).toBe(
    `/api/browser-model/${encodeURIComponent(model.id)}/${encodeURIComponent(path)}`);
  expect(() => authenticatedModels.endpoint('unknown', path)).toThrow('Unregistered');
  expect(() => authenticatedModels.endpoint(model.id, 'unknown')).toThrow('Unregistered');
});

test('Simple web opens a selected local model, submits through the shared composer and restores the same turn', async () => {
  const prompt = 'Give me a greeting';
  const answer = 'Hello from the synthetic local model';
  const inputs: unknown[] = [];
  vi.mocked(acquireGgufAsset).mockResolvedValue(new Blob(['fixture']));
  vi.mocked(createWllamaRuntime).mockImplementation(async descriptor => ({
    model: { id: descriptor.id, name: descriptor.name, provider: 'local', api: 'browser-local',
      baseUrl: '', input: ['text'], reasoning: false, contextWindow: 8192, maxTokens: 256,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    streamFn: (selected, context) => {
      inputs.push(context.messages[context.messages.length - 1]);
      const stream = createAssistantMessageEventStream();
      const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text: answer }],
        api: selected.api, provider: selected.provider, model: selected.id, timestamp: Date.now(),
        stopReason: 'stop' as const, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0,
          totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      queueMicrotask(() => { stream.push({ type: 'start', partial: message });
        stream.push({ type: 'done', reason: 'stop', message }); });
      return stream;
    },
  }));
  const lists = vi.spyOn(BrowserModelCatalogAppServer.prototype, 'request');
  const requests = vi.spyOn(BrowserProjectAppServer.prototype, 'request');
  const opens = vi.spyOn(BrowserLocalProjectBackend.prototype, 'openSession');
  const open = async () => {
    await act(async () => { app = await startSimpleWeb(root); });
  };
  await open();
  const user = userEvent.setup();
  await user.type(await screen.findByPlaceholderText('Enter your name'), 'Local user');
  await user.click(screen.getByRole('button', { name: 'Start' }));
  await user.click(await screen.findByText('Personal'));
  await user.click(await screen.findByText('Keep everything private'));
  await screen.findByText(model.name);
  expect(screen.queryByText('ChatGPT')).toBeNull();
  expect(lists.mock.calls.map(([method]) => method)).toContain('interpreter/model/list');
  expect(acquireGgufAsset).not.toHaveBeenCalled();
  expect(opens).not.toHaveBeenCalled();
  await user.click(screen.getByTestId(`browser-model-card-${model.id}-toggle`));
  await user.click(screen.getByTestId(ONBOARDING_CONTINUE_BUTTON_ID));
  const editor = await screen.findByTestId(MAIN_COMPOSER_INPUT_ID);
  expect(editor.closest('[data-simple-shell]')).toHaveAttribute('data-simple-thread-id', 'simple_main');
  expect(opens).toHaveBeenCalledExactlyOnceWith(model.id);
  expect(createWllamaRuntime).toHaveBeenCalledOnce();
  expect(vi.mocked(acquireGgufAsset).mock.calls.map(args => [args[0], args[6]]))
    .toEqual([[model.assets[0], undefined], [model.assets[0], undefined]]);
  const { appServer, threadId }: Awaited<ReturnType<BrowserLocalProjectBackend['openSession']>> =
    await opens.mock.results[0].value;
  expect(requests).toHaveBeenCalledWith('thread/read', { threadId, includeTurns: true });
  const events: string[] = [];
  const completed = vi.fn();
  const unsubscribe = appServer.subscribe(event => {
    events.push(event.method);
    if (event.method === 'turn/completed') completed(event.params.threadId, event.params.turn.id);
  });
  await user.type(editor, prompt + '{Enter}');
  await screen.findByText(answer);
  await waitFor(() => expect(completed).toHaveBeenCalledOnce());
  unsubscribe();
  expect(events[0]).toBe('turn/started');
  expect(events).toContain('item/completed');
  expect(inputs).toHaveLength(1);
  expect(JSON.stringify(inputs[0])).toContain(prompt);
  const read = () => appServer.request('thread/read', { threadId, includeTurns: true });
  const { thread } = await read();
  expect(thread.id).toBe(threadId);
  expect(thread.turns).toMatchObject([{ status: 'completed' }]);
  expect(completed).toHaveBeenCalledWith(thread.id, thread.turns[0].id);
  expect(JSON.stringify(thread.turns[0].items)).toContain(answer);
  await expect(appServer.request('thread/read', { threadId: 'other', includeTurns: true }))
    .rejects.toThrow('identity mismatch');
  await close();
  await open();
  await screen.findByTestId(MAIN_COMPOSER_INPUT_ID);
  await user.click(await screen.findByRole('button', { name: 'Open drawer' }));
  await screen.findByText(answer);
  expect(opens).toHaveBeenCalledTimes(2);
  expect(inputs).toHaveLength(1);
  expect(fetch).not.toHaveBeenCalled();
  expect(EventSource).not.toHaveBeenCalled();
});
