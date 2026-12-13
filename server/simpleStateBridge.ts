// Shared by the restricted preview and desktop. Only an explicit read or a
// confirmed direct write advances this caller's prior. Observers and hook
// writes have their own priors and must not silently rebase pending edits.
export const SIMPLE_STATE_BRIDGE = `
  let prior = {};
  let readSequence = 0;
  // A snapshot starts a new generation. Within it, independent keys can
  // acknowledge out of order, but a late reply cannot supersede its own key.
  let keyVersions = new Map();
  const replace = value => {
    prior = value;
    keyVersions = new Map();
  };
  const commit = async (type, payload, acknowledge) => {
    const result = await request(type, payload);
    if (result?.success !== true) throw Error('State unconfirmed');
    acknowledge();
    return result;
  };
  const state = Object.freeze({
    get: async options => {
      if (options?.observe) return request('state-get');
      const before = prior, sequence = ++readSequence;
      const value = await request('state-get');
      if (prior === before && readSequence === sequence) replace(structuredClone(value));
      return value;
    },
    set: async value => {
      const before = prior, next = structuredClone(value);
      return commit('state-set', { value: next, expected: before }, () => {
        if (prior === before) replace(next);
      });
    },
    update: async (key, value, expected) => {
      if (expected !== undefined) return request('state-update', { key, value, expected });
      const next = structuredClone(value);
      const saved = Object.prototype.hasOwnProperty.call(prior, key) ? [prior[key]] : [];
      const generation = keyVersions, version = generation.get(key);
      return commit('state-update', { key, value: next, expected: saved }, () => {
        if (generation !== keyVersions || generation.get(key) !== version) return;
        generation.set(key, Symbol());
        prior = { ...prior, [key]: next };
      });
    },
  });`;
