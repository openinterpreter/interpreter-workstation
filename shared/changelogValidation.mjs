export const CHANGELOG_CATEGORIES = ['feature', 'improvement', 'fix'];

export const CHANGELOG_ICONS = [
  'sparkles',
  'layout',
  'chrome',
  'shield',
  'puzzle',
  'blocks',
  'bell',
  'file-text',
];

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function parseSemver(version) {
  if (!version) return null;
  const match = String(version).trim().match(SEMVER_RE);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return a.localeCompare(b, undefined, { numeric: true });
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) {
      return pa[i] - pb[i];
    }
  }
  return 0;
}

export function validateChangelogDocument(doc, expectedLatestVersion) {
  const errors = [];
  if (!doc || typeof doc !== 'object') {
    return ['Changelog must be a JSON object.'];
  }
  const releases = doc.releases;
  if (!Array.isArray(releases) || releases.length === 0) {
    return ['Changelog must contain a non-empty releases array.'];
  }

  const seenVersions = new Set();

  releases.forEach((rel, idx) => {
    if (!rel || typeof rel !== 'object') {
      errors.push(`releases[${idx}] must be an object.`);
      return;
    }
    const version = typeof rel.version === 'string' ? rel.version.trim() : '';
    if (!parseSemver(version)) {
      errors.push(`releases[${idx}].version must be valid semver (got "${String(rel.version)}").`);
    } else if (seenVersions.has(version)) {
      errors.push(`Duplicate changelog version "${version}".`);
    } else {
      seenVersions.add(version);
    }

    if (idx > 0) {
      const prevVer = releases[idx - 1]?.version;
      if (typeof prevVer === 'string' && parseSemver(prevVer) && parseSemver(version)) {
        if (compareSemver(prevVer, version) <= 0) {
          errors.push(`releases must be strictly descending (${prevVer} -> ${version}).`);
        }
      }
    }

    if (typeof rel.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rel.date)) {
      errors.push(`releases[${idx}].date must use YYYY-MM-DD format.`);
    }
    if (typeof rel.title !== 'string' || rel.title.trim().length === 0) {
      errors.push(`releases[${idx}].title must be non-empty.`);
    }
    if (typeof rel.summary !== 'string' || rel.summary.trim().length === 0) {
      errors.push(`releases[${idx}].summary must be non-empty.`);
    }
    if (!Array.isArray(rel.highlights) || rel.highlights.length === 0) {
      errors.push(`releases[${idx}].highlights must contain at least one entry.`);
    } else {
      rel.highlights.forEach((hl, hIdx) => {
        if (!hl || typeof hl !== 'object') {
          errors.push(`releases[${idx}].highlights[${hIdx}] must be an object.`);
          return;
        }
        if (typeof hl.id !== 'string' || !hl.id.trim()) {
          errors.push(`releases[${idx}].highlights[${hIdx}].id must be non-empty.`);
        }
        if (typeof hl.title !== 'string' || !hl.title.trim()) {
          errors.push(`releases[${idx}].highlights[${hIdx}].title must be non-empty.`);
        }
        if (typeof hl.description !== 'string' || !hl.description.trim()) {
          errors.push(`releases[${idx}].highlights[${hIdx}].description must be non-empty.`);
        }
        if (!CHANGELOG_CATEGORIES.includes(hl.category)) {
          errors.push(`releases[${idx}].highlights[${hIdx}].category invalid.`);
        }
        if (hl.icon !== undefined && !CHANGELOG_ICONS.includes(hl.icon)) {
          errors.push(`releases[${idx}].highlights[${hIdx}].icon invalid.`);
        }
        if (hl.action !== undefined) {
          const action = hl.action;
          if (
            !action ||
            typeof action !== 'object' ||
            typeof action.label !== 'string' ||
            !action.label.trim() ||
            !['open-settings', 'open-plugins', 'try-prompt'].includes(String(action.kind))
          ) {
            errors.push(`releases[${idx}].highlights[${hIdx}].action invalid.`);
          }
        }
      });
    }
  });

  if (expectedLatestVersion) {
    const first = releases[0];
    const latest = typeof first?.version === 'string' ? first.version.trim() : '';
    if (latest !== expectedLatestVersion) {
      errors.push(
        `Top changelog release version "${latest}" must match package.json publicVersion "${expectedLatestVersion}".`,
      );
    }
  }

  return errors;
}
