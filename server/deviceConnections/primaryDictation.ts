// Included only in the authenticated Primary shell script. Native authorization,
// trusted click observation and the microphone live in iOS, not the page.
export const primaryDictation = String.raw`
  const dictate = $('#dictate'), stop = $('#dictationStop'), cancel = $('#dictationCancel');
  const notice = $('#dictationStatus');
  let available = false, attempt = null;

  function syncPill() {
    const offline = disconnected || input.disabled;
    send.disabled = offline || pending || !!attempt;
    send.hidden = !!attempt;
    dictate.hidden = offline || !available || !!attempt || typeof crypto.randomUUID !== 'function';
    dictate.disabled = pending;
    stop.hidden = attempt?.phase !== 'listening';
    cancel.hidden = !attempt;
  }
  function announce(message) {
    notice.textContent = message;
    notice.hidden = !message;
  }
  function retire(restore, message = '') {
    const previous = attempt;
    attempt = null;
    delete dictate.dataset.session;
    // An edit (including an autofill change without an input event) wins.
    if (restore && previous && input.value === previous.rendered) {
      input.value = previous.draft;
      input.setSelectionRange(previous.from, previous.to, previous.direction);
    }
    announce(message);
    syncPill();
  }
  function releaseDraft() {
    if (attempt || notice.textContent) retire(false);
  }
  input.addEventListener('input', releaseDraft);
  input.addEventListener('compositionstart', releaseDraft);
  dictate.onclick = event => {
    if (!event.isTrusted || disconnected || input.disabled || pending || !available ||
        attempt || dictate.hidden || typeof crypto.randomUUID !== 'function') return;
    const draft = input.value, from = input.selectionStart, to = input.selectionEnd;
    if (draft.length > input.maxLength || from == null || to == null) return;
    const id = crypto.randomUUID();
    attempt = { id, phase: 'pending', draft, from, to, direction: input.selectionDirection,
      rendered: draft, end: to, first: true };
    // The isolated native listener reads this at document bubble, never the draft.
    dictate.dataset.session = id;
    announce('Confirm dictation on your iPhone.');
    syncPill();
  };
  stop.onclick = event => {
    if (!event.isTrusted || attempt?.phase !== 'listening') return;
    attempt.phase = 'stopping';
    announce('Finishing dictation…');
    syncPill();
  };
  cancel.onclick = event => {
    if (event.isTrusted && attempt) retire(true, 'Dictation canceled.');
  };

  function replaceSpeech(current, text) {
    // Each result is the whole utterance. Replace the same original range,
    // not the current selection, which the user may have moved meanwhile.
    const { draft, from, to, end } = current;
    const next = draft.slice(0, from) + text + draft.slice(to);
    if (next.length > input.maxLength) {
      retire(true, 'Dictation too long. Shorten the message and try again.');
      return;
    }
    const start = input.selectionStart, finish = input.selectionEnd, direction = input.selectionDirection;
    const after = from + text.length;
    const follow = current.first && start === from && finish === to;
    const move = pos => pos >= end ? after + pos - end : Math.min(pos, after);
    input.value = next;
    if (follow) input.setSelectionRange(after, after);
    else input.setSelectionRange(move(start), move(finish), direction);
    current.first = false;
    current.end = after;
    current.rendered = next;
  }

  document.addEventListener('primary-dictation', event => {
    if (disconnected || event.target !== document || !('detail' in event) ||
        typeof event.detail !== 'string') return;
    let data;
    try { data = JSON.parse(event.detail); } catch { return; }
    if (!data || typeof data.id !== 'string') return;
    const { type, id, text } = data;
    if (type === 'available' || type === 'unavailable') {
      if (id !== '' || text !== undefined) return;
      available = type === 'available';
      if (!available && attempt) retire(true, 'Dictation unavailable.');
      else syncPill();
      return;
    }
    const current = attempt;
    if (!current || id !== current.id || dictate.dataset.session !== id) return;
    if (input.value !== current.rendered) return retire(false);
    if (type === 'cancel' || type === 'error') {
      retire(true, type === 'cancel' ? 'Dictation canceled.' : 'Dictation unavailable.');
      return;
    }
    if (type === 'started' && current.phase === 'pending' && text === undefined) {
      current.phase = 'listening';
      announce('Listening…');
      syncPill();
      return;
    }
    if (current.phase === 'pending' || (type !== 'partial' && type !== 'final') ||
        (current.phase === 'stopping' && type !== 'final')) return;
    if (typeof text !== 'string' || !text.trim()) {
      if (type === 'final') retire(true, 'No speech detected.');
      return;
    }
    replaceSpeech(current, text.replace(/[\r\n]+/g, ' '));
    if (type === 'final' && attempt === current) retire(false, 'Dictation complete. Review before sending.');
  });
`;
