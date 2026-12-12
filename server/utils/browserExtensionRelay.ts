import { execFile } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { cp, lstat, mkdtemp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import * as net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveInterpreterHome } from '../../shared/interpreterHome';
import {
  resolveBundledResourceCandidates,
} from './bundledRuntimePaths';
import type {
  BrowserControlBrowserTab,
  BrowserControlBrowserWindow,
  BrowserControlConnection,
  BrowserControlPageElement,
  BrowserControlPageElementFrame,
  BrowserControlPageElementInventory,
  BrowserControlPageElementBounds,
  BrowserControlPageClickResult,
  BrowserControlPageSelectResult,
  BrowserControlPageScrollResult,
  BrowserControlPageTraceResult,
  BrowserControlPageTypeResult,
  BrowserControlStatus,
  BrowserControlTarget,
  BrowserExtensionRelayPhase,
} from '../../shared/types/browserControl';
import type { BrowserAccessPolicy } from '../../shared/browserAccessPolicy';
import { broadcastEvent } from '../handlers/broadcast';
import { getBrowserAccessPolicySync } from '../configStore';
import { getBrowserAccessPolicyWithGrants } from './browserAccessGrants';
import {
  buildBrowserControlProfiles,
  buildBrowserControlProfilesWithLocalMatches,
  discoverLocalBrowserProfiles,
} from './browserProfileDiscovery';

const RELAY_HOST = '127.0.0.1';
const RELAY_PORT = 19988;
const RELAY_HTTP_ENDPOINT = `http://${RELAY_HOST}:${RELAY_PORT}`;
const RELAY_BIND_ENDPOINT = `${RELAY_HOST}:${RELAY_PORT}`;
const DEFAULT_RELAY_READY_TIMEOUT_MS = 30_000;
const RELAY_READY_TIMEOUT_ENV_VAR = 'INTERPRETER_BROWSER_EXTENSION_RELAY_READY_TIMEOUT_MS';
const RELAY_READY_POLL_INTERVAL_MS = 200;
const RELAY_LOG_FILE_NAME = 'browser-extension-relay.log';
const RELAY_CDP_LOG_FILE_NAME = 'browser-extension-relay-cdp.jsonl';
const RELAY_INSTALL_DIR_NAME = 'browser-extension-relay';
const RELAY_RUNTIME_MANIFEST_FILE_NAME = 'runtime-manifest.json';
const RELAY_READY_TIMEOUT_ERROR_FRAGMENT = 'Timed out waiting for relay readiness after';
const RELAY_REQUIRED_RUNTIME_PATHS = [
  'package.json',
  RELAY_RUNTIME_MANIFEST_FILE_NAME,
  path.join('dist', 'start-relay-server.js'),
  path.join('dist', 'extension', 'manifest.json'),
  path.join('node_modules', 'hono', 'package.json'),
] as const;

export function resolveRelayReadyTimeoutMs(value: string | undefined): number {
  if (!value) {
    return DEFAULT_RELAY_READY_TIMEOUT_MS;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_RELAY_READY_TIMEOUT_MS;
  }

  return parsed;
}

const RELAY_READY_TIMEOUT_MS = resolveRelayReadyTimeoutMs(process.env[RELAY_READY_TIMEOUT_ENV_VAR]);

export interface BrowserExtensionRelayStatus {
  phase: BrowserExtensionRelayPhase;
  version: string | null;
  runtimeDir: string | null;
  relayLogPath: string | null;
  relayCdpLogPath: string | null;
  ownsRelayProcess: boolean;
  lastError: string | null;
}

export type BrowserExtensionRelayLifecycleLevel = 'info' | 'warning' | 'error';

export interface BrowserExtensionRelayLifecycleEvent {
  message: string;
  level: BrowserExtensionRelayLifecycleLevel;
  data?: Record<string, unknown>;
}

type BrowserExtensionRelayLifecycleListener = (event: BrowserExtensionRelayLifecycleEvent) => void;

type RelayRuntimeLogger = {
  log: (...args: unknown[]) => Promise<void>;
  error: (...args: unknown[]) => Promise<void>;
  logFilePath: string;
};

type RelayRuntimeCdpLogger = {
  log: (entry: unknown) => void;
  logFilePath: string;
};

export type BrowserWebClipRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type BrowserWebClipViewport = {
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  devicePixelRatio: number;
};

export type BrowserWebClipInfo = {
  clipId: string;
  extensionId: string;
  chromeTabId: number;
  sessionId?: string;
  url: string;
  title: string;
  selector?: string;
  rect: BrowserWebClipRect | null;
  viewport: BrowserWebClipViewport;
  transport: 'webrtc' | 'screencast';
  captureId?: string;
  latestFrame?: {
    dataUrl: string;
    timestamp: number;
    rect: BrowserWebClipRect | null;
    viewport: BrowserWebClipViewport;
  };
};

export type BrowserWebClipEvent =
  | {
      type: 'frame';
      dataUrl: string;
      timestamp: number;
      rect: BrowserWebClipRect | null;
      viewport: BrowserWebClipViewport;
    }
  | {
      type: 'rect';
      rect: BrowserWebClipRect | null;
      viewport: BrowserWebClipViewport;
    }
  | {
      type: 'stopped';
      reason?: string;
    };

export type BrowserWebClipInputEvent =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle' }
  | { type: 'move'; x: number; y: number }
  | { type: 'wheel'; x: number; y: number; deltaX?: number; deltaY?: number };

export type RelayRuntimeServer = {
  close: () => void;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  off: (event: string, listener: (...args: unknown[]) => void) => void;
  listTabCaptures?: () => Array<{ captureId: string; tabId: number; title: string; offerSdp: string; createdAt: number; cropRect?: BrowserWebClipRect }>;
  answerTabCapture?: (captureId: string, answerSdp: string) => boolean;
  stopTabCapture?: (captureId: string) => boolean;
  startWebClip?: (options: {
    extensionId?: string;
    chromeTabId?: number;
    url?: string;
    selector?: string;
    rect?: BrowserWebClipRect;
    quality?: number;
    maxWidth?: number;
    maxHeight?: number;
  }) => Promise<BrowserWebClipInfo>;
  getWebClip?: (clipId: string) => BrowserWebClipInfo | null;
  subscribeWebClip?: (clipId: string, listener: (event: BrowserWebClipEvent) => void) => () => void;
  dispatchWebClipInput?: (clipId: string, input: BrowserWebClipInputEvent) => Promise<void>;
  stopWebClip?: (clipId: string) => Promise<boolean>;
};

export async function listBrowserTabCaptures(): Promise<Array<{ captureId: string; tabId: number; title: string; offerSdp: string; createdAt: number }>> {
  await ensureBrowserExtensionRelayRunning();
  if (!relayServer?.listTabCaptures) throw new Error('This Chrome relay does not support tab capture yet.');
  return relayServer.listTabCaptures();
}

export async function answerBrowserTabCapture(captureId: string, answerSdp: string): Promise<boolean> {
  await ensureBrowserExtensionRelayRunning();
  if (!relayServer?.answerTabCapture) throw new Error('This Chrome relay does not support tab capture yet.');
  return relayServer.answerTabCapture(captureId, answerSdp);
}

export async function stopBrowserTabCapture(captureId: string): Promise<boolean> {
  await ensureBrowserExtensionRelayRunning();
  if (!relayServer?.stopTabCapture) throw new Error('This Chrome relay does not support tab capture yet.');
  return relayServer.stopTabCapture(captureId);
}

export async function startBrowserWebClip(options: {
  extensionId?: string;
  chromeTabId?: number;
  url?: string;
  selector?: string;
  rect?: BrowserWebClipRect;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
}): Promise<BrowserWebClipInfo> {
  await ensureBrowserExtensionRelayRunning();
  if (!relayServer?.startWebClip) {
    throw new Error('This Chrome relay does not support live WebClips yet.');
  }
  return await relayServer.startWebClip(options);
}

export async function getBrowserWebClip(clipId: string): Promise<BrowserWebClipInfo | null> {
  await ensureBrowserExtensionRelayRunning();
  if (!relayServer?.getWebClip) {
    return null;
  }
  return relayServer.getWebClip(clipId);
}

export async function subscribeBrowserWebClip(
  clipId: string,
  listener: (event: BrowserWebClipEvent) => void,
): Promise<() => void> {
  await ensureBrowserExtensionRelayRunning();
  if (!relayServer?.subscribeWebClip) {
    throw new Error('This Chrome relay does not support live WebClip streaming yet.');
  }
  return relayServer.subscribeWebClip(clipId, listener);
}

export async function dispatchBrowserWebClipInput(
  clipId: string,
  input: BrowserWebClipInputEvent,
): Promise<void> {
  await ensureBrowserExtensionRelayRunning();
  if (!relayServer?.dispatchWebClipInput) {
    throw new Error('This Chrome relay does not support live WebClip input yet.');
  }
  await relayServer.dispatchWebClipInput(clipId, input);
}

export async function stopBrowserWebClip(clipId: string): Promise<boolean> {
  await ensureBrowserExtensionRelayRunning();
  if (!relayServer?.stopWebClip) {
    return false;
  }
  return await relayServer.stopWebClip(clipId);
}

export type RelayListenAddressInUseError = Error & NodeJS.ErrnoException & {
  code: 'EADDRINUSE';
  address: typeof RELAY_HOST;
  port: typeof RELAY_PORT;
};

export type RelayAddressConflictRetryResult =
  | { status: 'started'; server: RelayRuntimeServer }
  | { status: 'blocked' };

export type RelayListenAddressAvailabilityResult =
  | { status: 'available' }
  | { status: 'blocked' };

export interface RelayAddressConflictRetryOptions {
  startRelayServer: () => Promise<RelayRuntimeServer>;
  handleInitialAddressConflict: (error: RelayListenAddressInUseError) => Promise<void>;
  handleRetryAddressConflict: (error: RelayListenAddressInUseError) => Promise<void>;
}

export interface RelayListenAddressAvailabilityOptions {
  checkRelayListenAddressAvailable: () => Promise<boolean>;
  handleInitialAddressConflict: (error: RelayListenAddressInUseError) => Promise<void>;
  handleRetryAddressConflict: (error: RelayListenAddressInUseError) => Promise<void>;
}

type RelayRuntimeModules = {
  createFileLogger: (options?: { logFilePath?: string }) => RelayRuntimeLogger;
  createCdpLogger: (options?: { logFilePath?: string; maxStringLength?: number }) => RelayRuntimeCdpLogger;
  startPlayWriterCDPRelayServer: (options?: {
    port?: number;
    host?: string;
    token?: string;
    logger?: RelayRuntimeLogger;
    cdpLogger?: RelayRuntimeCdpLogger;
    enableCliRoutes?: boolean;
    sanitizeBufferInspect?: boolean;
    getAccessPolicy?: () => BrowserAccessPolicy;
  }) => Promise<RelayRuntimeServer>;
};

type RelayRuntimeIntegritySummary = {
  fileCount: number;
  totalBytes: number;
  treeSha256: string;
};

let relayServer: RelayRuntimeServer | null = null;
let relayStateChangeListener: (() => void) | null = null;
let relayStateChangeBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
let relayRuntimeModulesPromise: Promise<RelayRuntimeModules> | null = null;
let relayRuntimeModulesDir: string | null = null;
let relayOwnedProcessEnvSnapshot: { playwriterAutoEnable: string | null } | null = null;
let startupPromise: Promise<void> | null = null;
let shutdownPromise: Promise<void> | null = null;
let appOwnsRelayProcess = false;
let lifecycleListener: BrowserExtensionRelayLifecycleListener | null = null;
const relayStatus: BrowserExtensionRelayStatus = {
  phase: 'idle',
  version: null,
  runtimeDir: null,
  relayLogPath: null,
  relayCdpLogPath: null,
  ownsRelayProcess: false,
  lastError: null,
};

const BROWSER_CONTROL_CHANGED_CHANNEL = 'browserControl:changed';
const BROWSER_CONTROL_STATUS_BROADCAST_DEBOUNCE_MS = 150;

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isRelayListenAddressInUseError(error: unknown): error is RelayListenAddressInUseError {
  if (!(error instanceof Error)) {
    return false;
  }

  const systemError = error as NodeJS.ErrnoException & {
    address?: unknown;
    port?: unknown;
  };
  return (
    systemError.code === 'EADDRINUSE'
    && systemError.address === RELAY_HOST
    && systemError.port === RELAY_PORT
  );
}

function createRelayListenAddressInUseError(): RelayListenAddressInUseError {
  const error = new Error(
    `listen EADDRINUSE: address already in use ${RELAY_BIND_ENDPOINT}`,
  ) as RelayListenAddressInUseError;
  error.code = 'EADDRINUSE';
  error.address = RELAY_HOST;
  error.port = RELAY_PORT;
  return error;
}

function closeRelayServerAfterStartupError(server: RelayRuntimeServer | null): void {
  if (!server) {
    return;
  }

  try {
    server.close();
  } catch (closeError) {
    console.warn('[BrowserExtensionRelay] Failed to close relay server after startup error:', closeError);
    emitRelayLifecycleEvent('failed to close relay server after startup error', 'warning', {
      error: getErrorMessage(closeError),
    });
  }
}

function isRelayListenAddressAvailable(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();

    const cleanup = () => {
      server.off('error', handleError);
      server.off('listening', handleListening);
    };
    const handleError = (error: NodeJS.ErrnoException) => {
      cleanup();
      if (isRelayListenAddressInUseError(error)) {
        resolve(false);
        return;
      }
      reject(error);
    };
    const handleListening = () => {
      cleanup();
      server.close(() => {
        resolve(true);
      });
    };

    server.once('error', handleError);
    server.once('listening', handleListening);
    // NOTE(victor): Probe the exact bind address because this wrapper does not receive the bundled Hono server's raw error event surface.
    server.listen(RELAY_PORT, RELAY_HOST);
  });
}

export async function ensureRelayListenAddressAvailableWithRetry(
  options: RelayListenAddressAvailabilityOptions,
): Promise<RelayListenAddressAvailabilityResult> {
  const listenError = createRelayListenAddressInUseError();

  if (await options.checkRelayListenAddressAvailable()) {
    return { status: 'available' };
  }

  await options.handleInitialAddressConflict(listenError);

  if (await options.checkRelayListenAddressAvailable()) {
    return { status: 'available' };
  }

  await options.handleRetryAddressConflict(listenError);
  return { status: 'blocked' };
}

export async function startRelayServerWithAddressConflictRetry(
  options: RelayAddressConflictRetryOptions,
): Promise<RelayAddressConflictRetryResult> {
  try {
    const server = await options.startRelayServer();
    return { status: 'started', server };
  } catch (error) {
    if (!isRelayListenAddressInUseError(error)) {
      throw error;
    }

    await options.handleInitialAddressConflict(error);
  }

  try {
    const server = await options.startRelayServer();
    return { status: 'started', server };
  } catch (error) {
    if (!isRelayListenAddressInUseError(error)) {
      throw error;
    }

    await options.handleRetryAddressConflict(error);
    return { status: 'blocked' };
  }
}

export function isBrowserExtensionRelayReadyTimeoutError(error: unknown): boolean {
  return getErrorMessage(error).includes(RELAY_READY_TIMEOUT_ERROR_FRAGMENT);
}

function updateRelayStatus(patch: Partial<BrowserExtensionRelayStatus>): void {
  Object.assign(relayStatus, patch);
}

export function getBrowserExtensionRelayStatus(): BrowserExtensionRelayStatus {
  return { ...relayStatus };
}

export function setBrowserExtensionRelayLifecycleListener(
  listener: BrowserExtensionRelayLifecycleListener | null,
): void {
  lifecycleListener = listener;
}

function emitRelayLifecycleEvent(
  message: string,
  level: BrowserExtensionRelayLifecycleLevel,
  data?: Record<string, unknown>,
): void {
  lifecycleListener?.({
    message,
    level,
    data,
  });
}

function broadcastBrowserControlChanged(reason: 'policy' | 'status'): void {
  broadcastEvent(BROWSER_CONTROL_CHANGED_CHANNEL, {
    reason,
    policy: getBrowserAccessPolicySync(),
  });
}

function clearRelayStateChangeListener(): void {
  if (relayStateChangeBroadcastTimer) {
    clearTimeout(relayStateChangeBroadcastTimer);
    relayStateChangeBroadcastTimer = null;
  }
  if (relayServer && relayStateChangeListener) {
    relayServer.off('state:changed', relayStateChangeListener);
  }
  relayStateChangeListener = null;
}

export function formatBrowserExtensionRelayStartupFailureMessage(error: unknown): string {
  const status = getBrowserExtensionRelayStatus();
  const lines = [
    'Interpreter could not start browser control.',
    '',
    'The app launched, but browser control is unavailable until this is fixed.',
    '',
    `Details: ${getErrorMessage(error)}`,
  ];

  if (status.runtimeDir) {
    lines.push(`Relay runtime: ${status.runtimeDir}`);
  }
  if (status.relayLogPath) {
    lines.push(`Relay log: ${status.relayLogPath}`);
  }
  if (status.relayCdpLogPath) {
    lines.push(`CDP log: ${status.relayCdpLogPath}`);
  }

  lines.push('');
  lines.push('Restart Interpreter. If this keeps happening, reinstall the app.');
  return lines.join('\n');
}

export function formatOptionalBrowserExtensionRelayStartupFailureLog(
  error: unknown,
  status: BrowserExtensionRelayStatus = getBrowserExtensionRelayStatus(),
): string {
  return [
    '[BrowserExtensionRelay] Optional startup failed; continuing without browser control.',
    `phase=${status.phase}`,
    `error=${JSON.stringify(getErrorMessage(error))}`,
    `runtimeDir=${status.runtimeDir ?? 'null'}`,
    `relayLogPath=${status.relayLogPath ?? 'null'}`,
    `relayCdpLogPath=${status.relayCdpLogPath ?? 'null'}`,
  ].join(' ');
}

function compareVersions(v1: string, v2: string): number {
  const parts1 = v1.split('.').map(Number);
  const parts2 = v2.split('.').map(Number);
  const len = Math.max(parts1.length, parts2.length);

  for (let i = 0; i < len; i += 1) {
    const p1 = parts1[i] || 0;
    const p2 = parts2[i] || 0;
    if (p1 !== p2) {
      return p1 - p2;
    }
  }

  return 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getRelayVersion(): Promise<string | null> {
  try {
    const response = await fetch(`${RELAY_HTTP_ENDPOINT}/version`, {
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) {
      return null;
    }
    const payload = await response.json() as { version?: unknown };
    return typeof payload.version === 'string' ? payload.version : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Relay port ownership.
//
// The relay listens on a fixed loopback port, so a second Workstation server on
// the same machine finds the port already held. A holder is replaced only when
// it is provably this same service's own older relay, proven live:
//   - exactly one LISTEN holder, not this process, running as the same OS uid;
//   - an owner identity record naming that pid, uid, home id (sha256 of the
//     canonical Interpreter home, never the raw path) and the holder's process
//     start identity, which must equal the live pid's start identity (so a
//     stale record cannot match a reused pid);
//   - a responsive relay /version that matches the record and is older;
//   - a live handshake: the holder answers a fresh nonce with an HMAC keyed by
//     the per-home secret (0600 in the Interpreter home).
// Anything else is a typed refusal and the holder is never signalled.
// ---------------------------------------------------------------------------

export const RELAY_PORT_HELD_BY_FOREIGN_PROCESS = 'relay_port_held_by_foreign_process';
const RELAY_OWNER_IDENTITY_SCHEMA = 2;
const RELAY_OWNER_IDENTITY_TIMEOUT_MS = 1_500;
const RELAY_OWNER_HANDSHAKE_TIMEOUT_MS = 1_500;
const RELAY_PROCESS_PROBE_TIMEOUT_MS = 1_500;
const RELAY_OWNER_SECRET_FILE_NAME = 'browser-relay-owner.key';
const RELAY_HANDSHAKE_MAX_LINE_BYTES = 4_096;

export type RelayPortRefusalReason =
  | 'holder_unidentified'
  | 'multiple_holders'
  | 'holder_is_current_process'
  | 'uid_unverifiable'
  | 'uid_mismatch'
  | 'identity_missing'
  | 'identity_timeout'
  | 'identity_mismatch'
  | 'identity_stale'
  | 'version_unknown'
  | 'version_not_older'
  | 'handshake_unavailable'
  | 'handshake_timeout'
  | 'handshake_mismatch';

export type RelayPortPreparationResult =
  | { status: 'free' }
  | { status: 'replaced'; pid: number }
  | {
    status: 'refused';
    code: typeof RELAY_PORT_HELD_BY_FOREIGN_PROCESS;
    reason: RelayPortRefusalReason;
    detail: string;
  };

/** Identity record published by the process that hosts the relay. Holds no raw paths. */
export interface RelayOwnerIdentity {
  schema: typeof RELAY_OWNER_IDENTITY_SCHEMA;
  port: number;
  pid: number;
  uid: number;
  homeId: string;
  version: string;
  /** Opaque start identity of the holder process (boot id and start ticks on Linux). */
  processStart: string;
  /** Loopback port of the holder's handshake listener. */
  handshakePort: number;
}

export interface RelayOwnerHandshakeResponse {
  pid: number;
  version: string;
  mac: string;
}

export interface RelayPortOwnershipProbes {
  currentPid: number;
  /** null when the platform cannot prove process ownership (Windows): always refuse. */
  currentUid: number | null;
  homeId: string;
  identityTimeoutMs: number;
  handshakeTimeoutMs: number;
  isPortAvailable: () => Promise<boolean>;
  /** Pids holding a LISTEN socket on the port (never connected clients). */
  listListenerPids: (port: number) => Promise<number[]>;
  /** Real uid of the pid, or null when it cannot be read. */
  readProcessUid: (pid: number) => Promise<number | null>;
  /** Start identity of the live pid, or null when it cannot be read. */
  readProcessStart: (pid: number) => Promise<string | null>;
  readOwnerIdentity: (port: number) => Promise<RelayOwnerIdentity | null>;
  /** Per-home handshake secret, or null when it cannot be read safely. */
  readHomeSecret: () => Promise<Buffer | null>;
  requestHandshake: (identity: RelayOwnerIdentity, nonce: string) => Promise<RelayOwnerHandshakeResponse | null>;
  createNonce: () => string;
  kill: (pid: number) => void;
}

export class RelayPortRefusalError extends Error {
  readonly code = RELAY_PORT_HELD_BY_FOREIGN_PROCESS;
  readonly reason: RelayPortRefusalReason;

  constructor(reason: RelayPortRefusalReason, detail: string) {
    super(`[BrowserExtensionRelay] ${RELAY_PORT_HELD_BY_FOREIGN_PROCESS} (${reason}): ${detail}`);
    this.name = 'RelayPortRefusalError';
    this.reason = reason;
  }
}

export function computeRelayHomeId(interpreterHome: string = resolveInterpreterHome()): string {
  return createHash('sha256').update(path.resolve(interpreterHome)).digest('hex');
}

export function computeRelayHandshakeMac(
  secret: Buffer,
  input: { nonce: string; pid: number; processStart: string; homeId: string; version: string },
): string {
  return createHmac('sha256', secret)
    .update(['relay-owner-v1', input.nonce, input.pid, input.processStart, input.homeId, input.version].join('\n'))
    .digest('hex');
}

function isEqualHex(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function refuseRelayPort(reason: RelayPortRefusalReason, detail: string): RelayPortRefusal {
  return { status: 'refused', code: RELAY_PORT_HELD_BY_FOREIGN_PROCESS, reason, detail };
}

const PROBE_TIMED_OUT = Symbol('relay-probe-timeout');

async function withProbeTimeout<T>(
  probe: () => Promise<T | null>,
  timeoutMs: number,
): Promise<T | null | typeof PROBE_TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<typeof PROBE_TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(PROBE_TIMED_OUT), timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve().then(probe).catch(() => null),
      timeout,
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

type RelayPortRefusal = Extract<RelayPortPreparationResult, { status: 'refused' }>;

/**
 * Prove, live, that the relay port holder is this service's own relay: one
 * same-uid listener whose identity record matches the live process and which
 * answers a fresh-nonce HMAC handshake keyed by this home's secret. Fails closed.
 */
async function verifyLiveRelayOwner(
  input: { port: number; runningVersion: string | null },
  probes: RelayPortOwnershipProbes,
): Promise<{ status: 'free' } | { status: 'own'; pid: number; version: string } | RelayPortRefusal> {
  if (await probes.isPortAvailable()) {
    return { status: 'free' };
  }

  const pids = [...new Set(await probes.listListenerPids(input.port).catch(() => [] as number[]))]
    .filter((pid) => Number.isInteger(pid) && pid > 0);
  if (pids.length === 0) {
    return refuseRelayPort('holder_unidentified', `port ${input.port} is held but its listener pid could not be read`);
  }
  if (pids.length > 1) {
    return refuseRelayPort('multiple_holders', `port ${input.port} has ${pids.length} listeners`);
  }
  const [pid] = pids;
  if (pid === probes.currentPid) {
    return refuseRelayPort('holder_is_current_process', `port ${input.port} is held by this process`);
  }

  if (probes.currentUid === null) {
    return refuseRelayPort('uid_unverifiable', 'process ownership cannot be proven on this platform');
  }
  const holderUid = await probes.readProcessUid(pid).catch(() => null);
  if (holderUid === null) {
    return refuseRelayPort('uid_unverifiable', `uid of pid ${pid} could not be read`);
  }
  if (holderUid !== probes.currentUid) {
    return refuseRelayPort('uid_mismatch', `pid ${pid} runs as a different user`);
  }

  const identity = await withProbeTimeout(() => probes.readOwnerIdentity(input.port), probes.identityTimeoutMs);
  if (identity === PROBE_TIMED_OUT) {
    return refuseRelayPort('identity_timeout', `relay owner identity did not answer within ${probes.identityTimeoutMs}ms`);
  }
  if (identity === null) {
    return refuseRelayPort('identity_missing', `pid ${pid} published no relay owner identity`);
  }
  if (
    identity.schema !== RELAY_OWNER_IDENTITY_SCHEMA
    || identity.port !== input.port
    || identity.pid !== pid
    || identity.uid !== probes.currentUid
    || identity.homeId !== probes.homeId
  ) {
    return refuseRelayPort('identity_mismatch', `pid ${pid} is not this service's relay`);
  }

  const liveStart = await probes.readProcessStart(pid).catch(() => null);
  if (liveStart === null || liveStart !== identity.processStart) {
    return refuseRelayPort('identity_stale', `identity record does not belong to the live pid ${pid}`);
  }

  // Only the live relay's own answer counts; a record's version is never a substitute.
  if (input.runningVersion === null) {
    return refuseRelayPort('version_unknown', `relay on pid ${pid} did not report a version`);
  }
  if (identity.version !== input.runningVersion) {
    return refuseRelayPort('identity_mismatch', `identity version ${identity.version} does not match running relay ${input.runningVersion}`);
  }

  const secret = await probes.readHomeSecret().catch(() => null);
  if (!secret || secret.length < 32) {
    return refuseRelayPort('handshake_unavailable', 'the home handshake secret is not available');
  }
  const nonce = probes.createNonce();
  const response = await withProbeTimeout(() => probes.requestHandshake(identity, nonce), probes.handshakeTimeoutMs);
  if (response === PROBE_TIMED_OUT) {
    return refuseRelayPort('handshake_timeout', `pid ${pid} did not answer the handshake within ${probes.handshakeTimeoutMs}ms`);
  }
  const expectedMac = computeRelayHandshakeMac(secret, {
    nonce,
    pid,
    processStart: identity.processStart,
    homeId: probes.homeId,
    version: input.runningVersion,
  });
  if (
    response === null
    || response.pid !== pid
    || response.version !== input.runningVersion
    || typeof response.mac !== 'string'
    || !isEqualHex(response.mac, expectedMac)
  ) {
    return refuseRelayPort('handshake_mismatch', `pid ${pid} did not prove ownership of this home`);
  }

  return { status: 'own', pid, version: input.runningVersion };
}

/**
 * Decide whether the relay port may be used for a new relay, replacing the
 * holder only when it is provably and live this service's own older relay.
 */
export async function prepareRelayPortForStartup(
  input: { port: number; runningVersion: string | null; bundledVersion: string },
  probes: RelayPortOwnershipProbes,
): Promise<RelayPortPreparationResult> {
  const verified = await verifyLiveRelayOwner(input, probes);
  if (verified.status !== 'own') {
    return verified;
  }
  if (compareVersions(verified.version, input.bundledVersion) >= 0) {
    return refuseRelayPort('version_not_older', `holder version ${verified.version} is not older than ${input.bundledVersion}`);
  }
  probes.kill(verified.pid);
  return { status: 'replaced', pid: verified.pid };
}

export type ExistingRelayReuseResult =
  | { status: 'free' }
  | { status: 'reuse'; pid: number }
  | RelayPortRefusal;

/**
 * An equal-or-newer relay answering on the port is reused only when it is
 * provably and live this service's own relay; any other responder is refused.
 */
export async function verifyExistingRelayForReuse(
  input: { port: number; runningVersion: string },
  probes: RelayPortOwnershipProbes,
): Promise<ExistingRelayReuseResult> {
  const verified = await verifyLiveRelayOwner(input, probes);
  return verified.status === 'own' ? { status: 'reuse', pid: verified.pid } : verified;
}

function resolveRelayOwnerIdentityDir(uid: number): string {
  const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim();
  return runtimeDir && path.isAbsolute(runtimeDir)
    ? path.join(runtimeDir, 'interpreter-browser-relay')
    : path.join(os.tmpdir(), `interpreter-browser-relay-${uid}`);
}

function resolveRelayOwnerIdentityPath(uid: number, port: number, dir?: string): string {
  return path.join(dir ?? resolveRelayOwnerIdentityDir(uid), `owner-${port}.json`);
}

async function isPrivateOwnedPath(target: string, uid: number, kind: 'dir' | 'file'): Promise<boolean> {
  try {
    const stats = await lstat(target);
    if (stats.isSymbolicLink() || stats.uid !== uid || (stats.mode & 0o077) !== 0) {
      return false;
    }
    return kind === 'dir' ? stats.isDirectory() : stats.isFile();
  } catch {
    return false;
  }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function parseRelayOwnerIdentity(raw: string): RelayOwnerIdentity | null {
  try {
    const value = JSON.parse(raw) as Partial<RelayOwnerIdentity>;
    if (
      value.schema !== RELAY_OWNER_IDENTITY_SCHEMA
      || !isPositiveInteger(value.port)
      || !isPositiveInteger(value.pid)
      || typeof value.uid !== 'number'
      || typeof value.homeId !== 'string'
      || !/^[0-9a-f]{64}$/.test(value.homeId)
      || typeof value.version !== 'string'
      || typeof value.processStart !== 'string'
      || value.processStart.length === 0
      || !isPositiveInteger(value.handshakePort)
    ) {
      return null;
    }
    return value as RelayOwnerIdentity;
  } catch {
    return null;
  }
}

/** Read the owner identity, trusting only a private directory and file owned by `uid`. */
export async function readRelayOwnerIdentity(
  uid: number,
  port: number,
  dir: string = resolveRelayOwnerIdentityDir(uid),
): Promise<RelayOwnerIdentity | null> {
  const filePath = resolveRelayOwnerIdentityPath(uid, port, dir);
  if (!(await isPrivateOwnedPath(dir, uid, 'dir')) || !(await isPrivateOwnedPath(filePath, uid, 'file'))) {
    return null;
  }
  try {
    return parseRelayOwnerIdentity(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export async function writeRelayOwnerIdentity(
  identity: RelayOwnerIdentity,
  dir: string = resolveRelayOwnerIdentityDir(identity.uid),
): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await isPrivateOwnedPath(dir, identity.uid, 'dir'))) {
    throw new Error('[BrowserExtensionRelay] Relay owner identity directory is not private to this user');
  }
  const filePath = resolveRelayOwnerIdentityPath(identity.uid, identity.port, dir);
  const tempPath = `${filePath}.${identity.pid}.tmp`;
  await writeFile(tempPath, JSON.stringify(identity), { mode: 0o600 });
  await rename(tempPath, filePath);
}

export async function removeRelayOwnerIdentity(
  uid: number,
  port: number,
  pid: number,
  dir: string = resolveRelayOwnerIdentityDir(uid),
): Promise<void> {
  const current = await readRelayOwnerIdentity(uid, port, dir);
  if (current?.pid === pid) {
    await rm(resolveRelayOwnerIdentityPath(uid, port, dir), { force: true });
  }
}

/**
 * Read (or create once) the per-home handshake secret. Trusted only when it is
 * a regular 0600 file owned by `uid`; anything else yields null.
 */
export async function readOrCreateRelayHomeSecret(
  uid: number,
  interpreterHome: string = resolveInterpreterHome(),
  options: { create: boolean } = { create: false },
): Promise<Buffer | null> {
  const secretPath = path.join(interpreterHome, RELAY_OWNER_SECRET_FILE_NAME);
  if (options.create && !existsSync(secretPath)) {
    try {
      await mkdir(interpreterHome, { recursive: true, mode: 0o700 });
      await writeFile(secretPath, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        return null;
      }
    }
  }
  if (!(await isPrivateOwnedPath(secretPath, uid, 'file'))) {
    return null;
  }
  try {
    const hex = (await readFile(secretPath, 'utf8')).trim();
    return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null;
  } catch {
    return null;
  }
}

function getCurrentProcessUid(platform: NodeJS.Platform = process.platform): number | null {
  if (platform === 'win32' || typeof process.getuid !== 'function') {
    return null;
  }
  return process.getuid();
}

function runProbeCommand(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(command, args, { encoding: 'utf8', timeout: RELAY_PROCESS_PROBE_TIMEOUT_MS }, (error, stdout) => {
      resolve(error && !stdout ? null : String(stdout));
    });
  });
}

async function listRelayListenerPids(port: number): Promise<number[]> {
  const output = await runProbeCommand('lsof', ['-nP', `-iTCP@${RELAY_HOST}:${port}`, '-sTCP:LISTEN', '-t']);
  if (!output) {
    return [];
  }
  return output.split('\n').map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0);
}

export function parseProcStatusRealUid(status: string): number | null {
  const match = /^Uid:\s+(\d+)\s+(\d+)/m.exec(status);
  if (!match) {
    return null;
  }
  const realUid = Number(match[1]);
  const effectiveUid = Number(match[2]);
  return realUid === effectiveUid ? realUid : null;
}

/** Field 22 (starttime, clock ticks since boot) of /proc/<pid>/stat; the comm field may contain spaces. */
export function parseProcStatStartTime(stat: string): string | null {
  const commEnd = stat.lastIndexOf(')');
  if (commEnd < 0) {
    return null;
  }
  // Fields after the comm start at field 3 (state); starttime is field 22.
  const fields = stat.slice(commEnd + 1).trim().split(/\s+/);
  const startTime = fields[22 - 3];
  return startTime && /^\d+$/.test(startTime) ? startTime : null;
}

async function readProcessUid(pid: number): Promise<number | null> {
  if (process.platform === 'linux') {
    try {
      return parseProcStatusRealUid(await readFile(`/proc/${pid}/status`, 'utf8'));
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    const output = await runProbeCommand('ps', ['-o', 'uid=', '-p', String(pid)]);
    const uid = output === null ? Number.NaN : Number(output.trim());
    return Number.isInteger(uid) && uid >= 0 ? uid : null;
  }
  return null;
}

async function readProcessStart(pid: number): Promise<string | null> {
  if (process.platform === 'linux') {
    try {
      const [stat, bootId] = await Promise.all([
        readFile(`/proc/${pid}/stat`, 'utf8'),
        readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      ]);
      const startTime = parseProcStatStartTime(stat);
      const boot = bootId.trim();
      return startTime && boot ? `linux:${boot}:${startTime}` : null;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    const output = await runProbeCommand('ps', ['-o', 'lstart=', '-p', String(pid)]);
    const started = output?.trim();
    return started ? `darwin:${started}` : null;
  }
  return null;
}

/** Ask the holder's handshake listener to answer `nonce`. Resolves null on any failure. */
export function requestRelayOwnerHandshake(
  handshakePort: number,
  nonce: string,
  timeoutMs: number = RELAY_OWNER_HANDSHAKE_TIMEOUT_MS,
): Promise<RelayOwnerHandshakeResponse | null> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const socket = net.connect({ host: RELAY_HOST, port: handshakePort });
    const finish = (value: RelayOwnerHandshakeResponse | null) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => finish(null));
    socket.once('error', () => finish(null));
    socket.once('close', () => finish(null));
    socket.once('connect', () => socket.write(`${nonce}\n`));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > RELAY_HANDSHAKE_MAX_LINE_BYTES) {
        finish(null);
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) {
        return;
      }
      try {
        const value = JSON.parse(buffer.slice(0, newline)) as Partial<RelayOwnerHandshakeResponse>;
        finish(
          isPositiveInteger(value.pid) && typeof value.version === 'string' && typeof value.mac === 'string'
            ? { pid: value.pid, version: value.version, mac: value.mac }
            : null,
        );
      } catch {
        finish(null);
      }
    });
  });
}

/** Serve handshake answers for this process's relay on an ephemeral loopback port. */
export function startRelayOwnerHandshakeServer(input: {
  secret: Buffer;
  pid: number;
  processStart: string;
  homeId: string;
  version: string;
}): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      let buffer = '';
      socket.setEncoding('utf8');
      socket.setTimeout(RELAY_OWNER_HANDSHAKE_TIMEOUT_MS, () => socket.destroy());
      socket.on('error', () => socket.destroy());
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (buffer.length > RELAY_HANDSHAKE_MAX_LINE_BYTES || (newline >= 0 && !/^[0-9a-f]{32,128}$/.test(buffer.slice(0, newline)))) {
          socket.destroy();
          return;
        }
        if (newline < 0) {
          return;
        }
        const nonce = buffer.slice(0, newline);
        const mac = computeRelayHandshakeMac(input.secret, { ...input, nonce });
        socket.end(`${JSON.stringify({ pid: input.pid, version: input.version, mac })}\n`);
      });
    });
    server.once('error', reject);
    server.listen(0, RELAY_HOST, () => {
      server.off('error', reject);
      server.unref();
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('[BrowserExtensionRelay] Handshake listener has no port'));
        return;
      }
      resolve({ port: address.port, close: () => server.close() });
    });
  });
}

function createDefaultRelayPortOwnershipProbes(): RelayPortOwnershipProbes {
  const currentUid = getCurrentProcessUid();
  return {
    currentPid: process.pid,
    currentUid,
    homeId: computeRelayHomeId(),
    identityTimeoutMs: RELAY_OWNER_IDENTITY_TIMEOUT_MS,
    handshakeTimeoutMs: RELAY_OWNER_HANDSHAKE_TIMEOUT_MS,
    isPortAvailable: isRelayListenAddressAvailable,
    listListenerPids: listRelayListenerPids,
    readProcessUid,
    readProcessStart,
    readOwnerIdentity: async (port) => (currentUid === null ? null : readRelayOwnerIdentity(currentUid, port)),
    readHomeSecret: async () => (currentUid === null ? null : readOrCreateRelayHomeSecret(currentUid)),
    requestHandshake: (identity, nonce) => requestRelayOwnerHandshake(identity.handshakePort, nonce),
    createNonce: () => randomBytes(32).toString('hex'),
    kill: (pid) => process.kill(pid, 'SIGKILL'),
  };
}

let relayPortOwnershipProbesFactory: () => RelayPortOwnershipProbes = createDefaultRelayPortOwnershipProbes;

export function setRelayPortOwnershipProbesFactoryForTests(
  factory: (() => RelayPortOwnershipProbes) | null,
): void {
  relayPortOwnershipProbesFactory = factory ?? createDefaultRelayPortOwnershipProbes;
}

let ownedRelayHandshakeServer: { port: number; close: () => void } | null = null;

function closeOwnedRelayHandshakeServer(): void {
  ownedRelayHandshakeServer?.close();
  ownedRelayHandshakeServer = null;
}

async function publishOwnedRelayIdentity(version: string): Promise<void> {
  const uid = getCurrentProcessUid();
  if (uid === null) {
    return;
  }
  // Without an identity record and handshake a later server can only refuse, never replace: safe.
  try {
    const [secret, processStart] = await Promise.all([
      readOrCreateRelayHomeSecret(uid, resolveInterpreterHome(), { create: true }),
      readProcessStart(process.pid),
    ]);
    if (!secret || !processStart) {
      console.warn('[BrowserExtensionRelay] Relay owner identity not published: handshake secret or process start unavailable');
      return;
    }
    const homeId = computeRelayHomeId();
    closeOwnedRelayHandshakeServer();
    ownedRelayHandshakeServer = await startRelayOwnerHandshakeServer({
      secret,
      pid: process.pid,
      processStart,
      homeId,
      version,
    });
    await writeRelayOwnerIdentity({
      schema: RELAY_OWNER_IDENTITY_SCHEMA,
      port: RELAY_PORT,
      pid: process.pid,
      uid,
      homeId,
      version,
      processStart,
      handshakePort: ownedRelayHandshakeServer.port,
    });
  } catch (error) {
    closeOwnedRelayHandshakeServer();
    console.warn(`[BrowserExtensionRelay] Could not publish relay owner identity: ${getErrorMessage(error)}`);
  }
}

async function withdrawOwnedRelayIdentity(): Promise<void> {
  closeOwnedRelayHandshakeServer();
  const uid = getCurrentProcessUid();
  if (uid === null) {
    return;
  }
  await removeRelayOwnerIdentity(uid, RELAY_PORT, process.pid).catch(() => undefined);
}

function coerceString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function coerceNonNegativeInteger(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function coerceBoolean(value: unknown): boolean {
  return value === true;
}

function coerceFiniteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

type NormalizedRelayTarget = Omit<BrowserControlTarget, 'tabRef'>;

function normalizeBrowserControlTarget(raw: unknown): NormalizedRelayTarget | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const target = raw as Record<string, unknown>;
  const targetId = coerceString(target.targetId);
  if (!targetId) {
    return null;
  }

  return {
    targetId,
    type: coerceString(target.type) ?? 'unknown',
    title: coerceString(target.title) ?? '',
    url: coerceString(target.url) ?? '',
    controlSource: target.shareSource === 'user'
      || target.shareSource === 'agent-created'
      || target.shareSource === 'auto-created'
      ? target.shareSource
      : undefined,
  };
}

function browserControlTabRef(connection: { extensionId: string; stableKey: string | null }, targetId: string): string {
  return `${connection.stableKey ?? connection.extensionId}:${targetId}`;
}

function browserControlChromeTabRef(
  connection: { extensionId: string; stableKey: string | null },
  chromeTabId: number,
): string {
  return `${connection.stableKey ?? connection.extensionId}:chrome-tab:${chromeTabId}`;
}

function browserControlProfileId(connection: { extensionId: string; stableKey: string | null }): string {
  return connection.stableKey ?? connection.extensionId;
}

function normalizeBrowserControlBrowserTab(
  raw: unknown,
  connection: { extensionId: string; stableKey: string | null },
): BrowserControlBrowserTab | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const tab = raw as Record<string, unknown>;
  const chromeTabId = coerceNonNegativeInteger(tab.chromeTabId);
  if (!chromeTabId) {
    return null;
  }

  const targetId = coerceString(tab.targetId);
  const sessionId = coerceString(tab.sessionId);
  const rawControlState = coerceString(tab.controlState);
  const controlStateDetail = coerceString(tab.controlStateDetail) ?? coerceString(tab.shareState);
  const controlState = rawControlState === 'observable' || rawControlState === 'controllable'
    ? rawControlState
    : coerceBoolean(tab.shared)
      ? 'controllable'
      : 'observable';

  return {
    tabRef: browserControlChromeTabRef(connection, chromeTabId),
    chromeTabId,
    windowId: coerceNonNegativeInteger(tab.windowId),
    index: coerceNonNegativeInteger(tab.index),
    active: coerceBoolean(tab.active),
    highlighted: coerceBoolean(tab.highlighted),
    pinned: coerceBoolean(tab.pinned),
    title: coerceString(tab.title) ?? '',
    url: coerceString(tab.url) ?? '',
    status: coerceString(tab.status) ?? 'unknown',
    controlState,
    ...(controlStateDetail ? { controlStateDetail } : {}),
    ...(targetId ? { targetId } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

function normalizeBrowserControlBrowserWindow(
  raw: unknown,
  connection: { extensionId: string; stableKey: string | null },
): BrowserControlBrowserWindow | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const window = raw as Record<string, unknown>;
  const windowId = coerceNonNegativeInteger(window.windowId);
  if (!windowId) {
    return null;
  }

  const rawTabs = Array.isArray(window.tabs) ? window.tabs : [];
  const rawBounds = window.bounds && typeof window.bounds === 'object'
    ? (window.bounds as Record<string, unknown>)
    : null;
  const bounds = rawBounds
    && typeof rawBounds.width === 'number'
    && typeof rawBounds.height === 'number'
    && rawBounds.width > 0
    && rawBounds.height > 0
    ? {
        left: coerceFiniteNumber(rawBounds.left),
        top: coerceFiniteNumber(rawBounds.top),
        width: coerceFiniteNumber(rawBounds.width),
        height: coerceFiniteNumber(rawBounds.height),
      }
    : undefined;

  return {
    windowId,
    focused: coerceBoolean(window.focused),
    type: coerceString(window.type) ?? 'unknown',
    state: coerceString(window.state) ?? 'unknown',
    ...(bounds ? { bounds } : {}),
    tabs: rawTabs
      .map((tab) => normalizeBrowserControlBrowserTab(tab, connection))
      .filter((tab): tab is BrowserControlBrowserTab => tab !== null),
  };
}

function normalizeBrowserControlPageElement(raw: unknown): BrowserControlPageElement | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const element = raw as Record<string, unknown>;
  const refId = coerceString(element.refId);
  const bounds = element.bounds && typeof element.bounds === 'object'
    ? element.bounds as Record<string, unknown>
    : null;
  if (!refId || !bounds) {
    return null;
  }
  const width = coerceFiniteNumber(bounds.width);
  const height = coerceFiniteNumber(bounds.height);
  if (width <= 0 || height <= 0) {
    return null;
  }

  const checked = typeof element.checked === 'boolean' ? element.checked : null;
  return {
    refId,
    index: coerceNonNegativeInteger(element.index),
    tagName: coerceString(element.tagName) ?? 'unknown',
    role: coerceString(element.role) ?? 'unknown',
    name: coerceString(element.name) ?? '',
    text: coerceString(element.text) ?? '',
    value: coerceString(element.value),
    inputType: coerceString(element.inputType),
    checked,
    disabled: coerceBoolean(element.disabled),
    editable: coerceBoolean(element.editable),
    clickable: coerceBoolean(element.clickable),
    bounds: {
      x: coerceFiniteNumber(bounds.x),
      y: coerceFiniteNumber(bounds.y),
      width,
      height,
    },
  };
}

function normalizeBrowserControlPageElementFrame(
  raw: unknown,
  maxElementsPerFrame: number,
): BrowserControlPageElementFrame | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const frame = raw as Record<string, unknown>;
  const frameId = coerceNonNegativeInteger(frame.frameId);
  const documentRevision = coerceString(frame.documentRevision);
  const rawElements = Array.isArray(frame.elements) ? frame.elements : [];
  if (!documentRevision) {
    return null;
  }
  const viewport = frame.viewport && typeof frame.viewport === 'object'
    ? frame.viewport as Record<string, unknown>
    : {};
  const rawScreenBounds = viewport.screenBounds && typeof viewport.screenBounds === 'object'
    ? viewport.screenBounds as Record<string, unknown>
    : null;
  const rawScreenWidth = rawScreenBounds ? coerceFiniteNumber(rawScreenBounds.width) : 0;
  const rawScreenHeight = rawScreenBounds ? coerceFiniteNumber(rawScreenBounds.height) : 0;
  const screenBounds = rawScreenBounds && rawScreenWidth > 0 && rawScreenHeight > 0
    ? {
        x: coerceFiniteNumber(rawScreenBounds.x),
        y: coerceFiniteNumber(rawScreenBounds.y),
        width: rawScreenWidth,
        height: rawScreenHeight,
      }
    : null;
  const elements = rawElements
    .map(normalizeBrowserControlPageElement)
    .filter((element): element is BrowserControlPageElement => element !== null);
  const boundedElements = elements.slice(0, maxElementsPerFrame);

  return {
    frameId,
    chromeDocumentId: coerceString(frame.chromeDocumentId),
    url: coerceString(frame.url) ?? '',
    documentRevision,
    viewport: {
      width: coerceFiniteNumber(viewport.width),
      height: coerceFiniteNumber(viewport.height),
      scrollX: coerceFiniteNumber(viewport.scrollX),
      scrollY: coerceFiniteNumber(viewport.scrollY),
      devicePixelRatio: coerceFiniteNumber(viewport.devicePixelRatio) || 1,
      screenBounds,
    },
    selectionText: coerceString(frame.selectionText) ?? '',
    totalElementCount: elements.length,
    returnedElementCount: boundedElements.length,
    truncatedElementCount: Math.max(0, elements.length - boundedElements.length),
    elements: boundedElements,
  };
}

function originFromUrl(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function normalizeBrowserControlConnection(raw: unknown): BrowserControlConnection | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const connection = raw as Record<string, unknown>;
  const extensionId = coerceString(connection.extensionId);
  if (!extensionId) {
    return null;
  }

  const rawTargets = Array.isArray(connection.targets) ? connection.targets : [];
  const browserTabs = connection.browserTabs && typeof connection.browserTabs === 'object'
    ? connection.browserTabs as Record<string, unknown>
    : {};
  const rawBrowserWindows = Array.isArray(browserTabs.windows) ? browserTabs.windows : [];

  const normalizedConnection = {
    extensionId,
    stableKey: coerceString(connection.stableKey),
    browserName: coerceString(connection.browser),
    version: coerceString(connection.playwriterVersion),
    activeSessions: coerceNonNegativeInteger(connection.activeTargets),
  };
  const profileId = browserControlProfileId(normalizedConnection);
  const targets = rawTargets
    .map(normalizeBrowserControlTarget)
    .filter((target): target is NormalizedRelayTarget => target !== null)
    .map((target) => ({
      ...target,
      tabRef: browserControlTabRef(normalizedConnection, target.targetId),
    }));
  const browserWindows = rawBrowserWindows
    .map((window) => normalizeBrowserControlBrowserWindow(window, normalizedConnection))
    .filter((window): window is BrowserControlBrowserWindow => window !== null);
  const focusedWindow = browserWindows.find((window) => window.focused) ?? null;
  const activeTab = (focusedWindow?.tabs ?? []).find((tab) => tab.active)
    ?? browserWindows.flatMap((window) => window.tabs).find((tab) => tab.active)
    ?? null;

  return {
    ...normalizedConnection,
    profileId,
    targets,
    browserWindows,
    focusedWindowId: focusedWindow?.windowId ?? null,
    activeTabRef: activeTab?.tabRef ?? null,
    focusedWindow,
    activeTab,
  };
}

async function fetchRelayJson<T>(pathname: string, timeoutMs: number): Promise<T | null> {
  try {
    const response = await fetch(`${RELAY_HTTP_ENDPOINT}${pathname}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return null;
    }

    return await response.json() as T;
  } catch {
    return null;
  }
}

async function postRelayJson<T>(
  pathname: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<T> {
  const response = await fetch(`${RELAY_HTTP_ENDPOINT}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const payload = await response.json().catch(() => null) as { error?: unknown } | null;
  if (!response.ok) {
    throw new Error(
      typeof payload?.error === 'string'
        ? payload.error
        : `Browser relay request failed with HTTP ${response.status}`,
    );
  }
  return payload as T;
}

async function getBrowserControlConnections(): Promise<BrowserControlConnection[]> {
  const extensionsPayload = await fetchRelayJson<{ extensions?: unknown }>('/extensions/status', 2_000);

  if (Array.isArray(extensionsPayload?.extensions)) {
    return extensionsPayload.extensions
      .map(normalizeBrowserControlConnection)
      .filter((connection): connection is BrowserControlConnection => connection !== null)
      .sort((left, right) => right.activeSessions - left.activeSessions);
  }

  const fallbackPayload = await fetchRelayJson<{
    connected?: unknown;
    browser?: unknown;
    activeTargets?: unknown;
    playwriterVersion?: unknown;
    targets?: unknown;
    browserTabs?: unknown;
  }>('/extension/status', 2_000);

  if (fallbackPayload?.connected !== true) {
    return [];
  }

  const fallbackConnection = normalizeBrowserControlConnection({
    extensionId: 'default',
    stableKey: null,
    browser: fallbackPayload.browser,
    activeTargets: fallbackPayload.activeTargets,
    playwriterVersion: fallbackPayload.playwriterVersion,
    targets: fallbackPayload.targets,
    browserTabs: fallbackPayload.browserTabs,
  });

  return fallbackConnection ? [fallbackConnection] : [];
}

export async function getBrowserControlPageElementInventory(input: {
  tabRef: string;
  maxElementsPerFrame?: number;
}): Promise<BrowserControlPageElementInventory> {
  const requestedMaxElements = input.maxElementsPerFrame ?? 80;
  const maxElementsPerFrame = Math.max(1, Math.min(Math.trunc(requestedMaxElements), 200));
  const connections = await getBrowserControlConnections();
  for (const connection of connections) {
    for (const browserWindow of connection.browserWindows) {
      const tab = browserWindow.tabs.find((candidate) => candidate.tabRef === input.tabRef);
      if (!tab) {
        continue;
      }
      const response = await postRelayJson<{
        success?: unknown;
        chromeTabId?: unknown;
        frames?: unknown;
      }>('/extension/page-elements', {
        extensionId: connection.stableKey ?? connection.extensionId,
        chromeTabId: tab.chromeTabId,
        maxElements: maxElementsPerFrame,
      }, 6_000);
      if (response.success !== true) {
        throw new Error('Browser page element inventory failed');
      }
      const frames = Array.isArray(response.frames)
        ? response.frames
            .map((frame) => normalizeBrowserControlPageElementFrame(frame, maxElementsPerFrame))
            .filter((frame): frame is BrowserControlPageElementFrame => frame !== null)
        : [];
      return {
        tabRef: tab.tabRef,
        chromeTabId: tab.chromeTabId,
        browserProfilePolicyId: connection.profileId,
        origin: originFromUrl(tab.url),
        frames,
      };
    }
  }
  throw new Error(`Browser tab not found for tabRef: ${input.tabRef}`);
}

export async function activateBrowserControlTab(input: {
  tabRef: string;
}): Promise<{ success: true }> {
  const connections = await getBrowserControlConnections();
  for (const connection of connections) {
    for (const browserWindow of connection.browserWindows) {
      const tab = browserWindow.tabs.find((candidate) => candidate.tabRef === input.tabRef);
      if (!tab) {
        continue;
      }
      const response = await postRelayJson<{
        success?: unknown;
        error?: unknown;
      }>('/extension/activate-tab', {
        extensionId: connection.stableKey ?? connection.extensionId,
        chromeTabId: tab.chromeTabId,
        windowId: browserWindow.windowId,
      }, 6_000);
      if (response.success !== true) {
        throw new Error(
          typeof response.error === 'string'
            ? response.error
            : 'Browser tab activation failed',
        );
      }
      return { success: true };
    }
  }
  throw new Error(`Browser tab not found for tabRef: ${input.tabRef}`);
}

export async function evaluateBrowserControlPageScript(input: {
  tabRef: string;
  expression: string;
  returnByValue?: boolean;
  awaitPromise?: boolean;
}): Promise<{
  tabRef: string;
  chromeTabId: number;
  type?: string;
  value?: unknown;
  description?: string;
}> {
  const connections = await getBrowserControlConnections();
  for (const connection of connections) {
    for (const browserWindow of connection.browserWindows) {
      const tab = browserWindow.tabs.find((candidate) => candidate.tabRef === input.tabRef);
      if (!tab) {
        continue;
      }
      const response = await postRelayJson<{
        success?: unknown;
        error?: unknown;
        chromeTabId?: unknown;
        type?: unknown;
        value?: unknown;
        description?: unknown;
      }>('/extension/page-eval', {
        extensionId: connection.stableKey ?? connection.extensionId,
        chromeTabId: tab.chromeTabId,
        expression: input.expression,
        returnByValue: input.returnByValue ?? true,
        awaitPromise: input.awaitPromise ?? true,
      }, 15_000);
      if (response.success !== true) {
        throw new Error(
          typeof response.error === 'string'
            ? response.error
            : 'Browser page script evaluation failed',
        );
      }
      return {
        tabRef: tab.tabRef,
        chromeTabId: coerceNonNegativeInteger(response.chromeTabId) || tab.chromeTabId,
        type: typeof response.type === 'string' ? response.type : undefined,
        value: response.value,
        description: typeof response.description === 'string' ? response.description : undefined,
      };
    }
  }
  throw new Error(`Browser tab not found for tabRef: ${input.tabRef}`);
}

export async function drawBrowserControlPageTrace(input: {
  tabRef: string;
  frameId?: number;
  refId?: string;
  bounds?: BrowserControlPageElementBounds;
  durationMs?: number;
}): Promise<BrowserControlPageTraceResult> {
  const connections = await getBrowserControlConnections();
  for (const connection of connections) {
    for (const browserWindow of connection.browserWindows) {
      const tab = browserWindow.tabs.find((candidate) => candidate.tabRef === input.tabRef);
      if (!tab) {
        continue;
      }
      const response = await postRelayJson<{
        success?: unknown;
        error?: unknown;
        chromeTabId?: unknown;
        frameId?: unknown;
        refId?: unknown;
        bounds?: unknown;
      }>('/extension/page-trace', {
        extensionId: connection.stableKey ?? connection.extensionId,
        chromeTabId: tab.chromeTabId,
        frameId: input.frameId,
        refId: input.refId,
        bounds: input.bounds,
        durationMs: input.durationMs,
      }, 6_000);
      if (response.success !== true) {
        throw new Error(
          typeof response.error === 'string'
            ? response.error
            : 'Browser page trace failed',
        );
      }
      const bounds = response.bounds && typeof response.bounds === 'object'
        ? response.bounds as Record<string, unknown>
        : null;
      if (!bounds) {
        throw new Error('Browser page trace response missing bounds');
      }
      return {
        tabRef: tab.tabRef,
        chromeTabId: coerceNonNegativeInteger(response.chromeTabId) || tab.chromeTabId,
        frameId: coerceNonNegativeInteger(response.frameId),
        refId: coerceString(response.refId),
        bounds: {
          x: coerceFiniteNumber(bounds.x),
          y: coerceFiniteNumber(bounds.y),
          width: coerceFiniteNumber(bounds.width),
          height: coerceFiniteNumber(bounds.height),
        },
      };
    }
  }
  throw new Error(`Browser tab not found for tabRef: ${input.tabRef}`);
}

export async function clickBrowserControlPageElement(input: {
  tabRef: string;
  frameId?: number;
  refId: string;
  durationMs?: number;
}): Promise<BrowserControlPageClickResult> {
  const connections = await getBrowserControlConnections();
  for (const connection of connections) {
    for (const browserWindow of connection.browserWindows) {
      const tab = browserWindow.tabs.find((candidate) => candidate.tabRef === input.tabRef);
      if (!tab) {
        continue;
      }
      const response = await postRelayJson<{
        success?: unknown;
        error?: unknown;
        chromeTabId?: unknown;
        frameId?: unknown;
        refId?: unknown;
        bounds?: unknown;
      }>('/extension/page-click', {
        extensionId: connection.stableKey ?? connection.extensionId,
        chromeTabId: tab.chromeTabId,
        frameId: input.frameId,
        refId: input.refId,
        durationMs: input.durationMs,
      }, 6_000);
      if (response.success !== true) {
        throw new Error(
          typeof response.error === 'string'
            ? response.error
            : 'Browser page click failed',
        );
      }
      const bounds = response.bounds && typeof response.bounds === 'object'
        ? response.bounds as Record<string, unknown>
        : null;
      if (!bounds) {
        throw new Error('Browser page click response missing bounds');
      }
      const clickedRefId = coerceString(response.refId);
      if (!clickedRefId) {
        throw new Error('Browser page click response missing refId');
      }
      return {
        tabRef: tab.tabRef,
        chromeTabId: coerceNonNegativeInteger(response.chromeTabId) || tab.chromeTabId,
        frameId: coerceNonNegativeInteger(response.frameId),
        refId: clickedRefId,
        bounds: {
          x: coerceFiniteNumber(bounds.x),
          y: coerceFiniteNumber(bounds.y),
          width: coerceFiniteNumber(bounds.width),
          height: coerceFiniteNumber(bounds.height),
        },
      };
    }
  }
  throw new Error(`Browser tab not found for tabRef: ${input.tabRef}`);
}

export async function typeBrowserControlPageElement(input: {
  tabRef: string;
  frameId?: number;
  refId: string;
  text: string;
  durationMs?: number;
}): Promise<BrowserControlPageTypeResult> {
  const connections = await getBrowserControlConnections();
  for (const connection of connections) {
    for (const browserWindow of connection.browserWindows) {
      const tab = browserWindow.tabs.find((candidate) => candidate.tabRef === input.tabRef);
      if (!tab) {
        continue;
      }
      const response = await postRelayJson<{
        success?: unknown;
        error?: unknown;
        chromeTabId?: unknown;
        frameId?: unknown;
        refId?: unknown;
        value?: unknown;
        bounds?: unknown;
      }>('/extension/page-type', {
        extensionId: connection.stableKey ?? connection.extensionId,
        chromeTabId: tab.chromeTabId,
        frameId: input.frameId,
        refId: input.refId,
        text: input.text,
        durationMs: input.durationMs,
      }, 6_000);
      if (response.success !== true) {
        throw new Error(
          typeof response.error === 'string'
            ? response.error
            : 'Browser page type failed',
        );
      }
      const bounds = response.bounds && typeof response.bounds === 'object'
        ? response.bounds as Record<string, unknown>
        : null;
      if (!bounds) {
        throw new Error('Browser page type response missing bounds');
      }
      const typedRefId = coerceString(response.refId);
      if (!typedRefId) {
        throw new Error('Browser page type response missing refId');
      }
      const value = coerceString(response.value);
      if (value === null) {
        throw new Error('Browser page type response missing value');
      }
      return {
        tabRef: tab.tabRef,
        chromeTabId: coerceNonNegativeInteger(response.chromeTabId) || tab.chromeTabId,
        frameId: coerceNonNegativeInteger(response.frameId),
        refId: typedRefId,
        value,
        bounds: {
          x: coerceFiniteNumber(bounds.x),
          y: coerceFiniteNumber(bounds.y),
          width: coerceFiniteNumber(bounds.width),
          height: coerceFiniteNumber(bounds.height),
        },
      };
    }
  }
  throw new Error(`Browser tab not found for tabRef: ${input.tabRef}`);
}

export async function selectBrowserControlPageElement(input: {
  tabRef: string;
  frameId?: number;
  refId: string;
  value: string;
  durationMs?: number;
}): Promise<BrowserControlPageSelectResult> {
  const connections = await getBrowserControlConnections();
  for (const connection of connections) {
    for (const browserWindow of connection.browserWindows) {
      const tab = browserWindow.tabs.find((candidate) => candidate.tabRef === input.tabRef);
      if (!tab) {
        continue;
      }
      const response = await postRelayJson<{
        success?: unknown;
        error?: unknown;
        chromeTabId?: unknown;
        frameId?: unknown;
        refId?: unknown;
        value?: unknown;
        bounds?: unknown;
      }>('/extension/page-select', {
        extensionId: connection.stableKey ?? connection.extensionId,
        chromeTabId: tab.chromeTabId,
        frameId: input.frameId,
        refId: input.refId,
        value: input.value,
        durationMs: input.durationMs,
      }, 6_000);
      if (response.success !== true) {
        throw new Error(
          typeof response.error === 'string'
            ? response.error
            : 'Browser page select failed',
        );
      }
      const bounds = response.bounds && typeof response.bounds === 'object'
        ? response.bounds as Record<string, unknown>
        : null;
      if (!bounds) {
        throw new Error('Browser page select response missing bounds');
      }
      const selectedRefId = coerceString(response.refId);
      if (!selectedRefId) {
        throw new Error('Browser page select response missing refId');
      }
      const value = coerceString(response.value);
      if (value === null) {
        throw new Error('Browser page select response missing value');
      }
      return {
        tabRef: tab.tabRef,
        chromeTabId: coerceNonNegativeInteger(response.chromeTabId) || tab.chromeTabId,
        frameId: coerceNonNegativeInteger(response.frameId),
        refId: selectedRefId,
        value,
        bounds: {
          x: coerceFiniteNumber(bounds.x),
          y: coerceFiniteNumber(bounds.y),
          width: coerceFiniteNumber(bounds.width),
          height: coerceFiniteNumber(bounds.height),
        },
      };
    }
  }
  throw new Error(`Browser tab not found for tabRef: ${input.tabRef}`);
}

export async function scrollBrowserControlPage(input: {
  tabRef: string;
  frameId?: number;
  refId?: string;
  deltaX?: number;
  deltaY?: number;
}): Promise<BrowserControlPageScrollResult> {
  const connections = await getBrowserControlConnections();
  for (const connection of connections) {
    for (const browserWindow of connection.browserWindows) {
      const tab = browserWindow.tabs.find((candidate) => candidate.tabRef === input.tabRef);
      if (!tab) {
        continue;
      }
      const response = await postRelayJson<{
        success?: unknown;
        error?: unknown;
        chromeTabId?: unknown;
        frameId?: unknown;
        refId?: unknown;
        scrollX?: unknown;
        scrollY?: unknown;
        viewport?: unknown;
      }>('/extension/page-scroll', {
        extensionId: connection.stableKey ?? connection.extensionId,
        chromeTabId: tab.chromeTabId,
        frameId: input.frameId,
        refId: input.refId,
        deltaX: input.deltaX,
        deltaY: input.deltaY,
      }, 6_000);
      if (response.success !== true) {
        throw new Error(
          typeof response.error === 'string'
            ? response.error
            : 'Browser page scroll failed',
        );
      }
      const viewport = response.viewport && typeof response.viewport === 'object'
        ? response.viewport as Record<string, unknown>
        : null;
      if (!viewport) {
        throw new Error('Browser page scroll response missing viewport');
      }
      return {
        tabRef: tab.tabRef,
        chromeTabId: coerceNonNegativeInteger(response.chromeTabId) || tab.chromeTabId,
        frameId: coerceNonNegativeInteger(response.frameId),
        refId: typeof response.refId === 'string' && response.refId ? response.refId : undefined,
        scrollX: coerceFiniteNumber(response.scrollX),
        scrollY: coerceFiniteNumber(response.scrollY),
        viewport: {
          width: coerceFiniteNumber(viewport.width),
          height: coerceFiniteNumber(viewport.height),
        },
      };
    }
  }
  throw new Error(`Browser tab not found for tabRef: ${input.tabRef}`);
}

export function buildBrowserControlStatus(
  status: BrowserExtensionRelayStatus,
  observedVersion: string | null,
  connections: BrowserControlConnection[],
  profiles = buildBrowserControlProfiles(connections, []),
): BrowserControlStatus {
  const reachable = observedVersion !== null;
  const phase: BrowserExtensionRelayPhase = reachable
    ? 'ready'
    : status.phase === 'ready'
      ? 'error'
      : status.phase;

  return {
    relay: {
      ...status,
      phase,
      version: observedVersion ?? status.version,
      lastError: reachable ? null : status.lastError,
      reachable,
      endpoint: RELAY_HTTP_ENDPOINT,
    },
    connections,
    profiles,
    connectedBrowsers: connections.length,
    activeSessions: connections.reduce((total, connection) => total + connection.activeSessions, 0),
  };
}

export async function getBrowserControlStatus(): Promise<BrowserControlStatus> {
  const [observedVersion, connections, localProfiles] = await Promise.all([
    getRelayVersion(),
    getBrowserControlConnections(),
    discoverLocalBrowserProfiles(),
  ]);

  return buildBrowserControlStatus(
    getBrowserExtensionRelayStatus(),
    observedVersion,
    connections,
    await buildBrowserControlProfilesWithLocalMatches(connections, localProfiles),
  );
}

function resolveRelayRuntimeDir(): string {
  const candidatePaths = resolveBundledResourceCandidates({
    packagedSegments: ['browser-extension-relay'],
  });

  for (const candidate of candidatePaths) {
    if (hasRequiredRelayRuntimeLayout(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `[BrowserExtensionRelay] Relay runtime not found. Checked: ${candidatePaths.join(', ')}`,
  );
}

export function hasRequiredRelayRuntimeLayout(runtimeDir: string): boolean {
  return RELAY_REQUIRED_RUNTIME_PATHS
    .map((relativePath) => path.join(runtimeDir, relativePath))
    .every((requiredPath) => existsSync(requiredPath));
}

function readRelayRuntimeVersion(runtimeDir: string): string {
  const packageJsonPath = path.join(runtimeDir, 'package.json');
  const rawPackageJson = readFileSync(packageJsonPath, 'utf8');
  const parsedPackageJson = JSON.parse(rawPackageJson) as { version?: unknown };
  if (typeof parsedPackageJson.version !== 'string' || parsedPackageJson.version.trim().length === 0) {
    throw new Error(`[BrowserExtensionRelay] Missing runtime version in ${packageJsonPath}`);
  }
  return parsedPackageJson.version;
}

function resolveRelayInstallRoot(): string {
  const userDataDir = process.env.INTERPRETER_USER_DATA_DIR?.trim();
  if (!userDataDir) {
    throw new Error('[BrowserExtensionRelay] INTERPRETER_USER_DATA_DIR is not set');
  }
  return path.join(userDataDir, RELAY_INSTALL_DIR_NAME);
}

function normalizeRelayRuntimeRelativePath(relativePath: string): string {
  return relativePath.split(path.sep).join('/');
}

async function computeRelayRuntimeIntegritySummary(runtimeDir: string): Promise<RelayRuntimeIntegritySummary> {
  const hash = createHash('sha256');
  let fileCount = 0;
  let totalBytes = 0;

  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name);
      const relativePath = normalizeRelayRuntimeRelativePath(path.relative(runtimeDir, entryPath));

      if (relativePath === RELAY_RUNTIME_MANIFEST_FILE_NAME) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        throw new Error(`[BrowserExtensionRelay] Relay runtime must not contain symlinks: ${entryPath}`);
      }
      if (entry.isDirectory()) {
        await walk(entryPath);
        continue;
      }
      if (!entry.isFile()) {
        throw new Error(`[BrowserExtensionRelay] Relay runtime contains unsupported entry: ${entryPath}`);
      }

      const fileContents = await readFile(entryPath);
      hash.update('F\0');
      hash.update(relativePath);
      hash.update('\0');
      hash.update(String(fileContents.byteLength));
      hash.update('\0');
      hash.update(fileContents);
      fileCount += 1;
      totalBytes += fileContents.byteLength;
    }
  }

  await walk(runtimeDir);

  return {
    fileCount,
    totalBytes,
    treeSha256: hash.digest('hex'),
  };
}

async function getRelayRuntimeIntegrityIssue(
  runtimeDir: string,
  bundledSummary: RelayRuntimeIntegritySummary,
): Promise<string | null> {
  try {
    const summary = await computeRelayRuntimeIntegritySummary(runtimeDir);

    if (summary.treeSha256 === bundledSummary.treeSha256) {
      return null;
    }

    const details: string[] = [];
    if (summary.fileCount !== bundledSummary.fileCount) {
      details.push(`file count mismatch (${summary.fileCount} !== ${bundledSummary.fileCount})`);
    }
    if (summary.totalBytes !== bundledSummary.totalBytes) {
      details.push(`byte size mismatch (${summary.totalBytes} !== ${bundledSummary.totalBytes})`);
    }
    details.push('tree hash mismatch');
    return details.join(', ');
  } catch (error) {
    return getErrorMessage(error);
  }
}

async function pruneOldRelayInstalls(installRoot: string, keepVersion: string): Promise<void> {
  if (!existsSync(installRoot)) {
    return;
  }

  const entries = await readdir(installRoot, { withFileTypes: true });
  await Promise.all(entries.map(async (entry) => {
    if (!entry.isDirectory() || entry.name === keepVersion || entry.name.startsWith('.')) {
      return;
    }
    await rm(path.join(installRoot, entry.name), { recursive: true, force: true });
  }));
}

export async function installRelayRuntimeFromBundledTree(
  bundledRuntimeDir: string,
  installRoot: string,
): Promise<{ runtimeDir: string; version: string }> {
  if (!hasRequiredRelayRuntimeLayout(bundledRuntimeDir)) {
    throw new Error(`[BrowserExtensionRelay] Bundled relay runtime is incomplete: ${bundledRuntimeDir}`);
  }

  const relayVersion = readRelayRuntimeVersion(bundledRuntimeDir);
  const bundledSummary = await computeRelayRuntimeIntegritySummary(bundledRuntimeDir);
  const runtimeDir = path.join(installRoot, relayVersion);

  if (hasRequiredRelayRuntimeLayout(runtimeDir) && readRelayRuntimeVersion(runtimeDir) === relayVersion) {
    const integrityIssue = await getRelayRuntimeIntegrityIssue(runtimeDir, bundledSummary);
    if (integrityIssue === null) {
      await pruneOldRelayInstalls(installRoot, relayVersion);
      return { runtimeDir, version: relayVersion };
    }
    console.warn(
      `[BrowserExtensionRelay] Reinstalling relay runtime after integrity drift runtimeDir=${runtimeDir} issue=${integrityIssue}`,
    );
  }

  await mkdir(installRoot, { recursive: true });
  const stagingDir = await mkdtemp(path.join(installRoot, `.staging-${relayVersion}-`));

  try {
    await cp(bundledRuntimeDir, stagingDir, { recursive: true, force: true });

    if (!hasRequiredRelayRuntimeLayout(stagingDir)) {
      throw new Error(`[BrowserExtensionRelay] Staged relay runtime is incomplete: ${stagingDir}`);
    }

    const stagedVersion = readRelayRuntimeVersion(stagingDir);
    if (stagedVersion !== relayVersion) {
      throw new Error(
        `[BrowserExtensionRelay] Staged relay runtime version ${stagedVersion} did not match bundled version ${relayVersion}`,
      );
    }

    const stagedIntegrityIssue = await getRelayRuntimeIntegrityIssue(stagingDir, bundledSummary);
    if (stagedIntegrityIssue !== null) {
      throw new Error(
        `[BrowserExtensionRelay] Staged relay runtime failed integrity verification: ${stagedIntegrityIssue}`,
      );
    }

    await rm(runtimeDir, { recursive: true, force: true });
    await rename(stagingDir, runtimeDir);
    await pruneOldRelayInstalls(installRoot, relayVersion);

    return { runtimeDir, version: relayVersion };
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

async function resolveRelayRuntimeInstall(): Promise<{ runtimeDir: string; relayVersion: string }> {
  const bundledRuntimeDir = resolveRelayRuntimeDir();
  const installRoot = resolveRelayInstallRoot();
  const { runtimeDir, version } = await installRelayRuntimeFromBundledTree(bundledRuntimeDir, installRoot);
  return {
    runtimeDir,
    relayVersion: version,
  };
}

function resolveRelayLogPaths(): { relayLogPath: string; relayCdpLogPath: string } {
  const appLogPath = process.env.LOG_FILE?.trim();
  const interpreterHome = process.env.INTERPRETER_HOME?.trim();
  const logDir = appLogPath
    ? path.dirname(appLogPath)
    : interpreterHome
      ? path.join(interpreterHome, 'logs')
      : path.join(process.cwd(), 'logs');
  mkdirSync(logDir, { recursive: true });
  return {
    relayLogPath: path.join(logDir, RELAY_LOG_FILE_NAME),
    relayCdpLogPath: path.join(logDir, RELAY_CDP_LOG_FILE_NAME),
  };
}

function ensureRelayLogDirectory(logFilePath: string): void {
  mkdirSync(path.dirname(logFilePath), { recursive: true });
}

function logRelayLoggerFailure(logFilePath: string, error: unknown): void {
  console.warn(
    `[BrowserExtensionRelay] Relay log write failed path=${logFilePath} error=${getErrorMessage(error)}`,
  );
}

export function createResilientRelayRuntimeLogger(logger: RelayRuntimeLogger): RelayRuntimeLogger {
  return {
    ...logger,
    log: async (...args: unknown[]) => {
      try {
        ensureRelayLogDirectory(logger.logFilePath);
        await logger.log(...args);
      } catch (error) {
        logRelayLoggerFailure(logger.logFilePath, error);
      }
    },
    error: async (...args: unknown[]) => {
      try {
        ensureRelayLogDirectory(logger.logFilePath);
        await logger.error(...args);
      } catch (error) {
        logRelayLoggerFailure(logger.logFilePath, error);
      }
    },
  };
}

export function createResilientRelayRuntimeCdpLogger(logger: RelayRuntimeCdpLogger): RelayRuntimeCdpLogger {
  return {
    ...logger,
    log: (entry: unknown) => {
      try {
        ensureRelayLogDirectory(logger.logFilePath);
        logger.log(entry);
      } catch (error) {
        logRelayLoggerFailure(logger.logFilePath, error);
      }
    },
  };
}

function resolveRelayRuntimeModuleUrl(runtimeDir: string, relativePath: string): string {
  return pathToFileURL(path.join(runtimeDir, 'dist', relativePath)).href;
}

async function loadRelayRuntimeModules(runtimeDir: string): Promise<RelayRuntimeModules> {
  if (relayRuntimeModulesPromise && relayRuntimeModulesDir === runtimeDir) {
    return relayRuntimeModulesPromise;
  }

  relayRuntimeModulesDir = runtimeDir;
  relayRuntimeModulesPromise = Promise.all([
    import(resolveRelayRuntimeModuleUrl(runtimeDir, 'cdp-relay.js')),
    import(resolveRelayRuntimeModuleUrl(runtimeDir, 'create-logger.js')),
    import(resolveRelayRuntimeModuleUrl(runtimeDir, 'cdp-log.js')),
  ]).then(([cdpRelayModule, fileLoggerModule, cdpLoggerModule]) => {
    const startPlayWriterCDPRelayServer = (cdpRelayModule as {
      startPlayWriterCDPRelayServer?: RelayRuntimeModules['startPlayWriterCDPRelayServer'];
    }).startPlayWriterCDPRelayServer;
    const createFileLogger = (fileLoggerModule as {
      createFileLogger?: RelayRuntimeModules['createFileLogger'];
    }).createFileLogger;
    const createCdpLogger = (cdpLoggerModule as {
      createCdpLogger?: RelayRuntimeModules['createCdpLogger'];
    }).createCdpLogger;

    if (typeof startPlayWriterCDPRelayServer !== 'function') {
      throw new Error('[BrowserExtensionRelay] Bundled relay runtime missing startPlayWriterCDPRelayServer export');
    }
    if (typeof createFileLogger !== 'function') {
      throw new Error('[BrowserExtensionRelay] Bundled relay runtime missing createFileLogger export');
    }
    if (typeof createCdpLogger !== 'function') {
      throw new Error('[BrowserExtensionRelay] Bundled relay runtime missing createCdpLogger export');
    }

    return {
      startPlayWriterCDPRelayServer,
      createFileLogger,
      createCdpLogger,
    };
  }).catch((error) => {
    relayRuntimeModulesPromise = null;
    relayRuntimeModulesDir = null;
    throw error;
  });

  return relayRuntimeModulesPromise;
}

function applyOwnedRelayProcessEnv(): void {
  if (!relayOwnedProcessEnvSnapshot) {
    relayOwnedProcessEnvSnapshot = {
      playwriterAutoEnable: process.env.PLAYWRITER_AUTO_ENABLE ?? null,
    };
  }

  process.env.PLAYWRITER_AUTO_ENABLE = '1';
}

function restoreOwnedRelayProcessEnv(): void {
  if (!relayOwnedProcessEnvSnapshot) {
    return;
  }

  const { playwriterAutoEnable } = relayOwnedProcessEnvSnapshot;
  if (playwriterAutoEnable === null) {
    delete process.env.PLAYWRITER_AUTO_ENABLE;
  } else {
    process.env.PLAYWRITER_AUTO_ENABLE = playwriterAutoEnable;
  }
  relayOwnedProcessEnvSnapshot = null;
}

function closeOwnedRelayServerIfPresent(reason: string): void {
  if (!relayServer || !appOwnsRelayProcess) {
    return;
  }

  clearRelayStateChangeListener();

  emitRelayLifecycleEvent(reason, 'info', {
    runtimeDir: relayStatus.runtimeDir,
  });

  try {
    relayServer.close();
  } catch (error) {
    console.warn('[BrowserExtensionRelay] Failed to close owned relay server before restart:', error);
    emitRelayLifecycleEvent('failed to close owned relay server before restart', 'warning', {
      error: getErrorMessage(error),
      runtimeDir: relayStatus.runtimeDir,
    });
  }

  relayServer = null;
  appOwnsRelayProcess = false;
  restoreOwnedRelayProcessEnv();
  void withdrawOwnedRelayIdentity();
  broadcastBrowserControlChanged('status');
}

async function waitForRelayReady(expectedVersion: string, relayLogPath: string): Promise<void> {
  const startTime = Date.now();

  while (Date.now() - startTime < RELAY_READY_TIMEOUT_MS) {
    const runningVersion = await getRelayVersion();
    if (runningVersion === null) {
      await sleep(RELAY_READY_POLL_INTERVAL_MS);
      continue;
    }

    if (runningVersion === expectedVersion || compareVersions(runningVersion, expectedVersion) > 0) {
      return;
    }

    emitRelayLifecycleEvent('running relay version is older than bundled runtime', 'error', {
      expectedVersion,
      runningVersion,
    });
    throw new Error(
      `[BrowserExtensionRelay] Relay responded with older version ${runningVersion}; expected ${expectedVersion}`,
    );
  }

  emitRelayLifecycleEvent('timed out waiting for readiness', 'error', {
    expectedVersion,
    relayLogPath,
    timeoutMs: RELAY_READY_TIMEOUT_MS,
  });
  throw new Error(
    `[BrowserExtensionRelay] Timed out waiting for relay readiness after ${RELAY_READY_TIMEOUT_MS}ms. Check ${relayLogPath}`,
  );
}

function refuseRelayPortConflict(detail: string): RelayPortRefusal {
  return { status: 'refused', code: RELAY_PORT_HELD_BY_FOREIGN_PROCESS, reason: 'holder_unidentified', detail };
}

function refuseRelayStartup(
  refusal: RelayPortRefusal,
  runtimeDir: string,
): never {
  console.warn(
    `[BrowserExtensionRelay] Not starting relay: ${refusal.code} reason=${refusal.reason} ${refusal.detail}; the current holder was left running.`,
  );
  emitRelayLifecycleEvent('relay port held by another process; relay not started', 'warning', {
    code: refusal.code,
    reason: refusal.reason,
    detail: refusal.detail,
    port: RELAY_PORT,
  });
  updateRelayStatus({
    phase: 'error',
    runtimeDir,
    ownsRelayProcess: false,
    lastError: `${refusal.code}: ${refusal.detail}`,
  });
  throw new RelayPortRefusalError(refusal.reason, refusal.detail);
}

async function startOwnedRelay(): Promise<void> {
  const { runtimeDir, relayVersion } = await resolveRelayRuntimeInstall();
  const existingRelayVersion = await getRelayVersion();

  const existingRelayReuse = existingRelayVersion !== null && compareVersions(existingRelayVersion, relayVersion) >= 0
    ? await verifyExistingRelayForReuse(
      { port: RELAY_PORT, runningVersion: existingRelayVersion },
      relayPortOwnershipProbesFactory(),
    )
    : null;
  if (existingRelayReuse?.status === 'refused') {
    refuseRelayStartup(existingRelayReuse, runtimeDir);
  }
  if (existingRelayReuse?.status === 'reuse') {
    console.log(`[BrowserExtensionRelay] Reusing this service's relay pid=${existingRelayReuse.pid} version=${existingRelayVersion}`);
    emitRelayLifecycleEvent('reusing existing relay', 'info', {
      runningVersion: existingRelayVersion,
      bundledVersion: relayVersion,
      runtimeDir,
    });
    relayServer = null;
    appOwnsRelayProcess = false;
    restoreOwnedRelayProcessEnv();
    updateRelayStatus({
      phase: 'ready',
      version: existingRelayVersion,
      runtimeDir,
      relayLogPath: null,
      relayCdpLogPath: null,
      ownsRelayProcess: false,
      lastError: null,
    });
    return;
  }

  closeOwnedRelayServerIfPresent('closing owned relay server before relay startup');
  const portPreparation = await prepareRelayPortForStartup(
    { port: RELAY_PORT, runningVersion: existingRelayVersion, bundledVersion: relayVersion },
    relayPortOwnershipProbesFactory(),
  );
  if (portPreparation.status === 'refused') {
    refuseRelayStartup(portPreparation, runtimeDir);
  }
  if (portPreparation.status === 'replaced') {
    console.log(
      `[BrowserExtensionRelay] Replacing this service's older relay pid=${portPreparation.pid} version=${existingRelayVersion ?? 'unresponsive'} with bundled version=${relayVersion}`,
    );
    emitRelayLifecycleEvent('replaced own older relay', 'warning', {
      runningVersion: existingRelayVersion,
      bundledVersion: relayVersion,
      pid: portPreparation.pid,
      port: RELAY_PORT,
    });
    await sleep(250);
  }

  const { relayLogPath, relayCdpLogPath } = resolveRelayLogPaths();

  updateRelayStatus({
    phase: 'starting',
    version: relayVersion,
    runtimeDir,
    relayLogPath,
    relayCdpLogPath,
    ownsRelayProcess: false,
    lastError: null,
  });

  console.log(`[BrowserExtensionRelay] Starting relay runtime=${runtimeDir}`);
  emitRelayLifecycleEvent('starting relay server', 'info', {
    runtimeDir,
    relayVersion,
    relayLogPath,
    relayCdpLogPath,
    timeoutMs: RELAY_READY_TIMEOUT_MS,
  });
  // Load and host the bundled relay inside the current app process so startup
  // does not relaunch the Electron executable as a second dock-visible app.
  const relayRuntime = await loadRelayRuntimeModules(runtimeDir);
  applyOwnedRelayProcessEnv();

  let startedRelayServer: RelayRuntimeServer | null = null;
  try {
    const logger = createResilientRelayRuntimeLogger(
      relayRuntime.createFileLogger({ logFilePath: relayLogPath }),
    );
    const cdpLogger = createResilientRelayRuntimeCdpLogger(
      relayRuntime.createCdpLogger({ logFilePath: relayCdpLogPath }),
    );

    const startRelayServer = async (): Promise<RelayRuntimeServer> => {
      const server = await relayRuntime.startPlayWriterCDPRelayServer({
        host: RELAY_HOST,
        port: RELAY_PORT,
        logger,
        cdpLogger,
        enableCliRoutes: false,
        sanitizeBufferInspect: false,
        getAccessPolicy: () => getBrowserAccessPolicyWithGrants(getBrowserAccessPolicySync()),
      });
      try {
        await waitForRelayReady(relayVersion, relayLogPath);
        return server;
      } catch (error) {
        closeRelayServerAfterStartupError(server);
        throw error;
      }
    };

    const logAddressInUseWarning = async (message: string, error: Error): Promise<void> => {
      console.warn(`[BrowserExtensionRelay] ${message}`, error);
      emitRelayLifecycleEvent(message, 'warning', {
        error: error.message,
        port: RELAY_PORT,
      });
      await logger.log(`[BrowserExtensionRelay] WARNING: ${message}`, error);
    };

    // NOTE(victor): Keep EADDRINUSE in the local startup flow before the nested Hono server can emit it process-wide.
    const listenAddressResult = await ensureRelayListenAddressAvailableWithRetry({
      checkRelayListenAddressAvailable: isRelayListenAddressAvailable,
      handleInitialAddressConflict: async (error) => {
        await logAddressInUseWarning(
          `Relay port ${RELAY_BIND_ENDPOINT} is already in use; waiting before one retry.`,
          error,
        );
        await sleep(250);
      },
      handleRetryAddressConflict: async (error) => {
        await logAddressInUseWarning(
          `Relay port ${RELAY_BIND_ENDPOINT} is still in use after retry; browser control will retry on the next invocation.`,
          error,
        );
        relayServer = null;
        appOwnsRelayProcess = false;
        restoreOwnedRelayProcessEnv();
        refuseRelayStartup(
          refuseRelayPortConflict(`port ${RELAY_BIND_ENDPOINT} was taken by another process during startup`),
          runtimeDir,
        );
      },
    });

    if (listenAddressResult.status === 'blocked') {
      refuseRelayStartup(
        refuseRelayPortConflict(`port ${RELAY_BIND_ENDPOINT} was taken by another process during startup`),
        runtimeDir,
      );
    }

    const relayStartupResult = await startRelayServerWithAddressConflictRetry({
      startRelayServer,
      handleInitialAddressConflict: async (error) => {
        await logAddressInUseWarning(
          `Relay port ${RELAY_BIND_ENDPOINT} is already in use; waiting before one retry.`,
          error,
        );
        await sleep(250);
      },
      handleRetryAddressConflict: async (error) => {
        await logAddressInUseWarning(
          `Relay port ${RELAY_BIND_ENDPOINT} is still in use after retry; browser control will retry on the next invocation.`,
          error,
        );
        relayServer = null;
        appOwnsRelayProcess = false;
        restoreOwnedRelayProcessEnv();
        refuseRelayStartup(
          refuseRelayPortConflict(`port ${RELAY_BIND_ENDPOINT} was taken by another process during startup`),
          runtimeDir,
        );
      },
    });

    if (relayStartupResult.status === 'blocked') {
      refuseRelayStartup(
        refuseRelayPortConflict(`port ${RELAY_BIND_ENDPOINT} was taken by another process during startup`),
        runtimeDir,
      );
    }

    startedRelayServer = relayStartupResult.server;
  } catch (error) {
    closeRelayServerAfterStartupError(startedRelayServer);
    relayServer = null;
    appOwnsRelayProcess = false;
    restoreOwnedRelayProcessEnv();
    broadcastBrowserControlChanged('status');
    throw error;
  }

  relayServer = startedRelayServer;
  relayStateChangeListener = () => {
    if (relayStateChangeBroadcastTimer) {
      return;
    }
    relayStateChangeBroadcastTimer = setTimeout(() => {
      relayStateChangeBroadcastTimer = null;
      broadcastBrowserControlChanged('status');
    }, BROWSER_CONTROL_STATUS_BROADCAST_DEBOUNCE_MS);
  };
  relayServer.on('state:changed', relayStateChangeListener);
  appOwnsRelayProcess = true;
  updateRelayStatus({
    phase: 'ready',
    version: relayVersion,
    runtimeDir,
    relayLogPath,
    relayCdpLogPath,
    ownsRelayProcess: true,
    lastError: null,
  });
  emitRelayLifecycleEvent('relay ready', 'info', {
    relayVersion,
    runtimeDir,
  });
  await publishOwnedRelayIdentity(relayVersion);
  console.log(`[BrowserExtensionRelay] Relay ready version=${relayVersion}`);
  broadcastBrowserControlChanged('status');
}

export async function probeOwnedRelayReachable(
  probeVersion: () => Promise<string | null> = getRelayVersion,
  waitFn: (ms: number) => Promise<void> = sleep,
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const runningVersion = await probeVersion();
    if (runningVersion !== null) {
      return true;
    }
    if (attempt === 0) {
      await waitFn(250);
    }
  }
  return false;
}

export async function runCoalescedRelayEnsure(
  ensureStep: () => Promise<void>,
  state: { inflight: Promise<void> | null },
): Promise<void> {
  if (state.inflight) {
    return state.inflight;
  }
  state.inflight = ensureStep().finally(() => {
    state.inflight = null;
  });
  return state.inflight;
}

const relayEnsureState = {
  get inflight() {
    return startupPromise;
  },
  set inflight(value: Promise<void> | null) {
    startupPromise = value;
  },
};

export async function ensureBrowserExtensionRelayRunning(): Promise<void> {
  return runCoalescedRelayEnsure(async () => {
    try {
      if (relayServer && appOwnsRelayProcess) {
        if (await probeOwnedRelayReachable()) {
          return;
        }

        console.warn('[BrowserExtensionRelay] Owned relay became unreachable; restarting');
        emitRelayLifecycleEvent('owned relay became unreachable; restarting', 'warning', {
          runtimeDir: relayStatus.runtimeDir,
        });

        const serverToClose = relayServer;
        if (serverToClose) {
          try {
            clearRelayStateChangeListener();
            serverToClose.close();
          } catch (error) {
            console.warn('[BrowserExtensionRelay] Failed to close unreachable relay server:', error);
            emitRelayLifecycleEvent('failed to close unreachable relay server', 'warning', {
              error: getErrorMessage(error),
            });
          }
        }

        relayServer = null;
        appOwnsRelayProcess = false;
        restoreOwnedRelayProcessEnv();
        updateRelayStatus({
          phase: 'error',
          ownsRelayProcess: false,
          lastError: 'Owned relay became unreachable',
        });
        broadcastBrowserControlChanged('status');
      }

      await startOwnedRelay();
    } catch (error) {
      updateRelayStatus({
        phase: 'error',
        ownsRelayProcess: appOwnsRelayProcess,
        lastError: getErrorMessage(error),
      });
      emitRelayLifecycleEvent('startup failed', 'error', {
        error: getErrorMessage(error),
        phase: relayStatus.phase,
        runtimeDir: relayStatus.runtimeDir,
        relayLogPath: relayStatus.relayLogPath,
        relayCdpLogPath: relayStatus.relayCdpLogPath,
      });
      throw error;
    }
  }, relayEnsureState);
}

export async function shutdownBrowserExtensionRelay(): Promise<void> {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  const server = relayServer;
  if (!server || !appOwnsRelayProcess) {
    return;
  }

  shutdownPromise = (async () => {
    try {
      emitRelayLifecycleEvent('closing owned relay server', 'info', {
        runtimeDir: relayStatus.runtimeDir,
      });
      clearRelayStateChangeListener();
      server.close();
    } catch (error) {
      console.warn('[BrowserExtensionRelay] Failed to close relay server:', error);
      emitRelayLifecycleEvent('failed to close relay server', 'warning', {
        error: getErrorMessage(error),
      });
    }

    relayServer = null;
    appOwnsRelayProcess = false;
    restoreOwnedRelayProcessEnv();
    await withdrawOwnedRelayIdentity();
    updateRelayStatus({
      phase: 'stopped',
      ownsRelayProcess: false,
      lastError: null,
    });
    emitRelayLifecycleEvent('relay shutdown complete', 'info', {
      runtimeDir: relayStatus.runtimeDir,
    });
    broadcastBrowserControlChanged('status');
  })().finally(() => {
    shutdownPromise = null;
  });

  return shutdownPromise;
}
