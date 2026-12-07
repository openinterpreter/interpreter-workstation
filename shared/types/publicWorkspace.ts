export type PublicWorkspaceCapability = 'browse' | 'read';

export type PublicWorkspaceEntry = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  modifiedAt: number;
};

export type PublicWorkspaceListing = {
  schemaVersion: 1;
  name: string;
  path: string;
  capabilities: PublicWorkspaceCapability[];
  entries: PublicWorkspaceEntry[];
  /** Present only when the listing was cut short (entry cap or scan limit). */
  truncated?: true;
};
