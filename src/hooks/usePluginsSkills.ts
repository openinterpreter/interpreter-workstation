import { useEffect } from 'react';

export function usePluginsSkills(loadSkills: () => Promise<void>) {
  useEffect(() => {
    void loadSkills();
  }, [loadSkills]);
}
