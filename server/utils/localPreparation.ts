import { BOOLEAN_UI_SETTINGS } from '../../shared/booleanSettings';
import { workerProfileMetadata } from './workerProfile';
import { matchesNativeLocal, type LocalCatalog } from '../../shared/nativeLocal';
import { isRetiredModel } from '../../shared/retiredModels';
import type { Profile } from '../../shared/types/profile';
import type { CodexClient } from '../../src/lib/codex/service';
import type { AppConfig } from '../configStore';

type Owner = { client: CodexClient; generation: number };
export type VerifiedSelection = Owner & { model: string; catalog: LocalCatalog };
export type ForegroundAdmission = {
  session: string; signal: AbortSignal; profileId: string; harness: Profile['harness']; advancedMode: boolean;
};
type StoredProfiles = {
  profiles: Profile[];
  defaultProfileId: string | null;
  retiredSelections?: { default?: boolean };
};
type Desktop = {
  session: string;
  current(): boolean;
  onInactive(stop: () => void): () => void;
};

// One shared desktop child. Only a trusted desktop profile read may start work.
// Persistence can retire a choice or supply a one-use receipt, never launch one.
export class LocalPreparation {
  private context?: string;
  private advancedMode?: boolean;
  private verified?: VerifiedSelection;
  private active?: Owner & {
    session: string; model: string; harness?: string | null; requested: boolean; dispose(): void;
    profileId: string; admissions: Set<AbortSignal>; skipped: boolean;
  };
  private revision = 0;

  observeSettings(config: AppConfig | null) {
    // Compared only in memory. None of this context goes to the runtime.
    // Only an observed settings object can establish the first-run default.
    this.advancedMode = config && config.advancedMode === undefined
      ? BOOLEAN_UI_SETTINGS.advancedMode.default : config?.advancedMode;
    const key = config && JSON.stringify([
      config.simpleWorkspacePath, config.simpleProjectPath, config.lastWorkspace, config.advancedMode, this.advancedMode,
      config.codexNetworkAccess, config.codexApprovalPolicy, config.codexSandboxMode, config.codexReadAccessMode,
      config.browserAccessPolicy, config.cuaAccessPolicy, config.sandboxNetworkAccess,
      config.codexMacosTempAccess, config.codexMacosScreenshotAccess,
    ]);
    if (!key || (this.context !== undefined && this.context !== key)) this.retire();
    this.context = key ?? undefined;
  }

  sessionChanged(session: string) {
    if (this.active?.session === session) this.retire();
  }

  // Existing picker refreshes can revoke an offer. Browsing never prepares one.
  checkOffer(client: CodexClient, generation: number, catalog: LocalCatalog) {
    const offer = this.active ?? this.verified;
    if (offer?.client === client && offer.generation === generation && (!catalog.engineAvailable
      || !catalog.models.some(item => item.id === offer.model && item.downloaded))) this.retire();
  }

  // Only a fresh Send racing this particular desktop observation can supersede
  // its unsent hint. Never share catalog results or withdraw running work.
  beginAdmission(client: CodexClient, generation: number, model: string, input: ForegroundAdmission) {
    const active = this.active;
    if (!active || active.requested || input.signal.aborted || active.client !== client
      || active.generation !== generation || active.session !== input.session
      || active.profileId !== input.profileId || active.model !== model
      || active.harness !== input.harness || this.advancedMode !== input.advancedMode) return;
    const finish = () => {
      if (!active.admissions.delete(input.signal)) return;
      input.signal.removeEventListener('abort', finish);
      if (this.active !== active || !active.skipped || active.admissions.size) return;
      // Nothing was sent. Detach without withdrawing, so a later profile
      // observation can prepare normally even after an admission failure.
      this.active = undefined;
      try { active.dispose(); } catch { /* window already gone */ }
    };
    active.admissions.add(input.signal);
    input.signal.addEventListener('abort', finish, { once: true });
    return finish;
  }

  committed(receipt?: VerifiedSelection) {
    if (!receipt || !this.active?.requested || receipt.model !== this.active.model || receipt.client !== this.active.client
      || receipt.generation !== this.active.generation) this.retire();
    else this.revision++;
    this.verified = receipt;
  }

  retire() {
    this.revision++;
    this.verified = undefined;
    const active = this.active;
    this.active = undefined;
    if (!active) return;
    try { active.dispose(); } catch { /* window already gone */ }
    try { active.client.interpreterLocalPrepare?.(active.generation, null); } catch { /* optional hint */ }
  }

  async observe(
    desktop: Desktop,
    profiles: Promise<StoredProfiles>,
    currentClient: () => CodexClient | null,
    list: (client: CodexClient) => Promise<LocalCatalog>,
  ) {
    const revision = this.revision;
    const snapshot = await profiles;
    if (revision !== this.revision || !desktop.current()) return;
    const matches = snapshot.profiles.filter(p => p.id === snapshot.defaultProfileId);
    const selected = matches.length === 1 ? matches[0] : undefined;
    if (!selected || snapshot.retiredSelections?.default || isRetiredModel(selected)
      || !matchesNativeLocal(selected, selected.id)) {
      this.retire();
      return;
    }
    const client = currentClient();
    const generation = client?.connectedRuntimeGeneration?.();
    const model = selected.modelId;
    const receipt = this.verified;
    this.verified = undefined;
    if (!client?.interpreterLocalPrepare || generation === undefined) return this.retire();
    if (this.active?.client === client && this.active.generation === generation && this.active.model === model
      && this.active.harness === selected.harness) return;
    this.retire();
    if (receipt && (receipt.client !== client || receipt.generation !== generation || receipt.model !== model)) return;

    const stop = () => {
      if (this.active === active) this.retire();
    };
    const offWindow = desktop.onInactive(stop);
    const offChild = client.onDisconnect(stop);
    const active = {
      client, generation, model, harness: selected.harness, session: desktop.session, requested: false,
      profileId: selected.id, admissions: new Set<AbortSignal>(), skipped: false,
      dispose() { offChild(); offWindow(); },
    };
    this.active = active;
    // A cold open needs one checked list. Repeated profile refreshes, including
    // while the read is pending or after an unsupported response, reuse intent.
    const catalog = receipt?.catalog ?? await list(client).catch(() => null);
    if (this.active !== active) return;
    if (!desktop.current() || client !== currentClient() || generation !== client.connectedRuntimeGeneration?.()) {
      this.retire();
      return;
    }
    if (catalog?.engineAvailable && catalog.models.some(item => item.id === model && item.downloaded)) {
      if (active.admissions.size) {
        // Coalesce refreshes until the matching admission finishes.
        active.skipped = true;
        return;
      }
      active.requested = true;
      // A guess about public text only. Never consult the project or feed
      // this back into the foreground's independent prompt and harness checks.
      const prefix = this.advancedMode === false ? 'simple-v1' as const
        : this.advancedMode === true ? 'advanced-v1' as const : undefined;
      const eligible = (selected.harness === undefined || selected.harness === 'minimal')
        && !workerProfileMetadata().profileId;
      const current = () => this.active === active && desktop.current() && client === currentClient();
      client.interpreterLocalPrepare(generation, { model, catalog, ...(eligible && prefix && { prefix, current }) });
    }
  }
}

export const localPreparation = new LocalPreparation();
