import { createHash } from "node:crypto";
import { constants, createReadStream, lstatSync } from "node:fs";
import { access, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { OixRuntimeResolution } from "./oixRuntime";

function packagedResources(): string | undefined {
  if (!process.versions.electron || !require("electron").app.isPackaged) return;
  if (!process.resourcesPath) throw new Error("Missing packaged OIX resources");
  return process.resourcesPath;
}

async function verifyExecutable(file: string, expected: unknown, platform: NodeJS.Platform) {
  const stat = lstatSync(file);
  if (!stat.isFile() || !stat.size ||
      typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error("Invalid OIX executable or digest");
  }
  if (platform === "linux") await access(file, constants.X_OK);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest("hex") !== expected) throw new Error("OIX executable digest mismatch");
}

// The optional component is separate from the pinned CLI archive. Only the
// app's packaged metadata can bind the three binaries. Never search the
// managed install, PATH or a working directory for a server.
export async function resolvePackagedOixAppServer(
  runtime: OixRuntimeResolution | null,
  resources = packagedResources(),
  platform = process.platform,
  arch = process.arch,
): Promise<{ binaryPath: string; version: string } | null> {
  if (!resources) return null;
  const metadata = JSON.parse(await readFile(path.join(resources, "app.asar", "package.json"), "utf8"));
  const root = path.join(resources, "oix-app-server");
  const component = lstatSync(root, { throwIfNoEntry: false });
  const declared = Object.prototype.hasOwnProperty.call(metadata, "oixAppServer");
  if (!declared && !component) return null;

  const binding = declared && metadata.oixAppServer;
  if (!component?.isDirectory() || !binding || runtime?.source !== "installed" ||
      (platform !== "win32" && platform !== "linux") || arch !== "x64" ||
      binding.platform !== `${platform}-${arch}` || typeof binding.version !== "string" ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(binding.version)) {
    throw new Error("Missing or incompatible packaged OIX app-server");
  }

  const suffix = platform === "win32" ? ".exe" : "";
  const binaryPath = path.join(root, "bin", `codex-app-server${suffix}`);
  const engine = path.join(root, "codex-resources", "llama.cpp", `llama-server${suffix}`);
  const canonicalRoot = await realpath(resources);
  for (const file of [binaryPath, engine]) {
    if (path.relative(canonicalRoot, await realpath(file)) !== path.relative(resources, file)) {
      throw new Error("Unexpected packaged OIX resource path");
    }
  }
  await verifyExecutable(runtime.binaryPath, binding.cliSha256, platform);
  await verifyExecutable(binaryPath, binding.serverSha256, platform);
  await verifyExecutable(engine, binding.engineSha256, platform);
  return { binaryPath, version: binding.version };
}
