import { describe, expect, test } from 'bun:test';
import type { ToolServer } from '../api';
import type { McpStoreEntry } from '../components/tools/mcpStoreData';
import type { CodexPluginMarketplace } from '../../shared/types/plugin';
import type { SkillOption } from '../../shared/types/skill';
import { buildUnifiedPlugins } from './pluginsCatalog';

function makeSkill(name: string, source: SkillOption['source'] = 'global'): SkillOption {
  return {
    id: `skill-${name}`,
    name,
    title: name,
    description: `${name} skill description`,
    filePath: `/tmp/skills/${name}/SKILL.md`,
    dirPath: `/tmp/skills/${name}`,
    source,
  };
}

describe('pluginsCatalog', () => {
  test('curates sensible built-in plugins and hides internal runtime plumbing and bundled skill fragmentation', () => {
    const servers: ToolServer[] = [
      { id: 'builtin-interpreter', name: 'Interpreter CLI', description: 'Internal', state: { status: 'connected' } },
      { id: 'builtin-ask-user', name: 'Ask User', description: 'Internal', state: { status: 'connected' } },
      { id: 'builtin-cua-driver', name: 'Computer Use', description: 'CUA', state: { status: 'connected' } },
      { id: 'builtin-transcribe', name: 'Transcribe', description: 'Whisper', state: { status: 'connected' } },
      { id: 'linear', name: 'Linear', description: 'Linear MCP', state: { status: 'connected' }, config: { transport: 'http', url: 'https://mcp.linear.app/mcp' } },
    ];

    const skills: SkillOption[] = [
      makeSkill('pdf'),
      makeSkill('doc'),
      makeSkill('spreadsheets'),
      makeSkill('slides'),
      makeSkill('browser-control'),
      makeSkill('playwright'),
      makeSkill('computer-use'),
      makeSkill('screenshot'),
      makeSkill('transcribe'),
      makeSkill('media-creation'),
      makeSkill('settings'),
      makeSkill('skill-creator'),
      makeSkill('team-standup', 'project'),
    ];

    const storeEntries: McpStoreEntry[] = [
      { id: 'linear', name: 'Linear', description: 'Issues', url: 'https://mcp.linear.app/mcp', domain: 'linear.app', transport: 'http', category: 'productivity' },
      { id: 'atlassian', name: 'Atlassian', description: 'Jira', url: 'https://mcp.atlassian.com/v1/mcp', domain: 'atlassian.com', transport: 'http', category: 'productivity' },
    ];

    const codexMarketplaces: CodexPluginMarketplace[] = [
      {
        name: 'openai-curated-remote',
        path: null,
        displayName: 'OpenAI Marketplace',
        isRemote: true,
        totalPluginCount: 1,
        plugins: [
          {
            id: 'app-atlassian@openai-curated-remote',
            remotePluginId: 'plugin_atlassian',
            version: '2.0.0',
            localVersion: null,
            name: 'atlassian',
            marketplaceName: 'openai-curated-remote',
            marketplacePath: null,
            source: { type: 'remote' },
            installed: false,
            installedAt: null,
            enabled: false,
            installPolicy: 'AVAILABLE',
            authPolicy: 'ON_INSTALL',
            availability: 'AVAILABLE',
            eligiblePlanTypes: null,
            interface: {
              displayName: 'Atlassian',
              shortDescription: 'Jira, Confluence, Loom & more',
              longDescription: null,
              developerName: 'Atlassian Pty Ltd',
              category: 'Productivity',
              capabilities: [],
              websiteUrl: 'https://www.atlassian.com',
              privacyPolicyUrl: null,
              termsOfServiceUrl: null,
              defaultPrompt: null,
              brandColor: null,
              composerIcon: null,
              composerIconUrl: null,
              logo: null,
              logoDark: null,
              logoUrl: 'https://example.com/atlassian-light.png',
              logoUrlDark: 'https://example.com/atlassian-dark.png',
              screenshots: [],
              screenshotUrls: [],
            },
            keywords: ['jira'],
            featured: true,
          },
        ],
      },
    ];

    const plugins = buildUnifiedPlugins({
      servers,
      storeEntries,
      skills,
      codexMarketplaces,
    });

    const ids = plugins.map((p) => p.id);
    // Built-in core capabilities grouped cleanly
    expect(ids).toContain('builtin:office-documents');
    expect(ids).toContain('builtin:browser-control');
    expect(ids).toContain('builtin:computer-use');
    expect(ids).toContain('builtin:audio-transcription');
    expect(ids).toContain('builtin:media-studio');

    // Internal plumbing never leaked
    expect(plugins.some((p) => p.name === 'Interpreter CLI' || p.name === 'Ask User')).toBe(false);
    expect(plugins.some((p) => p.slug === 'settings' || p.slug === 'skill-creator')).toBe(false);
    // Bundled office skills grouped inside Office Documents, not separate cards
    expect(plugins.some((p) => p.id === 'skill:skill-pdf' || p.id === 'skill:skill-doc')).toBe(false);
    const office = plugins.find((p) => p.id === 'builtin:office-documents');
    expect(office?.skills.map((s) => s.name)).toEqual(['doc', 'spreadsheets', 'slides', 'pdf']);
    expect(office?.iconKey).toBe('office-documents');

    // User workspace custom skill preserved cleanly
    expect(plugins.some((p) => p.slug === 'team-standup' && p.source === 'workspace')).toBe(true);

    // Atlassian deduplicated in favor of Codex marketplace plugin with rich logoUrlDark
    const atlassians = plugins.filter((p) => p.slug === 'atlassian');
    expect(atlassians).toHaveLength(1);
    expect(atlassians[0].logoUrlDark).toBe('https://example.com/atlassian-dark.png');
    expect(atlassians[0].codexPlugin?.id).toBe('app-atlassian@openai-curated-remote');

    // Every plugin has a defined iconKey
    expect(plugins.every((p) => Boolean(p.iconKey))).toBe(true);
  });
});
