import { matchesNativeLocal, type LocalCatalog } from '../../shared/nativeLocal';
import { isRetiredModel } from '../../shared/retiredModels';
import type { Profile } from '../../shared/types/profile';
import type { CodexClient } from '../../src/lib/codex/service';
import type { AppConfig } from '../configStore';

type Owner = { client: CodexClient; generation: number };
export type VerifiedSelection = Owner & { model: string; catalog: LocalCatalog };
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
  private verified?: VerifiedSelection;
  private active?: Owner & {
    session: string; model: string; harness?: string | null; requested: boolean; dispose(): void;
  };
  private revision = 0;

  observeSettings(config: AppConfig | null) {
    // Compared only in memory. None of this context goes to the runtime.
    const key = config && JSON.stringify([
      config.simpleWorkspacePath, config.simpleProjectPath, config.lastWorkspace, config.advancedMode,
      config.codexApprovalPolicy, config.codexSandboxMode, config.codexReadAccessMode,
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
      active.requested = true;
      client.interpreterLocalPrepare(generation, { model, catalog });
    }
  }
}

export const localPreparation = new LocalPreparation();
