import type { AppUpdater, UpdateInfo } from 'electron-updater';
import { app, BrowserWindow, Notification } from 'electron';
import { spawn } from 'child_process';
import * as path from 'node:path';
import { checkForOoEditorsUpdate } from './services/office-extension';
import { IPC_CHANNELS } from './ipc/registry';
import { buildMacUpdateInstallScript } from './utils/macUpdateInstall';
import { checkForUpdatesSafely } from './utils/updateCheck';
import { isUpdaterDiskFullError, isUpdaterHttpStatusError } from './utils/transientNetworkErrors';
import { distributionProductConfig, resolveUpdateFeed } from '../shared/productConfig';

const UPDATE_INTERVAL = 30 * 60 * 1000;

export const isInternal = app.getName().toLowerCase().includes('internal') ||
  path.basename(app.getPath('exe')).toLowerCase().includes('internal');

// NOTE(victor): Flag to skip before-quit handler intervention during update install
export let isUpdating = false;

interface UpdateSession {
  updater: AppUpdater;
  checking: boolean;
  downloadedVersion?: string;
  stop: () => void;
}

let active: UpdateSession | undefined;
let restartRequired = false;
let officeTimer: ReturnType<typeof setInterval> | undefined;
const CONFIG_ERROR = 'Automatic updates are unavailable for this configuration.';
const RESTART = 'Restart the app before checking for updates again.';

function emitToAllWindows(channel: string, payload?: unknown): void {
  const windows = BrowserWindow.getAllWindows();
  windows.forEach((win) => {
    if (!win.isDestroyed()) {
      if (payload === undefined) {
        win.webContents.send(channel);
        return;
      }
      win.webContents.send(channel, payload);
    }
  });
}

function emitUpdateReady(version: string): void {
  emitToAllWindows(IPC_CHANNELS.APP_UPDATE_READY, { version });
}

function emitUpdateChecking(): void {
  emitToAllWindows(IPC_CHANNELS.APP_UPDATE_CHECKING);
}

function emitUpdateUpToDate(): void {
  emitToAllWindows(IPC_CHANNELS.APP_UPDATE_UP_TO_DATE);
}

function emitUpdateError(message: string): void {
  emitToAllWindows(IPC_CHANNELS.APP_UPDATE_ERROR, { message });
}

export function installDownloadedUpdate(): boolean {
  if (!active?.downloadedVersion) {
    console.warn('[Auto-Updater] installDownloadedUpdate called but no downloaded update is ready');
    return false;
  }

  const autoUpdater = active.updater;
  console.log('[Auto-Updater] Installing update via user action');

  if (process.platform === 'darwin') {
    const script = buildMacUpdateInstallScript({
      appName: app.getName(),
      currentPid: process.pid,
      updaterPendingDir: path.join(app.getPath('home'), 'Library', 'Caches', 'interpreter-updater', 'pending'),
    });
    spawn('/bin/bash', ['-lc', script], { detached: true, stdio: 'ignore' }).unref();
    app.quit();
    return true;
  }

  // NOTE(victor): isUpdating must be set only here (not macOS) to match before-quit behavior:
  // macOS needs cleanup() to run (oo-editors shutdown etc.) before quit.
  // Windows skips cleanup because quitAndInstall() handles the quit flow internally.
  isUpdating = true;

  // NOTE(victor): electron-builder v26.0.2 (pinned) works with the combination of
  // `nsis: { perMachine: true }` + `quitAndInstall()`. perMachine makes NSIS use
  // `nsProcess::FindProcess` instead of buggy `tasklist | find.exe` (UTF-8 bug #6865).
  // quitAndInstall() handles elevation fallback via elevate.exe for EACCES errors.
  // (PR #9069 PowerShell fix is in v26.0.20+, not this version.)
  // The per-machine installer may be elevated via elevate.exe. Never force a
  // post-install launch under that token: Electron would create Local Storage
  // and Session Storage in userData with the wrong owner. Users can reopen the
  // updated app from their ordinary desktop session after installation.
  autoUpdater.quitAndInstall(false, false);

  // HISTORY: Previous manual spawn approach for electron-builder v25.x
  // Abandoned due to EACCES permission errors (issue #48) - manual spawn lacks
  // elevation fallback that native quitAndInstall() provides.
  // Problem: NSIS installer shows "cannot be closed" dialog even when app has exited.
  // Root cause: electron-builder bug #6865 - UTF-8 encoding mismatch.
  // NSIS compiles with `-INPUTCHARSET UTF8` (NsisTarget.js:487) which breaks the
  // process detection: `tasklist | find.exe` returns false positives because
  // UTF-8 encoded search string doesn't match system-encoded tasklist output.
  //
  // The v25.x fix required BOTH:
  // 1. `nsis: { perMachine: true }` in electron-builder.yml
  //    - Makes NSIS use `nsProcess::FindProcess` instead of buggy `tasklist | find.exe`
  // 2. `spawn(installer, ['--updated'])` here (NOT shell.openPath)
  //    - The --updated flag gives NSIS 300ms+1000ms grace period for app to exit
  //
  // Related issues:
  // - https://github.com/electron-userland/electron-builder/issues/6865 (main UTF-8 bug)
  // - https://github.com/electron-userland/electron-builder/issues/8131 (regression)
  // - https://github.com/nodejs/node/issues/51018 (Node.js spawn bug with PowerShell)
  //
  // v25.x code (kept for reference):
  // if (!downloadedFile) {
  //   console.error('[Auto-Updater] No installer path found in event');
  //   return;
  // }
  // console.log('[Auto-Updater] Launching installer with --updated flag:', downloadedFile);
  // isUpdating = true;
  // spawn(downloadedFile, ['--updated'], { detached: true, stdio: 'ignore' }).unref();
  // app.quit();
  return true;
}

// Provider errors can include URLs, headers, response bodies and local paths.
// Only fixed messages may reach console reporting or renderer IPC.
function updateFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
  if (code === 'ENOSPC' || isUpdaterDiskFullError(message) || /\bENOSPC\b/i.test(message)) {
    return 'ENOSPC: Free up disk space and try again.';
  }
  if (isUpdaterHttpStatusError(message) || /\bHTTP\b|Cannot find channel/i.test(message)
    || (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number')) {
    return 'The update server could not complete the request. Try again later.';
  }
  if (/net::|\b(EAI_AGAIN|ECONN\w+|ENOTFOUND|ETIMEDOUT|offline|network)\b/i.test(code + ' ' + message)) {
    return 'Check your network connection and try again.';
  }
  return 'The update could not be completed. Try again later.';
}

export async function checkForUpdatesManually(): Promise<boolean> {
  if (!app.isPackaged) {
    emitUpdateError('Update checks are unavailable in development mode.');
    return false;
  }

  const session = active;
  if (!session) {
    emitUpdateError(restartRequired ? RESTART : CONFIG_ERROR);
    return false;
  }
  if (session.checking) return false;

  session.checking = true;
  emitUpdateChecking();
  try {
    // The singleton also emits events for background work. Only this promise
    // can complete the manual request, even when it joins a scheduled check.
    const available = await checkForUpdatesSafely(session.updater, (error) => {
      if (active === session) emitUpdateError(updateFailure(error));
    });
    if (active !== session) return false;
    if (available === undefined) {
      emitUpdateError(CONFIG_ERROR);
      return false;
    }
    if (!available) emitUpdateUpToDate();
    return true;
  } catch (error) {
    if (active === session) emitUpdateError(updateFailure(error));
    return false;
  } finally {
    session.checking = false;
  }
}

// Only the numeric release version belongs in notifications, IPC and telemetry.
function displayVersion(info: UpdateInfo): string {
  return typeof info.version === 'string'
    ? /^(\d{1,10}\.\d{1,10}\.\d{1,10})(?:[-+]|$)/.exec(info.version)?.[1] ?? 'unknown'
    : 'unknown';
}

function startAppUpdates(updater: AppUpdater) {
  const onAvailable = (info: UpdateInfo) => {
    if (active !== session) return;
    new Notification({
      title: 'Update Available',
      body: `A new version ${displayVersion(info)} is available and will be downloaded automatically.`,
    }).show();
  };
  const onDownloaded = (info: UpdateInfo) => {
    if (active !== session) return;
    session.downloadedVersion = displayVersion(info);
    emitUpdateReady(session.downloadedVersion);
  };
  const check = () => {
    if (active !== session) return;
    // Retry only at the regular interval. The updater emits errors separately.
    checkForUpdatesSafely(updater).catch(() => {});
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  const session: UpdateSession = {
    updater,
    checking: false,
    stop() {
      clearInterval(timer);
      updater.off('update-available', onAvailable);
      updater.off('update-downloaded', onDownloaded);
      // A pending metadata request can finish after retirement.
      updater.autoDownload = false;
    },
  };
  try {
    updater.on('update-available', onAvailable);
    updater.on('update-downloaded', onDownloaded);
    timer = setInterval(check, UPDATE_INTERVAL);
  } catch (error) {
    session.stop();
    throw error;
  }
  active = session;
  check();
}

function logUpdateFailure(error: Error) {
  console.warn('[Auto-Updater]', updateFailure(error));
}

export function initAutoUpdater() {
  // Main initializes once. The singleton shares pending checks, downloads and
  // untagged events across feeds. Never bind a replacement in this process.
  const previous = active;
  active = undefined;
  if (previous) {
    restartRequired = true;
    previous.stop();
    if (previous.checking || previous.downloadedVersion) emitUpdateError(RESTART);
    console.warn('[Auto-Updater]', RESTART);
  }

  const isTest = process.env.NODE_ENV === 'test';
  if (!isTest && officeTimer === undefined) {
    const checkOffice = () => {
      checkForOoEditorsUpdate().catch((error) => {
        console.error('[OfficeExtension] Update check failed:', error);
      });
    };
    checkOffice();
    officeTimer = setInterval(checkOffice, UPDATE_INTERVAL);
  }
  if (restartRequired || !app.isPackaged || isTest) return;

  try {
    const feed = resolveUpdateFeed(distributionProductConfig.updates, isInternal);
    if (!feed) return;

    // The first property access constructs the platform updater and may throw.
    const { autoUpdater } = require('electron-updater') as typeof import('electron-updater');
    autoUpdater.logger = null;
    // Keep a stateless, sanitized error sink for late events, including after
    // a failed setup. Leave the updater's own listeners intact.
    if (!autoUpdater.listeners('error').includes(logUpdateFailure)) {
      autoUpdater.on('error', logUpdateFailure);
    }
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.autoDownload = true;
    autoUpdater.setFeedURL(feed);
    startAppUpdates(autoUpdater);
  } catch {
    console.warn('[Auto-Updater]', CONFIG_ERROR);
  }
}
