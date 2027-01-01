import { distributionProductConfig } from '../../shared/productConfig';

/** Remove only the old desktop account session. Provider OAuth state is separate. */
export function clearLegacyDesktopSession(): void {
  const { storageKey } = distributionProductConfig.auth;
  if (!storageKey) return;
  try {
    for (const suffix of ['', '-code-verifier', '-user']) {
      window.localStorage.removeItem(storageKey + suffix);
    }
  } catch {
    // Restricted storage must not block startup.
  }
}
