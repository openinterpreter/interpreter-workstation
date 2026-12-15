import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { getCodexClient, getCodexService } from '../../src/lib/codex/service';
import { readyWakeSources, registerFleetWakeHost, stopWakeSources, wakeNative, wakeSources as w }
  from '../../server/utils/wakeSourcesRuntime';

// Isolated process with a real singleton, service admission and steer client.
// No connection, clock, credentials or project data from the running host.
assert.ok(process.env.INTERPRETER_USER_DATA_DIR && process.env.INTERPRETER_USER_DATA_DIR === process.env.HOME);
assert.equal(w['file'], process.env.HOME + '/wake-sources.json');
Object.assign(w['timing'], { intervalMs: 0, followUpMs: 0, retryMs: 0 });
const argv = ['/fixture/blue', 'agents', 'overview', '--wake-stalled', '--idle-minutes', '30'];
const grant = { computer: 'fixture', threadId: 'supervisor', sourceId: 'fleet-stalled' as const,
  generation: 'original', executableSha256: 'a'.repeat(64),
  argvSha256: createHash('sha256').update(JSON.stringify(argv)).digest('hex') };
const source = { id: grant.sourceId, threadId: grant.threadId, kind: 'command' as const, argv };
const history: string[] = [];
const goals: string[] = [];
let generation = 1;
let replaceBeforeSend = false;
let idle = false;
const client = getCodexClient();
Object.assign(client, {
  connectedRuntimeGeneration: () => generation,
  rpcRequest: async (method: string, request: { threadId: string; input: { text: string }[] },
    options: { skipEnsureConnected: boolean }) => {
    assert.equal(method, 'turn/steer');
    assert.equal(request.threadId, grant.threadId);
    assert.equal(options.skipEnsureConnected, true);
    history.push(request.input[0].text);
    return { turnId: 'live' };
  },
});
const steer = client.steerTurn.bind(client);
client.steerTurn = (...args) => {
  if (replaceBeforeSend) generation++;
  return steer(...args);
};
Object.assign(getCodexService(), {
  readThreadShell: async (id: string) => ({ id }),
  resumeExistingThreadForInput: async () => { generation++; },
  scanTurnsNewestFirst: async (_: string, visit: (turn: unknown) => void) => {
    visit({ id: 'live', status: idle ? 'completed' : 'inProgress', items: history.map(text =>
      ({ type: 'userMessage', content: [{ type: 'text', text }] })) });
  },
});
wakeNative.onGoalInput = async a => { goals.push(a.eventId); return true; };
const poll = async () => { await w.tick(); await Promise.all(w['commandTasks']); };
const state = () => w.list(grant.threadId);
assert.ok(w.reservedProjectWake(grant.sourceId, 'ordinary'));
assert.equal(w['projectDestination'], undefined);
let current = { ...grant };
let calls = 0;
let id = 'projects-unknown-2026121412';
const register = () => registerFleetWakeHost({ ...grant, argv }, () => current, async (input, policy, deps) => {
  assert.equal(input.generation, policy.current()?.generation);
  assert.equal(deps.fixture, true);
  calls++;
  return JSON.stringify({ id, message: 'Report' });
}, { fixture: true });
register();
assert.throws(register);
await readyWakeSources();
try {
  for (const change of [{ computer: 'other' }, { threadId: 'other' }, { generation: 'other' },
    { executableSha256: 'b'.repeat(64) }, { argvSha256: 'c'.repeat(64) }]) {
    current = { ...grant, ...change };
    await w.put(source); await poll();
    assert.equal(state().sources[0].stopped, 'operator_review');
    assert.equal(state().events.length, 0);
    assert.equal(calls, 0);
  }
  current = { ...grant };
  await w.put(source); await poll();
  assert.equal(state().events[0].status, 'pending');
  generation++;
  await poll();
  assert.equal(state().events[0].status, 'held');
  id = 'projects-due-' + 'a'.repeat(64);
  await w.put(source); await poll();
  replaceBeforeSend = true;
  await poll();
  assert.equal(state().events[1].status, 'held');
  assert.equal(history.length, 0);
  replaceBeforeSend = false;
  id = 'projects-due-' + 'b'.repeat(64);
  await w.put(source); await poll(); await poll(); await poll();
  assert.equal(state().events[2].status, 'admitted');
  assert.equal(history.length, 1);
  assert.deepEqual(goals, []);
  idle = true;
  id = 'projects-due-' + 'c'.repeat(64);
  await w.put(source); await poll(); await poll();
  assert.equal(state().events[3].status, 'held');
  assert.equal(history.length, 1);
  assert.deepEqual(goals, []);
} finally { await stopWakeSources(); }
console.log('host controls passed');
