import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { clearConfigCache, loadConfig, setConfigOverride } from '../configStore';
import { DESKTOP_CHANGELOG, compareSemver } from '../../shared/changelog';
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
    const expectedUnseen = DESKTOP_CHANGELOG.releases
      .filter((release) => compareSemver(release.version, '0.2.278') > 0)
      .map((release) => release.version);
    expect(expectedUnseen.length).toBeGreaterThanOrEqual(2);
    expect(expectedUnseen).toContain(state.currentVersion);
    expect(state.unseenReleases.map((r) => r.version)).toEqual(expectedUnseen);

    await markWhatsNewSeen(state.currentVersion);
    const afterSeen = await getWhatsNewState();
    expect(afterSeen.unseenReleases).toEqual([]);
  });
});
