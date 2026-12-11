import type {
  AxBounds,
  AxElementFilter,
  AxElementListResult,
  AxElementRef,
  AxElementTarget,
} from '../../../../shared/types/axElements';
import type { ToolCallResponse } from '../../toolTypes';

export const DEFAULT_AX_TREE_LINE_LIMIT = 120;
export const MAX_AX_TREE_LINE_LIMIT = 500;
const AX_TREE_LINE_MAX_LENGTH = 220;

const UI_ELEMENT_BOUNDS_RE = /bounds=\{x=(-?\d+(?:\.\d+)?), y=(-?\d+(?:\.\d+)?), width=(\d+(?:\.\d+)?), height=(\d+(?:\.\d+)?), coordinate_space=screen_points\}/;
const UI_ELEMENT_INDEX_ROLE_RE = /(?:^|\s)-\s*\[(\d+)\]\s+([^\s]+)|^\s*(\d+)\s+([^\s]+)/;
const INTERACTIVE_AX_ROLE_RE = /\b(?:AX(?:TextField|TextArea|ComboBox|PopUpButton|CheckBox|RadioButton|Button|Slider|MenuItem|Link)|text field|text area|combo box|pop(?: |-)?up button|check ?box|radio button|button|slider|menu item|link)\b/i;
const INTERACTIVE_AX_ACTION_RE = /\b(?:set_value|click|press|toggle|show menu)\b/i;
const QUOTED_TITLE_AFTER_ROLE_RE = /(?:-\s*\[\d+\]|\d+)\s+[^\s]+\s+"((?:[^"\\]|\\.)*)"/;
const QUOTED_VALUE_RE = /(?:\[\s*value=|(?:\bvalue=))"((?:[^"\\]|\\.)*)"/i;
const AX_VALUE_RE = /\bAXValue=([^\s\]]+)/;
const ACTIONS_RE = /\[actions=\[([^\]]*)\]\]/i;

export const CUA_UI_ELEMENT_LINE_RE = /^ref=element_index:(\d+) element_index=(\d+) role=([^\s]+) bounds=\{x=(-?\d+(?:\.\d+)?), y=(-?\d+(?:\.\d+)?), width=(\d+(?:\.\d+)?), height=(\d+(?:\.\d+)?), coordinate_space=screen_points\} raw=(.+)$/;

function unescapeQuotedSegment(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
}

export function compactAxTreeLine(line: string): string {
  const compact = line.replace(/\s+/g, ' ').trim();
  return compact.length > AX_TREE_LINE_MAX_LENGTH
    ? `${compact.slice(0, AX_TREE_LINE_MAX_LENGTH - 1)}...`
    : compact;
}

export function axRegionsIntersect(left: AxBounds, right: AxBounds): boolean {
  return left.x < right.x + right.width
    && left.x + left.width > right.x
    && left.y < right.y + right.height
    && left.y + left.height > right.y;
}

export function extractAxElementMetadata(rawLine: string, role: string): {
  label: string;
  value: string | null;
  actions: string[];
} {
  const titleMatch = QUOTED_TITLE_AFTER_ROLE_RE.exec(rawLine);
  const quotedTitle = titleMatch ? unescapeQuotedSegment(titleMatch[1]).trim() : '';

  const valueMatch = QUOTED_VALUE_RE.exec(rawLine);
  const axValueMatch = !valueMatch ? AX_VALUE_RE.exec(rawLine) : null;
  const value = valueMatch
    ? unescapeQuotedSegment(valueMatch[1])
    : axValueMatch
      ? axValueMatch[1]
      : null;

  const actionsMatch = ACTIONS_RE.exec(rawLine);
  const actions = actionsMatch
    ? actionsMatch[1]
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];

  const label = quotedTitle || (value && value.trim()) || role || rawLine;
  return { label, value, actions };
}

function isInteractiveAxElement(element: Pick<AxElementRef, 'role' | 'actions' | 'rawLine'>): boolean {
  if (INTERACTIVE_AX_ROLE_RE.test(element.role) || INTERACTIVE_AX_ROLE_RE.test(element.rawLine)) {
    return true;
  }
  if (INTERACTIVE_AX_ACTION_RE.test(element.rawLine)) {
    return true;
  }
  return Boolean(element.actions && element.actions.length > 0);
}

export interface ParseCuaTreeMarkdownOptions extends AxElementFilter {
  target?: AxElementTarget;
  defaultLimit?: number;
}

export function parseCuaTreeMarkdownElements(
  markdown: string | undefined,
  options: ParseCuaTreeMarkdownOptions = {},
): AxElementRef[] {
  if (!markdown) return [];

  const region = options.region ?? null;
  const roleFilter = options.role?.trim().toLowerCase() || '';
  const queryFilter = options.query?.trim().toLowerCase() || '';
  const interactiveOnly = Boolean(options.interactiveOnly);
  const defaultLimit = options.defaultLimit ?? DEFAULT_AX_TREE_LINE_LIMIT;
  const limit = Math.max(1, Math.min(options.maxElements ?? defaultLimit, MAX_AX_TREE_LINE_LIMIT));

  const elements: AxElementRef[] = [];
  for (const line of markdown.split('\n')) {
    const boundsMatch = UI_ELEMENT_BOUNDS_RE.exec(line);
    if (!boundsMatch) continue;
    const indexMatch = UI_ELEMENT_INDEX_ROLE_RE.exec(line);
    if (!indexMatch) continue;

    const elementIndex = Number(indexMatch[1] ?? indexMatch[3]);
    const role = indexMatch[2] ?? indexMatch[4];
    if (!Number.isInteger(elementIndex) || !role) continue;

    const bounds: AxBounds = {
      x: Number(boundsMatch[1]),
      y: Number(boundsMatch[2]),
      width: Number(boundsMatch[3]),
      height: Number(boundsMatch[4]),
    };
    if (region && !axRegionsIntersect(bounds, region)) continue;

    const rawLine = compactAxTreeLine(line);
    const meta = extractAxElementMetadata(rawLine, role);
    const candidate: AxElementRef = {
      ref: `element_index:${elementIndex}`,
      elementIndex,
      role,
      label: meta.label,
      value: meta.value,
      actions: meta.actions,
      bounds,
      coordinateSpace: 'screen_points',
      rawLine,
      ...(options.target ? { target: options.target } : {}),
    };

    if (roleFilter && !candidate.role.toLowerCase().includes(roleFilter)) {
      continue;
    }
    if (interactiveOnly && !isInteractiveAxElement(candidate)) {
      continue;
    }
    if (queryFilter) {
      const haystack = `${candidate.label}\n${candidate.value ?? ''}\n${candidate.role}\n${candidate.rawLine}`.toLowerCase();
      if (!haystack.includes(queryFilter)) {
        continue;
      }
    }

    elements.push(candidate);
    if (elements.length >= limit) {
      break;
    }
  }

  return elements;
}

export function formatCuaUiElementsResponse(result: AxElementListResult): ToolCallResponse {
  const lines = ['CUA UI elements (coordinate_space=screen_points)'];
  lines.push(`Target: app="${result.target.app}" pid=${result.target.pid} window_id=${result.target.windowId}`);
  lines.push(`Window: "${result.target.title || result.target.app}"`);
  lines.push('Coordinate metadata: coordinate_space=screen_points display_id=unreported_by_cua_driver scale_factor=unreported_by_cua_driver');
  if (typeof result.snapshotTurnId === 'number') {
    lines.push(`Snapshot: turn_id=${result.snapshotTurnId}`);
  }
  if (typeof result.snapshotElementCount === 'number') {
    lines.push(`Snapshot element_count=${result.snapshotElementCount}`);
  }
  if (result.region) {
    lines.push(`Region filter: x=${result.region.x} y=${result.region.y} width=${result.region.width} height=${result.region.height}`);
  }
  if (result.filter?.role) {
    lines.push(`Role filter: ${result.filter.role}`);
  }
  if (result.filter?.query) {
    lines.push(`Query filter: ${JSON.stringify(result.filter.query)}`);
  }
  lines.push('Refs are snapshot-scoped element_index values. Call get_ui_elements or get_app_state again after the UI changes.');
  lines.push('<ui_elements>');
  for (const element of result.elements) {
    lines.push([
      `ref=${element.ref || `element_index:${element.elementIndex}`}`,
      `element_index=${element.elementIndex}`,
      `role=${element.role}`,
      `bounds={x=${element.bounds.x}, y=${element.bounds.y}, width=${element.bounds.width}, height=${element.bounds.height}, coordinate_space=screen_points}`,
      `raw=${JSON.stringify(element.rawLine)}`,
    ].join(' '));
  }
  if (result.elements.length === 0) {
    lines.push('No bounded actionable UI elements observed.');
  }
  lines.push('</ui_elements>');
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
  };
}

export interface ParsedCuaUiElementTextRef {
  ref: string;
  elementIndex: number;
  role: string;
  bounds: AxBounds;
  rawLine: string;
  displayLabel: string;
  value: string | null;
  actions: string[];
}

export function parseCuaUiElementsText(text: string): ParsedCuaUiElementTextRef[] {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trim() === '<ui_elements>');
  const end = lines.findIndex((line, index) => index > start && line.trim() === '</ui_elements>');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('CUA get_ui_elements output missing <ui_elements> block.');
  }

  const elements: ParsedCuaUiElementTextRef[] = [];
  for (const rawEntry of lines.slice(start + 1, end)) {
    const line = rawEntry.trim();
    if (!line || line === 'No bounded actionable UI elements observed.') {
      continue;
    }
    const match = CUA_UI_ELEMENT_LINE_RE.exec(line);
    if (!match) {
      throw new Error(`CUA get_ui_elements returned an unrecognized element line: ${line}`);
    }
    const refIndex = Number(match[1]);
    const elementIndex = Number(match[2]);
    if (refIndex !== elementIndex) {
      throw new Error(`CUA get_ui_elements returned mismatched ref indexes: ${line}`);
    }

    let rawLine: unknown;
    try {
      rawLine = JSON.parse(match[8]);
    } catch {
      rawLine = null;
    }
    if (typeof rawLine !== 'string' || rawLine.trim().length === 0) {
      throw new Error('CUA get_ui_elements returned an invalid raw element label.');
    }
    const trimmedRaw = rawLine.trim();
    const role = match[3];
    const meta = extractAxElementMetadata(trimmedRaw, role);

    elements.push({
      ref: `element_index:${elementIndex}`,
      elementIndex,
      role,
      bounds: {
        x: Number(match[4]),
        y: Number(match[5]),
        width: Number(match[6]),
        height: Number(match[7]),
      },
      rawLine: trimmedRaw,
      displayLabel: meta.label,
      value: meta.value,
      actions: meta.actions,
    });
  }
  return elements;
}

export function formatCuaAxElementsAsContextText(
  elements: Array<{ elementIndex?: number; role: string; label: string; rawLine?: string }>,
): string {
  if (!elements.length) {
    return '';
  }
  return elements
    .map((el) => el.rawLine || `[${el.elementIndex ?? '?'}] ${el.role} ${JSON.stringify(el.label)}`)
    .join('\n');
}
