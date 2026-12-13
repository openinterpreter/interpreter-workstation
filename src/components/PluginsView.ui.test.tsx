import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from './ui/tooltip';

const toastMocks = vi.hoisted(() => ({
  showToast: vi.fn(),
}));

const layoutMocks = vi.hoisted(() => ({
  openFile: vi.fn(),
}));

const toolServersMocks = vi.hoisted(() => ({
  servers: [
    {
      id: 'builtin-cua-driver',
      name: 'Computer Use',
      description: 'CUA',
      state: { status: 'connected' },
    },
    {
      id: 'builtin-transcribe',
      name: 'Transcribe',
      description: 'Audio transcription',
      state: { status: 'connected' },
    },
  ],
  loading: false,
  deleteServer: vi.fn(async () => {}),
}));

const ipcMocks = vi.hoisted(() => ({
  skills: {
    list: vi.fn(async () => ({
      success: true,
      data: {
        global: {
          rootPath: '/tmp/skills',
          tree: [],
          skills: [
            {
              id: 'skill-doc',
              name: 'doc',
              title: 'doc',
              description: 'Word documents',
              filePath: '/tmp/skills/doc/SKILL.md',
              dirPath: '/tmp/skills/doc',
              source: 'global',
            },
            {
              id: 'skill-pdf',
              name: 'pdf',
              title: 'pdf',
              description: 'PDF documents',
              filePath: '/tmp/skills/pdf/SKILL.md',
              dirPath: '/tmp/skills/pdf',
              source: 'global',
            },
          ],
        },
        project: { rootPath: null, tree: [], skills: [] },
      },
    })),
  },
  plugins: {
    list: vi.fn(),
    read: vi.fn(),
    install: vi.fn(async () => ({ success: true, data: { authPolicy: 'ON_USE', appsNeedingAuth: [] } })),
    uninstall: vi.fn(async () => ({ success: true })),
    setEnabled: vi.fn(async () => ({ success: true })),
    addMarketplace: vi.fn(async () => ({ success: true, data: { marketplaceName: 'team', installedRoot: '/tmp/team', alreadyAdded: false } })),
    removeMarketplace: vi.fn(async () => ({ success: true })),
    upgradeMarketplace: vi.fn(async () => ({ success: true })),
  },
  globalTools: {
    set: vi.fn(async () => ({ success: true })),
  },
  openExternal: vi.fn(async () => {}),
  providers: {
    addGitHubMcpServerFromCliAuth: vi.fn(async () => ({ success: true })),
  },
}));

vi.mock('../contexts/ToastContext', () => ({
  useToast: () => toastMocks,
}));

vi.mock('../contexts/ToolServersContext', () => ({
  useToolServers: () => toolServersMocks,
}));

vi.mock('../hooks/useLayout', () => ({
  useLayoutActions: () => layoutMocks,
}));

vi.mock('../hooks/useMcpServerForm', () => ({
  useMcpServerForm: () => ({
    formState: {
      name: '',
      transport: 'http',
      command: '',
      args: '',
      url: '',
      env: '',
      headers: '',
      defaultToolsApprovalMode: 'auto',
      toolApprovalModes: {},
      saving: false,
    },
    startAdding: vi.fn(),
    startEditing: vi.fn(),
    resetForm: vi.fn(),
    setToolApprovalMode: vi.fn(),
  }),
}));

vi.mock('../api', () => ({
  addToolServer: vi.fn(async () => ({})),
  startToolServerOAuth: vi.fn(async () => ({ authorizationUrl: 'https://example.com' })),
  toolServerNeedsAuth: () => false,
}));

vi.mock('@/ipc', () => ipcMocks);

import { PluginsView } from './PluginsView';

describe('PluginsView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ipcMocks.plugins.list.mockResolvedValue({
      success: true,
      data: {
        featuredPluginIds: ['atlassian@openai-curated-remote'],
        marketplaceLoadErrors: [],
        marketplaces: [
          {
            name: 'openai-curated-remote',
            path: null,
            displayName: 'OpenAI Marketplace',
            isRemote: true,
            totalPluginCount: 1,
            plugins: [
              {
                id: 'atlassian@openai-curated-remote',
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
                  shortDescription: 'Jira, Confluence & Loom',
                  longDescription: 'Full Atlassian integration',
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
                  logoUrl: 'https://example.com/atlassian.png',
                  logoUrlDark: 'https://example.com/atlassian-dark.png',
                  screenshots: [],
                  screenshotUrls: [],
                },
                keywords: ['jira'],
                featured: true,
              },
            ],
          },
        ],
      },
    });
    ipcMocks.plugins.read.mockResolvedValue({
      success: true,
      data: {
        marketplaceName: 'openai-curated-remote',
        marketplacePath: null,
        summary: {
          id: 'atlassian@openai-curated-remote',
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
          interface: null,
          keywords: [],
          featured: true,
        },
        shareUrl: null,
        description: 'Connect Jira, Confluence, and Loom to your sessions.',
        skills: [
          {
            name: 'triage-issues',
            description: 'Triage assigned Jira issues.',
            path: '/tmp/atlassian/skills/triage/SKILL.md',
            enabled: true,
          },
        ],
        mcpServers: ['atlassian'],
        apps: [],
        hookCount: 0,
        scheduledTaskCount: 0,
      },
    });
  });

  test('renders sensible built-in plugins without Create skill, Add connector, Run buttons, or Accrual Schedule', async () => {
    render(<TooltipProvider><PluginsView /></TooltipProvider>);

    expect(await screen.findByTestId('plugin-card-office-documents')).toBeVisible();
    expect(screen.getByTestId('plugin-card-browser-control')).toBeVisible();
    expect(screen.getByTestId('plugin-card-computer-use')).toBeVisible();
    expect(screen.getByTestId('plugin-card-audio-transcription')).toBeVisible();
    expect(screen.getByTestId('plugin-card-media-studio')).toBeVisible();

    expect(screen.getByTestId('plugins-add-plugin-button')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Create skill/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Add connector/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Run$/i })).toBeNull();
    expect(screen.queryByText(/Accrual Schedule/i)).toBeNull();
  });

  test('renders Codex marketplace plugin icons, supports Install, and loads plugin/read details', async () => {
    const user = userEvent.setup();
    render(<TooltipProvider><PluginsView /></TooltipProvider>);

    await waitFor(() => {
      const imgs = screen.getAllByAltText('Atlassian icon');
      expect(imgs[0]).toHaveAttribute('src', 'https://example.com/atlassian.png');
    });
    expect(screen.getByTestId('plugin-card-atlassian')).toBeVisible();

    await user.click(screen.getByTestId('plugin-install-atlassian'));
    await waitFor(() => {
      expect(ipcMocks.plugins.install).toHaveBeenCalledWith({
        pluginName: 'atlassian',
        marketplacePath: null,
        remoteMarketplaceName: 'openai-curated-remote',
      });
    });

    await user.click(screen.getByTestId('plugin-details-atlassian'));
    await waitFor(() => {
      expect(ipcMocks.plugins.read).toHaveBeenCalledWith({
        pluginName: 'atlassian',
        marketplacePath: null,
        remoteMarketplaceName: 'openai-curated-remote',
      });
    });
    expect(await screen.findByText('Connect Jira, Confluence, and Loom to your sessions.')).toBeVisible();
    expect(screen.getByText('triage-issues')).toBeVisible();
  });
});
