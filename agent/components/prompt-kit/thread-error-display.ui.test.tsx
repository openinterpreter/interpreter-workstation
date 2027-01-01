import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';

import { ThreadErrorDisplay, ThreadErrorWithLayout } from './thread-error-display';
import { resources } from '../../../shared/locales';
import { RETIRED_MODEL_MESSAGE, RETIRED_PROXY_HOST } from '../../../shared/retiredModels';
import { SETTINGS_SECTION_TO_TAB } from '../../../shared/settingsCatalog';
import { openFeedbackPopover } from '../../../src/utils/feedback';

vi.mock('../../../src/utils/feedback', () => ({
  openFeedbackPopover: vi.fn(),
}));

describe('ThreadErrorDisplay', () => {
  test('renders report bug, retry, and history-preserving new chat in action order', () => {
    const onRetry = vi.fn();
    const onNewChatWithHistory = vi.fn();

    render(
      <ThreadErrorWithLayout
        rawError="stream disconnected before completion"
        recovery={{ kind: 'retry', run: onRetry }}
        onStartNewChatWithHistory={onNewChatWithHistory}
      />,
    );

    const buttons = screen.getAllByRole('button').map((button) => button.textContent);
    expect(buttons).toEqual(['Report Bug', 'Retry', 'New Chat (with history)']);
    expect(screen.queryByRole('button', { name: 'Start new chat' })).not.toBeInTheDocument();

    const retryButton = screen.getByRole('button', { name: 'Retry' });
    expect(retryButton).toHaveAttribute('title', 'Send the original unsent message and its attachments.');
    fireEvent.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);

    const newChatButton = screen.getByRole('button', { name: 'New Chat (with history)' });
    expect(newChatButton).toHaveAttribute('title', 'Start a fresh chat and preserve history.');
    fireEvent.click(newChatButton);
    expect(onNewChatWithHistory).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['hosted', '[not_enough_tokens]'],
    ['api', '[not_enough_tokens]'],
    ['api', resources.es.translation['errors.turn.hostedOverloaded']],
    ['api', resources.ja.translation['errors.turn.insufficientTokens']],
    ['api', 'Unauthorized: [not_enough_tokens]'],
    ['api', `Error: ${RETIRED_MODEL_MESSAGE}`],
    ['hosted', 'Account is not active due to billing'],
    ['interpreter', 'Unauthorized'],
    ['builtin:hosted', 'Service unavailable'],
    ['__app:hosted', 'Rate limit'],
    ['api', "Some Interpreter hosted models are temporarily unavailable. We're working on this."],
  ])('a saved %s error opens Models without checkout or login (%s)', (providerLabel, rawError) => {
    const openSettings = vi.fn();
    const retry = vi.fn();
    const copyHistory = vi.fn();
    render(
      <ThreadErrorWithLayout
        rawError={rawError}
        providerLabel={providerLabel}
        openSettings={openSettings}
        recovery={{ kind: 'retry', run: retry }}
        onStartNewChatWithHistory={copyHistory}
      />,
    );
    expect(screen.getByText(/Choose a provider in Settings > Models/)).toBeInTheDocument();
    expect(screen.queryByText(/upgrade|checkout|sign in|billing/i)).not.toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Models' }));
    expect(openSettings).toHaveBeenCalledTimes(1);
    expect(SETTINGS_SECTION_TO_TAB[openSettings.mock.calls[0]![1]]).toBe('models');
    expect(retry).not.toHaveBeenCalled();
    expect(copyHistory).not.toHaveBeenCalled();
  });

  test('a renamed retired endpoint cannot retry or copy history under an API label', () => {
    const openSettings = vi.fn();
    render(<ThreadErrorWithLayout rawError="Unauthorized" providerLabel="api"
      requestEndpointBaseUrl={`https://${RETIRED_PROXY_HOST}/v0/openrouter`}
      recovery={{ kind: 'retry', run: vi.fn() }} onStartNewChatWithHistory={vi.fn()} openSettings={openSettings} />);
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Models']);
  });

  test('external OAuth still offers sign-in and the Advanced Models route', () => {
    const openSettings = vi.fn();
    render(<ThreadErrorWithLayout rawError={{ status: 401 }} providerLabel="openai-oauth"
      openSettings={openSettings} recovery={{ kind: 'retry', run: vi.fn() }} />);
    expect(screen.getByText(/Sign in with ChatGPT again/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Setup Provider' }));
    expect(openSettings).toHaveBeenCalledWith(undefined, 'models');
  });

  test('a general Advanced Settings action still has no section override', () => {
    const openSettings = vi.fn();
    render(<ThreadErrorWithLayout rawError="Ollama is not running" openSettings={openSettings} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    expect(openSettings).toHaveBeenCalledWith();
  });

  test('a normal API authentication failure keeps provider guidance and bug reporting', () => {
    render(<ThreadErrorWithLayout rawError="Unauthorized" providerLabel="api"
      requestEndpointBaseUrl="https://custom.example.test/v0/openrouter" openSettings={vi.fn()} />);
    expect(screen.getByText('Check your provider credentials in Settings > Models.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Report Bug' })).toBeVisible();
    expect(screen.queryByText(/hosted models|checkout|sign in/i)).toBeNull();
  });

  test('report bug is primary and opens the feedback popover', () => {
    render(
      <ThreadErrorDisplay
        title="Request failed"
        message="Something broke."
      />,
    );

    const reportBugButton = screen.getByRole('button', { name: 'Report Bug' });
    expect(reportBugButton).toHaveAttribute('title', 'Open feedback to describe the problem.');
    expect(reportBugButton).toHaveAttribute('data-help-description', 'Open feedback to describe the problem.');
    expect(reportBugButton.className).toContain('bg-[var(--brand-accent)]');

    fireEvent.click(reportBugButton);
    expect(openFeedbackPopover).toHaveBeenCalledTimes(1);
  });

  test('renders Groq model missing guidance without Ollama copy', () => {
    render(
      <ThreadErrorWithLayout
        rawError="unexpected status 404 Not Found: The model `moonshotai/kimi-k2-instruct-0905` does not exist or you do not have access to it., url: , cf-ray: 9f5327a90e2ad92d-LIS, request id: req_01kqk3w250ff4r4vmdy8w36ky7"
        requestEndpointBaseUrl="https://api.groq.com/openai/v1"
        providerLabel="groq"
      />,
    );

    expect(screen.getByText('Invalid Groq model ID')).toBeInTheDocument();
    expect(screen.getByText('Check the model ID in Settings > Models for your Groq profile.')).toBeInTheDocument();
    expect(screen.queryByText(/Ollama/i)).not.toBeInTheDocument();
  });
});
