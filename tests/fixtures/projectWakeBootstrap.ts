import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { getCodexClient } from '../../src/lib/codex/service';
import { readyWakeSources, registerFleetWakeHost, stopWakeSources, wakeNative, wakeSources as w }
  from '../../server/utils/wakeSourcesRuntime';

const home = process.env.INTERPRETER_USER_DATA_DIR!;
assert.ok(home && home === process.env.HOME && /wake-bootstrap-[^/\\]+$/.test(home));
assert.equal(w['file'], home + '/wake-sources.json');
const [mode, phase] = process.argv.slice(2);
const isolated = mode === 'isolated';
const threadId = 'original';
const id = 'fleet-stalled';
const report = 'projects-unknown-2026121512';
const argv = [home + '/fixture', 'agents', 'overview', '--wake-stalled', '--idle-minutes', '30'];
// The ordinary executable writes a marker so a fallback cannot hide behind
// a parse error or dedup. No network, actual schedules or native transport.
const marker = home + '/ordinary';
await writeFile(argv[0], '#!/bin/sh\necho ran >> "$HOME/ordinary"\necho \'{"id":"legacy","message":"alert"}\'\n', { mode: 0o700 });
const grant = { computer: 'fixture', threadId, sourceId: id as 'fleet-stalled', generation: 'first',
  executableSha256: 'a'.repeat(64), argvSha256: createHash('sha256').update(JSON.stringify(argv)).digest('hex') };
let projected = 0;
let offered = 0;
const enroll = () => registerFleetWakeHost({ ...grant, argv }, () => grant, async () => {
  projected++;
  return JSON.stringify({ id: report, message: 'coverage' });
}, {});
Object.assign(getCodexClient(), { connectedRuntimeGeneration: () => 1 });
Object.assign(w['timing'], { intervalMs: 0, followUpMs: 0, retryMs: 0 });
const history: string[] = [];
wakeNative.inspect = async () => ({ messages: history, activeTurnId: 'active' });
wakeNative.steer = async (_, turn, text) => { offered++; history.push(text); return turn; };
wakeNative.onGoalInput = async () => true;
if (phase === 'enrolled') enroll();
if (phase === 'ordinary' && isolated) await writeFile(w['file'], '{"sources":[],"events":[]}');
await readyWakeSources(isolated ? 'isolated' : undefined);
const poll = async () => { await w.tick(Date.now() + 600000); await Promise.all(w['commandTasks']); };
try {
  assert.throws(enroll);
  if (isolated) {
    await poll();
    assert.equal(projected + offered, 0);
    w.releaseIsolation();
  }
  await assert.rejects(w.ingest(threadId, id, 'legacy', 'spoof'));
  await assert.rejects(w.ingest(threadId, 'other', report, 'spoof'));
  if (phase !== 'lost') await w.put({ id, threadId, kind: 'command', argv });
  else await w.put({ id: 'alias', threadId, kind: 'command', argv });
  await poll(); await poll(); await poll();
  const { sources, events } = w.list(threadId);
  if (phase === 'lost') {
    assert.deepEqual(sources.map(s => s.stopped), ['operator_review', 'operator_review']);
    assert.equal(projected + offered, 0);
  } else {
    assert.equal(sources[0].status, 'waiting');
    assert.equal(offered, 1);
    assert.ok(events.some(e => e.eventId === (phase === 'ordinary' ? 'legacy' : report) && e.status === 'admitted'));
    assert.equal(projected > 0, phase === 'enrolled');
  }
  assert.equal(existsSync(marker), phase === 'ordinary');
} finally { await stopWakeSources(); }
