import rawChangelog from './changelog.json' with { type: 'json' };
import {
  CHANGELOG_CATEGORIES,
  CHANGELOG_ICONS,
  compareSemver,
  parseSemver,
  validateChangelogDocument,
} from './changelogValidation.mjs';

export { CHANGELOG_CATEGORIES, CHANGELOG_ICONS, compareSemver, parseSemver, validateChangelogDocument };

export type ChangelogCategory = (typeof CHANGELOG_CATEGORIES)[number];
export type ChangelogIconName = (typeof CHANGELOG_ICONS)[number];

export type ChangelogHighlightAction =
  | {
      label: string;
      kind: 'open-settings';
      settingsTab?: string;
      settingsSection?: string;
    }
  | {
      label: string;
      kind: 'open-plugins';
    }
  | {
      label: string;
      kind: 'try-prompt';
      prompt: string;
    };

export interface ChangelogHighlight {
  id: string;
  category: ChangelogCategory;
  icon?: ChangelogIconName;
  title: string;
  description: string;
  action?: ChangelogHighlightAction;
}

export interface ChangelogRelease {
  version: string;
  date: string;
  title: string;
  summary: string;
  highlights: ChangelogHighlight[];
}

export interface ChangelogDocument {
  schemaVersion: number;
  releases: ChangelogRelease[];
}

export const DESKTOP_CHANGELOG: ChangelogDocument = rawChangelog as ChangelogDocument;

/**
 * Computes all changelog releases strictly newer than `lastSeenVersion` and
 * up to `currentVersion` (sorted newest-first).
 * When `lastSeenVersion` is empty/null (fresh install), returns `[]` so first-time
 * downloaders do not see upgrade announcements.
 */
export function getUnseenChangelogReleases(
  lastSeenVersion: string | null | undefined,
  currentVersion: string,
  releases: readonly ChangelogRelease[] = DESKTOP_CHANGELOG.releases,
): ChangelogRelease[] {
  const trimmedLast = lastSeenVersion?.trim() ?? '';
  const trimmedCurrent = currentVersion.trim();
  if (!trimmedLast || !parseSemver(trimmedLast) || !parseSemver(trimmedCurrent)) {
    return [];
  }
  if (compareSemver(trimmedCurrent, trimmedLast) <= 0) {
    return [];
  }
  return releases
    .filter(
      (release) =>
        compareSemver(release.version, trimmedLast) > 0 &&
        compareSemver(release.version, trimmedCurrent) <= 0,
    )
    .sort((left, right) => compareSemver(right.version, left.version));
}
