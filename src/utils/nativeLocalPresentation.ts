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
