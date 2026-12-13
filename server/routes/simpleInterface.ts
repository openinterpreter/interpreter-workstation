import { Router, type Request } from "express";
import { DESKTOP_BRIDGE } from '../desktopBridge';
import { agentTabManager } from "../agentTabManager";
import { getServerLocalOrigin } from "../utils/serverPort";
import {
  createSimplePreviewTicket,
  resolveSimplePreviewRuntimeUrl,
  withSimplePreviewTicket,
} from "../utils/simplePreviewProxy";
import { getPreviewSigningKey } from "../deviceConnections/previewSigningKey";
import { previewSubjectForRequest } from "../deviceConnections/previewSubjects";
import type { SimpleAppStatus } from "../handlers/simpleApp";
import { classifySimpleProjectStartError } from "../../shared/simpleInterfaceProblem";
import { getCurrentWindowSessionKey, getWindowSessionByKey } from "../utils/windowSessions";
import { answerBrowserTabCapture, listBrowserTabCaptures, stopBrowserTabCapture } from "../utils/browserExtensionRelay";
import { createSimpleInterfaceWebClipsRouter } from "./simpleInterfaceWebClips";
import { readSimpleInterfaceAsset } from "../handlers/simpleAssets";
import {
  primaryFrameState,
  readSimpleAppUiState,
  readSimpleAppState,
  recordSimpleAppRuntimeError,
  resolveSimpleAppFile,
  updateSimpleAppState,
  writeSimpleAppState,
  writeSimpleAppUiState,
} from "../handlers/simpleApp";
import {
  primaryCanvasStatus,
  promoteSimpleProjectApp,
  readSimpleProjectAppStatus,
} from "../handlers/simpleProjectRuntime";
import {
  createSimpleProject,
  createWorkspaceInterfaceProject,
  getActiveSimpleProject,
  listSimpleProjects,
  listWorkspaceInterfaceProjects,
  openSimpleProject,
  resolveSimpleProjectByPath,
} from "../simpleProjects";
import { getCurrentWorkspace } from "../utils/workspace";
import path from "node:path";
import {
  clearSimplePresentation,
  readSimplePresentation,
} from "../simplePresentation";

const router = Router();

async function canUseTabCapture(req: { header(name: string): string | undefined; query?: Record<string, unknown> }): Promise<boolean> {
  const token = req.header('X-Interpreter-Caller-Token');
  if (token) {
    const binding = agentTabManager.getBindingForCallerToken(token);
    if (!binding?.agentId.startsWith('simple-project:')) return false;
    return binding.workspacePath === (await getActiveSimpleProject()).path;
  }
  const queryWindowKey = typeof req.query?.windowSessionKey === 'string'
    ? req.query.windowSessionKey.trim()
    : '';
  if (queryWindowKey && getWindowSessionByKey(queryWindowKey)) {
    return true;
  }
  const sessionKey = getCurrentWindowSessionKey();
  return Boolean(sessionKey && getWindowSessionByKey(sessionKey));
}

router.use('/app/webclips', createSimpleInterfaceWebClipsRouter(canUseTabCapture));

router.get('/app/tab-captures', async (req, res) => {
  if (!await canUseTabCapture(req)) return res.status(403).json({ error: 'Interpreter project access required.' });
  try {
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ captures: await listBrowserTabCaptures() });
  } catch (error) {
    return res.status(503).json({ error: error instanceof Error ? error.message : 'Tab capture is unavailable.' });
  }
});

router.post('/app/tab-captures/:captureId/answer', async (req, res) => {
  if (!await canUseTabCapture(req)) return res.status(403).json({ error: 'Interpreter project access required.' });
  const answerSdp = req.body?.answerSdp;
  if (typeof answerSdp !== 'string' || answerSdp.length < 20 || answerSdp.length > 200_000) {
    return res.status(400).json({ error: 'Invalid tab-capture answer.' });
  }
  try {
    const success = await answerBrowserTabCapture(req.params.captureId, answerSdp);
    return success ? res.json({ success: true }) : res.status(404).json({ error: 'Tab capture not found.' });
  } catch (error) {
    return res.status(503).json({ error: error instanceof Error ? error.message : 'Tab capture is unavailable.' });
  }
});

router.post('/app/tab-captures/:captureId/stop', async (req, res) => {
  if (!await canUseTabCapture(req)) return res.status(403).json({ error: 'Interpreter project access required.' });
  try {
    const success = await stopBrowserTabCapture(req.params.captureId);
    return success ? res.json({ success: true }) : res.status(404).json({ error: 'Tab capture not found.' });
  } catch (error) {
    return res.status(503).json({ error: error instanceof Error ? error.message : 'Tab capture is unavailable.' });
  }
});

async function refreshDesktopMenu(): Promise<void> {
  if (!process.versions.electron) return;
  const { buildApplicationMenu } = await import("../../electron/menu");
  await buildApplicationMenu();
}

function errorResponse(error: unknown): { status: number; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  const status =
    (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? 404
      : /invalid|outdated|not present|exceeds|must be|not allowed|full/i.test(
            message,
          )
        ? 400
        : 500;
  return { status, message };
}

/**
 * A browser on another device loads the preview through its public origin.
 * That URL carries a short-lived, single-use ticket for the preview origin,
 * issued only to a paired device (through the device gateway) or to an
 * authenticated password session. Any other request gets no preview URL.
 */
async function forRenderer(req: Request, status: SimpleAppStatus): Promise<SimpleAppStatus> {
  const runtimeUrl = resolveSimplePreviewRuntimeUrl(status.runtimeUrl, {
    host: req.headers.host,
    forwardedHost: req.header("x-forwarded-host"),
  });
  if (!runtimeUrl || runtimeUrl === status.runtimeUrl) return { ...status, runtimeUrl };
  const subject = previewSubjectForRequest(req);
  if (!subject) return { ...status, runtimeUrl: null };
  const ticket = createSimplePreviewTicket(subject, await getPreviewSigningKey());
  return { ...status, runtimeUrl: withSimplePreviewTicket(runtimeUrl, ticket) };
}

function optionalProjectPath(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

router.get("/", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const explicitProjectPath = optionalProjectPath(req.query.projectPath);
    const status = req.query.primaryKey === undefined
      ? await readSimpleProjectAppStatus(explicitProjectPath)
      : await primaryCanvasStatus(req.query.primaryKey);
    res.json(await forRenderer(req, status));
  } catch (error) {
    const { status } = errorResponse(error);
    res.status(status).json({ error: 'The interface project could not be checked.', problemKind: classifySimpleProjectStartError(error) });
  }
});

router.post("/promote", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const explicitProjectPath = optionalProjectPath(req.body?.projectPath ?? req.query.projectPath);
    // The project server calls back over loopback regardless of how this
    // request reached the sidecar.
    const status = req.body?.primaryKey === undefined
      ? await promoteSimpleProjectApp(getServerLocalOrigin(), explicitProjectPath)
      : await primaryCanvasStatus(req.body.primaryKey, getServerLocalOrigin());
    res.json(await forRenderer(req, status));
  } catch (error) {
    const { status } = errorResponse(error);
    res.status(status).json({ error: 'The interface project could not be started.', problemKind: classifySimpleProjectStartError(error) });
  }
});

router.get("/workspace-interfaces", (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const workspace = optionalProjectPath(req.query.workspacePath) ?? getCurrentWorkspace();
    if (!workspace) {
      return res.json({ interfaces: [] });
    }
    return res.json({ interfaces: listWorkspaceInterfaceProjects(workspace) });
  } catch (error) {
    const { status, message } = errorResponse(error);
    return res.status(status).json({ error: message });
  }
});

router.post("/workspace-interfaces/new", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const workspace = optionalProjectPath(req.body?.workspacePath) ?? getCurrentWorkspace();
    if (!workspace) {
      return res.status(400).json({ error: "No active workspace folder selected." });
    }
    const name = typeof req.body?.name === "string" ? req.body.name : undefined;
    const project = await createWorkspaceInterfaceProject(workspace, name);
    resolveSimpleProjectByPath(project.path);
    return res.status(201).json({
      project,
      appFile: path.join(project.path, "src", "App.jsx"),
      stylesFile: path.join(project.path, "src", "styles.css"),
      skillFile: path.join(project.path, ".interpreter", "skills", "interface-design", "SKILL.md"),
      agentsFile: path.join(project.path, "AGENTS.md"),
    });
  } catch (error) {
    const { status, message } = errorResponse(error);
    return res.status(status).json({ error: message });
  }
});

router.get("/projects", async (_req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await listSimpleProjects());
  } catch (error) {
    const { status, message } = errorResponse(error);
    res.status(status).json({ error: message });
  }
});

router.post("/projects/new", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const project = await createSimpleProject(req.body?.path, {
      activate: req.body?.activate !== false,
    });
    await refreshDesktopMenu();
    res.json(project);
  } catch (error) {
    const { status, message } = errorResponse(error);
    res.status(status).json({ error: message });
  }
});

router.post("/projects/open", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const project = await openSimpleProject(req.body?.path, {
      activate: req.body?.activate !== false,
    });
    await refreshDesktopMenu();
    res.json(project);
  } catch (error) {
    const { status, message } = errorResponse(error);
    res.status(status).json({ error: message });
  }
});

router.get("/presentation", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(readSimplePresentation());
});

router.post("/presentation/clear", (_req, res) => {
  clearSimplePresentation();
  res.json({ success: true });
});

router.get("/app/bridge.js", (_req, res) => {
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.send(DESKTOP_BRIDGE);
});

router.get("/app/primary-state", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const { frame, type } = req.query;
    if (typeof frame !== 'string' || (type !== 'state-get' && type !== 'ui-state-get')) {
      res.sendStatus(400);
      return;
    }
    res.json(await primaryFrameState(JSON.parse(frame), { type }));
  } catch {
    res.status(409).json({ error: 'Primary state unavailable.' });
  }
});

router.post("/app/primary-state", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    res.json(await primaryFrameState(req.body.frame, req.body.action));
  } catch {
    res.status(409).json({ error: 'Primary state unconfirmed.' });
  }
});

router.get("/app/state", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await readSimpleAppState(optionalProjectPath(req.query.projectPath)));
  } catch (error) {
    const { status, message } = errorResponse(error);
    res.status(status).json({ error: message });
  }
});

router.post("/app/state", async (req, res) => {
  try {
    const explicitProjectPath = optionalProjectPath(req.query.projectPath ?? req.body?.__projectPath);
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) && "__projectPath" in req.body
      ? (({ __projectPath: _unused, ...rest }) => rest)(req.body as Record<string, unknown>)
      : req.body;
    res.json(await writeSimpleAppState(body, explicitProjectPath));
  } catch (error) {
    const { status, message } = errorResponse(error);
    res.status(status).json({ error: message });
  }
});

router.post("/app/state/replace", async (req, res) => {
  try {
    if (!req.body?.expected || typeof req.body.expected !== "object" || Array.isArray(req.body.expected)) {
      res.status(400).json({ error: "Expected state required." });
      return;
    }
    res.json(await writeSimpleAppState(req.body.value, optionalProjectPath(req.query.projectPath), req.body.expected));
  } catch (error) {
    const { status, message } = errorResponse(error);
    res.status(status).json({ error: message });
  }
});

router.post("/app/state/update", async (req, res) => {
  try {
    res.json(await updateSimpleAppState(
      req.body?.key,
      req.body?.value,
      optionalProjectPath(req.body?.projectPath ?? req.query.projectPath),
      req.body?.expected,
    ));
  } catch (error) {
    const { status, message } = errorResponse(error);
    res.status(status).json({ error: message });
  }
});

router.get("/app/ui-state", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await readSimpleAppUiState(optionalProjectPath(req.query.projectPath)));
  } catch (error) {
    const { status, message } = errorResponse(error);
    res.status(status).json({ error: message });
  }
});

router.post("/app/ui-state", async (req, res) => {
  try {
    const explicitProjectPath = optionalProjectPath(req.query.projectPath ?? req.body?.__projectPath);
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) && "__projectPath" in req.body
      ? (({ __projectPath: _unused, ...rest }) => rest)(req.body as Record<string, unknown>)
      : req.body;
    res.json(await writeSimpleAppUiState(body, explicitProjectPath));
  } catch (error) {
    const { status, message } = errorResponse(error);
    res.status(status).json({ error: message });
  }
});

router.post("/app/resolve-path", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await resolveSimpleAppFile(
      req.body?.path,
      optionalProjectPath(req.body?.projectPath ?? req.query.projectPath),
    ));
  } catch (error) {
    const { status, message } = errorResponse(error);
    res.status(status).json({ error: message });
  }
});

router.post("/app/runtime-error", async (req, res) => {
  try {
    res.json(await recordSimpleAppRuntimeError(
      req.body?.message,
      optionalProjectPath(req.body?.projectPath ?? req.query.projectPath),
    ));
  } catch (error) {
    const { status, message } = errorResponse(error);
    res.status(status).json({ error: message });
  }
});

router.get("/assets/:name", async (req, res) => {
  try {
    const { bytes, mime } = await readSimpleInterfaceAsset(req.params.name);
    res.setHeader("Content-Type", mime);
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.send(bytes);
  } catch (error) {
    const { status, message } = errorResponse(error);
    res.status(status).json({ error: message });
  }
});

export default router;
