import { afterEach, describe, test } from "bun:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as downloadOix from "../../scripts/download-oix.mjs";

// No test here touches the network: assets come from a fake release directory
// built on the fly, served either by an injected fetchAsset or, for the CLI
// tests, by a fake `curl` (and an unauthenticated fake `gh`) on PATH.

const SCRIPT = path.join(process.cwd(), "scripts", "download-oix.mjs");
const NEW_VERSION = "rust-v0.0.70";
const OLD_VERSION = "rust-v0.0.69";
const CHECKSUM_ASSET = "codex-package_SHA256SUMS";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `oix-provenance-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function sha256(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function targetOf(platform: string): string {
  const config = downloadOix.getArchiveConfig(platform);
  assert.ok(config, platform);
  return config.target;
}

function assetOf(platform: string): string {
  return `open-interpreter-package-${targetOf(platform)}.tar.gz`;
}

function binaryBytes(version: string, platform: string, name: string): string {
  return `#!/bin/sh\necho "${name} ${version} ${platform}"\n`;
}

/** A fake release: <root>/<version>/<asset> plus a SHA256SUMS listing them. */
function buildFakeRelease(root: string, version: string, platforms: string[]): Record<string, string> {
  const releaseDir = path.join(root, version);
  fs.mkdirSync(releaseDir, { recursive: true });
  const digests: Record<string, string> = {};
  const lines: string[] = [];
  for (const platform of platforms) {
    const pkg = path.join(root, `pkg-${version}-${platform}`);
    const exe = platform.startsWith("win32") ? ".exe" : "";
    fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
    fs.mkdirSync(path.join(pkg, "codex-path"), { recursive: true });
    fs.mkdirSync(path.join(pkg, "codex-resources", "zsh", "bin"), { recursive: true });
    for (const name of ["interpreter", "i", "codex-code-mode-host"]) {
      fs.writeFileSync(path.join(pkg, "bin", `${name}${exe}`), binaryBytes(version, platform, name));
    }
    fs.writeFileSync(path.join(pkg, "codex-path", `rg${exe}`), `rg ${version}`);
    fs.writeFileSync(path.join(pkg, "codex-resources", "zsh", "bin", "zsh"), `zsh ${version}`);
    fs.writeFileSync(path.join(pkg, "codex-resources", "README.txt"), `notes ${version}`);
    fs.writeFileSync(
      path.join(pkg, "codex-package.json"),
      JSON.stringify({ version: version.replace(/^rust-v/, ""), target: targetOf(platform) }),
    );
    const asset = assetOf(platform);
    execFileSync("tar", ["-czf", path.join(releaseDir, asset), "-C", pkg, "bin", "codex-package.json", "codex-path", "codex-resources"]);
    digests[platform] = sha256(path.join(releaseDir, asset));
    lines.push(`${digests[platform]}  ${asset}`);
  }
  fs.writeFileSync(path.join(releaseDir, CHECKSUM_ASSET), `${lines.join("\n")}\n`);
  return digests;
}

function fakeFetch(releaseRoot: string) {
  const calls: string[] = [];
  const fetchAsset = (version: string, asset: string, destinationDir: string) => {
    calls.push(`${version}/${asset}`);
    fs.copyFileSync(path.join(releaseRoot, version, asset), path.join(destinationDir, asset));
  };
  return { calls, fetchAsset };
}

function pinFor(version: string, digests: Record<string, string>) {
  return { version, archiveSha256: digests };
}

const quiet = () => {};

function readBinary(oixDir: string, platform: string): string {
  return fs.readFileSync(path.join(oixDir, platform, "bin", "interpreter"), "utf8");
}

/** Populate a platform directory with an older runtime, the way d6b390bd left it. */
function writeStalePlatform(oixDir: string, platform: string) {
  const dir = path.join(oixDir, platform);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "interpreter"), binaryBytes(OLD_VERSION, platform, "interpreter"));
  fs.writeFileSync(path.join(dir, "codex-package.json"), JSON.stringify({ version: "0.0.69" }));
}

/** The previous directory is untouched, not current, and nothing claims the new version. */
function assertPreviousKeptUnlabelled(oixDir: string, platform: string, pin: { version: string; archiveSha256: Record<string, string> }) {
  assert.match(readBinary(oixDir, platform), /0\.0\.69/);
  assert.equal(fs.existsSync(path.join(oixDir, platform, downloadOix.PROVENANCE_FILE)), false);
  assert.equal(downloadOix.inspectPlatform({ oixDir, platform, version: NEW_VERSION, pin }).status, "stale");
  assert.equal(fs.existsSync(path.join(oixDir, "VERSION")), false);
  assert.equal(fs.existsSync(path.join(oixDir, ".tmp")), false);
  assert.equal(fs.existsSync(path.join(oixDir, downloadOix.LOCK_FILE)), false);
}

describe("download-oix per-target provenance (injected fetch)", () => {
  const A = "linux-arm64";
  const B = "darwin-arm64";

  test("sequential cross-platform upgrade: A at old version, then new pin on A and B", () => {
    const releases = tempDir("rel");
    const oldDigests = buildFakeRelease(releases, OLD_VERSION, [A]);
    const newDigests = buildFakeRelease(releases, NEW_VERSION, [A, B]);
    const oixDir = path.join(tempDir("oix"), "oix");
    const { calls, fetchAsset } = fakeFetch(releases);

    downloadOix.syncRuntime({ oixDir, version: OLD_VERSION, platforms: [A], pin: pinFor(OLD_VERSION, oldDigests), fetchAsset, log: quiet });
    assert.match(readBinary(oixDir, A), /0\.0\.69/);

    const pin = pinFor(NEW_VERSION, newDigests);
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [B], pin, fetchAsset, log: quiet });

    for (const platform of [A, B]) {
      assert.match(readBinary(oixDir, platform), /0\.0\.70/);
      const state = downloadOix.inspectPlatform({ oixDir, platform, version: NEW_VERSION, pin });
      assert.equal(state.status, "current", state.reason);
      assert.equal(state.record.archiveSha256, newDigests[platform]);
      assert.equal(state.record.target, targetOf(platform));
      assert.equal(state.record.archive, assetOf(platform));
      for (const name of ["bin/interpreter", "bin/i", "bin/codex-code-mode-host"]) {
        assert.equal(state.record.files[name], sha256(path.join(oixDir, platform, name)));
      }
    }
    assert.equal(calls.filter((call) => call.endsWith(".tar.gz")).length, 3);
    assert.equal(fs.readFileSync(path.join(oixDir, "VERSION"), "utf8"), NEW_VERSION);
  });

  test("missing global VERSION with stale per-platform bytes: replaced, not relabelled", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    writeStalePlatform(oixDir, A);
    const { calls, fetchAsset } = fakeFetch(releases);

    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });

    assert.match(readBinary(oixDir, A), /0\.0\.70/);
    assert.equal(calls.length, 2);
    assert.equal(downloadOix.inspectPlatform({ oixDir, platform: A, version: NEW_VERSION, pin }).status, "current");
  });

  test("global VERSION says new with stale per-platform bytes: replaced, not relabelled", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    writeStalePlatform(oixDir, A);
    fs.writeFileSync(path.join(oixDir, "VERSION"), NEW_VERSION);
    const { fetchAsset } = fakeFetch(releases);

    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });

    assert.match(readBinary(oixDir, A), /0\.0\.70/);
  });

  test("missing global VERSION with correct per-target record is repaired without a fetch", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    const { calls, fetchAsset } = fakeFetch(releases);
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });
    fs.rmSync(path.join(oixDir, "VERSION"));
    calls.length = 0;

    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });

    assert.deepEqual(calls, []);
    assert.equal(fs.readFileSync(path.join(oixDir, "VERSION"), "utf8"), NEW_VERSION);
  });

  test("tampered executable after a good install is detected and re-fetched", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    const { calls, fetchAsset } = fakeFetch(releases);
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });
    fs.writeFileSync(path.join(oixDir, A, "bin", "codex-code-mode-host"), "tampered");

    const state = downloadOix.inspectPlatform({ oixDir, platform: A, version: NEW_VERSION, pin });
    assert.equal(state.status, "stale");
    assert.match(state.reason, /bin\/codex-code-mode-host/);
    assert.equal(downloadOix.verifyRuntime({ oixDir, platforms: [A], pin }).ok, false);

    calls.length = 0;
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });
    assert.equal(calls.length, 2);
    assert.equal(
      fs.readFileSync(path.join(oixDir, A, "bin", "codex-code-mode-host"), "utf8"),
      binaryBytes(NEW_VERSION, A, "codex-code-mode-host"),
    );
    assert.equal(downloadOix.verifyRuntime({ oixDir, platforms: [A], pin }).ok, true);
  });

  test("archive differing from the committed pin fails closed even when SHA256SUMS agrees", () => {
    const releases = tempDir("rel");
    const digests = buildFakeRelease(releases, NEW_VERSION, [A]);
    const pin = pinFor(NEW_VERSION, { ...digests, [A]: "0".repeat(64) });
    const oixDir = path.join(tempDir("oix"), "oix");
    writeStalePlatform(oixDir, A);
    fs.writeFileSync(path.join(oixDir, "VERSION"), NEW_VERSION);
    const { fetchAsset } = fakeFetch(releases);

    assert.throws(
      () => downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet }),
      /does not match the committed pin/,
    );
    assertPreviousKeptUnlabelled(oixDir, A, pin);
  });

  test("download failure with a pre-existing stale directory keeps it, unlabelled", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    writeStalePlatform(oixDir, A);
    fs.writeFileSync(path.join(oixDir, "VERSION"), NEW_VERSION);
    let calls = 0;
    const fetchAsset = (version: string, asset: string, destinationDir: string) => {
      calls += 1;
      if (calls === 2) throw new Error("HTTP 502 while downloading");
      fs.copyFileSync(path.join(releases, version, asset), path.join(destinationDir, asset));
    };

    assert.throws(
      () => downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet }),
      /HTTP 502/,
    );
    assertPreviousKeptUnlabelled(oixDir, A, pin);
  });

  test("promotion and restore both fail: previous bytes kept under the previous name, run fails naming it", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    writeStalePlatform(oixDir, A);
    const { fetchAsset } = fakeFetch(releases);
    const platformDir = path.join(oixDir, A);
    let movedAside = false;
    const rename = (from: string, to: string) => {
      if (to === platformDir) {
        throw Object.assign(new Error(`EIO: rename onto ${to}`), { code: "EIO" });
      }
      if (from === platformDir) movedAside = true;
      fs.renameSync(from, to);
    };

    let message = "";
    try {
      downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, rename, log: quiet });
    } catch (error) {
      message = (error as Error).message;
    }

    assert.ok(movedAside, "the swap was reached");
    const copies = downloadOix.previousCopies(oixDir, A);
    assert.equal(copies.length, 1);
    assert.ok(message.includes(copies[0]), message);
    assert.match(message, /could not be restored/);
    assert.match(fs.readFileSync(path.join(copies[0], "bin", "interpreter"), "utf8"), /0\.0\.69/);
    assert.equal(fs.existsSync(platformDir), false);
    assert.equal(fs.existsSync(path.join(oixDir, "VERSION")), false);
    const verified = downloadOix.verifyRuntime({ oixDir, pin });
    assert.equal(verified.ok, false);
    assert.match(downloadOix.formatVerifyReport(verified), /leftover previous copy from an interrupted swap/);

    // The next run restores the previous copy first, then replaces it safely.
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });
    assert.match(readBinary(oixDir, A), /0\.0\.70/);
    assert.deepEqual(downloadOix.previousCopies(oixDir, A), []);
  });

  test("crash after moving the previous directory aside: next run restores it before anything else", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    writeStalePlatform(oixDir, A);
    const previous = path.join(oixDir, `${A}.previous-1700000000000-4242`);
    fs.renameSync(path.join(oixDir, A), previous);
    fs.mkdirSync(path.join(oixDir, ".tmp", `${A}.4242-dead`, "install", "bin"), { recursive: true });
    const seenAtFetch: string[] = [];
    const fetchAsset = (version: string, asset: string, destinationDir: string) => {
      seenAtFetch.push(fs.existsSync(path.join(oixDir, A, "bin", "interpreter")) ? readBinary(oixDir, A) : "absent");
      fs.copyFileSync(path.join(releases, version, asset), path.join(destinationDir, asset));
    };

    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });

    assert.match(seenAtFetch[0], /0\.0\.69/, "previous bytes were restored before the fetch");
    assert.match(readBinary(oixDir, A), /0\.0\.70/);
    assert.deepEqual(downloadOix.previousCopies(oixDir, A), []);
    assert.equal(fs.existsSync(path.join(oixDir, ".tmp")), false);
  });

  test("leftover previous copies are removed once the target verifies; the newest is kept until then", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const { fetchAsset } = fakeFetch(releases);

    // Target present and verified, one leftover: cleaned without a fetch.
    const oixDir = path.join(tempDir("oix"), "oix");
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });
    writeStalePlatform(path.join(oixDir, "x"), A);
    fs.renameSync(path.join(oixDir, "x", A), path.join(oixDir, `${A}.previous-1700000000000-1`));
    const { calls, fetchAsset: countingFetch } = fakeFetch(releases);
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset: countingFetch, log: quiet });
    assert.deepEqual(calls, []);
    assert.deepEqual(downloadOix.previousCopies(oixDir, A), []);

    // Target absent, two leftovers: newest restored and kept with the older one
    // while the fetch fails; both removed after a verified install.
    const oixDir2 = path.join(tempDir("oix"), "oix");
    for (const [stamp, label] of [["1700000000000", "older"], ["1700000009999", "newer"]]) {
      const dir = path.join(oixDir2, `${A}.previous-${stamp}-1`);
      fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
      fs.writeFileSync(path.join(dir, "bin", "interpreter"), label);
    }
    const failing = () => { throw new Error("HTTP 502"); };
    assert.throws(
      () => downloadOix.syncRuntime({ oixDir: oixDir2, version: NEW_VERSION, platforms: [A], pin, fetchAsset: failing, log: quiet }),
      /HTTP 502/,
    );
    assert.equal(readBinary(oixDir2, A), "newer");
    assert.deepEqual(downloadOix.previousCopies(oixDir2, A).map((dir) => path.basename(dir)), [`${A}.previous-1700000000000-1`]);
    downloadOix.syncRuntime({ oixDir: oixDir2, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });
    assert.match(readBinary(oixDir2, A), /0\.0\.70/);
    assert.deepEqual(downloadOix.previousCopies(oixDir2, A), []);
  });

  test("a binary that lost its executable bit is not current", () => {
    if (process.platform === "win32") return;
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    const { fetchAsset } = fakeFetch(releases);
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });
    const state = downloadOix.inspectPlatform({ oixDir, platform: A, version: NEW_VERSION, pin });
    assert.ok(state.record.executables.includes("bin/interpreter"));
    assert.ok(!state.record.executables.includes("codex-resources/README.txt"));
    fs.chmodSync(path.join(oixDir, A, "bin", "interpreter"), 0o644);

    for (const depth of ["full", "executables"]) {
      const after = downloadOix.inspectPlatform({ oixDir, platform: A, version: NEW_VERSION, pin, depth });
      assert.equal(after.status, "stale");
      assert.match(after.reason, /bin\/interpreter is not executable/);
    }
  });

  test("Windows: modes are never checked for win32 targets or on a Windows host", () => {
    const releases = tempDir("rel");
    const W = "win32-x64";
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [W, A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    const { fetchAsset } = fakeFetch(releases);
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [W, A], pin, fetchAsset, log: quiet });

    const win = downloadOix.inspectPlatform({ oixDir, platform: W, version: NEW_VERSION, pin });
    assert.equal(win.status, "current", win.reason);
    assert.deepEqual(win.record.executables, [
      "bin/codex-code-mode-host.exe", "bin/i.exe", "bin/interpreter.exe", "codex-path/rg.exe",
    ]);
    // Windows stat reports 0o666 for every file: a win32 target must still verify.
    for (const file of win.record.executables) fs.chmodSync(path.join(oixDir, W, file), 0o666);
    assert.equal(downloadOix.inspectPlatform({ oixDir, platform: W, version: NEW_VERSION, pin }).status, "current");

    // A POSIX target inspected on a Windows host skips the mode check too.
    for (const file of downloadOix.inspectPlatform({ oixDir, platform: A, version: NEW_VERSION, pin }).record.executables) {
      fs.chmodSync(path.join(oixDir, A, file), 0o666);
    }
    const linuxRecord = JSON.parse(fs.readFileSync(path.join(oixDir, A, downloadOix.PROVENANCE_FILE), "utf8"));
    assert.equal(downloadOix.checkExecutableModes(path.join(oixDir, A), A, linuxRecord.executables, "win32"), null);
    if (process.platform !== "win32") {
      assert.match(
        String(downloadOix.checkExecutableModes(path.join(oixDir, A), A, linuxRecord.executables, "linux")),
        /is not executable/,
      );
    }
  });

  test("Windows: renames retry transient EPERM/EBUSY, POSIX hosts do not", () => {
    const transient = (code: string, failures: number) => {
      let calls = 0;
      return {
        rename: () => {
          calls += 1;
          if (calls <= failures) throw Object.assign(new Error(code), { code });
        },
        calls: () => calls,
      };
    };
    const busy = transient("EBUSY", 2);
    downloadOix.renameWithRetry("a", "b", { hostPlatform: "win32", rename: busy.rename });
    assert.equal(busy.calls(), 3);
    const perm = transient("EPERM", 1);
    assert.throws(() => downloadOix.renameWithRetry("a", "b", { hostPlatform: "linux", rename: perm.rename }), /EPERM/);
    assert.equal(perm.calls(), 1);
    const stuck = transient("EBUSY", 99);
    assert.throws(() => downloadOix.renameWithRetry("a", "b", { hostPlatform: "win32", rename: stuck.rename, attempts: 3 }), /EBUSY/);
    assert.equal(stuck.calls(), 3);
    const missing = transient("ENOENT", 1);
    assert.throws(() => downloadOix.renameWithRetry("a", "b", { hostPlatform: "win32", rename: missing.rename }), /ENOENT/);
    assert.equal(missing.calls(), 1);
  });

  test("the typecheck depth hashes executables; full depth also catches other files", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    const { fetchAsset } = fakeFetch(releases);
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });
    fs.writeFileSync(path.join(oixDir, A, "codex-resources", "README.txt"), "edited notes");

    assert.equal(downloadOix.inspectPlatform({ oixDir, platform: A, version: NEW_VERSION, pin, depth: "executables" }).status, "current");
    assert.equal(downloadOix.inspectPlatform({ oixDir, platform: A, version: NEW_VERSION, pin, depth: "full" }).status, "stale");
    fs.writeFileSync(path.join(oixDir, A, "bin", "i"), "edited");
    assert.equal(downloadOix.inspectPlatform({ oixDir, platform: A, version: NEW_VERSION, pin, depth: "executables" }).status, "stale");
  });

  test("an existing lock: the run refuses, names it, and changes nothing", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A, B]));
    const oixDir = path.join(tempDir("oix"), "oix");
    const { fetchAsset } = fakeFetch(releases);
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });
    writeStalePlatform(oixDir, B);
    const otherStaging = path.join(oixDir, ".tmp", "other-run", B, "install");
    fs.mkdirSync(otherStaging, { recursive: true });
    const dead = spawnSync("true");
    const lockPath = path.join(oixDir, downloadOix.LOCK_FILE);
    const lock = JSON.stringify({ pid: dead.pid, host: os.hostname(), started: "2026-12-07T00:00:00.000Z", run: "x" });
    fs.writeFileSync(lockPath, lock);
    const { calls, fetchAsset: counting } = fakeFetch(releases);

    assert.throws(
      () => downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [B], pin, fetchAsset: counting, log: quiet }),
      (error: Error) => error.message.includes(lockPath) && error.message.includes(`pid ${dead.pid}`)
        && error.message.includes("2026-12-07T00:00:00.000Z") && /--break-lock/.test(error.message),
    );
    assert.deepEqual(calls, []);
    assert.equal(fs.readFileSync(lockPath, "utf8"), lock);
    assert.equal(fs.readFileSync(path.join(oixDir, "VERSION"), "utf8"), NEW_VERSION);
    assert.match(readBinary(oixDir, A), /0\.0\.70/);
    assert.match(readBinary(oixDir, B), /0\.0\.69/);
    assert.ok(fs.existsSync(otherStaging));
    const verified = downloadOix.verifyRuntime({ oixDir, platforms: [A], pin });
    assert.equal(verified.ok, true);
    assert.match(downloadOix.formatVerifyReport(verified), /download-oix lock present: .*download-oix\.lock/);

    // --break-lock: deliberate, logged, then the run proceeds and releases.
    const logged: string[] = [];
    downloadOix.syncRuntime({
      oixDir, version: NEW_VERSION, platforms: [B], pin, fetchAsset: counting, breakLock: true, log: (line: string) => logged.push(line),
    });
    assert.ok(logged.some((line) => /WARNING: --break-lock: removing/.test(line)));
    assert.match(readBinary(oixDir, B), /0\.0\.70/);
    assert.equal(fs.existsSync(lockPath), false);
  });

  test("lost lock: the former owner stops at its next mutation and touches nothing shared", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    writeStalePlatform(oixDir, A);
    fs.writeFileSync(path.join(oixDir, "VERSION"), "written by run B");
    const lockPath = path.join(oixDir, downloadOix.LOCK_FILE);
    let releaseB: ReturnType<typeof downloadOix.acquireOixLock> | undefined;
    let stagingOfA = "";
    const fetchAsset = (version: string, asset: string, destinationDir: string) => {
      fs.copyFileSync(path.join(releases, version, asset), path.join(destinationDir, asset));
      if (!releaseB) {
        stagingOfA = path.dirname(path.dirname(destinationDir));
        // An operator breaks A's lock and run B takes it and starts staging.
        releaseB = downloadOix.acquireOixLock(oixDir, { breakLock: true, log: quiet });
        fs.mkdirSync(path.join(oixDir, ".tmp", "run-b", A, "install"), { recursive: true });
      }
    };

    assert.throws(
      () => downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet }),
      /Lost .*download-oix\.lock/,
    );

    assert.ok(releaseB);
    assert.equal(fs.readFileSync(path.join(oixDir, "VERSION"), "utf8"), "written by run B");
    assert.ok(fs.existsSync(path.join(oixDir, ".tmp", "run-b", A, "install")));
    assert.ok(stagingOfA);
    assert.equal(fs.existsSync(stagingOfA), false, "A removes its own staging");
    assert.match(readBinary(oixDir, A), /0\.0\.69/);
    assert.deepEqual(downloadOix.previousCopies(oixDir, A), []);
    releaseB.assertHeld();
    releaseB();
    assert.equal(fs.existsSync(lockPath), false);
  });

  test("a normal failure releases the lock", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    assert.throws(
      () => downloadOix.syncRuntime({
        oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset: () => { throw new Error("HTTP 502"); }, log: quiet,
      }),
      /HTTP 502/,
    );
    assert.equal(fs.existsSync(path.join(oixDir, downloadOix.LOCK_FILE)), false);
    const { fetchAsset } = fakeFetch(releases);
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });
    assert.match(readBinary(oixDir, A), /0\.0\.70/);
  });

  test("host-managed trees are refused for writes and reported as not comparable", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const { calls, fetchAsset } = fakeFetch(releases);
    const services = tempDir("services");
    const cases: Array<[string, string, (release: string, oixDir: string) => void]> = [
      ["installed release", "workstation-release-abc", (release) => fs.writeFileSync(path.join(release, ".blue-workstation-revision"), "abc\n")],
      ["note beside the binaries", "hand-a", (_release, oixDir) => fs.writeFileSync(path.join(oixDir, A, "SOURCE-BUILT-RUNTIME.txt"), "built\n")],
      ["note in bin", "hand-b", (_release, oixDir) => fs.writeFileSync(path.join(oixDir, A, "bin", "SOURCE-BUILT-RUNTIME.txt"), "built\n")],
      ["note in the oix dir", "hand-c", (_release, oixDir) => fs.writeFileSync(path.join(oixDir, "SOURCE-BUILT-RUNTIME.txt"), "built\n")],
    ];
    for (const [label, name, mark] of cases) {
      const release = path.join(services, name);
      const oixDir = path.join(release, "resources", "oix");
      writeStalePlatform(oixDir, A);
      fs.mkdirSync(path.join(oixDir, A, "bundled-0.0.70-original"));
      fs.writeFileSync(path.join(oixDir, A, "bundled-0.0.70-original", "interpreter"), "original");
      mark(release, oixDir);
      assert.ok(downloadOix.hostManagedReason(oixDir), label);
      assert.throws(
        () => downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet }),
        /host-managed runtime/,
        label,
      );
      assert.throws(
        () => downloadOix.ensureGeneratedTypes({
          oixDir, schemasDir: path.join(release, "types"), platform: A, pin,
          generate: () => { throw new Error("must not generate"); }, download: () => { throw new Error("must not download"); },
          log: quiet,
        }),
        /host-managed runtime/,
        label,
      );
      const verified = downloadOix.verifyRuntime({ oixDir, pin });
      assert.equal(verified.comparable, false, label);
      assert.match(downloadOix.formatVerifyReport(verified), /host-managed runtime: not compared with the pin/);
      assert.equal(fs.readFileSync(path.join(oixDir, A, "bundled-0.0.70-original", "interpreter"), "utf8"), "original");
      assert.match(readBinary(oixDir, A), /0\.0\.69/);
    }
    assert.deepEqual(calls, []);
  });

  test("trees that Blue builds before use are not host-managed", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const { fetchAsset } = fakeFetch(releases);
    const services = tempDir("services");
    // host-prepare staging: revision marker written at extraction, before download:oix.
    const staging = path.join(services, ".workstation-stage-abc.XXXX", "extracted", "workstation");
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(staging, ".blue-workstation-revision"), "abc\n");
    // starter-kit --source-archive install: both markers in <root>/workstation, then download:oix.
    const starter = path.join(services, "agent-host", "workstation");
    fs.mkdirSync(starter, { recursive: true });
    fs.writeFileSync(path.join(starter, ".blue-workstation-revision"), "abc\n");
    fs.writeFileSync(path.join(starter, ".blue-workstation-archive-sha256"), "f00\n");
    for (const root of [staging, starter]) {
      const oixDir = path.join(root, "resources", "oix");
      writeStalePlatform(oixDir, A);
      assert.equal(downloadOix.hostManagedReason(oixDir), null, root);
      assert.equal(downloadOix.verifyRuntime({ oixDir, pin }).comparable, true);
      assert.equal(downloadOix.verifyRuntime({ oixDir, pin }).ok, false);
      downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });
      assert.equal(downloadOix.verifyRuntime({ oixDir, pin }).ok, true);
    }
  });

  test("release ancestors are found with either path separator", () => {
    assert.deepEqual(
      downloadOix.releaseAncestors("C:\\services\\dev\\workstation-release-abc\\resources\\oix", path.win32),
      ["C:\\services\\dev\\workstation-release-abc"],
    );
    assert.deepEqual(
      downloadOix.releaseAncestors("C:/services/dev/workstation-release-abc/resources/oix", path.win32),
      ["C:\\services\\dev\\workstation-release-abc"],
    );
    assert.deepEqual(
      downloadOix.releaseAncestors("/workspace/services/dev/workstation-release-abc/resources/oix", path.posix),
      ["/workspace/services/dev/workstation-release-abc"],
    );
    assert.deepEqual(downloadOix.releaseAncestors("/srv/agent-host/workstation/resources/oix", path.posix), []);
    assert.deepEqual(
      downloadOix.releaseAncestors("D:\\a\\interpreter-workstation\\interpreter-workstation\\resources\\oix", path.win32),
      [],
    );
  });

  test("weak file IDs (inode 0) are never served from the hash cache", () => {
    const dir = tempDir("weak");
    const first = path.join(dir, "a");
    const second = path.join(dir, "b");
    fs.writeFileSync(first, "AAAAA");
    fs.writeFileSync(second, "BBBBB");
    const stat = () => ({ dev: 1n, ino: 0n, size: 5n, mtimeNs: 1n, ctimeNs: 1n });
    const a = downloadOix.fileSha256(first, { stat });
    const b = downloadOix.fileSha256(second, { stat });
    assert.equal(a, sha256(first));
    assert.equal(b, sha256(second));
    assert.notEqual(a, b);
  });

  test("verify on packaged output reports signed output as not comparable", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [B, A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    const { fetchAsset } = fakeFetch(releases);
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [B, A], pin, fetchAsset, log: quiet });
    // electron-builder copies resources/oix/<platform> to Contents/Resources/oix.
    const packaged = path.join(tempDir("app"), "Contents", "Resources", "oix");
    fs.cpSync(path.join(oixDir, B), packaged, { recursive: true });
    fs.appendFileSync(path.join(packaged, "bin", "interpreter"), "\n# code signature\n");

    const result = downloadOix.verifyRuntime({ oixDir: packaged, pin });
    assert.equal(result.ok, false);
    assert.equal(result.comparable, false);
    assert.match(downloadOix.formatVerifyReport(result), /signed output: not comparable to archive digests/);

    const linuxPackaged = path.join(tempDir("app"), "resources", "oix");
    fs.cpSync(path.join(oixDir, A), linuxPackaged, { recursive: true });
    assert.match(downloadOix.formatVerifyReport(downloadOix.verifyRuntime({ oixDir: linuxPackaged, pin })), /packaged output: not comparable/);
  });

  test("--allow-unpinned is refused in CI", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    buildFakeRelease(releases, OLD_VERSION, [A]);
    const oixDir = path.join(tempDir("oix"), "oix");
    const { fetchAsset } = fakeFetch(releases);
    assert.throws(
      () => downloadOix.syncRuntime({
        oixDir, version: OLD_VERSION, platforms: [A], pin, fetchAsset, allowUnpinned: true, env: { CI: "true" }, log: quiet,
      }),
      /local-only and refused in CI/,
    );
    const result = downloadOix.syncRuntime({
      oixDir, version: OLD_VERSION, platforms: [A], pin, fetchAsset, allowUnpinned: true, env: {}, log: quiet,
    });
    assert.deepEqual(result.fetched, [A]);
    assert.equal(downloadOix.verifyRuntime({ oixDir, pin }).ok, false);
  });

  test("interrupted extraction left in staging: the next run starts from empty staging", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    const leftover = path.join(oixDir, ".tmp", A, "install");
    fs.mkdirSync(path.join(leftover, "bin"), { recursive: true });
    fs.writeFileSync(path.join(leftover, "bin", "planted"), "half-extracted");
    fs.writeFileSync(path.join(leftover, "bin", "interpreter"), "half-extracted");
    fs.mkdirSync(path.join(oixDir, ".tmp", `${A}.99999-dead`, "install"), { recursive: true });
    const { fetchAsset } = fakeFetch(releases);

    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });

    assert.equal(fs.existsSync(path.join(oixDir, A, "bin", "planted")), false);
    assert.match(readBinary(oixDir, A), /0\.0\.70/);
    assert.equal(fs.existsSync(path.join(oixDir, ".tmp")), false);
  });

  test("a single-platform run touches only that platform", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A, B]));
    const oixDir = path.join(tempDir("oix"), "oix");
    writeStalePlatform(oixDir, B);
    const { calls, fetchAsset } = fakeFetch(releases);

    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });

    assert.ok(calls.every((call) => !call.includes(targetOf(B))));
    assert.match(readBinary(oixDir, B), /0\.0\.69/);
    assert.equal(downloadOix.verifyRuntime({ oixDir, pin }).ok, false);
    assert.equal(downloadOix.verifyRuntime({ oixDir, platforms: [A], pin }).ok, true);
  });

  test("an idempotent second run does no download", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A, B]));
    const oixDir = path.join(tempDir("oix"), "oix");
    const { calls, fetchAsset } = fakeFetch(releases);
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A, B], pin, fetchAsset, log: quiet });
    assert.equal(calls.length, 4);
    calls.length = 0;

    const result = downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A, B], pin, fetchAsset, log: quiet });

    assert.deepEqual(calls, []);
    assert.deepEqual(result, { fetched: [], current: [A, B] });
  });

  test("unreadable record and unpinned versions are refused", () => {
    const releases = tempDir("rel");
    const pin = pinFor(NEW_VERSION, buildFakeRelease(releases, NEW_VERSION, [A]));
    const oixDir = path.join(tempDir("oix"), "oix");
    const { fetchAsset } = fakeFetch(releases);
    downloadOix.syncRuntime({ oixDir, version: NEW_VERSION, platforms: [A], pin, fetchAsset, log: quiet });
    fs.writeFileSync(path.join(oixDir, A, downloadOix.PROVENANCE_FILE), "{not json");
    assert.equal(downloadOix.inspectPlatform({ oixDir, platform: A, version: NEW_VERSION, pin }).status, "stale");

    assert.throws(
      () => downloadOix.syncRuntime({ oixDir, version: OLD_VERSION, platforms: [A], pin, fetchAsset, log: quiet }),
      /No committed archive digests for rust-v0\.0\.69/,
    );
  });

  test("the committed pin covers every platform with a sha256", () => {
    assert.equal(downloadOix.RUNTIME_PIN.version, downloadOix.PINNED_VERSION);
    assert.deepEqual(Object.keys(downloadOix.RUNTIME_PIN.archiveSha256).sort(), [...downloadOix.PLATFORM_KEYS].sort());
    for (const platform of downloadOix.PLATFORM_KEYS) {
      assert.match(downloadOix.pinnedArchiveSha256(downloadOix.PINNED_VERSION, platform), /^[0-9a-f]{64}$/);
    }
  });
});

// CLI-level cases run the script as shipped, copied into a temporary root so it
// writes <root>/resources/oix. Fake bytes never match the committed pin, so a
// correct downloader must refuse them; these also ran red against d6b390bd.
describe.skipIf(process.platform === "win32")("download-oix CLI against stale per-platform bytes", () => {
  const platform = downloadOix.PLATFORM_KEYS.find(
    (key) => key !== downloadOix.getPlatformKey() && !key.startsWith("win32"),
  ) as string;

  function cliRoot(folderName?: string) {
    const root = folderName ? path.join(tempDir("cli"), folderName) : tempDir("cli");
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(root, "scripts", "download-oix.mjs"));
    const releases = path.join(root, "fake-release");
    buildFakeRelease(releases, NEW_VERSION, [platform]);
    const fakeBin = path.join(root, "fake-bin");
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    fs.writeFileSync(
      path.join(fakeBin, "curl"),
      [
        "#!/bin/sh",
        'out=""; url=""',
        'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; -*) shift;; *) url="$1"; shift;; esac; done',
        'echo "$url" >> "$FAKE_RELEASE_LOG"',
        'rel="${url#*/releases/download/}"',
        'cp "$FAKE_RELEASE_ROOT/$rel" "$out"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const run = (...args: string[]) => spawnSync(process.execPath, [path.join(root, "scripts", "download-oix.mjs"), ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
        FAKE_RELEASE_ROOT: releases,
        FAKE_RELEASE_LOG: path.join(root, "fetch.log"),
      },
    });
    return { root, oixDir: path.join(root, "resources", "oix"), run };
  }

  // Fake bytes never match the committed pin, so the run must fail closed and
  // leave the stale bytes unlabelled: no VERSION naming the pin, no record.
  function assertStaleNotLabelled(oixDir: string, status: number | null) {
    assert.notEqual(status, 0, "stale per-platform bytes were accepted as the pin");
    assert.equal(fs.existsSync(path.join(oixDir, "VERSION")), false, "stale per-platform bytes were labelled as the pin");
    assert.equal(fs.existsSync(path.join(oixDir, platform, downloadOix.PROVENANCE_FILE)), false);
  }

  test("missing global VERSION with stale per-platform bytes", () => {
    const { oixDir, run } = cliRoot();
    writeStalePlatform(oixDir, platform);
    const result = run("--platform", platform);
    assertStaleNotLabelled(oixDir, result.status);
  });

  test("global VERSION says the new pin with stale per-platform bytes", () => {
    const { oixDir, run } = cliRoot();
    writeStalePlatform(oixDir, platform);
    fs.writeFileSync(path.join(oixDir, "VERSION"), NEW_VERSION);
    const result = run("--platform", platform);
    assertStaleNotLabelled(oixDir, result.status);
  });

  test("archive matching the downloaded SHA256SUMS but not the committed pin fails closed", () => {
    const { oixDir, run } = cliRoot();
    const result = run("--platform", platform);
    assert.notEqual(result.status, 0);
    assert.equal(fs.existsSync(path.join(oixDir, platform)), false);
    assert.equal(fs.existsSync(path.join(oixDir, "VERSION")), false);
  });

  test("refuses to modify an installed host release, and --verify reports it as host-managed", () => {
    const { root, oixDir, run } = cliRoot();
    writeStalePlatform(oixDir, platform);
    fs.writeFileSync(path.join(oixDir, platform, "SOURCE-BUILT-RUNTIME.txt"), "built locally\n");
    const result = run("--platform", platform);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /host-managed runtime/);
    assert.equal(fs.existsSync(path.join(root, "fetch.log")), false);
    assert.match(readBinary(oixDir, platform), /0\.0\.69/);
    const verified = run("--verify");
    assert.equal(verified.status, 3);
    assert.match(verified.stdout, /host-managed runtime: not compared with the pin/);
  });

  test("refuses to run inside an installed workstation-release-* tree", () => {
    const { root, oixDir, run } = cliRoot("workstation-release-abc");
    fs.writeFileSync(path.join(root, ".blue-workstation-revision"), "abc\n");
    writeStalePlatform(oixDir, platform);
    const result = run("--platform", platform);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /installed host release/);
    assert.equal(fs.existsSync(path.join(root, "fetch.log")), false);
    assert.match(readBinary(oixDir, platform), /0\.0\.69/);
    const verified = run("--verify");
    assert.equal(verified.status, 3);
    assert.match(verified.stdout, /host-managed runtime: not compared with the pin/);
  });

  test("--oix-dir is accepted only for --verify", () => {
    const { root, run } = cliRoot();
    const result = run("--platform", platform, "--oix-dir", path.join(root, "elsewhere"));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--oix-dir is read-only/);
    assert.equal(fs.existsSync(path.join(root, "elsewhere")), false);
  });

  test("--verify reads back without network and fails on stale bytes", () => {
    const { root, oixDir, run } = cliRoot();
    writeStalePlatform(oixDir, platform);
    const result = run("--verify");
    assert.equal(result.status, 1);
    assert.match(result.stdout, new RegExp(`${platform} stale: no provenance record`));
    assert.equal(fs.existsSync(path.join(root, "fetch.log")), false);
    assert.match(readBinary(oixDir, platform), /0\.0\.69/);
  });
});
