import { describe, expect, test } from 'bun:test';
import type { ToolServer } from '../api';
import type { McpStoreEntry } from '../components/tools/mcpStoreData';
import type { SkillOption } from '../../shared/types/skill';
import { buildUnifiedPlugins, getPluginCapabilityLabel } from './pluginsCatalog';

describe('pluginsCatalog', () => {
  test('merges matching connector and skill into a single Skill + Connector plugin', () => {
    const servers: ToolServer[] = [
      {
        id: 'linear',
        name: 'Linear',
        description: 'Linear MCP connector',
        state: { status: 'connected' },
        config: { transport: 'http', url: 'https://mcp.linear.app/mcp' },
      },
      {
        id: 'builtin-files',
        name: 'Files',
        description: 'Read and edit files',
        state: { status: 'connected' },
      },
    ];

    const skills: SkillOption[] = [
      {
        id: 'skill-linear',
        name: 'linear',
        title: 'Linear',
        description: 'Linear workflow skill',
        filePath: '/tmp/.agents/skills/linear/SKILL.md',
        dirPath: '/tmp/.agents/skills/linear',
        source: 'project',
      },
      {
        id: 'skill-pdf',
        name: 'pdf-review',
        title: 'PDF Review',
        description: 'Review PDF contracts',
        filePath: '/tmp/.agents/skills/pdf-review/SKILL.md',
        dirPath: '/tmp/.agents/skills/pdf-review',
        source: 'global',
      },
    ];

    const storeEntries: McpStoreEntry[] = [
      {
        id: 'linear',
        name: 'Linear',
        description: 'Issues & projects',
        url: 'https://mcp.linear.app/mcp',
        domain: 'linear.app',
        transport: 'http',
        category: 'productivity',
      },
      {
        id: 'notion',
        name: 'Notion',
        description: 'Pages & databases',
        url: 'https://mcp.notion.com/mcp',
        domain: 'notion.com',
        transport: 'http',
        category: 'productivity',
      },
    ];

    const plugins = buildUnifiedPlugins({ servers, storeEntries, skills });
    const linear = plugins.find((p) => p.slug === 'linear');
    const pdf = plugins.find((p) => p.slug === 'pdf-review');
    const notion = plugins.find((p) => p.slug === 'notion');
    const files = plugins.find((p) => p.slug === 'files');

    expect(linear).toBeDefined();
    expect(linear?.capabilities).toEqual(['connector', 'skill']);
    expect(getPluginCapabilityLabel(linear!.capabilities)).toBe('Skill + Connector');
    expect(linear?.installed).toBe(true);

    expect(pdf?.capabilities).toEqual(['skill']);
    expect(getPluginCapabilityLabel(pdf!.capabilities)).toBe('Skill');
    expect(pdf?.source).toBe('personal');

    expect(notion?.capabilities).toEqual(['connector']);
    expect(notion?.installed).toBe(false);
    expect(notion?.source).toBe('catalog');

    expect(files?.source).toBe('builtin');
    // Installed Skill + Connector sorts first among installed items
    expect(plugins[0].slug).toBe('linear');
  });
});
