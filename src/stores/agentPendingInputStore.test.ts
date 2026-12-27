import { beforeEach, describe, expect, test } from 'bun:test';
import {
  addAgentPendingInput,
  clearAgentPendingInputs,
  registerPendingOrigin,
  pendingOrigin,
  findAgentPendingInputBySubmittedText,
  getAgentPendingInputs,
  getLatestPendingInputContextSnapshot,
  getNextDispatchableAgentPendingInput,
  holdRetiredAgentInputs,
  isAgentPendingInputSteerLocked,
  normalizeAgentPendingInputSubmittedText,
  removeAgentPendingInput,
  resetAgentPendingInputStoreForTests,
  type AgentPendingInput,
} from './agentPendingInputStore';

function makePendingInput(overrides: Partial<AgentPendingInput> = {}): AgentPendingInput {
  return {
    id: 'pending-1',
    agentId: 'agent-1',
    draftText: 'draft',
    previewText: 'preview',
    messageText: 'message',
    afterNextToolState: null,
    submittedText: null,
    workspacePath: null,
    contextSnapshot: null,
    stage: 'endOfTurn',
    createdAt: 1,
    ...overrides,
  };
}

describe('agentPendingInputStore', () => {
  beforeEach(() => {
    resetAgentPendingInputStoreForTests();
  });

  test('returns a stable empty snapshot for missing agents', () => {
    const firstSnapshot = getAgentPendingInputs('missing-agent');
    const secondSnapshot = getAgentPendingInputs('missing-agent');

    expect(firstSnapshot).toBe(secondSnapshot);
    expect(firstSnapshot).toEqual([]);
  });

  test('returns the same empty snapshot after an agent queue is drained', () => {
    const emptySnapshot = getAgentPendingInputs('agent-1');
    addAgentPendingInput(makePendingInput());
    removeAgentPendingInput('agent-1', 'pending-1');

    expect(getAgentPendingInputs('agent-1')).toBe(emptySnapshot);
  });

  test('returns a stable empty snapshot when agent id is absent', () => {
    const firstSnapshot = getAgentPendingInputs(undefined);
    const secondSnapshot = getAgentPendingInputs(null);

    expect(firstSnapshot).toBe(secondSnapshot);
    expect(firstSnapshot).toEqual([]);
  });

  test('late preparation, workspace mismatch and missing proof never adopt a new generation', () => {
    const origin = { caller: 'caller', workspace: '/a', revision: 'same' };
    const unmount = registerPendingOrigin('agent-1', origin);
    const captured = pendingOrigin('agent-1');
    unmount();
    registerPendingOrigin('agent-1', { ...origin });
    addAgentPendingInput(makePendingInput({ origin: captured }));
    addAgentPendingInput(makePendingInput({ id: 'other', workspacePath: '/b' }));
    expect(getAgentPendingInputs('agent-1').every(item => item.heldForRetiredModel)).toBe(true);
    registerPendingOrigin('agent-1', { ...origin, revision: null });
    addAgentPendingInput(makePendingInput({ id: 'no-proof' }));
    expect(getAgentPendingInputs('agent-1').at(-1)?.heldForRetiredModel).toBe(true);
    registerPendingOrigin('agent-1', origin);
    addAgentPendingInput(makePendingInput({ id: 'fresh', workspacePath: '/a' }));
    expect(getAgentPendingInputs('agent-1').at(-1)?.heldForRetiredModel).toBeUndefined();
    expect(getAgentPendingInputs('agent-1')[0].heldForRetiredModel).toBe(true);
  });

  test('held steers cannot lock, match receipts or provide context for new input', () => {
    const context = { workspace: '/synthetic' } as NonNullable<AgentPendingInput['contextSnapshot']>;
    const old = makePendingInput({ stage: 'afterNextTool', afterNextToolState: 'submitted',
      submittedText: 'same', contextSnapshot: context });
    addAgentPendingInput(old);
    expect(isAgentPendingInputSteerLocked(old)).toBe(true);
    expect(getLatestPendingInputContextSnapshot(old.agentId)).toBe(context);
    holdRetiredAgentInputs(old.agentId);
    const fresh = makePendingInput({ id: 'fresh' });
    addAgentPendingInput(fresh);
    expect(getNextDispatchableAgentPendingInput(old.agentId)).toBe(fresh);
    // The old item itself remains locked against edits or a duplicate send.
    expect(isAgentPendingInputSteerLocked(getAgentPendingInputs(old.agentId)[0])).toBe(true);
    expect(getLatestPendingInputContextSnapshot(old.agentId)).toBeNull();
    expect(findAgentPendingInputBySubmittedText(old.agentId, 'same')).toBeNull();
    const current = { ...old, id: 'current', contextSnapshot: null };
    addAgentPendingInput(current);
    expect(findAgentPendingInputBySubmittedText(old.agentId, 'same')).toBe(current);
    expect(getAgentPendingInputs(old.agentId)[0]).toEqual({ ...old, heldForRetiredModel: true });
  });

  test('matches submitted text after normalization', () => {
    addAgentPendingInput(makePendingInput({
      stage: 'afterNextTool',
      afterNextToolState: 'submitted',
      submittedText: normalizeAgentPendingInputSubmittedText(
        '  skill:[Shell](id=shell&label=Shell&name=shell&path=%2Ftmp%2Fshell) help me  ',
      ),
    }));

    const matched = findAgentPendingInputBySubmittedText(
      'agent-1',
      'skill:[shell](id=shell&label=shell&name=shell&path=%2Ftmp%2Fshell) help me',
      ['afterNextTool'],
    );

    expect(matched?.id).toBe('pending-1');
  });

  test('clears pending inputs for one agent without affecting others', () => {
    addAgentPendingInput(makePendingInput());
    addAgentPendingInput(makePendingInput({
      id: 'pending-2',
      agentId: 'agent-2',
    }));

    clearAgentPendingInputs('agent-1');

    expect(getAgentPendingInputs('agent-1')).toEqual([]);
    expect(getAgentPendingInputs('agent-2')).toHaveLength(1);
  });

  test('treats in-flight and submitted steers as locked', () => {
    expect(isAgentPendingInputSteerLocked(makePendingInput({
      stage: 'afterNextTool',
      afterNextToolState: 'local',
    }))).toBe(false);

    expect(isAgentPendingInputSteerLocked(makePendingInput({
      stage: 'afterNextTool',
      afterNextToolState: 'submitting',
    }))).toBe(true);

    expect(isAgentPendingInputSteerLocked(makePendingInput({
      stage: 'afterNextTool',
      afterNextToolState: 'submitted',
    }))).toBe(true);

    expect(isAgentPendingInputSteerLocked(makePendingInput({
      stage: 'endOfTurn',
      afterNextToolState: 'submitted',
    }))).toBe(false);
  });
});
