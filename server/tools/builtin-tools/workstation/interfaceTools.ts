/**
 * Workspace Interface Builtin Tools
 *
 * Allows any chat session to scaffold an isolated Next.js interactive interface
 * under `<workspace>/.interpreter/interfaces/<slug>/` using Interpreter's design
 * system and components, and open/reveal it as an artifact in the Right Panel
 * (optionally in Fullscreen Artifact mode).
 */

import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { BuiltinToolDefinition } from '../../builtinTools';
import { workstationService } from '../../../../electron/services/workstation';
import {
  createWorkspaceInterfaceProject,
  resolveSimpleProjectByPath,
} from '../../../simpleProjects';

export const createInterfaceTool: BuiltinToolDefinition = {
  name: 'interpreter_create_interface',
  description:
    'Create a bespoke interactive Next.js interface artifact inside the workspace (.interpreter/interfaces/<slug>/) using Interpreter UI components and open it in the Right Panel. Use this whenever a custom visual workspace, quadrant view, dashboard, gallery, or interactive tool would communicate better than chat text alone.',
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Human-readable title for the interface (also used for folder slug and tab label).',
      },
      workspace_path: {
        type: 'string',
        description: 'Optional workspace directory override. Defaults to the active workstation workspace.',
      },
      open: {
        type: 'boolean',
        description: 'Whether to open and focus the created interface in the Right Panel immediately (default: true).',
      },
      fullscreen: {
        type: 'boolean',
        description: 'Whether to expand the interface immediately into Fullscreen Artifact mode with the floating chat pill (default: false).',
      },
    },
    required: [],
  },
  mode: 'write',
  annotations: { destructiveHint: false, idempotentHint: false },
  handler: async (args) => {
    try {
      const requestedWorkspace = typeof args.workspace_path === 'string' && args.workspace_path.trim()
        ? args.workspace_path.trim()
        : null;
      const contextSnapshot = requestedWorkspace ? null : await workstationService.getContext();
      const contextWorkspace = contextSnapshot?.workspace ?? contextSnapshot?.workspacePath ?? null;
      const workspacePath = requestedWorkspace || contextWorkspace;

      if (!workspacePath) {
        return {
          content: [{ type: 'text', text: 'No active workspace directory found. Pass workspace_path explicitly or open a workspace first.' }],
          isError: true,
        };
      }

      const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : undefined;
      const project = await createWorkspaceInterfaceProject(workspacePath, name);
      const shouldOpen = args.open !== false;
      const fullscreen = Boolean(args.fullscreen);
      const displayLabel = project.metadata.name || basename(project.path);

      if (shouldOpen) {
        workstationService.openInterface(project.path, {
          label: displayLabel,
          fullscreen,
        });
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                project_path: project.path,
                name: displayLabel,
                slug: basename(project.path),
                skill_path: join(project.path, '.interpreter', 'skills', 'interface-design', 'SKILL.md'),
                agents_path: join(project.path, 'AGENTS.md'),
                opened: shouldOpen,
                fullscreen: shouldOpen && fullscreen,
                components_hint:
                  'Read .interpreter/skills/interface-design/SKILL.md first. Copy requested local images into <project_path>/public/images/ and render <ImageGrid items={[...]} /> above <WebClip url="..." interactive /> inside <Page> with default @interpreter/interface theme tokens (--io-canvas / --io-ink). Call POST http://127.0.0.1:5177/api/simple-interface/promote?projectPath=... (or rely on auto-promote) to compile and refresh. Do not call builtin-cua-driver on Interpreter itself.',
              },
              null,
              2,
            ),
          },
        ],
        isError: false,
      };
    } catch (error: any) {
      return {
        content: [{ type: 'text', text: `Failed to create workspace interface: ${error?.message || String(error)}` }],
        isError: true,
      };
    }
  },
};

export const openInterfaceTool: BuiltinToolDefinition = {
  name: 'interpreter_open_interface',
  description:
    'Open or focus an existing workspace interactive interface artifact in the Right Panel, and optionally expand it into Fullscreen Artifact mode.',
  inputSchema: {
    type: 'object',
    properties: {
      project_path: {
        type: 'string',
        description: 'Absolute path to the existing interface directory (e.g. <workspace>/.interpreter/interfaces/<slug>).',
      },
      label: {
        type: 'string',
        description: 'Optional display label for the Right Panel artifact tab.',
      },
      fullscreen: {
        type: 'boolean',
        description: 'Whether to expand the interface into Fullscreen Artifact mode (default: false).',
      },
    },
    required: ['project_path'],
  },
  annotations: { destructiveHint: false, idempotentHint: true },
  handler: async (args) => {
    try {
      const rawPath = typeof args.project_path === 'string' ? args.project_path.trim() : '';
      if (!rawPath || !existsSync(rawPath)) {
        return {
          content: [{ type: 'text', text: `Interface directory does not exist: ${rawPath || '(empty)'}` }],
          isError: true,
        };
      }

      const project = resolveSimpleProjectByPath(rawPath);
      const label = typeof args.label === 'string' && args.label.trim()
        ? args.label.trim()
        : (project.metadata.name || basename(project.path));
      const fullscreen = Boolean(args.fullscreen);

      workstationService.openInterface(project.path, { label, fullscreen });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                project_path: project.path,
                label,
                fullscreen,
                opened: true,
              },
              null,
              2,
            ),
          },
        ],
        isError: false,
      };
    } catch (error: any) {
      return {
        content: [{ type: 'text', text: `Failed to open workspace interface: ${error?.message || String(error)}` }],
        isError: true,
      };
    }
  },
};
