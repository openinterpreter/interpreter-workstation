/**
 * Profiles Handlers
 *
 * THE business logic for profile management.
 * Both Electron IPC and HTTP routes call these same functions.
 */

import { destinationRevision } from './profileDestination';
import * as configStore from '../configStore';
import { broadcastEvent } from './broadcast';
import { getClaudeCodeStatus } from './providers';
import {
  buildAutomaticClaudeCodeTerminalProfile,
  rememberDismissedAutomaticProfile,
  shouldEnsureAutomaticClaudeCodeTerminalProfile,
} from './automaticProfiles';

// ============================================================================
// Profile Operations
// ============================================================================

let listProfilesInFlight: Promise<{
  profiles: any[];
  retiredSelections?: configStore.AppConfig['retiredSelections'];
  defaultProfileId: string | null;
  fastProfileId: string | null;
}> | null = null;

async function broadcastProfilesChanged(profileId: string | null): Promise<{
  defaultProfileId: string | null;
  fastProfileId: string | null;
}> {
  // Post-save refreshes must not join a read started before the save.
  listProfilesInFlight = null;
  const defaultProfileId = await configStore.getDefaultProfileId();
  const fastProfileId = await configStore.getFastProfileId();

  broadcastEvent('profiles:changed', {
    defaultProfileId,
    fastProfileId,
    profileId,
  });

  return { defaultProfileId, fastProfileId };
}

async function ensureAutomaticClaudeCodeTerminalProfile(
  config: Awaited<ReturnType<typeof configStore.loadConfigWithModelState>>,
): Promise<void> {
  if (!shouldEnsureAutomaticClaudeCodeTerminalProfile(config, true)) {
    return;
  }

  const claudeCodeStatus = await getClaudeCodeStatus().catch(() => ({ installed: false, loggedIn: false }));
  if (!shouldEnsureAutomaticClaudeCodeTerminalProfile(config, claudeCodeStatus.installed)) {
    return;
  }

  const autoProfile = buildAutomaticClaudeCodeTerminalProfile();
  config.profiles = [...(config.profiles ?? []), autoProfile];
  await configStore.saveConfig(config);
  broadcastEvent('profiles:changed', {
    defaultProfileId: config.defaultProfileId ?? null,
    fastProfileId: config.fastProfileId ?? null,
    profileId: autoProfile.id,
  });
}

async function listProfilesInternal(): Promise<{
  profiles: any[];
  retiredSelections?: configStore.AppConfig['retiredSelections'];
  defaultProfileId: string | null;
  fastProfileId: string | null;
}> {
  // Profile listing is part of first-run onboarding and must not multiply a
  // cold OIX config read. Load the merged model state once and derive the
  // complete response from that same snapshot.
  const config = await configStore.loadConfigWithModelState();
  await ensureAutomaticClaudeCodeTerminalProfile(config);
  return {
    profiles: (config.profiles ?? []).map(profile => ({ ...profile, destinationRevision: destinationRevision(profile, config) })),
    ...(config.retiredSelections && { retiredSelections: config.retiredSelections }),
    defaultProfileId: config.defaultProfileId ?? null,
    fastProfileId: config.fastProfileId ?? null,
  };
}

export async function listProfiles(): Promise<{
  profiles: any[];
  retiredSelections?: configStore.AppConfig['retiredSelections'];
  defaultProfileId: string | null;
  fastProfileId: string | null;
}> {
  if (listProfilesInFlight) {
    return await listProfilesInFlight;
  }

  const current = listProfilesInternal();
  listProfilesInFlight = current;
  try {
    return await current;
  } finally {
    if (listProfilesInFlight === current) listProfilesInFlight = null;
  }
}

export async function getProfile(profileId: string): Promise<any> {
  // A pending delivery must not join an older in-flight list operation.
  const config = await configStore.loadConfigWithModelState();
  const profile = config.profiles?.find(candidate => candidate.id === profileId);
  return profile && { ...profile, destinationRevision: destinationRevision(profile, config) };
}

export async function saveSetupSelection(
  selection: import('../../shared/types/setupConnection').SetupSelection,
): Promise<import('../../shared/types/setupConnection').SetupSaveResult> {
  const saved = await configStore.saveSetupSelection(selection).catch(() => undefined);
  if (saved === undefined) return 'failed';
  if (!saved) return 'changed';
  listProfilesInFlight = null;
  broadcastEvent('profiles:changed', { ...saved, profileId: saved.defaultProfileId });
  broadcastEvent('profiles:default-changed', saved);
  return 'saved';
}

export async function createProfile(profile: any): Promise<{
  success: boolean;
  profile: any;
}> {
  const { destinationRevision: _, ...stored } = profile;
  await configStore.addProfile(stored);
  await broadcastProfilesChanged(profile.id);
  return { success: true, profile };
}

export async function updateProfile(
  profileId: string,
  updates: any
): Promise<{ success: boolean; profile: any }> {
  const { destinationRevision: _, ...stored } = updates;
  await configStore.updateProfile(profileId, stored);
  const updated = await configStore.getProfile(profileId);
  await broadcastProfilesChanged(profileId);
  return { success: true, profile: updated };
}

export async function deleteProfile(profileId: string): Promise<{ success: boolean }> {
  const config = await configStore.loadConfig();
  const nextDismissedAutomaticProfileIds = rememberDismissedAutomaticProfile(
    profileId,
    config.dismissedAutomaticProfileIds,
  );
  if (nextDismissedAutomaticProfileIds !== config.dismissedAutomaticProfileIds) {
    config.dismissedAutomaticProfileIds = nextDismissedAutomaticProfileIds;
    await configStore.saveConfig(config);
  }

  await configStore.deleteProfile(profileId);
  const { defaultProfileId, fastProfileId } = await broadcastProfilesChanged(profileId);
  broadcastEvent('profiles:default-changed', { defaultProfileId, fastProfileId });

  return { success: true };
}

export async function setDefaultProfile(profileId: string): Promise<{
  success: boolean;
  defaultProfileId: string;
  fastProfileId: string | null;
}> {
  await configStore.setDefaultProfileId(profileId);
  const { defaultProfileId, fastProfileId } = await broadcastProfilesChanged(profileId);
  // Broadcast to sync all UI components
  broadcastEvent('profiles:default-changed', { defaultProfileId, fastProfileId });
  return { success: true, defaultProfileId: defaultProfileId!, fastProfileId };
}

export async function setFastProfile(profileId: string): Promise<{
  success: boolean;
  defaultProfileId: string | null;
  fastProfileId: string;
}> {
  await configStore.setFastProfileId(profileId);
  const { defaultProfileId, fastProfileId } = await broadcastProfilesChanged(profileId);
  broadcastEvent('profiles:default-changed', { defaultProfileId, fastProfileId: profileId });
  return { success: true, defaultProfileId, fastProfileId: fastProfileId! };
}

export async function resetProfile(profileId: string): Promise<{
  success: boolean;
  profile: any;
}> {
  const profile = await configStore.resetProfile(profileId);
  await broadcastProfilesChanged(profileId);
  return { success: true, profile };
}
