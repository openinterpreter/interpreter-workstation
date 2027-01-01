import { useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';

import { LowerLeftNoticeProvider } from '../../../contexts/LowerLeftNoticesContext';
import { ToastProvider } from '../../../contexts/ToastContext';
import { LowerLeftNoticeViewport } from '../../LowerLeftNoticeViewport';
import { SimpleFeedbackSettings } from '../../simple/SimpleFeedbackSettings';
import { AppToast } from '../../ui/AppToast';
import { OnboardingProvider } from '../OnboardingContext';
import { OnboardingFeedbackToast } from '../OnboardingFeedbackToast';
import { distributionProductConfig } from '../../../../shared/productConfig';
import { PUBLIC_FEEDBACK_URL } from '../../../../shared/publicFeedback';
import { ThreadErrorDisplay } from '../../../../agent/components/prompt-kit/thread-error-display';
import { FeedbackScreen } from './FeedbackScreen';

const mocks = vi.hoisted(() => ({ submit: vi.fn(), copy: vi.fn(), opened: vi.fn() }));
vi.mock('@/ipc', () => ({
  getRuntimeSystemInfo: () => ({ platform: 'linux' }),
  getDesktopFeedback: () => ({ send: mocks.submit }),
  writeClipboardText: mocks.copy,
}));
vi.mock('../../../utils/telemetry', () => ({
  trackFeedbackOpened: mocks.opened,
  trackFeedbackSubmitted: vi.fn(),
}));
vi.mock('../../../utils/userVisibleErrorLog', () => ({ logUserVisibleError: vi.fn() }));

function HiddenFeedback() {
  const [requested, setRequested] = useState(false);
  return (
    <LowerLeftNoticeProvider>
      <ToastProvider>
        <OnboardingProvider totalSteps={1}>
          <FeedbackScreen name="Example" onComplete={vi.fn()} />
        </OnboardingProvider>
        <ThreadErrorDisplay title="Synthetic failure" message="Never include this error detail" />
        <AppToast message="Synthetic error" variant="error" onDismiss={vi.fn()} />
        <SimpleFeedbackSettings visible={false} onVisibilityChange={vi.fn()} onLeaveFeedback={() => setRequested(true)} />
        <OnboardingFeedbackToast visible={false} openRequested={requested} onClose={() => setRequested(false)} />
        <LowerLeftNoticeViewport leftSidebarOpen={false} leftSidebarWidth={260} />
      </ToastProvider>
    </LowerLeftNoticeProvider>
  );
}

test('onboarding, chat errors, error notices and hidden Simple settings open one copy-only form and restore visibility on close', async () => {
  const user = userEvent.setup();
  render(<HiddenFeedback />);
  expect(screen.getByText('Copy your message and review it before sharing. Nothing is sent from this app.')).toBeVisible();
  expect(screen.queryByText(/within 24 hours|send feedback/i)).toBeNull();
  for (const name of ['Open feedback', 'Report bug', 'Report Bug', 'Leave Feedback']) {
    expect(screen.queryByRole('button', { name: 'Feedback' })).toBeNull();
    await user.click(screen.getByRole('button', { name }));
    expect(await screen.findByLabelText('Message')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Copy message' })).toBeVisible();
    expect(screen.queryByLabelText('Email')).toBeNull();
    expect(screen.queryByLabelText('Report passcode')).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Feedback' })).toBeNull());
  }
  expect(mocks.opened).not.toHaveBeenCalled();
  expect(mocks.submit).not.toHaveBeenCalled();
  expect(mocks.copy).not.toHaveBeenCalled();
});

test('an enabled report opens blank from a chat error without copying its detail or sending', async () => {
  const { id, publicFeedbackUrl } = distributionProductConfig;
  try {
    Object.assign(distributionProductConfig, { id: 'official', publicFeedbackUrl: PUBLIC_FEEDBACK_URL });
    const user = userEvent.setup();
    render(<HiddenFeedback />);
    expect(screen.queryByText(/Nothing is sent from this app/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Report Bug' }));
    expect(await screen.findByLabelText('Message')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Review' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Send Feedback' })).toBeNull();
    await user.keyboard('{Escape}');
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(mocks.opened).not.toHaveBeenCalled();
  } finally {
    Object.assign(distributionProductConfig, { id, publicFeedbackUrl });
  }
});
