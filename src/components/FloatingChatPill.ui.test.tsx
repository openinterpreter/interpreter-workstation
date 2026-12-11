// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FloatingChatPill } from './FloatingChatPill';

afterEach(() => {
  cleanup();
});

describe('FloatingChatPill', () => {
  it('submits trimmed text on Enter and clears input while keeping Shift+Enter for newlines', () => {
    const onSend = vi.fn();
    render(<FloatingChatPill onSend={onSend} />);

    const input = screen.getByTestId('floating-chat-pill-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'Line one' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '  Update this layout  ' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('Update this layout');
    expect(input.value).toBe('');
  });

  it('omits the settings button by default and renders it when showSettingsButton is true', () => {
    const onSend = vi.fn();
    const { rerender } = render(<FloatingChatPill onSend={onSend} />);
    expect(screen.queryByTestId('floating-chat-pill-settings-btn')).toBeNull();

    const onOpenSettings = vi.fn();
    rerender(
      <FloatingChatPill
        onSend={onSend}
        showSettingsButton
        onOpenSettings={onOpenSettings}
      />,
    );
    const settingsBtn = screen.getByTestId('floating-chat-pill-settings-btn');
    fireEvent.click(settingsBtn);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('shows stop button and fires onStop when isRunning is true', () => {
    const onSend = vi.fn();
    const onStop = vi.fn();
    render(<FloatingChatPill onSend={onSend} onStop={onStop} isRunning />);

    const stopBtn = screen.getByTestId('floating-chat-pill-stop-btn');
    fireEvent.click(stopBtn);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('floating-chat-pill-send-btn')).toBeNull();
  });

  it('toggles drawer visibility and renders drawerContent when open', () => {
    const onSend = vi.fn();
    const onToggleDrawer = vi.fn();
    render(
      <FloatingChatPill
        onSend={onSend}
        messageCount={2}
        drawerOpen
        onToggleDrawer={onToggleDrawer}
        drawerContent={<div>Active thread summary</div>}
      />,
    );

    expect(screen.getByText('Active thread summary')).toBeTruthy();
    fireEvent.click(screen.getByTestId('floating-chat-pill-drawer-toggle'));
    expect(onToggleDrawer).toHaveBeenCalledTimes(1);
  });
});
