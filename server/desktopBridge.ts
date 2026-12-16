import { SIMPLE_STATE_BRIDGE } from './simpleStateBridge';

export const DESKTOP_BRIDGE = `(() => {
    const protocol = 'interpreter-interface-v1';
    const searchParams = new URLSearchParams(window.location.search);
    const windowSessionKey = searchParams.get('windowSessionKey');
    const HOST_THEME_RULES = {
      light: ':root:root { color-scheme: light; --io-canvas: #f7f7f6; --io-surface: rgba(255, 255, 255, .82); --io-surface-raised: rgba(255, 255, 255, .96); --io-inset: rgba(23, 23, 23, .055); --io-ink: #171717; --io-ink-secondary: rgba(23, 23, 23, .68); --io-ink-tertiary: rgba(23, 23, 23, .48); --io-line: rgba(23, 23, 23, .12); --io-line-soft: rgba(23, 23, 23, .075); --io-accent: #2563eb; --io-accent-ink: #fff; --io-shadow: 0 18px 50px rgba(0, 0, 0, .08), 0 2px 8px rgba(0, 0, 0, .05); }',
      dark: ':root:root { color-scheme: dark; --io-canvas: #141414; --io-surface: rgba(31, 31, 31, .82); --io-surface-raised: rgba(38, 38, 38, .94); --io-inset: rgba(255, 255, 255, .06); --io-ink: #f3f3f2; --io-ink-secondary: rgba(243, 243, 242, .68); --io-ink-tertiary: rgba(243, 243, 242, .45); --io-line: rgba(243, 243, 242, .13); --io-line-soft: rgba(243, 243, 242, .075); --io-accent: #3b82f6; --io-accent-ink: #fff; --io-shadow: 0 22px 70px rgba(0, 0, 0, .32), 0 2px 8px rgba(0, 0, 0, .2); }',
    };
    let hostThemeSheet = null;
    const applyHostTheme = (rawTheme) => {
      if (rawTheme !== 'light' && rawTheme !== 'dark') return;
      // Apply via CSSOM (adoptedStyleSheets) instead of mutating <html> attributes
      // so Next.js RootLayout client hydration never hits an attribute mismatch.
      if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in document) {
        if (!hostThemeSheet) {
          hostThemeSheet = new CSSStyleSheet();
          document.adoptedStyleSheets = [...document.adoptedStyleSheets, hostThemeSheet];
        }
        hostThemeSheet.replaceSync(HOST_THEME_RULES[rawTheme]);
      }
    };
    applyHostTheme(searchParams.get('theme'));
    const bindProjectAsset = (element) => {
      if (!windowSessionKey || !(element instanceof Element)) return;
      const candidates = element.matches('img[src], source[src], video[poster]')
        ? [element]
        : Array.from(element.querySelectorAll('img[src], source[src], video[poster]'));
      for (const candidate of candidates) {
        const attribute = candidate.matches('video[poster]') ? 'poster' : 'src';
        const raw = candidate.getAttribute(attribute);
        if (!raw) continue;
        try {
          const url = new URL(raw, window.location.href);
          if (url.origin !== window.location.origin || url.searchParams.has('windowSessionKey')) continue;
          if (!url.pathname.startsWith('/api/simple-interface/assets/')) continue;
          url.searchParams.set('windowSessionKey', windowSessionKey);
          candidate.setAttribute(attribute, url.pathname + url.search + url.hash);
        } catch {}
      }
    };
    new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') bindProjectAsset(record.target);
        for (const node of record.addedNodes) bindProjectAsset(node);
      }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'poster'] });
    bindProjectAsset(document.documentElement);
    const pending = new Map();
    const documentId = crypto.randomUUID();
    let sequence = 0;
    const request = (type, payload = {}) => new Promise((resolve, reject) => {
      const id = documentId + ':' + (++sequence);
      pending.set(id, { resolve, reject });
      window.parent.postMessage({ protocol, type, id, ...payload }, '*');
    });
    const listeners = new Map();
    const emit = (name, detail) => (listeners.get(name) || []).forEach((listener) => listener(detail));
    const refreshPublicAssets = (revision) => {
      if (!Number.isSafeInteger(revision) || revision < 0) return;
      document.querySelectorAll('img[src], source[src], video[poster]').forEach((element) => {
        const attribute = element.matches('video[poster]') ? 'poster' : 'src';
        const current = element.getAttribute(attribute);
        if (!current) return;
        try {
          const url = new URL(current, window.location.href);
          if (url.origin !== window.location.origin || url.pathname.startsWith('/_next/')) return;
          url.searchParams.set('__interpreter_asset_revision', String(revision));
          element.setAttribute(attribute, url.pathname + url.search + url.hash);
        } catch {}
      });
    };
    listeners.set('project-assets-changed', new Set([(detail) => refreshPublicAssets(detail?.revision)]));
    const connectTabCapture = async (video, captureId) => {
      if (!(video instanceof HTMLVideoElement)) throw new Error('Pass a video element to browser.captures.connect().');
      const captures = await request('tab-captures-list');
      const capture = captures.find((item) => item.captureId === captureId);
      if (!capture) throw new Error('The selected Chrome tab is no longer being shared.');
      const peer = new RTCPeerConnection({ iceServers: [] });
      peer.ontrack = (event) => {
        video.srcObject = event.streams[0] || new MediaStream([event.track]);
        video.muted = true;
        void video.play().catch(() => {});
        if (event.track.kind === 'video') event.track.addEventListener('ended', () => {
          if (video.srcObject) video.srcObject = null;
          peer.close();
        }, { once: true });
      };
      try {
        await peer.setRemoteDescription({ type: 'offer', sdp: capture.offerSdp });
        await peer.setLocalDescription(await peer.createAnswer());
        if (peer.iceGatheringState !== 'complete') {
          await new Promise((resolve) => {
            const timeout = setTimeout(done, 5000);
            function done() { clearTimeout(timeout); peer.removeEventListener('icegatheringstatechange', check); resolve(); }
            function check() { if (peer.iceGatheringState === 'complete') done(); }
            peer.addEventListener('icegatheringstatechange', check);
          });
        }
        await request('tab-capture-answer', { captureId, answerSdp: peer.localDescription?.sdp });
      } catch (error) {
        peer.close();
        throw error;
      }
      return { stop: async () => {
        peer.close();
        video.srcObject = null;
        await request('tab-capture-stop', { captureId });
      } };
    };
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (event.source !== window.parent || !data || data.protocol !== protocol) return;
      if (data.type === 'host-theme-changed') { applyHostTheme(data.theme); return; }
      if (data.type === 'host-event') { emit(data.name, data.detail); return; }
      if (data.type !== 'response' || !pending.has(data.id)) return;
      const task = pending.get(data.id); pending.delete(data.id);
      if (data.ok) task.resolve(data.value); else task.reject(new Error(data.error || 'Interpreter request failed'));
    });
    const webClipUrl = (pathSuffix) => {
      const base = '/__interpreter/webclips' + (pathSuffix || '');
      if (!windowSessionKey) return base;
      const sep = base.includes('?') ? '&' : '?';
      return base + sep + 'windowSessionKey=' + encodeURIComponent(windowSessionKey);
    };
    const webClipFetch = async (pathSuffix, init) => {
      const response = await fetch(webClipUrl(pathSuffix), init);
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(typeof payload.error === 'string' ? payload.error : 'WebClip request failed.');
      }
      return payload;
    };
    ${SIMPLE_STATE_BRIDGE}
    window.Interpreter = Object.freeze({
      sendMessage: (message) => request('send-message', { message }),
      agents: Object.freeze({ run: (value) => request('run-agent', { value }) }),
      state,
      files: Object.freeze({
        register: (view) => window.parent.postMessage({ protocol, type: 'host-view-register', view }, '*'),
        unregister: (id) => window.parent.postMessage({ protocol, type: 'host-view-unregister', id }, '*'),
        reveal: (path) => request('file-reveal', { path }),
        on: (name, listener) => {
          const group = listeners.get(name) || new Set(); group.add(listener); listeners.set(name, group);
          return () => group.delete(listener);
        },
      }),
      browser: Object.freeze({
        captures: Object.freeze({
          list: () => request('tab-captures-list'),
          connect: connectTabCapture,
          stop: (captureId) => request('tab-capture-stop', { captureId }),
        }),
        webclips: Object.freeze({
          start: async (options = {}) => (await webClipFetch('', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(options),
          })).clip,
          get: async (clipId) => (await webClipFetch('/' + encodeURIComponent(clipId))).clip,
          input: async (clipId, event) => await webClipFetch('/' + encodeURIComponent(clipId) + '/input', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(event),
          }),
          stop: async (clipId) => await webClipFetch('/' + encodeURIComponent(clipId), {
            method: 'DELETE',
            keepalive: true,
          }),
          subscribe: (clipId, onEvent) => {
            const source = new EventSource(webClipUrl('/' + encodeURIComponent(clipId) + '/stream'));
            const handleJson = (eventName) => (event) => {
              try {
                onEvent?.({ event: eventName, ...JSON.parse(event.data) });
              } catch {}
            };
            source.addEventListener('init', (event) => {
              try {
                onEvent?.({ type: 'init', clip: JSON.parse(event.data) });
              } catch {}
            });
            source.addEventListener('frame', handleJson('frame'));
            source.addEventListener('rect', handleJson('rect'));
            source.addEventListener('stopped', (event) => {
              try {
                onEvent?.({ type: 'stopped', ...JSON.parse(event.data) });
              } catch {
                onEvent?.({ type: 'stopped' });
              }
              source.close();
            });
            source.addEventListener('error', () => {
              if (source.readyState === EventSource.CLOSED) {
                onEvent?.({ type: 'stopped', reason: 'connection_closed' });
              }
            });
            return () => source.close();
          },
        }),
      }),
    });
    const controlKey = (element) => element.dataset.interpreterStateKey || element.name || element.id || (() => {
      const controls = Array.from(document.querySelectorAll('input, textarea, select'));
      return element.tagName.toLowerCase() + ':' + controls.indexOf(element);
    })();
    const snapshotUi = () => {
      const controls = {};
      document.querySelectorAll('input, textarea, select').forEach((element) => {
        const key = controlKey(element);
        controls[key] = {
          selectionStart: typeof element.selectionStart === 'number' ? element.selectionStart : null,
          selectionEnd: typeof element.selectionEnd === 'number' ? element.selectionEnd : null,
          selectionDirection: element.selectionDirection || null,
          scrollLeft: element.scrollLeft,
          scrollTop: element.scrollTop,
        };
      });
      return { controls, scroll: { x: window.scrollX, y: window.scrollY }, active: document.activeElement ? controlKey(document.activeElement) : null };
    };
    let saveTimer = 0;
    const saveUi = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => { void request('ui-state-set', { value: snapshotUi() }); }, 180);
    };
    // Durable values belong to the application, not the presentation cache.
    // Dispatching change/input here would manufacture an edit on reopen.
    const restoreUi = (snapshot) => {
      if (!snapshot || typeof snapshot !== 'object') return;
      document.querySelectorAll('input, textarea, select').forEach((element) => {
        const saved = snapshot.controls?.[controlKey(element)];
        if (!saved) return;
        if (typeof saved.selectionStart === 'number' && typeof saved.selectionEnd === 'number' && 'setSelectionRange' in element) {
          try { element.setSelectionRange(saved.selectionStart, saved.selectionEnd, saved.selectionDirection || undefined); } catch {}
        }
        element.scrollLeft = Number(saved.scrollLeft) || 0;
        element.scrollTop = Number(saved.scrollTop) || 0;
      });
      if (snapshot.scroll) window.scrollTo(Number(snapshot.scroll.x) || 0, Number(snapshot.scroll.y) || 0);
      const active = Array.from(document.querySelectorAll('input, textarea, select')).find((element) => controlKey(element) === snapshot.active);
      active?.focus({ preventScroll: true });
    };
    document.addEventListener('input', saveUi, true);
    document.addEventListener('change', saveUi, true);
    document.addEventListener('focusout', saveUi, true);
    window.addEventListener('scroll', saveUi, { passive: true });
    window.addEventListener('pagehide', () => { clearTimeout(saveTimer); void request('ui-state-set', { value: snapshotUi() }); });
    let selectionFrame = 0;
    const reportSelection = () => {
      cancelAnimationFrame(selectionFrame);
      selectionFrame = requestAnimationFrame(() => {
        const selection = window.getSelection();
        const text = selection && !selection.isCollapsed ? selection.toString().trim().slice(0, 10240) : '';
        const anchor = selection?.anchorNode instanceof Element ? selection.anchorNode : selection?.anchorNode?.parentElement;
        const path = anchor?.closest('[data-interpreter-file-path]')?.getAttribute('data-interpreter-file-path') || null;
        window.parent.postMessage({ protocol, type: 'selection', text, path }, '*');
      });
    };
    document.addEventListener('selectionchange', reportSelection);
    document.addEventListener('dragover', (event) => { event.preventDefault(); document.documentElement.dataset.interpreterDragging = 'true'; });
    document.addEventListener('dragleave', (event) => { if (!event.relatedTarget) delete document.documentElement.dataset.interpreterDragging; });
    document.addEventListener('drop', (event) => {
      event.preventDefault(); delete document.documentElement.dataset.interpreterDragging;
      const files = Array.from(event.dataTransfer?.files || []);
      window.parent.postMessage({ protocol, type: 'files-dropped', files, point: { x: event.clientX, y: event.clientY } }, '*');
    });
    const report = (value) => window.parent.postMessage({ protocol, type: 'runtime-error', message: String(value && (value.stack || value.message) || value) }, '*');
    window.addEventListener('error', (event) => report(event.error || event.message));
    window.addEventListener('unhandledrejection', (event) => report(event.reason));
    document.addEventListener('click', () => window.parent.postMessage({ protocol, type: 'interaction' }, '*'), { capture: true });
    listeners.set('capture-ui-state', new Set([(detail) => {
      window.parent.postMessage({ protocol, type: 'ui-state-snapshot', token: detail?.token, value: snapshotUi() }, '*');
    }]));
    request('ui-state-get').then((snapshot) => requestAnimationFrame(() => requestAnimationFrame(() => restoreUi(snapshot)))).catch(() => {}).finally(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const root = document.getElementById('root');
        if (!root || root.childNodes.length === 0) {
          report('The interface did not mount. Its project dev server may be unavailable.');
          return;
        }
        window.parent.postMessage({ protocol, type: 'ready' }, '*');
      }));
    });
  })();`;
