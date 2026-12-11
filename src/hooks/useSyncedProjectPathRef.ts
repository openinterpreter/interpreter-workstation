import { useEffect } from 'react';

export function useSyncedProjectPathRef(
  projectPath: string | null | undefined,
  projectPathRef: React.MutableRefObject<string | null>,
) {
  useEffect(() => {
    if (projectPath) {
      projectPathRef.current = projectPath;
    }
  }, [projectPath, projectPathRef]);
}
