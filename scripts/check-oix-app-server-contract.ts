import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { CodexAppServerClient, CodexRuntimeAccessSnapshot } from "../src/lib/codex/app-server-client";

// Snapshot of the consumer contract, deliberately independent of generated
// types and application constants (a disappearing consumer is also a change).
const inventory = {
  ClientRequest: `
    initialize account/login/start account/login/cancel account/logout account/read account/rateLimits/read
    thread/start thread/resume thread/fork thread/name/set thread/archive thread/unarchive thread/list
    thread/read thread/turns/list thread/loaded/list thread/queue/list thread/settings/update
    thread/goal/set thread/goal/get thread/goal/clear thread/goal/document/get thread/goal/document/set
    thread/goal/document/create agent/callerPolicy/read agent/callerPolicy/repair
    thread/backgroundTerminals/clean thread/backgroundTerminals/status thread/backgroundTerminals/list
    skills/list skills/config/write windowsSandbox/setupStart turn/start turn/steer turn/interrupt
    config/read config/value/write config/batchWrite config/mcpServer/reload mcpServerStatus/list
    mcpServer/oauth/login mcpServer/tool/call mcpServer/resource/read model/list
    interpreter/provider/list interpreter/provider/set interpreter/model/list interpreter/model/set
    interpreter/harness/list interpreter/harness/set`,
  ClientNotification: "initialized",
  ServerNotification: `
    thread/started skills/changed turn/started turn/completed turn/plan/updated item/started item/completed
    item/plan/delta rawResponseItem/completed item/agentMessage/delta item/reasoning/summaryTextDelta
    item/reasoning/summaryPartAdded item/reasoning/textDelta thread/compacted item/commandExecution/outputDelta
    item/commandExecution/terminalInteraction item/fileChange/outputDelta item/mcpToolCall/progress error
    mcpServer/oauthLogin/completed mcpServer/startupStatus/updated thread/name/updated account/login/completed
    account/updated windowsSandbox/setupCompleted thread/goal/updated thread/goal/cleared`,
  ServerRequest: `
    item/commandExecution/requestApproval item/fileChange/requestApproval item/tool/requestUserInput
    mcpServer/elicitation/request item/tool/call applyPatchApproval execCommandApproval`,
};

const run = promisify(execFile);
const expectedTypes = resolve(dirname(fileURLToPath(import.meta.url)), "../server/handlers/codex-generated-types");
const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const namesFor = (kind: keyof typeof inventory) => inventory[kind].trim().split(/\s+/);

async function expectRpcRefusal(operation: Promise<unknown>) {
  await assert.rejects(operation, (error: unknown) =>
    error instanceof Error && "code" in error && typeof error.code === "number" &&
    error.code !== -32601 && /\S/.test(error.message),
  "expected a correlated runtime refusal, not an unknown method or transport error");
}

async function binaryHash(path: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}

async function typeTree(root: string, prefix = ""): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory() && !["json", "compiled"].includes(relative)) {
      for (const [name, digest] of await typeTree(root, relative)) files.set(name, digest);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.set(relative, hash(await readFile(join(root, relative))));
    }
  }
  return files;
}

async function checkTypes(binary: string, root: string, env: NodeJS.ProcessEnv) {
  const stable = join(root, "stable-ts");
  const experimental = join(root, "experimental-ts");
  for (const [out, options] of [[stable, []], [experimental, ["--experimental"]]] as const) {
    await run(binary, ["app-server", "generate-ts", "--out", out, ...options], { env, timeout: 30_000 });
  }

  const methods = await import("../src/lib/codex/protocol");
  const consumer = {
    ClientRequest: Object.values(methods.CLIENT_METHOD),
    ClientNotification: Object.values(methods.CLIENT_NOTIFICATION_METHOD),
    ServerNotification: [...Object.values(methods.SERVER_METHOD), "thread/goal/updated", "thread/goal/cleared"],
    ServerRequest: Object.values(methods.SERVER_REQUEST_METHOD),
  };
  const counts = { ClientRequest: 50, ClientNotification: 1, ServerNotification: 27, ServerRequest: 7 };
  for (const kind of Object.keys(inventory) as (keyof typeof inventory)[]) {
    const names = namesFor(kind);
    assert.equal(new Set(names).size, counts[kind], `duplicate or missing ${kind} inventory entry`);
    assert.deepEqual([...consumer[kind]].sort(), names.slice().sort(), `${kind} consumer inventory drift`);
    const declaration = await readFile(join(experimental, `${kind}.ts`), "utf8");
    const declared = new Set(Array.from(declaration.matchAll(/(?:\bmethod|"method")\s*:\s*"([^"]+)"/g), (match) => match[1]));
    assert.deepEqual(names.filter((name) => !declared.has(name)), [], `runtime ${kind} names missing`);
  }
  console.log("Declared method coverage: 50 client requests, 1 client notification, 27 server notifications, 7 server requests");

  // Workstation generates this non-experimental tree from its own runtime pin.
  // Use that existing tree; generating both sides from the candidate would
  // turn a compatibility check into a comparison with itself.
  const expected = await typeTree(expectedTypes);
  assert(expected.has("ClientRequest.ts"), "prepare Workstation's pinned generated types first");
  const actual = await typeTree(stable);
  const missing = [...expected.keys()].filter((name) => !actual.has(name)).sort();
  const added = [...actual.keys()].filter((name) => !expected.has(name)).sort();
  const changed = [...actual.keys()].filter((name) => expected.has(name) && actual.get(name) !== expected.get(name)).sort();
  console.log(JSON.stringify({ generatedTypes: { workstation: expected.size, runtime: actual.size, missing, added, changed } }));
  assert(!(missing.length || added.length || changed.length), "runtime stable TypeScript differs from Workstation's pinned tree");
}

const access: CodexRuntimeAccessSnapshot = {
  sandboxMode: "workspace-write", readAccessMode: "full-system", networkAccess: false,
  macosTempAccess: false, macosScreenshotAccess: false,
};

async function checkSelection(client: CodexAppServerClient) {
  const providers = await client.interpreterProviderList({ includeUnconfigured: true });
  assert(providers.data.some((provider) => provider.id === "anthropic"));
  const models = await client.interpreterModelList({ modelProvider: "anthropic" });
  const selected = models.data.find((model) => model.isDefault);
  assert(selected?.id && selected.displayName, "missing default model in provider catalog");
  const generic = await client.modelList({ modelProvider: "anthropic" });
  assert(generic.data.some((model) => model.id === selected.id), "model/list disagrees with provider catalog");
  await client.interpreterProviderSet({ providerId: "anthropic" });
  await client.interpreterModelSet({ model: selected.id });
  const harnesses = await client.interpreterHarnessList({ providerId: "anthropic" });
  const harness = harnesses.data.find((entry) => entry.id) ?? harnesses.data[0];
  assert(harness?.label, "missing selectable harness");
  await client.interpreterHarnessSet({ harness: harness.id ?? null });
  const { config } = await client.configRead({});
  assert.equal(config.model_provider, "anthropic");
  assert.equal(config.model, selected.id);
  assert.equal(config.harness ?? null, harness.id ?? null);
  console.log(JSON.stringify({ provider: config.model_provider, model: config.model, harness: config.harness ?? null }));
}

async function checkLive(binary: string, version: string, root: string, env: NodeJS.ProcessEnv) {
  const { CodexAppServerClient, StdioJsonRpcTransport } = await import("../src/lib/codex/app-server-client");
  const { spawnInterpreterAppServerForTest } = await import("../src/lib/codex/test-fixtures/interpreter-app-server-test-binary");
  const { ScriptedLocalProvider } = await import("../src/lib/codex/test-fixtures/scripted-local-provider");
  const { NotificationRecorder } = await import("../src/lib/codex/test-fixtures/notification-recorder");
  const { verifyGoalDocument } = await import("../src/lib/codex/goal-document");
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const codeHome = join(root, "oix");
  const requests = new Set<string>();
  const emitted = new Set<string>();
  const goalUpdateIds = new Set<string>();
  class ContractTransport extends StdioJsonRpcTransport {
    override send(line: string): void {
      const { method } = JSON.parse(line) as { method?: string };
      if (method) requests.add(method);
      super.send(line);
    }
  }
  const transport = new ContractTransport(
    (_command, args, isolated) => spawnInterpreterAppServerForTest(args, {
      ...env, CODEX_HOME: codeHome, INTERPRETER_HOME: codeHome,
      HOME: join(codeHome, "home"), PATH: isolated.PATH,
    }, {}, binary),
    codeHome,
    async () => access,
    async () => ({ binaryPath: binary, version, packageDir: dirname(dirname(binary)), source: "development" }),
  );
  const client = new CodexAppServerClient(transport, null, async () => access);
  let expired = false;
  const watchdog = setTimeout(() => {
    expired = true;
    void transport.stop();
  }, 90_000);
  const recorder = new NotificationRecorder(client);
  const dispose = client.subscribe((notification) => {
    emitted.add(notification.method);
    if (notification.method === "thread/goal/updated" && typeof notification.params.goalId === "string") {
      goalUpdateIds.add(notification.params.goalId);
    }
  });
  const stub = new ScriptedLocalProvider();
  try {
    await client.ensureConnected();
    await checkSelection(client);

    const model = "contract-loopback-model";
    const provider = "contract-loopback";
    stub.setScenario({
      name: "contract",
      modelsResponse: { object: "list", data: [{ id: model, object: "model", created: 0, owned_by: "fixture" }] },
      responseBehavior: { type: "text-success", deltas: ["fixture"], finalText: "fixture" },
    });
    const baseUrl = await stub.start();
    await client.configValueWrite(`model_providers.${provider}`, { name: provider, base_url: baseUrl, wire_api: "responses" });
    await client.configValueWrite("web_search", "disabled");
    await client.interpreterHarnessSet({ harness: null });
    const threadId = await client.startThread(model, provider, null, workspace);
    const userMessageId = randomUUID();
    const turn = await client.startTurn({ threadId, model, cwd: workspace, message: "Reply with fixture text.", clientUserMessageId: userMessageId });
    const completed = await recorder.waitForTurnCompleted(turn.id, 15_000);
    assert(completed && "turn" in completed.params);
    assert.equal(completed.params.turn.status, "completed");
    assert(recorder.getAgentMessageDeltas(turn.id).length > 0);
    assert(stub.getCapturedRequests().some(({ method, path, body }) =>
      method === "POST" && path.endsWith("/responses") &&
      (body as { model?: string } | null)?.model === model));
    const listed = await client.threadList({
      includeEmptyPreview: true, useStateDbOnly: true, includeAttachedThreads: true,
      archived: false, modelProviders: [], sourceKinds: [
        "cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview",
        "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown",
      ],
    });
    assert.equal(listed.completeStateDbList, true);
    assert(listed.data.some((thread) => thread.id === threadId));
    assert.equal((await client.threadRead({ threadId, includeTurns: false })).thread.id, threadId);
    assert((await client.threadTurnsList({ threadId })).data.some((item) => item.id === turn.id));
    assert((await client.threadLoadedList()).data.includes(threadId));
    assert(Array.isArray((await client.threadQueueList({ threadId })).data));

    const owned = await client.agentCallerPolicyRead({ threadId });
    assert.equal(owned.threadId, threadId);
    assert.equal(owned.contractVersion, 1);
    assert.equal(owned.availability, "available");
    assert(owned.ownerIdentity && owned.policyGeneration);
    const values = { interpreterCliPath: "/contract-fixture" };
    const denied = await client.agentCallerPolicyRepair({
      threadId, expectedOwnerIdentity: "fixture-wrong-owner", expectedPolicyGeneration: owned.policyGeneration, values,
    });
    assert.equal(denied.repaired, false);
    assert.equal(denied.unavailableReason, "caller_not_owner");
    const repair = await client.agentCallerPolicyRepair({
      threadId, expectedOwnerIdentity: owned.ownerIdentity, expectedPolicyGeneration: owned.policyGeneration, values,
    });
    assert(repair.repaired, `idle caller-policy repair refused: ${repair.unavailableReason}`);
    assert.equal((await client.agentCallerPolicyRead({ threadId })).keyPresence?.interpreterCliPath, true);

    const existing = await client.threadGoalGet({ threadId });
    assert.equal(existing.goal, null);
    const document = "Contract fixture 🧪\n" + "This is a synthetic Goal.\n".repeat(180);
    const created = await client.threadGoalDocumentCreate({
      threadId, creationId: randomUUID(), objective: "Contract fixture", document,
      status: "active", precondition: { kind: "absent", admissionState: "noGoal" },
    });
    const read = await client.threadGoalDocumentGet({ threadId });
    verifyGoalDocument(threadId, read.document, read.content);
    assert.equal(read.content, document);
    const revision = created.revision;
    const expected = {
      expectedGoalId: revision.goalId, expectedStatus: "active" as const,
      expectedMissionRevision: revision.missionRevision, expectedLifecycleRevision: revision.lifecycleRevision,
    };
    const updated = document + "Updated.";
    await client.threadGoalDocumentSet({ threadId, document: updated, ...expected });
    const updatedGoal = await client.threadGoalGet({ threadId });
    assert(updatedGoal.revision);
    assert(updatedGoal.revision.missionRevision > revision.missionRevision);
    await expectRpcRefusal(client.threadGoalRevisionSet({ threadId, status: "paused", ...expected }));
    const paused = await client.threadGoalRevisionSet({ threadId, status: "paused",
      expectedGoalId: updatedGoal.revision.goalId,
      expectedStatus: "active",
      expectedMissionRevision: updatedGoal.revision.missionRevision,
      expectedLifecycleRevision: updatedGoal.revision.lifecycleRevision,
    });
    assert.equal(paused.goal.status, "paused");
    assert(goalUpdateIds.has(revision.goalId), "Goal update did not carry the immutable Goal ID");
    const reread = await client.threadGoalDocumentGet({ threadId });
    verifyGoalDocument(threadId, reread.document, reread.content);
    assert.equal(reread.content, updated);

    const terminals = await client.threadBackgroundTerminalsList({ threadId });
    assert.deepEqual(terminals.data, []);
    assert.equal(terminals.nextCursor, null);
    const terminal = await client.threadBackgroundTerminalsStatus({
      threadId, turnId: turn.id, itemId: randomUUID(), nativeProcessId: randomUUID(), maxWaitMs: 0,
    });
    assert.equal(terminal.phase, "unknown");
    assert.equal(terminal.exitCode, null);
    await client.threadBackgroundTerminalsClean(threadId);
    await expectRpcRefusal(client.threadGoalClear({ threadId }));
    assert.deepEqual((await client.threadGoalGet({ threadId })).revision, paused.revision);
    await client.threadGoalClear({
      threadId, expectedGoalId: paused.revision.goalId, expectedStatus: paused.revision.status,
      expectedMissionRevision: paused.revision.missionRevision, expectedLifecycleRevision: paused.revision.lifecycleRevision,
    });
    assert.equal((await client.threadGoalGet({ threadId })).goal, null);

    await client.threadSetName({ threadId, name: "Fixture thread" });
    assert.equal((await client.threadRead({ threadId })).thread.name, "Fixture thread");
    const forkId = await client.forkThread(threadId, turn.id, provider, model, workspace);
    assert.notEqual(forkId, threadId);
    assert.equal(await client.resumeThread(threadId, provider, model, workspace), threadId);
    await client.threadSettingsUpdate({ threadId, model, effort: "low" });
    await client.threadArchive({ threadId: forkId });
    await client.threadUnarchive({ threadId: forkId });

    const configEdits = [{ keyPath: "model_reasoning_effort", value: "low", mergeStrategy: "upsert" as const }];
    await client.configBatchWrite({ edits: configEdits });
    assert.equal((await client.configRead({})).config.model_reasoning_effort, "low");
    assert(Array.isArray((await client.skillsList({ cwds: [workspace] })).data));
    const skillDir = join(codeHome, "skills", "contract-fixture");
    await mkdir(skillDir, { recursive: true });
    const skill = join(skillDir, "SKILL.md");
    await writeFile(skill, "---\nname: contract-fixture\ndescription: Synthetic contract fixture.\n---\nDo nothing.\n");
    await client.skillsConfigWrite({ path: skill, enabled: false });
    await client.mcpServerReload();
    assert.deepEqual((await client.mcpServerStatusList({ detail: "toolsAndAuthOnly" })).data, []);
    await expectRpcRefusal(client.mcpServerToolCall({ threadId, server: "missing-fixture", tool: "none", arguments: null }));
    await expectRpcRefusal(client.mcpResourceRead({ threadId, server: "missing-fixture", uri: "fixture://absent" }));
    await expectRpcRefusal(client.mcpServerOauthLogin({ name: "missing-fixture" }));
    assert.equal((await client.getAccount()).account, null);
    await expectRpcRefusal(client.accountRateLimitsRead());
    // Only create and cancel a local callback listener. Never visit the URL,
    // supply an OAuth credential, or authorize the disposable runtime.
    const login = await client.loginWithChatGPT();
    assert(login.loginId);
    await client.cancelLogin(login.loginId);
    await client.logout();
    await expectRpcRefusal(client.windowsSandboxSetupStart({ mode: "unelevated", cwd: "not-absolute" }));
    await expectRpcRefusal(client.steerTurn({ threadId, turnId: randomUUID(), message: "No active fixture turn." }));
    // The completed fixture has no live process to interrupt.
    await expectRpcRefusal(client.interruptTurn(threadId, turn.id));

    for (const name of ["thread/started", "turn/started", "turn/completed", "item/agentMessage/delta",
      "item/started", "item/completed", "thread/goal/updated", "thread/goal/cleared", "thread/name/updated",
      "account/login/completed", "account/updated"]) {
      assert(emitted.has(name), `missing actual app-server notification: ${name}`);
    }
    assert.deepEqual([...namesFor("ClientRequest"), ...namesFor("ClientNotification")]
      .filter((name) => !requests.has(name)), [], "client wire methods not exercised");
    assert(!expired, "live app-server contract exceeded its time budget");
    console.log(JSON.stringify({ syntheticAdmission: "turn completed", model, threadId, turnId: turn.id,
      clientUserMessageId: userMessageId }));
  } finally {
    clearTimeout(watchdog);
    dispose();
    recorder.dispose();
    await transport.stop();
    await stub.stop();
    console.log(JSON.stringify({ wireRequestsAndNotifications: [...requests].sort(), wireServerNotifications: [...emitted].sort() }));
  }
}

async function main() {
  assert.equal(process.argv.length, 3, "usage: bun scripts/check-oix-app-server-contract.ts /path/to/interpreter");
  // No network except the synthetic model listener. Make an unsafe invocation
  // fail closed rather than sending an accidental real provider request.
  assert.equal(process.platform, "linux", "run the contract in an isolated Linux network namespace");
  const interfaces = networkInterfaces();
  assert(Object.values(interfaces).flat().some((address) => address?.address === "127.0.0.1"), "loopback must be up");
  assert(Object.values(interfaces).flat().every((address) => address?.internal), "only loopback may be connected");
  const binary = await realpath(process.argv[2]);
  const root = await mkdtemp(join(tmpdir(), "oix-app-server-contract-"));
  const env = { PATH: "/usr/bin:/bin", HOME: root, INTERPRETER_HOME: join(root, "workstation"),
    XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"), TZ: "UTC" };
  try {
    // Before importing Workstation code: config and optional tool setup resolve
    // home and feature flags from process.env as well as the child environment.
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, env);
    const { stdout } = await run(binary, ["--version"], { env, timeout: 10_000 });
    const version = stdout.trim().match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0];
    assert(version, "runtime did not report a version");
    console.log(JSON.stringify({ runtime: stdout.trim(), sha256: await binaryHash(binary) }));
    const errors: unknown[] = [];
    for (const check of [() => checkLive(binary, version, root, env), () => checkTypes(binary, root, env)]) {
      try { await check(); } catch (error) { errors.push(error); console.error(error); }
    }
    assert(!errors.length, `${errors.length} app-server contract checks failed`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Importing the Workstation client also loads application modules that can
// keep event-loop handles open. This standalone CLI owns its process; exit
// only after the app-server, stub and disposable home have been cleaned up.
let status = 0;
try {
  await main();
} catch (error) {
  console.error(error);
  status = 1;
}
await Promise.all([process.stdout, process.stderr].map(
  (stream) => new Promise<void>((done) => stream.write("", () => done())),
));
process.exit(status);
