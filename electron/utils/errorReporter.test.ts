import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  addErrorBreadcrumb,
  buildWireErrorPayload,
  captureApprovedNativeCrashDump,
  captureErrorException,
  closeErrorReporter,
  initErrorReporter,
  postWireErrorEvent,
  uploadNativeCrashMinidump,
} from './errorReporter';
import { MAIN_PROCESS_SENTRY_IGNORE_ERRORS } from './transientNetworkErrors';

let home: string | undefined;
const previous = process.env.INTERPRETER_USER_DATA_DIR;

async function persistedGrant() {
  home = mkdtempSync(join(tmpdir(), 'reporter-test-'));
  process.env.INTERPRETER_USER_DATA_DIR = home;
  const path = join(home, 'config.json');
  writeFileSync(path, JSON.stringify({ agents: {}, telemetryEnabled: true }));
}

afterEach(async () => {
  await closeErrorReporter(100);
  if (previous === undefined) delete process.env.INTERPRETER_USER_DATA_DIR;
  else process.env.INTERPRETER_USER_DATA_DIR = previous;
  if (home) rmSync(home, { recursive: true });
  home = undefined;
});

describe('first-party errorReporter (feedback-errors-wire-v1)', () => {
  test('fails closed when telemetry consent is null or false', async () => {
    await persistedGrant();
    let calls = 0;
    for (const consent of [null, false] as const) {
      initErrorReporter({
        enabled: true,
        endpointUrl: 'https://www.openinterpreter.com/api/errors',
        environment: 'production',
        release: 'interpreter-workstation@0.2.281',
        getTelemetryEnabled: async () => consent,
        fetchImpl: (async () => {
          calls += 1;
          return Response.json({ event_id: 'a'.repeat(32) });
        }) as unknown as typeof fetch,
      });

      const res = await captureErrorException(new Error('boom'));
      expect(res).toBeNull();
      expect(calls).toBe(0);
    }
  });

  test('follows exactly one approved 307 redirect from website to feedback ingest and omits forbidden keys', async () => {
    await persistedGrant();
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const expectedId = 'b'.repeat(32);

    initErrorReporter({
      enabled: true,
      endpointUrl: 'https://www.openinterpreter.com/api/errors',
      environment: 'production',
      release: 'interpreter-workstation@0.2.281',
      ignoreErrors: MAIN_PROCESS_SENTRY_IGNORE_ERRORS,
      getTelemetryEnabled: async () => true,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init: init ?? {} });
        if (String(url) === 'https://www.openinterpreter.com/api/errors') {
          return new Response(null, {
            status: 307,
            headers: { location: 'https://feedback.openinterpreter.com/v0/errors' },
          });
        }
        return Response.json({
          event_id: expectedId,
          upload_capability: 'c'.repeat(64),
        });
      }) as unknown as typeof fetch,
    });

    addErrorBreadcrumb({ category: 'app.lifecycle', message: 'window-ready', level: 'info' });
    expect(await captureErrorException(new Error('codex app-server exited (1): stderr: 401 unauthorized'))).toBeNull();
    const res = await captureErrorException(new Error('codex app-server exited (1): stderr: internal server error'));
    expect(res).toEqual({
      event_id: expectedId,
      upload_capability: 'c'.repeat(64),
    });
    expect(requests.length).toBe(2);
    expect(requests[0]!.url).toBe('https://www.openinterpreter.com/api/errors');
    expect(requests[0]!.init.redirect).toBe('manual');
    expect(requests[0]!.init.credentials).toBe('omit');
    expect(requests[1]!.url).toBe('https://feedback.openinterpreter.com/v0/errors');
    expect(requests[1]!.init.redirect).toBe('error');

    const body0 = Buffer.from(requests[0]!.init.body as Uint8Array).toString('utf8');
    const body1 = Buffer.from(requests[1]!.init.body as Uint8Array).toString('utf8');
    expect(body0).toBe(body1);

    const parsed = JSON.parse(body0) as Record<string, unknown>;
    expect(parsed.release).toBe('interpreter-workstation@0.2.281');
    expect(parsed.process).toBe('main');
    expect(parsed.error_family).toBe('provider_overloaded');
    expect(typeof parsed.event_id).toBe('string');
    expect(typeof parsed.retry_key).toBe('string');
    for (const forbidden of ['report_passcode', 'request', 'user', 'extra', 'attachments', 'logs', 'minidump', 'password']) {
      expect(parsed).not.toHaveProperty(forbidden);
    }
  });

  test('rejects unapproved 307 redirect destinations and replays identical event_id + retry_key on 503 retry', async () => {
    const evilRedirectFetch = (async () =>
      new Response(null, {
        status: 307,
        headers: { location: 'https://evil.example.com/v0/errors' },
      })) as unknown as typeof fetch;

    const { json } = buildWireErrorPayload(
      { message: 'synthetic failure', level: 'error' },
      {
        release: 'interpreter-workstation@0.2.281',
        platform: 'darwin',
        arch: 'arm64',
        processKind: 'main',
        environment: 'production',
      },
    );
    expect(await postWireErrorEvent('https://www.openinterpreter.com/api/errors', json, evilRedirectFetch)).toBeNull();

    // Rejects apex-to-www 308 redirect under the single-hop redirect contract (single 307 hop only)
    const apexHops: string[] = [];
    const apexFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      apexHops.push(u);
      return new Response(null, { status: 308, headers: { location: 'https://www.openinterpreter.com/api/errors' } });
    }) as unknown as typeof fetch;
    const apexRejected = await postWireErrorEvent('https://openinterpreter.com/api/errors', json, apexFetch);
    expect(apexRejected).toBeNull();
    expect(apexHops).toEqual(['https://openinterpreter.com/api/errors']);

    const bodies: string[] = [];
    let attempt = 0;
    const retryFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      attempt += 1;
      bodies.push(Buffer.from(init?.body as Uint8Array).toString('utf8'));
      if (attempt === 1) {
        return new Response('unavailable', { status: 503 });
      }
      const parsed = JSON.parse(bodies[0]!) as { event_id: string };
      return Response.json({ event_id: parsed.event_id });
    }) as unknown as typeof fetch;

    const ok = await postWireErrorEvent('https://feedback.openinterpreter.com/v0/errors', json, retryFetch);
    expect(ok?.event_id).toMatch(/^[0-9a-f]{32}$/);
    expect(bodies.length).toBe(2);
    expect(bodies[0]).toBe(bodies[1]);
  });

  test('uploads native crash minidumps through signed GCS V4 PUT with generation-match 0 and finalize', async () => {
    const dumpBytes = Buffer.alloc(128, 0x42);
    const expectedSha = createHash('sha256').update(dumpBytes).digest('hex');
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const capability = 'd'.repeat(64);
    let capturedEventId = '';

    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: urlStr, method: init?.method ?? 'GET', headers });

      if (urlStr === 'https://www.openinterpreter.com/api/errors') {
        const body = JSON.parse(Buffer.from(init?.body as Uint8Array).toString('utf8')) as {
          event_id: string;
          message: string;
          process: string;
        };
        expect(body.message).toBe('Native process crash');
        expect(body.process).toBe('native');
        capturedEventId = body.event_id;
        return Response.json({ event_id: capturedEventId, upload_capability: capability });
      }

      if (urlStr === `https://feedback.openinterpreter.com/v0/errors/uploads/${capturedEventId}`) {
        expect(headers['X-Error-Upload-Capability']).toBe(capability);
        const req = JSON.parse(Buffer.from(init?.body as Uint8Array).toString('utf8')) as Record<string, unknown>;
        expect(req).toEqual({
          name: 'crash.dmp',
          content_type: 'application/octet-stream',
          bytes: 128,
          sha256: expectedSha,
        });
        const objectPath = `errors/${capturedEventId}/${'e'.repeat(32)}.dmp`;
        return Response.json({
          path: objectPath,
          url: `https://storage.googleapis.com/interpreterwork-private-feedback-889137210718/${objectPath}?X-Goog-Signature=123`,
          method: 'PUT',
          content_type: 'application/octet-stream',
          content_length: 128,
          expires_in: 600,
        });
      }

      if (urlStr.startsWith('https://storage.googleapis.com/interpreterwork-private-feedback-889137210718/')) {
        expect(headers['x-goog-if-generation-match']).toBe('0');
        expect(headers['X-Error-Upload-Capability']).toBeUndefined();
        expect(headers['Authorization']).toBeUndefined();
        return new Response(null, { status: 200 });
      }

      if (urlStr === `https://feedback.openinterpreter.com/v0/errors/uploads/${capturedEventId}/finalize`) {
        expect(headers['X-Error-Upload-Capability']).toBe(capability);
        return Response.json({ success: true });
      }

      throw new Error(`Unexpected URL: ${urlStr}`);
    }) as unknown as typeof fetch;

    initErrorReporter({
      enabled: true,
      endpointUrl: 'https://www.openinterpreter.com/api/errors',
      environment: 'production',
      release: 'interpreter-workstation@0.2.281',
      getTelemetryEnabled: async () => false, // Separate explicit native approval.
      fetchImpl: mockFetch,
    });

    const uploaded = await captureApprovedNativeCrashDump(
      { level: 'fatal', platform: 'native', tags: { 'event.origin': 'native-crashpad' } },
      dumpBytes,
    );
    expect(uploaded).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'PUT', 'POST']);

    // Reject untrusted signed URL bucket/host
    const badBucketUploaded = await uploadNativeCrashMinidump({
      endpointUrl: 'https://feedback.openinterpreter.com/v0/errors',
      event: { level: 'fatal' },
      dumpBytes,
      meta: {
        release: 'interpreter-workstation@0.2.281',
        platform: 'darwin',
        arch: 'arm64',
        processKind: 'native',
        environment: 'production',
      },
      fetchImpl: (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith('/v0/errors')) {
          return Response.json({ event_id: 'f'.repeat(32), upload_capability: capability });
        }
        return Response.json({
          path: `errors/${'f'.repeat(32)}/${'1'.repeat(32)}.dmp`,
          url: `https://storage.googleapis.com/wrong-bucket/errors/${'f'.repeat(32)}/${'1'.repeat(32)}.dmp?sig=1`,
          method: 'PUT',
          content_type: 'application/octet-stream',
          content_length: 128,
          expires_in: 600,
        });
      }) as unknown as typeof fetch,
    });
    expect(badBucketUploaded).toBe(false);
  });
});
