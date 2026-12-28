// Match the subscription service's ASCII address and label limits.
export function validNewsletterEmail(address: string): boolean {
  if (address.length > 254) return false;
  const parts = address.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!/^[a-zA-Z0-9.!#$%&'*+/=?^_\x60{|}~-]{1,64}$/.test(local) ||
      local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  const labels = domain.split('.');
  return labels.length >= 2 &&
    labels.every(label => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label));
}
