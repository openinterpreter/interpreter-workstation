export type PhoneCommand =
  | { action: 'status' | 'reveal' }
  | { action: 'hide' | 'revoke'; id: string };

export type PhoneStatus = {
  state: 'offline' | 'noPrimary' | 'ready';
  phones: { id: string; createdAt: string; lastSeenAt: string | null }[];
  invitation?: { id: string; url: string; image: string; expiresAt: string };
};

export type ClearPrimaryRequest = {
  expectedThreadId: string;
  expectedWorkspace: string;
  profileId: string;
  destinationRevision: string;
};

export type ConversationAction = { action: 'primary' } | { action: 'interface'; threadId: string };
export type ConversationTarget = { threadId: string; workspace: string; path: string; label: string };
