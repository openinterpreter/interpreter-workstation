import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { PhoneCommand, PhoneStatus } from '../../../shared/types/primaryPhone';

const bridge = vi.hoisted(() => ({
  phone: vi.fn<(command: PhoneCommand) => Promise<PhoneStatus>>(),
  get: vi.fn(async () => ({ enabled: false })),
  set: vi.fn(async (_enabled: boolean) => ({ success: true })),
  getSimple: vi.fn(async () => ({ workspacePath: '/documents/Interpreter' })),
  setSimple: vi.fn(async ({ workspacePath }: { workspacePath: string }) => ({ workspacePath })),
  folder: vi.fn(async () => ({ canceled: false, filePaths: ['/documents/Other'] })),
}));

vi.mock('@/ipc', () => ({
  primaryDesktop: { phone: bridge.phone },
  uiSettings: {
    getAdvancedMode: bridge.get,
    setAdvancedMode: bridge.set,
    onAdvancedModeChanged: () => () => {},
  },
  workspace: { getSimple: bridge.getSimple, setSimple: bridge.setSimple },
  openFolderDialog: bridge.folder,
}));
vi.mock('../../remote/workstationConnection', () => ({ isWorkstationReadOnly: () => false }));

import { ExperienceSectionContent } from './ExperienceSection';

describe('Simple experience settings', () => {
  beforeEach(() => vi.clearAllMocks());

  test('compact Simple settings stack labels above controls rather than squeezing folder guidance', async () => {
    render(<ExperienceSectionContent compact />);
    const folderLabel = screen.getByText('Simple control folder');
    const row = folderLabel.parentElement?.parentElement;
    expect(row).toHaveClass('!flex-col', '!items-stretch');
    expect(row?.lastElementChild).toHaveClass('!w-full', '!min-w-0');
    expect(await screen.findByTitle('/documents/Interpreter')).toBeInTheDocument();
  });

  test('pairing is opt-in, copies only on request, invalidates on close and never switches Advanced', async () => {
    bridge.get.mockResolvedValueOnce({ enabled: true });
    const ready: PhoneStatus = { state: 'ready', phones: [] };
    const invitation = {
      id: 'synthetic', url: 'https://example.invalid/primary/pair#code=ABCDEFGHIJKLMNOPQRSTUVWX',
      image: 'data:image/png;base64,AA==', expiresAt: new Date(Date.now() + 600000).toISOString(),
    };
    bridge.phone.mockImplementation(async ({action}) => action === 'reveal' ? { ...ready, invitation } : ready);
    const user = userEvent.setup();
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    const { unmount } = render(<ExperienceSectionContent />);
    const advanced = screen.getByRole('button', { name: 'Advanced' });
    await waitFor(() => expect(advanced).toHaveAttribute('aria-pressed', 'true'));
    expect(bridge.phone).not.toHaveBeenCalled();
    await user.click(screen.getByText('Manage connection'));
    expect(screen.queryByAltText(/Scan with Interpreter/)).toBeNull();
    await user.click(await screen.findByText('Reveal QR code'));
    expect(await screen.findByAltText(/Scan with Interpreter/)).toHaveAttribute('src', invitation.image);
    expect(copy).not.toHaveBeenCalled();
    await user.click(screen.getByText('Copy private link'));
    expect(copy).toHaveBeenCalledWith(invitation.url);
    expect(document.body.innerHTML).not.toContain(invitation.url);
    expect(advanced).toHaveAttribute('aria-pressed', 'true');
    expect(bridge.set).not.toHaveBeenCalled();
    unmount();
    expect(bridge.phone.mock.calls.map(([command]) => command)).toEqual([
      { action: 'status' }, { action: 'reveal' }, { action: 'hide', id: invitation.id },
    ]);
  });

  test('offline and missing Primary states do not offer invitations; existing phones can be revoked', async () => {
    bridge.phone.mockResolvedValueOnce({ state: 'offline', phones: [] })
      .mockResolvedValueOnce({ state: 'noPrimary', phones: [
        { id: 'test-device', createdAt: '2026-01-01T00:00:00Z', lastSeenAt: null },
      ] })
      .mockResolvedValueOnce({ state: 'noPrimary', phones: [] });
    const user = userEvent.setup();
    render(<ExperienceSectionContent />);
    await user.click(screen.getByText('Manage connection'));
    expect(await screen.findByText(/Phone access is offline/)).toBeVisible();
    expect(screen.queryByText('Reveal QR code')).toBeNull();
    await user.click(screen.getByText('Refresh'));
    expect(await screen.findByText(/Open Primary/)).toBeVisible();
    expect(screen.queryByText('Reveal QR code')).toBeNull();
    await user.click(screen.getByText('Revoke'));
    expect(bridge.phone).toHaveBeenLastCalledWith({ action: 'revoke', id: 'test-device' });
    expect(screen.queryByText('Revoke')).toBeNull();
    expect(bridge.set).not.toHaveBeenCalled();
  });

  test('restores a saved Simple preference, switches to Advanced and back', async () => {
    const user = userEvent.setup();
    render(<ExperienceSectionContent />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Simple' })).toHaveAttribute('aria-pressed', 'true'));
    await user.click(screen.getByRole('button', { name: 'Advanced' }));
    expect(bridge.set).toHaveBeenCalledWith(true);
    expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'Simple' }));
    expect(bridge.set).toHaveBeenCalledWith(false);
  });

  test('choosing a folder sends path through validating backend, not Advanced workspace', async () => {
    const user = userEvent.setup();
    render(<ExperienceSectionContent />);
    await screen.findByText('/documents/Interpreter');
    await user.click(screen.getByRole('button', { name: 'Choose folder' }));
    expect(bridge.setSimple).toHaveBeenCalledWith({ workspacePath: '/documents/Other' });
    await screen.findByText('/documents/Other');
  });

  test('save failure is visible and does not claim a mode switch', async () => {
    bridge.set.mockResolvedValueOnce({ success: false } as never);
    const user = userEvent.setup();
    render(<ExperienceSectionContent />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Simple' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Advanced' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save');
    expect(screen.getByRole('button', { name: 'Simple' })).toHaveAttribute('aria-pressed', 'true');
  });
});
