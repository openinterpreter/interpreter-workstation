import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const { getDefaultProfile, getAllProviders } = vi.hoisted(() => ({
  getDefaultProfile: vi.fn(),
  getAllProviders: vi.fn(),
}));

vi.mock('../configStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../configStore')>(),
  getDefaultProfile,
  getAllProviders,
}));

const { configRead, primary } = vi.hoisted(() => ({ configRead: vi.fn(), primary: vi.fn() }));
const { readThread, readThreadPage } = vi.hoisted(() => ({
  readThread: vi.fn(),
  readThreadPage: vi.fn(),
}));

vi.mock('../../src/lib/codex/service', async (importOriginal) => {
  const service = await importOriginal<typeof import('../../src/lib/codex/service')>();
  return {
    ...service,
    getCodexClient: () => ({ configRead }),
    getCodexService: () => Object.assign(new service.CodexService({
      configRead, subscribe: () => () => {},
    } as never), { readThread, readThreadPage }),
  };
});

const checkFrame = vi.hoisted(() => vi.fn());
vi.mock('../simpleWorkspace', () => ({ getSimpleWorkspacePath: async () => '/control' }));
vi.mock('../simpleProjects', () => ({
  resolvePrimaryFrame: async (key: string) => {
    if (key !== JSON.stringify(['/control', 'primary-thread'])) throw new Error('stale binding');
    return { key, path: '/workspace', revision: 'original' };
  },
  checkPrimaryFrame: checkFrame,
}));
vi.mock('./simplePrimaryThread', () => ({
  getSimplePrimaryThread: primary,
}));

import { createSimpleLiveSession, getSimpleLiveStatus } from './simpleLive';

describe('Simple GPT Live', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    primary.mockResolvedValue({ threadId: 'primary-thread' });
    configRead.mockResolvedValue({ config: {} });
    delete process.env.OPENAI_API_KEY;
    delete process.env.INTERPRETER_LIVE_OPENAI_API_KEY;
    getDefaultProfile.mockReset().mockResolvedValue(null);
    getAllProviders.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.INTERPRETER_LIVE_OPENAI_API_KEY;
  });

  const mockLiveSession = () => vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
    session: { id: 'live-session' },
    transport: { type: 'webrtc', sdp: 'answer-sdp' },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

  const authorizationUsed = async (): Promise<unknown> => {
    const fetchMock = mockLiveSession();
    await createSimpleLiveSession({ offerSdp: 'v=0\r\na=offer-with-enough-content' });
    return (fetchMock.mock.calls[0][1]?.headers as Record<string, string>).Authorization;
  };

  test('uses the voice-only environment key before OPENAI_API_KEY', async () => {
    process.env.OPENAI_API_KEY = 'provider-secret';
    process.env.INTERPRETER_LIVE_OPENAI_API_KEY = 'voice-secret';
    await expect(getSimpleLiveStatus()).resolves.toEqual({ configured: true, source: 'environment' });
    await expect(authorizationUsed()).resolves.toBe('Bearer voice-secret');
  });

  test('the voice-only key alone enables GPT Live', async () => {
    process.env.INTERPRETER_LIVE_OPENAI_API_KEY = 'voice-secret';
    await expect(getSimpleLiveStatus()).resolves.toEqual({ configured: true, source: 'environment' });
    await expect(authorizationUsed()).resolves.toBe('Bearer voice-secret');
  });

  test('an OpenAI profile key takes precedence over both environment keys', async () => {
    process.env.OPENAI_API_KEY = 'provider-secret';
    process.env.INTERPRETER_LIVE_OPENAI_API_KEY = 'voice-secret';
    getDefaultProfile.mockResolvedValue({ provider: 'api', apiKey: 'profile-secret' });
    await expect(getSimpleLiveStatus()).resolves.toEqual({ configured: true, source: 'profile' });
    await expect(authorizationUsed()).resolves.toBe('Bearer profile-secret');
  });

  test('reports configuration without exposing the key', async () => {
    process.env.OPENAI_API_KEY = 'secret';
    await expect(getSimpleLiveStatus()).resolves.toEqual({ configured: true, source: 'environment' });
  });

  test('prefers the encrypted desktop credential without returning it', async () => {
    process.env.OPENAI_API_KEY = 'environment-secret';
    await expect(getSimpleLiveStatus({ secureApiKey: 'desktop-secret' }))
      .resolves.toEqual({ configured: true, source: 'secure' });
  });

  test('creates a client-delegated gpt-live-1 WebRTC session', async () => {
    process.env.OPENAI_API_KEY = 'secret';
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      session: { id: 'live-session' },
      transport: { type: 'webrtc', sdp: 'answer-sdp' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const history = [{
      type: 'message' as const,
      role: 'user' as const,
      content: [{ type: 'input_text' as const, text: 'Continue the durable task.' }],
    }];
    readThreadPage.mockResolvedValueOnce({ thread: {
      id: 'primary-thread', cwd: '/workspace', modelProvider: 'openai', model: 'synthetic',
      turns: [{ id: 't', items: [{ type: 'userMessage', id: 'u', content: [
        { type: 'text', text: 'Continue the durable task.' },
      ] }] }],
    } });
    await expect(createSimpleLiveSession(
      { offerSdp: 'v=0\r\na=offer-with-enough-content' },
    ))
      .resolves.toEqual({ answerSdp: 'answer-sdp', sessionId: 'live-session' });

    const [, init] = fetchMock.mock.calls[0];
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer secret' });
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      session: { model: 'gpt-live-1', delegation: { type: 'client' }, input: history },
      transport: { type: 'webrtc' },
    });
  });

  test('uses the encrypted desktop credential only on the server request', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      session: { id: 'secure-live-session' },
      transport: { type: 'webrtc', sdp: 'secure-answer' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await createSimpleLiveSession(
      { offerSdp: 'v=0\r\na=offer-with-enough-content' },
      { secureApiKey: 'desktop-secret' },
    );

    const [, init] = fetchMock.mock.calls[0];
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer desktop-secret' });
    expect(String(init?.body)).not.toContain('desktop-secret');
  });

  test('starting voice does not copy a retired chat to another provider', async () => {
    const thread = { id: 'primary-thread', modelProvider: 'interpreter', turns: [{
      id: 'saved', status: 'completed', items: [{
        type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'synthetic history', text_elements: [] }],
      }],
    }] };
    const before = structuredClone(thread);
    readThreadPage.mockResolvedValue({ thread, nextCursor: null });
    const fetchMock = mockLiveSession();
    await createSimpleLiveSession({ offerSdp: 'v=0\r\na=offer-with-enough-content' }, { secureApiKey: 'synthetic' });
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.session.input).toEqual([]);
    expect(thread).toEqual(before);
  });

  test.each(['retired alias', 'unresolved', 'read error', 'changed binding', 'reused alias'])(
    'voice seeds only verified history: %s', async kind => {
      const thread = { id: 'primary-thread', cwd: '/workspace', modelProvider: 'alias', model: 'synthetic',
        turns: [{ id: 't', status: 'completed', items: [{
          type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'prior draft', text_elements: [] }],
        }] }] };
      readThreadPage.mockResolvedValue({ thread, nextCursor: null });
      const base_url = kind === 'retired alias' ? 'https://oi-new-api.fly.dev/v1' : 'https://example.invalid';
      if (kind === 'read error') configRead.mockRejectedValue(new Error('unavailable'));
      else if (kind !== 'unresolved') configRead.mockResolvedValue({ config: { model_providers: { alias: { base_url } } } });
      if (kind === 'changed binding') primary.mockResolvedValueOnce({ threadId: thread.id }).mockResolvedValue({ threadId: 'other' });
      const post = mockLiveSession();
      await createSimpleLiveSession({ offerSdp: 'v=0 with synthetic offer' }, { secureApiKey: 'synthetic' });
      expect(JSON.parse(String(post.mock.calls[0][1]?.body)).session.input).toHaveLength(0);
      expect(configRead).toHaveBeenCalledWith({ cwd: '/workspace' });
    },
  );

  test.each(['ordinary', 'changed workspace', 'overridden builtin', 'changed primary', 'replaced interface', 'failed read'])(
    'only visible conversation text with positive continuity seeds voice: %s', async kind => {
      const user = (text: string) => ({ type: 'userMessage', id: 'u', content: [{ type: 'text', text }] });
      const assistant = (text: string) => ({ type: 'agentMessage', id: 'a', text, phase: 'final_answer' });
      const thread = { id: 'primary-thread', modelProvider: 'openai', model: 'synthetic',
        cwd: kind === 'changed workspace' ? '/other' : '/workspace', turns: [
          { id: 'one', items: [user('<workstation-context>\nprivate\n</workstation-context>\nHello'),
            assistant('Welcome'), assistant('<system-notification source="schedule">hidden</system-notification>')] },
          { id: 'two', items: [user('[Wake event schedule/event]\nprivate'), assistant('Scheduled reply')] },
          { id: 'three', items: [user('<system-notification source="schedule">hidden</system-notification>')] },
        ] };
      if (kind === 'overridden builtin') configRead.mockResolvedValue({ config: {
        model_providers: { openai: { base_url: 'https://other.invalid' } },
      } });
      if (kind === 'changed primary') primary.mockResolvedValueOnce({ threadId: thread.id }).mockResolvedValue({ threadId: 'other' });
      if (kind === 'replaced interface') checkFrame.mockRejectedValueOnce(new Error('different revision'));
      if (kind === 'failed read') configRead.mockRejectedValue(new Error('unavailable'));
      readThreadPage.mockResolvedValue({ thread, nextCursor: null });
      const post = mockLiveSession();
      await createSimpleLiveSession({ offerSdp: 'v=0 with synthetic offer' }, { secureApiKey: 'synthetic' });
      const input = JSON.parse(String(post.mock.calls[0][1]?.body)).session.input;
      expect(input.map((item: { content: [{ text: string }] }) => item.content[0].text))
        .toEqual(kind === 'ordinary' ? ['Hello', 'Welcome'] : []);
    },
  );

  test('a failed history read neither seeds voice nor logs the raw diagnostic', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    readThreadPage.mockRejectedValueOnce(new Error('synthetic private diagnostic'));
    const post = mockLiveSession();
    await createSimpleLiveSession({ offerSdp: 'v=0 with synthetic offer' }, { secureApiKey: 'synthetic' });
    expect(JSON.parse(String(post.mock.calls[0][1]?.body)).session.input).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  test('seeds history from the newest turns without reading the whole thread', async () => {
    process.env.OPENAI_API_KEY = 'secret';
    readThread.mockReset().mockRejectedValue(new Error('must not read the whole thread'));
    readThreadPage.mockReset().mockResolvedValue({
      thread: {
        id: 'primary-thread', modelProvider: 'openai', model: 'synthetic', cwd: '/workspace',
        turns: [{
          id: 'turn-1',
          status: 'completed',
          items: [
            { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'Plan the launch', text_elements: [] }] },
            { type: 'agentMessage', id: 'a1', text: 'Here is the plan.', phase: 'final_answer' },
          ],
        }],
      },
      nextCursor: 'older',
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      session: { id: 'seeded-session' },
      transport: { type: 'webrtc', sdp: 'seeded-answer' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await createSimpleLiveSession({ offerSdp: 'v=0\r\na=offer-with-enough-content' });

    expect(readThread).not.toHaveBeenCalled();
    expect(readThreadPage).toHaveBeenCalledWith('primary-thread', { limit: 12 });
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.session.input.map((message: { role: string }) => message.role)).toEqual(['user', 'assistant']);
  });

  test('fails closed when no OpenAI key is configured', async () => {
    await expect(createSimpleLiveSession({ offerSdp: 'v=0\r\na=offer-with-enough-content' }))
      .rejects.toThrow('needs an OpenAI API key');
  });

  test('explains when the configured key has no available quota', async () => {
    process.env.OPENAI_API_KEY = 'secret';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 429 }));

    await expect(createSimpleLiveSession({ offerSdp: 'v=0\r\na=offer-with-enough-content' }))
      .rejects.toThrow('no available quota (429)');
  });
});
