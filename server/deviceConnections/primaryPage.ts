import { primaryDictation } from './primaryDictation';

// No general renderer, privileged page bridge, persistent storage or external scripts.
const head = (extraStyles = '') => `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer"><title>Interpreter · Primary</title>
<style>
:root{font:16px system-ui;color-scheme:light dark}
body{margin:0;background:Canvas;color:CanvasText}
iframe{position:fixed;inset:0;width:100%;height:100%;border:0}
main{position:fixed;bottom:max(14px,env(safe-area-inset-bottom));left:4%;right:4%;margin:auto;max-width:36rem;background:Canvas;border-radius:24px;padding:12px;box-shadow:0 3px 30px #0002;border:1px solid #80808042}
form,header{display:flex;align-items:center;gap:8px}
button,input{font:inherit;padding:9px 12px;border:none;border-radius:24px}
input{flex:1;min-width:0;background:transparent}button{cursor:pointer}
#history{max-height:53dvh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
p{line-height:1.45;margin:10px}.user{padding:10px 14px;background:#8882;border-radius:16px;margin-left:15%}
small{display:block;padding:0 12px;color:GrayText}header{justify-content:space-between}${extraStyles}
</style><body>`;

export const phonePairPage = head() + `<main><p id="message">Connect to this desktop’s Primary conversation? You can read its history and send messages to its agent.</p>
<button hidden id="connect">Connect iPhone</button></main><script src="/primary/pair.js"></script></body></html>`;
export const phonePairScript = `(() => {
  const match = /^#code=([A-Za-z0-9_-]{24})$/.exec(location.hash);
  history.replaceState(null, '', '/primary/pair');
  const button = document.getElementById('connect');
  const status = document.getElementById('message');
  if (!match) { status.textContent = 'Invalid invitation. Request a new link.'; return; }
  button.hidden = false;
  button.onclick = async () => {
    button.disabled = true;
    try {
      const response = await fetch('/primary/claim', {method:'POST', redirect:'error',
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({code:match[1]})});
      if (response.ok) { location.replace('/primary/'); return; }
      status.textContent = 'Invitation expired or unavailable. Request a new link.';
    } catch { status.textContent = 'Desktop unavailable. Check the connection and request a new link.'; }
  };
})();`;

export const phonePage = head(`
#dictationStatus[hidden]{display:none}
#dictate,#dictationStop,#dictationCancel{min-width:44px;min-height:44px}
#dictate svg{vertical-align:middle;pointer-events:none}
`) + `<iframe hidden title="Primary interface" sandbox="allow-scripts allow-same-origin"></iframe>
<main><section hidden><header><strong>Primary</strong><button id="disconnect">Disconnect</button></header>
<div id="history" aria-live="polite"></div></section><small role="status">Connecting…</small>
<small id="dictationStatus" role="status" hidden></small>
<form><button type="button" id="toggle" aria-label="Toggle conversation">☰</button>
<input aria-label="Message Primary" placeholder="Message Primary" autocomplete="off" maxlength="8000" disabled>
<button id="dictate" type="button" aria-label="Dictate message" hidden>
<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5M9 22h6"/></svg>
</button>
<button id="dictationStop" type="button" aria-label="Stop dictation" hidden>Stop</button>
<button id="dictationCancel" type="button" aria-label="Cancel dictation" hidden>Cancel</button>
<button id="send" type="button" disabled>Send</button></form></main>
<script src="/primary/app.js"></script></body></html>`;

export const phoneScript = `(() => {
  const $ = selector => document.querySelector(selector);
  const status = $('small'), input = $('input'), send = $('#send'), history = $('#history'), frame = $('iframe');
  let stream, pending = false, disconnected = false, uncertain = false;
  ${primaryDictation}
  function clear() {
    disconnected = true;
    dictate.dataset.disconnected = 'true';
    retire(false);
    stream?.close();
    frame.removeAttribute('src'); frame.hidden = true;
    input.value = ''; input.disabled = send.disabled = true;
    history.replaceChildren();
    status.textContent = 'Disconnected. Reopen this desktop to reconnect.';
  }
  $('#toggle').onclick = () => { $('section').hidden = !$('section').hidden; history.scrollTop = history.scrollHeight; };
  $('#disconnect').onclick = async () => {
    clear();
    try {
      const r = await fetch('/primary/session', {method:'DELETE',redirect:'error'});
      if (r.ok || r.status === 401) {status.textContent = 'Disconnected. Pair again from Settings.'; return;}
    } catch {}
    status.textContent = 'Disconnect not confirmed. Revoke in desktop Settings.';
  };
  // No default submit button: composer Return must never activate Send.
  // Suppress implicit submission without interfering with IME confirmation.
  $('form').onsubmit = e => e.preventDefault();
  send.onclick = async e => {
    e.preventDefault();
    if (!e.isTrusted) return;
    const text = input.value.trim();
    if (!text || pending || disconnected || input.disabled || attempt) return;
    pending = true;
    announce('');
    syncPill();
    input.value = ''; $('section').hidden = false;
    try {
      const r = await fetch('/primary/message',{method:'POST',redirect:'error',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({text})});
      if ([401,403,409].includes(r.status)) return clear();
      if (!r.ok) throw Error();
    } catch {
      uncertain = true; status.textContent = 'Delivery unknown. Check history before sending again.';
    } finally { pending = false; syncPill(); }
  };
  addEventListener('message', async event => {
    const {data,source,origin} = event;
    const current = () => !disconnected && !frame.hidden && source === frame.contentWindow &&
      origin === new URL(frame.src).origin;
    const protocol = 'interpreter-interface-v1';
    if (!current() || data?.protocol !== protocol || typeof data.id !== 'string' || data.id.length > 256) return;
    const reply = (ok,value) => {
      if (current()) frame.contentWindow?.postMessage({protocol,type:'response',id:data.id,ok,value,
        error:ok ? undefined : 'Unavailable on this connection.'},origin);
    };
    const action = data.type;
    if (!['state-get','state-set','state-update'].includes(action)) {
      reply(false); return;
    }
    const body = action.endsWith('-get') ? {} : action === 'state-update'
      ? {key:data.key,value:data.value,expected:data.expected} : {value:data.value,expected:data.expected};
    try {
      const response = await fetch('/primary/interface/'+action,{method:'POST',redirect:'error',
        headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      if (response.status === 401 || response.status === 409) { clear(); return; }
      if (!response.ok) throw Error();
      reply(true,(await response.json()).value);
    } catch { reply(false); }
  });
  stream = new EventSource('/primary/events');
  stream.onerror = clear;
  stream.onmessage = e => {
    if (disconnected) return;
    const data = JSON.parse(e.data);
    const bottom = history.scrollHeight - history.scrollTop - history.clientHeight < 40;
    history.replaceChildren(...data.messages.map(item => {
      const p = document.createElement('p'); p.textContent = item.text; p.className = item.role; return p;
    }));
    if (bottom) history.scrollTop = history.scrollHeight;
    if (!uncertain) status.textContent = data.running ? 'Primary · Working…' : 'Primary';
    input.disabled = false; syncPill();
    if (!data.preview) { frame.hidden = true; frame.removeAttribute('src'); }
    else if (frame.hidden) { frame.src = data.preview; frame.hidden = false; }
  };
  addEventListener('pagehide',clear);
  addEventListener('pageshow',e=>{if(e.persisted) location.replace('/primary/');});
})();`;
