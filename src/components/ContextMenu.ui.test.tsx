import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test, vi } from 'vitest';

import { ContextMenu } from './ContextMenu';

describe('ContextMenu', () => {
  test('portals into document.body with high z-index so overflow-hidden sidebars cannot clip it', async () => {
    const user = userEvent.setup();
    const onOpenFolder = vi.fn();
    const onClose = vi.fn();

    render(
      <div data-testid="clipped-sidebar" className="overflow-hidden" style={{ zIndex: 1 }}>
        <ContextMenu
          x={180}
          y={120}
          onClose={onClose}
          items={[
            { label: 'My Workspace', sectionLabel: true },
            { label: 'Open Folder...', onClick: onOpenFolder },
          ]}
        />
      </div>,
    );

    const sidebar = screen.getByTestId('clipped-sidebar');
    const menu = screen.getByTestId('context-menu');

    expect(sidebar.contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);
    expect(menu.className).toContain('z-[120]');

    await user.click(screen.getByRole('button', { name: 'Open Folder...' }));
    expect(onOpenFolder).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
