import { afterEach, describe, expect, test } from 'bun:test';
import express from 'express';
import http from 'node:http';
import type { BrowserWebClipEvent, BrowserWebClipInfo } from '../utils/browserExtensionRelay';
import {
  createSimpleInterfaceWebClipsRouter,
  setSimpleInterfaceWebClipsRelayForTest,
} from './simpleInterfaceWebClips';

function startTestApp(canAccess = async () => true): Promise<{
  server: http.Server;
  baseUrl: string;
}> {
  const app = express();
  app.use(express.json());
  app.use('/app/webclips', createSimpleInterfaceWebClipsRouter(canAccess));
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}/app/webclips` });
    });
  });
}

afterEach(() => {
  setSimpleInterfaceWebClipsRelayForTest(null);
});

describe('simpleInterfaceWebClips routes', () => {
  test('supports start, status, SSE stream, input dispatch, and stop', async () => {
    const clipInfo: BrowserWebClipInfo = {
      clipId: 'clip-1',
      extensionId: 'ext-1',
      chromeTabId: 42,
      url: 'http://127.0.0.1:18492/live-tweet.html',
      title: 'Live Tweet',
      selector: '#live-tweet-card',
      rect: { x: 40, y: 80, width: 520, height: 280 },
      viewport: { width: 1200, height: 800, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
      transport: 'screencast',
    };
    const listeners = new Set<(ev: BrowserWebClipEvent) => void>();
    const receivedInputs: unknown[] = [];
    let stoppedCount = 0;

    setSimpleInterfaceWebClipsRelayForTest({
      startWebClip: async () => clipInfo,
      getWebClip: async (clipId) => (clipId === 'clip-1' ? clipInfo : null),
      subscribeWebClip: async (_clipId, listener) => {
        listeners.add(listener);
        queueMicrotask(() => {
          listener({
            type: 'frame',
            dataUrl: 'data:image/jpeg;base64,AAAA',
            timestamp: 1234,
            rect: clipInfo.rect,
            viewport: clipInfo.viewport,
          });
          listener({ type: 'stopped', reason: 'done' });
        });
        return () => listeners.delete(listener);
      },
      dispatchWebClipInput: async (_clipId, input) => {
        receivedInputs.push(input);
      },
      stopWebClip: async (clipId) => {
        if (clipId !== 'clip-1') return false;
        stoppedCount += 1;
        return true;
      },
    });

    const { server, baseUrl } = await startTestApp();
    try {
      const badStart = await fetch(baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(badStart.status).toBe(400);

      const started = await fetch(baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: clipInfo.url,
          selector: '#live-tweet-card',
        }),
      });
      expect(started.status).toBe(200);
      expect(await started.json()).toEqual({ clip: clipInfo });

      const statusRes = await fetch(`${baseUrl}/clip-1`);
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toEqual({ clip: clipInfo });

      const missingRes = await fetch(`${baseUrl}/missing-clip`);
      expect(missingRes.status).toBe(404);

      const streamRes = await fetch(`${baseUrl}/clip-1/stream`);
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get('content-type')).toContain('text/event-stream');
      const sseBody = await streamRes.text();
      expect(sseBody).toContain('event: init');
      expect(sseBody).toContain('event: frame');
      expect(sseBody).toContain('data:image/jpeg;base64,AAAA');
      expect(sseBody).toContain('event: stopped');

      const inputRes = await fetch(`${baseUrl}/clip-1/input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'click', x: 120, y: 45, button: 'left' }),
      });
      expect(inputRes.status).toBe(200);
      expect(receivedInputs).toEqual([{ type: 'click', x: 120, y: 45, button: 'left' }]);

      const badInput = await fetch(`${baseUrl}/clip-1/input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'invalid', x: 1, y: 2 }),
      });
      expect(badInput.status).toBe(400);

      const delRes = await fetch(`${baseUrl}/clip-1`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ stopped: true });
      expect(stoppedCount).toBe(1);
    } finally {
      server.close();
    }
  });

  test('enforces access control callback', async () => {
    const { server, baseUrl } = await startTestApp(async () => false);
    try {
      const res = await fetch(baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.test' }),
      });
      expect(res.status).toBe(403);
    } finally {
      server.close();
    }
  });
});
