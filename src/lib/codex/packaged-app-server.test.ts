import { afterEach, mock, test } from "bun:test";
import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { getOixRuntimeCommandDir, type OixRuntimeResolution } from "../../../server/utils/oixRuntime";
import { resolvePackagedOixAppServer } from "../../../server/utils/packagedOixAppServer";
import { CodexAppServerClient, StdioJsonRpcTransport } from "./app-server-client";

mock.module("../../../server/configStore", () => ({ getCodexApprovalPolicy: () => "on-request" }));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

function fixture(platform: "win32" | "linux", standalone = true) {
  const root = mkdtempSync(path.join(os.tmpdir(), "oix-stdio-"));
  roots.push(root);
  const resources = path.join(root, "resources");
  const home = path.join(root, "home");
  const suffix = platform === "win32" ? ".exe" : "";
  const cli = path.join(root, "installed", "bin", "interpreter" + suffix);
  const component = path.join(resources, "oix-app-server");
  const server = path.join(component, "bin", "codex-app-server" + suffix);
  const engine = path.join(component, "codex-resources", "llama.cpp", "llama-server" + suffix);
  const manifest = path.join(resources, "app.asar", "package.json");
  function put(file: string, data: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, data, { mode: 0o755 });
    return createHash("sha256").update(data).digest("hex");
  }
  const cliSha256 = put(cli, "synthetic CLI");
  const binding = standalone ? {
    platform: platform + "-x64", version: "1.2.3", cliSha256,
    serverSha256: put(server, "synthetic server"), engineSha256: put(engine, "synthetic engine"),
  } : undefined;
  put(manifest, JSON.stringify({ oixAppServer: binding }));
  const runtime: OixRuntimeResolution = {
    binaryPath: cli, source: "installed", version: "1.2.2", packageDir: path.dirname(path.dirname(cli)),
  };
  const calls: { command: string; args: string[] }[] = [];
  const messages: string[] = [];
  const transport = new StdioJsonRpcTransport((command, args) => {
    calls.push({ command, args });
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill: (): boolean => child.emit("close", 0),
    });
    child.stdin.on("data", data => {
      const request = JSON.parse(data.toString());
      messages.push(request.method);
      if (request.method === "initialize") {
        assert.equal(request.params.clientInfo.name, "codex_ui");
        assert.equal(request.params.capabilities.experimentalApi, true);
        child.stdout.write(JSON.stringify({ id: request.id, result: { userAgent: "fixture" } }) + "\n");
      }
    });
    queueMicrotask(() => child.emit("spawn"));
    return child as unknown as ChildProcessWithoutNullStreams;
  }, home, async () => ({
    sandboxMode: "workspace-write", readAccessMode: "workspace-only", networkAccess: false,
    macosTempAccess: false, macosScreenshotAccess: false,
  }), async () => runtime, selected => resolvePackagedOixAppServer(selected, resources, platform, "x64"));
  // Keep the test independent of locally prepared skill assets.
  Object.assign(transport, { installBundledSkills: async () => {} });
  return { transport, calls, messages, cli, server, engine, home, manifest, binding, runtime, put, component };
}

for (const platform of ["win32", "linux"] as const) {
  for (const standalone of [false, true]) {
    test(`${platform} ${standalone ? "standalone" : "unified CLI"} uses standard stdio and preserves the CLI`, async () => {
      const f = fixture(platform, standalone);
      // A stale installed sibling is never a capability or executable source.
      f.put(path.join(path.dirname(f.cli), path.basename(f.server)), "untrusted");
      const client = new CodexAppServerClient(f.transport);
      await client.ensureConnected();
      assert.deepEqual(f.messages, ["initialize", "initialized"]);
      assert.equal(f.calls.length, 1);
      const [{ command, args }] = f.calls;
      assert.equal(command, standalone ? f.server : f.cli);
      assert.equal(args[0], standalone ? "-c" : "app-server");
      assert.equal(args.includes("app-server"), !standalone);
      assert.deepEqual(args.slice(-2), ["--listen", "stdio://"]);
      assert.ok(args.includes('approval_policy="on-request"'));
      assert.ok(args.includes("mcp_servers={}"));
      assert.ok(args.includes("check_for_update_on_startup=false"));
      assert.equal(await f.transport.getSelectedRuntimeVersion(), standalone ? "1.2.3" : "1.2.2");
      assert.equal(realpathSync(getOixRuntimeCommandDir(f.home)), realpathSync(path.dirname(f.cli)));
      client.shutdown();
      if (standalone) {
        f.put(f.engine, "changed since first launch");
        await assert.rejects(f.transport.start(), /digest mismatch/);
        assert.equal(f.calls.length, 1);
      }
    });
  }

  test(`${platform} rejects incomplete or mismatched components before spawn without CLI fallback`, async () => {
    const f = fixture(platform);
    const reject = async () => {
      await assert.rejects(f.transport.start());
      assert.equal(f.calls.length, 0);
    };
    for (const binding of [undefined, null, { ...f.binding, platform: platform + "-arm64" },
      { ...f.binding, version: "" }, { ...f.binding, cliSha256: "" }]) {
      f.put(f.manifest, JSON.stringify({ oixAppServer: binding }));
      await reject();
    }
    f.put(f.manifest, JSON.stringify({ oixAppServer: f.binding }));
    renameSync(f.component, f.component + ".moved");
    await reject();
    renameSync(f.component + ".moved", f.component);
    if (platform === "linux" && process.platform !== "win32") {
      chmodSync(f.server, 0o644);
      await reject();
      chmodSync(f.server, 0o755);
    }
    f.runtime.source = "development";
    await reject();
    f.runtime.source = "installed";
    for (const file of [f.cli, f.server, f.engine]) {
      renameSync(file, file + ".moved");
      await reject();
      f.put(file, "wrong bytes");
      await reject();
      rmSync(file);
      renameSync(file + ".moved", file);
    }
    const directory = path.dirname(f.engine);
    renameSync(directory, directory + ".moved");
    symlinkSync(directory + ".moved", directory, "junction");
    await reject();
  });
}
