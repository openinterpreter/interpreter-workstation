import { useEffect } from 'react';
import type { MotionValue } from 'motion/react';

export function useResettableDragPosition(
  dragX: MotionValue<number>,
  dragY: MotionValue<number>,
  resetKey: string | null | undefined,
): void {
  useEffect(() => {
    dragX.set(0);
    dragY.set(0);
  }, [dragX, dragY, resetKey]);
}
