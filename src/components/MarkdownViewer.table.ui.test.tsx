import type { Editor } from '@tiptap/core';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { MarkdownViewer } from './MarkdownViewer';

const disk = vi.hoisted(() => ({
  text: '',
  reads: 0,
  refresh: () => {},
  writeFile: vi.fn(async (_path: string, text: string) => { disk.text = text; }),
}));

vi.mock('../api', () => ({
  readFile: async () => { disk.reads++; return { content: disk.text }; },
  writeFile: disk.writeFile,
}));
vi.mock('../hooks/useFileRefresh', () => ({
  useFileRefresh: (_path: string, handlers: { onAgentRefresh: () => void }) => {
    disk.refresh = handlers.onAgentRefresh;
  },
}));
vi.mock('../remote/workstationConnection', () => ({ isWorkstationReadOnly: () => false }));
vi.mock('../utils/feedback', () => ({ openFeedbackPopover: vi.fn() }));
vi.mock('../utils/telemetry', () => ({ trackDocumentEdited: vi.fn() }));
vi.mock('../../agent/components/composer/mention/fileMentionSuggestion', () => ({
  createFileMentionSuggestion: () => undefined,
}));
vi.mock('../../agent/components/mentions/openMentionTarget', () => ({ openMentionTarget: vi.fn() }));
vi.mock('@/ipc', () => ({
  getRuntimeSystemInfo: () => ({ platform: 'linux' }),
  showContextMenu: vi.fn(),
  openExternal: vi.fn(),
  pathBasename: () => 'inventory.md',
  pathDirname: () => '/project',
  pathJoin: (...parts: string[]) => parts.join('/'),
  isAbsolutePath: (path: string) => path.startsWith('/'),
  getFileUrl: vi.fn(),
  uiSettings: {
    getReviewMarkdownEdits: async () => ({ enabled: true }),
    onReviewMarkdownEditsChanged: () => () => {},
  },
}));

const file = '/project/inventory.md';
const original = [
  'Before the count.', '',
  '| Item | Bin | Stock |',
  '|:---|---:|---|',
  '| Mint |  01 | Full |',
  '| Sage |  02 | Low |',
  '| Lime |  03 | Full |',
  '| Dill |  04 | Low |',
  '', 'After the count.', '',
].join('\r\n');
const proposed = original.replace('02 | Low', '02 | Full');

async function review(text: string, base = original) {
  disk.text = base;
  render(<MarkdownViewer filePath={file} />);
  await screen.findByText('Sage');
  disk.text = text;
  disk.refresh();
  await screen.findByTestId('keep-all-button');
  expect(disk.writeFile).not.toHaveBeenCalled();
}

function checkContext() {
  for (const text of ['Mint', 'Lime', 'Before the count.', 'After the count.']) {
    expect(screen.getAllByText(text)).toHaveLength(1);
  }
}

test.each(['Keep', 'Undo'])('%s a row after reviewing both sides with headers', async action => {
  await review(proposed);
  for (const [label, value] of [['Current', 'Low'], ['Proposed', 'Full']]) {
    const section = within(screen.getByText(label).parentElement!.parentElement!);
    const table = within(await section.findByRole('table'));
    expect(table.getAllByRole('columnheader').map(cell => cell.textContent)).toEqual(['Item', 'Bin', 'Stock']);
    expect(table.getAllByRole('cell').map(cell => cell.textContent)).toEqual(['Sage', '02', value]);
  }
  checkContext();
  fireEvent.click(screen.getByText(action));
  await waitFor(() => expect(screen.queryByTestId('keep-all-button')).toBeNull());
  expect(screen.getAllByRole('row')).toHaveLength(5);
  expect(screen.getByText('Sage').closest('tr')?.textContent).toBe(action === 'Keep' ? 'Sage02Full' : 'Sage02Low');
  checkContext();
  expect(disk.text).toBe(action === 'Keep' ? proposed : original);
  expect(disk.writeFile).toHaveBeenCalledTimes(action === 'Keep' ? 0 : 1);
});

test.each([
  ['Keep', 'Undo All', proposed],
  ['Undo', 'Keep All', original.replace('04 | Low', '04 | Full')],
])('%s then %s preserves the earlier choice without copying preview headers', async (first, bulk, expected) => {
  await review(proposed.replace('04 | Low', '04 | Full'));
  expect(screen.getAllByText('Proposed')).toHaveLength(2);
  fireEvent.click(screen.getAllByText(first)[0]);
  expect(screen.getAllByText('Proposed')).toHaveLength(1);
  expect(screen.getAllByText('Dill')).toHaveLength(2);
  checkContext();
  expect(disk.writeFile).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(bulk));
  await waitFor(() => expect(disk.writeFile).toHaveBeenCalledWith(file, expected));
  expect(disk.writeFile).toHaveBeenCalledTimes(1);
  expect(screen.getAllByRole('row')).toHaveLength(5);
  checkContext();
});

test('adjacent edits share a header; the next row and surrounding prose are not part of the change', async () => {
  await review(proposed.replace('03 | Full', '03 | Low'));
  const current = within(screen.getByText('Current').parentElement!.parentElement!);
  const next = within(screen.getByText('Proposed').parentElement!.parentElement!);
  expect(current.getAllByRole('row').map(row => row.textContent)).toEqual(['ItemBinStock', 'Sage02Low', 'Lime03Full']);
  expect(next.getAllByRole('row').map(row => row.textContent)).toEqual(['ItemBinStock', 'Sage02Full', 'Lime03Low']);
  expect(screen.getAllByText('Dill')).toHaveLength(1);
  fireEvent.click(screen.getByText('Undo'));
  expect(disk.text).toBe(original);
  checkContext();
});

test('a split header stays visible as literal text rather than a blank proposal', async () => {
  await review(original.replace('Stock', 'Supply'));
  expect(await screen.findByText('| Item | Bin | Stock |')).toBeTruthy();
  expect(screen.getByText('| Item | Bin | Supply |')).toBeTruthy();
  expect(screen.getByText(/Sage/).textContent).toContain('04 | Low');
  expect(disk.writeFile).not.toHaveBeenCalled();
});

test('a shared separator and dash data row survive a header edit and the next rich save', async () => {
  const base = '| Item | Units |\n| --- | --- |\n| - | 10 |\n| Sage | 30 |\n\nNotes.';
  const changed = base.replace('Units', 'Count');
  await review(changed, base);
  expect(screen.getByText(/Sage/).textContent).toContain('| - | 10 |');
  fireEvent.click(screen.getByText('Keep'));
  expect(screen.getByText('10').closest('tr')?.textContent).toBe('-10');
  const root = screen.getByText('Notes.').closest<HTMLElement & { editor: Editor }>('.ProseMirror')!;
  act(() => {
    const editor = root.editor;
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' More.');
  });
  await waitFor(() => expect(disk.text).toBe(changed + ' More.'), { timeout: 3000 });
});

test('a settled external revert dismisses the stale proposal without writing', async () => {
  await review(proposed);
  disk.text = original;
  disk.refresh();
  await waitFor(() => expect(screen.queryByTestId('keep-all-button')).toBeNull());
  expect(screen.getByText('Sage').closest('tr')?.textContent).toBe('Sage02Low');
  expect(disk.writeFile).not.toHaveBeenCalled();
});

test('duplicate refresh keeps earlier Undo; a later revision replaces the remaining proposal', async () => {
  await review(proposed.replace('04 | Low', '04 | Full'));
  fireEvent.click(screen.getAllByText('Undo')[0]);
  const reads = disk.reads;
  disk.refresh();
  await waitFor(() => expect(disk.reads).toBe(reads + 2));
  expect(screen.getAllByText('Proposed')).toHaveLength(1);
  expect(screen.getAllByText('Sage')).toHaveLength(1);
  disk.text = original.replace('04 | Low', '04 | Empty');
  disk.refresh();
  await screen.findByText('Empty');
  expect(screen.getAllByText('Proposed')).toHaveLength(1);
  fireEvent.click(screen.getByText('Keep'));
  expect(screen.getByText('Dill').closest('tr')?.textContent).toBe('Dill04Empty');
  expect(disk.writeFile).not.toHaveBeenCalled();
});

test('alignment-only edits show every shared row even if a data row resembles a separator', async () => {
  const rows = '| Sage | 30 |\n| - | - |\n| Mint | 20 |';
  const base = '| Item | Units |\n| --- | --- |\n' + rows + '\n\nNotes.';
  const changed = base.replace('--- | --- |', '--- | ---: |');
  await review(changed, base);
  expect(screen.getByText(/Sage/).textContent).toBe(rows);
  expect(screen.getByText('Notes.')).toBeTruthy();
  fireEvent.click(screen.getByText('Keep'));
  expect(screen.getAllByRole('row').map(row => row.textContent)).toEqual(['ItemUnits', 'Sage30', '--', 'Mint20']);
  expect(disk.text).toBe(changed);
  expect(disk.writeFile).not.toHaveBeenCalled();
});
