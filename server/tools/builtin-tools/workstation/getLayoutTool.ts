/**
 * Get Layout Tool
 *
 * Reads the Interpreter layout (or a sub-path of it) as an agent-friendly JSON object.
 * Replaces getContextTool and listTabsTool with a single, path-addressable tool.
 */

import type { BuiltinToolDefinition } from '../../builtinTools';
import { workstationService } from '../../../../electron/services/workstation';

export const getLayoutTool: BuiltinToolDefinition = {
  name: 'interpreter_get',
  description:
    'Read the Interpreter layout. Returns the center session pane tree (`tree`, `active_session`), Right Panel artifacts (`sidebar_tabs`, `right_panel`), `fullscreen_artifact_tab_id`, left/right sidebar visibility (`sidebars`), and `workspace`. ' +
    'Use the `path` parameter with lodash-style syntax to read a specific part (e.g. "tree", "sidebar_tabs", "right_panel", "fullscreen_artifact_tab_id", "sidebars.left", "active_pane_id"). ' +
    'Empty path returns the entire layout object. The response includes a `you_are` field with your own tab_id so you can identify yourself in the tree.\n\n' +
    'Spatial layout:\n' +
    '- `tree` holds center chat panes (direction="horizontal" → side by side, direction="vertical" → stacked).\n' +
    '- `sidebar_tabs` + `sidebars.right` hold the Right Panel artifact tabs (files, browsers, folders, emails, interactive interfaces, computer-use).\n' +
    '- `fullscreen_artifact_tab_id` identifies an artifact currently expanded full-bleed over the center workspace with the bottom FloatingChatPill.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description:
          'Lodash-style path into the layout object. Examples: "" (whole layout), "tree", "tree.children[0].tabs", "sidebars.left.is_open", "active_pane_id".',
      },
    },
    required: [],
  },
  annotations: {
    readOnlyHint: true,
  },
  handler: async (args, context) => {
    try {
      const path = args.path as string | undefined;
      // Terminal agents pass callerTabId via MCP URL path (/mcp/:profileId/:tabId)
      // Agent tabs pass agentId via AI SDK experimental_context (which is the layout tab.id)
      const callerTabId = context?.callerTabId || context?.agentId;
      const result = await workstationService.getLayout(path || undefined);

      if (result === null || result === undefined) {
        return {
          content: [
            {
              type: 'text',
              text: path
                ? `No value found at path "${path}". The layout or window may not be ready.`
                : 'Interpreter layout is not available. The window may not be ready.',
            },
          ],
          isError: true,
        };
      }

      // Include caller identity so the agent knows which tab it is
      if (!path && typeof result === 'object' && result !== null && callerTabId) {
        (result as any).you_are = callerTabId;
      }

      const content: Array<{ type: string; text: string }> = [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2),
        },
      ];

      if (callerTabId) {
        content.push({
          type: 'text',
          text: `Your tab ID is: ${callerTabId}`,
        });
      }

      return {
        content,
        isError: false,
      };
    } catch (error: any) {
      return {
        content: [
          {
            type: 'text',
            text: `Failed to get Interpreter layout: ${error.message}`,
          },
        ],
        isError: true,
      };
    }
  },
};
