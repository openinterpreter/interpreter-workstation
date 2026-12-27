import { useEffect } from 'react';
import { clearLegacyDesktopSession } from '../utils/clearLegacyDesktopSession';

export function useClearLegacyDesktopSession(): void {
  useEffect(clearLegacyDesktopSession, []);
}
