import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as configStore from '../configStore';
import {
  DESKTOP_CHANGELOG,
  getUnseenChangelogReleases,
  parseSemver,
  type ChangelogRelease,
} from '../../shared/changelog';

export interface WhatsNewStateResponse {
  currentVersion: string;
  lastSeenVersion: string | null;
  unseenReleases: ChangelogRelease[];
  allReleases: ChangelogRelease[];
}

let cachedPackageVersion: string | null = null;

export function resolveCurrentAppVersion(): string {
  if (cachedPackageVersion) {
    return cachedPackageVersion;
  }

  try {
    const candidatePaths = [
      path.join(process.cwd(), 'package.json'),
      typeof process.resourcesPath === 'string'
        ? path.join(process.resourcesPath, 'app.asar', 'package.json')
        : '',
    ].filter(Boolean);

    for (const candidate of candidatePaths) {
      if (!existsSync(candidate)) continue;
      const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as {
        publicVersion?: unknown;
        version?: unknown;
      };
      if (typeof pkg.publicVersion === 'string' && parseSemver(pkg.publicVersion)) {
        cachedPackageVersion = pkg.publicVersion.trim();
        return cachedPackageVersion;
      }
      if (typeof pkg.version === 'string' && parseSemver(pkg.version)) {
        cachedPackageVersion = pkg.version.trim();
        return cachedPackageVersion;
      }
    }
  } catch {
    // Fall back to latest changelog release version
  }

  const latestFromChangelog = DESKTOP_CHANGELOG.releases[0]?.version ?? '0.2.280';
  cachedPackageVersion = latestFromChangelog;
  return latestFromChangelog;
}

export async function getWhatsNewState(): Promise<WhatsNewStateResponse> {
  const currentVersion = resolveCurrentAppVersion();
  const [lastSeenVersion, onboardingState] = await Promise.all([
    configStore.getLastSeenAppVersion(),
    configStore.getOnboardingState(),
  ]);

  // First-time installers have not completed onboarding yet: record baseline
  // version silently and suppress "What's New".
  if (onboardingState.completed !== true) {
    if (lastSeenVersion !== currentVersion) {
      await configStore.setLastSeenAppVersion(currentVersion);
    }
    return {
      currentVersion,
      lastSeenVersion: currentVersion,
      unseenReleases: [],
      allReleases: DESKTOP_CHANGELOG.releases,
    };
  }

  // Legacy upgrade from before `lastSeenAppVersion` existed: show the latest
  // release once for returning users (launchCount > 1), otherwise establish baseline.
  if (!lastSeenVersion) {
    const launchCount = await configStore.getAppLaunchCount();
    if (launchCount > 1 && DESKTOP_CHANGELOG.releases.length > 0) {
      return {
        currentVersion,
        lastSeenVersion: DESKTOP_CHANGELOG.releases[1]?.version ?? null,
        unseenReleases: [DESKTOP_CHANGELOG.releases[0]],
        allReleases: DESKTOP_CHANGELOG.releases,
      };
    }
    await configStore.setLastSeenAppVersion(currentVersion);
    return {
      currentVersion,
      lastSeenVersion: currentVersion,
      unseenReleases: [],
      allReleases: DESKTOP_CHANGELOG.releases,
    };
  }

  const unseenReleases = getUnseenChangelogReleases(
    lastSeenVersion,
    currentVersion,
    DESKTOP_CHANGELOG.releases,
  );

  return {
    currentVersion,
    lastSeenVersion,
    unseenReleases,
    allReleases: DESKTOP_CHANGELOG.releases,
  };
}

export async function markWhatsNewSeen(version?: string): Promise<{
  success: boolean;
  lastSeenAppVersion: string;
}> {
  const targetVersion = version?.trim() || resolveCurrentAppVersion();
  await configStore.setLastSeenAppVersion(targetVersion);
  return {
    success: true,
    lastSeenAppVersion: targetVersion,
  };
}
