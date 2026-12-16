import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentModelConfig } from '../../../shared/types/model';
import { profileToModelConfig, type Profile } from '../../../shared/types/profile';
import { hasHostedInference } from '../../../shared/productConfig';
import { getProfiles, setDefaultProfile } from '../../api';
import * as ipc from '@/ipc';

function loadProfileStatusesSafe(): Promise<Record<string, { ready?: boolean }>> {
  try {
    const fn = ipc.providers?.getAllProfileStatuses;
    if (typeof fn === 'function') {
      return fn().catch(() => ({}));
    }
  } catch {
    // Partial test mocks may omit the providers namespace export.
  }
  return Promise.resolve({});
}

export interface SimpleStoredProfileOption {
  id: string;
  name: string;
  modelId: string;
}

type ProfileState =
  | { status: 'loading' | 'missing' | 'error'; profileId: null; modelConfig: null; availableProfiles: SimpleStoredProfileOption[] }
  | { status: 'ready'; profileId: string; modelConfig: AgentModelConfig; availableProfiles: SimpleStoredProfileOption[] };

export type SimpleStoredProfile = ProfileState & {
  selecting: boolean;
  selectionError: string | null;
  selectProfile: (profileId: string) => Promise<boolean>;
  refresh: () => void;
};

const INITIAL_STATE: ProfileState = {
  status: 'loading',
  profileId: null,
  modelConfig: null,
  availableProfiles: [],
};

/** Only a saved, non-terminal profile may configure the Simple conversation. */
export function useSimpleStoredProfile(): SimpleStoredProfile {
  const [state, setState] = useState<ProfileState>(INITIAL_STATE);
  const [selecting, setSelecting] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const live = useRef(false);
  const generation = useRef(0);
  const storedProfiles = useRef<Profile[]>([]);
  const refreshRef = useRef<() => void>(() => {});

  useEffect(() => {
    live.current = true;

    const refresh = () => {
      const request = ++generation.current;
      storedProfiles.current = [];
      setSelecting(false);
      setSelectionError(null);
      setState(INITIAL_STATE);

      void Promise.all([
        getProfiles(),
        loadProfileStatusesSafe(),
      ]).then(([{ profiles, defaultProfileId }, statuses]) => {
        if (!live.current || generation.current !== request) return;
        const eligible = profiles.filter((profile) => {
          if (profile.provider === 'terminal') return false;
          if (!hasHostedInference() && profile.provider === 'hosted') return false;
          return true;
        });
        const readyProfiles = eligible.filter((profile) => {
          const status = statuses[profile.id];
          return !status || status.ready !== false;
        });
        const selectable = readyProfiles.length > 0 ? readyProfiles : eligible;
        storedProfiles.current = selectable;
        const availableProfiles = selectable.map(({ id, name, modelId }) => ({ id, name, modelId }));
        const selected = selectable.find((profile) => profile.id === defaultProfileId) ?? selectable[0];
        setState(selected
          ? { status: 'ready', profileId: selected.id, modelConfig: profileToModelConfig(selected, { reasoningEffort: selected.reasoningEffort }), availableProfiles }
          : { status: 'missing', profileId: null, modelConfig: null, availableProfiles });
      }).catch(() => {
        if (!live.current || generation.current !== request) return;
        storedProfiles.current = [];
        setState({ status: 'error', profileId: null, modelConfig: null, availableProfiles: [] });
      });
    };

    refreshRef.current = refresh;
    const unsubscribe = typeof ipc.profiles?.onChanged === 'function'
      ? ipc.profiles.onChanged(refresh)
      : undefined;
    const unsubscribeDefault = ipc.profiles?.onDefaultChanged?.(refresh);
    refresh();
    return () => {
      live.current = false;
      ++generation.current;
      storedProfiles.current = [];
      refreshRef.current = () => {};
      unsubscribe?.();
      unsubscribeDefault?.();
    };
  }, []);

  const selectProfile = useCallback(async (profileId: string): Promise<boolean> => {
    const selected = storedProfiles.current.find((profile) => profile.id === profileId);
    if (!live.current || !selected || selecting) return false;

    const request = ++generation.current;
    setSelecting(true);
    setSelectionError(null);
    try {
      const result = await setDefaultProfile(profileId);
      if (!live.current) return false;
      if (generation.current !== request) return result.success && result.defaultProfileId === profileId;
      if (!result.success || result.defaultProfileId !== profileId) {
        setSelectionError('Could not save the selected model.');
        return false;
      }
      setState({
        status: 'ready',
        profileId: selected.id,
        modelConfig: profileToModelConfig(selected, { reasoningEffort: selected.reasoningEffort }),
        availableProfiles: storedProfiles.current.map(({ id, name, modelId }) => ({ id, name, modelId })),
      });
      return true;
    } catch {
      if (live.current && generation.current === request) {
        setSelectionError('Could not save the selected model.');
      }
      return false;
    } finally {
      if (live.current && generation.current === request) setSelecting(false);
    }
  }, [selecting]);

  const refresh = useCallback(() => refreshRef.current(), []);
  return { ...state, selecting, selectionError, selectProfile, refresh };
}
