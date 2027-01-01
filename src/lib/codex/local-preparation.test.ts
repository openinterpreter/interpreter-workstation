import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { nativeLocalProfile } from "../../../shared/nativeLocal";
import { getMainAgentBaseInstructions, getSimpleLocalBaseInstructions } from "../../../server/utils/mainAgentPrompt";
import { LocalPreparation } from "../../../server/utils/localPreparation";
import { CodexAppServerClient, type JsonRpcTransport } from "./app-server-client";

const model = "unsloth/Qwen3-1.7B-GGUF:Q4_K_M";
const other = "example/Other-GGUF:Q4";
const catalog = { engineAvailable: true, models: [model, other].map(id => ({ id, displayName: "Example", sizeBytes: 100, downloaded: true })) };
const selected = { model, catalog };

function fixture() {
  const frames: { id: number; method: string; params: unknown }[] = [];
  let receive!: (line: string) => void;
  let disconnect!: () => void;
  let starts = 0;
  let intact = true;
  const transport: JsonRpcTransport = {
    async start() { starts++; },
    stop() { disconnect(); },
    onMessage(handler) { receive = handler; },
    onClose(handler) { disconnect = handler; },
    landingPipeIntact() { return intact; },
    send(line) {
      const frame = JSON.parse(line);
      if (frame.method === "initialize") {
        assert.equal(frame.params.clientInfo.name, "codex_ui");
        queueMicrotask(() => receive(JSON.stringify({ id: frame.id, result: { userAgent: "fixture" } })));
      } else if (frame.method !== "initialized") frames.push(frame);
    },
  };
  const client = new CodexAppServerClient(transport);
  return {
    frames, client, starts: () => starts, losePipe() { intact = false; },
    async open() {
      await client.ensureConnected();
      return client.connectedRuntimeGeneration()!;
    },
    reply(index: number, response: unknown) {
      receive(JSON.stringify({ id: frames[index].id, result: response }));
    },
    invalid(index: number) {
      receive(JSON.stringify({ id: frames[index].id, error: { code: -32602, message: "Invalid params" } }));
    },
    unsupported(index: number) {
      receive(JSON.stringify({ id: frames[index].id, error: { code: -32601, message: "Unknown method" } }));
    },
  };
}

test("no startup, reconnect, stale owner, lost pipe or unverified model preparation", async () => {
  const f = fixture();
  f.client.interpreterLocalPrepare(0, selected);
  assert.equal(f.starts(), 0);
  const owner = await f.open();
  f.client.interpreterLocalPrepare(owner, null);
  f.client.interpreterLocalPrepare(owner + 1, selected);
  f.client.interpreterLocalPrepare(owner, { model: "other", catalog });
  f.client.interpreterLocalPrepare(owner, { model, catalog: { ...catalog, engineAvailable: false } });
  for (const models of [[], [{ ...catalog.models[0], downloaded: false }], [...catalog.models, ...catalog.models]]) {
    f.client.interpreterLocalPrepare(owner, { model, catalog: { ...catalog, models } });
  }
  f.losePipe();
  f.client.interpreterLocalPrepare(owner, selected);
  f.client.shutdown();
  f.client.interpreterLocalPrepare(owner, selected);
  assert.deepEqual(f.frames, []);
  assert.equal(f.starts(), 1);
});

test("only the model crosses stdio, coalescing does not block ordinary requests or retirement", async () => {
  const f = fixture();
  const owner = await f.open();
  const selection = { ...selected, project: "synthetic", instructions: "synthetic" };
  assert.equal(f.client.interpreterLocalPrepare(owner, selection), undefined);
  f.client.interpreterLocalPrepare(owner, selected);
  const read = f.client.threadLoadedList();
  f.client.interpreterLocalPrepare(owner, null);
  f.client.interpreterLocalPrepare(owner, null);
  assert.deepEqual(f.frames.map(({ method, params }) => ({ method, params })), [
    { method: "interpreter/local/prepare", params: { model } },
    { method: "thread/loaded/list", params: {} },
    { method: "interpreter/local/prepare", params: { model: null } },
  ]);
  f.reply(1, { data: [], nextCursor: null });
  assert.deepEqual(await read, { data: [], nextCursor: null });
  f.reply(2, { ready: false });
  f.reply(0, { ready: true });
  await tick();
  f.client.interpreterLocalPrepare(owner, null);
  assert.equal(f.frames.length, 3);
  f.client.shutdown();
});

test("late failure after a changed selection cannot suppress current hints", async () => {
  const f = fixture();
  const owner = await f.open();
  f.client.interpreterLocalPrepare(owner, selected);
  f.client.interpreterLocalPrepare(owner, { model: other, catalog });
  f.unsupported(0);
  f.reply(1, { ready: false });
  await tick();
  f.client.interpreterLocalPrepare(owner, { model: other, catalog });
  f.client.interpreterLocalPrepare(owner, { model: other, catalog: { ...catalog, engineAvailable: false } });
  assert.deepEqual(f.frames.map(frame => frame.params), [{ model }, { model: other }, { model: null }]);
  f.client.shutdown();
});

test("method not found suppresses further hints only on the same connection", async () => {
  const f = fixture();
  const first = await f.open();
  f.client.interpreterLocalPrepare(first, selected);
  f.unsupported(0);
  await tick();
  f.client.interpreterLocalPrepare(first, null);
  f.client.interpreterLocalPrepare(first, { model: other, catalog });
  assert.equal(f.frames.length, 1);
  f.client.shutdown();
  const second = await f.open();
  f.client.interpreterLocalPrepare(first, selected);
  f.client.interpreterLocalPrepare(second, selected);
  f.client.interpreterLocalPrepare(first, null);
  assert.equal(f.frames.length, 2);
  assert.deepEqual(f.frames[1].params, { model });
  f.client.shutdown();
  await tick();
  assert.equal(f.starts(), 2);
});

test("disconnect during a pending hint never replays or blocks a new explicit selection", async () => {
  const f = fixture();
  const first = await f.open();
  f.client.interpreterLocalPrepare(first, selected);
  f.client.shutdown();
  await tick();
  assert.equal(f.starts(), 1);
  const second = await f.open();
  assert.equal(f.frames.length, 1);
  f.client.interpreterLocalPrepare(second, selected);
  f.unsupported(0);
  f.reply(1, { ready: "malformed" });
  await tick();
  f.client.interpreterLocalPrepare(second, null);
  assert.deepEqual(f.frames.map(frame => frame.params), [{ model }, { model }, { model: null }]);
  f.client.shutdown();
});

test("pending preparation does not serialize existing-turn input or receive its contents", async () => {
  const f = fixture();
  const generation = await f.open();
  f.client.interpreterLocalPrepare(generation, { ...selected, prefix: "simple-v1" });
  const input = f.client.steerTurn({ threadId: "existing", turnId: "turn", message: "synthetic" });
  assert.deepEqual(f.frames.map(frame => frame.method), ["interpreter/local/prepare", "turn/steer"]);
  assert.deepEqual(f.frames[0].params, { model, prefix: "simple-v1" });
  f.reply(1, { turnId: "turn" });
  assert.deepEqual(await input, { turnId: "turn" });
  f.invalid(0);
  await tick();
  assert.deepEqual(f.frames[2].params, { model });
  f.invalid(2);
  await tick();
  assert.deepEqual(f.frames.map(frame => frame.method), ["interpreter/local/prepare", "turn/steer", "interpreter/local/prepare"]);
  f.client.shutdown();
});

const saved = nativeLocalProfile(catalog.models[0]);
const stored = { profiles: [saved], defaultProfileId: saved.id };

async function desktopFixture() {
  const f = fixture();
  const generation = await f.open();
  const lifecycle = new LocalPreparation();
  const desktop = {
    session: "window", visible: true,
    current() { return desktop.visible; },
    onInactive(stop: () => void) {
      listeners.add(stop);
      return () => { listeners.delete(stop); };
    },
  };
  const listeners = new Set<() => void>();
  const observe = (snapshot = stored, list = () => f.client.interpreterLocalList()) =>
    lifecycle.observe(desktop, Promise.resolve(snapshot), () => f.client, list);
  const verified = { client: f.client, generation, model, catalog };
  return { ...f, desktop, lifecycle, listeners, observe, verified };
}

test("open coalesces profile refreshes and a pending checked list, then retires once on hide", async () => {
  const f = await desktopFixture();
  const first = f.observe();
  await tick();
  await f.observe();
  assert.deepEqual(f.frames.map(frame => frame.method), ["interpreter/local/list"]);
  f.reply(0, catalog);
  await first;
  await f.observe();
  assert.deepEqual(f.frames.map(frame => frame.params), [{}, { model }]);
  for (const hide of f.listeners) hide();
  assert.equal(f.listeners.size, 0);
  assert.deepEqual(f.frames[2].params, { model: null });
  f.client.shutdown();
});

test("a committed Local default reuses its checked receipt without reading, acquiring or creating a chat", async () => {
  const f = await desktopFixture();
  f.lifecycle.committed(f.verified);
  assert.equal(f.frames.length, 0);
  await f.observe();
  f.lifecycle.committed(f.verified);
  await f.observe();
  f.lifecycle.committed();
  assert.deepEqual(f.frames.map(frame => [frame.method, frame.params]), [
    ["interpreter/local/prepare", { model }], ["interpreter/local/prepare", { model: null }],
  ]);
  f.client.shutdown();
});

test("no implicit, fast-only, retired, duplicate, custom, inactive or stale selection", async () => {
  const f = await desktopFixture();
  const skip = () => Promise.resolve(catalog);
  for (const snapshot of [
    { ...stored, defaultProfileId: null, fastProfileId: saved.id },
    { ...stored, retiredSelections: { default: true } },
    { ...stored, profiles: [saved, saved] },
    ...[{ baseURL: "synthetic" }, { providerId: "custom" }, { harness: "unknown" },
      { codexProfileId: "ollama" }, { modelId: other }].map(change => ({ ...stored, profiles: [{ ...saved, ...change }] })),
  ]) {
    await f.lifecycle.observe(f.desktop, Promise.resolve(snapshot), () => f.client, () => {
      assert.fail("ineligible profiles never query the catalog");
    });
  }
  f.desktop.visible = false;
  await f.observe();
  f.desktop.visible = true;
  const stale = f.observe(stored, skip);
  f.lifecycle.committed();
  await stale;
  f.lifecycle.committed({ ...f.verified, generation: f.verified.generation + 1 });
  await f.observe();
  assert.deepEqual(f.frames, []);
  f.client.shutdown();
});

test("late catalog cannot warm after deselection, inactivity, project change or child replacement", async () => {
  for (const change of ["select", "hide", "project", "replace", "disconnect"]) {
    const f = await desktopFixture();
    let current = true;
    const pending = f.lifecycle.observe(f.desktop, Promise.resolve(stored), () => current ? f.client : null,
      () => f.client.interpreterLocalList());
    await tick();
    if (change === "select") f.lifecycle.committed();
    if (change === "hide") f.desktop.visible = false;
    if (change === "project") f.lifecycle.sessionChanged("window");
    if (change === "replace") current = false;
    if (change === "disconnect") f.client.shutdown();
    f.reply(0, catalog);
    await pending;
    assert.deepEqual(f.frames.map(frame => frame.method), ["interpreter/local/list"]);
    assert.equal(f.listeners.size, 0);
    f.client.shutdown();
  }
});

test("missing engine, restricted or absent model and unavailable list remain optional and bounded", async () => {
  for (const response of [null, { ...catalog, engineAvailable: false }, { ...catalog, models: [] },
    { ...catalog, models: [{ ...catalog.models[0], downloaded: false }] }]) {
    const f = await desktopFixture();
    const pending = f.observe();
    await tick();
    if (response) f.reply(0, response);
    else f.unsupported(0);
    await pending;
    await f.observe();
    assert.equal(f.frames.length, 1);
    f.client.shutdown();
  }
});

test("mode, scope and policy changes retire pending preparation without forwarding settings", async () => {
  for (const change of [{ simpleProjectPath: "example" }, { advancedMode: true },
    { codexNetworkAccess: false }, { sandboxNetworkAccess: true }, { codexSandboxMode: "read-only" as const }]) {
    const f = await desktopFixture();
    f.lifecycle.observeSettings({ agents: {}, advancedMode: false });
    f.lifecycle.committed(f.verified);
    await f.observe();
    f.lifecycle.sessionChanged("other");
    f.lifecycle.observeSettings({ agents: {}, advancedMode: false, showHelpPanelPreview: true });
    assert.equal(f.frames.length, 1);
    f.lifecycle.observeSettings({ agents: {}, advancedMode: false, ...change });
    f.invalid(0);
    await tick();
    assert.deepEqual(f.frames.map(frame => frame.params), [{ model, prefix: "simple-v1" }, { model: null }]);
    assert.equal(f.listeners.size, 0);
    f.client.shutdown();
  }
});

test("a fresh verified selection supersedes a delayed cold read and a mode change retires the old intent", async () => {
  const f = await desktopFixture();
  const pending = f.observe();
  await tick();
  f.lifecycle.committed(f.verified);
  await f.observe();
  f.reply(0, { ...catalog, engineAvailable: false });
  await pending;
  f.lifecycle.committed(f.verified);
  await f.observe({ ...stored, profiles: [{ ...saved, harness: "minimal" }] });
  assert.deepEqual(f.frames.map(frame => frame.params), [{}, { model }, { model: null }, { model }]);
  f.client.shutdown();
  assert.equal(f.listeners.size, 0);
});

test("existing picker checks may revoke a warm offer but never trigger a new preparation", async () => {
  const f = await desktopFixture();
  const { client, generation } = f.verified;
  f.lifecycle.checkOffer(client, generation, catalog);
  assert.equal(f.frames.length, 0);
  f.lifecycle.committed(f.verified);
  await f.observe();
  const denied = { ...catalog, models: [] };
  f.lifecycle.checkOffer(client, generation + 1, denied);
  f.lifecycle.checkOffer(client, generation, catalog);
  assert.equal(f.frames.length, 1);
  f.lifecycle.checkOffer(client, generation, denied);
  f.lifecycle.checkOffer(client, generation, catalog);
  assert.deepEqual(f.frames.map(frame => frame.params), [{ model }, { model: null }]);
  f.client.shutdown();
});

test("verified Simple Local on selection and cold reopen needs no project, discovery or send", async () => {
  assert.equal(createHash("sha256").update(getSimpleLocalBaseInstructions()).digest("hex"),
    "7f5cf54932a6f02f6229ddc11ffe05d83cde549949a01970c7a1eb683f91f385");
  for (const id of [
    model,
    "Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF:Q4_K_M",
    "Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF:Q4_K_M",
    "Qwen/Qwen2.5-Coder-3B-Instruct-GGUF:Q4_K_M",
  ]) {
    for (const harness of [undefined, "minimal"]) for (const cold of [false, true]) {
      const f = await desktopFixture();
      const item = { ...catalog.models[0], id };
      const offer = { engineAvailable: true, models: [item] };
      const profile = { ...nativeLocalProfile(item), harness };
      const snapshot = { profiles: [profile], defaultProfileId: profile.id };
      f.lifecycle.observeSettings({ agents: {}, advancedMode: false });
      if (!cold) f.lifecycle.committed({ ...f.verified, model: id, catalog: offer });
      const pending = f.observe(snapshot);
      await tick();
      if (cold) f.reply(0, offer);
      await pending;
      await f.observe(snapshot);
      assert.deepEqual(f.frames.map(frame => frame.method), [
        ...(cold ? ["interpreter/local/list"] : []), "interpreter/local/prepare",
      ]);
      assert.deepEqual(f.frames[f.frames.length - 1].params, { model: id, prefix: "simple-v1" });
      f.client.shutdown();
    }
  }
});

test("only an eligible observed experience can add a fixed prefix", async () => {
  assert.equal(createHash("sha256").update(getMainAgentBaseInstructions()).digest("hex"),
    "b75c6982113da7589eb627a924b3a3592870553b8b7a1ce3fcb00aeea4b050b6");
  for (const mode of ["default", "advanced", "invalid", "codex", "terminus", "unobserved"]) {
    const f = await desktopFixture();
    const advancedMode = mode === "default" ? undefined : mode === "invalid" ? "false" : mode === "advanced";
    if (mode !== "unobserved") f.lifecycle.observeSettings({ agents: {}, advancedMode: advancedMode as boolean | undefined });
    f.lifecycle.committed(f.verified);
    const harness = mode === "codex" || mode === "terminus" ? mode : undefined;
    await f.observe({ ...stored, profiles: [{ ...saved, harness }] });
    const expected = mode === "default" || mode === "advanced" ? { model, prefix: "advanced-v1" } : { model };
    assert.deepEqual(f.frames.map(frame => frame.params), [expected], mode);
    f.client.shutdown();
  }
});

test("no arbitrary prefix or retry after withdrawal, replacement, loss of ownership or method not found", async () => {
  for (const change of ["withdraw", "replace", "hidden", "lost", "unsupported", "unknown"]) {
    const f = await desktopFixture();
    f.lifecycle.observeSettings({ agents: {}, advancedMode: false });
    f.lifecycle.committed(f.verified);
    if (change === "unknown") {
      f.client.interpreterLocalPrepare(f.verified.generation, { ...selected, prefix: "other" as "simple-v1" });
    } else await f.observe();
    if (change === "withdraw") f.lifecycle.retire();
    if (change === "replace") f.client.interpreterLocalPrepare(f.verified.generation, { model: other, catalog });
    if (change === "hidden") f.desktop.visible = false;
    if (change === "lost") f.losePipe();
    if (change === "unsupported") f.unsupported(0);
    else f.invalid(0);
    await tick();
    const rest = change === "withdraw" ? [{ model: null }] : change === "replace" ? [{ model: other }] : [];
    assert.deepEqual(f.frames.map(frame => frame.params), [
      change === "unknown" ? { model } : { model, prefix: "simple-v1" }, ...rest,
    ], change);
    f.client.shutdown();
  }
});

test("other verified Local artifacts keep model-only preparation even on strict servers", async () => {
  for (const id of [
    "yuxinlu1/gemma-4-12B-agentic-fable5-composer2.5-v2-3.5x-tau2-GGUF:Q4_K_M",
    "other/Qwen3-1.7B-GGUF:Q4_K_M",
    "Qwen/Qwen2.5-Coder-3B-Instruct-GGUF:Q8_0",
  ]) {
    const f = await desktopFixture();
    const item = { ...catalog.models[0], id };
    const profile = nativeLocalProfile(item);
    f.lifecycle.observeSettings({ agents: {}, advancedMode: false });
    f.lifecycle.committed({ ...f.verified, model: id, catalog: { engineAvailable: true, models: [item] } });
    await f.observe({ profiles: [profile], defaultProfileId: profile.id });
    f.invalid(0);
    await tick();
    assert.deepEqual(f.frames.map(frame => frame.params), [{ model: id }]);
    f.client.shutdown();
  }
});
