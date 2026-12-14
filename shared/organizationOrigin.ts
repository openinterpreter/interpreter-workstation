// A navigation hint only. Never use it to select an issuer, tenant or role.
export function organizationOrigin(input: string): string | null {
  if (typeof input !== 'string' || input.length > 260) return null;
  const host = input.trim().replace(/^https:\/\//i, '').replace(/\/$/, '').toLowerCase();
  const labels = host.split('.');
  if (host.length > 253 || labels.length < 2 || !/^[a-z]{2,63}$/.test(labels[labels.length - 1]!) ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) || label.startsWith('xn--')) ||
      /\.(localhost|local|internal)$/.test(host)) return null;
  return 'https://' + host;
}
