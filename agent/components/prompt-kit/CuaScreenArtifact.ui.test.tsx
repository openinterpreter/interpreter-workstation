import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ComputerUseArtifactData } from '../../../shared/types/computerUseArtifact';
import { CuaScreenArtifact } from './CuaScreenArtifact';

const ipcMocks = vi.hoisted(() => ({
  getFileUrl: vi.fn(async (filePath: string) => `http://127.0.0.1:5177/api/files/${encodeURIComponent(filePath)}?raw=true`),
}));

vi.mock('@/ipc', () => ({
  getFileUrl: ipcMocks.getFileUrl,
}));

function makeArtifact(overrides?: Partial<ComputerUseArtifactData>): ComputerUseArtifactData {
  return {
    id: 'cua-test-1',
    appName: 'Calculator',
    windowTitle: 'Calculator',
    latestScreenshotPath: '/tmp/calc.jpg',
    activeStepIndex: 1,
    steps: [
      {
        toolCallId: 'step-1',
        toolName: 'get_app_state',
        appName: 'Calculator',
        windowTitle: 'Calculator',
        actionLabel: 'Inspected Calculator',
        status: 'complete',
        screenshotPath: '/tmp/calc.jpg',
      },
      {
        toolCallId: 'step-2',
        toolName: 'click',
        appName: 'Calculator',
        windowTitle: 'Calculator',
        actionLabel: 'Clicked (80, 190)',
        status: 'complete',
        screenshotPath: '/tmp/calc.jpg',
      },
    ],
    ...overrides,
  };
}

describe('CuaScreenArtifact', () => {
  beforeEach(() => {
    ipcMocks.getFileUrl.mockClear();
  });

  afterEach(() => {
    delete (window as { windowingAPI?: unknown }).windowingAPI;
  });

  test('renders app header, step count, resolved screenshot image, and opens Right Sidebar on click', async () => {
    const openComputerUse = vi.fn();
    (window as { windowingAPI?: { openComputerUse: typeof openComputerUse } }).windowingAPI = {
      openComputerUse,
    };

    const artifact = makeArtifact();
    render(<CuaScreenArtifact artifact={artifact} />);

    expect(screen.getByTestId('cua-screen-artifact')).toBeTruthy();
    expect(screen.getByText('Calculator')).toBeTruthy();
    expect(screen.getByText('2 steps')).toBeTruthy();

    await waitFor(() => {
      const img = screen.getByAltText('Calculator screen') as HTMLImageElement;
      expect(img.src).toContain('/api/files/');
    });

    expect(screen.getByLabelText('Clicked (80, 190)')).toBeTruthy();

    fireEvent.click(screen.getByTestId('cua-screen-artifact'));
    expect(openComputerUse).toHaveBeenCalledTimes(1);
    expect(openComputerUse).toHaveBeenCalledWith(artifact);
  });

  test('renders loading state before screenshot arrives and error message on failure', () => {
    const loadingArtifact = makeArtifact({
      latestScreenshotPath: undefined,
      latestScreenshotDataUrl: undefined,
      activeStepIndex: 0,
      steps: [
        {
          toolCallId: 'step-load',
          toolName: 'get_app_state',
          appName: 'Safari',
          actionLabel: 'Inspecting Safari',
          status: 'loading',
        },
      ],
    });

    const { rerender } = render(<CuaScreenArtifact artifact={loadingArtifact} />);
    expect(screen.getByLabelText('In progress')).toBeTruthy();
    expect(screen.getAllByText('Inspecting Safari').length).toBeGreaterThanOrEqual(1);

    const errorArtifact = makeArtifact({
      latestScreenshotPath: undefined,
      latestScreenshotDataUrl: undefined,
      activeStepIndex: 0,
      steps: [
        {
          toolCallId: 'step-err',
          toolName: 'get_app_state',
          appName: 'Safari',
          actionLabel: 'Inspected Safari',
          status: 'error',
          errorMessage: 'Screen Recording permission is required.',
        },
      ],
    });

    const openSettings = vi.fn();
    (window as { windowingAPI?: { openSettings: typeof openSettings } }).windowingAPI = {
      openSettings,
    };

    rerender(<CuaScreenArtifact artifact={errorArtifact} />);
    expect(screen.getByText('Computer Use permissions needed')).toBeTruthy();
    expect(screen.getByText('Screen Recording permission is required.')).toBeTruthy();

    fireEvent.click(screen.getByTestId('cua-open-permissions-settings'));
    expect(openSettings).toHaveBeenCalledTimes(1);
    expect(openSettings).toHaveBeenCalledWith('runtimePermissions');
  });
});
