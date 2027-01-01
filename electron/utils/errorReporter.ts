import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { resolveInterpreterConfigFile } from '../../shared/interpreterConfigPaths';
import { hasActiveConsent, profileStamp, registerAutomaticReport } from '../../server/telemetry';
import {
  APPROVED_DIRECT_ERROR_INGEST_URL,
  APPROVED_MINIDUMP_GCS_BUCKET,
  DEFAULT_DIRECT_ERROR_UPLOADS_BASE_URL,
  NATIVE_PROCESS_CRASH_MESSAGE,
} from '../../shared/constants/errorReporting';
import type {
  ErrorBreadcrumb,
  ErrorEvent,
  ErrorEventHint,
  ErrorExceptionValue,
  ErrorSeverityLevel,
  ErrorStackFrame,
} from '../../shared/errorReportingTypes';
import {
  getMainProcessBeforeSendTelemetry,
  sanitizeCodexSentryEvent,
  shouldSendSentryEvent,
} from './codexSentry';
import type { MainProcessUnhandledRejectionIgnoreMatcher } from './transientNetworkErrors';

const MAX_BREADCRUMBS = 40;
const MAX_STACK_FRAMES = 40;
const MAX_EXCEPTIONS = 4;
const MAX_WIRE_JSON_BYTES = 131_072;
const MIN_MINIDUMP_BYTES = 32;
const MAX_MINIDUMP_BYTES = 200 * 1024 * 1024;
const EVENT_ID_RE = /^[0-9a-f]{32}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const LABEL_RE = /^[a-zA-Z0-9_.:+@-]{1,96}$/;
const WIRE_LEVELS = new Set(['debug', 'info', 'warning', 'error', 'fatal']);
const ALLOWED_TAG_KEYS = [
  'error_family',
  'codex_error_family',
  'component',
  'mechanism',
  'source',
  'channel',
  'environment',
  'code',
  'process',
] as const;
const ALLOWED_CONTEXT_GROUPS = ['app', 'os', 'runtime', 'device', 'browser', 'electron', 'node'] as const;
const ALLOWED_CONTEXT_FIELDS = ['name', 'version', 'arch', 'build', 'app_version', 'app_build'] as const;

export type ErrorReporterProcessKind = 'main' | 'renderer' | 'server' | 'oo-editors' | 'native';

export interface ErrorReporterRuntimeConfig {
  enabled: boolean;
  endpointUrl: string;
  uploadsBaseUrl?: string;
  environment: string;
  release: string;
  platform?: string;
  arch?: string;
  processKind?: ErrorReporterProcessKind;
  ignoreErrors?: readonly RegExp[];
  getTelemetryEnabled: () => Promise<boolean | null>;
  onBeforeSendTelemetry?: (
    telemetry: Pick<NonNullable<ReturnType<typeof getMainProcessBeforeSendTelemetry>>, 'errorType' | 'context'>,
    dispatch: ReportDispatch,
    signal: AbortSignal,
  ) => void | Promise<void>;
  fetchImpl?: typeof fetch;
}

export interface WireErrorIngestResponse {
  event_id: string;
  upload_capability?: string;
}

function sanitizeLabel(raw: unknown, fallback = ''): string {
  if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') {
    return fallback;
  }
  const normalized = String(raw)
    .trim()
    .replace(/[^a-zA-Z0-9_.:+@-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 96);
  return LABEL_RE.test(normalized) ? normalized : fallback;
}

function sanitizeSingleLine(raw: unknown, limit = 512): string {
  if (typeof raw !== 'string') {
    return '';
  }
  const firstLine = (raw.slice(0, 2048).split(/\r?\n/, 1)[0] ?? '').trim();
  return firstLine.slice(0, limit);
}

const STACK_FRAME_PARENS_RE = /^\s*at\s+(.+?)\s+\((.+?):(\d+):(\d+)\)\s*$/;
const STACK_FRAME_BARE_RE = /^\s*at\s+(.+?):(\d+):(\d+)\s*$/;
const STACK_FRAME_FUNC_ONLY_RE = /^\s*at\s+(.+?)\s+\((.+)\)\s*$/;

function toBasenameLabel(filePath: string): string {
  const withoutQuery = filePath.split(/[?#]/, 1)[0] ?? '';
  const base = withoutQuery.split(/[\\/]/).pop() ?? '';
  return sanitizeLabel(base, 'unknown');
}

export function parseStackFrames(stack: string | undefined): ErrorStackFrame[] {
  if (!stack || typeof stack !== 'string') {
    return [];
  }
  const lines = stack.split(/\r?\n/).slice(1);
  const parsedTopDown: ErrorStackFrame[] = [];

  for (const line of lines) {
    let fn = '<anonymous>';
    let rawFile = '';
    let lineno: number | undefined;
    let colno: number | undefined;

    const matchParens = line.match(STACK_FRAME_PARENS_RE);
    if (matchParens) {
      fn = matchParens[1]?.trim() || '<anonymous>';
      rawFile = matchParens[2] ?? '';
      lineno = Number.parseInt(matchParens[3] ?? '', 10);
      colno = Number.parseInt(matchParens[4] ?? '', 10);
    } else {
      const matchBare = line.match(STACK_FRAME_BARE_RE);
      if (matchBare) {
        rawFile = matchBare[1] ?? '';
        lineno = Number.parseInt(matchBare[2] ?? '', 10);
        colno = Number.parseInt(matchBare[3] ?? '', 10);
      } else {
        const matchFuncOnly = line.match(STACK_FRAME_FUNC_ONLY_RE);
        if (!matchFuncOnly) {
          continue;
        }
        fn = matchFuncOnly[1]?.trim() || '<anonymous>';
        rawFile = matchFuncOnly[2] ?? '';
      }
    }

    const inApp = !rawFile.includes('node_modules') && !rawFile.startsWith('node:');
    const frame: ErrorStackFrame = {
      filename: toBasenameLabel(rawFile),
      function: sanitizeSingleLine(fn, 96) || '<anonymous>',
      in_app: inApp,
    };
    if (typeof lineno === 'number' && Number.isInteger(lineno) && lineno >= 0) {
      frame.lineno = lineno;
    }
    if (typeof colno === 'number' && Number.isInteger(colno) && colno >= 0) {
      frame.colno = colno;
    }
    parsedTopDown.push(frame);
  }

  // Sentry / feedback_service convention orders frames oldest -> newest (inmost frame last).
  return parsedTopDown.slice(0, MAX_STACK_FRAMES).reverse();
}

export function parseErrorToExceptionValues(
  error: unknown,
  mechanismType?: string,
): ErrorExceptionValue[] {
  const chain: ErrorExceptionValue[] = [];
  let current: unknown = error;
  const visited = new Set<unknown>();

  while (current !== undefined && current !== null && chain.length < MAX_EXCEPTIONS) {
    if (typeof current === 'object') {
      if (visited.has(current)) break;
      visited.add(current);
    }

    if (current instanceof Error) {
      const frames = parseStackFrames(current.stack);
      chain.push({
        type: sanitizeLabel(current.name || 'Error', 'Error'),
        value: sanitizeSingleLine(current.message || current.name || 'Error', 512) || 'Error',
        ...(frames.length > 0 ? { stacktrace: { frames } } : {}),
        ...(mechanismType && chain.length === 0
          ? { mechanism: { type: mechanismType, handled: mechanismType === 'manual' } }
          : {}),
      });
      current = (current as Error & { cause?: unknown }).cause;
    } else if (typeof current === 'object' && current !== null && 'message' in current) {
      const candidate = current as { name?: unknown; message?: unknown; stack?: unknown; cause?: unknown };
      const frames = typeof candidate.stack === 'string' ? parseStackFrames(candidate.stack) : [];
      chain.push({
        type: sanitizeLabel(typeof candidate.name === 'string' ? candidate.name : 'Error', 'Error'),
        value: sanitizeSingleLine(String(candidate.message ?? 'Error'), 512) || 'Error',
        ...(frames.length > 0 ? { stacktrace: { frames } } : {}),
        ...(mechanismType && chain.length === 0
          ? { mechanism: { type: mechanismType, handled: mechanismType === 'manual' } }
          : {}),
      });
      current = candidate.cause;
    } else {
      chain.push({
        type: 'Error',
        value: sanitizeSingleLine(String(current), 512) || 'Error',
        ...(mechanismType && chain.length === 0
          ? { mechanism: { type: mechanismType, handled: mechanismType === 'manual' } }
          : {}),
      });
      break;
    }
  }

  return chain.reverse();
}

export interface WirePayloadMeta {
  release: string;
  platform: string;
  arch: string;
  processKind: ErrorReporterProcessKind;
  environment: string;
  globalTags?: Record<string, string>;
  breadcrumbs?: readonly ErrorBreadcrumb[];
  eventId?: string;
  retryKey?: string;
}

export function buildWireErrorPayload(
  event: ErrorEvent,
  meta: WirePayloadMeta,
): { eventId: string; retryKey: string; json: string; payload: Record<string, unknown> } {
  const eventId = meta.eventId && EVENT_ID_RE.test(meta.eventId)
    ? meta.eventId
    : randomBytes(16).toString('hex');
  const retryKey = meta.retryKey && HEX_64_RE.test(meta.retryKey)
    ? meta.retryKey
    : randomBytes(32).toString('hex');

  const rawProcess = typeof event.tags?.process === 'string'
    ? event.tags.process
    : meta.processKind;
  const processLabel = sanitizeLabel(rawProcess, meta.processKind);
  const releaseLabel = sanitizeLabel(event.release || meta.release, 'interpreter-workstation@0.0.0');
  const platformLabel = sanitizeLabel(meta.platform, process.platform);
  const archLabel = sanitizeLabel(meta.arch, process.arch);

  const rawValues = event.exception?.values ?? [];
  const wireValues = rawValues.slice(-MAX_EXCEPTIONS).map((item) => {
    const frames = (item.stacktrace?.frames ?? []).slice(-MAX_STACK_FRAMES).map((frame) => {
      const out: Record<string, unknown> = {
        filename: toBasenameLabel(frame.filename || frame.abs_path || 'unknown'),
        function: sanitizeSingleLine(frame.function || '<anonymous>', 96) || '<anonymous>',
        in_app: frame.in_app === true,
      };
      if (typeof frame.lineno === 'number' && Number.isInteger(frame.lineno) && frame.lineno >= 0) {
        out.lineno = frame.lineno;
      }
      if (typeof frame.colno === 'number' && Number.isInteger(frame.colno) && frame.colno >= 0) {
        out.colno = frame.colno;
      }
      return out;
    });
    return {
      type: sanitizeLabel(item.type || 'Error', 'Error'),
      value: sanitizeSingleLine(item.value || '', 512),
      stacktrace: { frames },
    };
  });

  let message = sanitizeSingleLine(event.message ?? event.logentry?.message ?? '', 512);
  const hasPrimaryException = wireValues.some((v) => Boolean(v.value));
  if (!message && !hasPrimaryException) {
    message = processLabel === 'native' ? NATIVE_PROCESS_CRASH_MESSAGE : 'Unhandled application error';
  }

  const mergedTags: Record<string, unknown> = {
    environment: meta.environment,
    process: processLabel,
    ...(meta.globalTags ?? {}),
    ...(event.tags ?? {}),
  };

  const codexContext = event.contexts?.codex as Record<string, unknown> | undefined;
  const rawErrorFamily =
    (typeof codexContext?.errorFamily === 'string' ? codexContext.errorFamily : undefined)
    ?? mergedTags['error_family']
    ?? mergedTags['error.family']
    ?? mergedTags['codex_error_family']
    ?? mergedTags['codex.error.family'];
  const errorFamily = sanitizeLabel(rawErrorFamily, '');
  if (errorFamily) {
    mergedTags.error_family = errorFamily;
  }
  if (mergedTags['codex.error.family'] && !mergedTags.codex_error_family) {
    mergedTags.codex_error_family = mergedTags['codex.error.family'];
  }

  const wireTags: Record<string, string> = {};
  for (const key of ALLOWED_TAG_KEYS) {
    const label = sanitizeLabel(mergedTags[key], '');
    if (label) {
      wireTags[key] = label;
    }
  }

  const wireContexts: Record<string, Record<string, string>> = {};
  if (event.contexts) {
    for (const group of ALLOWED_CONTEXT_GROUPS) {
      const srcGroup = event.contexts[group];
      if (!srcGroup || typeof srcGroup !== 'object') continue;
      const cleanGroup: Record<string, string> = {};
      for (const field of ALLOWED_CONTEXT_FIELDS) {
        const val = sanitizeLabel((srcGroup as Record<string, unknown>)[field], '');
        if (val) {
          cleanGroup[field] = val;
        }
      }
      if (Object.keys(cleanGroup).length > 0) {
        wireContexts[group] = cleanGroup;
      }
    }
  }

  const sourceBreadcrumbs = event.breadcrumbs ?? meta.breadcrumbs ?? [];
  const wireBreadcrumbs = sourceBreadcrumbs.slice(-MAX_BREADCRUMBS).map((b) => {
    const entry: Record<string, unknown> = {
      category: sanitizeLabel(b.category || 'app', 'app'),
      message: sanitizeSingleLine(b.message || '', 160),
      level: WIRE_LEVELS.has(String(b.level)) ? String(b.level) : 'info',
    };
    if (typeof b.timestamp === 'number' && Number.isFinite(b.timestamp) && b.timestamp >= 0) {
      entry.timestamp = b.timestamp;
    } else if (typeof b.timestamp === 'string' && /^[0-9T:+.Z-]{10,35}$/.test(b.timestamp)) {
      entry.timestamp = b.timestamp;
    }
    return entry;
  });

  const levelStr = typeof event.level === 'string' && WIRE_LEVELS.has(event.level)
    ? event.level
    : (event.level === 'log' ? 'info' : 'error');

  const fingerprint = Array.isArray(event.fingerprint)
    ? event.fingerprint
        .map((part) => sanitizeSingleLine(String(part), 96))
        .filter((part) => part.length > 0)
        .slice(0, 8)
    : [];

  const payload: Record<string, unknown> = {
    event_id: eventId,
    retry_key: retryKey,
    release: releaseLabel,
    platform: platformLabel,
    arch: archLabel,
    process: processLabel,
    level: levelStr,
    timestamp: typeof event.timestamp === 'string' && /^[0-9T:+.Z-]{10,35}$/.test(event.timestamp)
      ? event.timestamp
      : new Date().toISOString(),
  };

  if (message) {
    payload.message = message;
  }
  if (wireValues.length > 0) {
    payload.exception = { values: wireValues };
  }
  if (errorFamily) {
    payload.error_family = errorFamily;
  }
  if (fingerprint.length > 0) {
    payload.fingerprint = fingerprint;
  }
  if (Object.keys(wireTags).length > 0) {
    payload.tags = wireTags;
  }
  if (Object.keys(wireContexts).length > 0) {
    payload.contexts = wireContexts;
  }
  if (wireBreadcrumbs.length > 0) {
    payload.breadcrumbs = wireBreadcrumbs;
  }

  let json = JSON.stringify(payload);
  if (Buffer.byteLength(json, 'utf8') > MAX_WIRE_JSON_BYTES) {
    delete payload.breadcrumbs;
    json = JSON.stringify(payload);
  }
  if (Buffer.byteLength(json, 'utf8') > MAX_WIRE_JSON_BYTES) {
    throw new Error('Error report payload exceeds wire limit');
  }

  return { eventId, retryKey, json, payload };
}

function validateEndpointHttpsUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  const isLoopbackTest =
    process.env.NODE_ENV === 'test'
    && parsed.protocol === 'http:'
    && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  if ((!isLoopbackTest && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Invalid error reporting endpoint');
  }
  return parsed;
}

// An authorization refusal terminates the report, including its retry loop.
type ReportFetch = (url: string, init: RequestInit) => Promise<Response | undefined>;
type ReportDispatch = <T>(start: () => T) => T | undefined;

async function sendSingleErrorPost(
  endpointUrl: string,
  rawJson: string,
  fetchImpl: ReportFetch,
): Promise<Response | undefined> {
  const target = validateEndpointHttpsUrl(endpointUrl);
  const bodyBytes = new Uint8Array(Buffer.from(rawJson, 'utf8'));
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': String(bodyBytes.byteLength),
  };

  const current = await fetchImpl(target.href, {
    method: 'POST',
    redirect: 'manual',
    credentials: 'omit',
    headers,
    body: bodyBytes,
  });

  if (!current) return;
  if (current.status === 308 || (current.status >= 300 && current.status < 400 && current.status !== 307)) {
    return new Response(null, { status: 400 });
  }

  if (current.status === 307) {
    const location = current.headers.get('location')?.trim() ?? '';
    if (location !== APPROVED_DIRECT_ERROR_INGEST_URL) {
      return new Response(null, { status: 400 });
    }
    return fetchImpl(APPROVED_DIRECT_ERROR_INGEST_URL, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers,
      body: bodyBytes,
    });
  }

  return current;
}

export async function postWireErrorEvent(
  endpointUrl: string,
  rawJson: string,
  fetchImpl: ReportFetch = fetch,
): Promise<WireErrorIngestResponse | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await sendSingleErrorPost(endpointUrl, rawJson, fetchImpl);
      if (!response) return null;
      if (response.ok) {
        const body = (await response.json()) as Record<string, unknown>;
        if (!body || typeof body.event_id !== 'string' || !EVENT_ID_RE.test(body.event_id)) {
          return null;
        }
        const capability = typeof body.upload_capability === 'string' && HEX_64_RE.test(body.upload_capability)
          ? body.upload_capability
          : undefined;
        return {
          event_id: body.event_id,
          ...(capability ? { upload_capability: capability } : {}),
        };
      }
      if (response.status < 500 || attempt === 1) {
        return null;
      }
    } catch {
      if (attempt === 1) {
        return null;
      }
    }
  }
  return null;
}

export function resolveDirectErrorUploadsBaseUrl(endpointUrl: string, explicitUploadsBaseUrl?: string): string {
  if (explicitUploadsBaseUrl?.trim()) {
    return validateEndpointHttpsUrl(explicitUploadsBaseUrl.trim()).href.replace(/\/+$/, '');
  }
  const parsed = validateEndpointHttpsUrl(endpointUrl);
  if (parsed.pathname === '/v0/errors') {
    return `${parsed.origin}/v0/errors/uploads`;
  }
  return DEFAULT_DIRECT_ERROR_UPLOADS_BASE_URL;
}

export async function uploadNativeCrashMinidump(options: {
  endpointUrl: string;
  uploadsBaseUrl?: string;
  event: ErrorEvent;
  dumpBytes: Buffer;
  meta: WirePayloadMeta;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const byteLength = options.dumpBytes.byteLength;
  if (byteLength < MIN_MINIDUMP_BYTES || byteLength > MAX_MINIDUMP_BYTES) {
    return false;
  }

  const nativeEvent: ErrorEvent = {
    ...options.event,
    level: 'fatal',
    message: options.event.message || NATIVE_PROCESS_CRASH_MESSAGE,
  };
  const { json } = buildWireErrorPayload(nativeEvent, {
    ...options.meta,
    processKind: 'native',
  });

  const created = await postWireErrorEvent(options.endpointUrl, json, fetchImpl);
  if (!created?.event_id || !created.upload_capability) {
    return false;
  }

  const eventId = created.event_id;
  const capability = created.upload_capability;
  const uploadsBase = resolveDirectErrorUploadsBaseUrl(options.endpointUrl, options.uploadsBaseUrl);
  const sha256 = createHash('sha256').update(options.dumpBytes).digest('hex');
  const descriptor = {
    name: 'crash.dmp',
    content_type: 'application/octet-stream',
    bytes: byteLength,
    sha256,
  };
  const descriptorBody = new Uint8Array(Buffer.from(JSON.stringify(descriptor), 'utf8'));
  const capabilityHeaders = {
    'Content-Type': 'application/json',
    'Content-Length': String(descriptorBody.byteLength),
    'X-Error-Upload-Capability': capability,
  };

  let grant: Record<string, unknown>;
  try {
    const grantResp = await fetchImpl(`${uploadsBase}/${eventId}`, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: capabilityHeaders,
      body: descriptorBody,
    });
    if (!grantResp.ok) {
      return false;
    }
    grant = (await grantResp.json()) as Record<string, unknown>;
  } catch {
    return false;
  }

  const expectedPathRe = new RegExp(`^errors/${eventId}/[0-9a-f]{32}\\.dmp$`);
  if (
    !grant
    || typeof grant.path !== 'string'
    || !expectedPathRe.test(grant.path)
    || grant.method !== 'PUT'
    || grant.content_type !== 'application/octet-stream'
    || grant.content_length !== byteLength
    || typeof grant.expires_in !== 'number'
    || grant.expires_in <= 0
    || grant.expires_in > 600
    || typeof grant.url !== 'string'
  ) {
    return false;
  }

  let signedUrl: URL;
  try {
    signedUrl = new URL(grant.url);
  } catch {
    return false;
  }
  const expectedPathname = `/${APPROVED_MINIDUMP_GCS_BUCKET}/${grant.path}`;
  if (
    signedUrl.protocol !== 'https:'
    || signedUrl.username
    || signedUrl.password
    || signedUrl.hash
    || signedUrl.hostname !== 'storage.googleapis.com'
    || signedUrl.pathname !== expectedPathname
    || !signedUrl.search
  ) {
    return false;
  }

  let canFinalize = false;
  try {
    const putResp = await fetchImpl(signedUrl.href, {
      method: 'PUT',
      redirect: 'error',
      credentials: 'omit',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(byteLength),
        'x-goog-if-generation-match': '0',
      },
      body: new Uint8Array(options.dumpBytes),
    });
    if (putResp.ok || putResp.status === 412) {
      canFinalize = true;
    }
  } catch {
    // A transport drop after dispatch can mean a lost PUT ACK; finalize verifies exact generation & SHA-256 on GCS.
    canFinalize = true;
  }

  if (!canFinalize) {
    return false;
  }

  const finalizeBody = new Uint8Array(Buffer.from(JSON.stringify({ ...descriptor, path: grant.path }), 'utf8'));
  try {
    const finalizeResp = await fetchImpl(`${uploadsBase}/${eventId}/finalize`, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(finalizeBody.byteLength),
        'X-Error-Upload-Capability': capability,
      },
      body: finalizeBody,
    });
    if (!finalizeResp.ok) {
      return false;
    }
    const result = (await finalizeResp.json()) as Record<string, unknown>;
    return result?.success === true;
  } catch {
    return false;
  }
}

let activeConfig: ErrorReporterRuntimeConfig | null = null;
let breadcrumbsBuffer: ErrorBreadcrumb[] = [];
let stopWatchingBreadcrumbs: (() => void) | undefined;

function clearBreadcrumbs(): void {
  stopWatchingBreadcrumbs?.();
  stopWatchingBreadcrumbs = undefined;
  breadcrumbsBuffer = [];
}
let globalTagsStore: Record<string, string> = {};
const pendingRequests = new Map<Promise<unknown>, AbortController | undefined>();
const AUTOMATIC_REPORT_TIMEOUT_MS = 5000;
let removeGlobalProcessHandlers: (() => void) | null = null;

export function initErrorReporter(config: ErrorReporterRuntimeConfig): void {
  activeConfig = config;
  clearBreadcrumbs();
  globalTagsStore = {};
}

export function addErrorBreadcrumb(breadcrumb: ErrorBreadcrumb): void {
  if (!activeConfig?.enabled || !activeConfig.endpointUrl.trim()) return;
  try {
    const file = resolveInterpreterConfigFile();
    const stamp = profileStamp(file);
    if (!stamp || !hasActiveConsent(file, stamp)) return clearBreadcrumbs();
    if (!stopWatchingBreadcrumbs) {
      const controller = new AbortController();
      controller.signal.addEventListener('abort', clearBreadcrumbs, { once: true });
      stopWatchingBreadcrumbs = registerAutomaticReport(file, stamp, controller);
    }
  } catch {
    return clearBreadcrumbs();
  }
  breadcrumbsBuffer.push({
    ...breadcrumb,
    timestamp: breadcrumb.timestamp ?? Date.now() / 1000,
  });
  if (breadcrumbsBuffer.length > MAX_BREADCRUMBS) {
    breadcrumbsBuffer.shift();
  }
}

export function setErrorTag(key: string, value: string): void {
  const cleanKey = sanitizeLabel(key, '');
  const cleanVal = sanitizeLabel(value, '');
  if (cleanKey && cleanVal) {
    globalTagsStore[cleanKey] = cleanVal;
  }
}

function matchesIgnoredErrors(event: ErrorEvent, hint: ErrorEventHint | undefined, patterns: readonly RegExp[]): boolean {
  if (patterns.length === 0) return false;
  const candidates: string[] = [];
  if (typeof event.message === 'string') candidates.push(event.message);
  if (typeof event.logentry?.message === 'string') candidates.push(event.logentry.message);
  for (const val of event.exception?.values ?? []) {
    if (typeof val.value === 'string') candidates.push(val.value);
    if (typeof val.type === 'string' && typeof val.value === 'string') {
      candidates.push(`${val.type}: ${val.value}`);
    }
  }
  const orig = hint?.originalException;
  if (orig instanceof Error) {
    candidates.push(orig.message);
    candidates.push(`${orig.name}: ${orig.message}`);
  } else if (typeof orig === 'string') {
    candidates.push(orig);
  }
  return candidates.some((text) => patterns.some((re) => re.test(text)));
}

function trackPending<T>(promise: Promise<T>, controller?: AbortController): Promise<T> {
  pendingRequests.set(promise, controller);
  const remove = () => pendingRequests.delete(promise);
  void promise.then(remove, remove);
  return promise;
}

// Automatic reports must not forward arbitrary exception text, breadcrumbs,
// filenames or caller-supplied tags. Explicit native reports use their own path.
function automaticEvent(event: ErrorEvent): ErrorEvent {
  const process = event.tags?.process;
  const family = event.contexts?.codex?.errorFamily;
  return {
    level: event.level,
    tags: {
      ...(process === 'renderer' || process === 'oo-editors' ? { process } : {}),
      ...(typeof family === 'string' ? { error_family: family } : {}),
    },
    exception: { values: (event.exception?.values ?? []).map(item => ({
      type: /^(Type|Reference|Syntax|Range|URI|Eval)Error$/.test(item.type ?? '') ? item.type : 'Error',
      value: 'Unhandled application error',
      stacktrace: { frames: item.stacktrace?.frames?.map(({ lineno, colno, in_app }) => ({ lineno, colno, in_app })) },
    })) },
  };
}

function runAutomaticReport(
  file: string,
  stamp: string,
  deliver: (signal: AbortSignal, live: () => boolean) => Promise<WireErrorIngestResponse | null>,
): Promise<WireErrorIngestResponse | null> {
  const controller = new AbortController();
  const { signal } = controller;
  const unregister = registerAutomaticReport(file, stamp, controller);
  const deadline = performance.now() + AUTOMATIC_REPORT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), AUTOMATIC_REPORT_TIMEOUT_MS);
  const cancelled = new Promise<null>(resolve => {
    signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  // Register before calling any async hooks. The outer race also releases
  // the caller if a hook, fetch or response body ignores cancellation.
  const live = () => !signal.aborted && performance.now() < deadline;
  const work = Promise.resolve().then(() => live() ? deliver(signal, live) : null).catch(() => null);
  return trackPending(Promise.race([work, cancelled]).finally(() => {
    clearTimeout(timer);
    unregister();
  }), controller);
}

export async function postAutomaticErrorEvent(
  cfg: ErrorReporterRuntimeConfig,
  event: ErrorEvent,
  hint?: ErrorEventHint,
  isCurrent: () => boolean = () => true,
): Promise<WireErrorIngestResponse | null> {
  const { endpointUrl } = cfg;
  if (!cfg.enabled || !endpointUrl.trim()) return null;
  try {
    if (matchesIgnoredErrors(event, hint, cfg.ignoreErrors ?? [])) return null;
    // Bind the event before even the first asynchronous settings read. Never
    // refresh this evidence after a denial, regrant or profile replacement.
    const file = resolveInterpreterConfigFile();
    const stamp = profileStamp(file);
    if (!stamp || !hasActiveConsent(file, stamp)) return null;
    return runAutomaticReport(file, stamp, async (signal, live) => {
      if (!shouldSendSentryEvent(await cfg.getTelemetryEnabled()) || !live()) return null;
      const dispatch: ReportDispatch = start => {
        try {
          if (!live() || !isCurrent() || !cfg.enabled || cfg.endpointUrl !== endpointUrl) return;
          if (hasActiveConsent(file, stamp) && live()) return start();
        } catch {
          return;
        }
      };

      // Only the local classifier may populate the diagnostic family.
      const sanitized = sanitizeCodexSentryEvent({
        ...event, contexts: { ...event.contexts, codex: undefined },
      }, hint);
      if (!sanitized) return null;
      let secondary: void | Promise<void> = undefined;
      if (cfg.onBeforeSendTelemetry) {
        const telemetry = getMainProcessBeforeSendTelemetry(sanitized);
        if (telemetry) {
          const { errorType, context } = telemetry;
          secondary = dispatch(() => cfg.onBeforeSendTelemetry?.({ errorType, context }, dispatch, signal));
        }
      }
      const { json } = buildWireErrorPayload(automaticEvent(sanitized), {
        release: cfg.release,
        platform: cfg.platform ?? process.platform,
        arch: cfg.arch ?? process.arch,
        processKind: cfg.processKind ?? 'main',
        environment: cfg.environment,
      });
      const send = cfg.fetchImpl ?? fetch;
      const report = postWireErrorEvent(endpointUrl, json, async (url, init) => {
        try {
          if (!live() || !shouldSendSentryEvent(await cfg.getTelemetryEnabled())) return;
        } catch {
          return;
        }
        const response = await dispatch(() => send(url, { ...init, signal }));
        // Even a transport ignoring abort must not start a late body read.
        return live() ? response : undefined;
      });
      const [result] = await Promise.all([report, Promise.resolve(secondary).catch(() => {})]);
      return result;
    });
  } catch {
    return null;
  }
}

export function captureErrorEvent(event: ErrorEvent, hint?: ErrorEventHint): Promise<WireErrorIngestResponse | null> {
  const cfg = activeConfig;
  if (!cfg) return Promise.resolve(null);
  return postAutomaticErrorEvent(cfg, event, hint, () => activeConfig === cfg);
}

export function captureErrorException(
  error: unknown,
  options?: {
    tags?: Record<string, string>;
    level?: ErrorSeverityLevel;
    mechanismType?: string;
    processKind?: ErrorReporterProcessKind;
  },
): Promise<WireErrorIngestResponse | null> {
  const mechanism = options?.mechanismType ?? 'manual';
  let values: ErrorExceptionValue[];
  try { values = parseErrorToExceptionValues(error, mechanism); }
  catch { return Promise.resolve(null); }
  return captureErrorEvent(
    {
      level: options?.level ?? 'error',
      exception: { values },
      tags: {
        ...(options?.processKind ? { process: options.processKind } : {}),
        ...(options?.tags ?? {}),
      },
    },
    { originalException: error },
  );
}

export function captureErrorMessage(
  message: string,
  levelOrOptions?:
    | ErrorSeverityLevel
    | {
        level?: ErrorSeverityLevel;
        tags?: Record<string, string>;
        extra?: Record<string, unknown>;
        processKind?: ErrorReporterProcessKind;
      },
): Promise<WireErrorIngestResponse | null> {
  const level = typeof levelOrOptions === 'string'
    ? levelOrOptions
    : (levelOrOptions?.level ?? 'error');
  const tags = typeof levelOrOptions === 'object' && levelOrOptions !== null
    ? {
        ...(levelOrOptions.processKind ? { process: levelOrOptions.processKind } : {}),
        ...(levelOrOptions.tags ?? {}),
      }
    : undefined;
  const extra = typeof levelOrOptions === 'object' && levelOrOptions !== null
    ? levelOrOptions.extra
    : undefined;

  return captureErrorEvent(
    {
      level,
      message,
      ...(tags ? { tags } : {}),
      ...(extra ? { extra } : {}),
    },
    { originalException: message },
  );
}

export async function captureApprovedNativeCrashDump(
  event: ErrorEvent,
  dumpBytes: Buffer,
): Promise<boolean> {
  const cfg = activeConfig;
  if (!cfg || !cfg.enabled || !cfg.endpointUrl.trim()) {
    return false;
  }

  return trackPending((async () => {
    const candidate: ErrorEvent = {
      ...event,
      breadcrumbs: event.breadcrumbs ?? [...breadcrumbsBuffer],
      tags: {
        ...globalTagsStore,
        ...(event.tags ?? {}),
      },
    };
    const sanitized = sanitizeCodexSentryEvent(candidate);
    if (!sanitized) {
      // External non-Interpreter crash dumps dropped by sanitization are treated as handled, not upload failures.
      return true;
    }

    return uploadNativeCrashMinidump({
      endpointUrl: cfg.endpointUrl,
      uploadsBaseUrl: cfg.uploadsBaseUrl,
      event: sanitized,
      dumpBytes,
      meta: {
        release: cfg.release,
        platform: cfg.platform ?? process.platform,
        arch: cfg.arch ?? process.arch,
        processKind: 'native',
        environment: cfg.environment,
        globalTags: globalTagsStore,
        breadcrumbs: breadcrumbsBuffer,
      },
      fetchImpl: cfg.fetchImpl ?? fetch,
    });
  })());
}

export async function flushErrorReporter(timeoutMs = 2000): Promise<boolean> {
  if (pendingRequests.size === 0) {
    return true;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const snapshot = [...pendingRequests.keys()];
    const allDone = Promise.allSettled(snapshot).then(() => true);
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        resolve(false);
        // Only automatic work pending at the start of this flush. Manual
        // approvals and later captures have independent lifetimes.
        for (const request of snapshot) pendingRequests.get(request)?.abort();
      }, timeoutMs);
    });
    return await Promise.race([allDone, timedOut]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function closeErrorReporter(timeoutMs = 1000): Promise<boolean> {
  if (removeGlobalProcessHandlers) {
    removeGlobalProcessHandlers();
    removeGlobalProcessHandlers = null;
  }
  const closing = activeConfig;
  const flushed = await flushErrorReporter(timeoutMs);
  if (activeConfig === closing) {
    activeConfig = null;
    clearBreadcrumbs();
  }
  return flushed;
}

function shouldIgnoreUnhandledRejection(
  reason: unknown,
  matchers: readonly MainProcessUnhandledRejectionIgnoreMatcher[],
): boolean {
  const name = reason instanceof Error ? reason.name : '';
  const message = reason instanceof Error ? reason.message : String(reason ?? '');
  return matchers.some((matcher) => {
    const matchesName = matcher.name === undefined
      ? true
      : (typeof matcher.name === 'string' ? name.includes(matcher.name) : matcher.name.test(name));
    const matchesMsg = matcher.message === undefined
      ? true
      : (typeof matcher.message === 'string' ? message.includes(matcher.message) : matcher.message.test(message));
    return matchesName && matchesMsg;
  });
}

export function installMainProcessGlobalErrorHandlers(options: {
  ignoreUnhandledRejections: readonly MainProcessUnhandledRejectionIgnoreMatcher[];
  onFatalError: (firstError: Error, secondError?: Error) => void;
}): () => void {
  if (removeGlobalProcessHandlers) {
    removeGlobalProcessHandlers();
    removeGlobalProcessHandlers = null;
  }

  let handlingFatal = false;

  const onUncaughtException = (err: Error): void => {
    if (handlingFatal) {
      options.onFatalError(err);
      return;
    }
    handlingFatal = true;
    const fatalErr = err instanceof Error ? err : new Error(String(err ?? 'Unknown uncaught exception'));
    void captureErrorException(fatalErr, {
      level: 'fatal',
      mechanismType: 'auto.node.onuncaughtexception',
      processKind: 'main',
    })
      .then(() => flushErrorReporter(1500))
      .catch(() => {})
      .finally(() => {
        options.onFatalError(fatalErr);
      });
  };

  const onUnhandledRejection = (reason: unknown): void => {
    if (shouldIgnoreUnhandledRejection(reason, options.ignoreUnhandledRejections)) {
      return;
    }
    void captureErrorException(reason, {
      level: 'error',
      mechanismType: 'auto.node.onunhandledrejection',
      processKind: 'main',
    });
  };

  process.on('uncaughtException', onUncaughtException);
  process.on('unhandledRejection', onUnhandledRejection);

  const cleanup = (): void => {
    process.off('uncaughtException', onUncaughtException);
    process.off('unhandledRejection', onUnhandledRejection);
  };
  removeGlobalProcessHandlers = cleanup;
  return cleanup;
}

export function resolveRendererIpcErrorPath(filename: string | undefined): string {
  if (!filename) return 'renderer';
  return path.basename(filename);
}
