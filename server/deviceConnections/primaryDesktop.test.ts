import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeviceRegistry } from './deviceRegistry';
import { nativeSource, phoneBinding, phonePersistence } from './primaryDesktop';

test('an Advanced interface selected globally cannot be paired or reauthorized as Primary', () => {
  const config = {
    simpleWorkspacePath: '/workspace',
    simplePrimaryThreads: { '/workspace': 'primary-id' },
    simpleProjectPath: '/primary',
    primaryProjects: { [JSON.stringify(['/workspace', 'primary-id'])]: '/primary' },
    conversationInterfaces: { [JSON.stringify(['/workspace', 'other-id'])]: '/other' },
  };
  expect(phoneBinding(config)).toEqual({ workspace: '/workspace', project: '/primary', threadId: 'primary-id' });
  expect(phoneBinding({ ...config, simpleProjectPath: '/other' })?.project).toBe('/primary');
  expect(phoneBinding({ ...config, primaryProjects: {} })).toBeNull();
  expect(phoneBinding({ ...config, conversationInterfaces: { other: '/primary' } })).toBeNull();
  expect(phoneBinding({ ...config, simpleWorkspacePath: '/unbound' })).toBeNull();
});

test('Primary adapter reads only native conversation messages and sends to exactly the active turn or idle thread', async () => {
  const target = { workspace: '/synthetic', threadId: 'thread-primary', project: '/synthetic-ui' };
  const thread = {
    id: target.threadId, cwd: target.workspace, ephemeral: false, parentThreadId: null,
    status: {type: 'active'},
    turns: [{id: 'active-turn', status: 'inProgress', items: [
      {type:'userMessage',content:[{type:'text',text:'user'}]},
      {type:'commandExecution', aggregatedOutput:'not shared'},
      {type:'agentMessage', text:'reply'},
    ]}],
  };
  const calls: unknown[][] = [];
  const source = nativeSource(async () => target, () => ({
    readThread: async id => { expect(id).toBe(target.threadId); return thread as never; },
    steer: async (id, input) => { calls.push(['steer', id, input]); return 'active-turn'; },
    startExistingThreadTurn: async (...args) => { calls.push(['start', ...args]); return 'new-turn'; },
  }));
  expect(await source.snapshot(target)).toEqual({
    messages: [{role:'user',text:'user'}, {role:'assistant',text:'reply'}], running: true,
  });
  await source.submit(target, 'one', 'id1', async () => {});
  thread.status.type = 'idle';
  thread.turns[0].status = 'completed';
  await source.submit(target, 'two', 'id2', async () => {});
  await expect(source.submit(target, 'denied', 'id3', async () => { throw new Error('revoked'); })).rejects.toThrow();
  thread.id = 'thread-other';
  await expect(source.snapshot(target)).rejects.toThrow();
  await expect(source.submit(target, 'denied', 'id4', async () => {})).rejects.toThrow();
  thread.id = target.threadId;
  thread.cwd = '/unrelated';
  await expect(source.snapshot(target)).rejects.toThrow();
  expect(calls).toEqual([
    ['steer', target.threadId, {turnId:'active-turn', message:'one', clientUserMessageId:'id1'}],
    ['start', target.threadId, 'two', undefined, undefined, 'id2'],
  ]);
});

test('only the hashed credential survives a registry restart; neither the link nor an unclaimed code survives', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'primary-phones-'));
  try {
    const first = new DeviceRegistry(phonePersistence(dir));
    const offered = first.createPairingCode({label: 'bound'});
    const claimed = (await first.claim(offered.code))!;
    const pending = first.createPairingCode({label: 'bound'});
    const stored = await readFile(join(dir, 'primary-phones.json'), 'utf8');
    for (const secret of [offered.code, pending.code, claimed.credential.split('.')[1], '/primary/pair']) {
      expect(stored.includes(secret)).toBe(false);
    }
    const second = new DeviceRegistry(phonePersistence(dir));
    expect((await second.authenticate(claimed.credential))?.id).toBe(claimed.device.id);
    expect(await second.claim(pending.code)).toBeNull();
    await second.revoke(claimed.device.id);
    expect(await new DeviceRegistry(phonePersistence(dir)).authenticate(claimed.credential)).toBeNull();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
