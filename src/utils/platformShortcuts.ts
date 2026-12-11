import { getRuntimeSystemInfo } from '@/ipc';
import { formatShortcutTokens, type ShortcutKeyToken } from '../../shared/shortcuts';

export type ShortcutPlatform = ReturnType<typeof getRuntimeSystemInfo>['platform'];
export type ShortcutToken = ShortcutKeyToken;

export function getShortcutPlatform(): ShortcutPlatform {
  return getRuntimeSystemInfo().platform;
}

export function isMacPlatform(platform: ShortcutPlatform = getShortcutPlatform()): boolean {
  return platform === 'darwin';
}

export function getPrimaryModifierKey(platform: ShortcutPlatform = getShortcutPlatform()): 'Meta' | 'Control' {
  return isMacPlatform(platform) ? 'Meta' : 'Control';
}

export function hasPrimaryModifier(
  event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey'>,
  platform: ShortcutPlatform = getShortcutPlatform(),
): boolean {
  return isMacPlatform(platform) ? event.metaKey : event.ctrlKey;
}

export function getPrimaryModifierLabel(platform: ShortcutPlatform = getShortcutPlatform()): string {
  return isMacPlatform(platform) ? '⌘' : 'Ctrl';
}

export function formatShortcut(
  tokens: readonly ShortcutToken[],
  platform: ShortcutPlatform = getShortcutPlatform(),
): string {
  return formatShortcutTokens(tokens, platform);
}

export function formatPrimaryShortcut(
  key: string,
  platform: ShortcutPlatform = getShortcutPlatform(),
): string {
  return formatShortcut(['primary', key], platform);
}

export function formatShiftedPrimaryShortcut(
  key: string,
  platform: ShortcutPlatform = getShortcutPlatform(),
): string {
  return formatShortcut(['primary', 'shift', key], platform);
}
