import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { interruptedLongTurn } from './__tests__/scopedResumeNative.fixture';
import { THREAD_INPUT_SOURCE, wakeClientId } from './utils/wakeSources';

// The actual server restarted on one state directory, with only the native
// runtime faked. Fake sentinel values: assertions use names and booleans only.
const threadId = '00000000-0000-4000-8000-0000000000e1';
const SENTINEL_NAMES = ['TEST_HOST_ONLY_SECRET', 'WORKSTATION_WAKE_TOKEN', 'INTERPRETER_LIVE_OPENAI_API_KEY',
  'INTERPRETER_SUPERVISOR_SIGNER_COMMAND', 'OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY'];
const CALLER_NAMES = ['INTERPRETER_CALLER_TOKEN', 'INTERPRETER_CLI_PATH', 'INTERPRETER_CLI_SERVER_CONNECTION'];
const children: Bun.Subprocess[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) { child.kill(); await child.exited; }
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

type Observation = {
  resumes: Array<{ threadId: string; hadPolicy: boolean; inherit: string | null; shellNames: string[];
    setNames: string[] }>;
  starts: Array<{ threadId: string; clientUserMessageId?: string }>;
  events: Array<{ eventId: string; status: string; turnId: string | null; failureCode: string | null }>;
  carrierBound: boolean;
  carrierLines: string[];
};

async function start(home: string, wake: 'on' | 'off', seed: string) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '__tests__', 'scopedResumeRestart.fixture.ts')], {
    cwd: join(import.meta.dir, '..'), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, HOME: home, USERPROFILE: home, INTERPRETER_HOME: home,
      INTERPRETER_USER_DATA_DIR: join(home, 'user-data'), NODE_ENV: 'test',
      LANG: process.env.LANG ?? 'C.UTF-8',
      SCOPED_FIXTURE_STATE: join(home, 'native.json'), SCOPED_FIXTURE_THREAD: threadId,
      SCOPED_FIXTURE_WAKE: wake, SCOPED_FIXTURE_WAKE_SEED: seed,
      // One transient custody read failure at startup, retried by the typed rule.
      SCOPED_FIXTURE_LOADED_FAILURES: '1',
      INTERPRETER_WORKSTATION_RENDERER_DIR: home, INTERPRETER_DISABLE_FILE_WATCHER: '1',
      ...Object.fromEntries(SENTINEL_NAMES.map(name => [name, 'sentinel'])) },
  });
  children.push(child);
  const reader = child.stdout.getReader();
  let output = '';
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const result = await Promise.race([reader.read(), Bun.sleep(Math.max(1, deadline - Date.now())).then(() => null)]);
    if (result === null || result.done) break;
    output += new TextDecoder().decode(result.value);
    const match = output.match(/FIXTURE_PORT=(\d+)/);
    if (match) { reader.releaseLock(); return `http://127.0.0.1:${match[1]}`; }
  }
  child.kill();
  throw Error(`Fixture failed to start: ${output.slice(-500)} ${(await new Response(child.stderr).text()).slice(-1000)}`);
}

const observe = async (base: string) => (await (await fetch(`${base}/fixture/observation`)).json()) as Observation;

describe('restart with an interrupted long last turn and queued input', () => {
  test('the startup resume is scoped, typed, retried, and admits the pending input exactly once', async () => {
    const home = mkdtempSync(join(tmpdir(), 'scoped-resume-restart-'));
    homes.push(home);
    const now = Date.now();
    writeFileSync(join(home, 'native.json'), JSON.stringify({ threads: [{ id: threadId, cwd: home,
      status: 'active', turns: [interruptedLongTurn('turn-1', Math.floor(now / 1000) - 600)] }] }));
    const seed = JSON.stringify({ sources: [], events: [
      { threadId, sourceId: THREAD_INPUT_SOURCE, eventId: 'input_held', message: '', status: 'held',
        createdAt: new Date(now - 120_000).toISOString() },
      { threadId, sourceId: THREAD_INPUT_SOURCE, eventId: 'input_pending', message: 'queued work',
        status: 'pending', createdAt: new Date(now - 60_000).toISOString() },
    ] });

    // Before the restart: the service holds both inputs and admits nothing.
    let base = await start(home, 'off', seed);
    let seen = await observe(base);
    expect(seen.events.map(event => [event.eventId, event.status])).toEqual([
      ['input_held', 'held'], ['input_pending', 'pending']]);
    expect(seen.resumes).toEqual([]);
    const before = children.pop()!;
    before.kill();
    await before.exited;

    // Restart on the same state directory.
    base = await start(home, 'on', seed);
    const deadline = Date.now() + 20_000;
    do {
      seen = await observe(base);
      if (seen.events.find(event => event.eventId === 'input_pending')?.status === 'admitted') break;
      await Bun.sleep(200);
    } while (Date.now() < deadline);

    // (a) No silently unscoped fallback: the shell gets the scoped carrier policy.
    expect(seen.resumes).toHaveLength(1);
    const resumed = seen.resumes[0]!;
    expect(resumed.hadPolicy).toBe(true);
    expect(resumed.inherit).toBe('core');
    for (const name of SENTINEL_NAMES) expect({ name, present: resumed.shellNames.includes(name) })
      .toEqual({ name, present: false });
    for (const name of ['PATH', 'HOME', 'LANG']) expect(resumed.shellNames.includes(name)).toBe(true);
    // (b) The custody rejection is logged with its typed reason.
    expect(seen.carrierLines).toContain(`[Unloaded thread carrier] ${JSON.stringify({ threadId,
      carrier: 'custody_rejected', check: 'read_failed', custodyStatus: 'notLoaded', attempt: 1, next: 'retry' })}`);
    // (d) Retried under the typed rule: the carrier is attached, its variables present by name.
    expect(seen.carrierBound).toBe(true);
    for (const name of CALLER_NAMES) expect(resumed.setNames.includes(name)).toBe(true);
    // (c) Held stays held; the pending input is admitted exactly once, as a runnable native turn.
    expect(seen.events.map(event => [event.eventId, event.status])).toEqual([
      ['input_held', 'held'], ['input_pending', 'admitted']]);
    expect(seen.starts).toEqual([{ threadId,
      clientUserMessageId: wakeClientId({ threadId, sourceId: THREAD_INPUT_SOURCE, eventId: 'input_pending' }) }]);
    expect(seen.events.find(event => event.eventId === 'input_pending')?.turnId).toBe('turn-2');
    // Nothing is replayed by a later pass.
    await Bun.sleep(2_500);
    const later = await observe(base);
    expect(later.starts).toHaveLength(1);
    expect(later.resumes).toHaveLength(1);
  }, 150_000);
});
