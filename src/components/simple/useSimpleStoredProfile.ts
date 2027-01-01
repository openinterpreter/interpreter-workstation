import { isNativeLocal, matchesNativeLocal } from '../../../shared/nativeLocal';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentModelConfig } from '../../../shared/types/model';
import { isRetiredModel } from '../../../shared/retiredModels';
import { profileToModelConfig, type Profile } from '../../../shared/types/profile';
import { getProfiles, setDefaultProfile } from '../../api';
import { profiles as profilesIpc } from '@/ipc';

export interface SimpleStoredProfileOption {
  id: string;
  name: string;
  modelId: string;
}

type ProfileState =
  | { retiredSelection?: boolean; status: 'loading' | 'missing' | 'error'; profileId: null; modelConfig: null; availableProfiles: SimpleStoredProfileOption[] }
  | { status: 'ready'; nextProfile?: Pick<Profile, 'id' | 'name' | 'destinationRevision'>; profileId: string; modelConfig: AgentModelConfig; availableProfiles: SimpleStoredProfileOption[] };

export type SimpleStoredProfile = ProfileState & {
  selecting: boolean;
  selectionError: string | null;
  selectProfile: (profileId: string) => Promise<boolean>;
  refresh: () => void;
  startFresh: (id: string, revision: string) => void;
};

const INITIAL_STATE: ProfileState = {
  status: 'loading',
  profileId: null,
  modelConfig: null,
  availableProfiles: [],
};

/** Only a saved, non-terminal profile may configure the Simple conversation. */
export function useSimpleStoredProfile(hasConversation = false): SimpleStoredProfile {
  const [state, setState] = useState<ProfileState>(INITIAL_STATE);
  const [selecting, setSelecting] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const live = useRef(false);
  const preserve = useRef(hasConversation);
  preserve.current = hasConversation;
  const lastProfile = useRef<Profile | undefined>(undefined);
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

      void getProfiles().then(({ profiles, defaultProfileId, retiredSelections }) => {
        if (!live.current || generation.current !== request) return;
        const eligible = profiles.filter((profile) => profile.provider !== 'terminal' && !isRetiredModel(profile)
          && (!isNativeLocal(profile) || matchesNativeLocal(profile, profile.id)));
        storedProfiles.current = eligible;
        const availableProfiles = eligible.map(({ id, name, modelId }) => ({ id, name, modelId }));
        const needsChoice = retiredSelections?.default
          || profiles.some(profile => profile.id === defaultProfileId && isRetiredModel(profile));
        let selected = needsChoice ? undefined
          : eligible.find((profile) => profile.id === defaultProfileId);
        const nextProfile = selected && { id: selected.id, name: selected.name, destinationRevision: selected.destinationRevision };
        const prior = lastProfile.current;
        // The default is for new chats. Never hand an existing thread or draft to a different Local model.
        if (!needsChoice && prior && preserve.current && (isNativeLocal(prior) || (selected && isNativeLocal(selected)))) {
          selected = eligible.find(profile => profile.id === prior.id && profile.modelId === prior.modelId
            && isNativeLocal(profile) === isNativeLocal(prior));
        }
        if (selected) lastProfile.current = selected;
        setState(selected
          ? { status: 'ready', nextProfile, profileId: selected.id, modelConfig: profileToModelConfig(selected, { reasoningEffort: selected.reasoningEffort }), availableProfiles }
          : { status: 'missing', profileId: null, modelConfig: null, availableProfiles, retiredSelection: needsChoice });
      }).catch(() => {
        if (!live.current || generation.current !== request) return;
        storedProfiles.current = [];
        setState({ status: 'error', profileId: null, modelConfig: null, availableProfiles: [] });
      });
    };

    refreshRef.current = refresh;
    const unsubscribe = typeof profilesIpc.onChanged === 'function'
      ? profilesIpc.onChanged(refresh)
      : undefined;
    const unsubscribeDefault = profilesIpc.onDefaultChanged?.(refresh);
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
    const prior = lastProfile.current;
    if (preserve.current && prior?.id !== profileId && (isNativeLocal(selected) || (prior && isNativeLocal(prior)))) {
      setSelectionError('Start a fresh chat to change the Local model.');
      return false;
    }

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
      lastProfile.current = selected;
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
  const startFresh = useCallback((id: string, revision: string) => {
    // Use only the destination the host just checked when detaching.
    const selected = storedProfiles.current.find(profile => profile.id === id && profile.destinationRevision === revision);
    if (!selected) {
      setState({ status: 'error', profileId: null, modelConfig: null, availableProfiles: [] });
      return;
    }
    lastProfile.current = selected;
    setState(previous => ({
      status: 'ready', profileId: id, availableProfiles: previous.availableProfiles,
      modelConfig: profileToModelConfig(selected, { reasoningEffort: selected.reasoningEffort }),
    }));
  }, []);
  return { ...state, selecting, selectionError, selectProfile, refresh, startFresh };
}
