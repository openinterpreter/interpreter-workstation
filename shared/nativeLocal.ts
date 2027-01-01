import { isRebuiltHarnessName } from './interpreterHarness';
import type { Profile } from './types/profile';
import type { AgentModelConfig } from './types/model';

export interface LocalModel {
  id: string;
  displayName: string;
  sizeBytes: number;
  downloaded: boolean;
}

export type LocalCatalog = { engineAvailable: boolean; models: LocalModel[] };
export type LocalAcquire = { model: string; downloadId: string };
export type LocalReceipt = { model: string; sizeBytes: number };
export type LocalProgress = LocalAcquire & { downloadedBytes: number; totalBytes: number };
export type LocalCancel = { downloadId: string };
export type LocalCancellation = { cancelled: boolean };
export const LOCAL_PROGRESS = 'native-local:progress';
export const LOCAL_PROFILE_PREFIX = 'onboarding:native-local:';

export interface NativeLocalIpc {
  list(): Promise<LocalCatalog | null>;
  acquire(input: LocalAcquire): Promise<LocalReceipt>;
  cancel(input: LocalCancel): Promise<LocalCancellation>;
  onProgress(listener: (update: LocalProgress) => void): () => void;
}

export function validDownloadId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
}

export function validLocalModelId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 160 && !/^[a-z]:\//i.test(id)
    && /^[a-zA-Z0-9][a-zA-Z0-9._+:-]*(\/[a-zA-Z0-9][a-zA-Z0-9._+:-]*)*$/.test(id);
}

export function validProgress(update: LocalProgress, attempt: LocalAcquire, size: number): boolean {
  return update?.downloadId === attempt.downloadId && update.model === attempt.model
    && update.totalBytes === size && Number.isSafeInteger(update.downloadedBytes)
    && update.downloadedBytes >= 0 && update.downloadedBytes <= size;
}

// Keep the exact catalog id. No preset, endpoint, provider reference or harness override.
export function nativeLocalProfile(model: LocalModel): Profile {
  if (!model.downloaded || !validLocalModelId(model.id)) throw new Error('Local model unavailable');
  return {
    id: LOCAL_PROFILE_PREFIX + encodeURIComponent(model.id),
    name: model.displayName + ' (Local)', provider: 'local', codexProfileId: 'local',
    modelId: model.id, wireApi: 'chat', useResponsesApi: false, isBuiltin: false,
  };
}

// A damaged record in the reserved namespace must fail validation, never fall
// through to endpoint repair, provider discovery, or an ordinary API profile.
export function isNativeLocal(profile: Pick<AgentModelConfig, 'provider' | 'codexProfileId'> & {
  id?: string; profileId?: string;
}): boolean {
  return profile.codexProfileId === 'local'
    || (profile.id ?? profile.profileId ?? '').startsWith(LOCAL_PROFILE_PREFIX);
}

export function matchesNativeLocal(profile: AgentModelConfig, id?: string): boolean {
  return profile.provider === 'local' && profile.codexProfileId === 'local' && validLocalModelId(profile.modelId)
    && id === LOCAL_PROFILE_PREFIX + encodeURIComponent(profile.modelId)
    && !profile.providerId && !profile.baseURL && !profile.apiKey && !profile.environmentKey
    && !profile.providerConfig && !profile.apiFormat
    && (profile.harness === undefined || isRebuiltHarnessName(profile.harness))
    && !profile.visionModel && !profile.fastModel
    && profile.wireApi === 'chat' && profile.useResponsesApi === false;
}
