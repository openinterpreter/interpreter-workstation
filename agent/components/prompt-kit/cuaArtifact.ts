import type {
  ComputerUseArtifactData,
  ComputerUseStep,
} from '../../../shared/types/computerUseArtifact';
import { displayToolName } from '../../../shared/utils/mcpToolName';
import type { ToolCallInfo } from '../../../src/hooks/use-chat';
import { parseBuiltinToolCallCommand } from '../../../src/lib/codex/tool-call-format';
import type { v2 } from '../../../server/handlers/codex-generated-types/index';

const CUA_SERVER_ID = 'builtin-cua-driver';
const CUA_TOOL_PREFIX = `${CUA_SERVER_ID}__`;
const OVERLAY_SERVER_ID = 'builtin-interpreter-overlay';
const OVERLAY_TOOL_PREFIX = `${OVERLAY_SERVER_ID}__`;
const EXCLUDED_OVERLAY_TOOLS = new Set(['call_hidden_agent']);

const SUPPORTED_CUA_SERVER_IDS = new Set([CUA_SERVER_ID, OVERLAY_SERVER_ID]);

type RawCuaDescriptor = {
  serverId: string;
  toolName: string;
  args: Record<string, unknown> | null;
  stdinLabel?: string;
  outputText?: string;
  errorMessage?: string;
  screenshotPath?: string;
  screenshotDataUrl?: string;
  durationMs?: number | null;
};

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function firstString(record: Record<string, unknown> | null, keys: string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

function truncateText(value: string, maxLength: number): string {
  const singleLine = value.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxLength - 1))}…`;
}

function extractImagePathFromText(text: string | undefined): string | undefined {
  if (!text) return undefined;

  const jsonImagePathsMatch = /"imagePaths"\s*:\s*\[\s*"((?:[^"\\]|\\.)+)"/.exec(text);
  if (jsonImagePathsMatch?.[1]) {
    const unescaped = jsonImagePathsMatch[1]
      .replace(/\\\\/g, '\\')
      .replace(/\\"/g, '"')
      .trim();
    if (unescaped) {
      return unescaped;
    }
  }

  for (const line of text.split(/\r?\n/)) {
    const match = /Image content is available at:\s*([^\r\n"'`}]+)/i.exec(line);
    const candidate = match?.[1]?.trim().replace(/^["'`]|["'`.]+$/g, '');
    if (candidate) {
      return candidate;
    }

    const mentionMatch = /@\[Screen (?:region|contents)\]\(<([^>]+)>\)/i.exec(line);
    const mentionPath = mentionMatch?.[1]?.trim().replace(/%3E/gi, '>');
    if (mentionPath) {
      return mentionPath;
    }
  }
  return undefined;
}

function parseCliOutputPayload(output: string | undefined): {
  text?: string;
  screenshotPath?: string;
  screenshotDataUrl?: string;
} {
  if (!output) {
    return {};
  }

  let text = output;
  let screenshotPath: string | undefined;
  let screenshotDataUrl: string | undefined;

  try {
    const parsed = asObjectRecord(JSON.parse(output));
    if (parsed) {
      if (Array.isArray(parsed.imagePaths)) {
        const firstPath = parsed.imagePaths.find((item): item is string => typeof item === 'string' && item.trim().length > 0);
        if (firstPath) {
          screenshotPath = firstPath.trim();
        }
      }
      if (!screenshotPath && typeof parsed.savedToPath === 'string' && parsed.savedToPath.trim()) {
        screenshotPath = parsed.savedToPath.trim();
      }
      if (Array.isArray(parsed.content)) {
        const textParts: string[] = [];
        for (const entry of parsed.content) {
          const item = asObjectRecord(entry);
          if (!item) continue;
          if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
            textParts.push(item.text);
          } else if (item.type === 'image') {
            const imgObj = asObjectRecord(item.image);
            const data = typeof imgObj?.data === 'string'
              ? imgObj.data
              : typeof item.data === 'string'
                ? item.data
                : undefined;
            const mimeType = typeof imgObj?.mimeType === 'string'
              ? imgObj.mimeType
              : typeof item.mimeType === 'string'
                ? item.mimeType
                : 'image/png';
            if (data && !screenshotDataUrl) {
              screenshotDataUrl = `data:${mimeType};base64,${data}`;
            }
          }
        }
        if (textParts.length > 0) {
          text = textParts.join('\n\n');
        }
      }
    }
  } catch {
    // Plain text output.
  }

  if (!screenshotPath) {
    screenshotPath = extractImagePathFromText(text);
  }

  return {
    text: text.trim() || undefined,
    screenshotPath,
    screenshotDataUrl,
  };
}

function parseMcpContentPayload(
  item: Extract<v2.ThreadItem, { type: 'mcpToolCall' }>,
  fallbackOutput: string | undefined,
): {
  text?: string;
  screenshotPath?: string;
  screenshotDataUrl?: string;
} {
  const resultContent = Array.isArray(item.result?.content) ? item.result.content : [];
  const textParts: string[] = [];
  let screenshotPath: string | undefined;
  let screenshotDataUrl: string | undefined;

  for (const rawEntry of resultContent) {
    const entry = asObjectRecord(rawEntry);
    if (!entry) continue;
    if (entry.type === 'text' && typeof entry.text === 'string' && entry.text.trim()) {
      textParts.push(entry.text);
    } else if (entry.type === 'image') {
      const imageObj = asObjectRecord(entry.image);
      const data = typeof imageObj?.data === 'string'
        ? imageObj.data
        : typeof entry.data === 'string'
          ? entry.data
          : undefined;
      const mimeType = typeof imageObj?.mimeType === 'string'
        ? imageObj.mimeType
        : typeof entry.mimeType === 'string'
          ? entry.mimeType
          : 'image/png';
      if (data && !screenshotDataUrl) {
        screenshotDataUrl = `data:${mimeType};base64,${data}`;
      }
    }
  }

  const structured = asObjectRecord(item.result?.structuredContent);
  if (structured) {
    if (Array.isArray(structured.imagePaths)) {
      const firstPath = structured.imagePaths.find((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
      if (firstPath) screenshotPath = firstPath.trim();
    }
    if (!screenshotPath && typeof structured.savedToPath === 'string' && structured.savedToPath.trim()) {
      screenshotPath = structured.savedToPath.trim();
    }
  }

  const text = (textParts.length > 0 ? textParts.join('\n\n') : fallbackOutput)?.trim() || undefined;
  if (!screenshotPath) {
    screenshotPath = extractImagePathFromText(text);
  }

  return { text, screenshotPath, screenshotDataUrl };
}

function parseDynamicContentPayload(
  item: Extract<v2.ThreadItem, { type: 'dynamicToolCall' }>,
  fallbackOutput: string | undefined,
): {
  text?: string;
  screenshotPath?: string;
  screenshotDataUrl?: string;
} {
  const items = Array.isArray(item.contentItems) ? item.contentItems : [];
  const textParts: string[] = [];
  let screenshotPath: string | undefined;
  let screenshotDataUrl: string | undefined;

  for (const entry of items) {
    if (entry.type === 'inputText' && typeof entry.text === 'string' && entry.text.trim()) {
      textParts.push(entry.text);
    } else if (entry.type === 'inputImage' && typeof entry.imageUrl === 'string' && entry.imageUrl.trim()) {
      const url = entry.imageUrl.trim();
      if (url.startsWith('data:') || url.startsWith('http://') || url.startsWith('https://')) {
        if (!screenshotDataUrl) screenshotDataUrl = url;
      } else if (!screenshotPath) {
        screenshotPath = url;
      }
    }
  }

  const text = (textParts.length > 0 ? textParts.join('\n\n') : fallbackOutput)?.trim() || undefined;
  if (!screenshotPath) {
    screenshotPath = extractImagePathFromText(text);
  }

  return { text, screenshotPath, screenshotDataUrl };
}

function resolvePrefixedServerId(rawName: string): string | null {
  if (rawName.startsWith(CUA_TOOL_PREFIX)) return CUA_SERVER_ID;
  if (rawName.startsWith(OVERLAY_TOOL_PREFIX)) return OVERLAY_SERVER_ID;
  return null;
}

function isIncludedTool(serverId: string, toolName: string): boolean {
  if (!SUPPORTED_CUA_SERVER_IDS.has(serverId)) return false;
  if (serverId === OVERLAY_SERVER_ID && EXCLUDED_OVERLAY_TOOLS.has(toolName)) return false;
  return true;
}

function describeCuaToolCall(tc: ToolCallInfo): RawCuaDescriptor | null {
  if (!tc.item) {
    const candidateName = tc.sourceToolName ?? tc.label;
    const serverId = candidateName ? resolvePrefixedServerId(candidateName) : null;
    if (serverId && candidateName) {
      const cleanName = displayToolName(candidateName);
      if (!isIncludedTool(serverId, cleanName)) return null;
      const cliPayload = parseCliOutputPayload(tc.output);
      return {
        serverId,
        toolName: cleanName,
        args: null,
        outputText: cliPayload.text,
        errorMessage: tc.state === 'error' ? (cliPayload.text ?? tc.details) : undefined,
        screenshotPath: cliPayload.screenshotPath,
        screenshotDataUrl: cliPayload.screenshotDataUrl,
      };
    }
    return null;
  }

  if (tc.item.type === 'commandExecution') {
    const parsed = parseBuiltinToolCallCommand(tc.item.command);
    if (!parsed || !isIncludedTool(parsed.serverId, parsed.toolName)) {
      return null;
    }
    const cliPayload = parseCliOutputPayload(tc.output ?? tc.item.aggregatedOutput ?? undefined);
    return {
      serverId: parsed.serverId,
      toolName: parsed.toolName,
      args: parsed.args,
      stdinLabel: parsed.stdinLabel,
      outputText: cliPayload.text,
      errorMessage: tc.state === 'error' ? (cliPayload.text ?? tc.details) : undefined,
      screenshotPath: cliPayload.screenshotPath,
      screenshotDataUrl: cliPayload.screenshotDataUrl,
      durationMs: tc.item.durationMs,
    };
  }

  if (tc.item.type === 'mcpToolCall') {
    const cleanName = displayToolName(tc.item.tool);
    const serverId = SUPPORTED_CUA_SERVER_IDS.has(tc.item.server)
      ? tc.item.server
      : resolvePrefixedServerId(tc.item.tool);
    if (!serverId || !isIncludedTool(serverId, cleanName)) {
      return null;
    }
    const payload = parseMcpContentPayload(tc.item, tc.output);
    return {
      serverId,
      toolName: cleanName,
      args: asObjectRecord(tc.item.arguments),
      outputText: payload.text,
      errorMessage: tc.state === 'error'
        ? (tc.item.error?.message ?? payload.text ?? tc.details)
        : undefined,
      screenshotPath: payload.screenshotPath,
      screenshotDataUrl: payload.screenshotDataUrl,
      durationMs: tc.item.durationMs,
    };
  }

  if (tc.item.type === 'dynamicToolCall') {
    const cleanName = displayToolName(tc.item.tool);
    const serverId = tc.item.namespace && SUPPORTED_CUA_SERVER_IDS.has(tc.item.namespace)
      ? tc.item.namespace
      : resolvePrefixedServerId(tc.item.tool);
    if (!serverId || !isIncludedTool(serverId, cleanName)) {
      return null;
    }
    const payload = parseDynamicContentPayload(tc.item, tc.output);
    return {
      serverId,
      toolName: cleanName,
      args: asObjectRecord(tc.item.arguments),
      outputText: payload.text,
      errorMessage: tc.state === 'error' ? (payload.text ?? tc.details) : undefined,
      screenshotPath: payload.screenshotPath,
      screenshotDataUrl: payload.screenshotDataUrl,
      durationMs: tc.item.durationMs,
    };
  }

  return null;
}

export function isCuaToolCall(tc: ToolCallInfo): boolean {
  return describeCuaToolCall(tc) !== null;
}

function nonSentinelString(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'none' || trimmed === 'unknown') {
    return undefined;
  }
  return trimmed;
}

function extractWindowAndAppFromText(text: string | undefined): {
  appName?: string;
  windowTitle?: string;
} {
  if (!text) return {};

  const windowMatch = /Window:\s*"([^"]*)",\s*App:\s*([^\n.]+)/i.exec(text);
  if (windowMatch) {
    const windowTitle = nonSentinelString(windowMatch[1]);
    const appName = nonSentinelString(windowMatch[2]);
    return { appName, windowTitle };
  }

  const targetAppMatch = /(?:^|\n)target_app_name:\s*([^\n]+)/i.exec(text);
  const targetBrowserTitleMatch = /(?:^|\n)target_browser_title:\s*([^\n]+)/i.exec(text);
  const targetDocTitleMatch = /(?:^|\n)target_document_title:\s*([^\n]+)/i.exec(text);
  const diffWindowMatch = /<window\b[^>]*\bname="([^"]+)"/i.exec(text);

  const appFromTarget = nonSentinelString(targetAppMatch?.[1]);
  const titleFromTarget = nonSentinelString(targetBrowserTitleMatch?.[1])
    ?? nonSentinelString(targetDocTitleMatch?.[1])
    ?? nonSentinelString(diffWindowMatch?.[1]);

  if (appFromTarget || titleFromTarget) {
    return {
      appName: appFromTarget,
      windowTitle: titleFromTarget,
    };
  }

  const appEqualsMatch = /(?:^|\n)App=([^\s(\n]+)/.exec(text);
  if (appEqualsMatch?.[1]) {
    return { appName: nonSentinelString(appEqualsMatch[1]) };
  }

  return {};
}

function cleanTargetAppName(rawApp: string | undefined): string | undefined {
  if (!rawApp) return undefined;
  const trimmed = rawApp.trim();
  if (!trimmed) return undefined;

  // Strip executable paths like C:\...\notepad.exe -> Notepad
  if (/[/\\]/.test(trimmed) || /\.exe$/i.test(trimmed)) {
    const base = trimmed.split(/[/\\]/).pop() ?? trimmed;
    const withoutExt = base.replace(/\.exe$/i, '');
    if (withoutExt) {
      return withoutExt.charAt(0).toUpperCase() + withoutExt.slice(1);
    }
  }
  return trimmed;
}

function extractBatchActions(args: Record<string, unknown> | null): Record<string, unknown>[] {
  if (!args) return [];
  if (Array.isArray(args.actions)) {
    return args.actions
      .map((item) => asObjectRecord(item))
      .filter((item): item is Record<string, unknown> => item !== null);
  }
  if ('tool' in args || ('server_id' in args && 'tool_name' in args)) {
    return [args];
  }
  return [];
}

function extractAppFromBatchArgs(args: Record<string, unknown> | null): string | undefined {
  for (const entry of extractBatchActions(args)) {
    const nestedArgs = asObjectRecord(entry.arguments);
    const app = cleanTargetAppName(firstString(nestedArgs, ['app']));
    if (app) return app;
  }
  return undefined;
}

function formatSelectedTargetActionLabel(
  toolObj: Record<string, unknown>,
  loading: boolean,
): string | null {
  const name = firstString(toolObj, ['name']);
  const params = asObjectRecord(toolObj.params);
  if (!name || !params) return null;

  const targetDesc = firstString(params, ['element_description']);
  const elementId = firstString(params, ['element_id']);
  const target = targetDesc
    ? `"${truncateText(targetDesc, 26)}"`
    : elementId
      ? `#${elementId}`
      : 'element';

  switch (name) {
    case 'click':
      return loading ? `Clicking ${target}` : `Clicked ${target}`;
    case 'type': {
      const text = typeof params.text === 'string' ? truncateText(params.text, 24) : '';
      return loading
        ? (text ? `Typing "${text}"` : `Typing in ${target}`)
        : (text ? `Typed "${text}"` : `Typed in ${target}`);
    }
    case 'hotkey': {
      const hotkey = firstString(params, ['hotkey']) ?? 'shortcut';
      return loading ? `Pressing ${hotkey}` : `Pressed ${hotkey}`;
    }
    case 'scroll': {
      const dir = firstString(params, ['direction']) ?? '';
      return loading ? `Scrolling ${dir}`.trim() : `Scrolled ${dir}`.trim();
    }
    default:
      return null;
  }
}

function shortBatchVerb(entry: Record<string, unknown>): string {
  const selectedTool = asObjectRecord(entry.tool);
  if (selectedTool) {
    const name = firstString(selectedTool, ['name']);
    if (name === 'type') return 'Type';
    if (name === 'click') return 'Click';
    if (name === 'hotkey') {
      const params = asObjectRecord(selectedTool.params);
      const hotkey = firstString(params, ['hotkey']);
      return hotkey ? `Press ${hotkey}` : 'Hotkey';
    }
    if (name === 'scroll') return 'Scroll';
    if (name) return name;
  }
  const nestedName = firstString(entry, ['tool_name']);
  if (nestedName) {
    return nestedName.replace(/[_-]+/g, ' ');
  }
  return 'Action';
}

function formatCuaActionLabel(
  toolName: string,
  args: Record<string, unknown> | null,
  appName: string,
  loading: boolean,
): string {
  if (toolName === 'computer_batch') {
    const actions = extractBatchActions(args);
    if (actions.length === 1) {
      const single = actions[0]!;
      const selectedTool = asObjectRecord(single.tool);
      if (selectedTool) {
        const label = formatSelectedTargetActionLabel(selectedTool, loading);
        if (label) return label;
      }
      const nestedToolName = firstString(single, ['tool_name']);
      const nestedArgs = asObjectRecord(single.arguments);
      if (nestedToolName) {
        return formatCuaActionLabel(nestedToolName, nestedArgs, appName, loading);
      }
    }
    if (actions.length > 1) {
      const preview = actions.slice(0, 3).map(shortBatchVerb).join(', ');
      const suffix = actions.length > 3 ? ', …' : '';
      return loading
        ? `Running ${actions.length} actions (${preview}${suffix})`
        : `Ran ${actions.length} actions (${preview}${suffix})`;
    }
    return loading ? 'Running computer actions' : 'Ran computer actions';
  }

  const targetApp = firstString(args, ['app']) ?? appName;
  const x = typeof args?.x === 'number' && Number.isFinite(args.x) ? Math.round(args.x) : null;
  const y = typeof args?.y === 'number' && Number.isFinite(args.y) ? Math.round(args.y) : null;
  const elemIdx = args?.element_index !== undefined && args?.element_index !== null
    ? String(args.element_index)
    : null;

  switch (toolName) {
    case 'overlay_read_context':
      return loading ? 'Reading selected elements' : 'Read selected elements';
    case 'overlay_screenshot':
      return loading ? 'Capturing screen region' : 'Captured screen region';
    case 'overlay_show_drawings':
      return loading ? 'Highlighting elements' : 'Highlighted elements';
    case 'overlay_clear_drawings':
      return loading ? 'Clearing highlights' : 'Cleared highlights';
    case 'overlay_detach':
      return loading ? 'Detaching overlay' : 'Detached overlay';
    case 'overlay_complete':
      return loading ? 'Completing overlay task' : 'Completed overlay task';
    case 'get_app_state':
      return loading ? `Inspecting ${targetApp}` : `Inspected ${targetApp}`;
    case 'launch_app':
      return loading ? `Launching ${targetApp}` : `Launched ${targetApp}`;
    case 'list_apps':
      return loading ? 'Listing running apps' : 'Listed running apps';
    case 'list_windows':
      return loading ? 'Listing open windows' : 'Listed open windows';
    case 'get_ui_elements':
      return loading ? `Reading ${targetApp} UI elements` : `Read ${targetApp} UI elements`;
    case 'click': {
      const target = x !== null && y !== null
        ? `(${x}, ${y})`
        : elemIdx !== null
          ? `element #${elemIdx}`
          : targetApp;
      return loading ? `Clicking ${target}` : `Clicked ${target}`;
    }
    case 'drag': {
      const fromX = typeof args?.from_x === 'number' ? Math.round(args.from_x) : null;
      const fromY = typeof args?.from_y === 'number' ? Math.round(args.from_y) : null;
      const toX = typeof args?.to_x === 'number' ? Math.round(args.to_x) : null;
      const toY = typeof args?.to_y === 'number' ? Math.round(args.to_y) : null;
      const coords = fromX !== null && fromY !== null && toX !== null && toY !== null
        ? `(${fromX}, ${fromY}) → (${toX}, ${toY})`
        : targetApp;
      return loading ? `Dragging ${coords}` : `Dragged ${coords}`;
    }
    case 'press_key': {
      const key = firstString(args, ['key']);
      return loading
        ? `Pressing ${key ?? 'key'}`
        : `Pressed ${key ?? 'key'}`;
    }
    case 'type_text': {
      const text = typeof args?.text === 'string' ? truncateText(args.text, 28) : '';
      return loading
        ? (text ? `Typing "${text}"` : 'Typing text')
        : (text ? `Typed "${text}"` : 'Typed text');
    }
    case 'scroll': {
      const dir = firstString(args, ['direction']) ?? '';
      return loading
        ? `Scrolling ${dir}`.trim()
        : `Scrolled ${dir}`.trim();
    }
    case 'set_value': {
      const val = typeof args?.value === 'string' ? truncateText(args.value, 24) : '';
      return loading
        ? (val ? `Setting value "${val}"` : 'Setting value')
        : (val ? `Set value "${val}"` : 'Set value');
    }
    case 'select_option': {
      const opt = firstString(args, ['option']);
      return loading
        ? (opt ? `Selecting "${truncateText(opt, 24)}"` : 'Selecting option')
        : (opt ? `Selected "${truncateText(opt, 24)}"` : 'Selected option');
    }
    case 'focus_window':
      return loading ? 'Focusing window' : 'Focused window';
    case 'close_window':
      return loading ? 'Closing window' : 'Closed window';
    case 'minimize_window':
      return loading ? 'Minimizing window' : 'Minimized window';
    case 'maximize_window':
      return loading ? 'Maximizing window' : 'Maximized window';
    case 'restore_window':
      return loading ? 'Restoring window' : 'Restored window';
    case 'set_window_bounds':
      return loading ? 'Resizing window' : 'Resized window';
    case 'perform_secondary_action': {
      const act = firstString(args, ['action']);
      return loading ? `Running ${act ?? 'action'}` : `Ran ${act ?? 'action'}`;
    }
    default: {
      const label = toolName.replace(/[_-]+/g, ' ');
      return loading ? `Running ${label}` : `Ran ${label}`;
    }
  }
}

function formatArgsSummary(args: Record<string, unknown> | null): string | undefined {
  if (!args) return undefined;
  try {
    const json = JSON.stringify(args, null, 2);
    return json === '{}' ? undefined : json;
  } catch {
    return undefined;
  }
}

export function extractCuaStep(tc: ToolCallInfo): ComputerUseStep | null {
  const desc = describeCuaToolCall(tc);
  if (!desc) return null;

  const fromOutput = extractWindowAndAppFromText(desc.outputText);
  const fromArgs = cleanTargetAppName(firstString(desc.args, ['app'])) ?? extractAppFromBatchArgs(desc.args);
  const targetIdentityObj = asObjectRecord(desc.args?.target_identity);
  const targetWindowObj = asObjectRecord(targetIdentityObj?.window);
  const fromIdentity = cleanTargetAppName(firstString(targetWindowObj, ['app', 'app_name']));
  const windowFromIdentity = firstString(targetWindowObj, ['title']);

  const defaultScope = desc.serverId === OVERLAY_SERVER_ID ? 'Screen Selection' : 'Desktop';
  const appName = fromOutput.appName ?? fromArgs ?? fromIdentity ?? defaultScope;
  const windowTitle = fromOutput.windowTitle ?? windowFromIdentity;

  return {
    toolCallId: tc.id,
    toolName: desc.toolName,
    appName,
    windowTitle,
    // Piped arguments may contain private text. Show the action and actual item status only.
    actionLabel: desc.stdinLabel ?? formatCuaActionLabel(desc.toolName, desc.args, appName, tc.state === 'loading'),
    status: tc.state,
    screenshotPath: desc.screenshotPath,
    screenshotDataUrl: desc.screenshotDataUrl,
    argsSummary: desc.stdinLabel ? undefined : formatArgsSummary(desc.args),
    outputText: desc.outputText,
    errorMessage: desc.errorMessage,
    durationMs: desc.durationMs,
  };
}

function isGenericAppScope(appName: string): boolean {
  const normalized = appName.toLowerCase();
  return normalized === 'desktop' || normalized === 'screen selection';
}

function extractImageViewPath(tc: ToolCallInfo): string | undefined {
  if (tc.item?.type === 'imageView' && typeof tc.item.path === 'string' && tc.item.path.trim()) {
    return tc.item.path.trim();
  }
  if (tc.type === 'imageView' && typeof tc.details === 'string' && tc.details.trim()) {
    return tc.details.trim();
  }
  return undefined;
}

export function buildCuaArtifactsForToolCalls(toolCalls: ToolCallInfo[]): ComputerUseArtifactData[] {
  const rawSteps: ComputerUseStep[] = [];
  for (const tc of toolCalls) {
    const step = extractCuaStep(tc);
    if (step) {
      rawSteps.push(step);
      continue;
    }

    const imageViewPath = extractImageViewPath(tc);
    if (imageViewPath && rawSteps.length > 0) {
      const normalizedLower = imageViewPath.toLowerCase();
      const isComputerUseCapture = normalizedLower.includes('computer-use-') || normalizedLower.includes('overlay-scope-');
      for (let i = rawSteps.length - 1; i >= 0; i -= 1) {
        const candidate = rawSteps[i]!;
        if (!candidate.screenshotPath && !candidate.screenshotDataUrl && (isComputerUseCapture || i === rawSteps.length - 1)) {
          candidate.screenshotPath = imageViewPath;
          break;
        }
      }
    }
  }

  if (rawSteps.length === 0) {
    return [];
  }

  // Group by normalized app name while merging generic scopes ('Desktop' / 'Screen Selection')
  // into the primary concrete app step when one exists in the same tool group.
  const firstConcreteStep = rawSteps.find((step) => !isGenericAppScope(step.appName));
  const concreteApps = new Set(
    rawSteps
      .filter((step) => !isGenericAppScope(step.appName))
      .map((step) => step.appName.toLowerCase()),
  );
  const defaultAppName = firstConcreteStep?.appName ?? rawSteps[0]!.appName;

  const groupsByKey = new Map<string, ComputerUseStep[]>();
  const orderedKeys: string[] = [];

  for (const step of rawSteps) {
    const canFoldGeneric = isGenericAppScope(step.appName) && (
      concreteApps.size > 0
      || (!step.screenshotPath && !step.screenshotDataUrl && orderedKeys.length > 0)
    );
    const effectiveApp = canFoldGeneric ? defaultAppName : step.appName;
    const key = isGenericAppScope(step.appName) && concreteApps.size === 0
      ? 'desktop-or-selection'
      : effectiveApp.toLowerCase();

    if (!groupsByKey.has(key)) {
      groupsByKey.set(key, []);
      orderedKeys.push(key);
    }
    groupsByKey.get(key)!.push({
      ...step,
      appName: effectiveApp,
    });
  }

  return orderedKeys.map((key) => {
    const steps = groupsByKey.get(key)!;
    const concreteStep = steps.find((step) => !isGenericAppScope(step.appName));
    const preferredStep = steps.find((step) => step.toolName === 'get_app_state' || step.toolName === 'overlay_read_context') ?? steps[0]!;
    let latestScreenshotPath: string | undefined;
    let latestScreenshotDataUrl: string | undefined;
    let latestWindowTitle: string | undefined;

    for (const step of steps) {
      if (step.screenshotPath) {
        latestScreenshotPath = step.screenshotPath;
      }
      if (step.screenshotDataUrl) {
        latestScreenshotDataUrl = step.screenshotDataUrl;
      }
      if (step.windowTitle) {
        latestWindowTitle = step.windowTitle;
      }
    }

    // Backfill screenshot references onto subsequent steps in the same artifact
    // that did not capture a fresh frame on their own (e.g. click, type_text, computer_batch).
    let carriedPath: string | undefined;
    let carriedDataUrl: string | undefined;
    const enrichedSteps = steps.map((step) => {
      if (step.screenshotPath) carriedPath = step.screenshotPath;
      if (step.screenshotDataUrl) carriedDataUrl = step.screenshotDataUrl;
      return {
        ...step,
        screenshotPath: step.screenshotPath ?? carriedPath,
        screenshotDataUrl: step.screenshotDataUrl ?? carriedDataUrl,
      };
    });

    return {
      id: `cua-${steps[0]!.toolCallId}`,
      appName: concreteStep?.appName ?? preferredStep.appName,
      windowTitle: latestWindowTitle,
      steps: enrichedSteps,
      latestScreenshotPath,
      latestScreenshotDataUrl,
      activeStepIndex: enrichedSteps.length - 1,
    };
  });
}
