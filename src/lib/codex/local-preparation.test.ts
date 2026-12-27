import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { nativeLocalProfile } from "../../../shared/nativeLocal";
import { LocalPreparation } from "../../../server/utils/localPreparation";
import { CodexAppServerClient, type JsonRpcTransport } from "./app-server-client";

const model = "example/Small-GGUF:Q4";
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
  f.client.interpreterLocalPrepare(generation, selected);
  const input = f.client.steerTurn({ threadId: "existing", turnId: "turn", message: "synthetic" });
  assert.deepEqual(f.frames.map(frame => frame.method), ["interpreter/local/prepare", "turn/steer"]);
  assert.deepEqual(f.frames[0].params, { model });
  f.reply(1, { turnId: "turn" });
  assert.deepEqual(await input, { turnId: "turn" });
  f.reply(0, { ready: false });
  await tick();
  assert.equal(f.frames.length, 2);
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
    { sandboxNetworkAccess: true }, { codexSandboxMode: "read-only" as const }]) {
    const f = await desktopFixture();
    f.lifecycle.observeSettings({ agents: {} });
    f.lifecycle.committed(f.verified);
    await f.observe();
    f.lifecycle.sessionChanged("other");
    f.lifecycle.observeSettings({ agents: {}, showHelpPanelPreview: true });
    assert.equal(f.frames.length, 1);
    f.lifecycle.observeSettings({ agents: {}, ...change });
    assert.deepEqual(f.frames.map(frame => frame.params), [{ model }, { model: null }]);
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
