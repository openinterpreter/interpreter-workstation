export declare const CHANGELOG_CATEGORIES: readonly ['feature', 'improvement', 'fix'];

export declare const CHANGELOG_ICONS: readonly [
  'sparkles',
  'layout',
  'chrome',
  'shield',
  'puzzle',
  'blocks',
  'bell',
  'file-text',
];

export declare function parseSemver(
  version: string | null | undefined,
): [number, number, number] | null;

export declare function compareSemver(a: string, b: string): number;

export declare function validateChangelogDocument(
  doc: unknown,
  expectedLatestVersion?: string,
): string[];
