import { expect, test } from 'bun:test';
import { ThreadAdmissionFence } from './thread-admission-fence';

function pause() {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { waiting, release };
}

const unexpected = async () => { throw new Error('Conflicting work must not start'); };
const succeed = async () => 'done';

test('same-thread admission blocks transition before the first async custody check', async () => {
  const fence = new ThreadAdmissionFence();
  const one = pause();
  const two = pause();
  const first = fence.admit('target', () => one.waiting);
  const second = fence.admit('target', () => two.waiting);
  try {
    await expect(fence.transition('target', unexpected)).rejects.toThrow('admission_in_progress');
    one.release();
    await first;
    await expect(fence.transition('target', unexpected)).rejects.toThrow('admission_in_progress');
    await expect(fence.transition('other', succeed)).resolves.toBe('done');
  } finally {
    one.release();
    two.release();
    await Promise.all([first, second]);
  }
  await expect(fence.transition('target', succeed)).resolves.toBe('done');
});

test('same-thread transition blocks new admission while unrelated work can arrive', async () => {
  const fence = new ThreadAdmissionFence();
  const hold = pause();
  const transition = fence.transition('target', () => hold.waiting);
  try {
    await expect(fence.admit('target', unexpected)).rejects.toThrow('transition_in_progress');
    await expect(fence.transition('target', unexpected)).rejects.toThrow('transition_in_progress');
    await expect(fence.admit('other', succeed)).resolves.toBe('done');
  } finally {
    hold.release();
    await transition;
  }
  await expect(fence.admit('target', succeed)).resolves.toBe('done');
});

test('ambiguous mutation keeps the fence until the original lease is reconciled', async () => {
  const fence = new ThreadAdmissionFence();
  let settle: (() => void) | undefined;
  await expect(fence.transition('target', async lease => {
    lease.requireReconciliation();
    settle = lease.settle;
    throw new Error('lost reply');
  })).rejects.toThrow('lost reply');
  await expect(fence.admit('target', unexpected)).rejects.toThrow('transition_in_progress');
  await expect(fence.transition('target', unexpected)).rejects.toThrow('transition_in_progress');
  await expect(fence.admit('other', succeed)).resolves.toBe('done');
  expect(settle).toBeDefined();
  settle?.();
  const hold = pause();
  const successor = fence.transition('target', () => hold.waiting);
  try {
    settle?.();
    await expect(fence.admit('target', unexpected)).rejects.toThrow('transition_in_progress');
  } finally {
    hold.release();
    await successor;
  }
  await expect(fence.admit('target', succeed)).resolves.toBe('done');
});

test('known pre-dispatch failure does not retain the fence', async () => {
  const fence = new ThreadAdmissionFence();
  await expect(fence.transition('target', async () => {
    throw new Error('failed before dispatch');
  })).rejects.toThrow('failed before dispatch');
  await expect(fence.admit('target', succeed)).resolves.toBe('done');
});

test('ordinary carrier cannot upgrade an admission while another input owns the thread', async () => {
  const fence = new ThreadAdmissionFence();
  const hold = pause();
  const first = fence.admit('target', () => hold.waiting);
  try {
    await expect(fence.admit('target', admission =>
      admission.protectCallerMutation(unexpected))).rejects.toThrow('admission_in_progress');
  } finally {
    hold.release();
    await first;
  }
  await expect(fence.admit('target', admission =>
    admission.protectCallerMutation(succeed))).resolves.toBe('done');
});

test('ordinary carrier retains unresolved same-thread custody after its admission ends', async () => {
  const fence = new ThreadAdmissionFence();
  const dispatched = pause();
  const reply = pause();
  const carrier = fence.admit('target', admission => admission.protectCallerMutation(async lease => {
    lease.requireReconciliation();
    dispatched.release();
    await reply.waiting;
    throw new Error('native reply unavailable');
  }));
  await dispatched.waiting;
  try {
    await expect(fence.admit('target', unexpected)).rejects.toThrow('transition_in_progress');
    await expect(fence.admit('other', succeed)).resolves.toBe('done');
  } finally {
    reply.release();
    await expect(carrier).rejects.toThrow('native reply unavailable');
  }
  await expect(fence.admit('target', unexpected)).rejects.toThrow('transition_in_progress');
  await expect(fence.transition('target', unexpected)).rejects.toThrow('transition_in_progress');
});

test('ordinary carrier releases a pre-dispatch or settled mutation without ending its admission', async () => {
  const fence = new ThreadAdmissionFence();
  await fence.admit('target', async admission => {
    await expect(admission.protectCallerMutation(async () => {
      throw new Error('not sent');
    })).rejects.toThrow('not sent');
    await admission.protectCallerMutation(async lease => {
      lease.requireReconciliation();
      lease.settle();
    });
    await expect(fence.transition('target', unexpected)).rejects.toThrow('admission_in_progress');
  });
  await expect(fence.transition('target', succeed)).resolves.toBe('done');
});

test('silent start retains custody until a unique exact saved terminal input is observed', async () => {
  const fence = new ThreadAdmissionFence();
  const terminal = { threadId: 'target', clientUserMessageId: 'message', linkage: 'native_user_item',
    nativeMatch: { status: 'completed' }, queuedSubmissionIds: [] };
  const hold = pause();
  const submit = () => fence.admit('target', admission => admission.protectCallerMutation(async lease => {
    lease.requireReconciliation('message');
    await hold.waiting;
    throw new Error('start receipt timeout');
  }));
  const pending = submit();
  const observe = fence.observeSavedAdmission('target', 'message')!;
  expect(observe(terminal)).toBe(false);
  hold.release();
  await expect(pending).rejects.toThrow('start receipt timeout');
  expect(fence.observeSavedAdmission('target', 'another-message')).toBeUndefined();
  expect(observe({ ...terminal, threadId: 'other' })).toBe(false);
  expect(observe({ ...terminal, clientUserMessageId: 'another-message' })).toBe(false);
  expect(observe({ ...terminal, linkage: 'not_observed', nativeMatch: null })).toBe(false);
  expect(observe({ ...terminal, linkage: 'ambiguous', nativeMatch: null })).toBe(false);
  expect(observe({ ...terminal, nativeMatch: { status: 'inProgress' } })).toBe(false);
  expect(observe({ ...terminal, queuedSubmissionIds: ['still-queued'] })).toBe(false);
  await expect(fence.admit('target', unexpected)).rejects.toThrow('transition_in_progress');
  await expect(fence.admit('other', succeed)).resolves.toBe('done');
  expect(observe(terminal)).toBe(true);
  await expect(submit()).rejects.toThrow('start receipt timeout');
  expect(observe(terminal)).toBe(false);
  await expect(fence.admit('target', unexpected)).rejects.toThrow('transition_in_progress');
});
