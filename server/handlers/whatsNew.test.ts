import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { clearConfigCache, loadConfig, setConfigOverride } from '../configStore';
import { getWhatsNewState, markWhatsNewSeen, resolveCurrentAppVersion } from './whatsNew';

describe('whatsNew handler', () => {
  beforeEach(() => {
    setConfigOverride({
      agents: {},
      onboardingState: { completed: false },
    } as never);
  });

  afterEach(() => {
    clearConfigCache();
  });

  test('suppresses What’s New on fresh first-time install and stamps current version', async () => {
    const state = await getWhatsNewState();
    expect(state.unseenReleases).toEqual([]);
    expect(state.lastSeenVersion).toBe(resolveCurrentAppVersion());

    const config = await loadConfig();
    expect(config.lastSeenAppVersion).toBe(resolveCurrentAppVersion());
  });

  test('returns releases strictly newer than lastSeenAppVersion on upgrade', async () => {
    setConfigOverride({
      agents: {},
      onboardingState: { completed: true },
      lastSeenAppVersion: '0.2.278',
    } as never);

    const state = await getWhatsNewState();
    expect(state.unseenReleases.map((r) => r.version)).toEqual(['0.2.280', '0.2.279']);

    await markWhatsNewSeen(state.currentVersion);
    const afterSeen = await getWhatsNewState();
    expect(afterSeen.unseenReleases).toEqual([]);
  });
});
