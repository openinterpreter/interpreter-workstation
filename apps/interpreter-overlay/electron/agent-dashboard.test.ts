import { describe, expect, test } from 'bun:test';
import type { AgentWindowBindingSnapshot } from '../../../server/agentTabManager';
import { buildOverlayRunningAgents, sanitizeOverlayDashboardText } from './agent-dashboard';

function binding(overrides: Partial<AgentWindowBindingSnapshot> = {}): AgentWindowBindingSnapshot {
  return {
    agentId: 'agent-1',
    threadId: 'thread-1',
    windowSessionKey: 'window-1',
    workspacePath: '/workspace',
    activity: {
      label: 'Reading form',
      isRunning: true,
      messageCount: 4,
      unreadCount: 1,
      lastMessagePreview: 'Checking fields',
      updatedAt: '2026-06-21T10:00:00.000Z',
    },
    ...overrides,
  };
}

describe('buildOverlayRunningAgents', () => {
  test('projects only safe running-agent dashboard fields', () => {
    const agents = buildOverlayRunningAgents([
      binding(),
      binding({
        agentId: 'agent-idle',
        activity: {
          label: 'Idle agent',
          isRunning: false,
          messageCount: 1,
          unreadCount: 0,
          lastMessagePreview: 'Done',
          updatedAt: '2026-06-21T09:00:00.000Z',
        },
      }),
    ]);

    expect(agents).toEqual([{
      agentId: 'agent-1',
      threadId: 'thread-1',
      windowSessionKey: 'window-1',
      workspacePath: '/workspace',
      label: 'Reading form',
      latestAction: 'Checking fields',
      unreadCount: 1,
      updatedAt: '2026-06-21T10:00:00.000Z',
    }]);
    expect(JSON.stringify(agents)).not.toContain('callerToken');
    expect(JSON.stringify(agents)).not.toContain('systemPrompt');
  });

  test('sorts newest running agents first and falls back to the agent id label', () => {
    const agents = buildOverlayRunningAgents([
      binding({
        agentId: 'agent-old',
        activity: {
          label: '',
          isRunning: true,
          messageCount: 1,
          unreadCount: 0,
          lastMessagePreview: '',
          updatedAt: '2026-06-21T09:00:00.000Z',
        },
      }),
      binding({
        agentId: 'agent-new',
        activity: {
          label: 'Writing tests',
          isRunning: true,
          messageCount: 2,
          unreadCount: 0,
          lastMessagePreview: 'Running vitest',
          updatedAt: '2026-06-21T11:00:00.000Z',
        },
      }),
    ]);

    expect(agents.map((agent) => agent.agentId)).toEqual(['agent-new', 'agent-old']);
    expect(agents[1]?.label).toBe('agent-old');
    expect(agents[1]?.latestAction).toBeNull();
  });

  test('strips internal overlay XML and region markdown mentions from labels and previews', () => {
    expect(
      sanitizeOverlayDashboardText(
        '<overlay_whole_computer_state>\n<current_app>Calculator</current_app>\n</overlay_whole_computer_state>\n@[Target region](<C:\\Users\\demo\\capture.png>) Summarize these notes',
      ),
    ).toBe('Summarize these notes');

    const agents = buildOverlayRunningAgents([
      binding({
        agentId: 'agent-overlay',
        activity: {
          label: '<overlay_whole_computer_state>\n<current_cursor',
          isRunning: true,
          messageCount: 1,
          unreadCount: 0,
          lastMessagePreview: '@[Target region](<C:\\tmp\\shot.png>) Summarize priorities',
          updatedAt: '2026-06-21T12:00:00.000Z',
        },
      }),
    ]);

    expect(agents[0]?.label).toBe('Summarize priorities');
    expect(agents[0]?.latestAction).toBe('Summarize priorities');
  });

  test('drops empty generic New Agent placeholders and falls back to preview when present', () => {
    const agents = buildOverlayRunningAgents([
      binding({
        agentId: 'agent-placeholder',
        activity: {
          label: 'New Agent',
          isRunning: true,
          messageCount: 0,
          unreadCount: 0,
          lastMessagePreview: '',
          updatedAt: '2026-06-21T12:00:00.000Z',
        },
      }),
      binding({
        agentId: 'agent-named-by-preview',
        activity: {
          label: 'New Agent',
          isRunning: true,
          messageCount: 1,
          unreadCount: 0,
          lastMessagePreview: 'Checking invoice totals',
          updatedAt: '2026-06-21T12:01:00.000Z',
        },
      }),
    ]);

    expect(agents.map((item) => item.agentId)).toEqual(['agent-named-by-preview']);
    expect(agents[0]?.label).toBe('Checking invoice totals');
  });
});
