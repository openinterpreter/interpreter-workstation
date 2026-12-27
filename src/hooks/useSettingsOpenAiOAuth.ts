import { useCallback, useEffect, useRef, useState } from 'react';
import type { OAuthStatus, SupportedOpenAIOAuthModel } from '../../shared/types/provider';
import { providers } from '@/ipc';
import { classifyOpenAIOAuthModelListError, getOpenAIOAuthModelListErrorMessage } from '../lib/openaiOAuthErrors';
import { openAuthUrl } from '../utils/authUrl';
import { copyTextToClipboard } from '../utils/clipboard';
import {
  trackOAuthModelListFailed,
  trackOAuthSignInCompleted,
  trackOAuthSignInFailed,
  trackOAuthSignInStarted,
} from '../utils/telemetry';

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_MS = 2000;
const settings = { provider: 'openai', surface: 'settings' } as const;

type Operation = 'check' | 'login';
type Failure = 'initiate' | 'open_browser' | 'poll' | 'timeout';
type State =
  | { phase: 'idle' }
  | { phase: 'checking' | 'connecting'; request: AbortController; copied?: boolean }
  | { phase: 'failed'; request: AbortController; operation: Operation; failure: Failure }
  | { phase: 'connected'; request: AbortController; status: OAuthStatus; models?: SupportedOpenAIOAuthModel[]; error?: string };

// IPC has no attempt-scoped cancellation. Retire only this view's callbacks.
// disconnectOAuth logs out the shared account and belongs to Disconnect alone.
export function useSettingsOpenAiOAuth(profileId: string | null) {
  const active = useRef<AbortController | null>(null);
  const [state, setState] = useState<State>({ phase: 'idle' });

  const start = useCallback(async (operation: Operation) => {
    if (active.current && !active.current.signal.aborted) return;
    const request = new AbortController();
    active.current = request;
    const { signal } = request;
    setState({ phase: operation === 'check' ? 'checking' : 'connecting', request });

    let flowId: string | undefined;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    const fail = (failure: Failure) => {
      if (signal.aborted) return;
      request.abort();
      setState({ phase: 'failed', request, operation, failure });
      if (operation === 'login') {
        trackOAuthSignInFailed({ ...settings, flowId, stage: failure, error: failure });
      }
    };
    const deadline = setTimeout(() => fail('timeout'), LOGIN_TIMEOUT_MS);
    signal.addEventListener('abort', () => {
      clearTimeout(deadline);
      clearTimeout(pollTimer);
    }, { once: true });

    const readStatus = async () => {
      if (signal.aborted) return;
      let status: OAuthStatus;
      try {
        status = await providers.getOAuthStatus('openai');
      } catch {
        fail('poll');
        return;
      }
      if (signal.aborted) return;
      if (!status || typeof status.isConnected !== 'boolean' || status.error) {
        fail('poll');
        return;
      }
      if (!status.isConnected) {
        if (operation === 'check') {
          request.abort();
          setState({ phase: 'idle' });
        } else {
          // Never overlap status reads, even when IPC is slow.
          pollTimer = setTimeout(readStatus, POLL_MS);
        }
        return;
      }

      clearTimeout(deadline);
      const connected = { phase: 'connected', request, status } as const;
      setState(connected);
      if (flowId) trackOAuthSignInCompleted({ ...settings, flowId, hasEmail: Boolean(status.email) });
      try {
        const { models } = await providers.listOpenAIOAuthModels();
        if (!signal.aborted) setState({ ...connected, models });
      } catch (error) {
        if (signal.aborted) return;
        const errorKind = classifyOpenAIOAuthModelListError(error);
        trackOAuthModelListFailed({
          ...settings, flowId, stage: flowId ? 'after_signin' : 'tab_load', errorKind, error: errorKind,
        });
        setState({
          ...connected, models: [],
          error: getOpenAIOAuthModelListErrorMessage(error) ?? 'Could not load OpenAI models.',
        });
      }
    };

    if (operation === 'check') return readStatus();
    try {
      const login = await providers.initiateOAuth('openai');
      if (signal.aborted) return;
      flowId = login.flowId;
      trackOAuthSignInStarted({ ...settings, flowId });
      const result = await openAuthUrl(login.authUrl, {
        copyTextToClipboard: async (url, options) => !signal.aborted && copyTextToClipboard(url, options),
      });
      if (signal.aborted) return;
      if (result.status === 'failed') return fail('open_browser');
      if (result.status === 'copied') setState({ phase: 'connecting', request, copied: true });
      pollTimer = setTimeout(readStatus, POLL_MS);
    } catch {
      fail(flowId ? 'open_browser' : 'initiate');
    }
  }, []);

  useEffect(() => {
    if (profileId === null) {
      setState({ phase: 'idle' });
      return;
    }
    void start('check');
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [profileId, start]);

  const cancel = () => {
    if (state.phase === 'idle' || state.phase === 'connected' || state.request !== active.current) return;
    state.request.abort();
    setState({ phase: 'idle' });
  };

  const disconnect = async () => {
    if (state.phase !== 'connected' || state.request.signal.aborted) return;
    try {
      await providers.disconnectOAuth('openai');
      if (state.request.signal.aborted) return;
      state.request.abort();
      setState({ phase: 'idle' });
    } catch {
      if (!state.request.signal.aborted) console.error('Failed to disconnect OAuth');
    }
  };

  return { state, cancel, disconnect, connect: () => start(state.phase === 'failed' ? state.operation : 'login') };
}
