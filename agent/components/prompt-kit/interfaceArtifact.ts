import { displayToolName } from '../../../shared/utils/mcpToolName';
import type { ToolCallInfo } from '../../../src/hooks/use-chat';
import { parseBuiltinToolCallCommand } from '../../../src/lib/codex/tool-call-format';
import type { v2 } from '../../../server/handlers/codex-generated-types/index';

const INTERFACE_TOOL_NAMES = new Set([
  'interpreter_create_interface',
  'interpreter_open_interface',
]);

export interface InterfaceArtifactData {
  id: string;
  toolName: 'interpreter_create_interface' | 'interpreter_open_interface';
  projectPath: string;
  label: string;
  slug?: string;
  isLoading: boolean;
  isError: boolean;
  errorMessage?: string;
}

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function normalizeInterfaceToolName(
  rawName: string | undefined,
): 'interpreter_create_interface' | 'interpreter_open_interface' | null {
  if (!rawName) return null;
  const clean = displayToolName(rawName).trim();
  if (INTERFACE_TOOL_NAMES.has(clean)) {
    return clean as 'interpreter_create_interface' | 'interpreter_open_interface';
  }
  const lastSegment = clean.split('__').pop()?.split('/').pop() ?? '';
  if (INTERFACE_TOOL_NAMES.has(lastSegment)) {
    return lastSegment as 'interpreter_create_interface' | 'interpreter_open_interface';
  }
  return null;
}

function extractTextFromMcpContent(
  item: Extract<v2.ThreadItem, { type: 'mcpToolCall' }>,
  fallbackOutput: string | undefined,
): string | undefined {
  const resultContent = Array.isArray(item.result?.content) ? item.result.content : [];
  const textParts: string[] = [];
  for (const rawEntry of resultContent) {
    const entry = asObjectRecord(rawEntry);
    if (entry?.type === 'text' && typeof entry.text === 'string' && entry.text.trim()) {
      textParts.push(entry.text);
    }
  }
  if (textParts.length > 0) {
    return textParts.join('\n');
  }
  const structured = asObjectRecord(item.result?.structuredContent);
  if (structured) {
    return JSON.stringify(structured);
  }
  return fallbackOutput;
}

function extractTextFromDynamicContent(
  item: Extract<v2.ThreadItem, { type: 'dynamicToolCall' }>,
  fallbackOutput: string | undefined,
): string | undefined {
  const items = Array.isArray(item.contentItems) ? item.contentItems : [];
  const textParts: string[] = [];
  for (const entry of items) {
    if (entry.type === 'inputText' && typeof entry.text === 'string' && entry.text.trim()) {
      textParts.push(entry.text);
    }
  }
  return textParts.length > 0 ? textParts.join('\n') : fallbackOutput;
}

function parseJsonPayload(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const direct = asObjectRecord(JSON.parse(trimmed));
    if (direct) {
      if (Array.isArray(direct.content)) {
        for (const entry of direct.content) {
          const obj = asObjectRecord(entry);
          if (obj?.type === 'text' && typeof obj.text === 'string') {
            const nested = parseJsonPayload(obj.text);
            if (nested) return nested;
          }
        }
      }
      return direct;
    }
  } catch {
    // Search for an embedded JSON object line.
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return asObjectRecord(JSON.parse(trimmed.slice(start, end + 1)));
    } catch {
      return null;
    }
  }
  return null;
}

function firstNonEmptyString(record: Record<string, unknown> | null, keys: string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function descriptorFromToolCall(tc: ToolCallInfo): {
  toolName: 'interpreter_create_interface' | 'interpreter_open_interface';
  args: Record<string, unknown> | null;
  outputText?: string;
} | null {
  if (!tc.item) return null;
  if (tc.item.type === 'mcpToolCall') {
    const normalized = normalizeInterfaceToolName(tc.item.tool);
    if (!normalized) return null;
    return {
      toolName: normalized,
      args: asObjectRecord(tc.item.arguments),
      outputText: extractTextFromMcpContent(tc.item, tc.output),
    };
  }

  if (tc.item.type === 'dynamicToolCall') {
    const normalized = normalizeInterfaceToolName(tc.item.tool);
    if (!normalized) return null;
    return {
      toolName: normalized,
      args: asObjectRecord(tc.item.arguments),
      outputText: extractTextFromDynamicContent(tc.item, tc.output),
    };
  }

  if (tc.item.type === 'commandExecution') {
    const parsedCommand = parseBuiltinToolCallCommand(tc.item.command);
    const normalized = normalizeInterfaceToolName(parsedCommand?.toolName);
    if (!parsedCommand || !normalized) return null;
    return {
      toolName: normalized,
      args: parsedCommand.args,
      outputText: tc.output,
    };
  }

  return null;
}

export function isInterfaceToolCall(tc: ToolCallInfo): boolean {
  return descriptorFromToolCall(tc) !== null;
}

function fallbackBasename(filePath: string): string {
  const clean = filePath.replace(/[\\/]+$/, '');
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function buildInterfaceArtifactsForToolCalls(
  toolCalls: ToolCallInfo[],
): InterfaceArtifactData[] {
  const byPath = new Map<string, InterfaceArtifactData>();
  const anonList: InterfaceArtifactData[] = [];

  for (let i = 0; i < toolCalls.length; i += 1) {
    const tc = toolCalls[i];
    if (!tc) continue;
    const desc = descriptorFromToolCall(tc);
    if (!desc) continue;

    const payload = parseJsonPayload(desc.outputText);
    const projectPath =
      firstNonEmptyString(payload, ['project_path', 'projectPath', 'path'])
      ?? firstNonEmptyString(desc.args, ['project_path', 'projectPath', 'path'])
      ?? '';
    const slug = firstNonEmptyString(payload, ['slug']);
    const label =
      firstNonEmptyString(payload, ['name', 'label', 'title'])
      ?? firstNonEmptyString(desc.args, ['name', 'label'])
      ?? slug
      ?? (projectPath ? fallbackBasename(projectPath) : '')
      ?? 'Workspace Interface';

    const isLoading = tc.state === 'loading';
    const isError = tc.state === 'error';
    const artifact: InterfaceArtifactData = {
      id: tc.id || `interface-artifact-${i}`,
      toolName: desc.toolName,
      projectPath,
      label: label || 'Workspace Interface',
      slug,
      isLoading,
      isError,
      errorMessage: isError ? desc.outputText : undefined,
    };

    if (projectPath) {
      const existing = byPath.get(projectPath);
      if (!existing) {
        byPath.set(projectPath, artifact);
      } else {
        byPath.set(projectPath, {
          ...existing,
          ...artifact,
          label: artifact.label || existing.label,
          slug: artifact.slug ?? existing.slug,
        });
      }
    } else {
      anonList.push(artifact);
    }
  }

  return [...byPath.values(), ...anonList];
}
