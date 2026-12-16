import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useSyncedProjectPathRef } from "../../hooks/useSyncedProjectPathRef";
import { useDocumentTheme, useInterfaceThemeSync } from "../../hooks/useDocumentTheme";
import { motion } from "motion/react";
import { isWorkstationReadOnly } from "../../remote/workstationConnection";
import { getPathForFile, showItemInFolder, simpleInterfaceAgents } from "../../ipc";
import { EditorArea } from "../EditorArea";
import { Explorer } from "../Explorer";
import type {
  SimpleInterfaceAgentEvent,
  SimpleInterfaceAgentStartResponse,
} from "../../../electron/ipc/registry";
import {
  simpleInterfaceClient,
  type SimpleAppStatus,
} from "./simpleInterfaceClient";
import { simplePreviewTarget } from "../../../shared/simplePreview";
import { isSimpleInterfaceProblemKind, type SimpleInterfaceProblemKind } from "../../../shared/simpleInterfaceProblem";

type Props = {
  /** JSON [workspace, Primary thread or null], never inferred from a window. */
  primaryKey?: string;
  /** Messages from generated interface code enter the active conversation. */
  onMessage?: (message: string, source?: string) => Promise<void> | void;
  /** Optional explicit project path when hosted as an artifact in Advanced Mode. */
  projectPath?: string;
};

type BridgeRequest = {
  protocol?: unknown;
  type?: unknown;
  id?: unknown;
  message?: unknown;
  value?: unknown;
  view?: unknown;
  path?: unknown;
  text?: unknown;
  files?: unknown;
  point?: unknown;
  key?: unknown;
  expected?: unknown;
  token?: unknown;
  captureId?: unknown;
  answerSdp?: unknown;
};

type HostView = {
  id: string;
  kind: "file" | "folder";
  requestedPath: string;
  path: string | null;
  rect: { x: number; y: number; width: number; height: number };
  error?: string;
};

const PROTOCOL = "interpreter-interface-v1";
/**
 * A mounted interface reports ready through the bridge once its document has
 * rendered. A frame whose first load failed or stalled never does, and nothing
 * else would replace it while its URL is unchanged, so remount it.
 */
const FRAME_READY_TIMEOUT_MS = 20_000;
const MAX_FRAME_RELOADS = 2;

const RECOVERY_ADVICE: Record<SimpleInterfaceProblemKind, string> = {
  'project-code': "Fix the interface project's code; Next.js will refresh it automatically.",
  'bundled-runtime-missing': 'Reinstall or update Interpreter to restore the bundled interface runtime.',
  'bundled-runtime-incompatible': 'Install an Interpreter build for this computer and its operating system.',
  'dependency-install': 'Check the project dependencies, then try starting the interface again.',
  'project-start': 'The interface could not load. Check the project setup and try again.',
};

function adviceForStatus(status: SimpleAppStatus): string {
  const kind = isSimpleInterfaceProblemKind(status.problemKind)
    ? status.problemKind : 'project-start';
  return RECOVERY_ADVICE[kind];
}

/** A moving/resizing generated viewer must not recreate its live file tree. */
const SimpleFolderHostView = memo(function SimpleFolderHostView({
  viewId,
  rootPath,
  postHostEvent,
}: {
  viewId: string;
  rootPath: string;
  postHostEvent: (name: string, detail: unknown) => void;
}) {
  const onFileOpen = useCallback((path: string) => {
    postHostEvent(`file-open:${viewId}`, { path });
  }, [postHostEvent, viewId]);
  return <Explorer rootPath={rootPath} compactMode onFileOpen={onFileOpen} />;
});

function pathIsWithin(root: string, candidate: string): boolean {
  const normalize = (value: string) => {
    const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
    return /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized;
  };
  const normalizedRoot = normalize(root);
  const normalizedCandidate = normalize(candidate);
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}/`);
}

export function SimpleInterface(props: Props) {
  // A change of workspace or Primary retires the entire bridge, even when
  // the new project happens to reuse the previous local runtime URL.
  return <Canvas key={JSON.stringify([props.primaryKey, props.projectPath])} {...props} />;
}

function withThemeQuery(url: string, theme: "light" | "dark"): string {
  try {
    const parsed = new URL(url, window.location.origin);
    parsed.searchParams.set("theme", theme);
    return parsed.toString();
  } catch {
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}theme=${theme}`;
  }
}

function Canvas({ onMessage, projectPath, primaryKey }: Props) {
  const hostTheme = useDocumentTheme();
  const initialThemeRef = useRef(hostTheme);
  const [status, setStatus] = useState<SimpleAppStatus | null>(null);
  const [runtimeUrl, setRuntimeUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [requestProblem, setRequestProblem] = useState<SimpleInterfaceProblemKind | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const selectionEpoch = useRef(0);
  const binding = useRef<SimpleAppStatus["primaryFrame"]>(undefined);
  const [frameEpoch, setFrameEpoch] = useState(0);
  const revisionRef = useRef<string | null>(null);
  const runtimeUrlRef = useRef<string | null>(null);
  const assetRevisionRef = useRef<number | null>(null);
  const uiSnapshotRequestsRef = useRef(new Map<string, (value: Record<string, unknown>) => void>());
  const inFlightRef = useRef(false);
  const [hostViews, setHostViews] = useState<Record<string, HostView>>({});
  const authorizedDropRootsRef = useRef<Set<string>>(new Set());
  const projectPathRef = useRef<string | null>(projectPath ?? null);
  const [frameLoad, setFrameLoad] = useState({ url: null as string | null, attempt: 0 });
  const frameReadyRef = useRef(false);

  useSyncedProjectPathRef(projectPath, projectPathRef);
  useInterfaceThemeSync(iframeRef, hostTheme);

  const postHostEvent = useCallback((name: string, detail: unknown) => {
    iframeRef.current?.contentWindow?.postMessage({ protocol: PROTOCOL, type: "host-event", name, detail }, "*");
  }, []);

  const rememberIframe = useCallback((node: HTMLIFrameElement | null) => {
    iframeRef.current = node;
    binding.current = node ? status?.primaryFrame : undefined;
  }, [status?.primaryFrame]);

  const captureUiState = useCallback(async (): Promise<void> => {
    const frame = iframeRef.current?.contentWindow;
    const owner = binding.current;
    if (!frame || isWorkstationReadOnly()) return;
    const token = `snapshot-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const snapshot = await new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = window.setTimeout(() => {
        uiSnapshotRequestsRef.current.delete(token);
        resolve(null);
      }, 500);
      uiSnapshotRequestsRef.current.set(token, (value) => {
        window.clearTimeout(timer);
        uiSnapshotRequestsRef.current.delete(token);
        resolve(value);
      });
      frame.postMessage({ protocol: PROTOCOL, type: "host-event", name: "capture-ui-state", detail: { token } }, "*");
    });
    if (!snapshot || iframeRef.current?.contentWindow !== frame) return;
    if (primaryKey !== undefined) {
      if (owner) await simpleInterfaceClient.primaryState(owner, { type: "ui-state-set", value: snapshot });
      return;
    }
    await simpleInterfaceClient.setAppUiState(snapshot, projectPath);
  }, [projectPath, primaryKey]);

  useEffect(() => {
    if (primaryKey !== undefined) return;
    if (projectPath) {
      projectPathRef.current = projectPath;
      return;
    }
    const refreshProjectPath = () => void simpleInterfaceClient.projects().then(({ active }) => {
      projectPathRef.current = active.path;
    }).catch(() => {
      projectPathRef.current = null;
    });
    refreshProjectPath();
    window.addEventListener("simple-project:changed", refreshProjectPath);
    return () => window.removeEventListener("simple-project:changed", refreshProjectPath);
  }, [projectPath, primaryKey]);

  useEffect(() => {
    try {
      return simpleInterfaceAgents.onEvent(({ runId, event }: SimpleInterfaceAgentEvent) => {
        postHostEvent(`agent-run:${runId}`, event);
      });
    } catch {
      return undefined;
    }
  }, [postHostEvent]);

  const refresh = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const epoch = selectionEpoch.current;
      const next = await simpleInterfaceClient.refresh(projectPath, primaryKey);
      if (epoch !== selectionEpoch.current) return;
      if (primaryKey !== undefined && (next.primaryFrame?.key !== primaryKey ||
        !next.primaryFrame.path || next.primaryFrame.revision !== next.revision)) {
        throw new Error("Primary changed");
      }
      const resolvedRuntimeUrl =
        next.ready && next.runtimeUrl
          ? await simpleInterfaceClient.appUrl(next.runtimeUrl)
          : null;
      // A paired device's preview URL carries a ticket that is renewed on
      // every status read. Keep the mounted frame while its target is unchanged.
      const nextRuntimeUrl =
        resolvedRuntimeUrl
        && simplePreviewTarget(resolvedRuntimeUrl) === simplePreviewTarget(runtimeUrlRef.current)
          ? runtimeUrlRef.current
          : resolvedRuntimeUrl;
      if (epoch !== selectionEpoch.current) return;
      // An old Primary already lost its right to save a presentation snapshot.
      if (primaryKey === undefined && revisionRef.current && next.revision && revisionRef.current !== next.revision) {
        await captureUiState();
      }
      if (epoch !== selectionEpoch.current) return;
      if (next.primaryFrame) projectPathRef.current = next.primaryFrame.path;
      if (revisionRef.current === next.revision
        && assetRevisionRef.current !== null
        && typeof next.assetRevision === "number"
        && next.assetRevision !== assetRevisionRef.current) {
        postHostEvent("project-assets-changed", { revision: next.assetRevision });
      }
      revisionRef.current = next.revision || null;
      assetRevisionRef.current = next.assetRevision ?? null;
      // Reset mounts before exposing the new iframe. A passive effect after
      // render can erase registrations sent by an iframe that loads promptly.
      if (runtimeUrlRef.current !== nextRuntimeUrl) {
        runtimeUrlRef.current = nextRuntimeUrl;
        setHostViews({});
      }
      setStatus((previous) =>
        previous?.revision === next.revision &&
        previous?.primaryFrame?.path === next.primaryFrame?.path &&
        previous?.diagnostic === next.diagnostic &&
        previous?.problemKind === next.problemKind &&
        previous?.sourceRevision === next.sourceRevision &&
        previous?.assetRevision === next.assetRevision &&
        previous?.ready === next.ready &&
        previous?.runtimeUrl === next.runtimeUrl
          ? previous
          : next,
      );
      setRuntimeUrl(nextRuntimeUrl);
      setError(null);
      setRequestProblem(null);
    } catch (failure) {
      if (primaryKey !== undefined) {
        binding.current = undefined;
        setStatus(null);
        setRuntimeUrl(null);
        runtimeUrlRef.current = null;
        setHostViews({});
      }
      setError('client');
      const kind = failure && typeof failure === 'object' && 'problemKind' in failure
        ? failure.problemKind : null;
      setRequestProblem(isSimpleInterfaceProblemKind(kind) ? kind : null);
    } finally {
      inFlightRef.current = false;
    }
  }, [captureUiState, postHostEvent, projectPath, primaryKey]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      void refresh();
    }, 900);
    if (projectPath) {
      return () => {
        window.clearInterval(timer);
      };
    }
    const onProjectChanged = () => {
      setFrameEpoch(++selectionEpoch.current);
      setFrameLoad({ url: null, attempt: 0 });
      binding.current = undefined;
      iframeRef.current = null;
      authorizedDropRootsRef.current.clear();
      revisionRef.current = null;
      assetRevisionRef.current = null;
      runtimeUrlRef.current = null;
      setHostViews({});
      setStatus(null);
      setError(null);
      setRequestProblem(null);
      setRuntimeUrl(null);
      void refresh();
    };
    window.addEventListener("simple-project:changed", onProjectChanged);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("simple-project:changed", onProjectChanged);
    };
  }, [projectPath, refresh]);

  useEffect(() => {
    const respond = (
      source: Window,
      id: string,
      ok: boolean,
      value?: unknown,
      responseError?: string,
    ) => {
      if (source !== iframeRef.current?.contentWindow) return;
      source.postMessage(
        {
          protocol: PROTOCOL,
          type: "response",
          id,
          ok,
          value,
          error: responseError,
        },
        "*",
      );
    };
    const onBridgeMessage = (event: MessageEvent<BridgeRequest>) => {
      if (!event.source || event.source !== iframeRef.current?.contentWindow) return;
      const request = event.data;
      if (
        !request ||
        request.protocol !== PROTOCOL ||
        typeof request.type !== "string"
      )
        return;
      const source = event.source as Window;
      if (request.type === "ready") {
        frameReadyRef.current = true;
        return;
      }
      if (request.type === "interaction") {
        window.dispatchEvent(new CustomEvent("simple-interface:interaction"));
        return;
      }
      if (request.type === "ui-state-snapshot" && typeof request.token === "string") {
        if (request.value && typeof request.value === "object" && !Array.isArray(request.value)) {
          uiSnapshotRequestsRef.current.get(request.token)?.(request.value as Record<string, unknown>);
        }
        return;
      }
      if (request.type === "runtime-error") {
        const message = String(
          request.message ?? "Interface runtime error",
        ).slice(0, 4000);
        setError('project-runtime');
        void simpleInterfaceClient.runtimeError(message, projectPath).catch(() => {});
        return;
      }
      if (request.type === "tab-captures-list" && typeof request.id === "string") {
        void simpleInterfaceClient.tabCaptures()
          .then((value) => respond(source, request.id as string, true, value.captures))
          .catch((failure) => respond(source, request.id as string, false, undefined, failure instanceof Error ? failure.message : 'Tab capture is unavailable.'));
        return;
      }
      if (request.type === "tab-capture-answer" && typeof request.id === "string") {
        if (typeof request.captureId !== "string" || typeof request.answerSdp !== "string") {
          respond(source, request.id, false, undefined, 'Invalid tab-capture answer.');
          return;
        }
        void simpleInterfaceClient.answerTabCapture(request.captureId, request.answerSdp)
          .then((value) => respond(source, request.id as string, true, value))
          .catch((failure) => respond(source, request.id as string, false, undefined, failure instanceof Error ? failure.message : 'Tab capture is unavailable.'));
        return;
      }
      if (request.type === "tab-capture-stop" && typeof request.id === "string") {
        if (typeof request.captureId !== "string") {
          respond(source, request.id, false, undefined, 'Invalid tab capture.');
          return;
        }
        void simpleInterfaceClient.stopTabCapture(request.captureId)
          .then((value) => respond(source, request.id as string, true, value))
          .catch((failure) => respond(source, request.id as string, false, undefined, failure instanceof Error ? failure.message : 'Tab capture is unavailable.'));
        return;
      }
      if (request.type === "selection") {
        const text = typeof request.text === "string" ? request.text.trim().slice(0, 10_240) : "";
        window.dispatchEvent(new CustomEvent("selection:changed", {
          detail: text ? { type: "text", text, source: typeof request.path === "string" && request.path ? { type: "file", path: request.path } : { type: "unknown" } } : null,
        }));
        return;
      }
      if (request.type === "files-dropped") {
        const files = Array.isArray(request.files) ? request.files.filter((file): file is File => file instanceof File) : [];
        const descriptors = files.map((file) => ({ file, path: getPathForFile(file) })).filter((item): item is { file: File; path: string } => Boolean(item.path));
        descriptors.forEach(({ path }) => authorizedDropRootsRef.current.add(path));
        postHostEvent("files-dropped", {
          files: descriptors.map(({ file, path }) => ({ name: file.name, type: file.type, size: file.size, path })),
          point: request.point,
        });
        return;
      }
      if (request.type === "file-reveal" && typeof request.id === "string") {
        const requestedPath = typeof request.path === "string" ? request.path : "";
        const allowedDropPath = [...authorizedDropRootsRef.current].find((root) => pathIsWithin(root, requestedPath));
        const source = event.source as Window;
        if (!requestedPath) {
          respond(source, request.id, false, undefined, "A file path is required.");
          return;
        }
        void (allowedDropPath
          ? Promise.resolve({ path: requestedPath })
          : (projectPath
              ? simpleInterfaceClient.resolvePath(requestedPath, projectPath)
              : simpleInterfaceClient.resolvePath(requestedPath))
        ).then(async (resolved) => {
          await showItemInFolder(resolved.path);
          respond(source, request.id as string, true, { revealed: true });
        }).catch((failure) => respond(
          source,
          request.id as string,
          false,
          undefined,
          failure instanceof Error ? failure.message : "Could not reveal this file.",
        ));
        return;
      }
      if (request.type === "host-view-unregister" && typeof request.id === "string") {
        setHostViews((current) => {
          const next = { ...current }; delete next[request.id as string]; return next;
        });
        return;
      }
      if (request.type === "host-view-register") {
        const view = request.view as { id?: unknown; kind?: unknown; path?: unknown; rect?: Record<string, unknown> } | undefined;
        if (!view || typeof view.id !== "string" || (view.kind !== "file" && view.kind !== "folder") || typeof view.path !== "string") return;
        const numeric = (key: "x" | "y" | "width" | "height") => Number(view.rect?.[key]);
        const rect = { x: numeric("x"), y: numeric("y"), width: numeric("width"), height: numeric("height") };
        if (!Object.values(rect).every(Number.isFinite) || rect.width < 20 || rect.height < 20) return;
        const requestedPath = view.path;
        const allowedDropPath = [...authorizedDropRootsRef.current].find((root) => pathIsWithin(root, requestedPath));
        setHostViews((current) => ({ ...current, [view.id as string]: { id: view.id as string, kind: view.kind as "file" | "folder", requestedPath, path: allowedDropPath ? requestedPath : current[view.id as string]?.path ?? null, rect } }));
        if (!allowedDropPath) {
          const resolvePromise = projectPath
            ? simpleInterfaceClient.resolvePath(requestedPath, projectPath)
            : simpleInterfaceClient.resolvePath(requestedPath);
          void resolvePromise.then((resolved) => {
            setHostViews((current) => current[view.id as string]
              ? { ...current, [view.id as string]: { ...current[view.id as string], path: resolved.path, kind: resolved.directory ? "folder" : "file", error: undefined } }
              : current);
          }).catch((failure) => {
            setHostViews((current) => current[view.id as string]
              ? { ...current, [view.id as string]: { ...current[view.id as string], error: failure instanceof Error ? failure.message : "Could not open this path." } }
              : current);
          });
        }
        return;
      }
      if (typeof request.id !== "string") return;
      const requestId = request.id;
      if (request.type === "run-agent") {
        const value = request.value as { runId?: unknown; message?: unknown; system?: unknown; timeoutMs?: unknown } | undefined;
        if (isWorkstationReadOnly() || !value || typeof value.runId !== "string" || typeof value.message !== "string") {
          respond(source, requestId, false, undefined, "This interface cannot start that focused agent.");
          return;
        }
        void simpleInterfaceAgents.start({
          runId: value.runId.slice(0, 120),
          message: value.message.slice(0, 24_000),
          system: typeof value.system === "string" ? value.system.slice(0, 24_000) : undefined,
          timeoutMs: typeof value.timeoutMs === "number" ? value.timeoutMs : undefined,
        }).then((response: SimpleInterfaceAgentStartResponse) => {
          if (response.success) respond(source, requestId, true, response.result);
          else respond(source, requestId, false, undefined, response.error ?? "Focused agent failed.");
        }).catch((failure: unknown) => respond(source, requestId, false, undefined, failure instanceof Error ? failure.message : "Focused agent failed."));
        return;
      }
      if (request.type === "send-message") {
        const message =
          typeof request.message === "string" ? request.message.trim() : "";
        if (
          !message ||
          message.length > 6000 ||
          !onMessage ||
          isWorkstationReadOnly()
        ) {
          respond(
            source,
            requestId,
            false,
            undefined,
            "This interface cannot send that message.",
          );
          return;
        }
        const messageSource = projectPathRef.current
          ? `interface ${projectPathRef.current}`
          : "the active interface";
        void Promise.resolve(onMessage(message, messageSource))
          .then(() => respond(source, requestId, true, { delivered: true }))
          .catch((failure) =>
            respond(
              source,
              requestId,
              false,
              undefined,
              failure instanceof Error
                ? failure.message
                : "Message delivery failed.",
            ),
          );
        return;
      }
      if (primaryKey !== undefined && ["state-get", "state-set", "state-update", "ui-state-get", "ui-state-set"].includes(request.type)) {
        const owner = binding.current;
        if (!owner || owner.key !== primaryKey) return;
        const { type, key, value, expected } = request;
        void simpleInterfaceClient.primaryState(owner, { type, key, value, expected })
          .then(result => respond(source, requestId, true, result))
          .catch(() => respond(source, requestId, false, undefined, "Primary state unavailable."));
        return;
      }
      if (request.type === "state-get") {
        void simpleInterfaceClient
          .appState(projectPath)
          .then((value) => respond(source, requestId, true, value))
          .catch((failure) =>
            respond(
              source,
              requestId,
              false,
              undefined,
              failure instanceof Error ? failure.message : "State read failed.",
            ),
          );
        return;
      }
      if (request.type === "state-set") {
        if (
          !request.value ||
          typeof request.value !== "object" ||
          Array.isArray(request.value) ||
          isWorkstationReadOnly()
        ) {
          respond(
            source,
            requestId,
            false,
            undefined,
            "Interface state must be an object.",
          );
          return;
        }
        void simpleInterfaceClient
          .setAppState(request.value as Record<string, unknown>, projectPath, request.expected)
          .then((value) => respond(source, requestId, true, value))
          .catch((failure) =>
            respond(
              source,
              requestId,
              false,
              undefined,
              failure instanceof Error
                ? failure.message
                : "State write failed.",
            ),
          );
        return;
      }
      if (request.type === "state-update") {
        if (typeof request.key !== "string" || !request.key.trim() || isWorkstationReadOnly()) {
          respond(source, requestId, false, undefined, "Interface state key must be a non-empty string.");
          return;
        }
        void (request.expected !== undefined
          ? simpleInterfaceClient.updateAppState(request.key, request.value, projectPath, request.expected)
          : projectPath
          ? simpleInterfaceClient.updateAppState(request.key, request.value, projectPath)
          : simpleInterfaceClient.updateAppState(request.key, request.value))
          .then((value) => respond(source, requestId, true, value))
          .catch((failure) => respond(source, requestId, false, undefined, failure instanceof Error ? failure.message : "State update failed."));
        return;
      }
      if (request.type === "ui-state-get") {
        void simpleInterfaceClient.appUiState(projectPath)
          .then((value) => respond(source, requestId, true, value))
          .catch((failure) => respond(source, requestId, false, undefined, failure instanceof Error ? failure.message : "UI state read failed."));
        return;
      }
      if (request.type === "ui-state-set") {
        if (!request.value || typeof request.value !== "object" || Array.isArray(request.value) || isWorkstationReadOnly()) {
          respond(source, requestId, false, undefined, "Interface UI state must be an object.");
          return;
        }
        void simpleInterfaceClient.setAppUiState(request.value as Record<string, unknown>, projectPath)
          .then((value) => respond(source, requestId, true, value))
          .catch((failure) => respond(source, requestId, false, undefined, failure instanceof Error ? failure.message : "UI state write failed."));
      }
    };
    window.addEventListener("message", onBridgeMessage);
    return () => window.removeEventListener("message", onBridgeMessage);
  }, [onMessage, postHostEvent, projectPath, primaryKey]);

  const frameShown = Boolean(status?.ready && status.revision && runtimeUrl);
  const frameAttempt = frameLoad.url === runtimeUrl ? frameLoad.attempt : 0;
  useEffect(() => {
    if (!frameShown) return;
    frameReadyRef.current = false;
    if (frameAttempt >= MAX_FRAME_RELOADS) return;
    const timer = window.setTimeout(() => {
      if (frameReadyRef.current) return;
      console.warn(`[SimpleInterface] interface frame did not report ready within ${FRAME_READY_TIMEOUT_MS}ms; reloading (attempt ${frameAttempt + 1} of ${MAX_FRAME_RELOADS})`);
      setFrameLoad({ url: runtimeUrl, attempt: frameAttempt + 1 });
    }, FRAME_READY_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [frameShown, runtimeUrl, frameAttempt, frameEpoch]);

  return (
    <main
      aria-label="Interpreter interface"
      className="absolute inset-0 overflow-hidden bg-background text-foreground"
    >
      {frameShown && runtimeUrl ? (
        <motion.div
          key={JSON.stringify([frameEpoch, runtimeUrl, frameAttempt, status?.primaryFrame])}
          className="absolute inset-0"
          initial={{ opacity: 0, scale: 0.998, filter: "blur(3px)" }}
          animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
          transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
        >
          <iframe
            ref={rememberIframe}
            onLoad={() => {
              iframeRef.current?.contentWindow?.postMessage(
                { protocol: PROTOCOL, type: "host-theme-changed", theme: hostTheme },
                "*",
              );
              if (typeof assetRevisionRef.current === "number") {
                postHostEvent("project-assets-changed", { revision: assetRevisionRef.current });
              }
            }}
            data-simple-interface-frame
            title="Interpreter interface"
            src={withThemeQuery(runtimeUrl, initialThemeRef.current)}
            // React onSubmit requires allow-forms. The runtime document CSP
            // confines native form navigation to its GET-only app document.
            sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals"
            onFocus={() => window.dispatchEvent(new CustomEvent("simple-interface:interaction"))}
            className="absolute inset-0 size-full border-0 bg-transparent"
          />
        </motion.div>
      ) : (
        <div className="grid size-full place-items-center px-6 pb-32 text-ui-sm text-muted-foreground">
          {status?.diagnostic && !error
            ? adviceForStatus(status)
            : "Starting your interface project…"}
        </div>
      )}
      {Object.values(hostViews).map((view) => (
        <div
          key={view.id}
          data-simple-host-view={view.kind}
          className="absolute z-10 overflow-hidden rounded-[18px] border border-foreground/10 bg-background shadow-sm"
          style={{ left: view.rect.x, top: view.rect.y, width: view.rect.width, height: view.rect.height }}
          onPointerDown={() => window.dispatchEvent(new CustomEvent("simple-interface:interaction"))}
        >
          {view.path && view.kind === "file" ? (
            <EditorArea filePath={view.path} />
          ) : view.path && view.kind === "folder" ? (
            <SimpleFolderHostView viewId={view.id} rootPath={view.path} postHostEvent={postHostEvent} />
          ) : (
            <div className="grid size-full place-items-center px-4 text-center text-xs text-muted-foreground">
              {view.error ?? "Opening…"}
            </div>
          )}
        </div>
      ))}
      {(status?.diagnostic || error) && (
        <div
          role="status"
          className="pointer-events-none absolute left-1/2 top-5 z-20 max-w-[min(760px,calc(100%-2rem))] -translate-x-1/2 rounded-full border border-foreground/10 bg-background/90 px-4 py-2 text-xs text-muted-foreground shadow-sm backdrop-blur-xl"
        >
          {error === 'project-runtime'
            ? RECOVERY_ADVICE['project-code']
            : error
              ? requestProblem
                ? RECOVERY_ADVICE[requestProblem]
                : 'Could not check the interface project. Check the connection and try again.'
              : status
                ? adviceForStatus(status)
                : 'Could not check the interface project. Check the connection and try again.'}
        </div>
      )}
    </main>
  );
}
