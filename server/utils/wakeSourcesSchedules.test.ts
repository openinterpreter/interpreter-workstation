import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WakeSources, type WakeNative } from './wakeSources';

const tempDirs: string[] = [];

function createTempWakeSources() {
  const dir = mkdtempSync(path.join(tmpdir(), 'wake-schedules-test-'));
  tempDirs.push(dir);
  const native: WakeNative = {
    inspect: async () => ({ activeTurnId: null, messages: [], clientIds: [], clientTurns: [] }),
    steer: async () => 'turn-1',
    start: async () => 'turn-1',
  };
  return new WakeSources(native, dir, 30_000, { intervalMs: 0, followUpMs: 0 });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('WakeSources.listAllSchedules', () => {
  test('lists schedules across threads, filters cancelled by default, and sorts active earliest-first', async () => {
    const ws = createTempWakeSources();
    await ws.initialize();
    try {
      const later = new Date(Date.now() + 3600_000).toISOString();
      const sooner = new Date(Date.now() + 600_000).toISOString();

      await ws.put({
        id: 'later-task',
        threadId: 'thread-a',
        kind: 'schedule',
        at: later,
        message: 'Check metrics later',
      });
      await ws.put({
        id: 'soon-task',
        threadId: 'thread-b',
        kind: 'schedule',
        at: sooner,
        everyMs: 3600_000,
        message: 'Hourly status digest',
      });
      await ws.put({
        id: 'paused-task',
        threadId: 'thread-c',
        kind: 'schedule',
        dailyAt: '09:00',
        timeZone: 'America/Los_Angeles',
        message: 'Morning brief',
      });
      await ws.pause('thread-c', 'paused-task');

      await ws.put({
        id: 'cancelled-task',
        threadId: 'thread-d',
        kind: 'schedule',
        at: sooner,
        message: 'Cancelled task',
      });
      await ws.cancel('thread-d', 'cancelled-task');

      await ws.put({
        id: 'cmd-source',
        threadId: 'thread-e',
        kind: 'command',
        argv: ['/bin/echo', 'hi'],
      });

      const activeList = ws.listAllSchedules();
      expect(activeList.map((s) => s.id)).toEqual(['soon-task', 'later-task', 'paused-task']);
      expect(activeList[0].definitionDigest.version).toBe(1);
      expect('sha256' in activeList[0].definitionDigest).toBe(true);
      expect(activeList[2].paused).toBe(true);

      const fullList = ws.listAllSchedules({ includeCancelled: true });
      expect(fullList.map((s) => s.id)).toEqual([
        'soon-task',
        'later-task',
        'paused-task',
        'cancelled-task',
      ]);
    } finally {
      await ws.stop();
    }
  });
});
