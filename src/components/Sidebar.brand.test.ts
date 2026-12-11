import { describe, expect, test } from 'bun:test';
import { shouldShowSidebarBrandLabel } from './Sidebar';

describe('shouldShowSidebarBrandLabel', () => {
  test('hides duplicate sidebar brand text on win32 where custom title menus sit', () => {
    expect(shouldShowSidebarBrandLabel('win32')).toBe(false);
  });

  test('shows sidebar brand text on darwin and linux', () => {
    expect(shouldShowSidebarBrandLabel('darwin')).toBe(true);
    expect(shouldShowSidebarBrandLabel('linux')).toBe(true);
  });
});
