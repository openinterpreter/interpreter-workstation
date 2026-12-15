import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { createBrowserProjectHost } from '../../browser-project/host';
import type { BrowserProjectFiles } from '../../browser-project/workspace';
import { BrowserProjectSettings } from './BrowserProjectSettings';

function bind(projectId: string, inspect?: BrowserProjectFiles['inspect']) {
  return createBrowserProjectHost({
    projectId, threadId: 'thread', model: { id: 'local', name: 'Local' },
    appServer: { request: vi.fn(), subscribe: vi.fn() }, stream: vi.fn(), dispose: vi.fn(),
  }, { isDirectory: async () => true, inspect });
}

test('a late text read cannot surface after switching to another project with the same filename', async () => {
  let finish!: (text: string) => void;
  const pending = new Promise<string>(resolve => { finish = resolve; });
  const first = bind('one', async () => ({ names: ['plan.txt'], readText: () => pending }));
  const second = bind('two', async () => ({ names: ['plan.txt'], readText: async () => 'second project' }));
  const view = render(<BrowserProjectSettings host={first} workspacePath={first.workspacePath} />);
  fireEvent.click(await screen.findByText('plan.txt'));
  expect(screen.getByText('Reading file…')).toBeInTheDocument();
  view.rerender(<BrowserProjectSettings host={second} workspacePath={second.workspacePath} />);
  fireEvent.click(await screen.findByText('plan.txt'));
  expect(await screen.findByText('second project')).toBeInTheDocument();
  await act(async () => { finish('stale'); await pending; });
  expect(screen.queryByText('stale')).toBeNull();
  expect(screen.getByText('second project')).toBeInTheDocument();
});

test('unsupported, mismatched and failed reads stay local and recovery requires a fresh listing', async () => {
  const inspect = vi.fn().mockRejectedValueOnce(new Error('private detail'))
    .mockResolvedValue({ names: [], readText: vi.fn() });
  const host = bind('one', inspect);
  const view = render(<BrowserProjectSettings host={bind('one')} workspacePath={host.workspacePath} />);
  expect(screen.getByRole('alert')).toHaveTextContent('Project files unavailable.');
  view.rerender(<BrowserProjectSettings host={host} workspacePath="browser-project:two" />);
  expect(inspect).not.toHaveBeenCalled();
  view.rerender(<BrowserProjectSettings host={host} workspacePath={host.workspacePath} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Project files unavailable.');
  expect(screen.queryByText(/private detail/)).toBeNull();
  fireEvent.click(screen.getByText('Refresh files'));
  expect(await screen.findByText('No project files yet.')).toBeInTheDocument();
  expect(inspect).toHaveBeenCalledTimes(2);
});
