import { useEffect } from 'react';
import { getFileUrl } from '../ipc';

export function useComputerUseViewerState({
  stepCount,
  selectedStepIndex,
  setSelectedStepIndex,
  lastStepCountRef,
  screenshotPath,
  setResolvedFileUrl,
  setImageLoadError,
}: {
  stepCount: number;
  selectedStepIndex: number;
  setSelectedStepIndex: (index: number) => void;
  lastStepCountRef: React.MutableRefObject<number>;
  screenshotPath?: string | null;
  setResolvedFileUrl: (url: string | null) => void;
  setImageLoadError: (value: boolean) => void;
}) {
  useEffect(() => {
    const prevCount = lastStepCountRef.current;
    if (stepCount > prevCount) {
      const wasAtTail = selectedStepIndex >= prevCount - 1;
      if (wasAtTail) {
        setSelectedStepIndex(Math.max(0, stepCount - 1));
      }
    } else if (selectedStepIndex >= stepCount) {
      setSelectedStepIndex(Math.max(0, stepCount - 1));
    }
    lastStepCountRef.current = stepCount;
  }, [lastStepCountRef, selectedStepIndex, setSelectedStepIndex, stepCount]);

  useEffect(() => {
    if (!screenshotPath) {
      setResolvedFileUrl(null);
      return;
    }

    let cancelled = false;
    setImageLoadError(false);
    getFileUrl(screenshotPath)
      .then((url) => {
        if (!cancelled) {
          setResolvedFileUrl(url);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResolvedFileUrl(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [screenshotPath, setImageLoadError, setResolvedFileUrl]);
}
