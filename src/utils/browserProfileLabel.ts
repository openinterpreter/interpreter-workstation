import type { BrowserControlProfile } from '../../shared/types/browserControl';

const RAW_INSTALL_PROFILE_RE = /^install:/i;
const RAW_EXTENSION_ID_RE = /^[a-p]{32}$/i;

export function isOpaqueBrowserProfileLabel(value: string | null | undefined): boolean {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) return true;
  return RAW_INSTALL_PROFILE_RE.test(trimmed) || RAW_EXTENSION_ID_RE.test(trimmed);
}

/**
 * Formats a human-readable browser profile name, hiding internal `install:<uuid>`
 * or extension ID keys when a local Chrome profile name could not be matched.
 */
export function formatBrowserProfileName(
  profile: Pick<BrowserControlProfile, 'profileName' | 'browserName'>,
  fallbackBrowserName = 'Google Chrome',
): string {
  const browserName = profile.browserName?.trim() || fallbackBrowserName;
  const rawName = profile.profileName?.trim() ?? '';
  if (isOpaqueBrowserProfileLabel(rawName)) {
    return browserName;
  }
  return rawName;
}
