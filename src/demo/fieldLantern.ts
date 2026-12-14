// Populated only by the standalone marketing entry, before the shell starts.
// Never resolve executable content from file IPC, query values or user edits.
export const lanternFiles = ['study.html', 'model.html', 'play.html'] as const;
type LanternFile = typeof lanternFiles[number];
type Documents = Readonly<Record<LanternFile, string>>;
let bundle: Documents | undefined;

export function registerLanternBundle(documents: Documents) {
  if (bundle) throw new Error('Field Lantern is already loaded');
  bundle = Object.freeze({ ...documents });
}

export function lanternDocument(name: LanternFile) {
  return bundle?.[name];
}

export function isLanternPath(path: string) {
  return Boolean(bundle) && lanternFiles.some(name => path === '/field-lantern/' + name);
}
