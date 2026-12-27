/**
 * Telemetry Service
 *
 * Sends anonymous usage analytics to the Open Interpreter backend.
 * Respects the user's telemetryEnabled setting - never sends if disabled.
 *
 * Telemetry failures are silently caught - they should never crash the app.
 */

import { randomUUID } from 'crypto';
import { getInterpreterTelemetryUrl } from '../shared/hostedApi';
import { distributionProductConfig } from '../shared/productConfig';
import { lstatSync, readFileSync } from 'node:fs';
import { resolveInterpreterConfigFile } from '../shared/interpreterConfigPaths';

const TELEMETRY_URL = getInterpreterTelemetryUrl();
const CLIENT_NAME = 'interpreter';

const SUPABASE_URL = distributionProductConfig.telemetry.eventsUrl;
const SUPABASE_ANON_KEY = distributionProductConfig.telemetry.eventsAnonKey;

// Capture the active file before the first await. A replacement can be
// opted in too, and may have the same device ID or no ID at all.
export function profileStamp(path: string): string | undefined {
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile()) return undefined;
  return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
}

// The final check and request start happen in one synchronous turn in
// the desktop server. Never authorize an event using a later grant.
export function hasActiveConsent(file: string, stamp: string, deviceId?: string): boolean {
  try {
    if (resolveInterpreterConfigFile() !== file || profileStamp(file) !== stamp) return false;
    const current = JSON.parse(readFileSync(file, 'utf8'));
    return current?.telemetryEnabled === true && (deviceId === undefined || deviceId === current.deviceId)
      && profileStamp(file) === stamp;
  } catch {
    return false;
  }
}

// Only live automatic reports in this process. Never persist cancellation
// state or include manually approved uploads in this registry.
const activeReports = new Set<{ file: string; stamp: string; controller: AbortController }>();

export function registerAutomaticReport(file: string, stamp: string, controller: AbortController) {
  const entry = { file, stamp, controller };
  activeReports.add(entry);
  return () => activeReports.delete(entry);
}

// A delayed watcher notification must not cancel a report for a fresh grant.
// Use the current file, not the stat captured when the notification was queued.
export function cancelAutomaticReports(file: string, currentStamp?: string): void {
  for (const entry of activeReports) {
    if (entry.file === file && entry.stamp !== currentStamp) entry.controller.abort();
  }
}

// A preference change also cancels events already waiting on async work.
let consentRevision = 0;
let session: { path: string; stamp: string; storedId?: string; deviceId: string; sessionId: string } | undefined;
let hasWarnedAboutLegacyTelemetryFailure = false;
let hasWarnedAboutWorkstationEventsFailure = false;

// Renderer fields can include prompt text, paths, account details and raw
// exceptions. Keep only known event names and explicitly approved metrics.
const events = new Set([
  'app_launched', 'session_ended', 'feature_used', 'onboarding', 'onboarding_error',
  'unhandled_rejection', 'oo_editors_error', 'pdf_form_saved',
  'oauth_signin_started', 'oauth_signin_completed', 'oauth_signin_failed', 'oauth_model_list_failed',
  'message_sent', 'response_received', 'first_successful_interaction', 'response_error',
  'provider_selected', 'models_configured', 'response_stopped', 'signed_in', 'signed_out',
  'new_chat_created', 'settings_opened', 'model_changed', 'image_attached', 'agent_pinned',
  'agent_reset', 'agent_unpinned', 'sidebar_visibility_changed', 'sidebar_tab_changed',
  'split_view_observed', 'overlay_setting_changed', 'pinned_agent_created', 'pinned_agent_file_dropped',
  'inbox_setup_started', 'inbox_setup_completed', 'inbox_setup_cancelled', 'inbox_setup_failed',
  'inbox_refreshed', 'inbox_filter_changed', 'inbox_search', 'inbox_thread_opened', 'inbox_message_sent',
  'inbox_message_send_failed', 'inbox_load_failed', 'voice_mode_started', 'voice_mode_stopped',
  'voice_mode_changed', 'stt_backend_changed', 'tts_model_changed', 'tts_voice_changed',
  'file_opened', 'document_edited', 'workspace_changed',
  'screen_viewed', 'feature_duration', 'settings_section_opened', 'settings_section_closed',
  'setting_changed', 'agent_turn_completed', 'tool_called', 'tool_failed', 'tool_completed',
  'model_switched', 'approval_shown', 'approval_resolved', 'shortcut_invoked', 'context_menu_action',
  'skill_installed', 'skill_install_failed', 'update_prompted', 'update_accepted',
]);
const metrics = [
  'messageLength', 'isFirstMessage', 'hasAttachments', 'attachmentCount', 'durationMs',
  'durationMinutes', 'timeToFirstTokenMs', 'toolCallCount', 'toolFailCount', 'hadError',
  'isFirstResponse', 'profileCount', 'count', 'fieldCount', 'updatedCount', 'resultCount',
  'isSampleFile', 'screenIndex', 'previousDurationMs', 'isOpen', 'paneCount', 'splitCount',
  'maxSplitDepth', 'horizontalSplitCount', 'verticalSplitCount', 'hasSplitView', 'declined',
];

function eventProperties(data: Record<string, unknown>, launchCount: number): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const key of metrics) {
    const value = data[key];
    if (typeof value === 'boolean' || Number.isSafeInteger(value)) properties[key] = value;
  }
  if (Number.isSafeInteger(launchCount) && launchCount > 0) {
    properties.launchCount = launchCount;
    properties.isFirstLaunch = launchCount === 1;
  }
  if (data.surface === 'settings' || data.surface === 'onboarding') properties.surface = data.surface;
  if (data.provider === 'openai' || data.provider === 'claude') properties.provider = data.provider;
  return properties;
}

export function clearTelemetryCache(): void {
  consentRevision++;
  session = undefined;
}

/**
 * Get app version from package.json
 */
function getAppVersion(): string {
  // In Electron, use runtime app version so telemetry matches About/version.
  if (process.versions.electron) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { app } = require('electron');
    return app.getVersion() || 'unknown';
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pkg = require('../package.json');
    return pkg.version || 'unknown';
  } catch {
    return 'unknown';
  }
}

export type TelemetryLevel = 'info' | 'warn' | 'error';

export interface TelemetryOptions {
  signal?: AbortSignal;
  tag?: string;
}

/**
 * Send telemetry event to the Open Interpreter backend
 *
 * @param level - Log level: 'info', 'warn', 'error'
 * @param data - Event data (structured object with event name and details)
 * @param options - Optional tag for filtering
 */
export async function sendTelemetry(
  level: TelemetryLevel,
  data: Record<string, unknown>,
  options?: TelemetryOptions
): Promise<void> {
  try {
    if (data.event === 'feedback_opened' || data.event === 'feedback_submitted') return;
    if (!TELEMETRY_URL && !(SUPABASE_URL && SUPABASE_ANON_KEY)) return;
    const revision = consentRevision;
    const path = resolveInterpreterConfigFile();
    const stamp = profileStamp(path);
    if (!stamp || !hasActiveConsent(path, stamp)) return;
    const configStore = await import('./configStore');
    if (await configStore.getTelemetryEnabled() !== true || revision !== consentRevision) return;

    const config = await configStore.loadConfig();
    if (revision !== consentRevision || config.telemetryEnabled !== true) return;
    // Saving an earlier profile just to add an ID can restore revoked consent.
    // Keep existing IDs and use a launch-scoped fallback without writing settings.
    if (config.deviceId != null && (typeof config.deviceId !== 'string' || !/^[\w-]{1,128}$/.test(config.deviceId))) return;
    // Without a saved ID we cannot distinguish a normal settings write from
    // a replacement profile. Prefer rotating both temporary IDs to linking them.
    if (!session || session.path !== path || session.storedId !== config.deviceId
      || (!config.deviceId && session.stamp !== stamp)) {
      session = { path, stamp, storedId: config.deviceId, deviceId: config.deviceId || randomUUID(), sessionId: randomUUID() };
    }
    const { deviceId, sessionId } = session;
    const tag = options?.tag === 'onboarding' || options?.tag === 'oo-editors' ? options.tag : 'workstation';
    const launchCount = await configStore.getAppLaunchCount();
    const eventName = typeof data.event === 'string' && events.has(data.event) ? data.event : 'unknown';
    const properties = eventProperties(data, launchCount);

    const payload = {
      level,
      date: Date.now(),
      data: { event: eventName, ...properties },
      variables: {
        deviceId,
        sessionId,
        processType: 'main',
      },
      client: {
        name: CLIENT_NAME,
        version: getAppVersion(),
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
      },
    };

    const url = `${TELEMETRY_URL}?tag=${encodeURIComponent(tag)}`;
    // A diagnostic cancellation must also release the secondary wait when
    // the transport ignores its signal. Keep the ordinary usage time limit.
    const withTimeout = async (request: Promise<unknown>) => {
      const signal = options?.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let cancel!: () => void;
      const stopped = new Promise<void>((resolve, reject) => {
        cancel = resolve;
        timer = setTimeout(() => reject(new Error('timeout')), 5000);
        if (signal?.aborted) cancel();
        else signal?.addEventListener('abort', cancel, { once: true });
      });
      try { await Promise.race([request, stopped]); }
      finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      }
    };

    // A failed recovery must veto delivery even if the old file still says yes.
    if (await configStore.getTelemetryEnabled() !== true) return;
    const post = async (target: string, init: RequestInit) => {
      // Reset and replacement need not notify this module. Verify each request
      // against the active file after serialization, with no await before fetch.
      if (revision !== consentRevision || resolveInterpreterConfigFile() !== path) return;
      if (options?.signal?.aborted || !hasActiveConsent(path, stamp, config.deviceId)) return;
      return fetch(target, { ...init, redirect: 'error', signal: options?.signal });
    };

    const writes: Promise<unknown>[] = [];
    if (TELEMETRY_URL) {
      writes.push(withTimeout(post(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })));
    }
    if (SUPABASE_URL && SUPABASE_ANON_KEY) {
      writes.push(withTimeout(writeWorkstationEvent(eventName, properties, {
        deviceId,
        sessionId,
        appVersion: getAppVersion(),
        platform: process.platform,
      }, post)));
    }

    const results = await Promise.allSettled(writes);
    if (options?.signal?.aborted) return;

    const legacyWrite = TELEMETRY_URL ? results[0] : undefined;
    const workstationWrite = results[TELEMETRY_URL ? 1 : 0];
    if (legacyWrite?.status === 'rejected' && !hasWarnedAboutLegacyTelemetryFailure) {
      hasWarnedAboutLegacyTelemetryFailure = true;
      console.warn('[telemetry] Legacy telemetry write failed');
    }
    if (workstationWrite?.status === 'rejected' && !hasWarnedAboutWorkstationEventsFailure) {
      hasWarnedAboutWorkstationEventsFailure = true;
      console.warn('[telemetry] workstation_events write failed');
    }
  } catch {
    // Fail closed. Config and transport errors may contain private details.
  }
}

// ============================================================================
// Direct Supabase write for workstation_events
// ============================================================================

async function writeWorkstationEvent(
  event: string,
  properties: Record<string, unknown>,
  meta: {
    deviceId: string;
    sessionId: string;
    appVersion: string;
    platform: string;
  },
  post: (target: string, init: RequestInit) => Promise<Response | undefined>,
): Promise<void> {
  const response = await post(`${SUPABASE_URL}/rest/v1/workstation_events`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
      'Prefer': 'return=minimal',
    },
    body: JSON.stringify({
      event,
      device_id: meta.deviceId,
      session_id: meta.sessionId,
      user_id: null,
      properties,
      app_version: meta.appVersion,
      platform: meta.platform,
    }),
  });

  if (response && !response.ok) {
    throw new Error(`workstation_events write failed with status ${response.status}`);
  }
}

// ============================================================================
// Convenience functions for common events
// ============================================================================

/**
 * Track app launch
 */
export async function trackAppLaunch(): Promise<void> {
  await sendTelemetry('info', {
    event: 'app_launched',
    version: getAppVersion(),
    platform: process.platform,
    arch: process.arch,
  });
}

/**
 * Track feature usage
 */
export async function trackFeatureUsed(
  feature: string,
  details?: Record<string, unknown>
): Promise<void> {
  await sendTelemetry('info', {
    event: 'feature_used',
    feature,
    ...details,
  });
}

/**
 * Track errors/crashes
 */
export async function trackError(
  errorType: string,
  _error: Error | string,
  context?: Record<string, unknown>
): Promise<void> {
  await sendTelemetry('error', { ...context, event: errorType });
}

/**
 * Track onboarding events
 */
export async function trackOnboarding(
  step: string,
  details?: Record<string, unknown>
): Promise<void> {
  await sendTelemetry(
    'info',
    {
      event: 'onboarding',
      step,
      ...details,
    },
    { tag: 'onboarding' }
  );
}

/**
 * Track session duration (call on app exit)
 */
export async function trackSessionEnd(durationMs: number): Promise<void> {
  await sendTelemetry('info', {
    event: 'session_ended',
    durationMs,
    durationMinutes: Math.round(durationMs / 60000),
  });
}
