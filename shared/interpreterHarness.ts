// The pinned generated type omits JSON null and predates configName. Decode
// only this capability here. Never infer a config spelling from display text.
export type HarnessSource = { owner: string; legacy: boolean };
export type HarnessChoice = {
  configName: string;
  label: string;
  isRecommended: boolean;
};
export type HarnessCatalog = HarnessSource & { choices: HarnessChoice[] };

function invalid(): never {
  throw new Error('Could not verify the runtime’s harness choices.');
}

export function isRebuiltHarnessName(value: unknown): value is 'codex' | 'minimal' | 'terminus' {
  return value === 'codex' || value === 'minimal' || value === 'terminus';
}

function rebuiltName(id: unknown, name: unknown): 'codex' | 'minimal' | 'terminus' {
  if (isRebuiltHarnessName(name) && id === (name === 'codex' ? null : name)) return name;
  return invalid();
}

function legacyName(id: unknown): string {
  if (id === null || id === undefined) return '';
  // .70 also has custom choices and a distinct terminus-2 harness.
  if (typeof id !== 'string' || !/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(id)
    || ['auto', 'automatic', 'codex', 'native', 'terminus'].includes(id)) return invalid();
  return id;
}

export function readHarnessCatalog(rows: unknown, source: HarnessSource): HarnessCatalog {
  if (!Array.isArray(rows) || typeof source?.owner !== 'string' || !source.owner
    || typeof source.legacy !== 'boolean') return invalid();
  const seen = new Set<string>();
  let recommended = false;
  const choices = rows.map((row: unknown) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return invalid();
    const item = row as Record<string, unknown>;
    const { id, label, description, isRecommended } = item;
    if (typeof label !== 'string' || !label.trim() || typeof description !== 'string'
      || typeof isRecommended !== 'boolean'
      || Object.keys(item).some(key => !['id', 'label', 'description', 'isRecommended', 'configName'].includes(key))
      || source.legacy === Object.prototype.hasOwnProperty.call(item, 'configName')) return invalid();
    const configName = source.legacy ? legacyName(id) : rebuiltName(id, item.configName);
    if (seen.has(configName) || (isRecommended && (recommended || configName === 'terminus'))) return invalid();
    seen.add(configName);
    recommended ||= isRecommended;
    return {
      configName,
      label: source.legacy ? label
        : configName === 'minimal' ? 'Simple' : configName[0].toUpperCase() + configName.slice(1),
      isRecommended,
    };
  });
  return { owner: source.owner, legacy: source.legacy, choices };
}

// The old server offers Native even on Messages and assumes Chat for
// unknown provider IDs. Never add rows, even if the transport allows them.
export function legacyWireAllows(name: string, wire: unknown) {
  if (name === '') return wire === 'chat' || wire === 'responses';
  if (name === 'minimal') return wire === 'chat';
  return true;
}

export function offeredHarness(catalog: HarnessCatalog, saved: string | null | undefined) {
  if (saved === undefined) return undefined;
  // Existing empty/nullable profile values denote the concrete native choice.
  // A new explicit Codex preference cannot become a legacy custom harness.
  const name = saved === '' || saved === null ? (catalog.legacy ? '' : 'codex') : saved;
  return catalog.choices.find(choice => choice.configName === name);
}

/** Preserve caller-only configuration, but never replace an explicit profile silently. */
export function profileHarnessOverride(saved: string | null | undefined, caller: unknown): Record<string, string | null> {
  if (saved === undefined) return {};
  if (caller !== undefined && (caller ?? '') !== (saved ?? '')) {
    throw new Error('The requested harness conflicts with the selected profile.');
  }
  return { harness: saved };
}
