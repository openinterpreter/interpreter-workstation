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

  test('syncs light and dark themes cleanly with neutral backgrounds and clears top controls', () => {
    expect(SIMPLE_INTERFACE_COMPONENT_CSS).toContain('html[data-io-theme="light"]');
    expect(SIMPLE_INTERFACE_COMPONENT_CSS).toContain('html[data-io-theme="dark"]');
    expect(SIMPLE_INTERFACE_COMPONENT_CSS).toContain('--io-canvas: #141414');
    expect(SIMPLE_INTERFACE_COMPONENT_CSS).toContain('--io-canvas: #f7f7f6');
    expect(SIMPLE_INTERFACE_COMPONENT_CSS).toContain('html:not([data-io-theme="light"])');
    expect(SIMPLE_INTERFACE_COMPONENT_CSS).toContain('clamp(48px, 5vw, 76px)');
    expect(SIMPLE_INTERFACE_DESIGN_SKILL).toContain('public/images/');
    expect(SIMPLE_INTERFACE_DESIGN_SKILL).toContain('<ImageGrid');
    expect(SIMPLE_INTERFACE_DESIGN_SKILL).toContain('<WebClip');
  });
});
