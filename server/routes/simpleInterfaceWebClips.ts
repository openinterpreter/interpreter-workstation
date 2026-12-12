import { Router, type Request } from 'express';
import {
  dispatchBrowserWebClipInput,
  getBrowserWebClip,
  startBrowserWebClip,
  stopBrowserWebClip,
  subscribeBrowserWebClip,
  type BrowserWebClipEvent,
  type BrowserWebClipInfo,
  type BrowserWebClipInputEvent,
  type BrowserWebClipRect,
} from '../utils/browserExtensionRelay';

export type SimpleInterfaceWebClipRelay = {
  startWebClip: typeof startBrowserWebClip;
  getWebClip: typeof getBrowserWebClip;
  subscribeWebClip: typeof subscribeBrowserWebClip;
  dispatchWebClipInput: typeof dispatchBrowserWebClipInput;
  stopWebClip: typeof stopBrowserWebClip;
};

const defaultRelay: SimpleInterfaceWebClipRelay = {
  startWebClip: startBrowserWebClip,
  getWebClip: getBrowserWebClip,
  subscribeWebClip: subscribeBrowserWebClip,
  dispatchWebClipInput: dispatchBrowserWebClipInput,
  stopWebClip: stopBrowserWebClip,
};

let activeRelay: SimpleInterfaceWebClipRelay = defaultRelay;

export function setSimpleInterfaceWebClipsRelayForTest(
  relay: Partial<SimpleInterfaceWebClipRelay> | null,
): void {
  activeRelay = relay ? { ...defaultRelay, ...relay } : defaultRelay;
}

function parseOptionalString(value: unknown, field: string, maxLength = 4096): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be a string.`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength) throw new Error(`${field} exceeds max length.`);
  return trimmed;
}

function parseOptionalNumber(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${field} must be between ${min} and ${max}.`);
  }
  return value;
}

function parseOptionalRect(value: unknown): BrowserWebClipRect | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('rect must be an object.');
  const raw = value as Record<string, unknown>;
  const x = parseOptionalNumber(raw.x, 'rect.x', -100_000, 100_000);
  const y = parseOptionalNumber(raw.y, 'rect.y', -100_000, 100_000);
  const width = parseOptionalNumber(raw.width, 'rect.width', 1, 100_000);
  const height = parseOptionalNumber(raw.height, 'rect.height', 1, 100_000);
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    throw new Error('rect requires finite x, y, width, and height.');
  }
  return { x, y, width, height };
}

function parseWebClipInput(body: unknown): BrowserWebClipInputEvent {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Invalid WebClip input payload.');
  }
  const raw = body as Record<string, unknown>;
  const type = raw.type;
  const x = parseOptionalNumber(raw.x, 'x', -100_000, 100_000);
  const y = parseOptionalNumber(raw.y, 'y', -100_000, 100_000);
  if (x === undefined || y === undefined) {
    throw new Error('x and y coordinates are required.');
  }
  if (type === 'click') {
    const button = raw.button === undefined ? undefined
      : raw.button === 'left' || raw.button === 'right' || raw.button === 'middle'
        ? raw.button
        : (() => { throw new Error('button must be left, right, or middle.'); })();
    return { type: 'click', x, y, ...(button ? { button } : {}) };
  }
  if (type === 'move') {
    return { type: 'move', x, y };
  }
  if (type === 'wheel') {
    const deltaX = parseOptionalNumber(raw.deltaX, 'deltaX', -50_000, 50_000);
    const deltaY = parseOptionalNumber(raw.deltaY, 'deltaY', -50_000, 50_000);
    return {
      type: 'wheel',
      x,
      y,
      ...(deltaX !== undefined ? { deltaX } : {}),
      ...(deltaY !== undefined ? { deltaY } : {}),
    };
  }
  throw new Error('type must be click, move, or wheel.');
}

function formatSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function createSimpleInterfaceWebClipsRouter(
  canAccess: (req: Request) => Promise<boolean>,
): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    if (!await canAccess(req)) {
      return res.status(403).json({ error: 'Interpreter project access required.' });
    }
    let options: {
      extensionId?: string;
      chromeTabId?: number;
      url?: string;
      selector?: string;
      rect?: BrowserWebClipRect;
      quality?: number;
      maxWidth?: number;
      maxHeight?: number;
    };
    try {
      const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
      options = {
        extensionId: parseOptionalString(body.extensionId, 'extensionId', 512),
        chromeTabId: parseOptionalNumber(body.chromeTabId, 'chromeTabId', 1, 2_147_483_647),
        url: parseOptionalString(body.url, 'url', 4096),
        selector: parseOptionalString(body.selector, 'selector', 1024),
        rect: parseOptionalRect(body.rect),
        quality: parseOptionalNumber(body.quality, 'quality', 10, 100),
        maxWidth: parseOptionalNumber(body.maxWidth, 'maxWidth', 64, 4096),
        maxHeight: parseOptionalNumber(body.maxHeight, 'maxHeight', 64, 4096),
      };
      if (options.chromeTabId === undefined && !options.url && !options.selector && !options.rect) {
        return res.status(400).json({ error: 'Specify at least chromeTabId, url, selector, or rect.' });
      }
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid WebClip request.' });
    }

    try {
      const clip: BrowserWebClipInfo = await activeRelay.startWebClip(options);
      return res.json({ clip });
    } catch (error) {
      return res.status(503).json({ error: error instanceof Error ? error.message : 'WebClip is unavailable.' });
    }
  });

  router.get('/:clipId', async (req, res) => {
    if (!await canAccess(req)) {
      return res.status(403).json({ error: 'Interpreter project access required.' });
    }
    try {
      res.setHeader('Cache-Control', 'no-store');
      const clip = await activeRelay.getWebClip(req.params.clipId);
      if (!clip) {
        return res.status(404).json({ error: 'WebClip not found.' });
      }
      return res.json({ clip });
    } catch (error) {
      return res.status(503).json({ error: error instanceof Error ? error.message : 'WebClip is unavailable.' });
    }
  });

  router.get('/:clipId/stream', async (req, res) => {
    if (!await canAccess(req)) {
      return res.status(403).json({ error: 'Interpreter project access required.' });
    }
    const clipId = req.params.clipId;
    let clip: BrowserWebClipInfo | null;
    try {
      clip = await activeRelay.getWebClip(clipId);
    } catch (error) {
      return res.status(503).json({ error: error instanceof Error ? error.message : 'WebClip is unavailable.' });
    }
    if (!clip) {
      return res.status(404).json({ error: 'WebClip not found.' });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(formatSseEvent('init', clip));

    let closed = false;
    let unsubscribe: (() => void) | null = null;
    const heartbeat = setInterval(() => {
      if (!closed && !res.writableEnded) {
        res.write(': ping\n\n');
      }
    }, 15_000);
    heartbeat.unref?.();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      try {
        unsubscribe?.();
      } catch {}
      unsubscribe = null;
      if (!res.writableEnded) {
        res.end();
      }
    };

    req.on('close', cleanup);
    try {
      unsubscribe = await activeRelay.subscribeWebClip(clipId, (event: BrowserWebClipEvent) => {
        if (closed || res.writableEnded) return;
        res.write(formatSseEvent(event.type, event));
        if (event.type === 'stopped') {
          cleanup();
        }
      });
    } catch (error) {
      if (!closed && !res.writableEnded) {
        res.write(formatSseEvent('stopped', {
          type: 'stopped',
          reason: error instanceof Error ? error.message : 'Stream subscription failed.',
        }));
      }
      cleanup();
    }
    return undefined;
  });

  router.post('/:clipId/input', async (req, res) => {
    if (!await canAccess(req)) {
      return res.status(403).json({ error: 'Interpreter project access required.' });
    }
    let input: BrowserWebClipInputEvent;
    try {
      input = parseWebClipInput(req.body);
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid input event.' });
    }
    try {
      await activeRelay.dispatchWebClipInput(req.params.clipId, input);
      return res.json({ ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'WebClip input failed.';
      const status = /not found/i.test(message) ? 404 : 503;
      return res.status(status).json({ error: message });
    }
  });

  router.delete('/:clipId', async (req, res) => {
    if (!await canAccess(req)) {
      return res.status(403).json({ error: 'Interpreter project access required.' });
    }
    try {
      const stopped = await activeRelay.stopWebClip(req.params.clipId);
      return res.json({ stopped });
    } catch (error) {
      return res.status(503).json({ error: error instanceof Error ? error.message : 'WebClip stop failed.' });
    }
  });

  router.post('/:clipId/stop', async (req, res) => {
    if (!await canAccess(req)) {
      return res.status(403).json({ error: 'Interpreter project access required.' });
    }
    try {
      const stopped = await activeRelay.stopWebClip(req.params.clipId);
      return res.json({ stopped });
    } catch (error) {
      return res.status(503).json({ error: error instanceof Error ? error.message : 'WebClip stop failed.' });
    }
  });

  return router;
}
