import { act, render, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AgentThread } from './AgentThread';
import { addAgentPendingInput, clearAgentPendingInputs, getAgentPendingInputs } from '../../src/stores/agentPendingInputStore';
import { readAgentRuntimeState } from '../../shared/agentEvents';

import { nativeLocalProfile } from '../../shared/nativeLocal';
import { profileToModelConfig } from '../../shared/types/profile';

const local = vi.hoisted(() => ({ list: vi.fn(), profiles: vi.fn(), rows: vi.fn() }));
const revision = vi.hoisted(() => ({ value: 'A', indirect: false }));
const streamUrl = vi.hoisted(() => vi.fn(async (path: string) => path));
vi.mock('../../src/ipc', () => ({
  getApiUrl: (path: string) => path.includes('chat/stream') ? streamUrl(path) : Promise.resolve(path),
  getNativeLocal: () => ({ list: local.list }),
  profiles: { list: local.profiles, get: async () => ({
    id: 'saved', provider: 'api', modelId: 'synthetic', destinationRevision: revision.value,
    ...(revision.indirect ? { providerId: 'indirect' } : { baseURL: 'https://example.invalid' }),
  }), onChanged: () => () => {} },
  runtime: { onRestarting: () => () => {}, onRestarted: () => () => {} },
  agentTabs: { reportActivity: async () => ({ success: true }) },
  tts: { getSettings: async () => ({ settings: { voiceResetEnabled: false } }), onSettingsChanged: () => () => {} },
}));
vi.mock('../../src/contexts/ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('../../src/contexts/LayoutContext', async () => ({ LayoutContext: (await import('react')).createContext(null) }));
vi.mock('../hooks/useAgentNotifications', () => ({ useAgentNotifications: () => undefined }));
vi.mock('./prompt-kit/thread-messages', () => ({ ThreadMessages: ({ messages }: { messages: unknown[] }) => { local.rows(messages); return null; } }));
vi.mock('./ThreadWakeSources', () => ({ ThreadWakeIndicator: () => null }));
vi.mock('./composer/ContextPreview', () => ({ setLastSentContext: vi.fn() }));
vi.mock('@/utils/userVisibleErrorLog', () => ({ logUserVisibleError: vi.fn() }));
vi.mock('@/utils/telemetryContext', () => ({ setActiveProfile: vi.fn() }));
vi.mock('@/utils/telemetry', () => ({
  trackResponseReceived: vi.fn(), trackFirstSuccessfulInteraction: vi.fn(),
  trackMessageSent: vi.fn(), trackResponseError: vi.fn(), trackAgentTurnCompleted: vi.fn(),
}));

const id = 'synthetic-tab';
const pending = { id: 'draft', agentId: id, draftText: 'prior', messageText: 'prior', previewText: 'prior',
  stage: 'endOfTurn' as const, afterNextToolState: null, submittedText: null, contextSnapshot: null, createdAt: 1 };
test.each(['changed provider', 'changed endpoint override', 'unmount', 'unchanged'])('rechecks pending delivery after URL lookup: %s', async kind => {
  const posts: number[] = [];
  let release!: (path: string) => void;
  revision.value = 'A';
  revision.indirect = true;
  streamUrl.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/chat/stream')) posts.push(1);
    return new Response(new ReadableStream({ start(controller) { controller.close(); } }));
  }));
  const view = render(<AgentThread agentId={id} callerToken="generation" isVisible workspacePath="/one"
    modelConfig={{ provider: 'api', profileId: 'saved', providerId: 'indirect', destinationRevision: 'A', modelId: 'synthetic' }}
    onModelConfigUpdate={vi.fn()} />);
  act(() => addAgentPendingInput(pending));
  await waitFor(() => expect(streamUrl).toHaveBeenCalled());
  if (kind === 'changed provider') revision.value = 'B';
  if (kind === 'changed endpoint override') revision.indirect = false;
  if (kind === 'unmount') view.unmount();
  await act(async () => release('/api/agent/chat/stream'));
  expect(posts).toHaveLength(kind === 'unchanged' ? 1 : 0);
  if (kind === 'unchanged') expect(getAgentPendingInputs(id)).toHaveLength(0);
  else expect(getAgentPendingInputs(id)).toMatchObject([{ id: 'draft', heldForRetiredModel: true }]);
});

afterEach(() => {
  clearAgentPendingInputs(id);
  vi.unstubAllGlobals();
});

test('a pre-mount draft with no route proof stays available for review', async () => {
  const post = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', post);
  addAgentPendingInput(pending);
  render(<AgentThread agentId={id} callerToken="generation" isVisible workspacePath="/one"
    modelConfig={{ provider: 'api', profileId: 'saved', destinationRevision: 'A', modelId: 'synthetic' }}
    onModelConfigUpdate={vi.fn()} />);
  await waitFor(() => expect(getAgentPendingInputs(id)[0]?.heldForRetiredModel).toBe(true));
  expect(post).not.toHaveBeenCalled();
});

test.each(['404', '500', 'unknown', 'retired', 'eligible'])('restored queue to intercepted stream: %s', async route => {
  revision.value = 'A';
  revision.indirect = false;
  const blocked = vi.fn();
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/chat/stream')) {
      posts.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 503 });
    }
    if (route === '404' || route === '500') return new Response(null, { status: Number(route) });
    return Response.json({
      historyRoute: route,
      thread: { id: 'saved-id', modelProvider: 'alias', model: 'synthetic',
        preview: '', createdAt: 1, updatedAt: 2, turns: [] },
    });
  }));
  render(<AgentThread agentId={id} callerToken="synthetic" workspacePath="/one" isVisible codexThreadId="saved-id"
    modelConfig={{ provider: 'api', profileId: 'saved', destinationRevision: 'A', modelId: 'synthetic', baseURL: 'https://example.invalid' }}
    onBlockedThread={blocked} onModelConfigUpdate={vi.fn()} />);
  act(() => addAgentPendingInput({ ...pending, id: 'queued', draftText: 'draft', messageText: 'draft' }));
  await waitFor(() => expect(readAgentRuntimeState(id)?.blockedReason).not.toBe('Wait for chat history to load.'));
  if (route === 'eligible') {
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ threadId: 'saved-id', profileId: 'saved', model: 'synthetic',
      customEndpoint: 'https://example.invalid', message: 'draft' });
    // The interceptor declined delivery, so the draft is review-only.
    expect(getAgentPendingInputs(id)).toMatchObject([{ heldForRetiredModel: true }]);
    expect(blocked).not.toHaveBeenCalledWith('saved-id', 'synthetic');
  } else {
    expect(readAgentRuntimeState(id)?.blockedReason).toBeTruthy();
    expect(posts).toHaveLength(0);
    await waitFor(() => expect(blocked).toHaveBeenCalledWith('saved-id', 'synthetic'));
    expect(getAgentPendingInputs(id)).toMatchObject([{ draftText: 'draft', submittedText: null, heldForRetiredModel: true }]);
  }
});

test.each(['exact', 'stale', 'unverified', 'duplicate', 'different project', 'missing model', 'unknown'])(
  'Advanced Local history admits only a deliberate verified same-thread follow-up: %s', async kind => {
    const item = { id: 'test/model:Q4', displayName: 'Test', downloaded: true, sizeBytes: 10 };
    const profile = { ...nativeLocalProfile(item), destinationRevision: 'A' };
    local.list.mockResolvedValue({ engineAvailable: true, models: [{ ...item, downloaded: kind !== 'unverified' }] });
    local.profiles.mockResolvedValue({ profiles: kind === 'duplicate' ? [profile, profile]
      : [{ ...profile, destinationRevision: kind === 'stale' ? 'B' : 'A' }] });
    const posts: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/chat/stream')) {
        posts.push(JSON.parse(String(init?.body)));
        return new Response('event: thread\ndata: {"threadId":"saved-id"}\n\n'
          + 'event: final\ndata: {"text":"Second answer","itemId":"second"}\n\n'
          + 'event: completed\ndata: {"threadId":"saved-id","turnId":"second-turn","status":"completed"}\n\n');
      }
      return Response.json({
        historyRoute: kind === 'unknown' ? 'unknown' : 'eligible',
        thread: { id: 'saved-id', modelProvider: 'local', model: kind === 'missing model' ? null : item.id,
          cwd: kind === 'different project' ? '/other' : '/one', preview: '', createdAt: 1, updatedAt: 2,
          turns: [{ id: 'first', status: 'completed', items: [
            { type: 'userMessage', id: 'question', content: [{ type: 'text', text: 'First question', text_elements: [] }] },
            { type: 'agentMessage', id: 'answer', text: 'First answer', phase: 'final_answer' },
          ] }] },
      });
    }));
    render(<AgentThread agentId={id} callerToken="synthetic" workspacePath="/one" isVisible codexThreadId="saved-id"
      modelConfig={profileToModelConfig(profile)} onModelConfigUpdate={vi.fn()} />);
    const rows = () => local.rows.mock.lastCall?.[0] ?? [];
    await waitFor(() => expect(rows()).toHaveLength(2));
    const before = structuredClone(rows());
    expect(posts).toHaveLength(0);
    expect(Boolean(readAgentRuntimeState(id)?.blockedReason)).toBe(kind !== 'exact');
    await act(async () => {
      window.dispatchEvent(new CustomEvent('agent-runtime:send', {
        detail: { tabId: id, text: 'Follow up', workspacePath: '/one' },
      }));
    });
    if (kind === 'exact') {
      await waitFor(() => expect(JSON.stringify(rows())).toContain('Second answer'));
      expect(posts).toEqual([expect.objectContaining({ threadId: 'saved-id', model: item.id, profileId: profile.id,
        workspacePath: '/one', message: 'Follow up' })]);
    } else {
      expect(posts).toHaveLength(0);
    }
    expect(rows().slice(0, 2)).toEqual(before);
  },
);
