import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test, vi } from 'vitest';

import { SettingsNavList } from './SettingsNavList';

describe('SettingsNavList', () => {
  test('switches settings sections via sidebar navigation groups', async () => {
    const user = userEvent.setup();
    const onSelectTab = vi.fn();

    render(
      <SettingsNavList
        activeTab="general"
        onSelectTab={onSelectTab}
        overlayVisible={true}
        testIdPrefix="sidebar-settings-tab"
      />,
    );

    expect(screen.getByTestId('sidebar-settings-tab-general')).toBeVisible();
    expect(screen.getByTestId('sidebar-settings-tab-models')).toBeVisible();
    expect(screen.getByTestId('sidebar-settings-tab-permissions')).toBeVisible();

    await user.click(screen.getByTestId('sidebar-settings-tab-models'));
    expect(onSelectTab).toHaveBeenCalledWith('models');
  });

  test('hides overlay section when overlay is unsupported on platform', () => {
    render(
      <SettingsNavList
        activeTab="general"
        onSelectTab={vi.fn()}
        overlayVisible={false}
        testIdPrefix="sidebar-settings-tab"
      />,
    );

    expect(screen.queryByTestId('sidebar-settings-tab-overlay')).toBeNull();
  });
});
