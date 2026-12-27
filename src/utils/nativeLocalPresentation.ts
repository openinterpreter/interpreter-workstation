import type { LocalModel } from '../../shared/nativeLocal';

export function localPresentation(model: Pick<LocalModel, 'id' | 'displayName'>) {
  const [owner, repo] = model.id.split('/');
  const publisher = repo ? owner : undefined;
  const name = model.displayName.replace(/^[\w.-]+\//, '')
    .replace(/(?:[- ]GGUF)?(?:[: -]Q\d[\w_.-]*)?\.gguf$/i, '')
    .replace(/(?:[- ]GGUF)?[: -]Q\d[\w_.-]*$|[- ]GGUF$/i, '')
    .replace(/[- ]Instruct$/i, ' Instruct')
    .replace(/-/g, ' ').trim();
  return { name: name || model.displayName, publisher };
}

export function savedLocalPresentation(profile: { name: string; modelId: string }) {
  const { name, publisher } = localPresentation({
    id: profile.modelId, displayName: profile.name.replace(/ \(Local\)$/, ''),
  });
  return { name: name + ' (Local)', publisher };
}

// Presentation only. The runtime supplies every row and its availability.
// Prefer the community build, then recognized Qwen Coders in ascending size.
const preferences = [
  ['unsloth/Qwen3-1.7B-GGUF:Q4_K_M', 'Qwen3 1.7B', 1107409472],
  ['Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF:Q4_K_M', 'Qwen2.5 Coder 0.5B', 491400064],
  ['Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF:Q4_K_M', 'Qwen2.5 Coder 1.5B', 1117320768],
  ['Qwen/Qwen2.5-Coder-3B-Instruct-GGUF:Q4_K_M', 'Qwen2.5 Coder 3B', 2104932800],
] as const;

export function localModelRows(models: readonly LocalModel[]) {
  return models.map(model => {
    const rank = preferences.findIndex(([id, name, bytes]) =>
      model.id === id && model.displayName === name && model.sizeBytes === bytes);
    return { model, rank: rank < 0 ? preferences.length : rank };
  }).sort((a, b) => a.rank - b.rank).map(({ model, rank }, index) => ({
    model,
    community: rank === 0,
    recommended: index === 0 && rank < preferences.length,
  }));
}
