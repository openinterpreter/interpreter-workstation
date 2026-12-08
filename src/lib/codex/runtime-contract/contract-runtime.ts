import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  setConfigOverride,
  setInterpreterHomeDir,
  type AppConfig,
} from "../../../../server/configStore";
import { resolveOrInstallOixRuntime } from "../../../../server/utils/oixRuntime";
import {
  CodexAppServerClient,
  StdioJsonRpcTransport,
  type CodexRuntimeAccessSnapshot,
} from "../app-server-client";
import { buildProfileFromPreset, getCustomPreset, providerConfigToJsonValue } from "../profiles";
import {
  mcpServerEntryToToml,
  type AppServerNotification,
  type McpServerEntry,
  type ServerRequest,
} from "../protocol";
import {
  ScriptedLocalProvider,
  type CapturedRequest,
  type ScriptedRouteResponse,
} from "../test-fixtures/scripted-local-provider";
import { answeredCallIds, lastUserText, textResponse } from "./responses-stream";

/** Absolute path of the runtime binary under test. Unset: the suite skips. */
export const CONTRACT_RUNTIME_ENV = "INTERPRETER_CONTRACT_RUNTIME";
/** Where the machine-readable result (method -> pass/fail/skip) is written. */
export const CONTRACT_RESULT_ENV = "INTERPRETER_CONTRACT_RESULT";

export function contractRuntimePath(): string | null {
  const value = process.env[CONTRACT_RUNTIME_ENV]?.trim();
  return value ? value : null;
}

export const STUB_MODEL = "contract-model";
export const STUB_MCP_SERVER = "contract";
export const STUB_MCP_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "stub-mcp-server.mjs");

/** Raw JSON-RPC traffic seen on the transport before Workstation's own
 * validation, kept only to explain a failure ("sent but dropped" versus
 * "never sent"). Assertions use what the client delivers. */
export type RawMessage = { method?: string; id?: unknown; params?: unknown };

export type PendingServerRequest = { request: ServerRequest; respond: (result: unknown) => void };

/** One scripted model conversation, keyed by `[contract:<key>]` in the user
 * message. It sees the request body and the call ids already answered, so a
 * multi-step tool turn is a plain if/else. */
export type ModelScript = (body: unknown, answered: Set<string>) => string | ScriptedRouteResponse;

// Credentials, proxies, agent sockets and host settings must not reach the
// runtime under test.
const SCRUBBED_ENV = /(API_KEY|_KEY$|_KEY_ID$|TOKEN|SECRET|PASSWORD|CREDENTIAL|PROXY|^SSH_|^GPG_|^AWS_|^AZURE_|^GOOGLE_|^GCP_|^CLOUDSDK_|^OPENAI_|^ANTHROPIC_|^GH_|^GITHUB_|^INTERPRETER_(?!CONTRACT_)|^CODEX_|^OPEN_INTERPRETER_)/i;

/** Upper bounds for the waits below. Every check's own time limit is larger
 * than the sum of the waits it makes, so a slow runtime is recorded as a
 * failure of that check, never as an unrecorded one. */
export const WAIT_MS = { notification: 20_000, serverRequest: 20_000, turn: 30_000 } as const;

export type ContractApprovalPolicy = NonNullable<AppConfig["codexApprovalPolicy"]>;

/** Workstation's app config for the run. Mirrors the deterministic config the
 * existing local-provider integration tests use. */
export function contractAppConfig(approvalPolicy: ContractApprovalPolicy): AppConfig {
  return {
    agents: {},
    globalDisabledTools: [],
    codexApprovalPolicy: approvalPolicy,
    codexSandboxMode: "danger-full-access",
    codexNetworkAccess: false,
  };
}

const DEFAULT_ACCESS: CodexRuntimeAccessSnapshot = {
  sandboxMode: "danger-full-access",
  readAccessMode: "full-system",
  networkAccess: false,
  macosTempAccess: true,
  macosScreenshotAccess: false,
};

/** A ChatGPT-style login with placeholder tokens. The account backend is the
 * loopback stub, so these never leave the machine and authorize nothing. */
function placeholderChatGptAuth(): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = {
    "https://api.openai.com/auth": {
      chatgpt_plan_type: "plus",
      chatgpt_account_id: "contract-account",
      chatgpt_user_id: "contract-user",
    },
    email: "contract@example.invalid",
    exp: 4_102_444_800,
  };
  const token = `${encode({ alg: "none", typ: "JWT" })}.${encode(claims)}.placeholder`;
  return JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: token,
      access_token: token,
      refresh_token: "contract-placeholder",
      account_id: "contract-account",
    },
    last_refresh: new Date().toISOString(),
  });
}

/**
 * One runtime process under test, started exactly as Workstation starts it:
 * Workstation's StdioJsonRpcTransport (argv, environment, isolated home) and
 * CodexAppServerClient (initialize handshake, validation, request wrappers).
 * The binary is resolved by Workstation's own resolver from
 * INTERPRETER_OIX_PATH, which also exercises the `--version` and
 * `app-server --help` probe.
 *
 * Everything lives in a fresh temporary directory. The model provider, the
 * account backend and the MCP server are loopback or stdio stubs; no real
 * credential is present.
 */
export class ContractRuntime {
  readonly root: string;
  readonly codexHome: string;
  readonly appHome: string;
  readonly workspace: string;
  readonly provider = new ScriptedLocalProvider();
  readonly notifications: AppServerNotification[] = [];
  readonly raw: RawMessage[] = [];
  /** Outgoing request ids by method, to match the runtime's answers. */
  private readonly sentIds = new Map<string, string>();
  readonly serverRequests: PendingServerRequest[] = [];
  /** Scripted model conversations by key. */
  readonly scripts = new Map<string, ModelScript>();
  /** Answers a server request; return undefined to leave it pending. */
  serverRequestResponder: (request: ServerRequest) => unknown | undefined = () => undefined;
  /** Answers account-backend and other non-model requests to the stub. */
  backend: (request: CapturedRequest) => ScriptedRouteResponse | undefined = () => undefined;
  /** What Workstation's runtime-access settings report; tests may narrow it. */
  access: CodexRuntimeAccessSnapshot = { ...DEFAULT_ACCESS };

  baseUrl = "";
  modelProvider = "";
  runtimeVersion: string | null = null;
  transport!: StdioJsonRpcTransport;
  client!: CodexAppServerClient;

  constructor(
    readonly binaryPath: string,
    private readonly options: { chatGptAccount?: boolean; apiKey?: string } = {},
  ) {
    this.root = mkdtempSync(join(tmpdir(), "interpreter-runtime-contract-"));
    this.codexHome = join(this.root, "runtime-home");
    this.appHome = join(this.root, "app-home");
    this.workspace = join(this.root, "workspace");
    for (const dir of [this.codexHome, this.appHome, this.workspace]) {
      mkdirSync(dir, { recursive: true });
    }
  }

  async start(): Promise<void> {
    for (const key of Object.keys(process.env)) {
      if (SCRUBBED_ENV.test(key)) delete process.env[key];
    }
    process.env.HOME = join(this.root, "user-home");
    mkdirSync(process.env.HOME, { recursive: true });
    setInterpreterHomeDir(this.appHome);
    setConfigOverride(contractAppConfig("never"));

    this.provider.setScenario({
      name: "runtime-contract",
      modelsResponse: {
        object: "list",
        data: [{ id: STUB_MODEL, object: "model", created: 0, owned_by: "contract" }],
      },
      responseBehavior: { type: "error", httpStatus: 500, body: { error: "unscripted" } },
      route: (request) => this.route(request),
    });
    this.baseUrl = await this.provider.start();
    // The runtime reads these before it starts: the account backend is the
    // loopback stub, never a real service.
    writeFileSync(
      join(this.codexHome, "config.toml"),
      `chatgpt_base_url = "${this.baseUrl}/backend-api/"\n`,
    );
    if (this.options.chatGptAccount) {
      writeFileSync(join(this.codexHome, "auth.json"), placeholderChatGptAuth());
    }

    const binaryPath = this.binaryPath;
    this.transport = new StdioJsonRpcTransport(
      undefined,
      this.codexHome,
      async () => this.access,
      async () => {
        const resolution = await resolveOrInstallOixRuntime({
          env: { ...process.env, INTERPRETER_OIX_PATH: binaryPath },
          configureTerminalPath: false,
        });
        this.runtimeVersion = resolution.version;
        return resolution;
      },
    );
    this.transport.onMessage((line) => {
      try {
        this.raw.push(JSON.parse(line) as RawMessage);
      } catch {
        // not JSON-RPC
      }
    });
    const send = this.transport.send.bind(this.transport);
    this.transport.send = (message: string) => {
      try {
        const parsed = JSON.parse(message) as RawMessage;
        if (parsed.method && parsed.id !== undefined) this.sentIds.set(String(parsed.id), parsed.method);
      } catch {
        // not JSON
      }
      send(message);
    };
    this.client = new CodexAppServerClient(
      this.transport,
      this.options.apiKey ?? null,
      async () => this.access,
    );
    this.client.subscribe((notification) => this.notifications.push(notification));
    this.client.subscribeServerRequests((request, respond) => {
      const answer = this.serverRequestResponder(request);
      if (answer !== undefined) {
        respond(answer);
        return;
      }
      this.serverRequests.push({ request, respond });
    });
    await this.client.ensureConnected();
  }

  private route(request: CapturedRequest): ScriptedRouteResponse | undefined {
    const path = request.path.replace(/\?.*$/, "");
    if (!path.endsWith("/responses")) return this.backend(request);
    const key = /\[contract:([\w-]+)\]/.exec(lastUserText(request.body))?.[1];
    const script = key ? this.scripts.get(key) : undefined;
    // Unkeyed requests (titles, compaction summaries) get a plain answer.
    const result = script ? script(request.body, answeredCallIds(request.body)) : textResponse("ok");
    return typeof result === "string" ? { type: "sse", body: result } : result;
  }

  /** Provisions the stub as an app-managed provider through Workstation's own
   * profile code (profiles.ts buildProfileFromPreset/providerConfigToJsonValue). */
  async provisionStubProvider(): Promise<void> {
    const preset = getCustomPreset("openai-api");
    if (!preset) throw new Error("openai-api preset missing");
    const profile = buildProfileFromPreset(preset, {
      baseUrl: `${this.baseUrl}/v1`,
      apiKey: "contract-test-placeholder",
      wireApi: "responses",
      model: STUB_MODEL,
    });
    if (!profile.providerConfig || !profile.modelProvider) throw new Error("profile incomplete");
    this.modelProvider = profile.modelProvider;
    await this.client.configValueWrite(
      `model_providers.${this.modelProvider}`,
      providerConfigToJsonValue(profile.providerConfig),
    );
    await this.client.configValueWrite("web_search", "disabled");
  }

  /** Registers the stdio MCP stub the way Workstation mirrors app-managed MCP
   * servers (app-server-client.ts syncMcpServersFromConfigStore). */
  async registerStubMcpServer(): Promise<void> {
    const entry: McpServerEntry = {
      name: STUB_MCP_SERVER,
      config: {
        transport: "stdio",
        command: process.execPath,
        args: [STUB_MCP_SCRIPT],
        toolTimeoutSec: 3600,
        defaultToolsApprovalMode: "prompt",
      },
    } as McpServerEntry;
    await this.client.configValueWrite(`mcp_servers.${STUB_MCP_SERVER}`, mcpServerEntryToToml(entry));
  }

  async startThread(config: Record<string, unknown> | null = null): Promise<string> {
    return this.client.startThreadWithConfig(
      STUB_MODEL,
      this.modelProvider,
      null,
      this.workspace,
      config as never,
    );
  }

  /** Starts a scripted turn through Workstation's startTurn. */
  async startScriptedTurn(threadId: string, key: string, text = ""): Promise<{ id: string }> {
    return this.client.startTurn({
      threadId,
      message: `[contract:${key}] ${text}`.trim(),
      model: STUB_MODEL,
    });
  }

  setApprovalPolicy(policy: ContractApprovalPolicy): void {
    setConfigOverride(contractAppConfig(policy));
  }

  /** The runtime's most recent answer to `method`, for failure reasons. */
  lastResponseSummary(method: string): string {
    for (let index = this.raw.length - 1; index >= 0; index -= 1) {
      const message = this.raw[index] as RawMessage & { result?: unknown; error?: { code?: number; message?: string } };
      if (message.method || message.id === undefined) continue;
      if (this.sentIds.get(String(message.id)) !== method) continue;
      if (message.error) return `error ${message.error.code ?? ""}: ${message.error.message ?? ""}`.slice(0, 400);
      return `result ${JSON.stringify(message.result)}`.slice(0, 400);
    }
    return "no answer";
  }

  notificationsOf(method: string): AppServerNotification[] {
    return this.notifications.filter((n) => n.method === method);
  }

  rawOf(method: string): RawMessage[] {
    return this.raw.filter((m) => m.method === method);
  }

  /** Waits until a delivered notification of `method` satisfies `predicate`. */
  async waitForNotification(
    method: string,
    predicate: (params: any) => boolean = () => true,
    timeoutMs: number = WAIT_MS.notification,
  ): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.notifications.find((n) => n.method === method && predicate(n.params));
      if (found) return found.params;
      await sleep(25);
    }
    const rawMatches = this.rawOf(method).filter((m) => predicate(m.params)).length;
    const rawAll = this.rawOf(method).length;
    throw new Error(
      rawMatches > 0
        ? `${method}: sent by the runtime but dropped by Workstation's notification validation`
        : rawAll > 0
          ? `${method}: sent by the runtime, but not for the expected thread or turn within ${timeoutMs}ms`
          : `${method}: not sent by the runtime within ${timeoutMs}ms`,
    );
  }

  async waitForServerRequest(method: string, timeoutMs: number = WAIT_MS.serverRequest): Promise<PendingServerRequest> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const index = this.serverRequests.findIndex((entry) => entry.request.method === method);
      if (index >= 0) return this.serverRequests.splice(index, 1)[0]!;
      await sleep(25);
    }
    throw new Error(`${method}: server request not received within ${timeoutMs}ms`);
  }

  async waitForTurnCompleted(turnId: string, timeoutMs: number = WAIT_MS.turn): Promise<any> {
    return this.waitForNotification("turn/completed", (p) => p?.turn?.id === turnId, timeoutMs);
  }

  /** Safe after a failed or partial start; always removes the temporary root. */
  async stop(): Promise<void> {
    try {
      await this.transport?.stop();
    } catch {
      // the process may never have started
    }
    try {
      await this.provider.stop();
    } finally {
      // The next runtime's start() replaces the app config and home; resetting
      // them here could race a later group's setup.
      rmSync(this.root, { recursive: true, force: true });
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
