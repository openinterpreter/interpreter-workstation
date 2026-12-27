import { isRetiredModel } from '../../../shared/retiredModels';
import type { Profile } from '../../../shared/types/profile';
import type { OverlayProfileOption } from '../shared/ipc.js';

export function buildOverlayProfileOptions(
  profiles: Profile[],
  defaultProfileId: string | null,
  preferredProfileId: string | null,
  requiresSelection = false,
): {
  defaultProfileId: string | null;
  preferredProfileId: string | null;
  profileOptions: OverlayProfileOption[];
} {
  const retiredDefault = profiles.some(profile => profile.id === defaultProfileId && isRetiredModel(profile));
  profiles = profiles.filter(profile => !isRetiredModel(profile));
  const defaultProfile = defaultProfileId
    ? profiles.find((profile) => profile.id === defaultProfileId) ?? null
    : null;
  const preferredProfile = preferredProfileId
    ? profiles.find((profile) => profile.id === preferredProfileId) ?? null
    : null;
  const effectivePreferredProfileId = preferredProfile?.id ?? null;
  const selectedDefault = requiresSelection || retiredDefault || (preferredProfileId && !preferredProfile)
    ? null : defaultProfile?.id ?? profiles[0]?.id ?? null;

  return {
    defaultProfileId: selectedDefault,
    preferredProfileId: effectivePreferredProfileId,
    profileOptions: profiles.map((profile) => ({
      id: profile.id,
      label: profile.name,
      description: profile.helpDescription,
      isDefault: profile.id === selectedDefault,
      kind: 'agent' as const,
    })),
  };
}
