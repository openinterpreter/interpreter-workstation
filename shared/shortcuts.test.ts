import { describe, expect, test } from 'bun:test';
import {
  WORKSTATION_SHORTCUT_LIST,
  WORKSTATION_SHORTCUTS,
  formatShortcutTokens,
} from './shortcuts';

const TEXT_EDITING_ACCELERATORS = new Set([
  'CmdOrCtrl+B',
  'CmdOrCtrl+I',
  'CmdOrCtrl+U',
  'CmdOrCtrl+C',
  'CmdOrCtrl+V',
  'CmdOrCtrl+X',
  'CmdOrCtrl+Z',
  'CmdOrCtrl+A',
  'CmdOrCtrl+F',
]);

describe('shared/shortcuts', () => {
  test('menu-bound shortcuts have unique accelerators', () => {
    const seen = new Map<string, string>();
    for (const def of WORKSTATION_SHORTCUT_LIST) {
      if (def.menuBound === false) continue;
      const existing = seen.get(def.accelerator);
      expect(existing).toBeUndefined();
      seen.set(def.accelerator, def.id);
    }
  });

  test('menu-bound shortcuts do not collide with text editing accelerators', () => {
    for (const def of WORKSTATION_SHORTCUT_LIST) {
      if (def.menuBound === false) continue;
      expect(TEXT_EDITING_ACCELERATORS.has(def.accelerator)).toBe(false);
    }
  });

  test('formats platform-specific labels accurately', () => {
    expect(formatShortcutTokens(WORKSTATION_SHORTCUTS.toggleSidebar.tokens, 'darwin')).toBe('⌘\\');
    expect(formatShortcutTokens(WORKSTATION_SHORTCUTS.toggleSidebar.tokens, 'win32')).toBe('Ctrl+\\');

    expect(formatShortcutTokens(WORKSTATION_SHORTCUTS.newSession.tokens, 'darwin')).toBe('⌘N');
    expect(formatShortcutTokens(WORKSTATION_SHORTCUTS.newSession.tokens, 'linux')).toBe('Ctrl+N');

    expect(formatShortcutTokens(WORKSTATION_SHORTCUTS.newWindow.tokens, 'darwin')).toBe('⌘⇧N');
    expect(formatShortcutTokens(WORKSTATION_SHORTCUTS.newWindow.tokens, 'win32')).toBe('Ctrl+Shift+N');

    expect(formatShortcutTokens(WORKSTATION_SHORTCUTS.openSettings.tokens, 'darwin')).toBe('⌘,');
    expect(formatShortcutTokens(WORKSTATION_SHORTCUTS.openSettings.tokens, 'win32')).toBe('Ctrl+,');
  });
});
