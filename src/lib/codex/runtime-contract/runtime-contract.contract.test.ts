/**
 * Runtime contract test: drives a runtime binary over the app-server protocol
 * through Workstation's own transport, client and service code, and checks
 * every app-server name Workstation depends on (contract-methods.ts).
 *
 * Opt-in. Set INTERPRETER_CONTRACT_RUNTIME to the binary under test; without
 * it every test is skipped. INTERPRETER_CONTRACT_RESULT names a JSON file that
 * receives method -> pass/fail/skip for comparing two builds. Run through
 * `pnpm run test:runtime-contract`, which also removes network access on Linux.
 *
 * Each check calls the same Workstation function the app calls, with the
 * request shape the app sends, and asserts the response fields the app reads.
 * Comments cite those call sites (file:line on the branch this suite was
 * written against). Model turns are scripted by a loopback stub; MCP is a
 * stdio stub; the account backend is the same loopback stub.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { setConfigOverride, setInterpreterHomeDir } from "../../../../server/configStore";
import { usageAllowance } from "../../../../server/utils/usageLimitResume";
import { createSupervisorGoal } from "../../../../server/utils/supervisorGoalCreate";
import { buildProviderMenuEntries } from "../../providers/interpreterProviderMenu";
import { mapNotificationToUiEvents } from "../event-mapper";
import { goalCasExpectedParams, type ThreadGoalRevision } from "../goal-revision";
import { McpService } from "../mcp-service";
import type { NativeTerminalStatusRequest } from "../native-terminal-status";
import { nativeTurnReceipt } from "../native-turn-receipt";
import { CodexService } from "../service";
import {
  CONTRACT_GROUPS,
  CONTRACT_METHODS,
  workstationDeclaredMethods,
  type ContractGroup,
  type ContractMethod,
} from "./contract-methods";
import { ContractResults, groupOf } from "./contract-results";
import {
  CONTRACT_RESULT_ENV,
  ContractRuntime,
  contractRuntimePath,
  sleep,
  STUB_MCP_SERVER,
  STUB_MODEL,
  type ModelScript,
} from "./contract-runtime";
import { responseStream, textResponse, toolNames } from "./responses-stream";

const RUNTIME = contractRuntimePath();
const RESULT_PATH = process.env[CONTRACT_RESULT_ENV]?.trim() || null;
const VERBOSE = process.env.INTERPRETER_CONTRACT_VERBOSE === "1";
const ALL_GROUPS = Object.keys(CONTRACT_GROUPS) as ContractGroup[];
/** Comma-separated group names; unset means every group. */
const REQUESTED_GROUPS = parseRequestedGroups(process.env.INTERPRETER_CONTRACT_GROUPS);
const NETWORK = process.env.INTERPRETER_CONTRACT_NETWORK;
const results = new ContractResults({
  path: RUNTIME ? RESULT_PATH : null,
  runtimePath: RUNTIME,
  requestedGroups: REQUESTED_GROUPS,
  networkIsolated: NETWORK === "isolated" ? true : NETWORK === "open" ? false : null,
});
/** Setup failures by group; every check of a failed group records a failure. */
const setupErrors = new Map<ContractGroup, string>();

function parseRequestedGroups(value: string | undefined): ContractGroup[] | null {
  if (!value?.trim()) return null;
  const groups = value.split(",").map((group) => group.trim()).filter(Boolean);
  const unknown = groups.filter((group) => !ALL_GROUPS.includes(group as ContractGroup));
  if (unknown.length) throw new Error(`Unknown runtime contract group(s): ${unknown.join(", ")}`);
  return groups as ContractGroup[];
}

/** describe() for a group that runs, describe.skip() otherwise. */
function groupDescribe(group: ContractGroup): typeof describe | typeof describe.skip {
  return RUNTIME && results.isRequested(group) ? describe : describe.skip;
}

/** Names the runtime only produces for requests Workstation never sends,
 * recorded at load so an interrupted run keeps their reasons. */
const NOT_REACHABLE: Partial<Record<ContractMethod, string>> = {
  "turn/plan/updated":
    "produced only by the update_plan tool, which the runtime offers only when [tools.update_plan] enabled = true; Workstation never sets that key",
  "item/plan/delta":
    "only emitted in the Plan collaboration mode; Workstation's turn/start never sends collaborationMode (app-server-client.ts:2745-2765)",
  "rawResponseItem/completed":
    "only emitted when thread/start sets experimentalRawEvents, which Workstation never sends (app-server-client.ts:2234-2251)",
  "applyPatchApproval":
    "legacy v1 request; v2 threads, the only kind Workstation starts, use item/fileChange/requestApproval (handler kept at codexServerRequestApprovals.ts:1539)",
  "execCommandApproval":
    "legacy v1 request; v2 threads, the only kind Workstation starts, use item/commandExecution/requestApproval (handler kept at codexServerRequestApprovals.ts:1792)",
};

if (RUNTIME) {
  for (const [method, reason] of Object.entries(NOT_REACHABLE) as Array<[ContractMethod, string]>) {
    if (results.isRequested(groupOf(method))) results.record(method, "skip", reason);
  }
}

if (!RUNTIME) {
  console.warn(
    "[runtime-contract] skipped: set INTERPRETER_CONTRACT_RUNTIME=/path/to/interpreter to run the runtime contract suite.",
  );
} else {
  // An interrupted run must still leave an accurate record.
  results.flush();
  if (!VERBOSE) {
    // Workstation's client logs every RPC; keep the test report readable.
    for (const level of ["log", "info", "warn", "debug", "error"] as const) {
      console[level] = () => {};
    }
  }
}

afterAll(() => {
  results.flush();
  // Release Workstation's config store (its handles keep the process alive);
  // done once here because a group's teardown could race the next group's setup.
  setConfigOverride(null);
  setInterpreterHomeDir(null);
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function reasonOf(error: unknown): string {
  if (error && typeof error === "object") {
    const value = error as { code?: unknown; message?: unknown; category?: unknown };
    const parts = [
      typeof value.code === "number" ? `code ${value.code}` : null,
      typeof value.category === "string" ? `category ${value.category}` : null,
      typeof value.message === "string" ? value.message : null,
    ].filter(Boolean);
    if (parts.length) return parts.join(": ").slice(0, 600);
  }
  return String(error).slice(0, 600);
}

/** Default time limit of one check. Every check's waits (WAIT_MS in
 * contract-runtime.ts) add up to less than its limit. */
const CHECK_MS = 60_000;

/** One bun test per contract name; its outcome is recorded for the JSON. The
 * check gets its own deadline a little before bun's, so a slow runtime is
 * recorded as this check's failure. */
function contract(method: ContractMethod, check: () => Promise<void>, timeoutMs = CHECK_MS): void {
  const group = groupOf(method);
  test(method, async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const setupError = setupErrors.get(group);
      if (setupError) throw new Error(`group setup failed: ${setupError}`);
      await Promise.race([
        check(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`check timed out after ${timeoutMs - 3_000} ms`)), timeoutMs - 3_000);
        }),
      ]);
      results.record(method, "pass");
    } catch (error) {
      results.record(method, "fail", reasonOf(error));
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }, timeoutMs);
}

/** Declares the skipped test for a NOT_REACHABLE name. */
function notReachable(method: ContractMethod): void {
  test.skip(`${method} (${NOT_REACHABLE[method]})`, () => {});
}

/** Runs a Workstation call that hides the runtime's answer behind its own
 * error, and on failure adds the runtime's answer to the recorded reason.
 * Never replays the request: it may have been a mutation. */
async function explain<T>(rt: ContractRuntime, method: ContractMethod, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new Error(`${reasonOf(error)} (runtime's ${method} answer: ${rt.lastResponseSummary(method)})`);
  }
}

type RuntimeHandle = { rt: ContractRuntime; service: CodexService };

/** Starts one runtime for a group. A setup failure is recorded for the group
 * (its checks then fail with that reason) and the temporary root is removed. */
function useRuntime(
  group: ContractGroup,
  options: { chatGptAccount?: boolean; apiKey?: string; provisionProvider?: boolean } = {},
): RuntimeHandle {
  const handle = {} as RuntimeHandle;
  beforeAll(async () => {
    handle.rt = new ContractRuntime(RUNTIME!, options);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          await handle.rt.start();
          results.runtimeVersion = handle.rt.runtimeVersion;
          if (options.provisionProvider !== false) await handle.rt.provisionStubProvider();
          handle.service = new CodexService(handle.rt.client);
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("runtime start timed out after 45000 ms")), 45_000);
        }),
      ]);
    } catch (error) {
      const reason = reasonOf(error);
      if (!setupErrors.has(group)) setupErrors.set(group, reason);
      results.recordSetupFailure(group, reason);
      await handle.rt.stop();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }, 60_000);
  afterAll(async () => {
    await handle.rt?.stop();
  }, 30_000);
  return handle;
}

/** Group setup beyond the runtime start, recorded like a start failure. */
function setUp(group: ContractGroup, ctx: RuntimeHandle, body: () => Promise<void> | void, timeoutMs = 50_000): void {
  beforeAll(async () => {
    if (setupErrors.has(group) || !ctx.rt) return;
    try {
      await body();
    } catch (error) {
      setupErrors.set(group, reasonOf(error));
      results.recordSetupFailure(group, reasonOf(error));
    }
  }, timeoutMs);
}

/** The user layer of the runtime's configuration, as Workstation reads it
 * (service.ts:1304, modelConfigTomlStore.ts:974). */
async function userConfig(rt: ContractRuntime): Promise<Record<string, any>> {
  const response = await rt.client.configRead({ includeLayers: true });
  return (response.layers?.find((layer) => layer.name.type === "user")?.config ?? {}) as Record<string, any>;
}

function groupCompleted(group: ContractGroup): void {
  afterAll(() => {
    if (!setupErrors.has(group)) results.recordGroupCompleted(group);
  });
}

function functionCall(callId: string, name: string, args: Record<string, unknown>, namespace?: string): string {
  return responseStream([{ kind: "function_call", callId, name, arguments: args, namespace }]);
}

/** Waits for a server request, failing early with the tool output when the
 * turn ends without one. */
async function serverRequestDuringTurn(rt: ContractRuntime, method: string, turnId: string, callId: string) {
  const pending = rt.waitForServerRequest(method);
  const ended = rt.waitForTurnCompleted(turnId).then(() => null);
  const first = await Promise.race([pending, ended]);
  if (first) return first;
  pending.catch(() => {});
  throw new Error(`${method}: the turn ended without it; tool output: ${toolOutput(rt, callId) ?? "none"}`);
}

/** Tool outputs the runtime sent back to the stub for a given call id. */
function toolOutput(rt: ContractRuntime, callId: string): string | null {
  for (const request of rt.provider.getCapturedRequests().reverse()) {
    const input = (request.body as { input?: Array<Record<string, unknown>> } | undefined)?.input ?? [];
    const item = input.find((entry) => String(entry.type).endsWith("_output") && entry.call_id === callId);
    if (item) return typeof item.output === "string" ? item.output : JSON.stringify(item.output);
  }
  return null;
}

/** Tool names the runtime offered the model in its latest request. */
function offeredTools(rt: ContractRuntime): string[] {
  const requests = rt.provider.getCapturedRequests().filter((r) => r.path.includes("/responses"));
  return requests.length ? toolNames(requests[requests.length - 1]!.body) : [];
}

function sessionIdFrom(body: unknown): number | null {
  const input = (body as { input?: Array<Record<string, unknown>> } | undefined)?.input ?? [];
  for (const item of input) {
    const match = /session ID (\d+)/.exec(String(item.output ?? ""));
    if (match) return Number(match[1]);
  }
  return null;
}

const ALL_SOURCE_KINDS = [
  "cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview",
  "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown",
];

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// ---------------------------------------------------------------------------

test("the suite covers exactly the names Workstation declares", () => {
  const covered = CONTRACT_METHODS.map((entry) => entry.method as string).sort();
  expect(new Set(covered).size).toBe(covered.length);
  expect(covered).toEqual([...new Set(workstationDeclaredMethods())].sort());
  expect(covered.length).toBe(85);
});

// ---------------------------------------------------------------------------
// 1. Provider and model listing and selection (runs first; runnable alone
//    with `-t providers-and-models`).
// ---------------------------------------------------------------------------

groupDescribe("providers-and-models")("providers-and-models", () => {
  const ctx = useRuntime("providers-and-models");
  groupCompleted("providers-and-models");

  contract("interpreter/provider/list", async () => {
    // server/handlers/providers.ts:558-565 sends {} or { includeUnconfigured }.
    const { data } = await ctx.rt.client.interpreterProviderList({});
    const all = await ctx.rt.client.interpreterProviderList({ includeUnconfigured: true });
    expect(Array.isArray(data)).toBe(true);
    expect(all.data.length).toBeGreaterThanOrEqual(data.length);
    expect(data.length).toBeGreaterThan(0);
    // src/lib/providers/interpreterProviderMenu.ts:161-262,370-372 read these.
    for (const provider of all.data) {
      expect(typeof provider.id).toBe("string");
      expect(typeof provider.name).toBe("string");
      expect(typeof provider.description).toBe("string");
      expect(typeof provider.isCurrent).toBe("boolean");
      expect(typeof provider.configured).toBe("boolean");
      expect(typeof provider.isDefault).toBe("boolean");
      for (const optional of [provider.baseUrl, provider.wireApi, provider.envKey]) {
        expect(optional === undefined || optional === null || typeof optional === "string").toBe(true);
      }
    }
    // The app builds its provider menu from this list (use-interpreter-models.ts:64).
    expect(buildProviderMenuEntries(all.data).length).toBeGreaterThan(0);
  });

  contract("interpreter/provider/set", async () => {
    // providers.ts:568-576 sends { providerId[, profile] }.
    const result = await ctx.rt.client.interpreterProviderSet({ providerId: ctx.rt.modelProvider });
    expect(result).toEqual({});
    const { data } = await ctx.rt.client.interpreterProviderList({});
    const stub = data.find((provider) => provider.id === ctx.rt.modelProvider);
    expect(stub?.isCurrent).toBe(true);
    expect(stub?.baseUrl).toBe(`${ctx.rt.baseUrl}/v1`);
  });

  contract("interpreter/model/list", async () => {
    // providers.ts:584-604 sends { modelProvider?, includeHidden? } and maps
    // each model with mapInterpreterModel (providers.ts:536-549).
    for (const params of [{}, { modelProvider: ctx.rt.modelProvider }, { modelProvider: "openai", includeHidden: true }]) {
      const response = await ctx.rt.client.interpreterModelList(params);
      expect(Array.isArray(response.data)).toBe(true);
      for (const model of response.data) {
        expect(typeof model.id).toBe("string");
        expect(typeof model.displayName).toBe("string");
        expect(typeof model.isDefault).toBe("boolean");
        expect(typeof model.hidden).toBe("boolean");
        expect(Array.isArray(model.supportedReasoningEfforts ?? [])).toBe(true);
        for (const option of model.supportedReasoningEfforts ?? []) {
          expect(typeof option.reasoningEffort).toBe("string");
        }
      }
    }
    // The provisioned provider has models to pick from.
    expect((await ctx.rt.client.interpreterModelList({ modelProvider: ctx.rt.modelProvider })).data.length).toBeGreaterThan(0);
    // The hosted model picker lists OpenRouter models (use-hosted-model-catalog.ts:38).
    const openRouter = await ctx.rt.client.interpreterModelList({ modelProvider: "openrouter" });
    expect(Array.isArray(openRouter.data)).toBe(true);
  });

  contract("interpreter/model/set", async () => {
    // providers.ts:607-618 sends { model, reasoningEffort?, profile? }.
    const result = await ctx.rt.client.interpreterModelSet({ model: STUB_MODEL, reasoningEffort: "low" });
    expect(result).toEqual({});
    // The selection is the runtime's default from now on.
    const config = await userConfig(ctx.rt);
    expect(config.model).toBe(STUB_MODEL);
    expect(config.model_reasoning_effort).toBe("low");
  });

  let harnessIds: Array<string | null> = [];
  contract("interpreter/harness/list", async () => {
    // providers.ts:625-634 sends { providerId, model? }; ProfileManager.tsx:101-124
    // reads id (null = native), label and description.
    for (const params of [{ providerId: ctx.rt.modelProvider, model: STUB_MODEL }, { providerId: "openai" }, { providerId: "anthropic" }]) {
      const { data } = await ctx.rt.client.interpreterHarnessList(params);
      expect(data.length).toBeGreaterThan(0);
      for (const harness of data) {
        expect(harness.id === undefined || harness.id === null || typeof harness.id === "string").toBe(true);
        expect(typeof harness.label).toBe("string");
        expect(typeof harness.description).toBe("string");
      }
      harnessIds.push(...data.map((harness) => harness.id ?? null));
    }
  });

  contract("interpreter/harness/set", async () => {
    // providers.ts:637-646 sends { harness?, profile? }; omitted = automatic.
    const explicit = harnessIds.find((id): id is string => typeof id === "string");
    if (!explicit) throw new Error("interpreter/harness/list offered no explicit harness id to select");
    expect(await ctx.rt.client.interpreterHarnessSet({ harness: explicit })).toEqual({});
    expect((await userConfig(ctx.rt)).harness).toBe(explicit);
    expect(await ctx.rt.client.interpreterHarnessSet({})).toEqual({});
    expect((await userConfig(ctx.rt)).harness).toBeUndefined();
  });

  contract("model/list", async () => {
    // providers.ts:427 sends { limit: 100, cursor? }; threadModel.ts:74 sends
    // { cursor, modelProvider }. Both read data[] and nextCursor; the picker
    // reads id, model, displayName, hidden, isDefault and reasoning efforts.
    const pages = [
      await ctx.rt.client.modelList({ limit: 100 }),
      await ctx.rt.client.modelList({ cursor: null, modelProvider: ctx.rt.modelProvider }),
    ];
    expect(pages[0]!.data.length).toBeGreaterThan(0);
    for (const page of pages) {
      expect(page.nextCursor === null || typeof page.nextCursor === "string").toBe(true);
      for (const model of page.data) {
        expect(typeof model.id).toBe("string");
        expect(typeof model.model).toBe("string");
        expect(typeof model.displayName).toBe("string");
        expect(typeof model.hidden).toBe("boolean");
        expect(typeof model.isDefault).toBe("boolean");
        expect(Array.isArray(model.supportedReasoningEfforts)).toBe(true);
      }
    }
  });

  contract("thread/settings/update", async () => {
    // threadModel.ts:233 via service.ts:1260 sends exactly { threadId, model, effort }.
    const threadId = await ctx.rt.startThread();
    await ctx.service.updateThreadModelSettings({ threadId, model: STUB_MODEL, effort: "low" });
    // The change applies from the next turn (service.ts:1258); the stored
    // values are read back with thread/read (threadModel.ts readThreadModel).
    ctx.rt.scripts.set("hello", () => textResponse("hello"));
    const turn = await ctx.rt.startScriptedTurn(threadId, "hello");
    await ctx.rt.waitForTurnCompleted(turn.id);
    const thread = await ctx.service.readThreadMetadata(threadId);
    expect(thread.model).toBe(STUB_MODEL);
    expect(thread.reasoningEffort).toBe("low");
  });
});

// ---------------------------------------------------------------------------
// 2. Connection, configuration and skills.
// ---------------------------------------------------------------------------

groupDescribe("connection-and-config")("connection-and-config", () => {
  const ctx = useRuntime("connection-and-config");
  groupCompleted("connection-and-config");

  contract("initialize", async () => {
    // app-server-client.ts:2950-2985 sends clientInfo codex_ui and
    // experimentalApi and reads no field of the result: it needs a result, not
    // an error. The result must still be the generated InitializeResponse and
    // reflect what Workstation sent (its client name, the home it passed in
    // CODEX_HOME by buildCodexSpawnEnv, app-server-client.ts:1096-1120).
    const first = ctx.rt.raw.find((message) => message.id !== undefined && !message.method) as
      { result?: Record<string, unknown> } | undefined;
    const result = first?.result;
    expect(result).toBeTruthy();
    expect(String(result!.userAgent)).toStartWith("codex_ui/");
    expect(result!.codexHome).toBe(ctx.rt.codexHome);
    expect(typeof result!.platformFamily).toBe("string");
    expect(typeof result!.platformOs).toBe("string");
    // server/utils/oixRuntime.ts:347-358 probed --version and app-server --help.
    expect(ctx.rt.runtimeVersion).toMatch(/^\d+\.\d+\.\d+/);
  });

  contract("initialized", async () => {
    // app-server-client.ts:2972 sends the notification; the runtime must then
    // serve requests that require an initialized connection.
    const { data } = await ctx.rt.client.threadLoadedList({});
    expect(Array.isArray(data)).toBe(true);
  });

  contract("config/value/write", async () => {
    // profiles.ts and codex-test-harness write model_providers.<id>; the client
    // reads filePath from the response (app-server-client.ts:2818-2821).
    await ctx.rt.client.configValueWrite("cli_auth_credentials_store", "file");
    await ctx.rt.client.configValueWrite("mcp_oauth_credentials_store", "file");
    const config = await userConfig(ctx.rt);
    expect(config.cli_auth_credentials_store).toBe("file");
    expect(config.mcp_oauth_credentials_store).toBe("file");
  });

  contract("config/batchWrite", async () => {
    const response = await ctx.rt.client.configBatchWrite({
      edits: [{ keyPath: "model_providers.contract-batch", value: { name: "Contract", base_url: `${ctx.rt.baseUrl}/v1`, wire_api: "responses" }, mergeStrategy: "upsert" }],
    } as never);
    expect(typeof response.filePath).toBe("string");
    expect((await userConfig(ctx.rt)).model_providers?.["contract-batch"]?.wire_api).toBe("responses");
  });

  contract("config/read", async () => {
    // service.ts:1304 and modelConfigTomlStore.ts:974 send { includeLayers: true }
    // and read the user layer's name.file and config.model_providers.
    const response = await ctx.rt.client.configRead({ includeLayers: true });
    const user = response.layers?.find((layer) => layer.name.type === "user");
    expect(user).toBeTruthy();
    expect(user!.name.type === "user" && typeof user!.name.file).toBe("string");
    const config = user!.config as Record<string, any>;
    expect(Object.keys(config.model_providers ?? {})).toContain(ctx.rt.modelProvider);
    expect(config.cli_auth_credentials_store).toBe("file");
  });

  let skillPath = "";
  contract("skills/list", async () => {
    // server/handlers/skills.ts:259 sends { cwds: [cwd], forceReload: true }
    // and reads data[].cwd and skills[].name/scope/path/enabled.
    const skillDir = join(ctx.rt.codexHome, "skills", "contract-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: contract-skill\ndescription: Contract test skill.\n---\nBody\n");
    const response = await ctx.service.listSkills({ cwds: [ctx.rt.workspace], forceReload: true });
    const entry = response.data.find((item) => item.cwd === ctx.rt.workspace) ?? response.data[0];
    expect(entry).toBeTruthy();
    const skill = entry!.skills.find((item) => item.name === "contract-skill");
    expect(skill).toBeTruthy();
    expect(typeof skill!.scope).toBe("string");
    expect(typeof skill!.path).toBe("string");
    expect(typeof skill!.enabled).toBe("boolean");
    skillPath = skill!.path;
  });

  contract("skills/config/write", async () => {
    // skills.ts:291-299 passes { path, enabled } and returns effectiveEnabled.
    const response = await ctx.service.writeSkillConfig({ path: skillPath, enabled: false });
    expect(response.effectiveEnabled).toBe(false);
  });

  contract("skills/changed", async () => {
    // Declared in protocol.ts:117-146; delivered through the client's
    // notification validation. Triggered by a new skill file while a thread
    // is loaded (the runtime watches skill roots for loaded threads).
    await ctx.rt.startThread();
    await sleep(500);
    const skillDir = join(ctx.rt.codexHome, "skills", "contract-skill-2");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: contract-skill-2\ndescription: Second.\n---\nBody\n");
    await ctx.rt.waitForNotification("skills/changed", () => true, 20_000);
  });
});

// ---------------------------------------------------------------------------
// 3. Threads.
// ---------------------------------------------------------------------------

groupDescribe("threads")("threads", () => {
  const ctx = useRuntime("threads");
  groupCompleted("threads");
  let threadId = "";
  let turnId = "";

  /** Archived threads of every source kind and provider, with the filters the
   * custody read uses (service.ts:1788-1808). */
  async function archivedIds(): Promise<string[]> {
    const page = await ctx.rt.client.threadList({ sourceKinds: ALL_SOURCE_KINDS, modelProviders: [], archived: true, useStateDbOnly: true, limit: 100 } as never);
    return page.data.map((thread) => thread.id);
  }

  setUp("threads", ctx, () => {
    ctx.rt.scripts.set("hello", () => textResponse("hello from the stub"));
  });

  contract("thread/start", async () => {
    // app-server-client.ts:2205-2256 sends model, modelProvider, cwd, config,
    // approvalPolicy and sandbox or permissions; reads result.thread.id.
    threadId = await ctx.rt.startThread();
    expect(threadId).toMatch(UUID);
    const turn = await ctx.rt.startScriptedTurn(threadId, "hello");
    turnId = turn.id;
    await ctx.rt.waitForTurnCompleted(turnId);
  });

  contract("thread/started", async () => {
    // service.ts:689 reads params.thread.id.
    await ctx.rt.waitForNotification("thread/started", (p) => p?.thread?.id === threadId);
  });

  contract("thread/read", async () => {
    // service.ts:1881-1906 (readThreadShell) reads id, cwd, status.type,
    // parentThreadId, ephemeral; service.ts:1252 reads model and
    // reasoningEffort; service.ts:2101-2115 reads turns[] for a receipt.
    const shell = await ctx.service.readThreadShell(threadId);
    expect(shell.id).toBe(threadId);
    expect(shell.cwd).toBe(ctx.rt.workspace);
    expect(typeof shell.status).toBe("string");
    const metadata = await ctx.service.readThreadMetadata(threadId);
    expect(metadata.modelProvider).toBe(ctx.rt.modelProvider);
    const receipt = await ctx.service.readNativeTurnReceipt(threadId, turnId);
    expect(receipt).toBeTruthy();
  });

  contract("thread/turns/list", async () => {
    // service.ts:1911-1928 and 1933-1950 send { threadId, limit,
    // sortDirection: 'desc', itemsView: 'full', cursor? } and require
    // itemsView 'full' and a null or valid nextCursor.
    const seen: string[] = [];
    await ctx.service.scanTurnsNewestFirst(threadId, (turn) => {
      seen.push(turn.id);
      nativeTurnReceipt(turn);
      return false;
    });
    expect(seen).toContain(turnId);
    const page = await ctx.service.readThreadPage(threadId, { limit: 5 });
    expect(page.thread.turns.map((turn) => turn.id)).toContain(turnId);
  });

  contract("thread/loaded/list", async () => {
    // service.ts:1061 and 1800 send { cursor, limit: 100 } and read data[] (ids).
    const { data, nextCursor } = await ctx.rt.client.threadLoadedList({ cursor: null, limit: 100 });
    expect(data).toContain(threadId);
    expect(nextCursor).toBeNull();
  });

  contract("thread/queue/list", async () => {
    // service.ts:1268-1274 sends { threadId, limit: 1 }; service.ts:2155-2170
    // reads data[].id and clientUserMessageId.
    const state = await ctx.service.readThreadQueueState(threadId);
    expect(state).toEqual({ status: "idle", queued: 0 });
  });

  contract("thread/list", async () => {
    // service.ts:1768-1872 (readGlobalNativeCustody) sends useStateDbOnly,
    // includeAttachedThreads, includeEmptyPreview and requires
    // completeStateDbList === true on every page.
    const custody = await ctx.service.readGlobalNativeCustody();
    expect(custody.threads.map((row) => row.threadId)).toContain(threadId);
    // threadModel.ts:86-96 lists archived threads by cwd (service.ts:1255).
    const archived = await ctx.service.listArchivedThreads({ cursor: null, limit: 50, cwd: ctx.rt.workspace, useStateDbOnly: true });
    expect(Array.isArray(archived.data)).toBe(true);
  });

  contract("thread/name/set", async () => {
    // agentThreads.ts:137 via service.ts:2208 sends { threadId, name }.
    await ctx.service.setThreadName(threadId, "Contract thread");
    expect((await ctx.service.readThreadMetadata(threadId)).name).toBe("Contract thread");
  });

  contract("thread/name/updated", async () => {
    // use-chat-reducer.ts:366 consumes threadId and threadName.
    const params = await ctx.rt.waitForNotification("thread/name/updated", (p) => p?.threadId === threadId);
    expect(params.threadName).toBe("Contract thread");
  });

  contract("thread/resume", async () => {
    // app-server-client.ts:2307-2360 sends threadId, excludeTurns, modelProvider,
    // model, cwd, config and access; reads result.thread.id.
    const resumed = await ctx.rt.client.resumeThread(threadId, ctx.rt.modelProvider, STUB_MODEL, ctx.rt.workspace);
    expect(resumed).toBe(threadId);
  });

  contract("thread/fork", async () => {
    // app-server-client.ts:2362-2408 (agentTaskService.ts:634) sends threadId,
    // lastTurnId, modelProvider, model, cwd; reads result.thread.id.
    const forked = await ctx.rt.client.forkThread(threadId, turnId, ctx.rt.modelProvider, STUB_MODEL, ctx.rt.workspace);
    expect(forked).toMatch(UUID);
    expect(forked).not.toBe(threadId);
  });

  contract("thread/archive", async () => {
    // service.ts:2596 sends { threadId }; the archived list then holds it.
    await ctx.service.archiveThread(threadId);
    expect(await archivedIds()).toContain(threadId);
  });

  contract("thread/unarchive", async () => {
    // service.ts:2600 sends { threadId }.
    await ctx.service.unarchiveThread(threadId);
    expect(await archivedIds()).not.toContain(threadId);
  });
});

// ---------------------------------------------------------------------------
// 4. Goals, Goal documents and caller policy.
// ---------------------------------------------------------------------------

groupDescribe("goals-and-caller-policy")("goals-and-caller-policy", () => {
  const ctx = useRuntime("goals-and-caller-policy");
  groupCompleted("goals-and-caller-policy");
  let threadId = "";
  let revision: ThreadGoalRevision | null = null;
  let objective = "";

  setUp("goals-and-caller-policy", ctx, async () => {
    threadId = await ctx.rt.startThread();
  }, 30_000);

  contract("thread/goal/set", async () => {
    // A new Goal: server/routes/agent.ts PUT /threads/:id/goal via
    // service.ts:2583 sends { threadId, objective, status }.
    const goal = await ctx.service.setThreadGoal(threadId, { objective: "Contract objective", status: "paused" });
    expect(goal.threadId).toBe(threadId);
    expect(goal.status).toBe("paused");
    // An existing Goal: service.ts:2357-2418 sends the four expected* CAS
    // fields and verifies the returned revision (goal-revision.ts:69-87).
    const current = await ctx.service.getThreadGoalWithRevision(threadId);
    const updated = await explain(ctx.rt, "thread/goal/set", () => ctx.service.setThreadGoalWithRevision(threadId, current.revision!, { objective: "Contract objective 2" }));
    expect(updated.goal.objective).toBe("Contract objective 2");
    revision = updated.revision;
    objective = "Contract objective 2";
    // An existing Goal edited from the Goal bar: ThreadGoalBar.tsx:92-110 ->
    // PUT /threads/:id/goal (agent.ts:1832-1902) -> service.ts:2583-2589
    // sends { threadId, objective } without any CAS field.
    let barError: unknown = null;
    try {
      const edited = await ctx.service.setThreadGoal(threadId, { objective: "Contract objective 3" });
      expect(edited.objective).toBe("Contract objective 3");
      objective = "Contract objective 3";
    } catch (error) {
      barError = error;
    }
    revision = (await ctx.service.getThreadGoalWithRevision(threadId)).revision;
    if (barError) {
      throw new Error(`the Goal bar's edit of an existing Goal (no CAS fields) was refused: ${reasonOf(barError)}`);
    }
  });

  contract("thread/goal/get", async () => {
    // service.ts:2212 reads goal; service.ts:2329-2352 requires revision with
    // goalId, status, missionRevision, lifecycleRevision.
    expect((await ctx.service.getThreadGoal(threadId))?.objective).toBe(objective);
    const read = await explain(ctx.rt, "thread/goal/get", () => ctx.service.getThreadGoalWithRevision(threadId));
    expect(read.revision).toEqual(revision);
    expect(await ctx.service.readThreadGoalStatus(threadId)).toBe("paused");
  });

  contract("thread/goal/updated", async () => {
    // goalNotices.ts:153-162 reads goal and requires goalId to be the Goal's UUID.
    const params = await ctx.rt.waitForNotification("thread/goal/updated", (p) => p?.threadId === threadId && p?.goal?.objective === objective);
    expect(params.goalId).toMatch(UUID);
    expect(params.goalId).toBe(revision!.goalId);
    expect(params.goal.status).toBe("paused");
  });

  contract("thread/goal/document/get", async () => {
    // supervisorGoalRead.ts:22 via service.ts:2467-2485 verifies document,
    // content and owner (goal-document.ts:92-110).
    const read = await ctx.service.getThreadGoalDocument(threadId);
    expect(read.goal?.threadId).toBe(threadId);
    expect(read.document).toBeNull();
  });

  contract("thread/goal/document/set", async () => {
    // server/index.ts:211 and goalDocumentTool.ts:142 call
    // service.ts:2539-2581, which sends the document plus expected* fields and
    // verifies the file receipt and the revision step.
    const document = "# Contract mission\n\nKeep the contract.\n";
    try {
      const result = await explain(ctx.rt, "thread/goal/document/set", () => ctx.service.setThreadGoalDocumentWithRevision({ threadId, document }, revision!));
      expect(result.document.missionRevision).toBe(revision!.missionRevision + 1);
      const read = await ctx.service.getThreadGoalDocument(threadId);
      expect(read.content).toBe(document);
    } finally {
      // Keep the Goal paused whatever the runtime did, so no stub turn runs
      // for it; later checks need the current revision.
      const current = await ctx.service.getThreadGoalWithRevision(threadId);
      revision = current.revision;
      if (current.revision && current.revision.status !== "paused") {
        revision = (await ctx.service.setThreadGoalWithRevision(threadId, current.revision, { status: "paused" })).revision;
      }
    }
  });

  contract("thread/goal/document/create", async () => {
    // supervisorGoalCreate.ts:23-118: one create with an absent predecessor,
    // receipt checks and a stable read-back.
    const fresh = await ctx.rt.startThread();
    const created = await createSupervisorGoal(ctx.service, fresh, {
      creationId: `contract-${randomUUID()}`,
      objective: "Created objective",
      document: "# Created mission\n",
      precondition: { kind: "absent", admissionState: "noGoal" },
    });
    expect(created.goal?.status).toBe("active");
    expect(created.replayed).toBe(false);
  });

  let clearedByWorkstationRequest = false;
  contract("thread/goal/clear", async () => {
    // server/routes/agent.ts:1912 via service.ts:2591-2594 sends only
    // { threadId } and reads `cleared`.
    const cleared = await explain(ctx.rt, "thread/goal/clear", () => ctx.service.clearThreadGoal(threadId));
    expect(cleared).toBe(true);
    clearedByWorkstationRequest = true;
  });

  contract("thread/goal/cleared", async () => {
    // goalNotices.ts:143-150 and usageLimitResume.ts:152 read threadId. If the
    // Workstation request above was refused, clear with the CAS fields so the
    // notification itself can still be checked.
    if (!clearedByWorkstationRequest) {
      const current = await ctx.service.getThreadGoalWithRevision(threadId);
      if (current.revision) {
        await ctx.rt.client.threadGoalClear({ threadId, ...goalCasExpectedParams(current.revision) } as never);
      }
    }
    await ctx.rt.waitForNotification("thread/goal/cleared", (p) => p?.threadId === threadId);
  });

  let generation = "";
  let policyThread = "";
  contract("agent/callerPolicy/read", async () => {
    // An idle loaded thread with one finished turn and no Goal; the runtime
    // reports a thread that never ran a turn as thread_active.
    policyThread = await ctx.rt.startThread();
    ctx.rt.scripts.set("hello", () => textResponse("hello"));
    const turn = await ctx.rt.startScriptedTurn(policyThread, "hello");
    await ctx.rt.waitForTurnCompleted(turn.id);
    // agentTaskService.ts:278,342,521 via service.ts:2230-2250 projects the
    // contract-v1 response (service.ts:2290-2326). The client requires a
    // runtime version 0.0.N with N >= 65 (app-server-client.ts:2550-2559).
    const policy = await explain(ctx.rt, "agent/callerPolicy/read", () => ctx.service.readThreadCallerPolicy(policyThread));
    expect(policy.availability).toBe("available");
    expect(policy.ownerIdentity).toBe(policyThread);
    generation = policy.policyGeneration!;
  });

  contract("agent/callerPolicy/repair", async () => {
    // agentTaskService.ts:315-334 via service.ts:2255-2289 sends
    // expectedPolicyGeneration, expectedOwnerIdentity and a value for each
    // missing key; the response must say repaired and show those keys present.
    const repaired = await explain(ctx.rt, "agent/callerPolicy/repair", () => ctx.service.repairThreadCallerPolicy(policyThread, generation, {
      interpreterCliPath: "/contract/bin/interpreter-app",
      interpreterCliServerConnection: "contract-connection",
      interpreterCallerToken: "contract-placeholder",
      path: "/usr/bin:/bin",
    }));
    expect(repaired.unavailableReason).toBeNull();
    expect(repaired.repaired).toBe(true);
    expect(repaired.keyPresence).toEqual({
      interpreterCliPath: true, interpreterCliServerConnection: true, interpreterCallerToken: true, path: true,
    });
  });
});

// ---------------------------------------------------------------------------
// 5. Turns and streamed items.
// ---------------------------------------------------------------------------

groupDescribe("turns-and-streaming")("turns-and-streaming", () => {
  const ctx = useRuntime("turns-and-streaming");
  groupCompleted("turns-and-streaming");
  let threadId = "";
  let turnId = "";

  setUp("turns-and-streaming", ctx, async () => {
    const scripts: Record<string, ModelScript> = {
      hello: () => textResponse("Hello from the contract stub."),
      reason: () => responseStream([
        { kind: "reasoning", summary: "Contract summary.", content: "Contract reasoning." },
        { kind: "text", text: "Reasoned." },
      ]),
      // Each keeps its turn active for about three seconds.
      "slow-steer": (_body, answered) => !answered.has("steer-1")
        ? functionCall("steer-1", "exec_command", { cmd: "sleep 3", yield_time_ms: 10_000 })
        : textResponse("Steered turn done."),
      "slow-interrupt": (_body, answered) => !answered.has("interrupt-1")
        ? functionCall("interrupt-1", "exec_command", { cmd: "sleep 3", yield_time_ms: 10_000 })
        : textResponse("Interrupted turn done."),
      fail: () => ({ type: "json", httpStatus: 400, body: { error: { message: "contract bad request", type: "invalid_request_error" } } }),
      big: () => responseStream([{ kind: "text", text: "Large usage." }], { totalTokens: 900_000 }),
    };
    for (const [key, script] of Object.entries(scripts)) ctx.rt.scripts.set(key, script);
    threadId = await ctx.rt.startThread();
  }, 30_000);

  contract("turn/start", async () => {
    // app-server-client.ts:2698-2773 sends threadId, input, approvalPolicy,
    // sandboxPolicy, model, effort, summary; returns result.turn (id used).
    const turn = await ctx.rt.client.startTurn({
      threadId,
      message: "[contract:hello]",
      model: STUB_MODEL,
      effort: "low",
      summary: "auto",
      clientUserMessageId: `contract-${randomUUID()}`,
    });
    expect(typeof turn.id).toBe("string");
    turnId = turn.id;
    await ctx.rt.waitForTurnCompleted(turnId);
  });

  contract("turn/started", async () => {
    // service.ts:735-760 keys activity by params.turn.id.
    await ctx.rt.waitForNotification("turn/started", (p) => p?.turn?.id === turnId && p?.threadId === threadId);
  });

  contract("item/started", async () => {
    // event-mapper.ts:204-259 reads item.type and item.id.
    const params = await ctx.rt.waitForNotification("item/started", (p) => p?.turnId === turnId);
    expect(typeof params.item.type).toBe("string");
    expect(typeof params.item.id).toBe("string");
  });

  contract("item/completed", async () => {
    // event-mapper.ts:215-235 maps a completed agentMessage to "final" text.
    await ctx.rt.waitForNotification("item/completed", (p) => p?.turnId === turnId && p?.item?.type === "agentMessage");
    const finals = ctx.rt.notificationsOf("item/completed")
      .filter((n) => (n.params as { turnId?: string }).turnId === turnId)
      .flatMap((n) => mapNotificationToUiEvents(n))
      .filter((event) => event.event === "final");
    expect(finals.map((event) => (event.payload as { text: string }).text)).toContain("Hello from the contract stub.");
  });

  contract("item/agentMessage/delta", async () => {
    // event-mapper.ts:122-124 reads delta and itemId.
    const deltas = ctx.rt.notificationsOf("item/agentMessage/delta")
      .filter((n) => (n.params as { turnId?: string }).turnId === turnId)
      .flatMap((n) => mapNotificationToUiEvents(n));
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.map((event) => (event.payload as { text: string }).text).join("")).toBe("Hello from the contract stub.");
  });

  contract("turn/completed", async () => {
    // event-mapper.ts:248-260 reads turn.id, status and error.
    const params = await ctx.rt.waitForTurnCompleted(turnId);
    expect(params.turn.status).toBe("completed");
    const [event] = mapNotificationToUiEvents({ method: "turn/completed", params } as never);
    expect(event?.event).toBe("completed");
  });

  let reasonTurn = "";
  contract("item/reasoning/summaryPartAdded", async () => {
    // event-mapper.ts:142 accepts it (no UI event).
    const turn = await ctx.rt.client.startTurn({ threadId, message: "[contract:reason]", model: STUB_MODEL, effort: "low", summary: "auto" });
    reasonTurn = turn.id;
    await ctx.rt.waitForTurnCompleted(reasonTurn);
    await ctx.rt.waitForNotification("item/reasoning/summaryPartAdded", (p) => p?.turnId === reasonTurn);
  });

  contract("item/reasoning/summaryTextDelta", async () => {
    // event-mapper.ts:125-135 reads itemId, delta and summaryIndex.
    const params = await ctx.rt.waitForNotification("item/reasoning/summaryTextDelta", (p) => p?.turnId === reasonTurn);
    expect(params.delta).toBe("Contract summary.");
    expect(typeof params.summaryIndex).toBe("number");
  });

  contract("item/reasoning/textDelta", async () => {
    // event-mapper.ts:136-141 reads itemId and delta.
    const params = await ctx.rt.waitForNotification("item/reasoning/textDelta", (p) => p?.turnId === reasonTurn);
    expect(params.delta).toBe("Contract reasoning.");
  });

  contract("turn/steer", async () => {
    // service.ts:2625-2670 and app-server-client.ts:2775-2792 send threadId,
    // input and expectedTurnId; the response carries turnId.
    const turn = await ctx.rt.startScriptedTurn(threadId, "slow-steer");
    await ctx.rt.waitForNotification("turn/started", (p) => p?.turn?.id === turn.id);
    await sleep(500);
    const steered = await ctx.service.steer(threadId, { turnId: turn.id, message: "Contract steer." });
    expect(steered).toBe(turn.id);
    const params = await ctx.rt.waitForTurnCompleted(turn.id);
    expect(params.turn.status).toBe("completed");
    // The steer text reached the model inside the same turn.
    const steeredRequest = ctx.rt.provider.getCapturedRequests().some((request) =>
      request.path.includes("/responses") && JSON.stringify(request.body ?? "").includes("Contract steer."));
    expect(steeredRequest).toBe(true);
  });

  contract("turn/interrupt", async () => {
    // service.ts:2616-2623 sends { threadId, turnId }.
    const turn = await ctx.rt.startScriptedTurn(threadId, "slow-interrupt");
    await ctx.rt.waitForNotification("turn/started", (p) => p?.turn?.id === turn.id);
    await sleep(500);
    await ctx.service.interrupt(threadId, turn.id);
    const params = await ctx.rt.waitForTurnCompleted(turn.id);
    expect(params.turn.status).toBe("interrupted");
  });

  contract("error", async () => {
    // service.ts:839-845 reads willRetry, threadId, turnId, error.message;
    // event-mapper.ts:262-280 formats the error.
    const turn = await ctx.rt.startScriptedTurn(threadId, "fail");
    const params = await ctx.rt.waitForNotification("error", (p) => p?.turnId === turn.id, 30_000);
    expect(params.willRetry).toBe(false);
    expect(typeof params.error.message).toBe("string");
    expect(mapNotificationToUiEvents({ method: "error", params } as never).length).toBeGreaterThan(0);
    const completed = await ctx.rt.waitForTurnCompleted(turn.id);
    expect(completed.turn.status).toBe("failed");
  }, 90_000);

  contract("thread/compacted", async () => {
    // event-mapper.ts:143-151 reads threadId and turnId. Triggered by
    // automatic compaction after a response that reports large usage.
    await ctx.rt.client.configValueWrite("model_auto_compact_token_limit", 2000);
    const compactThread = await ctx.rt.startThread();
    for (let index = 0; index < 2; index += 1) {
      const turn = await ctx.rt.startScriptedTurn(compactThread, "big");
      await ctx.rt.waitForTurnCompleted(turn.id);
    }
    const compactionItem = ctx.rt.notificationsOf("item/completed")
      .some((n) => (n.params as { threadId?: string; item?: { type?: string } }).threadId === compactThread
        && (n.params as { item?: { type?: string } }).item?.type === "contextCompaction");
    try {
      await ctx.rt.waitForNotification("thread/compacted", (p) => p?.threadId === compactThread, 10_000);
    } catch (error) {
      throw new Error(`${reasonOf(error)}${compactionItem ? "; the runtime compacted (a contextCompaction item was emitted) without sending thread/compacted" : "; no compaction observed"}`);
    }
  }, 120_000);

  notReachable("turn/plan/updated");
  notReachable("item/plan/delta");
  notReachable("rawResponseItem/completed");
});

// ---------------------------------------------------------------------------
// 6. Background terminals.
// ---------------------------------------------------------------------------

groupDescribe("background-terminals")("background-terminals", () => {
  const ctx = useRuntime("background-terminals");
  groupCompleted("background-terminals");
  let threadId = "";
  let turnId = "";
  let owner: Awaited<ReturnType<CodexService["listNativeTerminalOwners"]>>["data"][number] | undefined;

  setUp("background-terminals", ctx, async () => {
    ctx.rt.scripts.set("tty", (body, answered) => {
      if (!answered.has("tty-1")) return functionCall("tty-1", "exec_command", { cmd: "cat", tty: true, yield_time_ms: 300 });
      if (!answered.has("tty-2")) return functionCall("tty-2", "write_stdin", { session_id: sessionIdFrom(body) ?? 0, chars: "contract\n", yield_time_ms: 300 });
      return textResponse("Terminal left running.");
    });
    threadId = await ctx.rt.startThread();
    const turn = await ctx.rt.startScriptedTurn(threadId, "tty");
    turnId = turn.id;
    await ctx.rt.waitForTurnCompleted(turnId);
  }, 60_000);

  contract("item/commandExecution/outputDelta", async () => {
    // event-mapper.ts:177-182 reads itemId and delta.
    const params = await ctx.rt.waitForNotification("item/commandExecution/outputDelta", (p) => p?.turnId === turnId);
    expect(params.itemId).toBe("tty-1");
    expect(typeof params.delta).toBe("string");
  });

  contract("item/commandExecution/terminalInteraction", async () => {
    // event-mapper.ts:183-192 reads itemId, processId and stdin.
    const params = await ctx.rt.waitForNotification("item/commandExecution/terminalInteraction", (p) => p?.turnId === turnId);
    expect(params.itemId).toBe("tty-1");
    expect(typeof params.processId).toBe("string");
    expect(params.stdin).toBe("contract\n");
  });

  contract("thread/backgroundTerminals/list", async () => {
    // service.ts:2134-2165 sends { threadId, cursor, limit: 100 } and
    // validates each owner (native-terminal-status.ts:24-34). The client
    // requires runtime version 0.0.N with N >= 59 (app-server-client.ts:2586-2595).
    const owners = await explain(ctx.rt, "thread/backgroundTerminals/list", () => ctx.service.listNativeTerminalOwners(threadId));
    owner = owners.data.find((entry) => entry.itemId === "tty-1");
    expect(owner).toBeTruthy();
    expect(owner!.turnId).toBe(turnId);
  });

  contract("thread/backgroundTerminals/status", async () => {
    // service.ts:2117-2132 sends the owner without terminalGeneration plus
    // maxWaitMs and bounds the answer (native-terminal-status.ts:36-62).
    if (!owner) throw new Error("no terminal owner from thread/backgroundTerminals/list");
    const status = await explain(ctx.rt, "thread/backgroundTerminals/status", () => ctx.service.readNativeTerminalStatus({ ...owner!, maxWaitMs: 200 } as NativeTerminalStatusRequest));
    expect(status.phase).toBe("running");
    expect(status.terminalGeneration).toBe(owner.terminalGeneration);
  });

  contract("thread/backgroundTerminals/clean", async () => {
    // service.ts:2671-2673 sends { threadId }; afterwards no owner is listed.
    await ctx.service.cleanBackgroundTerminals(threadId);
    const owners = await ctx.rt.client.threadBackgroundTerminalsList({ threadId });
    expect(owners.data).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 7. Requests from the runtime to Workstation.
// ---------------------------------------------------------------------------

groupDescribe("server-requests")("server-requests", () => {
  const ctx = useRuntime("server-requests");
  groupCompleted("server-requests");

  setUp("server-requests", ctx, async () => {
    const scripts: Record<string, ModelScript> = {
      escalate: (_body, answered) => !answered.has("esc-1")
        ? functionCall("esc-1", "exec_command", { cmd: "touch escalated.txt", sandbox_permissions: "require_escalated", justification: "Contract approval", yield_time_ms: 2000 })
        : textResponse("Escalated."),
      patch: (_body, answered) => !answered.has("patch-1")
        ? responseStream([{ kind: "custom_tool_call", callId: "patch-1", name: "apply_patch", input: "*** Begin Patch\n*** Add File: patched.txt\n+patched\n*** End Patch\n" }])
        : textResponse("Patched."),
      ask: (_body, answered) => !answered.has("ask-1")
        ? functionCall("ask-1", "request_user_input", { questions: [{ id: "q1", header: "Contract", question: "Pick one", options: [{ label: "A", description: "First" }, { label: "B", description: "Second" }] }] })
        : textResponse("Answered."),
      dynamic: (_body, answered) => !answered.has("dyn-1")
        ? functionCall("dyn-1", "contract_dynamic", { value: 1 })
        : textResponse("Dynamic tool done."),
    };
    for (const [key, script] of Object.entries(scripts)) ctx.rt.scripts.set(key, script);
  }, 30_000);

  /** Approvals are asked only under a sandbox with an on-request policy. */
  function askForApprovals(): void {
    ctx.rt.setApprovalPolicy("on-request");
    ctx.rt.access = { ...ctx.rt.access, sandboxMode: "workspace-write" };
  }

  contract("item/commandExecution/requestApproval", async () => {
    // codexServerRequestApprovals.ts:1688-1790 reads threadId, turnId, itemId,
    // command, cwd, reason, commandActions and answers { decision }.
    askForApprovals();
    const threadId = await ctx.rt.startThread();
    const turn = await ctx.rt.startScriptedTurn(threadId, "escalate");
    const { request, respond } = await serverRequestDuringTurn(ctx.rt, "item/commandExecution/requestApproval", turn.id, "esc-1");
    const params = request.params as Record<string, any>;
    expect(params.threadId).toBe(threadId);
    expect(params.turnId).toBe(turn.id);
    expect(params.itemId).toBe("esc-1");
    expect(typeof params.command).toBe("string");
    expect(typeof params.cwd).toBe("string");
    expect(Array.isArray(params.commandActions)).toBe(true);
    respond({ decision: "accept" });
    expect((await ctx.rt.waitForTurnCompleted(turn.id)).turn.status).toBe("completed");
    expect(toolOutput(ctx.rt, "esc-1")).toContain("exited with code 0");
  });

  let applyPatchMissing: string | null = null;
  contract("item/fileChange/requestApproval", async () => {
    // codexServerRequestApprovals.ts:1497-1537 reads itemId, reason, grantRoot
    // and answers { decision }. Every thread Workstation starts asks for the
    // tool with include_apply_patch_tool: true (app-server-client.ts:1429-1440).
    askForApprovals();
    const threadId = await ctx.rt.startThread();
    const turn = await ctx.rt.startScriptedTurn(threadId, "patch");
    const pending = ctx.rt.waitForServerRequest("item/fileChange/requestApproval", 8_000);
    pending.catch(() => {});
    const completed = ctx.rt.waitForTurnCompleted(turn.id);
    const first = await Promise.race([pending.then(() => "request"), completed.then(() => "completed")]);
    const offered = offeredTools(ctx.rt);
    if (first === "completed" && !offered.includes("apply_patch")) {
      const ignored = [...ctx.rt.rawOf("configWarning"), ...ctx.rt.rawOf("warning")]
        .some((message) => JSON.stringify(message.params ?? "").includes("include_apply_patch_tool"));
      applyPatchMissing = `Workstation asks for apply_patch (include_apply_patch_tool: true) but the runtime offered no apply_patch tool (offered: ${offered.join(", ")})`
        + (ignored ? "; the runtime reports include_apply_patch_tool as an ignored setting" : "")
        + "; it offers apply_patch only for models whose catalogue entry sets apply_patch_tool_type, which the models of an app-managed provider do not";
      throw new Error(applyPatchMissing);
    }
    const { request, respond } = await pending;
    expect((request.params as { itemId?: string }).itemId).toBe("patch-1");
    respond({ decision: "accept" });
    await completed;
  });

  contract("item/fileChange/outputDelta", async () => {
    // event-mapper.ts:193-198 reads itemId and delta.
    if (applyPatchMissing) throw new Error(`produced only by apply_patch: ${applyPatchMissing}`);
    await ctx.rt.waitForNotification("item/fileChange/outputDelta", () => true, 10_000);
  });

  contract("item/tool/requestUserInput", async () => {
    // Declared in protocol.ts:399-407; Workstation has no handler for it in
    // codexServerRequestApprovals.ts, so the shape is checked against the
    // generated ToolRequestUserInputParams. The runtime offers the tool outside
    // Plan mode only with the default_mode_request_user_input feature.
    await ctx.rt.client.configValueWrite("features.default_mode_request_user_input", true);
    ctx.rt.setApprovalPolicy("never");
    const threadId = await ctx.rt.startThread();
    const turn = await ctx.rt.startScriptedTurn(threadId, "ask");
    const { request, respond } = await ctx.rt.waitForServerRequest("item/tool/requestUserInput");
    const params = request.params as Record<string, any>;
    expect(params.threadId).toBe(threadId);
    expect(params.itemId).toBe("ask-1");
    expect(params.questions[0].id).toBe("q1");
    respond({ answers: { q1: { answers: ["A"] } } });
    await ctx.rt.waitForTurnCompleted(turn.id);
    expect(toolOutput(ctx.rt, "ask-1")).toContain("\"A\"");
  });

  contract("item/tool/call", async () => {
    // Dynamic tools are passed at thread start (app-server-client.ts:2212,2238).
    // Workstation has no handler for the request; the shape is checked against
    // the generated DynamicToolCallParams/Response.
    const threadId = await ctx.rt.client.startThreadWithConfig(STUB_MODEL, ctx.rt.modelProvider, null, ctx.rt.workspace, null, null, [
      { name: "contract_dynamic", description: "Contract dynamic tool.", inputSchema: { type: "object", properties: { value: { type: "number" } } } } as never,
    ]);
    const turn = await ctx.rt.startScriptedTurn(threadId, "dynamic");
    const { request, respond } = await ctx.rt.waitForServerRequest("item/tool/call");
    const params = request.params as Record<string, any>;
    expect(params.threadId).toBe(threadId);
    expect(params.callId).toBe("dyn-1");
    expect(params.tool).toBe("contract_dynamic");
    expect(params.arguments).toEqual({ value: 1 });
    respond({ contentItems: [{ type: "inputText", text: "dynamic result" }], success: true });
    await ctx.rt.waitForTurnCompleted(turn.id);
    expect(toolOutput(ctx.rt, "dyn-1")).toContain("dynamic result");
  });

  notReachable("applyPatchApproval");
  notReachable("execCommandApproval");
});

// ---------------------------------------------------------------------------
// 8. MCP.
// ---------------------------------------------------------------------------

groupDescribe("mcp")("mcp", () => {
  const ctx = useRuntime("mcp");
  groupCompleted("mcp");
  let oauthCode = "";

  setUp("mcp", ctx, async () => {
    ctx.rt.scripts.set("mcp", (_body, answered) => {
      if (!answered.has("mcp-1")) return functionCall("mcp-1", "progress", {}, `mcp__${STUB_MCP_SERVER}`);
      return textResponse("MCP tool done.");
    });
    // A loopback OAuth authorization server for an HTTP MCP entry.
    ctx.rt.backend = (request) => {
      const path = request.path.replace(/\?.*$/, "");
      const base = ctx.rt.baseUrl;
      if (path.startsWith("/.well-known/oauth-protected-resource")) {
        return { type: "json", httpStatus: 200, body: { resource: `${base}/oauth-mcp`, authorization_servers: [base] } };
      }
      if (path.startsWith("/.well-known/oauth-authorization-server") || path.startsWith("/.well-known/openid-configuration")) {
        return { type: "json", httpStatus: 200, body: {
          issuer: base,
          authorization_endpoint: `${base}/oauth/authorize`,
          token_endpoint: `${base}/oauth/token`,
          registration_endpoint: `${base}/oauth/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        } };
      }
      if (path === "/oauth/register") {
        const body = request.body as { redirect_uris?: string[] } | undefined;
        return { type: "json", httpStatus: 201, body: { client_id: "contract-client", redirect_uris: body?.redirect_uris ?? [], token_endpoint_auth_method: "none" } };
      }
      if (path === "/oauth/token") {
        return { type: "json", httpStatus: 200, body: { access_token: "contract-placeholder", token_type: "Bearer", expires_in: 3600, refresh_token: "contract-placeholder" } };
      }
      if (path.startsWith("/oauth-mcp")) {
        return { type: "json", httpStatus: 401, body: { error: "unauthorized" } };
      }
      return undefined;
    };
  }, 30_000);

  contract("config/mcpServer/reload", async () => {
    // app-server-client.ts:2851-2853 and the MCP mirror (2990-3070) write
    // mcp_servers.<name> and reload; the response is an empty object.
    // Startup status is reported per loaded thread, so load one first.
    await ctx.rt.startThread();
    await ctx.rt.registerStubMcpServer();
    expect(await ctx.rt.client.mcpServerReload()).toEqual({});
  });

  contract("mcpServer/startupStatus/updated", async () => {
    // app-server-client.ts:3090-3094 reads name and status.
    const params = await ctx.rt.waitForNotification("mcpServer/startupStatus/updated", (p) => p?.name === STUB_MCP_SERVER && p?.status === "ready");
    expect(params.status).toBe("ready");
  });

  contract("mcpServerStatus/list", async () => {
    // mcp-service.ts:182 sends { detail: "toolsAndAuthOnly" }; mcp-service.ts:386
    // reads name, tools, resources and authStatus.
    const response = await ctx.rt.client.mcpServerStatusList({ detail: "toolsAndAuthOnly" });
    const server = response.data.find((entry) => entry.name === STUB_MCP_SERVER);
    expect(server).toBeTruthy();
    expect(Object.keys(server!.tools)).toContain("echo");
    const state = McpService.toToolConnectionState(server!);
    expect(state.status).not.toBe("failed");
  });

  let toolThread = "";
  contract("mcpServer/tool/call", async () => {
    // mcp-service.ts:342-366 starts an ephemeral tool thread
    // (app-server-client.ts:2258-2305) and sends { threadId, server, tool, arguments }.
    toolThread = await ctx.rt.client.startMcpToolThread({ model: STUB_MODEL, modelProvider: ctx.rt.modelProvider, cwd: ctx.rt.workspace });
    const result = await ctx.rt.client.mcpServerToolCall({ threadId: toolThread, server: STUB_MCP_SERVER, tool: "echo", arguments: { text: "contract" } });
    expect(result.content).toEqual([{ type: "text", text: "echo:contract" }]);
  });

  contract("mcpServer/resource/read", async () => {
    // mcp-service.ts:368-383 sends { threadId, server, uri } and reads contents.
    const result = await ctx.rt.client.mcpResourceRead({ threadId: toolThread, server: STUB_MCP_SERVER, uri: "contract://note" });
    expect(result.contents[0]).toMatchObject({ uri: "contract://note", text: "contract resource" });
  });

  contract("mcpServer/elicitation/request", async () => {
    // codexServerRequestApprovals.ts:915-944 recognises the MCP tool-call
    // approval form (mode, _meta.codex_approval_kind, serverName, message)
    // and answers { action, content, _meta }.
    ctx.rt.setApprovalPolicy("on-request");
    ctx.rt.access = { ...ctx.rt.access, sandboxMode: "workspace-write" };
    const threadId = await ctx.rt.startThread();
    const turn = await ctx.rt.startScriptedTurn(threadId, "mcp");
    const { request, respond } = await ctx.rt.waitForServerRequest("mcpServer/elicitation/request");
    const params = request.params as Record<string, any>;
    expect(params.threadId).toBe(threadId);
    expect(params.serverName).toBe(STUB_MCP_SERVER);
    expect(typeof params.message).toBe("string");
    expect(params.mode).toBe("form");
    expect(params._meta?.codex_approval_kind).toBe("mcp_tool_call");
    respond({ action: "accept", content: null, _meta: null });
    await ctx.rt.waitForTurnCompleted(turn.id);
  });

  contract("item/mcpToolCall/progress", async () => {
    // event-mapper.ts:199-203 reads itemId and message.
    const output = toolOutput(ctx.rt, "mcp-1") ?? "";
    if (output.includes("token=none")) {
      throw new Error("the runtime sent no progressToken with tools/call, so an MCP server cannot report progress");
    }
    let params;
    try {
      params = await ctx.rt.waitForNotification("item/mcpToolCall/progress", () => true, 10_000);
    } catch (error) {
      throw new Error(`${reasonOf(error)}; the stub MCP server received a progressToken and sent notifications/progress before answering`);
    }
    expect(params.message).toBe("contract progress");
  });

  contract("mcpServer/oauth/login", async () => {
    // mcp-service.ts:331-337 sends { name, scopes: null } and returns
    // authorizationUrl to the browser.
    await ctx.rt.client.configBatchWrite({ edits: [
      { keyPath: "mcp_oauth_credentials_store", value: "file", mergeStrategy: "upsert" },
      { keyPath: "mcp_servers.contract-oauth", value: { url: `${ctx.rt.baseUrl}/oauth-mcp` }, mergeStrategy: "upsert" },
    ] } as never);
    await ctx.rt.client.mcpServerReload();
    const { authorizationUrl } = await ctx.rt.client.mcpServerOauthLogin({ name: "contract-oauth", scopes: null });
    const url = new URL(authorizationUrl);
    expect(url.origin).toBe(ctx.rt.baseUrl);
    const redirect = url.searchParams.get("redirect_uri");
    const state = url.searchParams.get("state");
    expect(redirect).toBeTruthy();
    oauthCode = `${redirect}?code=contract-code&state=${encodeURIComponent(state ?? "")}`;
  });

  contract("mcpServer/oauthLogin/completed", async () => {
    // app-server-client.ts:3096 and 3117-3135 read name, success and error.
    if (!oauthCode) throw new Error("no authorization URL from mcpServer/oauth/login");
    await fetch(oauthCode).catch(() => undefined);
    const params = await ctx.rt.waitForNotification("mcpServer/oauthLogin/completed", (p) => p?.name === "contract-oauth");
    expect(params.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 9. Account.
// ---------------------------------------------------------------------------

groupDescribe("account")("account", () => {
  // A ChatGPT-style login with placeholder tokens; the backend is the stub.
  const chatGpt = useRuntime("account", { chatGptAccount: true });
  groupCompleted("account");
  let loginId = "";

  setUp("account", chatGpt, () => {
    chatGpt.rt.backend = (request) => request.path.startsWith("/backend-api/wham/usage")
      ? { type: "json", httpStatus: 200, body: {
          plan_type: "plus",
          rate_limit: {
            allowed: true,
            limit_reached: false,
            primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_after_seconds: 600, reset_at: 1_900_000_000 },
            secondary_window: null,
          },
          credits: { has_credits: false, unlimited: false, balance: "0" },
        } }
      : undefined;
  });

  contract("account/rateLimits/read", async () => {
    // usageLimitResumeRuntime.ts:18 via service.ts:1241-1244 sends
    // { excludeResetCreditDetails: true }; usageLimitResume.ts:53-63 reads
    // ordinaryUsageAllowed, rateLimits(.primary.usedPercent) and rateLimitsByLimitId.
    const read = await chatGpt.service.readAccountRateLimits();
    expect(read.rateLimits.primary?.usedPercent).toBe(12);
    expect(["available", "exhausted", "unknown"]).toContain(usageAllowance(read));
  });

  contract("account/login/start", async () => {
    // providers.ts:360 via app-server-client.ts:2921-2929 sends
    // { type: "chatgpt" } and reads loginId and authUrl.
    const login = await chatGpt.rt.client.loginWithChatGPT();
    expect(typeof login.loginId).toBe("string");
    expect(new URL(login.authUrl).searchParams.get("redirect_uri")).toContain("localhost");
    loginId = login.loginId;
  });

  contract("account/login/cancel", async () => {
    // providers.ts:361 via app-server-client.ts:2942-2944 sends { loginId }.
    // The pending login then ends: providers.ts:80-100 clears the pending flow
    // when account/login/completed names this loginId.
    await chatGpt.rt.client.cancelLogin(loginId);
    const completed = await chatGpt.rt.waitForNotification("account/login/completed", (p) => p?.loginId === loginId);
    expect(completed.success).toBe(false);
  });

  describe("api-key account", () => {
    // Workstation's opt-in API-key login runs inside connect
    // (app-server-client.ts:2977-2984): a client built with a key logs in
    // before its first request.
    const apiKey = useRuntime("account", { apiKey: "contract-test-placeholder", provisionProvider: false });

    contract("account/login/completed", async () => {
      // providers.ts:80-100 reads loginId, success and error.
      const params = await apiKey.rt.waitForNotification("account/login/completed", () => true);
      expect(params.success).toBe(true);
      expect(params.error ?? null).toBeNull();
    });

    contract("account/updated", async () => {
      // Declared in protocol.ts:117-146; delivered through validation.
      const params = await apiKey.rt.waitForNotification("account/updated", () => true);
      expect(params.authMode).toBe("apikey");
    });

    contract("account/read", async () => {
      // providers.ts:403-404 and 417-418 send { refreshToken: false } and read
      // account.type (and email for ChatGPT accounts).
      const { account } = await apiKey.rt.client.getAccount(false);
      expect(account?.type).toBe("apiKey");
    });

    contract("account/logout", async () => {
      // providers.ts:655 via app-server-client.ts:2946-2948 sends no params.
      await apiKey.rt.client.logout();
      const { account } = await apiKey.rt.client.getAccount(false);
      expect(account).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// 10. Platform.
// ---------------------------------------------------------------------------

groupDescribe("platform")("platform", () => {
  const ctx = useRuntime("platform");
  groupCompleted("platform");

  contract("windowsSandbox/setupStart", async () => {
    // server/routes/ipc.ts:1301 sends { mode } and reads started.
    const result = await ctx.rt.client.windowsSandboxSetupStart({ mode: "unelevated" });
    expect(typeof result.started).toBe("boolean");
  });

  contract("windowsSandbox/setupCompleted", async () => {
    // ipc.ts:1281-1291 reads mode, success and error.
    const params = await ctx.rt.waitForNotification("windowsSandbox/setupCompleted", (p) => p?.mode === "unelevated");
    expect(typeof params.success).toBe("boolean");
  });
});

// Keep the group order documented in contract-methods.ts in sync with this file.
const DESCRIBED: ContractGroup[] = [
  "providers-and-models", "connection-and-config", "threads", "goals-and-caller-policy",
  "turns-and-streaming", "background-terminals", "server-requests", "mcp", "account", "platform",
];
test("groups run in the documented order", () => {
  expect(DESCRIBED).toEqual(Object.keys(CONTRACT_GROUPS) as ContractGroup[]);
});
