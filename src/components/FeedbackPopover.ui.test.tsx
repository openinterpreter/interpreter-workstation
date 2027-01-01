import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { LowerLeftNoticeProvider, useLowerLeftNotices } from '../contexts/LowerLeftNoticesContext';
import { ToastProvider } from '../contexts/ToastContext';
import { FeedbackPopover } from './FeedbackPopover';
import { useState } from 'react';
import { openFeedbackPopover } from '../utils/feedback';
import { sendPublicFeedback } from '../../electron/ipc/publicFeedback';
import official from '../../distribution/product.official.json';
import { APP_VERSION } from '../../shared/version';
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
  runtime: vi.fn(),
  send: vi.fn(),
  writeClipboardText: vi.fn(),
}));

const telemetryMocks = vi.hoisted(() => ({
  trackFeedbackOpened: vi.fn(),
  trackFeedbackSubmitted: vi.fn(),
}));

vi.mock('@/ipc', () => ({
  getRuntimeSystemInfo: ipcMocks.getRuntimeSystemInfo,
  getDesktopFeedback: () => ({ runtime: ipcMocks.runtime, send: ipcMocks.send }),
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
  const previousId = distributionProductConfig.id;
  beforeEach(() => {
    distributionProductConfig.id = 'official';
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn());
    distributionProductConfig.publicFeedbackUrl = '';
  });

  const previous = distributionProductConfig.publicFeedbackUrl;
  afterEach(() => {
    distributionProductConfig.id = previousId;
    distributionProductConfig.publicFeedbackUrl = previous;
    const attempts = vi.mocked(fetch).mock.calls.length;
    vi.unstubAllGlobals();
    expect(attempts).toBe(0);
    expect(ipcMocks.send).not.toHaveBeenCalled();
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
      distributionProductConfig.publicFeedbackUrl = url;
      renderFeedbackPopover();
      act(() => openFeedbackPopover());
      const message = await screen.findByLabelText('Message');
      expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
      expect(screen.queryByLabelText('Email')).toBeNull();
      expect(screen.queryByRole('checkbox')).toBeNull();
      fireEvent.change(message, { target: { value: 'Synthetic issue on restart' } });
      await userEvent.setup().click(screen.getByRole('button', { name: 'Copy message' }));
      expect(ipcMocks.writeClipboardText).toHaveBeenCalledWith('Synthetic issue on restart');
      expect(ipcMocks.send).not.toHaveBeenCalled();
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
    expect(ipcMocks.send).not.toHaveBeenCalled();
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
    expect(ipcMocks.send).not.toHaveBeenCalled();
  });

});

describe('reviewed desktop feedback', () => {
  const original = { id: distributionProductConfig.id, publicFeedbackUrl: distributionProductConfig.publicFeedbackUrl };
  const runtime = { platform: 'darwin', arch: 'arm64', version: APP_VERSION };
  const post = vi.fn();
  const button = (name: string) => screen.getByRole('button', { name });
  const draft = 'Synthetic failure 日本語 at https://example.invalid for person@example.invalid\npassword=example';
  const receipt = () => Response.json({ success: true, id: 'a'.repeat(32) }, { status: 201 });

  beforeEach(() => {
    Object.assign(distributionProductConfig, {
      id: official.distribution.id, publicFeedbackUrl: official.distribution.publicFeedbackUrl,
    });
    vi.stubGlobal('fetch', post);
    ipcMocks.runtime.mockResolvedValue(runtime);
    ipcMocks.send.mockImplementation((body, confirmed) => sendPublicFeedback(runtime, body, confirmed));
    renderFeedbackPopover();
    act(() => openFeedbackPopover());
  });

  afterEach(() => {
    Object.assign(distributionProductConfig, original);
    vi.unstubAllGlobals();
    expect(telemetryMocks.trackFeedbackOpened).not.toHaveBeenCalled();
    expect(telemetryMocks.trackFeedbackSubmitted).not.toHaveBeenCalled();
  });

  test.each(['mouse', 'keyboard'])('only deliberate Send posts the exact preview once by %s', async input => {
    const user = userEvent.setup();
    const field = await screen.findByLabelText('Message');
    expect(field).toHaveValue('');
    expect(screen.queryByLabelText(/email|passcode/i)).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.change(field, { target: { value: draft } });
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(ipcMocks.runtime).not.toHaveBeenCalled();
    await user.click(button('Review'));
    const send = await screen.findByRole('button', { name: 'Send Feedback' });
    const preview = document.querySelector('pre')!.textContent;
    expect(document.querySelector('pre')).toHaveFocus();
    fireEvent.click(send, { detail: 2 });
    expect(JSON.parse(preview!)).toEqual({
      origin: 'workstation', ...runtime, message: 'Synthetic failure 日本語 at [URL] for [EMAIL]\n[REDACTED]',
    });
    expect(screen.getByText('https://www.openinterpreter.com/v0/feedback/public')).toBeVisible();
    expect(screen.getByText(/90 days.*one more day.*7 more days.*IP address.*30 days/)).toBeVisible();
    expect(ipcMocks.send).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    let finish!: (response: Response) => void;
    post.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    if (input === 'keyboard') {
      send.focus();
      await user.keyboard('{Enter}');
    } else await user.click(send);
    fireEvent.click(send);
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0][1].body).toBe(preview);
    expect(ipcMocks.send).toHaveBeenCalledExactlyOnceWith(preview, true);
    expect(ipcMocks.writeClipboardText).not.toHaveBeenCalled();
    finish(receipt());
    expect(await screen.findByRole('status')).toHaveTextContent('Feedback sent!');
    expect(screen.queryByRole('button', { name: 'Send Feedback' })).toBeNull();
  });

  test('copy is local, edits invalidate review, and closing discards the draft', async () => {
    const user = userEvent.setup();
    fireEvent.change(await screen.findByLabelText('Message'), { target: { value: draft } });
    await user.click(button('Copy message'));
    expect(ipcMocks.writeClipboardText).toHaveBeenCalledOnce();
    expect(ipcMocks.runtime).not.toHaveBeenCalled();
    await user.click(button('Review'));
    await user.click(button('Edit'));
    expect(screen.getByLabelText('Message')).toHaveValue(draft);
    expect(screen.queryByRole('button', { name: 'Send Feedback' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Edited text only' } });
    await user.click(button('Review'));
    expect(JSON.parse(document.querySelector('pre')!.textContent!).message).toBe('Edited text only');
    await user.keyboard('{Escape}');
    await user.click(button('Feedback'));
    expect(await screen.findByLabelText('Message')).toHaveValue('');
    expect(post).not.toHaveBeenCalled();
    expect(ipcMocks.send).not.toHaveBeenCalled();
  });

  test('a delayed runtime read cannot restore a closed preview or send on reopening', async () => {
    const user = userEvent.setup();
    let finish!: (value: typeof runtime) => void;
    ipcMocks.runtime.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.change(await screen.findByLabelText('Message'), { target: { value: draft } });
    await user.click(button('Review'));
    await user.click(button('Close'));
    await user.click(button('Feedback'));
    await act(async () => finish(runtime));
    expect(await screen.findByLabelText('Message')).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Send Feedback' })).toBeNull();
    expect(ipcMocks.send).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  test('checks the masked message, preserves drafts and never displays raw errors', async () => {
    const user = userEvent.setup();
    const field = await screen.findByLabelText('Message');
    for (const value of ['', 'somebody@example.invalid', '😀'.repeat(9), '界'.repeat(2731)]) {
      fireEvent.change(field, { target: { value } });
      await user.click(button('Review'));
      expect(await screen.findByRole('alert')).toHaveTextContent('8,192');
    }
    expect(ipcMocks.runtime).not.toHaveBeenCalled();
    ipcMocks.runtime.mockRejectedValueOnce(new Error('synthetic detail'));
    fireEvent.change(field, { target: { value: draft } });
    await user.click(button('Review'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Reopen Feedback');
    expect(field).toHaveValue(draft);
    await user.click(button('Review'));
    for (const [status, warning] of [[429, 'Wait a minute'], [403, 'Failed to send'], [201, 'duplicate']] as const) {
      post.mockResolvedValueOnce(new Response('synthetic detail', { status }));
      await user.click(button('Send Feedback'));
      expect(await screen.findByRole('alert')).toHaveTextContent(warning);
      expect(screen.queryByText(/synthetic detail/)).toBeNull();
    }
    expect(post).toHaveBeenCalledTimes(3);
    await user.click(button('Edit'));
    expect(screen.getByLabelText('Message')).toHaveValue(draft);
  });
});
