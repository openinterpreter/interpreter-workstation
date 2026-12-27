import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { LowerLeftNoticeProvider, useLowerLeftNotices } from '../contexts/LowerLeftNoticesContext';
import { ToastProvider } from '../contexts/ToastContext';
import { FeedbackPopover } from './FeedbackPopover';
import { useState } from 'react';
import { openFeedbackPopover } from '../utils/feedback';
import { distributionProductConfig } from '../../shared/productConfig';

vi.mock('motion/react', async () => {
  const React = await import('react');
  return {
    motion: {
      button: React.forwardRef<HTMLButtonElement, React.ComponentProps<'button'> & { whileTap?: unknown; transition?: unknown }>(
        ({ whileTap: _whileTap, transition: _transition, ...props }, ref) => (
          <button ref={ref} {...props} />
        ),
      ),
    },
    useReducedMotion: () => false,
  };
});

const ipcMocks = vi.hoisted(() => ({
  getRuntimeSystemInfo: vi.fn(() => ({ platform: 'darwin' })),
  submit: vi.fn(),
  writeClipboardText: vi.fn(),
}));

const telemetryMocks = vi.hoisted(() => ({
  trackFeedbackOpened: vi.fn(),
  trackFeedbackSubmitted: vi.fn(),
}));

vi.mock('@/ipc', () => ({
  getRuntimeSystemInfo: ipcMocks.getRuntimeSystemInfo,
  getDesktopFeedback: () => ({ submit: ipcMocks.submit }),
  writeClipboardText: ipcMocks.writeClipboardText,
}));

vi.mock('../utils/telemetry', () => telemetryMocks);

vi.mock('../utils/userVisibleErrorLog', () => ({
  logUserVisibleError: vi.fn(),
}));

function NoticeViewport() {
  const { notices } = useLowerLeftNotices();
  return (
    <div data-testid="toast-viewport">
      {notices.map((notice) => (
        <div key={notice.id}>{notice.content}</div>
      ))}
    </div>
  );
}

function renderFeedbackPopover() {
  return render(
    <LowerLeftNoticeProvider>
      <ToastProvider>
        <FeedbackPopover />
        <NoticeViewport />
      </ToastProvider>
    </LowerLeftNoticeProvider>,
  );
}

describe('FeedbackPopover', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn());
    distributionProductConfig.feedbackUrl = '';
  });

  const previous = distributionProductConfig.feedbackUrl;
  afterEach(() => {
    distributionProductConfig.feedbackUrl = previous;
    const attempts = vi.mocked(fetch).mock.calls.length;
    vi.unstubAllGlobals();
    expect(attempts).toBe(0);
    expect(ipcMocks.submit).not.toHaveBeenCalled();
    expect(telemetryMocks.trackFeedbackOpened).not.toHaveBeenCalled();
    expect(telemetryMocks.trackFeedbackSubmitted).not.toHaveBeenCalled();
  });

  test('opens after a hidden Feedback trigger mounts in response to Settings', async () => {
    const user = userEvent.setup();
    function HiddenFeedback() {
      const [requested, setRequested] = useState(false);
      return (
        <LowerLeftNoticeProvider>
          <ToastProvider>
            <button onClick={() => setRequested(true)}>Leave Feedback</button>
            {requested && <FeedbackPopover openRequested onOpenChange={(open) => {
              if (!open) setRequested(false);
            }} />}
            <NoticeViewport />
          </ToastProvider>
        </LowerLeftNoticeProvider>
      );
    }

    render(<HiddenFeedback />);
    expect(screen.queryByRole('button', { name: 'Feedback' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Leave Feedback' }));
    expect(await screen.findByLabelText('Message')).toBeVisible();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Feedback' })).not.toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Leave Feedback' }));
    expect(await screen.findByLabelText('Message')).toBeVisible();
  });

  test('keeps the existing event-based Advanced feedback action', async () => {
    renderFeedbackPopover();
    act(() => openFeedbackPopover());
    expect(await screen.findByLabelText('Message')).toBeVisible();
  });

  test.each(['', '   ', '/v0/feedback/public', 'http://example.test/v0/feedback/public',
    'https://example.test/v0/feedback', 'https://example.test/v0/feedback/public?extra'])(
    'keeps an unavailable intake copy-only on an open request (%s)', async (url) => {
      distributionProductConfig.feedbackUrl = url;
      renderFeedbackPopover();
      act(() => openFeedbackPopover());
      const message = await screen.findByLabelText('Message');
      expect(screen.queryByLabelText('Email')).toBeNull();
      expect(screen.queryByRole('checkbox')).toBeNull();
      fireEvent.change(message, { target: { value: 'Synthetic issue on restart' } });
      await userEvent.setup().click(screen.getByRole('button', { name: 'Copy message' }));
      expect(ipcMocks.writeClipboardText).toHaveBeenCalledWith('Synthetic issue on restart');
      expect(ipcMocks.submit).not.toHaveBeenCalled();
    },
  );

  test('copies only reviewed text when intake is disabled and never claims delivery', async () => {
    const user = userEvent.setup();
    const copy = ipcMocks.writeClipboardText.mockResolvedValue(undefined);
    renderFeedbackPopover();
    await user.click(screen.getByRole('button', { name: 'Feedback' }));
    expect(await screen.findByText(/Nothing is sent from this app/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Feedback' })).toHaveAttribute('data-help-title', 'Open feedback');
    expect(screen.getByRole('button', { name: 'Feedback' })).toHaveAttribute(
      'data-help-description', 'Copy your message and review it before sharing. Nothing is sent from this app.',
    );
    expect(screen.getByText('Write feedback')).toBeVisible();
    expect(screen.queryByText(/send feedback/i)).toBeNull();
    expect(screen.queryByLabelText('Email')).toBeNull();
    await user.type(screen.getByLabelText('Message'), 'Export failed at https://example.test/report for other@example.test');
    await user.click(screen.getByRole('button', { name: 'Copy message' }));
    expect(copy).toHaveBeenCalledWith('Export failed at [URL] for [EMAIL]');
    expect(await screen.findByText(/Nothing has been sent/)).toBeVisible();
    expect(ipcMocks.submit).not.toHaveBeenCalled();
  });

  test('keeps the message available after clipboard failure without exposing transport details', async () => {
    const user = userEvent.setup();
    ipcMocks.writeClipboardText.mockRejectedValueOnce(new Error('synthetic clipboard detail'));
    renderFeedbackPopover();
    await user.click(screen.getByRole('button', { name: 'Feedback' }));
    await user.type(await screen.findByLabelText('Message'), 'Export button is missing');
    await user.click(screen.getByRole('button', { name: 'Copy message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Select and copy your message manually.');
    expect(screen.getByLabelText('Message')).toHaveValue('Export button is missing');
    expect(screen.queryByText(/synthetic clipboard detail/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Copy message' }));
    expect(await screen.findByText(/Nothing has been sent/)).toBeVisible();
    expect(ipcMocks.writeClipboardText).toHaveBeenCalledTimes(2);
    expect(ipcMocks.submit).not.toHaveBeenCalled();
  });

});
