import type { MessageBoxOptions } from 'electron';
import { PROFILE_RECOVERY_DETAIL, PROFILE_RECOVERY_TITLE } from '../../shared/profileRecovery';

// Project restoration and startup writes run before a renderer exists.
export async function openStartupProfile(
  load: () => Promise<unknown>,
  prompt: (options: MessageBoxOptions) => Promise<{ response: number }>,
): Promise<boolean> {
  for (;;) {
    try {
      await load();
      return true;
    } catch {
      const { response } = await prompt({
        type: 'warning',
        message: PROFILE_RECOVERY_TITLE,
        detail: PROFILE_RECOVERY_DETAIL,
        buttons: ['Try again', 'Quit'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (response !== 0) return false;
    }
  }
}
