import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { OnboardingProvider, useOnboarding } from '../OnboardingContext';

const apiMocks = vi.hoisted(() => ({
  addToolServer: vi.fn(async () => ({ id: 'server-1' })),
}));

const ipcMocks = vi.hoisted(() => ({
  mcpDiscovery: {
    discover: vi.fn(),
    importSkill: vi.fn(async () => ({ installedPath: '/tmp/skills/okr', name: 'okr' })),
  },
  servers: { list: vi.fn(async () => ({ servers: [] })) },
  skills: { list: vi.fn(async () => ({ skills: [] })) },
}));

vi.mock('../../../api', () => apiMocks);
vi.mock('../../../ipc', () => ipcMocks);

import { PluginsOnboardingScreen } from './PluginsOnboardingScreen';

function FooterButton() {
  const { footerConfig } = useOnboarding();
  return (
    <button
      type="button"
      disabled={footerConfig?.continueDisabled}
      onClick={() => footerConfig?.continueAction?.()}
    >
      {footerConfig?.continueLabel || 'Continue'}
    </button>
  );
}

describe('PluginsOnboardingScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ipcMocks.mcpDiscovery.discover.mockResolvedValue({
      discovered: [
        {
          id: 'claude-desktop-filesystem',
          name: 'filesystem',
          source: 'claude-desktop',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem'],
        },
        {
          id: 'codex-github',
          name: 'github',
          source: 'codex',
          transport: 'http',
          url: 'https://mcp.github.example/mcp',
        },
      ],
      discoveredSkills: [
        {
          id: 'codex:skill:okr-writer',
          name: 'okr-writer',
          description: 'Write OKRs',
          source: 'codex',
          path: '/home/user/.codex/skills/okr-writer',
          kind: 'skill',
        },
      ],
      sources: {
        claudeDesktop: { found: true, path: '' },
        claudeCode: { found: false, path: '' },
        codex: { found: true, path: '' },
        cursor: { found: false, path: '' },
      },
    });
  });

  test('auto-selects Claude and Codex plugins and imports checked items on Continue', async () => {
    const user = userEvent.setup();
    const onNext = vi.fn();

    render(
      <OnboardingProvider totalSteps={5}>
        <PluginsOnboardingScreen onNext={onNext} />
        <FooterButton />
      </OnboardingProvider>,
    );

    expect(await screen.findByText('filesystem')).toBeVisible();
    expect(screen.getByText('github')).toBeVisible();
    expect(screen.getByText('okr-writer')).toBeVisible();

    await screen.findByRole('button', { name: /Import 3 plugins & Continue/i });
    await user.click(screen.getByTestId('plugin-import-row-mcp:codex-github'));

    const updatedBtn = await screen.findByRole('button', { name: /Import 2 plugins & Continue/i });
    await user.click(updatedBtn);

    await waitFor(() => expect(onNext).toHaveBeenCalledTimes(1));
    expect(apiMocks.addToolServer).toHaveBeenCalledTimes(1);
    expect(apiMocks.addToolServer).toHaveBeenCalledWith(expect.objectContaining({ name: 'filesystem' }));
    expect(ipcMocks.mcpDiscovery.importSkill).toHaveBeenCalledWith('/home/user/.codex/skills/okr-writer', 'okr-writer');
  });

  test('supports Deselect all and Select all bulk toggles', async () => {
    const user = userEvent.setup();
    render(
      <OnboardingProvider totalSteps={5}>
        <PluginsOnboardingScreen onNext={vi.fn()} />
        <FooterButton />
      </OnboardingProvider>,
    );

    expect(await screen.findByText('3 of 3 selected')).toBeVisible();
    await user.click(screen.getByTestId('plugins-bulk-toggle'));

    expect(screen.getByText('0 of 3 selected')).toBeVisible();
    expect(screen.getByTestId('plugins-bulk-toggle')).toHaveTextContent('Select all');
    expect(screen.getByRole('button', { name: 'Continue' })).toBeVisible();

    await user.click(screen.getByTestId('plugins-bulk-toggle'));
    expect(screen.getByText('3 of 3 selected')).toBeVisible();
    expect(screen.getByTestId('plugins-bulk-toggle')).toHaveTextContent('Deselect all');
    expect(screen.getByRole('button', { name: /Import 3 plugins & Continue/i })).toBeVisible();
  });
});
