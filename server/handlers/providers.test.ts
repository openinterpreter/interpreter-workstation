/**
 * providers.test.ts -- OAuth error surfacing tests
 *
 * IMPORTANT: bun mock.module() pitfall
 * =====================================
 * bun's mock.module() is PROCESS-GLOBAL, not file-scoped. When bun runs
 * multiple test files in a single process (the default for `bun test`),
 * a mock.module('some/path', ...) in THIS file replaces that module for
 * ALL test files in the run. If the mock only re-exports a subset of the
 * real module's exports, every other test that imports a missing export
 * will fail with:
 *
 *   SyntaxError: Export named 'Foo' not found in module 'some/path'
 *
 * There is no jest.requireActual() equivalent in bun, and calling
 * require() inside the mock factory returns the mock itself (circular).
 *
 * Workaround used here:
 *   providers.ts imports getCodexService/getCodexClient from a thin
 *   re-export bridge (server/utils/codexServiceBridge.ts) rather than
 *   directly from src/lib/codex/service.ts. This test mocks the BRIDGE
 *   module, so the real service.ts module is never replaced and other
 *   tests that import CodexService, THREAD_LIST_DEFAULTS, etc. are
 *   unaffected.
 *
 * If you need to mock additional modules here, either:
 *   1. Create a bridge re-export and mock that instead, OR
 *   2. Include ALL runtime exports of the real module in your mock
 *      factory (check with: grep '^export' path/to/module.ts)
 *
 * Symptoms of getting this wrong:
 *   - Tests pass individually (`bun test thisFile.test.ts`) but fail
 *     when run with the full suite (`pnpm run test:unit`)
 *   - Errors like "Cannot access 'X' before initialization" or
 *     "Export named 'X' not found" in UNRELATED test files
 *   - Adding/removing a test file changes which other tests break
 */
import { describe, test, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';

let subscribeCallback: (notification: any) => void;

let disconnectCallback: (() => void) | undefined;
function makeClient() {
  return {
    subscribe: (cb: typeof subscribeCallback) => { subscribeCallback = cb; return () => {}; },
    onDisconnect: (cb: () => void) => { disconnectCallback = cb; return () => {}; },
    onAuthInvalidated: () => () => {},
  };
}
let client = makeClient();
const mockGetCodexClient = mock(() => client);

const mockGetAccount = mock(async () => ({ account: null, requiresOpenaiAuth: false }));
const mockLoginWithChatGPT = mock(async () => ({ loginId: 'lid_1', authUrl: 'https://example.com' }));
const mockCancelLogin = mock(async () => {});
const mockLogout = mock(async () => {});
const mockListModels = mock(async () => ({ data: [], nextCursor: null }));

const mockGetCodexService = mock(() => ({
  loginWithChatGPT: mockLoginWithChatGPT,
  getAccount: mockGetAccount,
  cancelLogin: mockCancelLogin,
  logout: mockLogout,
  listModels: mockListModels,
}));

mock.module('../utils/codexServiceBridge', () => ({
  getCodexClient: mockGetCodexClient,
  getCodexService: mockGetCodexService,
}));

mock.module('./profiles', () => ({
  ensureProviderProfiles: mock(async () => ({ created: false })),
  listProfiles: mock(async () => ({ profiles: [], defaultProfileId: null })),
  getProfile: mock(async () => null),
  createProfile: mock(async () => ({ profile: null })),
  updateProfile: mock(async () => ({ profile: null })),
  deleteProfile: mock(async () => ({ success: true })),
  setDefaultProfile: mock(async () => ({})),
  resetProfile: mock(async () => ({})),
}));

const { cancelOAuth, disconnectOAuth, getOAuthStatus, initiateOAuth, listOpenAIOAuthModels } = await import('./providers');

const router = (await import('../routes/ipc')).default;

// Exercise the real route and handlers in memory, without a listening socket.
function ipc<T>(method: string, ...args: unknown[]): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = { method: 'POST', url: '/providers/' + method, body: args, headers: {} };
    const response = { json: resolve, status: () => ({ json: reject }) };
    router(request as never, response as never, reject);
  });
}

function complete(loginId: string | null, success: boolean) {
  subscribeCallback({
    method: 'account/login/completed',
    params: { loginId, success, error: success ? null : 'synthetic-private-detail', onboardingEntrypoint: null },
  });
}

function startWithDeadline() {
  const timers = spyOn(globalThis, 'setTimeout');
  try {
    const result = initiateOAuth('openai');
    const expiry = timers.mock.calls.find(([, delay]) => delay === 5 * 60 * 1000)?.[0];
    return { result, expire: () => { expect(expiry).toBeFunction(); expiry!(); } };
  } finally {
    timers.mockRestore();
  }
}

describe('OAuth flow ownership', () => {
  afterEach(() => {
    disconnectCallback?.();
    client = makeClient();
  });

  beforeEach(() => {
    mockLogout.mockReset();
    mockLogout.mockImplementation(async () => {});
    mockGetAccount.mockReset();
    mockGetAccount.mockImplementation(async () => ({ account: null, requiresOpenaiAuth: false }));
    mockLoginWithChatGPT.mockReset();
    mockLoginWithChatGPT.mockImplementation(async () => ({ loginId: 'lid_1', authUrl: 'https://example.com' }));
    mockCancelLogin.mockReset();
    mockCancelLogin.mockImplementation(async () => {});
    mockListModels.mockReset();
    mockListModels.mockImplementation(async () => ({ data: [], nextCursor: null }));
  });

  test('IPC keeps a refreshed account separate from an unfinished Settings login', async () => {
    const { flowId } = await ipc<{ flowId: string }>('initiateOAuth', 'openai');
    mockGetAccount.mockResolvedValue({ account: { type: 'chatgpt' }, requiresOpenaiAuth: false } as never);
    complete(null, true);
    complete('unrelated', true);
    expect(await ipc('getOAuthStatus', 'openai')).toMatchObject({ isConnected: true });
    expect(await ipc('getOAuthStatus', 'openai', flowId)).toEqual({ isConnected: false, flowId });
    await ipc('cancelOAuth', flowId);
    await ipc('cancelOAuth', flowId);
    expect(mockCancelLogin.mock.calls).toEqual([['lid_1']]);
    expect(mockLogout).not.toHaveBeenCalled();
    expect(await ipc('getOAuthStatus', 'openai')).toMatchObject({ isConnected: true });
    expect(await ipc('getOAuthStatus', 'openai', flowId)).toMatchObject({ isConnected: false, error: expect.any(String) });
  });

  test('a competing start cannot displace onboarding before or after its start resolves', async () => {
    let resolve!: (value: { loginId: string; authUrl: string }) => void;
    mockLoginWithChatGPT.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const onboarding = initiateOAuth('openai');
    await expect(initiateOAuth('openai')).rejects.toThrow();
    resolve({ loginId: 'setup', authUrl: 'https://example.invalid' });
    const { flowId } = await onboarding;
    await expect(initiateOAuth('openai')).rejects.toThrow();
    expect(mockLoginWithChatGPT).toHaveBeenCalledTimes(1);
    expect(mockCancelLogin).not.toHaveBeenCalled();
    cancelOAuth(flowId);
    expect(mockCancelLogin.mock.calls).toEqual([['setup']]);
  });

  test('an expired start retains the slot until its exact late reply can be retired', async () => {
    let deliver!: (value: { loginId: string; authUrl: string }) => void;
    mockLoginWithChatGPT.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
    const { result, expire } = startWithDeadline();
    expire();
    await expect(initiateOAuth('openai')).rejects.toThrow();
    expect(mockLoginWithChatGPT).toHaveBeenCalledTimes(1);
    deliver({ loginId: 'late', authUrl: 'https://example.invalid' });
    await expect(result).rejects.toThrow();
    expect(mockCancelLogin.mock.calls).toEqual([['late']]);
    const newer = await initiateOAuth('openai');
    expire();
    expect(await getOAuthStatus('openai', newer.flowId)).toEqual({ isConnected: false, flowId: newer.flowId });
    expect(mockLogout).not.toHaveBeenCalled();
  });

  test('a known pending login expires once and blocks starts until cancellation settles', async () => {
    let acknowledge!: () => void;
    mockCancelLogin.mockImplementationOnce(() => new Promise<void>(resolve => { acknowledge = resolve; }));
    const { result, expire } = startWithDeadline();
    const { flowId } = await result;
    expire();
    cancelOAuth(flowId);
    await expect(initiateOAuth('openai')).rejects.toThrow();
    expect(mockCancelLogin.mock.calls).toEqual([['lid_1']]);
    acknowledge();
    await Promise.resolve();
    const newer = await initiateOAuth('openai');
    expect(newer.flowId).not.toBe(flowId);
    expect(mockLogout).not.toHaveBeenCalled();
  });

  test('a lost cancel acknowledgement cannot open a second upstream login', async () => {
    mockCancelLogin.mockRejectedValueOnce(new Error('synthetic-private-detail'));
    const first = await initiateOAuth('openai');
    cancelOAuth(first.flowId);
    await Promise.resolve();
    await expect(initiateOAuth('openai')).rejects.toThrow('Sign-in already in progress');
    expect(mockLoginWithChatGPT).toHaveBeenCalledTimes(1);
    complete('lid_1', false);
    const next = await initiateOAuth('openai');
    cancelOAuth(first.flowId);
    expect(await getOAuthStatus('openai', next.flowId)).toEqual({ isConnected: false, flowId: next.flowId });
    expect(mockCancelLogin).toHaveBeenCalledTimes(1);
    expect(mockLogout).not.toHaveBeenCalled();
  });

  test('an old successful result cannot describe a new session', async () => {
    const first = await initiateOAuth('openai');
    complete('lid_1', true);
    mockLoginWithChatGPT.mockResolvedValueOnce({ loginId: 'second', authUrl: 'https://example.invalid' });
    const second = await initiateOAuth('openai');
    mockGetAccount.mockResolvedValue({ account: { type: 'chatgpt' }, requiresOpenaiAuth: false } as never);
    expect(await getOAuthStatus('openai', first.flowId)).toMatchObject({ isConnected: false, error: expect.any(String) });
    expect(await getOAuthStatus('openai', second.flowId)).toEqual({ isConnected: false, flowId: second.flowId });
    expect(mockGetAccount).not.toHaveBeenCalled();
    complete('second', true);
    expect(await getOAuthStatus('openai', second.flowId)).toMatchObject({ isConnected: true });
  });

  test('disconnect during start holds the reservation and retires the exact late reply', async () => {
    let deliver!: (value: { loginId: string; authUrl: string }) => void;
    mockLoginWithChatGPT.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
    const start = initiateOAuth('openai');
    await disconnectOAuth('openai');
    await expect(initiateOAuth('openai')).rejects.toThrow('Sign-in already in progress');
    deliver({ loginId: 'retired', authUrl: 'https://example.invalid' });
    await expect(start).rejects.toThrow('Could not start sign-in');
    expect(mockCancelLogin.mock.calls).toEqual([['retired']]);
    expect(mockLogout).toHaveBeenCalledTimes(1);
  });

  test('the first early completion wins and a terminal status expires without canceling', async () => {
    mockLoginWithChatGPT.mockImplementationOnce(async () => {
      complete('early', true);
      complete('early', false);
      return { loginId: 'early', authUrl: 'https://example.invalid' };
    });
    const { result, expire } = startWithDeadline();
    const { flowId } = await result;
    mockGetAccount.mockResolvedValue({ account: { type: 'chatgpt' }, requiresOpenaiAuth: false } as never);
    complete('early', false);
    cancelOAuth(flowId);
    expect(await getOAuthStatus('openai', flowId)).toMatchObject({ isConnected: true, flowId });
    expire();
    expect(await getOAuthStatus('openai', flowId)).toMatchObject({ isConnected: false, error: expect.any(String) });
    expect(mockCancelLogin).not.toHaveBeenCalled();
  });

  test('explicit disconnect retires the login and prevents racing a pending logout', async () => {
    const { flowId } = await initiateOAuth('openai');
    let finish!: () => void;
    mockLogout.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const stopped = disconnectOAuth('openai');
    await expect(initiateOAuth('openai')).rejects.toThrow();
    finish();
    await stopped;
    complete('lid_1', true);
    expect(await getOAuthStatus('openai', flowId)).toMatchObject({ isConnected: false, error: expect.any(String) });
    expect(mockLogout).toHaveBeenCalledTimes(1);
    expect(mockCancelLogin.mock.calls).toEqual([['lid_1']]);
  });

  test('an in-flight account read cannot publish success after disconnect', async () => {
    const { flowId } = await initiateOAuth('openai');
    complete('lid_1', true);
    let ready!: () => void;
    mockGetAccount.mockImplementationOnce(() => new Promise(resolve => {
      ready = () => resolve({ account: { type: 'chatgpt' }, requiresOpenaiAuth: false } as never);
    }));
    const status = getOAuthStatus('openai', flowId);
    await disconnectOAuth('openai');
    ready();
    expect(await status).toMatchObject({ isConnected: false, error: expect.any(String) });
    expect(mockCancelLogin).not.toHaveBeenCalled();
  });

  test('shutdown invalidates pending work and stale listeners cannot affect a replacement client', async () => {
    const { result, expire } = startWithDeadline();
    const first = await result;
    const oldNotify = subscribeCallback;
    const oldDisconnect = disconnectCallback!;
    oldDisconnect();
    client = makeClient();
    const second = await initiateOAuth('openai');
    oldNotify({ method: 'account/login/completed', params: { loginId: 'lid_1', success: true } });
    oldDisconnect();
    expire();
    expect(await getOAuthStatus('openai', first.flowId)).toMatchObject({ isConnected: false, error: expect.any(String) });
    expect(await getOAuthStatus('openai', second.flowId)).toEqual({ isConnected: false, flowId: second.flowId });
    expect(mockCancelLogin).not.toHaveBeenCalled();
    complete('lid_1', false);
    expect(await getOAuthStatus('openai', second.flowId)).toMatchObject({ error: 'Sign-in failed' });
  });

  test('a shutdown during start never reconnects the old runtime to cancel it', async () => {
    let deliver!: (value: { loginId: string; authUrl: string }) => void;
    mockLoginWithChatGPT.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
    const first = initiateOAuth('openai');
    disconnectCallback!();
    client = makeClient();
    const newer = await initiateOAuth('openai');
    deliver({ loginId: 'stale', authUrl: 'https://example.invalid' });
    await expect(first).rejects.toThrow();
    expect(mockCancelLogin).not.toHaveBeenCalled();
    expect(await getOAuthStatus('openai', newer.flowId)).toEqual({ isConnected: false, flowId: newer.flowId });
  });

  test('IPC ignores stale cancel and notifications and never cancels completed onboarding', async () => {
    const settings = await ipc<{ flowId: string }>('initiateOAuth', 'openai');
    await ipc('cancelOAuth', settings.flowId);
    mockLoginWithChatGPT.mockResolvedValueOnce({ loginId: 'setup', authUrl: 'https://example.invalid' });
    const { flowId } = await ipc<{ flowId: string }>('initiateOAuth', 'openai');
    await ipc('cancelOAuth', settings.flowId);
    complete('lid_1', false);
    complete('lid_1', true);
    mockGetAccount.mockResolvedValue({ account: { type: 'chatgpt' }, requiresOpenaiAuth: false } as never);
    expect(await ipc('getOAuthStatus', 'openai', flowId)).toEqual({ isConnected: false, flowId });
    complete('setup', true);
    await ipc('cancelOAuth', flowId);
    expect(await ipc('getOAuthStatus', 'openai', flowId)).toMatchObject({ isConnected: true, flowId });
    expect(mockCancelLogin.mock.calls).toEqual([['lid_1']]);
    expect(mockLogout).not.toHaveBeenCalled();
  });

  test('failure belongs only to its flow and never exposes provider details', async () => {
    const { flowId } = await initiateOAuth('openai');
    complete('lid_1', false);
    mockGetAccount.mockResolvedValue({ account: { type: 'chatgpt' }, requiresOpenaiAuth: false } as never);
    expect(await getOAuthStatus('openai')).toMatchObject({ isConnected: true });
    const status = await getOAuthStatus('openai', flowId);
    expect(status).toEqual({ isConnected: false, flowId, error: 'Sign-in failed' });
    expect(await getOAuthStatus('openai', flowId)).toEqual(status);
    cancelOAuth(flowId);
    expect(mockCancelLogin).not.toHaveBeenCalled();
  });

  test('handles completion before the login start reply and releases failed starts', async () => {
    mockLoginWithChatGPT.mockRejectedValueOnce(new Error('synthetic-private-detail'));
    await expect(initiateOAuth('openai')).rejects.toThrow('Could not start sign-in');
    mockLoginWithChatGPT.mockImplementationOnce(async () => {
      complete('early', true);
      complete('unrelated', false);
      return { loginId: 'early', authUrl: 'https://example.invalid' };
    });
    const { flowId } = await initiateOAuth('openai');
    mockGetAccount.mockResolvedValue({ account: { type: 'chatgpt' }, requiresOpenaiAuth: false } as never);
    expect(await getOAuthStatus('openai', flowId)).toMatchObject({ isConnected: true, flowId });
    cancelOAuth(flowId);
    expect(mockCancelLogin).not.toHaveBeenCalled();
  });

  test('lists visible OpenAI OAuth models from Codex model/list', async () => {
    mockGetAccount.mockImplementation(async () => ({
      account: { type: 'chatgpt', email: 'user@example.com' },
      requiresOpenaiAuth: false,
    }));
    mockListModels
      .mockImplementationOnce(async () => ({
        data: [
          {
            id: 'gpt-5.4',
            displayName: 'GPT 5.4',
            hidden: false,
            isDefault: true,
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fastest' },
              { reasoningEffort: 'medium', description: 'Balanced' },
              { reasoningEffort: 'high', description: 'Deepest' },
            ],
            defaultReasoningEffort: 'medium',
          },
          {
            id: ' GPT-5.5-Codex ',
            displayName: ' GPT 5.5 Codex ',
            hidden: false,
            availabilityNux: {
              message: 'GPT-5.5 is now available in Codex.',
            },
            upgrade: null,
            upgradeInfo: null,
            isDefault: false,
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fastest' },
              { reasoningEffort: 'medium', description: 'Balanced' },
              { reasoningEffort: 'high', description: 'Deepest' },
              { reasoningEffort: 'xhigh', description: 'Max effort' },
            ],
            defaultReasoningEffort: 'medium',
          },
          {
            id: 'gpt-5.3-codex',
            displayName: 'GPT 5.3 Codex',
            hidden: false,
            availabilityNux: null,
            upgrade: 'gpt-5.5-codex',
            upgradeInfo: {
              model: 'gpt-5.5-codex',
              upgradeCopy: 'Upgrade to GPT 5.5 Codex',
              modelLink: null,
              migrationMarkdown: 'Introducing GPT-5.5.',
            },
            isDefault: false,
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fastest' },
              { reasoningEffort: 'medium', description: 'Balanced' },
              { reasoningEffort: 'high', description: 'Deepest' },
              { reasoningEffort: 'xhigh', description: 'Max effort' },
            ],
            defaultReasoningEffort: 'medium',
          },
        ],
        nextCursor: '2',
      }))
      .mockImplementationOnce(async () => ({
        data: [
          {
            id: 'gpt-5.4',
            displayName: 'GPT 5.4',
            hidden: false,
            isDefault: true,
            supportedReasoningEfforts: [],
            defaultReasoningEffort: 'medium',
          },
          {
            id: 'gpt-5.2',
            displayName: 'GPT 5.2',
            hidden: false,
            isDefault: false,
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fastest' },
              { reasoningEffort: 'medium', description: 'Balanced' },
              { reasoningEffort: 'high', description: 'Deepest' },
              { reasoningEffort: 'xhigh', description: 'Max effort' },
            ],
            defaultReasoningEffort: 'medium',
          },
          {
            id: 'hidden-model',
            displayName: 'Hidden Model',
            hidden: true,
            availabilityNux: {
              message: 'Hidden model announcement',
            },
            upgrade: 'gpt-5.5-codex',
            upgradeInfo: {
              model: 'gpt-5.5-codex',
              upgradeCopy: 'Upgrade to GPT 5.5 Codex',
              modelLink: null,
              migrationMarkdown: null,
            },
            isDefault: false,
            supportedReasoningEfforts: [],
            defaultReasoningEffort: 'medium',
          },
          {
            id: 'gpt-5.5-codex',
            displayName: 'Duplicate GPT 5.5 Codex',
            hidden: false,
            availabilityNux: null,
            upgrade: null,
            upgradeInfo: null,
            isDefault: false,
            supportedReasoningEfforts: [],
            defaultReasoningEffort: 'medium',
          },
          {
            id: '  ',
            displayName: 'Blank Model',
            hidden: false,
            availabilityNux: null,
            upgrade: null,
            upgradeInfo: null,
            isDefault: false,
            supportedReasoningEfforts: [],
            defaultReasoningEffort: 'medium',
          },
          {
            id: 'gpt-5.1-codex-max',
            displayName: 'GPT 5.1 Codex Max',
            hidden: false,
            availabilityNux: null,
            upgrade: 'pro',
            upgradeInfo: {
              model: 'gpt-5.1-codex-max',
              upgradeCopy: 'Upgrade to use this model',
              modelLink: null,
              migrationMarkdown: null,
            },
            isDefault: false,
            supportedReasoningEfforts: [],
            defaultReasoningEffort: 'medium',
          },
          {
            id: 'upgrade-only-model',
            displayName: 'Upgrade Only Model',
            hidden: false,
            availabilityNux: null,
            upgrade: 'pro',
            upgradeInfo: null,
            isDefault: false,
            supportedReasoningEfforts: [],
            defaultReasoningEffort: 'medium',
          },
          {
            id: 'upgrade-info-only-model',
            displayName: 'Upgrade Info Only Model',
            hidden: false,
            availabilityNux: null,
            upgrade: null,
            upgradeInfo: {
              model: 'upgrade-info-only-model',
              upgradeCopy: 'Upgrade to use this model',
              modelLink: null,
              migrationMarkdown: null,
            },
            isDefault: false,
            supportedReasoningEfforts: [],
            defaultReasoningEffort: 'medium',
          },
          {
            id: 'fallback-name-model',
            displayName: '   ',
            hidden: false,
            availabilityNux: null,
            upgrade: null,
            upgradeInfo: null,
            isDefault: false,
            supportedReasoningEfforts: [],
            defaultReasoningEffort: 'medium',
          },
        ],
        nextCursor: null,
      }));

    const result = await listOpenAIOAuthModels();

    expect(result.models).toEqual([
      {
        id: 'gpt-5.4',
        name: 'GPT 5.4',
        isDefault: true,
        supportedReasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
      },
      {
        id: 'gpt-5.5-codex',
        name: 'GPT 5.5 Codex',
        isDefault: false,
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultReasoningEffort: 'medium',
      },
      {
        id: 'gpt-5.3-codex',
        name: 'GPT 5.3 Codex',
        isDefault: false,
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultReasoningEffort: 'medium',
      },
      {
        id: 'gpt-5.2',
        name: 'GPT 5.2',
        isDefault: false,
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultReasoningEffort: 'medium',
      },
      {
        id: 'gpt-5.1-codex-max',
        name: 'GPT 5.1 Codex Max',
        isDefault: false,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: 'medium',
      },
      {
        id: 'upgrade-only-model',
        name: 'Upgrade Only Model',
        isDefault: false,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: 'medium',
      },
      {
        id: 'upgrade-info-only-model',
        name: 'Upgrade Info Only Model',
        isDefault: false,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: 'medium',
      },
      {
        id: 'fallback-name-model',
        name: 'fallback-name-model',
        isDefault: false,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: 'medium',
      },
    ]);
    expect(mockListModels).toHaveBeenNthCalledWith(1, { modelProvider: 'openai', limit: 100 });
    expect(mockListModels).toHaveBeenNthCalledWith(2, { modelProvider: 'openai', limit: 100, cursor: '2' });
  });
});
