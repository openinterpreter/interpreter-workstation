// Browsers remove even percent-encoded dot segments. Reserve a separate
// two-segment route for those opaque IDs, never a prefix on a real subject.
export function enterpriseTargetPath(id: string): string {
  if (id === '.') return 'opaque/2e';
  if (id === '..') return 'opaque/2e2e';
  return encodeURIComponent(id);
}

export function enterpriseTargetId(raw?: string, opaque?: string): string | null {
  if (opaque === undefined) return raw && raw !== '.' && raw !== '..' ? raw : null;
  if (raw !== undefined) return null;
  return opaque === '2e' ? '.' : opaque === '2e2e' ? '..' : null;
}
