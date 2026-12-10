import { describe, expect, test } from 'vitest';
import type { LayoutState } from '../../shared/types/layout';
import { getRightSidebarTabIds } from './tabNavigation';

describe('getRightSidebarTabIds', () => {
  test('returns ordered sidebar tab IDs and empty array when absent', () => {
    const emptyState = { sidebarPane: null } as Pick<LayoutState, 'sidebarPane'>;
    expect(getRightSidebarTabIds(emptyState)).toEqual([]);

    const populatedState = {
      sidebarPane: {
        kind: 'pane',
        id: 'sidebar',
        tabIds: ['tab-a', 'tab-b', 'tab-c'],
        activeTabId: 'tab-b',
      },
    } as Pick<LayoutState, 'sidebarPane'>;
    expect(getRightSidebarTabIds(populatedState)).toEqual(['tab-a', 'tab-b', 'tab-c']);
  });
});
