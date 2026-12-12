import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { discoverMcps, importDiscoveredSkill } from './mcpDiscovery';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('plugin & MCP discovery', () => {
  test('discovers Claude Desktop, Claude Code root + project MCPs, Codex TOML MCPs, and skills', async () => {
    const homeDir = createTempDir('oi-home-');
    const appDataDir = createTempDir('oi-appdata-');

    // Claude Desktop (Windows path)
    const claudeDesktopDir = join(appDataDir, 'Claude');
    mkdirSync(claudeDesktopDir, { recursive: true });
    writeFileSync(
      join(claudeDesktopDir, 'claude_desktop_config.json'),
      JSON.stringify({
        mcpServers: {
          filesystem: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-filesystem', 'C:\Users\demo'],
          },
        },
      }),
    );

    // Claude Code root + projects MCPs + skills + enabledPlugins
    writeFileSync(
      join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          notion: {
            type: 'http',
            url: 'https://mcp.notion.com/mcp',
            headers: { Authorization: 'Bearer token' },
          },
        },
        projects: {
          '/work/app': {
            mcpServers: {
              linear: {
                command: 'npx',
                args: ['-y', 'linear-mcp'],
                env: { LINEAR_KEY: 'abc' },
              },
            },
          },
        },
      }),
    );

    mkdirSync(join(homeDir, '.claude', 'skills', 'release-notes'), { recursive: true });
    writeFileSync(
      join(homeDir, '.claude', 'skills', 'release-notes', 'SKILL.md'),
      `---
name: "Release Notes"
description: Draft concise customer-facing release notes
---
# Release Notes
`,
    );
    writeFileSync(
      join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        enabledPlugins: {
          'frontend-design@claude-plugins-official': true,
          'disabled-plugin@example': false,
        },
      }),
    );

    // Codex config.toml + ~/.codex/skills + ~/.agents/skills
    mkdirSync(join(homeDir, '.codex', 'skills', 'quarterly-okr-writer'), { recursive: true });
    writeFileSync(
      join(homeDir, '.codex', 'config.toml'),
      `[mcp_servers.playwright]
command = "npx"
args = ["-y", "@playwright/mcp@latest"]

[mcp_servers.playwright.env]
PLAYWRIGHT_HEADLESS = "1"

[mcp_servers."github-enterprise"]
url = "https://mcp.github.example/mcp"

[mcp_servers."github-enterprise".http_headers]
X-Custom = "ok"
`,
    );
    writeFileSync(
      join(homeDir, '.codex', 'skills', 'quarterly-okr-writer', 'SKILL.md'),
      `---
name: quarterly-okr-writer
description: Write crisp quarterly OKRs and metrics
---
`,
    );
    mkdirSync(join(homeDir, '.agents', 'skills', 'xlsx-helper'), { recursive: true });
    writeFileSync(
      join(homeDir, '.agents', 'skills', 'xlsx-helper', 'SKILL.md'),
      `---
name: xlsx-helper
description: Build clean financial spreadsheets
---
`,
    );

    const result = await discoverMcps({
      homeDir,
      platform: 'win32',
      appDataDir,
    });

    expect(result.sources.claudeDesktop.found).toBe(true);
    expect(result.sources.claudeCode.found).toBe(true);
    expect(result.sources.codex.found).toBe(true);
    expect(result.sources.cursor.found).toBe(false);

    expect(result.discovered.map((item) => [item.name, item.source, item.transport])).toEqual([
      ['filesystem', 'claude-desktop', 'stdio'],
      ['notion', 'claude-code', 'http'],
      ['linear', 'claude-code', 'stdio'],
      ['playwright', 'codex', 'stdio'],
      ['github-enterprise', 'codex', 'http'],
    ]);

    expect(result.discoveredSkills.map((item) => [item.name, item.source, item.kind])).toEqual([
      ['Release Notes', 'claude-code', 'skill'],
      ['frontend-design', 'claude-code', 'plugin'],
      ['quarterly-okr-writer', 'codex', 'skill'],
      ['xlsx-helper', 'codex', 'skill'],
    ]);
  });

  test('imports discovered skill directory into target global skills root', async () => {
    const srcRoot = createTempDir('oi-skill-src-');
    const dstRoot = createTempDir('oi-skill-dst-');
    const skillDir = join(srcRoot, 'quarterly-okr-writer');
    mkdirSync(join(skillDir, 'references'), { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: Quarterly OKR Writer\n---\nInstructions');
    writeFileSync(join(skillDir, 'references', 'rubric.md'), 'OKR rubric');

    const imported = await importDiscoveredSkill(skillDir, 'Quarterly OKR Writer', dstRoot);

    expect(imported.name).toBe('quarterly-okr-writer');
    expect(existsSync(join(imported.installedPath, 'SKILL.md'))).toBe(true);
    expect(readFileSync(join(imported.installedPath, 'references', 'rubric.md'), 'utf-8')).toBe('OKR rubric');
  });
});
