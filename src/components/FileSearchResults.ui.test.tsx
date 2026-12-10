import { render, screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';

import { FileSearchResults } from './FileSearchResults';

vi.mock('../hooks/useFileSearch', () => ({
  useFileSearch: () => ({
    items: [
      { type: 'file', path: '/workspace/alpha.md', name: 'Alpha.md', isOpen: false },
      { type: 'file', path: '/workspace/other.md', name: 'Other.md', isOpen: false },
    ],
  }),
}));

vi.mock('./FileSystemProxy', () => ({
  FileSystemProxy: ({ filename }: { filename: string }) => <div>{`file-proxy-${filename}`}</div>,
}));

describe('FileSearchResults', () => {
  test('renders matching workspace files and content matches', () => {
    render(
      <FileSearchResults
        query="alpha"
        onSelect={() => {}}
        contentMatches={[
          {
            path: '/workspace/notes.md',
            line: 12,
            column: 3,
            text: 'See alpha details here',
          },
        ]}
        onSelectContentMatch={() => {}}
      />,
    );

    expect(screen.getByText('file-proxy-Alpha.md')).toBeVisible();
    expect(screen.getByText('file-proxy-Other.md')).toBeVisible();
    expect(screen.getByText('notes.md')).toBeVisible();
  });

  test('marks the active result row with the rounded search selection treatment', () => {
    render(
      <FileSearchResults
        query="alpha"
        onSelect={() => {}}
      />,
    );

    expect(screen.getByText('file-proxy-Alpha.md').closest('[data-selected="true"]')).toHaveClass('file-search-result-row');
  });
});
