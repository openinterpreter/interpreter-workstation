import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/ipc', () => ({
  approvals: {
    get: vi.fn(async () => ({ approvals: [] })),
    onListChanged: () => () => {},
  },
  files: {},
  isAbsolutePath: (p: string) => p.startsWith('/'),
  pathBasename: (p: string) => p.split('/').pop() ?? p,
  pathDirname: (p: string) => p.split('/').slice(0, -1).join('/') || '/',
  pathNormalize: (p: string) => p,
  pathResolve: (...parts: string[]) => parts.join('/'),
}));

import type { ToolCallInfo } from '../../../src/hooks/use-chat';
import { InterfaceArtifactCard } from './InterfaceArtifactCard';
import { buildInterfaceArtifactsForToolCalls } from './interfaceArtifact';
import { ToolCallGroup } from './tool-fallback';

describe('InterfaceArtifactCard & interfaceArtifact parser', () => {
  it('parses interpreter_create_interface and interpreter_open_interface tool calls', () => {
    const toolCalls: ToolCallInfo[] = [
      {
        id: 'tc-create',
        label: 'interpreter_create_interface',
        type: 'mcpToolCall',
        state: 'complete',
        output: JSON.stringify({
          project_path: '/tmp/workspace/.interpreter/interfaces/desktop-gallery',
          name: 'Desktop Gallery',
          slug: 'desktop-gallery',
        }),
        item: {
          id: 'tc-create',
          type: 'mcpToolCall',
          server: 'builtin',
          tool: 'interpreter_create_interface',
          status: 'completed',
          arguments: { name: 'Desktop Gallery' },
          appContext: null,
          mcpAppUi: null,
          pluginId: null,
          readOnlyHint: null,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  project_path: '/tmp/workspace/.interpreter/interfaces/desktop-gallery',
                  name: 'Desktop Gallery',
                  slug: 'desktop-gallery',
                }),
              },
            ],
            structuredContent: null,
            _meta: null,
          },
          error: null,
          durationMs: 120,
        },
      },
      {
        id: 'tc-open',
        label: 'interpreter_open_interface',
        type: 'dynamicToolCall',
        state: 'complete',
        item: {
          id: 'tc-open',
          type: 'dynamicToolCall',
          namespace: null,
          tool: 'interpreter_open_interface',
          status: 'completed',
          arguments: {
            project_path: '/tmp/workspace/.interpreter/interfaces/second-view',
            label: 'Second View',
          },
          contentItems: null,
          success: true,
          durationMs: 40,
        },
      },
    ];

    const artifacts = buildInterfaceArtifactsForToolCalls(toolCalls);
    expect(artifacts).toHaveLength(2);
    expect(artifacts[0]).toMatchObject({
      projectPath: '/tmp/workspace/.interpreter/interfaces/desktop-gallery',
      label: 'Desktop Gallery',
      slug: 'desktop-gallery',
    });
    expect(artifacts[1]).toMatchObject({
      projectPath: '/tmp/workspace/.interpreter/interfaces/second-view',
      label: 'Second View',
    });
  });

  it('opens the interface in fullscreen mode when clicked via ToolCallGroup', () => {
    const openInterfaceSpy = vi.fn();
    (window as { windowingAPI?: { openInterface?: typeof openInterfaceSpy } }).windowingAPI = {
      openInterface: openInterfaceSpy,
    };

    const tc: ToolCallInfo = {
      id: 'tc-1',
      label: 'interpreter_create_interface',
      type: 'mcpToolCall',
      state: 'complete',
      output: JSON.stringify({
        project_path: '/tmp/workspace/.interpreter/interfaces/desktop-video',
        name: 'Desktop Images & Video',
        slug: 'desktop-video',
      }),
      item: {
        id: 'tc-1',
        type: 'mcpToolCall',
        server: 'builtin',
        tool: 'interpreter_create_interface',
        status: 'completed',
        arguments: { name: 'Desktop Images & Video' },
        appContext: null,
        mcpAppUi: null,
        pluginId: null,
        readOnlyHint: null,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                project_path: '/tmp/workspace/.interpreter/interfaces/desktop-video',
                name: 'Desktop Images & Video',
                slug: 'desktop-video',
              }),
            },
          ],
          structuredContent: null,
          _meta: null,
        },
        error: null,
        durationMs: 100,
      },
    };

    render(<ToolCallGroup toolCalls={[tc]} />);

    const card = screen.getByTestId('interface-artifact-card');
    expect(card).toHaveTextContent('Desktop Images & Video');
    fireEvent.click(card);
    expect(openInterfaceSpy).toHaveBeenCalledTimes(1);
    expect(openInterfaceSpy).toHaveBeenCalledWith(
      '/tmp/workspace/.interpreter/interfaces/desktop-video',
      'Desktop Images & Video',
      { fullscreen: true },
    );
  });

  it('renders standalone InterfaceArtifactCard cleanly', () => {
    const openInterfaceSpy = vi.fn();
    (window as { windowingAPI?: { openInterface?: typeof openInterfaceSpy } }).windowingAPI = {
      openInterface: openInterfaceSpy,
    };
    render(
      <InterfaceArtifactCard
        artifact={{
          id: 'art-1',
          toolName: 'interpreter_create_interface',
          projectPath: '/tmp/ws/.interpreter/interfaces/board',
          label: 'Mood Board',
          isLoading: false,
          isError: false,
        }}
      />,
    );
    fireEvent.click(screen.getByTestId('interface-artifact-card'));
    expect(openInterfaceSpy).toHaveBeenCalledWith(
      '/tmp/ws/.interpreter/interfaces/board',
      'Mood Board',
      { fullscreen: true },
    );
  });
});
