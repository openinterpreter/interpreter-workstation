import { createContext } from 'react';

// Only the existing notice can start setup. Consumers can reopen it after dismissal.
export const WindowsSetupContext = createContext<{
  reopen?: () => void;
  noticeVisible?: boolean;
  awaitingResult: boolean;
} | null>(null);
