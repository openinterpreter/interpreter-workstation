import { describe, expect, test, vi } from 'vitest';

vi.mock('@/ipc', () => ({
  pathBasename: (inputPath: string) => inputPath.split('/').pop() || inputPath,
  pathDirname: (inputPath: string) => inputPath.slice(0, inputPath.lastIndexOf('/')) || '/',
}));

import { buildWorkspacePickerMenuItems } from './workspacePickerMenu';

function buildMenu(options?: {
  recentFolders?: Array<{
    path: string;
    name: string;
    lastOpened: number;
  }>;
  includeNativeFileManagerActions?: boolean;
}) {
  return buildWorkspacePickerMenuItems({
    workspacePath: '/Users/test/project',
    recentFolders: options?.recentFolders ?? [],
    revealWorkspaceLabel: 'Reveal in Finder',
    onRevealWorkspace: vi.fn(),
    onOpenFolder: vi.fn(),
    onSelectWorkspace: vi.fn(),
    includeNativeFileManagerActions: options?.includeNativeFileManagerActions,
  });
}

describe('workspace picker menu', () => {
  test('lists recent workspace folders without note-workspace scanning items', () => {
    const items = buildMenu({
      recentFolders: [{
        path: '/Users/test/Notes',
        name: 'Notes',
        lastOpened: 100,
      }],
    });

    expect(items.some((item) => item.label === 'Notes')).toBe(true);
    expect(items.some((item) => /note workspace/i.test(item.label))).toBe(false);
    expect(items.some((item) => item.label === 'Open folder...')).toBe(true);
  });

  test('omits display-device file-manager actions for a remote browser host', () => {
    const items = buildMenu({ includeNativeFileManagerActions: false });

    expect(items.some((item) => item.label === 'Reveal in Finder')).toBe(false);
    expect(items.some((item) => item.label === 'Open folder...')).toBe(false);
    expect(items.some((item) => item.label === 'Open parent folder')).toBe(true);
  });
});
