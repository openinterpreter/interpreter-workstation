import type { BrowserWindow } from 'electron';

type PromptWindow = Pick<BrowserWindow,
  'isDestroyed' | 'isFocused' | 'isVisible' | 'isMinimized' | 'minimize' | 'restore'>
  & Pick<NodeJS.EventEmitter, 'once' | 'off'>;

export function isElevatedSetup(platform: NodeJS.Platform, request: {
  method: string; path: string; body?: unknown;
}): boolean {
  return platform === 'win32' && request.method === 'POST'
    && request.path === '/api/ipc/nativeTools/setupWindowsSandbox'
    && Array.isArray(request.body) && request.body.length === 1 && request.body[0] === 'elevated';
}

// The runtime opens the Windows prompt and accepts no parent HWND. Yield only
// the initiating window. Its normal focus event lets the UI recheck status.
// Neither returning to the window nor a timeout is a setup result.
export function createSandboxPrompt<T>() {
  let active: { owner: PromptWindow; result: Promise<T> } | undefined;

  return async (owner: PromptWindow, forward: () => Promise<T>): Promise<T> => {
    if (active) {
      if (active.owner === owner) return active.result;
      throw new Error('Windows setup is already in progress in another window.');
    }
    if (owner.isDestroyed() || !owner.isVisible() || !owner.isFocused() || owner.isMinimized()) {
      throw new Error('Return to Interpreter to start Windows setup.');
    }

    let restore = true;
    const relinquish = () => { restore = false; };
    owner.once('restore', relinquish);
    owner.once('hide', relinquish);
    try {
      owner.minimize();
      const result = forward();
      active = { owner, result };
      return await result;
    } finally {
      active = undefined;
      owner.off('restore', relinquish);
      owner.off('hide', relinquish);
      if (restore && !owner.isDestroyed() && owner.isMinimized()) owner.restore();
    }
  };
}
