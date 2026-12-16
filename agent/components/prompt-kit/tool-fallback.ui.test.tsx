import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ToolCallInfo } from '../../../src/hooks/use-chat';

vi.mock('../../../src/ipc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/ipc')>();
  return {
    ...actual,
    files: {
      ...actual.files,
      getStats: vi.fn(async () => ({ size: 0, isDirectory: true, exists: true })),
    },
    approvals: {
      get: vi.fn(async () => ({ approvals: [] })),
      onListChanged: vi.fn(() => () => {}),
      respond: vi.fn(async () => ({})),
    },
    getRuntimeSystemInfo: () => ({ platform: 'darwin', arch: 'arm64' }),
  };
});

import { AUTO_COLLAPSE_DELAY_MS, ToolCallGroup } from './tool-fallback';

describe('ToolCallGroup streaming and folding behavior', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('opens during turnStreaming, uses positive durationMs fallback, and folds on completion', () => {
    const runningCalls: ToolCallInfo[] = [
      {
        id: 'cmd-1',
        type: 'commandExecution',
        label: 'Inspecting project',
        state: 'loading',
        item: {
          id: 'cmd-1',
          type: 'commandExecution',
          pluginId: null,
          scriptPath: null,
          source: 'agent',
          command: 'pwd',
          cwd: '/tmp',
          processId: null,
          status: 'inProgress',
          commandActions: [],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      },
    ];

    const { container, rerender } = render(
      <ToolCallGroup toolCalls={runningCalls} turnStreaming={true} />,
    );

    const groupEl = container.querySelector('.oa-activity-group');
    expect(groupEl).toBeTruthy();
    expect(groupEl?.getAttribute('data-open')).toBe('true');

    const syncTimestamp = 1_700_000_000_000;
    const completedCalls: ToolCallInfo[] = [1, 2, 3, 4].map((n) => ({
      id: `cmd-${n}`,
      type: 'commandExecution' as const,
      label: `Step ${n}`,
      state: 'complete' as const,
      startedAt: syncTimestamp,
      completedAt: syncTimestamp,
      item: {
        id: `cmd-${n}`,
        type: 'commandExecution' as const,
        pluginId: null,
        scriptPath: null,
        source: 'agent' as const,
        command: `echo step-${n}`,
        cwd: '/tmp',
        processId: null,
        status: 'completed' as const,
        commandActions: [],
        aggregatedOutput: 'ok',
        exitCode: 0,
        durationMs: 1000,
      },
    }));

    rerender(<ToolCallGroup toolCalls={completedCalls} turnStreaming={false} />);

    // Should sum durationMs (4s) instead of reporting "Worked for less than a second"
    const titleEl = container.querySelector('.oa-activity-title');
    expect(titleEl?.getAttribute('aria-label')).toBe('Worked for 4 seconds');
    expect(container.querySelector('.oa-activity-group')?.getAttribute('data-open')).toBe('true');

    act(() => {
      vi.advanceTimersByTime(AUTO_COLLAPSE_DELAY_MS + 50);
    });

    expect(container.querySelector('.oa-activity-group')?.getAttribute('data-open')).toBe('false');
  });
});
