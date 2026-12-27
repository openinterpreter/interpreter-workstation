import type { ProfilesConfigRecoveredEvent } from "../../electron/ipc/registry";

// Keep even the failure case within AppToast's 120-character error limit.
export function modelRecoveryNotice({ persisted, backupSaved }: ProfilesConfigRecoveredEvent): string {
  const status = persisted
    ? "Model settings repaired."
    : "Repair unsaved. Check access and free space, then retry.";
  return backupSaved ? `${status} Keep the dated copy beside config.toml private.` : status;
}
