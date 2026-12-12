import type { McpTransportType } from '../../server/tools/mcpTypes';

export type DiscoveredPluginSource = 'claude-desktop' | 'claude-code' | 'codex' | 'cursor';

export interface DiscoveredMcp {
  id: string;
  name: string;
  source: DiscoveredPluginSource;
  transport: McpTransportType;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  oauthResource?: string;
}

export interface DiscoveredSkill {
  id: string;
  name: string;
  description: string;
  source: DiscoveredPluginSource;
  path: string;
  kind: 'skill' | 'plugin';
}

export interface McpDiscoverySourceStatus {
  found: boolean;
  path: string;
}

export interface McpDiscoveryResult {
  discovered: DiscoveredMcp[];
  discoveredSkills: DiscoveredSkill[];
  sources: {
    claudeDesktop: McpDiscoverySourceStatus;
    claudeCode: McpDiscoverySourceStatus;
    codex: McpDiscoverySourceStatus;
    cursor: McpDiscoverySourceStatus;
  };
}
