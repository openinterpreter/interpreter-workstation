// Shared by the restricted preview and desktop. Only an explicit read or a
// confirmed direct write advances this caller's prior. Observers and hook
// writes have their own priors and must not silently rebase pending edits.
export const SIMPLE_STATE_BRIDGE = `
  let prior = {};
  let readSequence = 0;
  const commit = async (before, type, payload, next) => {
    const result = await request(type, payload);
    if (result?.success !== true) throw Error('State unconfirmed');
    if (prior === before) prior = next;
    return result;
  };
  const state = Object.freeze({
    get: async options => {
      if (options?.observe) return request('state-get');
      const before = prior, sequence = ++readSequence;
      const value = await request('state-get');
      if (prior === before && readSequence === sequence) prior = structuredClone(value);
      return value;
    },
    set: async value => {
      const next = structuredClone(value);
      return commit(prior, 'state-set', { value: next, expected: prior }, next);
    },
    update: async (key, value, expected) => {
      if (expected !== undefined) return request('state-update', { key, value, expected });
      const next = structuredClone(value);
      const saved = Object.prototype.hasOwnProperty.call(prior, key) ? [prior[key]] : [];
      return commit(prior, 'state-update', { key, value: next, expected: saved }, { ...prior, [key]: next });
    },
  });`;
