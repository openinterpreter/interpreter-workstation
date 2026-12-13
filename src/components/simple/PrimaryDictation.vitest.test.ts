import { expect, test, vi } from 'vitest';
import { phonePage, phonePairPage, phonePairScript, phoneScript } from '../../../server/deviceConnections/primaryPage';

// Execute the delivered script, with one isolated DOM and no network per case.
// A direct handler call models the browser trust bit only; the native prompt,
// isolated-world observer and actual audio capture require iOS verification.
function pill() {
  const page = new DOMParser().parseFromString(phonePage, 'text/html');
  const events = new EventTarget();
  const fetch = vi.fn(async (_path: string, _options: RequestInit) => ({ ok: true, status: 202 }));
  let stream!: Source;
  class Source {
    onmessage!: (event: { data: string }) => void;
    onerror!: () => void;
    close = vi.fn();
    constructor() { stream = this; }
  }
  new Function('document', 'addEventListener', 'EventSource', 'fetch', 'crypto', phoneScript)(
    page, events.addEventListener.bind(events), Source, fetch, crypto);
  const input = page.querySelector('input')!;
  const button = (id: string) => page.querySelector<HTMLButtonElement>('#' + id)!;
  const mic = button('dictate'), stop = button('dictationStop'), cancel = button('dictationCancel');
  const send = button('send');
  function tap(control: HTMLButtonElement) {
    expect(control.hidden || control.disabled).toBe(false);
    control.onclick!.call(control, { isTrusted: true, preventDefault() {} } as PointerEvent);
  }
  const native = (type: string, id = '', text?: string) =>
    page.dispatchEvent(new CustomEvent('primary-dictation', { detail: JSON.stringify({ type, id, text }) }));
  const live = () => stream.onmessage({ data: JSON.stringify({ messages: [], running: true }) });
  function begin(draft = 'one two three', from = 4, to = 7) {
    live();
    native('available');
    input.value = draft;
    input.setSelectionRange(from, to, 'backward');
    tap(mic);
    const id = mic.dataset.session!;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    return id;
  }
  const submit = () => page.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  return { page, events, input, mic, stop, cancel, send, native, live, begin, submit, fetch, tap, stream };
}

test('authenticated shell only: no capability by default, no microphone API or preview command', () => {
  const p = pill();
  expect(phonePairPage + phonePairScript).not.toMatch(/dictat/i);
  expect(phoneScript).not.toMatch(/getUserMedia|SpeechRecognition|messageHandlers|localStorage|sessionStorage|indexedDB|console\./);
  expect(p.mic.hidden).toBe(true);
  expect(p.mic.type).toBe('button');
  expect(p.send.type).toBe('button');
  expect(p.submit()).toBe(false);
  expect(p.mic.getAttribute('aria-label')).toBe('Dictate message');
  p.live();
  expect(p.mic.hidden).toBe(true);
  p.native('available', 'unexpected');
  p.events.dispatchEvent(new MessageEvent('message', { data: { type: 'available', id: '' } }));
  expect(p.mic.hidden).toBe(true);
  p.native('available');
  expect(p.mic.hidden).toBe(false);
  p.mic.click(); // synthetic click must not initiate an attempt
  expect(p.mic.dataset.session).toBeUndefined();
  expect(p.send.disabled).toBe(false);
  expect(p.fetch).not.toHaveBeenCalled();
  p.native('unavailable');
  expect(p.mic.hidden).toBe(true);
});

test('even the active preview cannot signal capability or submit a voice command through the state bridge', () => {
  const p = pill();
  const frame = p.page.querySelector('iframe')!;
  const preview = { postMessage: vi.fn() };
  Object.defineProperty(frame, 'contentWindow', { value: preview });
  const origin = 'https://preview.example.invalid';
  p.stream.onmessage({ data: JSON.stringify({ messages: [], preview: origin + '/', running: true }) });
  const message = new MessageEvent('message', { origin, data: {
    id: 'one', protocol: 'interpreter-interface-v1', type: 'primary-dictation',
  } });
  Object.defineProperty(message, 'source', { value: preview });
  p.events.dispatchEvent(message);
  expect(preview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ ok: false }), origin);
  expect(p.mic.hidden).toBe(true);
  expect(p.mic.dataset.session).toBeUndefined();
  expect(p.fetch).not.toHaveBeenCalled();
});

test('requires live connection even if native availability arrives first', () => {
  const p = pill();
  p.native('available');
  expect(p.mic.hidden).toBe(true);
  p.live();
  expect(p.mic.hidden).toBe(false);
});

test('confirmed full replacements, stop then final, SSE and explicit send only', () => {
  const p = pill(), id = p.begin();
  expect(p.cancel.hidden).toBe(false);
  expect(p.stop.hidden).toBe(true);
  p.native('partial', id, 'early');
  p.native('final', id, 'early');
  expect(p.input.value).toBe('one two three');
  p.submit();
  p.native('started', id);
  p.native('partial', id, 'a');
  expect(p.input.value).toBe('one a three');
  expect(p.input.selectionStart).toBe(5);
  p.native('partial', id, 'a 🥝');
  p.native('partial', id, 'a 🥝');
  expect(p.input.value).toBe('one a 🥝 three');
  expect(p.input.selectionStart).toBe(8);
  expect(p.input.disabled || p.input.readOnly).toBe(false);
  p.live();
  expect(p.send.disabled).toBe(true);
  p.submit();
  p.tap(p.stop);
  expect(p.mic.dataset.session).toBe(id);
  p.native('partial', id, 'late');
  expect(p.input.value).toBe('one a 🥝 three');
  p.submit();
  p.native('final', id, 'a pear');
  expect(p.input.value).toBe('one a pear three');
  expect(p.input.selectionStart).toBe(10);
  expect(p.mic.dataset.session).toBeUndefined();
  expect(p.send.disabled).toBe(false);
  p.native('final', id, 'duplicate');
  expect(p.fetch).not.toHaveBeenCalled();
  p.input.value += '!';
  p.input.dispatchEvent(new Event('input'));
  p.submit();
  p.send.click();
  expect(p.fetch).not.toHaveBeenCalled();
  p.tap(p.send);
  expect(p.fetch).toHaveBeenCalledTimes(1);
  expect(p.fetch).toHaveBeenCalledWith('/primary/message', expect.objectContaining({
    body: JSON.stringify({ text: 'one a pear three!' }),
  }));
});

test('preserves moved selection in suffix, caret before insertion, and handles a shorter correction', () => {
  const p = pill(), id = p.begin('abc def', 3, 3);
  p.native('started', id);
  p.native('partial', id, ' hello');
  p.input.setSelectionRange(10, 13, 'backward');
  p.native('partial', id, ' x');
  expect(p.input.value).toBe('abc x def');
  expect([p.input.selectionStart, p.input.selectionEnd, p.input.selectionDirection]).toEqual([6, 9, 'backward']);
  p.input.setSelectionRange(1, 1);
  p.native('final', id, ' world');
  expect(p.input.value).toBe('abc world def');
  expect(p.input.selectionStart).toBe(1);
  expect(p.fetch).not.toHaveBeenCalled();
});

test.each(['user', 'cancel', 'error', 'unavailable', 'empty', 'overflow'])('%s restores draft and original selection', action => {
  const p = pill(), id = p.begin();
  p.native('started', id);
  p.native('partial', id, 'anything');
  if (action === 'user') p.tap(p.cancel);
  else if (action === 'unavailable') p.native(action);
  else if (action === 'overflow') p.native('final', id, 'x'.repeat(8000));
  else if (action === 'empty') p.native('final', id, '');
  else p.native(action, id);
  p.native('final', id, 'too late');
  expect(p.input.value).toBe('one two three');
  expect([p.input.selectionStart, p.input.selectionEnd, p.input.selectionDirection]).toEqual([4, 7, 'backward']);
  expect(p.mic.dataset.session).toBeUndefined();
  expect(p.mic.hidden).toBe(action === 'unavailable');
  expect(p.fetch).not.toHaveBeenCalled();
});

test('a refused confirmation or oversized snapshot does not alter the original draft', () => {
  const p = pill(), id = p.begin();
  p.native('cancel', id);
  expect(p.input.value).toBe('one two three');
  expect(p.send.disabled).toBe(false);
  p.input.value = 'a'.repeat(p.input.maxLength + 1);
  p.tap(p.mic);
  expect(p.mic.dataset.session).toBeUndefined();
  expect(p.input.value.length).toBe(8001);
  expect(p.fetch).not.toHaveBeenCalled();
});

test('cancel before permission retires id; callbacks cannot affect a subsequent attempt', () => {
  const p = pill(), old = p.begin();
  p.tap(p.cancel);
  const id = p.begin();
  expect(id).not.toBe(old);
  p.native('started', old);
  p.native('final', old, 'late');
  p.native('cancel', old);
  expect(p.input.value).toBe('one two three');
  expect(p.mic.dataset.session).toBe(id);
  expect(p.stop.hidden).toBe(true);
  p.native('started', id);
  p.native('final', id, 'ok');
  expect(p.input.value).toBe('one ok three');
  expect(p.fetch).not.toHaveBeenCalled();
});

test.each(['input', 'compositionstart', 'silent'])('%s retires recognition without overwriting the edit', kind => {
  const p = pill(), id = p.begin();
  p.native('started', id);
  p.native('partial', id, 'live');
  p.input.value += ' edited';
  p.input.setSelectionRange(1, 1);
  if (kind !== 'silent') p.input.dispatchEvent(new Event(kind));
  p.native('partial', id, 'wrong');
  p.native('final', id, 'wrong');
  p.native('cancel', id);
  expect(p.input.value).toBe('one live three edited');
  expect(p.input.selectionStart).toBe(1);
  expect(p.mic.dataset.session).toBeUndefined();
  expect(p.fetch).not.toHaveBeenCalled();
});

test.each(['pagehide', 'revocation'])('%s discards draft and blocks stale callbacks, including availability', reason => {
  const p = pill(), id = p.begin();
  p.native('started', id);
  p.native('partial', id, 'live');
  if (reason === 'pagehide') p.events.dispatchEvent(new Event(reason));
  else p.stream.onerror();
  p.native('available');
  p.native('final', id, 'wrong');
  p.live();
  expect(p.mic.dataset.disconnected).toBe('true');
  expect(p.mic.dataset.session).toBeUndefined();
  expect(p.mic.hidden && p.send.disabled && p.input.disabled).toBe(true);
  expect(p.input.value).toBe('');
  expect(p.fetch).not.toHaveBeenCalled();
});
