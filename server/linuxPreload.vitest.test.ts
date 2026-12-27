import { afterEach, test, expect, vi } from 'vitest';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { preloadPaths } from '../electron/preloadPaths';
import { isSandboxedLinuxPreload } from '../electron/preloadDocument';
import { documentArgument } from '../electron/isolatedWindow';
import { buildWindowBootstrapLayoutArg, parseWindowBootstrapLayoutArg } from '../electron/windowSessionArgs';
import type { LayoutState } from '../shared/types/layout';

test.skipIf(process.platform !== 'linux')('Linux bridge path operations are lexical and match Node on synthetic inputs', () => {
  const paths = preloadPaths(process.cwd());
  const samples = ['', '.', '..', '../a', 'a/./b/', '/', '//', '//host', '/tmp///a',
    '/tmp/a b🎬', '/a/#?%20', '/x/../b', '/a\\b', 'x\ty\nz', '../..', 'a://b', '/a///', '/foo/.', '/~|^[]', '👋/文書', '/foo/%2F'];
  for (const input of samples) {
    for (const fn of ['basename', 'dirname', 'normalize', 'isAbsolute'] as const) {
      expect(paths[fn](input)).toBe(posix[fn](input));
    }
    expect(paths.fileURL(input)).toBe(pathToFileURL(input).href);
    for (const from of samples) {
      expect(paths.join(from, input)).toBe(posix.join(from, input));
      expect(paths.relative(from, input)).toBe(posix.relative(from, input));
      expect(paths.resolve(from, input)).toBe(posix.resolve(from, input));
    }
  }
});

afterEach(() => vi.unstubAllGlobals());

const documentUrl = 'file:///app%20folder/dist/index.html';

function preload(url: string, overrides: Partial<NodeJS.Process> = {}) {
  vi.stubGlobal('location', { href: url });
  vi.stubGlobal('process', {
    platform: 'linux', sandboxed: true, contextIsolated: true, isMainFrame: true,
    argv: [documentArgument(documentUrl)], ...overrides,
  });
  return isSandboxedLinuxPreload();
}

test('only the isolated, sandboxed top-level document gets the Linux bridge', () => {
  expect(preload(documentUrl + '#settings')).toBe(true);
  expect(() => preload(documentUrl + '?other')).toThrow();
  expect(() => preload('file:///other.html')).toThrow();
  expect(() => preload('https://example.invalid/')).toThrow();
  expect(() => preload(documentUrl, { isMainFrame: false })).toThrow();
  expect(() => preload(documentUrl, { contextIsolated: false })).toThrow();
  expect(() => preload(documentUrl, { sandboxed: false })).toThrow();
  expect(() => preload(documentUrl, { argv: [] })).toThrow();
});

test.each(['win32', 'darwin'] as const)('%s retains its native preload', platform => {
  expect(preload(documentUrl, { platform })).toBe(false);
});

test('sandboxed windows restore UTF-8 bootstrap data without a Node Buffer', () => {
  const layout = { version: 6, tabs: { one: { label: 'Résumé 🌐 選択' } } } as unknown as LayoutState;
  const arg = buildWindowBootstrapLayoutArg(layout)!;
  preload(documentUrl);
  vi.stubGlobal('Buffer', undefined);
  const restored = parseWindowBootstrapLayoutArg([arg]);
  vi.unstubAllGlobals();
  expect(restored).toEqual(layout);
});
