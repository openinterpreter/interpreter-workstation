// Served by the restricted proxy, never forwarded to the general bridge.
export function primaryBridge(shell: string) {
  return `(() => {
  const protocol = 'interpreter-interface-v1', origin = ${JSON.stringify(shell)};
  const pending = new Map();
  addEventListener('message', ({origin: sender, source, data}) => {
    if (sender !== origin || source !== window.parent || data?.protocol !== protocol || data.type !== 'response') return;
    const task = pending.get(data.id);
    if (!task) return;
    pending.delete(data.id);
    clearTimeout(task.timer);
    if (data.ok) task.resolve(data.value); else task.reject(Error('State unavailable'));
  });
  const request = (type, args) => new Promise((resolve, reject) => {
    if (pending.size >= 32) throw Error('Too many pending requests');
    const id = crypto.randomUUID();
    const timer = setTimeout(() => { pending.delete(id); reject(Error('State unconfirmed')); }, 15000);
    pending.set(id, {resolve, reject, timer});
    window.parent.postMessage({protocol, id, type, ...args}, origin);
  });
  let snapshot;
  window.Interpreter = Object.freeze({state: Object.freeze({
    get: async options => {
      const result = await request('state-get');
      if (!options?.observe) snapshot = structuredClone(result);
      return result;
    },
    set: value => request('state-set', {value, expected: snapshot ?? {}}),
    update: (key, value, expected) => request('state-update', {key, value, expected:
      expected ?? (snapshot && (Object.hasOwn(snapshot, key) ? [snapshot[key]] : []))}),
  })});
})();`;
}
