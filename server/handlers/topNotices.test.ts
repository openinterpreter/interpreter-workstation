import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { clearConfigCache, loadConfig, setConfigOverride } from '../configStore';
import { dismissTopNotice, listTopNotices, SIMPLE_WHATS_NEW_VERSION } from './topNotices';

describe('topNotices', () => {
  beforeEach(() => {
    setConfigOverride({
      agents: {},
    } as never);
  });

  afterEach(() => {
    clearConfigCache();
  });

  test('retires hardcoded inline whats-new notices in favor of version-diff WhatsNewModal', async () => {
    const { notices } = await listTopNotices();
    expect(notices).toEqual([]);
  });

  test('dismisses legacy notice ids safely', async () => {
    await dismissTopNotice('whats-new');

    const config = await loadConfig();
    expect(config.dismissedTopNoticeVersions?.['whats-new']).toBe(SIMPLE_WHATS_NEW_VERSION);
  });
});
