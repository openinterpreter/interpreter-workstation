import { describe, expect, test } from 'bun:test';
import {
  formatCuaAxElementsAsContextText,
  formatCuaUiElementsResponse,
  parseCuaTreeMarkdownElements,
  parseCuaUiElementsText,
} from './axTree';

const SAMPLE_MARKDOWN = [
  'application Notes',
  '\t- [2] AXCheckBox "Broker letter" bounds={x=100, y=120, width=180, height=22, coordinate_space=screen_points} [actions=[AXPress]]',
  '\t- [3] AXTextField "Search notes" [value="Q4 budget"] bounds={x=120, y=150, width=300, height=32, coordinate_space=screen_points} [actions=[set_value]]',
  '\t- [4] AXButton "Submit" bounds={x=520, y=650, width=92, height=36, coordinate_space=screen_points} [actions=[AXPress]]',
  '\t- [5] AXGroup "Container" bounds={x=90, y=100, width=550, height=620, coordinate_space=screen_points}',
].join('\n');

describe('TryCUA unified AX tree parser and formatter', () => {
  test('parses markdown elements with structured label, value, actions, and ref', () => {
    const elements = parseCuaTreeMarkdownElements(SAMPLE_MARKDOWN);
    expect(elements).toHaveLength(4);
    expect(elements[0]).toMatchObject({
      ref: 'element_index:2',
      elementIndex: 2,
      role: 'AXCheckBox',
      label: 'Broker letter',
      actions: ['AXPress'],
      coordinateSpace: 'screen_points',
    });
    expect(elements[1]).toMatchObject({
      ref: 'element_index:3',
      elementIndex: 3,
      role: 'AXTextField',
      label: 'Search notes',
      value: 'Q4 budget',
      actions: ['set_value'],
    });
  });

  test('supports region, role, query, interactiveOnly, and maxElements filters', () => {
    expect(parseCuaTreeMarkdownElements(SAMPLE_MARKDOWN, {
      region: { x: 110, y: 148, width: 320, height: 50 },
      interactiveOnly: true,
    }).map((e) => e.elementIndex)).toEqual([3]);

    expect(parseCuaTreeMarkdownElements(SAMPLE_MARKDOWN, {
      role: 'button',
    }).map((e) => e.elementIndex)).toEqual([4]);

    expect(parseCuaTreeMarkdownElements(SAMPLE_MARKDOWN, {
      query: 'q4 budget',
    }).map((e) => e.elementIndex)).toEqual([3]);

    expect(parseCuaTreeMarkdownElements(SAMPLE_MARKDOWN, {
      maxElements: 2,
    })).toHaveLength(2);
  });

  test('round-trips through formatCuaUiElementsResponse and parseCuaUiElementsText', () => {
    const elements = parseCuaTreeMarkdownElements(SAMPLE_MARKDOWN, {
      region: { x: 100, y: 110, width: 350, height: 100 },
      interactiveOnly: true,
    });
    const response = formatCuaUiElementsResponse({
      source: 'cua-driver',
      target: { app: 'Notes', pid: 123, windowId: 456, title: 'Notes' },
      coordinateSpace: 'screen_points',
      region: { x: 100, y: 110, width: 350, height: 100 },
      elements,
    });
    const text = (response.content[0] as { text: string }).text;
    const reparsed = parseCuaUiElementsText(text);
    expect(reparsed).toHaveLength(2);
    expect(reparsed[0]).toMatchObject({
      ref: 'element_index:2',
      elementIndex: 2,
      role: 'AXCheckBox',
      displayLabel: 'Broker letter',
      actions: ['AXPress'],
    });
    expect(formatCuaAxElementsAsContextText(elements)).toContain('AXTextField "Search notes"');
  });
});
