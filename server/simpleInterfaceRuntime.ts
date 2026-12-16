export const SIMPLE_INTERFACE_RUNTIME_MODULE = `import React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const bridge = () => {
  if (!window.Interpreter) throw new Error('Interpreter interface bridge is unavailable.');
  return window.Interpreter;
};

export function sendMessage(message) {
  return bridge().sendMessage(String(message));
}

export function revealInFolder(path) {
  return bridge().files.reveal(String(path));
}

export async function runAgent({ message, system, timeoutMs, onEvent } = {}) {
  const text = String(message || '').trim();
  if (!text) throw new Error('A focused agent message is required.');
  const runId = globalThis.crypto?.randomUUID?.() || ('run-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  const unsubscribe = typeof onEvent === 'function'
    ? bridge().files.on('agent-run:' + runId, onEvent)
    : () => {};
  try {
    return await bridge().agents.run({ runId, message: text, system, timeoutMs });
  } finally {
    unsubscribe();
  }
}

export function useAgentRun() {
  const [state, setState] = React.useState({ status: 'idle', events: [], result: null, error: null });
  const start = React.useCallback(async (options) => {
    setState({ status: 'running', events: [], result: null, error: null });
    try {
      const result = await runAgent({
        ...options,
        onEvent: (event) => {
          setState((current) => ({ ...current, events: [...current.events.slice(-39), event] }));
          options?.onEvent?.(event);
        },
      });
      setState((current) => ({ ...current, status: result?.completed === false ? 'failed' : 'completed', result, error: result?.error || null }));
      return result;
    } catch (error) {
      setState((current) => ({ ...current, status: 'failed', error: error instanceof Error ? error.message : String(error) }));
      throw error;
    }
  }, []);
  return { ...state, start };
}

function readableAgentEvent(event) {
  const value = event?.event || event;
  if (typeof value === 'string') return value;
  if (typeof value?.message === 'string') return value.message;
  if (typeof value?.text === 'string') return value.text;
  if (typeof value?.content === 'string') return value.content;
  if (typeof value?.type === 'string') return value.type.replaceAll('_', ' ');
  if (typeof event?.kind === 'string') return event.kind;
  return 'Working';
}

function readableAgentResult(result) {
  const messages = Array.isArray(result?.messages) ? result.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const candidate = message?.content ?? message?.text ?? message?.message;
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    if (Array.isArray(candidate)) {
      const joined = candidate.map((item) => typeof item === 'string' ? item : item?.text || '').filter(Boolean).join('\\n');
      if (joined.trim()) return joined.trim();
    }
  }
  return result?.error || 'The focused agent completed.';
}

export function Research({ query, title = 'Research', autoStart = false, steer = true, onComplete, className = '' }) {
  const run = useAgentRun();
  const started = React.useRef(false);
  const start = React.useCallback(async () => {
    const result = await run.start({ message: 'Research this carefully and return a concise answer with source URLs:\\n\\n' + String(query || '') });
    const summary = readableAgentResult(result);
    onComplete?.(result, summary);
    if (steer) await sendMessage(title + ' finished:\\n\\n' + summary);
  }, [query, title, steer, onComplete, run.start]);
  React.useEffect(() => {
    if (autoStart && !started.current && query) { started.current = true; void start(); }
  }, [autoStart, query, start]);
  const recent = run.events.slice(-4);
  return <Card className={classes('io-research', className)}>
    <Row><Stack gap="xs"><Text as="strong" tone="primary">{title}</Text><Text>{query}</Text></Stack><Badge tone={run.status === 'failed' ? 'danger' : run.status === 'completed' ? 'success' : 'neutral'}>{run.status}</Badge></Row>
    {recent.length > 0 && <Stack gap="xs" className="io-research-stream">{recent.map((event, index) => <Text key={index}>{readableAgentEvent(event)}</Text>)}</Stack>}
    {run.error && <Text tone="danger">{run.error}</Text>}
    {run.status !== 'running' && <Button onClick={() => void start()}>{run.status === 'idle' ? 'Research' : 'Run again'}</Button>}
  </Card>;
}

export async function readState() {
  return bridge().state.get();
}

export async function writeState(next) {
  return bridge().state.set(next);
}

// One bounded-rate observation per mounted, visible interface, not per hook.
// A read begun before a local mutation cannot overwrite its optimistic value.
const subscriptions = new Set();
let refreshTimer, reading = false, dirty = false, generation = 0;
async function refreshState() {
  if (!subscriptions.size || document.hidden) return;
  if (reading) { dirty = true; return; }
  reading = true;
  const before = generation;
  try {
    const state = await bridge().state.get({ observe: true });
    if (before === generation) for (const receive of subscriptions) receive(state);
  } catch {
    // A missed observation is not an empty state. Keep the last confirmed view.
  } finally {
    reading = false;
    if (dirty) { dirty = false; void refreshState(); }
  }
}

export function usePersistentState(key, initialValue) {
  const [value, setValue] = React.useState(initialValue);
  const [loaded, setLoaded] = React.useState(false);
  const current = React.useRef();
  React.useEffect(() => {
    const slot = { key, value: initialValue, prior: [], pending: 0, sequence: Promise.resolve(), failed: false };
    current.current = slot;
    setValue(() => initialValue);
    setLoaded(false);
    const receive = (state) => {
      if (slot.pending) return;
      const prior = Object.prototype.hasOwnProperty.call(state, key) ? [state[key]] : [];
      if (slot.failed || JSON.stringify(slot.prior) !== JSON.stringify(prior)) {
        slot.value = prior.length ? prior[0] : initialValue;
        slot.prior = structuredClone(prior);
        setValue(() => slot.value);
      }
      slot.failed = false;
      setLoaded(true);
    };
    subscriptions.add(receive);
    if (subscriptions.size === 1) {
      refreshTimer = setInterval(refreshState, 1500);
      document.addEventListener('visibilitychange', refreshState);
      window.addEventListener('focus', refreshState);
    }
    void refreshState();
    return () => {
      current.current = null;
      subscriptions.delete(receive);
      if (!subscriptions.size) {
        clearInterval(refreshTimer);
        document.removeEventListener('visibilitychange', refreshState);
        window.removeEventListener('focus', refreshState);
      }
    };
  }, [key]);
  const update = React.useCallback((next) => {
    const slot = current.current;
    if (!slot || slot.key !== key || slot.failed) return;
    const resolved = typeof next === 'function' ? next(slot.value) : next;
    const expected = slot.prior;
    slot.value = resolved;
    slot.prior = structuredClone([resolved]);
    slot.pending++;
    generation++;
    setValue(() => resolved);
    // Don't dispatch from a React updater; Strict Mode may invoke it twice.
    slot.sequence = slot.sequence.then(async () => {
      try {
        if (!slot.failed) await bridge().state.update(key, resolved, expected);
      } catch {
        // Discard dependent writes and observe again. Never retry a lost write.
        slot.failed = true;
      } finally {
        generation++;
        if (!--slot.pending) void refreshState();
      }
    });
  }, [key]);
  return [value, update, loaded];
}

function classes(...values) { return values.filter(Boolean).join(' '); }

export function Page({ children, className = '', ...props }) {
  return <main className={classes('io-page', className)} {...props}>{children}</main>;
}

export function Stack({ children, gap = 'md', className = '', ...props }) {
  return <div className={classes('io-stack', 'io-gap-' + gap, className)} {...props}>{children}</div>;
}

export function Row({ children, gap = 'sm', wrap = false, className = '', ...props }) {
  return <div className={classes('io-row', 'io-gap-' + gap, wrap && 'io-wrap', className)} {...props}>{children}</div>;
}

export function Grid({ children, min = 240, columns, gap = 'md', className = '', style, ...props }) {
  const template = columns ? 'repeat(' + columns + ', minmax(0, 1fr))' : 'repeat(auto-fit, minmax(min(100%, var(--io-grid-min)), 1fr))';
  return <div className={classes('io-grid', 'io-gap-' + gap, className)} style={{ '--io-grid-min': min + 'px', '--io-grid-template': template, ...style }} {...props}>{children}</div>;
}

export function Section({ eyebrow, title, description, children, className = '', ...props }) {
  return <section className={classes('io-section', className)} {...props}>
    {(eyebrow || title || description) && <header className="io-section-header">
      {eyebrow && <div className="io-eyebrow">{eyebrow}</div>}
      {title && <h2 className="io-section-title">{title}</h2>}
      {description && <p className="io-section-description">{description}</p>}
    </header>}
    {children}
  </section>;
}

export function Card({ children, tone = 'default', className = '', ...props }) {
  return <div className={classes('io-card', 'io-card-' + tone, className)} {...props}>{children}</div>;
}

export function Heading({ as: Tag = 'h1', children, className = '', ...props }) {
  return <Tag className={classes('io-heading', className)} {...props}>{children}</Tag>;
}

export function Text({ as: Tag = 'p', tone = 'secondary', children, className = '', ...props }) {
  return <Tag className={classes('io-text', 'io-text-' + tone, className)} {...props}>{children}</Tag>;
}

export function Badge({ children, tone = 'neutral', className = '', ...props }) {
  return <span className={classes('io-badge', 'io-badge-' + tone, className)} {...props}>{children}</span>;
}

export function Button({ children, variant = 'primary', className = '', type = 'button', ...props }) {
  return <button type={type} className={classes('io-button', 'io-button-' + variant, className)} {...props}>{children}</button>;
}

export function TextInput({ label, hint, className = '', ...props }) {
  return <label className={classes('io-field', className)}>
    {label && <span className="io-field-label">{label}</span>}
    <input className="io-input" {...props} />
    {hint && <span className="io-field-hint">{hint}</span>}
  </label>;
}

export function Image({ alt, caption, className = '', ...props }) {
  return <figure className={classes('io-image-frame', className)}>
    <img alt={alt ?? ''} {...props} />
    {caption && <figcaption>{caption}</figcaption>}
  </figure>;
}

export function ImageGrid({ items = [], min = 180, className = '' }) {
  const [active, setActive] = React.useState(null);
  React.useEffect(() => {
    if (!active) return undefined;
    const close = (event) => { if (event.key === 'Escape') setActive(null); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [active]);
  const normalized = items.map((item) => typeof item === 'string' ? { src: item, alt: '' } : item);
  return <>
    <div className={classes('io-image-grid', className)} style={{ '--io-image-grid-min': min + 'px' }}>
      {normalized.map((item, index) => <button className="io-image-grid-item" type="button" key={item.src + ':' + index} onClick={() => setActive(item)} aria-label={item.alt ? 'Open ' + item.alt : 'Open image'}>
        <img src={item.src} alt={item.alt || ''} />
        {item.caption && <span>{item.caption}</span>}
      </button>)}
    </div>
    {active && <div className="io-lightbox" role="dialog" aria-modal="true" aria-label={active.alt || 'Image preview'} onClick={() => setActive(null)}>
      <div className="io-lightbox-content" onClick={(event) => event.stopPropagation()}>
        <img src={active.src} alt={active.alt || ''} />
        <Row className="io-lightbox-actions">
          {active.path && <Button variant="secondary" onClick={() => void revealInFolder(active.path)}>Show in folder</Button>}
          <Button variant="secondary" onClick={() => setActive(null)}>Close</Button>
        </Row>
      </div>
    </div>}
  </>;
}

export function FileViewer({ path, className = '', minHeight = 360, style, ...props }) {
  const id = React.useId();
  const ref = React.useRef(null);
  React.useEffect(() => {
    const element = ref.current;
    if (!element || !path) return;
    let frame = 0;
    const report = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = element.getBoundingClientRect();
        bridge().files?.register({ id, kind: 'file', path: String(path), rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } });
      });
    };
    const observer = new ResizeObserver(report);
    observer.observe(element);
    window.addEventListener('scroll', report, true);
    window.addEventListener('resize', report);
    report();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('scroll', report, true);
      window.removeEventListener('resize', report);
      bridge().files?.unregister(id);
    };
  }, [id, path]);
  return <div
    ref={ref}
    className={classes('io-file-viewer', className)}
    data-interpreter-file-path={path}
    style={{ minHeight, ...style }}
    {...props}
  ><span className="io-file-viewer-label">{String(path || 'Choose a file')}</span></div>;
}

export function FolderViewer({ path = '.', onOpen, className = '', minHeight = 420, style, ...props }) {
  const id = React.useId();
  const ref = React.useRef(null);
  React.useEffect(() => bridge().files?.on('file-open:' + id, (detail) => onOpen?.(detail.path)), [id, onOpen]);
  React.useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let frame = 0;
    const report = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = element.getBoundingClientRect();
        bridge().files?.register({ id, kind: 'folder', path: String(path), rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } });
      });
    };
    const observer = new ResizeObserver(report); observer.observe(element);
    window.addEventListener('scroll', report, true); window.addEventListener('resize', report); report();
    return () => {
      cancelAnimationFrame(frame); observer.disconnect();
      window.removeEventListener('scroll', report, true); window.removeEventListener('resize', report);
      bridge().files?.unregister(id);
    };
  }, [id, path]);
  return <div ref={ref} className={classes('io-file-viewer', className)} data-interpreter-file-path={path} style={{ minHeight, ...style }} {...props}>
    <span className="io-file-viewer-label">{String(path || '.')}</span>
  </div>;
}

export function useFilesDropped(handler) {
  React.useEffect(() => bridge().files?.on('files-dropped', handler), [handler]);
}

export function DropZone({ children, onFiles, className = '', emptyLabel = 'Drop files here', ...props }) {
  const ref = React.useRef(null);
  const [active, setActive] = React.useState(false);
  useFilesDropped(React.useCallback((detail) => {
    const rect = ref.current?.getBoundingClientRect();
    const point = detail?.point;
    if (!rect || !point || point.x < rect.left || point.x > rect.right || point.y < rect.top || point.y > rect.bottom) return;
    onFiles?.(detail.files || []);
    setActive(false);
  }, [onFiles]));
  React.useEffect(() => {
    const enter = () => setActive(true);
    const leave = () => setActive(false);
    window.addEventListener('dragenter', enter); window.addEventListener('dragleave', leave); window.addEventListener('drop', leave);
    return () => { window.removeEventListener('dragenter', enter); window.removeEventListener('dragleave', leave); window.removeEventListener('drop', leave); };
  }, []);
  return <div ref={ref} className={classes('io-drop-zone', active && 'io-drop-zone-active', className)} {...props}>
    {children ?? <div className="io-drop-zone-empty">{emptyLabel}</div>}
  </div>;
}

export function Markdown({ children, className = '' }) {
  return <div className={classes('io-markdown', className)}>
    <ReactMarkdown remarkPlugins={[remarkGfm]}>{String(children ?? '')}</ReactMarkdown>
  </div>;
}

let webClipOpChain = Promise.resolve();
function enqueueWebClipOp(fn) {
  const run = webClipOpChain.catch(() => undefined).then(fn);
  webClipOpChain = run.catch(() => undefined);
  return run;
}

export function WebClip({
  chromeTabId,
  url,
  selector,
  rect,
  captureId: explicitCaptureId,
  interactive = true,
  aspectRatio,
  width,
  height,
  maxWidth = 1280,
  maxHeight = 960,
  quality = 80,
  showControls = true,
  className = '',
  style,
  onStatusChange,
  onError,
  ...props
} = {}) {
  const [status, setStatus] = React.useState('connecting');
  const [errorMessage, setErrorMessage] = React.useState(null);
  const [clipMeta, setClipMeta] = React.useState(null);
  const [measuredAspect, setMeasuredAspect] = React.useState(aspectRatio || '16 / 10');
  const [reconnectTick, setReconnectTick] = React.useState(0);
  const canvasRef = React.useRef(null);
  const videoRef = React.useRef(null);
  const clipIdRef = React.useRef(null);
  const metricsRef = React.useRef({
    rect: rect || null,
    viewport: { width: 1280, height: 800 },
  });
  const pendingFrameRef = React.useRef(null);
  const decodingRef = React.useRef(false);
  const rectKey = rect ? [rect.x, rect.y, rect.width, rect.height].join(',') : '';

  const updateStatus = React.useCallback((nextStatus, nextError = null) => {
    setStatus(nextStatus);
    setErrorMessage(nextError);
    onStatusChange?.(nextStatus);
    if (nextError) onError?.(new Error(nextError));
  }, [onStatusChange, onError]);

  const drawFrame = React.useCallback((frame) => {
    if (!frame?.dataUrl) return;
    if (decodingRef.current) {
      pendingFrameRef.current = frame;
      return;
    }
    decodingRef.current = true;
    const renderNext = (nextFrame) => {
      const img = new window.Image();
      img.onload = () => {
        const canvas = canvasRef.current;
        if (canvas && img.naturalWidth > 0 && img.naturalHeight > 0) {
          const activeRect = nextFrame.rect ?? metricsRef.current.rect;
          const activeViewport = nextFrame.viewport ?? metricsRef.current.viewport;
          const vw = Math.max(1, Number(activeViewport?.width || img.naturalWidth));
          const vh = Math.max(1, Number(activeViewport?.height || img.naturalHeight));
          const scaleX = img.naturalWidth / vw;
          const scaleY = img.naturalHeight / vh;
          const sx = activeRect ? Math.max(0, Math.round(activeRect.x * scaleX)) : 0;
          const sy = activeRect ? Math.max(0, Math.round(activeRect.y * scaleY)) : 0;
          const sw = activeRect
            ? Math.max(1, Math.min(img.naturalWidth - sx, Math.round(activeRect.width * scaleX)))
            : img.naturalWidth;
          const sh = activeRect
            ? Math.max(1, Math.min(img.naturalHeight - sy, Math.round(activeRect.height * scaleY)))
            : img.naturalHeight;
          if (canvas.width !== sw || canvas.height !== sh) {
            canvas.width = sw;
            canvas.height = sh;
          }
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
          }
          if (!aspectRatio && sw > 0 && sh > 0) {
            const cssW = Math.max(1, Math.round(activeRect?.width || vw));
            const cssH = Math.max(1, Math.round(activeRect?.height || vh));
            setMeasuredAspect(cssW + ' / ' + cssH);
          }
        }
        decodingRef.current = false;
        const queued = pendingFrameRef.current;
        if (queued) {
          pendingFrameRef.current = null;
          decodingRef.current = true;
          renderNext(queued);
        }
      };
      img.onerror = () => {
        decodingRef.current = false;
        const queued = pendingFrameRef.current;
        if (queued) {
          pendingFrameRef.current = null;
          decodingRef.current = true;
          renderNext(queued);
        }
      };
      img.src = nextFrame.dataUrl;
    };
    renderNext(frame);
  }, [aspectRatio]);

  React.useEffect(() => {
    let cancelled = false;
    let unsubscribe = null;
    let webrtcHandle = null;
    clipIdRef.current = null;
    updateStatus('connecting', null);

    const start = async () => {
      try {
        const api = bridge().browser;
        if (explicitCaptureId) {
          if (!api?.captures) throw new Error('Tab capture bridge is unavailable.');
          const videoEl = videoRef.current;
          if (!videoEl) return;
          webrtcHandle = await api.captures.connect(videoEl, explicitCaptureId);
          if (cancelled) {
            await webrtcHandle.stop?.().catch(() => {});
            return;
          }
          setClipMeta({ clipId: explicitCaptureId, transport: 'webrtc', url, title: 'Shared Chrome Tab' });
          updateStatus('live', null);
          return;
        }

        if (!api?.webclips) throw new Error('WebClip bridge is unavailable.');
        const clip = await enqueueWebClipOp(() => api.webclips.start({
          ...(chromeTabId !== undefined ? { chromeTabId } : {}),
          ...(url ? { url } : {}),
          ...(selector ? { selector } : {}),
          ...(rect ? { rect } : {}),
          quality,
          maxWidth,
          maxHeight,
        }));
        if (cancelled) {
          void enqueueWebClipOp(() => api.webclips.stop(clip.clipId).catch(() => {}));
          return;
        }
        clipIdRef.current = clip.clipId;
        metricsRef.current = {
          rect: clip.rect ?? rect ?? null,
          viewport: clip.viewport ?? { width: 1280, height: 800 },
        };
        setClipMeta(clip);
        if (!aspectRatio && (clip.rect || clip.viewport)) {
          const w = Math.max(1, Math.round(clip.rect?.width || clip.viewport?.width || 16));
          const h = Math.max(1, Math.round(clip.rect?.height || clip.viewport?.height || 10));
          setMeasuredAspect(w + ' / ' + h);
        }

        if (clip.transport === 'webrtc' && clip.captureId && videoRef.current && api.captures) {
          webrtcHandle = await api.captures.connect(videoRef.current, clip.captureId);
          if (cancelled) {
            await webrtcHandle.stop?.().catch(() => {});
            return;
          }
          updateStatus('live', null);
          return;
        }

        if (clip.latestFrame) {
          drawFrame(clip.latestFrame);
          updateStatus('live', null);
        }

        unsubscribe = api.webclips.subscribe(clip.clipId, (event) => {
          if (cancelled || !event) return;
          if (event.type === 'init' && event.clip) {
            metricsRef.current = {
              rect: event.clip.rect ?? metricsRef.current.rect,
              viewport: event.clip.viewport ?? metricsRef.current.viewport,
            };
            if (event.clip.latestFrame) {
              drawFrame(event.clip.latestFrame);
              updateStatus('live', null);
            }
          } else if (event.type === 'frame') {
            metricsRef.current = {
              rect: event.rect ?? metricsRef.current.rect,
              viewport: event.viewport ?? metricsRef.current.viewport,
            };
            drawFrame(event);
            updateStatus('live', null);
          } else if (event.type === 'rect') {
            metricsRef.current = {
              rect: event.rect ?? metricsRef.current.rect,
              viewport: event.viewport ?? metricsRef.current.viewport,
            };
          } else if (event.type === 'stopped') {
            updateStatus('stopped', event.reason || null);
          }
        });
      } catch (err) {
        if (!cancelled) {
          updateStatus('error', err instanceof Error ? err.message : String(err));
        }
      }
    };

    void start();
    return () => {
      cancelled = true;
      try { unsubscribe?.(); } catch {}
      try { webrtcHandle?.stop?.(); } catch {}
      const activeClipId = clipIdRef.current;
      clipIdRef.current = null;
      if (activeClipId) {
        void enqueueWebClipOp(() => bridge().browser?.webclips?.stop?.(activeClipId).catch(() => {}));
      }
    };
  }, [chromeTabId, url, selector, rectKey, explicitCaptureId, maxWidth, maxHeight, quality, reconnectTick, aspectRatio, drawFrame, updateStatus]);

  const mapPointerToClipCss = React.useCallback((event) => {
    const surface = canvasRef.current;
    if (!surface) return null;
    const bounds = surface.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return null;
    const activeRect = metricsRef.current.rect;
    const activeViewport = metricsRef.current.viewport;
    const cssWidth = activeRect?.width || activeViewport?.width || bounds.width;
    const cssHeight = activeRect?.height || activeViewport?.height || bounds.height;
    const relX = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
    const relY = Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height));
    return {
      x: Math.round(relX * cssWidth),
      y: Math.round(relY * cssHeight),
    };
  }, []);

  const handleSurfaceClick = React.useCallback((event) => {
    if (!interactive || !clipIdRef.current) return;
    const point = mapPointerToClipCss(event);
    if (!point) return;
    void bridge().browser?.webclips?.input?.(clipIdRef.current, {
      type: 'click',
      x: point.x,
      y: point.y,
      button: 'left',
    }).catch(() => {});
  }, [interactive, mapPointerToClipCss]);

  const handleSurfaceWheel = React.useCallback((event) => {
    if (!interactive || !clipIdRef.current) return;
    const point = mapPointerToClipCss(event);
    if (!point) return;
    void bridge().browser?.webclips?.input?.(clipIdRef.current, {
      type: 'wheel',
      x: point.x,
      y: point.y,
      deltaX: Math.round(event.deltaX),
      deltaY: Math.round(event.deltaY),
    }).catch(() => {});
  }, [interactive, mapPointerToClipCss]);

  const useWebRtc = Boolean(explicitCaptureId || clipMeta?.transport === 'webrtc');
  const stageStyle = {
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(aspectRatio || measuredAspect ? { aspectRatio: aspectRatio || measuredAspect } : {}),
    ...style,
  };

  return <div className={classes('io-webclip', className)} data-webclip-status={status} {...props}>
    {showControls && (
      <div className="io-webclip-bar">
        <span className="io-webclip-meta">
          <span className={classes('io-webclip-dot', status === 'live' && 'io-webclip-dot-live')} />
          <span>{clipMeta?.title || url || selector || 'Live Chrome Region'}</span>
        </span>
        <button
          type="button"
          className="io-webclip-action"
          onClick={() => setReconnectTick((value) => value + 1)}
        >
          Refresh
        </button>
      </div>
    )}
    <div className="io-webclip-stage" style={stageStyle}>
      {useWebRtc ? (
        <video ref={videoRef} className="io-webclip-media" autoPlay muted playsInline />
      ) : (
        <canvas
          ref={canvasRef}
          className={classes('io-webclip-media', interactive && 'io-webclip-interactive')}
          onClick={handleSurfaceClick}
          onWheel={handleSurfaceWheel}
        />
      )}
      {status !== 'live' && (
        <div className="io-webclip-overlay">
          <span>{errorMessage || (status === 'connecting' ? 'Connecting to Chrome…' : 'Clip disconnected')}</span>
        </div>
      )}
    </div>
  </div>;
}

export const componentCatalog = Object.freeze({
  layout: ['Page', 'Stack', 'Row', 'Grid', 'Section', 'Card', 'DropZone'],
  content: ['Heading', 'Text', 'Badge', 'Markdown', 'Image', 'ImageGrid', 'FileViewer', 'FolderViewer', 'WebClip', 'Research'],
  controls: ['Button', 'TextInput'],
  state: ['usePersistentState', 'readState', 'writeState'],
  actions: ['sendMessage', 'runAgent', 'useAgentRun', 'useFilesDropped', 'revealInFolder'],
});
`;

export const SIMPLE_INTERFACE_COMPONENT_CSS = `
:root,
html[data-io-theme="light"] {
  color-scheme: light;
  --io-canvas: #f7f7f6;
  --io-surface: rgba(255, 255, 255, .82);
  --io-surface-raised: rgba(255, 255, 255, .96);
  --io-inset: rgba(23, 23, 23, .055);
  --io-ink: #171717;
  --io-ink-secondary: rgba(23, 23, 23, .68);
  --io-ink-tertiary: rgba(23, 23, 23, .48);
  --io-line: rgba(23, 23, 23, .12);
  --io-line-soft: rgba(23, 23, 23, .075);
  --io-accent: #2563eb;
  --io-accent-ink: #fff;
  --io-success: #177245;
  --io-warning: #a65d08;
  --io-danger: #b42318;
  --io-radius: 18px;
  --io-shadow: 0 18px 50px rgba(0, 0, 0, .08), 0 2px 8px rgba(0, 0, 0, .05);
  font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-synthesis: none;
  text-rendering: geometricPrecision;
}
html[data-io-theme="dark"] {
  color-scheme: dark;
  --io-canvas: #141414;
  --io-surface: rgba(31, 31, 31, .82);
  --io-surface-raised: rgba(38, 38, 38, .94);
  --io-inset: rgba(255, 255, 255, .06);
  --io-ink: #f3f3f2;
  --io-ink-secondary: rgba(243, 243, 242, .68);
  --io-ink-tertiary: rgba(243, 243, 242, .45);
  --io-line: rgba(243, 243, 242, .13);
  --io-line-soft: rgba(243, 243, 242, .075);
  --io-accent: #3b82f6;
  --io-accent-ink: #fff;
  --io-success: #55b986;
  --io-warning: #e4a04f;
  --io-danger: #ff8278;
  --io-shadow: 0 22px 70px rgba(0, 0, 0, .32), 0 2px 8px rgba(0, 0, 0, .2);
}
@media (prefers-color-scheme: dark) {
  html:not([data-io-theme="light"]) {
    color-scheme: dark;
    --io-canvas: #141414;
    --io-surface: rgba(31, 31, 31, .82);
    --io-surface-raised: rgba(38, 38, 38, .94);
    --io-inset: rgba(255, 255, 255, .06);
    --io-ink: #f3f3f2;
    --io-ink-secondary: rgba(243, 243, 242, .68);
    --io-ink-tertiary: rgba(243, 243, 242, .45);
    --io-line: rgba(243, 243, 242, .13);
    --io-line-soft: rgba(243, 243, 242, .075);
    --io-accent: #3b82f6;
    --io-accent-ink: #fff;
    --io-success: #55b986;
    --io-warning: #e4a04f;
    --io-danger: #ff8278;
    --io-shadow: 0 22px 70px rgba(0, 0, 0, .32), 0 2px 8px rgba(0, 0, 0, .2);
  }
}
* { box-sizing: border-box; }
html, body, #root { width: 100%; min-height: 100%; margin: 0; }
body { background: var(--io-canvas); color: var(--io-ink); }
button, input, textarea, select { font: inherit; }
.io-page { min-height: 100vh; padding: clamp(48px, 5vw, 76px) clamp(22px, 5vw, 80px) 180px; background: var(--io-canvas); color: var(--io-ink); }
.io-stack { display: flex; flex-direction: column; }
.io-row { display: flex; align-items: center; }
.io-wrap { flex-wrap: wrap; }
.io-gap-xs { gap: 6px; } .io-gap-sm { gap: 10px; } .io-gap-md { gap: 16px; } .io-gap-lg { gap: 26px; } .io-gap-xl { gap: 40px; }
.io-grid { display: grid; grid-template-columns: var(--io-grid-template); }
.io-section { width: min(100%, 1100px); margin-inline: auto; }
.io-section-header { margin-bottom: 18px; }
.io-eyebrow { margin-bottom: 7px; color: var(--io-ink-tertiary); font-size: 11px; font-weight: 650; letter-spacing: .105em; text-transform: uppercase; }
.io-section-title { margin: 0; font-size: clamp(24px, 3vw, 38px); line-height: 1.05; letter-spacing: -.035em; }
.io-section-description { max-width: 660px; margin: 9px 0 0; color: var(--io-ink-secondary); font-size: 14px; line-height: 1.55; }
.io-card { border: .5px solid var(--io-line); border-radius: var(--io-radius); padding: 18px; background: var(--io-surface); backdrop-filter: blur(22px) saturate(1.08); }
.io-card-raised { background: var(--io-surface-raised); box-shadow: var(--io-shadow); }
.io-card-inset { background: var(--io-inset); box-shadow: inset 0 0 0 .5px var(--io-line-soft); }
.io-heading { margin: 0; line-height: 1.04; letter-spacing: -.04em; }
.io-text { margin: 0; font-size: 14px; line-height: 1.55; }
.io-text-primary { color: var(--io-ink); } .io-text-secondary { color: var(--io-ink-secondary); } .io-text-tertiary { color: var(--io-ink-tertiary); }
.io-text-danger { color: var(--io-danger); }
.io-badge { display: inline-flex; align-items: center; min-height: 22px; padding: 2px 8px; border: .5px solid var(--io-line); border-radius: 999px; font-size: 11px; font-weight: 600; }
.io-badge-neutral { color: var(--io-ink-secondary); background: var(--io-inset); } .io-badge-success { color: var(--io-success); } .io-badge-warning { color: var(--io-warning); } .io-badge-danger { color: var(--io-danger); }
.io-button { min-height: 36px; padding: 7px 13px; border: .5px solid transparent; border-radius: 999px; font-size: 13px; font-weight: 620; transition: transform 140ms ease, background 140ms ease, border-color 140ms ease; }
.io-button:active { transform: scale(.975); }
.io-button:focus-visible, .io-input:focus-visible { outline: 2px solid color-mix(in srgb, var(--io-accent) 72%, transparent); outline-offset: 2px; }
.io-button-primary { background: var(--io-ink); color: var(--io-canvas); }
.io-button-secondary { border-color: var(--io-line); background: var(--io-surface); color: var(--io-ink); }
.io-button-ghost { background: transparent; color: var(--io-ink-secondary); }
.io-field { display: grid; gap: 6px; }
.io-field-label { color: var(--io-ink-secondary); font-size: 12px; font-weight: 620; }
.io-field-hint { color: var(--io-ink-tertiary); font-size: 11px; }
.io-input { min-height: 40px; width: 100%; border: .5px solid var(--io-line); border-radius: 12px; padding: 8px 11px; background: var(--io-inset); color: var(--io-ink); outline: none; }
.io-image-frame { margin: 0; overflow: hidden; border: .5px solid var(--io-line); border-radius: var(--io-radius); background: var(--io-inset); }
.io-image-frame img { display: block; width: 100%; height: auto; }
.io-image-frame figcaption { padding: 9px 12px; color: var(--io-ink-tertiary); font-size: 11px; }
.io-image-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, var(--io-image-grid-min)), 1fr)); gap: 10px; }
.io-image-grid-item { position: relative; min-height: 150px; overflow: hidden; border: .5px solid var(--io-line); border-radius: var(--io-radius); padding: 0; background: var(--io-inset); color: var(--io-ink); cursor: zoom-in; }
.io-image-grid-item img { display: block; width: 100%; height: 100%; min-height: 150px; object-fit: cover; transition: transform 220ms cubic-bezier(.16, 1, .3, 1); }
.io-image-grid-item:hover img { transform: scale(1.025); }
.io-image-grid-item span { position: absolute; inset: auto 9px 9px; width: fit-content; max-width: calc(100% - 18px); overflow: hidden; border-radius: 999px; padding: 5px 9px; background: color-mix(in srgb, var(--io-canvas) 82%, transparent); color: var(--io-ink); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; backdrop-filter: blur(14px); }
.io-lightbox { position: fixed; inset: 0; z-index: 100; display: grid; place-items: center; padding: 24px; background: rgba(0, 0, 0, .68); backdrop-filter: blur(18px); }
.io-lightbox-content { display: grid; max-width: min(1100px, 96vw); max-height: 94vh; gap: 12px; }
.io-lightbox-content img { display: block; max-width: 100%; max-height: calc(94vh - 52px); margin: auto; border-radius: 14px; box-shadow: 0 26px 90px rgba(0, 0, 0, .34); object-fit: contain; }
.io-lightbox-actions { justify-content: flex-end; }
.io-file-viewer { position: relative; overflow: hidden; border: .5px solid var(--io-line); border-radius: var(--io-radius); background: var(--io-inset); }
.io-file-viewer-label { position: absolute; inset: 0; display: grid; place-items: center; color: var(--io-ink-tertiary); font-size: 12px; }
.io-drop-zone { min-height: 120px; border-radius: var(--io-radius); transition: background 160ms ease, box-shadow 160ms ease, transform 160ms ease; }
.io-drop-zone-active { background: color-mix(in srgb, var(--io-accent) 8%, transparent); box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--io-accent) 52%, transparent); transform: scale(.998); }
.io-drop-zone-empty { min-height: 180px; display: grid; place-items: center; border: 1px dashed var(--io-line); border-radius: inherit; color: var(--io-ink-tertiary); font-size: 13px; }
.io-markdown { color: var(--io-ink-secondary); font-size: 15px; line-height: 1.67; }
.io-markdown > :first-child { margin-top: 0; } .io-markdown > :last-child { margin-bottom: 0; }
.io-markdown h1, .io-markdown h2, .io-markdown h3 { color: var(--io-ink); line-height: 1.15; letter-spacing: -.025em; }
.io-markdown h1 { font-size: 30px; } .io-markdown h2 { margin-top: 1.6em; font-size: 22px; } .io-markdown h3 { margin-top: 1.4em; font-size: 17px; }
.io-markdown a { color: var(--io-accent); text-underline-offset: 3px; }
.io-markdown code { border-radius: 6px; padding: 2px 5px; background: var(--io-inset); color: var(--io-ink); font-size: .9em; }
.io-markdown pre { overflow: auto; border: .5px solid var(--io-line); border-radius: 13px; padding: 14px; background: var(--io-inset); }
.io-markdown pre code { padding: 0; background: transparent; }
.io-markdown blockquote { margin-inline: 0; border-left: 2px solid var(--io-line); padding-left: 16px; color: var(--io-ink-tertiary); }
.io-markdown table { width: 100%; border-collapse: collapse; }
.io-markdown th, .io-markdown td { border-bottom: .5px solid var(--io-line); padding: 8px 10px; text-align: left; }
.io-motion-line { display: block; } .io-motion-segment { display: inline-block; white-space: pre; }
.io-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.io-transition-panel { position: relative; }
.io-research > .io-row { justify-content: space-between; align-items: flex-start; }
.io-research-stream { max-height: 170px; overflow: auto; margin-block: 14px; border-left: 1px solid var(--io-line); padding-left: 12px; }
.io-text-shimmer { display: inline-block; color: transparent; background-image: linear-gradient(90deg, transparent calc(50% - var(--io-shimmer-spread)), currentColor, transparent calc(50% + var(--io-shimmer-spread))), linear-gradient(var(--io-ink-tertiary), var(--io-ink-tertiary)); background-size: 250% 100%, auto; background-clip: text; background-repeat: no-repeat; }
.io-webclip { overflow: hidden; border: .5px solid var(--io-line); border-radius: var(--io-radius); background: var(--io-inset); }
.io-webclip-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 12px; border-bottom: .5px solid var(--io-line); font-size: 12px; color: var(--io-ink-secondary); }
.io-webclip-meta { display: inline-flex; align-items: center; gap: 7px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.io-webclip-dot { width: 7px; height: 7px; border-radius: 999px; background: var(--io-ink-tertiary); flex: none; }
.io-webclip-dot-live { background: #10b981; }
.io-webclip-action { border: .5px solid var(--io-line); border-radius: 8px; padding: 3px 9px; background: transparent; color: var(--io-ink-secondary); font: inherit; font-size: 11px; cursor: pointer; }
.io-webclip-action:hover { color: var(--io-ink); background: color-mix(in srgb, var(--io-ink) 6%, transparent); }
.io-webclip-stage { position: relative; width: 100%; overflow: hidden; background: var(--io-canvas); }
.io-webclip-media { display: block; width: 100%; height: 100%; object-fit: contain; }
.io-webclip-interactive { cursor: pointer; }
.io-webclip-overlay { position: absolute; inset: 0; display: grid; place-items: center; padding: 16px; color: var(--io-ink-tertiary); font-size: 12px; text-align: center; background: color-mix(in srgb, var(--io-canvas) 82%, transparent); }
@media (prefers-reduced-motion: reduce) { .io-button { transition: none; } }
`;
