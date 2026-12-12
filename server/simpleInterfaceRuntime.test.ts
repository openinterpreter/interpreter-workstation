import { describe, expect, test } from 'bun:test';
import {
  SIMPLE_INTERFACE_COMPONENT_CSS,
  SIMPLE_INTERFACE_RUNTIME_MODULE,
} from './simpleInterfaceRuntime';
import { SIMPLE_INTERFACE_DESIGN_SKILL } from './simpleInterfaceSkill';

describe('simpleInterfaceRuntime WebClip SDK', () => {
  test('exports WebClip component, styles, catalog entry, and skill docs', () => {
    expect(SIMPLE_INTERFACE_RUNTIME_MODULE).toContain('export function WebClip(');
    expect(SIMPLE_INTERFACE_RUNTIME_MODULE).toContain("'WebClip'");
    expect(SIMPLE_INTERFACE_RUNTIME_MODULE).toContain('bridge().browser');
    expect(SIMPLE_INTERFACE_COMPONENT_CSS).toContain('.io-webclip');
    expect(SIMPLE_INTERFACE_COMPONENT_CSS).toContain('.io-webclip-stage');
    expect(SIMPLE_INTERFACE_DESIGN_SKILL).toContain('<WebClip');
    expect(SIMPLE_INTERFACE_DESIGN_SKILL).toContain('src/App.jsx');
  });
});
