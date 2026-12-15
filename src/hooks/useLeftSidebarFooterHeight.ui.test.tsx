import { render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  LEFT_SIDEBAR_FOOTER_HEIGHT_VAR,
  useLeftSidebarFooterHeight,
} from './useLeftSidebarFooterHeight';

function Harness({ visible, height }: { visible: boolean; height: number }) {
  const footerRef = useRef<HTMLDivElement | null>(null);
  useLeftSidebarFooterHeight(footerRef, visible);

  if (!visible) return null;

  return (
    <div
      ref={(node) => {
        if (node) {
          vi.spyOn(node, 'getBoundingClientRect').mockReturnValue({
            height,
            width: 240,
            top: 600,
            bottom: 600 + height,
            left: 0,
            right: 240,
            x: 0,
            y: 600,
            toJSON: () => ({}),
          });
        }
        footerRef.current = node;
      }}
    >
      Settings
    </div>
  );
}

describe('useLeftSidebarFooterHeight', () => {
  afterEach(() => {
    document.documentElement.style.removeProperty(LEFT_SIDEBAR_FOOTER_HEIGHT_VAR);
  });

  test('sets CSS variable to rendered footer height and resets to 0px when hidden', () => {
    const { rerender, unmount } = render(<Harness visible={true} height={49} />);
    expect(document.documentElement.style.getPropertyValue(LEFT_SIDEBAR_FOOTER_HEIGHT_VAR)).toBe('49px');

    rerender(<Harness visible={false} height={49} />);
    expect(document.documentElement.style.getPropertyValue(LEFT_SIDEBAR_FOOTER_HEIGHT_VAR)).toBe('0px');

    unmount();
    expect(document.documentElement.style.getPropertyValue(LEFT_SIDEBAR_FOOTER_HEIGHT_VAR)).toBe('0px');
  });
});
