import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';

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

const intake = vi.hoisted(() => ({ enabled: true }));
vi.mock('../../shared/feedback', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../shared/feedback')>(),
  get PUBLIC_FEEDBACK_URL() {
    return intake.enabled ? 'https://example.test/v0/feedback/public' : '';
  },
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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

async function submitMeaningfulFeedback(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Feedback' }));
  await user.clear(await screen.findByLabelText('Email'));
  await user.type(screen.getByLabelText('Email'), 'tester@example.com');
  await user.type(screen.getByLabelText('Message'), 'Feedback submission should show visible toast progress.');
  await user.click(screen.getByRole('button', { name: 'Send Feedback' }));
}

describe('FeedbackPopover', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    intake.enabled = true;
    distributionProductConfig.feedbackUrl = '';
  });

  test('closes the popover after submit and keeps success visible in the toast', async () => {
    const user = userEvent.setup();
    const deferred = createDeferred<{ success: boolean; id: string }>();
    ipcMocks.submit.mockReturnValue(deferred.promise);

    renderFeedbackPopover();

    await submitMeaningfulFeedback(user);

    expect(await screen.findByText('Sending feedback...')).toBeVisible();
    expect(ipcMocks.submit).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Message')).toBeDisabled();

    await act(async () => {
      deferred.resolve({ success: true, id: 'a'.repeat(32) });
    });

    expect(await screen.findByText(`Feedback sent! Report ID: ${'a'.repeat(32)}`)).toBeVisible();
    expect(screen.queryByText('Sending feedback...')).not.toBeInTheDocument();
  });

  test('keeps the draft on failure and lets the user retry without retyping', async () => {
    const user = userEvent.setup();
    const deferred = createDeferred<{ success: boolean; error: string }>();
    ipcMocks.submit.mockReturnValue(deferred.promise);

    renderFeedbackPopover();

    await submitMeaningfulFeedback(user);
    expect(await screen.findByText('Sending feedback...')).toBeVisible();
    expect(screen.getByLabelText('Message')).toBeDisabled();

    await act(async () => {
      deferred.resolve({ success: false, error: 'rateLimited' });
    });

    expect(await screen.findByRole('alert')).toHaveTextContent('Too many requests');
    expect(screen.queryByText('Sending feedback...')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Message')).toHaveValue('Feedback submission should show visible toast progress.');
    const submit = ipcMocks.submit;
    submit.mockResolvedValue({ success: true, id: 'a'.repeat(32) });
    await user.click(screen.getByRole('button', { name: 'Send Feedback' }));
    expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
    await waitFor(() => expect(screen.queryByLabelText('Message')).not.toBeInTheDocument());
  });

  test('does not show a sending toast when validation blocks submission', async () => {
    const user = userEvent.setup();

    renderFeedbackPopover();

    await user.click(screen.getByRole('button', { name: 'Feedback' }));
    await user.type(await screen.findByLabelText('Message'), 'abcd');
    await user.click(screen.getByRole('button', { name: 'Send Feedback' }));

    expect(await screen.findByText('Please add more details')).toBeVisible();
    expect(screen.queryByText('Sending feedback...')).not.toBeInTheDocument();
    expect(ipcMocks.submit).not.toHaveBeenCalled();
  });

  test('tabs from the email field to the message field inside the popover form', async () => {
    const user = userEvent.setup();

    renderFeedbackPopover();

    await user.click(screen.getByRole('button', { name: 'Feedback' }));
    const emailInput = await screen.findByLabelText('Email');
    const messageInput = screen.getByLabelText('Message');

    await user.click(emailInput);
    expect(emailInput).toHaveFocus();

    await user.tab();

    expect(messageInput).toHaveFocus();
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
    expect(telemetryMocks.trackFeedbackOpened).toHaveBeenCalledTimes(1);

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Feedback' })).not.toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Leave Feedback' }));
    expect(await screen.findByLabelText('Message')).toBeVisible();
    expect(telemetryMocks.trackFeedbackOpened).toHaveBeenCalledTimes(2);
  });

  test('keeps the existing event-based Advanced feedback action', async () => {
    renderFeedbackPopover();
    act(() => openFeedbackPopover());
    expect(await screen.findByLabelText('Message')).toBeVisible();
    expect(telemetryMocks.trackFeedbackOpened).toHaveBeenCalledOnce();
  });

  test('copies only reviewed text when intake is disabled and never claims delivery', async () => {
    intake.enabled = false;
    const user = userEvent.setup();
    const copy = ipcMocks.writeClipboardText.mockResolvedValue(undefined);
    renderFeedbackPopover();
    await user.click(screen.getByRole('button', { name: 'Feedback' }));
    expect(await screen.findByText(/In-app sending is unavailable/)).toBeVisible();
    expect(screen.queryByLabelText('Email')).toBeNull();
    await user.type(screen.getByLabelText('Message'), 'Export failed at https://example.test/report');
    await user.click(screen.getByRole('button', { name: 'Copy message' }));
    expect(copy).toHaveBeenCalledWith('Export failed at [URL]');
    expect(await screen.findByText(/Nothing has been sent/)).toBeVisible();
    expect(ipcMocks.submit).not.toHaveBeenCalled();
    expect(telemetryMocks.trackFeedbackSubmitted).not.toHaveBeenCalled();
  });

  test('keeps the message available after clipboard failure without exposing transport details', async () => {
    intake.enabled = false;
    const user = userEvent.setup();
    ipcMocks.writeClipboardText.mockRejectedValue(new Error('synthetic clipboard detail'));
    renderFeedbackPopover();
    await user.click(screen.getByRole('button', { name: 'Feedback' }));
    await user.type(await screen.findByLabelText('Message'), 'Export button is missing');
    await user.click(screen.getByRole('button', { name: 'Copy message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Select and copy your message manually.');
    expect(screen.getByLabelText('Message')).toHaveValue('Export button is missing');
    expect(screen.queryByText(/synthetic clipboard detail/)).toBeNull();
    expect(ipcMocks.submit).not.toHaveBeenCalled();
  });

  test('ordinary feedback is text only, even with a protected receiver configured', async () => {
    distributionProductConfig.feedbackUrl = 'https://feedback.example.test/v0/feedback';
    const user = userEvent.setup();
    const submit = ipcMocks.submit;
    submit.mockResolvedValue({ success: true, id: 'a'.repeat(32) });
    renderFeedbackPopover();
    await user.click(screen.getByRole('button', { name: 'Feedback' }));
    expect(await screen.findByLabelText('Email')).toHaveValue('');
    expect(screen.queryByLabelText('Report passcode')).toBeNull();
    expect(screen.queryByLabelText('Attach logs')).toBeNull();
    await user.type(screen.getByLabelText('Message'), 'Export button is missing');
    await user.click(screen.getByRole('button', { name: 'Send Feedback' }));
    expect(submit).toHaveBeenCalledWith({ kind: 'feedback', message: 'Export button is missing' });
  });

  test('protected diagnostics require opt-in and a separate passcode, with logs off by default', async () => {
    distributionProductConfig.feedbackUrl = 'https://feedback.example.test/v0/feedback';
    const user = userEvent.setup();
    const submit = ipcMocks.submit;
    submit.mockRejectedValue(new Error('synthetic transport detail'));
    renderFeedbackPopover();
    await user.click(screen.getByRole('button', { name: 'Feedback' }));
    await user.click(await screen.findByRole('checkbox', { name: 'Send protected diagnostics' }));
    expect(screen.getByRole('checkbox', { name: 'Attach logs' })).not.toBeChecked();
    await user.type(screen.getByLabelText('Email'), 'tester@example.test');
    await user.type(screen.getByLabelText('Message'), 'Export button is missing');
    const field = screen.getByLabelText('Report passcode');
    expect(field).toHaveAttribute('type', 'password');
    await user.click(screen.getByRole('button', { name: 'Send Feedback' }));
    expect(submit).not.toHaveBeenCalled();
    await user.type(field, 'x'.repeat(16));
    await user.click(screen.getByRole('button', { name: 'Send Feedback' }));
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'diagnostics', message: 'Export button is missing', reportPasscode: 'x'.repeat(16), includeLogs: false,
    }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to send feedback');
    expect(screen.queryByText(/synthetic transport detail/)).toBeNull();
    expect(field).toHaveValue('');
    expect(screen.getByLabelText('Message')).toHaveValue('Export button is missing');
    expect(telemetryMocks.trackFeedbackSubmitted).not.toHaveBeenCalled();
  });
});
