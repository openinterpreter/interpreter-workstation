/**
 * Set Layout Tool
 *
 * Mutates the Interpreter layout at a given path using reconciliation.
 * The reconciler handles tab reuse, creation, movement, and auto-collapse.
 */

import type { BuiltinToolDefinition } from '../../builtinTools';
import { workstationService } from '../../../../electron/services/workstation';
import { existsSync } from 'fs';

/**
 * Recursively collect all file paths from tab entries in a layout value.
 * Handles tree nodes (split/pane), arrays of tab entries, and single tab entries.
 */
function collectFilePaths(value: any): string[] {
  if (!value || typeof value !== 'object') return [];
  const paths: string[] = [];

  // Single tab entry with a path field
  if (typeof value.path === 'string' && !value.kind && !value.children && !value.tabs) {
    paths.push(value.path);
    return paths;
  }

  // Pane node with tabs array
  if (value.kind === 'pane' && Array.isArray(value.tabs)) {
    for (const tab of value.tabs) {
      if (tab && typeof tab.path === 'string') {
        paths.push(tab.path);
      }
    }
    return paths;
  }

  // Split node with children
  if (value.kind === 'split' && Array.isArray(value.children)) {
    for (const child of value.children) {
      paths.push(...collectFilePaths(child));
    }
    return paths;
  }

  // Array of tab entries (e.g. when setting path="tree.children[0].tabs")
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item.path === 'string') {
        paths.push(item.path);
      }
    }
    return paths;
  }

  // Object with sidebar_tabs or tree (full layout object)
  if (value.tree) paths.push(...collectFilePaths(value.tree));
  if (Array.isArray(value.sidebar_tabs)) {
    for (const tab of value.sidebar_tabs) {
      if (tab && typeof tab.path === 'string') {
        paths.push(tab.path);
      }
    }
  }

  return paths;
}

export const setLayoutTool: BuiltinToolDefinition = {
  name: 'interpreter_set',
  description:
    'Set a value in the Interpreter layout at the given path. Uses reconciliation to handle tab creation, movement, artifact display, and fullscreen transitions. ' +
    'Tab entries with `tab_id` reuse existing tabs. Entries with `path`, `interface_project_path`, `url`, `email_id`, `agent_tab_id`, or `settings_section` look up or create tabs — type is inferred automatically. ' +
    'Tabs not mentioned in the new layout are appended cleanly (never silently deleted — use interpreter_close_tab for that). Returns the resulting layout after reconciliation.\n\n' +
    'CREATING & OPENING TABS — type is inferred from fields:\n' +
    '- {"path": "/path/to/file.pdf"} → opens a file tab (PDFs, images, code, docs)\n' +
    '- {"path": "/path/to/file.pdf", "page": 5} → opens a PDF and navigates to page 5\n' +
    '- {"interface_project_path": "/path/to/workspace/.interpreter/interfaces/my-ui"} → opens an interactive Next.js Interface artifact (or call `interpreter_create_interface` to scaffold a new one first)\n' +
    '- {"url": "https://example.com"} → opens a browser tab\n' +
    '- {"email_id": "abc"} → opens an email tab\n' +
    '- {"agent_tab_id": "xyz"} → opens a terminal tab\n' +
    '- {"settings_section": "runtimePermissions"} → opens Settings and focuses that section\n' +
    '- {"tab_id": "existing-id"} → reuses an existing tab by ID\n\n' +
    'RIGHT PANEL ARTIFACTS vs CENTER SESSIONS & FULLSCREEN MODE:\n' +
    '- Chat/agent conversations belong in the center `tree` panes.\n' +
    '- Artifacts (files, PDFs, folders, browsers, emails, interactive interfaces, computer-use captures) belong in the Right Panel (`sidebar_tabs`, opened with `sidebars.right.is_open=true`).\n' +
    '- Set `fullscreen_artifact_tab_id` to any open artifact tab ID to expand it full-bleed with the bottom FloatingChatPill, or `null` to return to split view. Often combine this with `sidebars.left.is_open=false` for distraction-free viewing.\n' +
    '- When the user asks to "show", "open", or "display" files, URLs, or custom interfaces, prefer adding them to `sidebar_tabs` (with `active: true` and `sidebars.right.is_open=true`) rather than replacing the user\'s active center chat.\n\n' +
    'Examples:\n' +
    '- Toggle left sidebar: path="sidebars.left.is_open", value=false\n' +
    '- Open file in Right Panel: path="sidebar_tabs", value=[{"path":"/src/new.ts","active":true}]\n' +
    '- Expand an artifact fullscreen: path="fullscreen_artifact_tab_id", value="<artifact_tab_id>"\n' +
    '- Exit fullscreen: path="fullscreen_artifact_tab_id", value=null\n' +
    '- Open Settings: path="tree.children[0].tabs", value=[{"settings_section":"runtimePermissions","active":true}]',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description:
          'Lodash-style path into the layout object. Examples: "tree", "tree.children[0].tabs", "sidebars.left.is_open", "active_pane_id".',
      },
      value: {
        description: 'The value to set at the given path. Can be any JSON value.',
      },
    },
    required: ['path', 'value'],
  },
  handler: async (args) => {
    try {
      const path = args.path as string;
      let value = args.value;

      // Defend against double-encoded JSON from LLM tool calls
      if (typeof value === 'string' && (path === 'tree' || path === 'sidebar_tabs' || path.endsWith('.tabs'))) {
        try {
          const parsed = JSON.parse(value);
          if (parsed && typeof parsed === 'object') {
            value = parsed;
          }
        } catch {
          // Not valid JSON string, use as-is
        }
      }

      if (!path) {
        return {
          content: [
              {
                type: 'text',
              text: 'The "path" parameter is required. Use interpreter_get to read the current layout first.',
              },
          ],
          isError: true,
        };
      }

      // Validate that all file paths in tab entries actually exist on disk.
      // Reject the entire call if any paths are missing — prevents the UI from
      // showing broken "file does not exist" panes.
      const filePaths = collectFilePaths(value);
      const missingPaths = filePaths.filter(p => !existsSync(p));
      if (missingPaths.length > 0) {
        return {
          content: [
            {
              type: 'text',
              text: `Cannot set layout: the following file paths do not exist:\n${missingPaths.map(p => `- ${p}`).join('\n')}\n\nUse list_directory to check which files exist before opening them.`,
            },
          ],
          isError: true,
        };
      }

      const result = await workstationService.setLayout(path, value);

      if (result === null || result === undefined) {
        return {
          content: [
            {
              type: 'text',
              text: 'Failed to set layout. The window may not be ready.',
            },
          ],
          isError: true,
        };
      }

      // Extract warnings from reconciliation (e.g. rejected sidebar tabs)
      const warnings: string[] = result?._warnings || [];
      if (warnings.length > 0) {
        delete result._warnings;
      }

      const content: Array<{ type: string; text: string }> = [];

      if (warnings.length > 0) {
        content.push({
          type: 'text',
          text: '⚠️ WARNINGS:\n' + warnings.map((w: string) => `- ${w}`).join('\n') +
            '\n\nRemember: sidebar_tabs only accepts agent and terminal tabs. All other tabs must stay in the main tree. ' +
            'To create tabs, just provide the identifying field (path, url, email_id, agent_tab_id) — type is inferred automatically.',
        });
      }

      content.push({
        type: 'text',
        text: JSON.stringify(result, null, 2),
      });

      return {
        content,
        isError: false,
      };
    } catch (error: any) {
      return {
        content: [
          {
            type: 'text',
            text: `Failed to set Interpreter layout: ${error.message}`,
          },
        ],
        isError: true,
      };
    }
  },
};
