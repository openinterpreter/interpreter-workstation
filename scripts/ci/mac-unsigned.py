"""Manual unsigned Mac builds. The workflow checkout supplies tools only."""

import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile

VERSION = "0.2.283"
RUNTIME = "0.0.73"
ENGINE = ("171527522610996f5f0acf12334e185156ca8f44", "edfc268afdd23857cea6dca0bc97dae637b7f811")
# Enable only in a reviewed change with publicly reproducible commit/tree pairs.
# Never use the workflow revision, a dispatch argument or a moving ref as a fallback.
WORKSTATION = ("", "")
OI = ("", "")
# Per architecture: immutable release asset URLs and SHA-256 for the locked
# CUA workspace's release driver and the standalone zsh payload. No local PATH fallback.
SUPPORT = {}
PDFCPU_SHA256 = {
    "arm64": "3646af50f8ae12dccdabc73df52506029c52370ed741c28635667022fd00263c",
    "x64": "c62514a50f88cfe5d90b0232f1d61863f0e6e1c91136332e4704e65e95b1321f",
}
PLAYWRIGHT_SHA512 = "86eb6b6b29f29f7d45f8189f99ef8fb3d56ae7d84ab940b3ec7d640ce701b3eda81a0b8a9164d4e746c15abb73df83945a6230a414d60f16913d7ac85e482f99"
MACHINES = {"arm64": ("arm64", "aarch64-apple-darwin"), "x64": ("x86_64", "x86_64-apple-darwin")}
TOOLS = Path(__file__).resolve().parent


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def digest(file):
    with file.open("rb") as stream:
        h = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
        return h.hexdigest()


def valid(value, length=64):
    return bool(re.fullmatch(f"[0-9a-f]{{{length}}}", value)) and value != "0" * length


def check_pins(arch):
    for name, pair in (("Workstation", WORKSTATION), ("Open Interpreter", OI), ("llama.cpp", ENGINE)):
        require(len(pair) == 2 and all(valid(x, 40) for x in pair), f"Missing reviewed {name} commit/tree")
    require(valid(PDFCPU_SHA256.get(arch, "")) and valid(PLAYWRIGHT_SHA512, 128), "Missing dependency pins")
    for name in ("cua-driver", "zsh"):
        url, sha = SUPPORT.get(arch, {}).get(name, ("", ""))
        require(re.fullmatch(r"https://github.com/openinterpreter/(interpreter-cua|openinterpreter)/"
                             r"releases/download/[\w.-]+/[\w.-]+", url) and valid(sha), f"Missing {name} pin")


def read(*args, cwd=None):
    return subprocess.check_output(args, cwd=cwd, text=True).strip()


def run(*args, cwd=None, **env):
    subprocess.run(args, cwd=cwd, env={**os.environ, **env}, check=True)


def space(root, gib):
    free = shutil.disk_usage(root).free
    print(f"{free / 2**30:.2f} GiB free, need {gib} GiB before this stage", flush=True)
    require(free >= gib * 2**30, "Insufficient free space")


def checkout(dest, repo, commit, tree=None):
    require(valid(commit, 40), "Invalid source revision")
    run("git", "init", "-q", dest)
    run("git", "fetch", "--depth=1", "--no-tags", "--no-recurse-submodules",
        f"https://github.com/{repo}.git", commit, cwd=dest)
    run("git", "checkout", "-q", "--detach", commit, cwd=dest)
    require(read("git", "rev-parse", "HEAD", cwd=dest) == commit, "Commit mismatch")
    actual = read("git", "rev-parse", "HEAD^{tree}", cwd=dest)
    require(actual == (tree or read("git", "rev-parse", commit + "^{tree}", cwd=dest))
            and not read("git", "status", "--porcelain", cwd=dest), "Source tree mismatch")
    return actual


def gitlink(parent, path, repo):
    record = read("git", "ls-tree", "HEAD", "--", path, cwd=parent)
    match = re.fullmatch(r"160000 commit ([a-f0-9]{40})\t" + re.escape(path), record)
    require(match, "Missing reviewed gitlink")
    checkout(parent / path, repo, match[1])
    return match[1]


def fetch(url, dest, sha, algorithm="sha256"):
    require(valid(sha, hashlib.new(algorithm).digest_size * 2) and not dest.exists(), "Invalid asset pin or occupied destination")
    run("curl", "-qfsSL", "--proto", "=https", "--proto-redir", "=https",
        "--max-time", "300", "--output", dest, url)
    with dest.open("rb") as stream:
        require(hashlib.file_digest(stream, algorithm).hexdigest() == sha, "Asset digest mismatch")


def v8(oi, work, target):
    # Authenticate the manifest before following either of its file digests.
    name = f"rusty_v8_ptrcomp_sandbox_release_{target}"
    sums = name + ".sha256"
    url = "https://github.com/openai/codex/releases/download/rusty-v8-v152.2.0/"
    trusted = oi / "third_party/v8/rusty_v8_152_2_0_release_manifests.sha256"
    pins = [line.split()[0] for line in trusted.read_text().splitlines() if line.endswith("  " + sums)]
    require(len(pins) == 1, "V8 manifest pin missing or ambiguous")
    fetch(url + sums, work / sums, pins[0])
    files = ["lib" + name + ".a.gz", f"src_binding_ptrcomp_sandbox_release_{target}.rs"]
    rows = [line.split() for line in (work / sums).read_text().splitlines()]
    require(len(rows) == 2 and sorted(f for _, f in rows) == files, "Unexpected V8 manifest")
    for sha, filename in rows:
        fetch(url + filename, work / filename, sha)
    return {"RUSTY_V8_ARCHIVE": str(work / files[0]), "RUSTY_V8_SRC_BINDING_PATH": str(work / files[1])}


def native(oi, ws, work, arch, target):
    import tomllib
    rust = oi / "codex-rs"
    require(tomllib.loads((rust / "rust-toolchain.toml").read_text())["toolchain"]["channel"] == "1.99.1",
            "Rust version mismatch")
    os.environ.update(CODEX_REPO_ROOT=str(oi), BRAND_FILE="brand/brand.toml", TARGET=target)
    run("python3", "-c", """
from pathlib import Path
from codex_package.oix_candidate import validate_source_version, validate_source_brand
from codex_package.oix_engine import reviewed_engine
from codex_package.targets import TARGET_SPECS
import sys
validate_source_version(Path('codex-rs'), sys.argv[1])
validate_source_brand(Path.cwd(), 'brand/brand.toml')
reviewed_engine(TARGET_SPECS[sys.argv[2]])
""", RUNTIME, target, cwd=oi, PYTHONPATH=str(oi / "scripts"))
    space(work, 3)
    run("bash", ".github/scripts/build-llama-server-artifact.sh", cwd=oi,
        GITHUB_WORKSPACE=str(oi), RUNNER_TEMP=str(work))
    build = work / f"llama-server-build-{target}"
    config = (build / "CMakeCache.txt").read_text().splitlines()
    for key in ("GGML_METAL", "GGML_METAL_EMBED_LIBRARY"):
        require(f"{key}:BOOL=ON" in config, "Metal configuration mismatch")
    engine = oi / "dist/llama-server" / target
    require("Metal.framework" in read("otool", "-L", engine / f"llama-server-{target}"), "Metal missing")
    shutil.rmtree(build)
    shutil.rmtree(oi / "llama.cpp")
    space(work, 11)
    run("rustup", "toolchain", "install", "1.99.1", "--profile", "minimal")
    jobs = read("sysctl", "-n", "hw.logicalcpu")
    require(jobs.isdecimal() and int(jobs) > 0, "Invalid CPU count")
    target_dir = work / "target"
    run("cargo", "+1.99.1", "build", "--locked", "--release", "-j", jobs, "--target", target,
        "--features", "codex-brand/candidate", "--bin", "codex", "--bin", "codex-app-server",
        "--bin", "codex-code-mode-host", "--bin", "codex-exec-server", cwd=rust,
        CARGO_PROFILE_RELEASE_LTO="off", CARGO_PROFILE_RELEASE_CODEGEN_UNITS="16",
        CARGO_TARGET_DIR=str(target_dir), **v8(oi, work, target))
    release = target_dir / target / "release"
    package = ws / "resources/oix" / f"darwin-{arch}"
    run("python3", "scripts/build_codex_package.py", "--target", target, "--variant", "open-interpreter",
        "--package-dir", package, "--package-version", RUNTIME, "--llama-server-dir", engine,
        "--entrypoint-bin", release / "codex", "--code-mode-host-bin", release / "codex-code-mode-host",
        "--exec-server-bin", release / "codex-exec-server", cwd=oi)
    # macOS starts the CLI's app-server subcommand. Keep the standalone binary
    # with its matching resources, not in a platform-specific server override.
    shutil.copy2(release / "codex-app-server", package / "bin/codex-app-server")
    for name in ("interpreter", "i"):
        require(read(package / "bin" / name, "--version") == f"interpreter {RUNTIME}", "CLI version mismatch")
    shutil.rmtree(target_dir)
    return package


def desktop_inputs(ws, work, arch, machine, runtime):
    import tarfile
    driver = work / "cua-driver"
    shell = runtime / "codex-resources/zsh/bin/zsh"
    for name, dest in (("cua-driver", driver), ("zsh", shell)):
        dest.parent.mkdir(parents=True, exist_ok=True)
        url, sha = SUPPORT[arch][name]
        fetch(url, dest, sha)
        dest.chmod(0o755)
        run("lipo", dest, "-verify_arch", machine)

    # Authenticate the archive before extracting even a single member.
    base = f"pdfcpu_0.12.0_Darwin_{machine}"
    pdf = ws / "resources/pdfcpu" / f"darwin-{arch}" / "pdfcpu"
    pdf.parent.mkdir(parents=True)
    fetch(f"https://github.com/pdfcpu/pdfcpu/releases/download/v0.12.0/{base}.tar.xz",
          work / "pdfcpu.tar.xz", PDFCPU_SHA256[arch])
    with tarfile.open(work / "pdfcpu.tar.xz") as archive, pdf.open("xb") as out:
        member = archive.getmember(base + "/pdfcpu")
        require(member.isfile(), "Invalid pdfcpu member")
        shutil.copyfileobj(archive.extractfile(member), out)
    pdf.chmod(0o755)

    # Avoid resolving a new dependency graph in the JS REPL's temporary directory.
    repl = ws / "resources/js-repl-runtime"
    shutil.copytree(ws / "js-repl-runtime", repl)
    modules = repl / "node_modules"
    shutil.copytree(repl / "packages/browser-control", modules / "interpreter-browser-control")
    fetch("https://registry.npmjs.org/playwright-core/-/playwright-core-1.56.1.tgz",
          work / "playwright.tgz", PLAYWRIGHT_SHA512, "sha512")
    with tarfile.open(work / "playwright.tgz") as archive:
        require(all(m.name.startswith("package/") and (m.isfile() or m.isdir()) for m in archive),
                "Unexpected Playwright archive layout")
        archive.extractall(modules, filter="data")
    (modules / "package").rename(modules / "playwright-core")
    return driver


def desktop(ws, work, arch, driver):
    space(work, 8)
    run("corepack", "enable", "pnpm", "--install-directory", work)
    os.environ.update(PATH=f"{work}:{os.environ['PATH']}", INTERPRETER_CUA_DRIVER_PREBUILT_PATH=str(driver))
    require(read("pnpm", "--version", cwd=ws) == "9.15.9", "pnpm version mismatch")
    run("pnpm", "install", "--frozen-lockfile", cwd=ws)
    extension = ws / "apps/interpreter-extension"
    run("pnpm", "install", "--frozen-lockfile", "--prod=false", cwd=extension)
    run("node", "playwright/utils/generate_injected.js", cwd=extension)
    run("node", "playwright/packages/playwright-core/build.mjs", cwd=extension)
    run("pnpm", "run", "download:qwen-asr", "--", "--current-platform", cwd=ws,
        QWEN_ASR_GIT_REF="b00b789b17051aea61e9717458171100662318a4")
    run("pnpm", "run", "build:official", cwd=ws)
    space(work, 4)
    # Keep the official overlay and normal afterPack assertions. Write typed
    # nulls, not CLI strings, and never install the release codesign wrapper.
    config = work / "unsigned.json"
    run("node", "-e", """
const fs = require('node:fs');
const { createRequire } = require('node:module');
const builder = createRequire(require.resolve('electron-builder'));
const yaml = createRequire(builder.resolve('app-builder-lib'))('js-yaml');
const config = yaml.load(fs.readFileSync('distribution/electron-builder.official.yml', 'utf8'));
if (config.extends !== './electron-builder.yml') throw Error('Unexpected base');
Object.assign(config.mac, {identity: null, sign: null, notarize: false});
fs.writeFileSync(process.argv[1], JSON.stringify(config), {flag: 'wx'});
""", config, cwd=ws)
    run("node", "scripts/with-distribution-config.mjs", "distribution/product.official.json", "--",
        "pnpm", "exec", "electron-builder", "--config", config, "--mac", "dir", "--" + arch,
        "--publish", "never", cwd=ws)
    directory = "mac-arm64" if arch == "arm64" else "mac"
    return ws / "dist" / directory / "Interpreter.app"


def inventory(root):
    entries = {}
    for path in sorted(root.rglob("*")):
        name = path.relative_to(root).as_posix()
        if path.is_symlink():
            require(not os.path.isabs(os.readlink(path)) and path.resolve(strict=True).is_relative_to(root),
                    "Broken or escaping bundle symlink")
            entries[name] = {"link": os.readlink(path)}
        elif path.is_file():
            entries[name] = {"sha256": digest(path), "mode": oct(path.stat().st_mode & 0o777)}
        else:
            require(path.is_dir(), "Special file in bundle")
    return entries


def verify_app(ws, app, runtime, arch, machine, target):
    contents = app / "Contents"
    resources = contents / "Resources"
    oix = resources / "oix"
    info = plistlib.loads((contents / "Info.plist").read_bytes())
    require(info["CFBundleShortVersionString"] == VERSION and info["CFBundleExecutable"] == "Interpreter",
            "Wrong application identity")
    run("node", "-e", """
const asar = require('@electron/asar');
const pkg = JSON.parse(asar.extractFile(process.argv[1], 'package.json'));
if (pkg.version !== process.argv[2] || !pkg.main || !asar.statFile(process.argv[1], pkg.main))
  throw Error('Invalid packaged application');
""", resources / "app.asar", VERSION, cwd=ws)
    metadata = json.loads((oix / "codex-package.json").read_text())
    engine = "codex-resources/llama.cpp/llama-server"
    require(metadata["target"] == target and metadata["version"] == RUNTIME
            and metadata["entrypoint"] == "bin/interpreter" and metadata["llamaServer"] == engine
            and metadata["llamaServerSha256"] == digest(oix / engine), "Invalid native runtime")
    expected = inventory(runtime)
    expected["bin/i"] = {"link": "interpreter"}
    require(inventory(oix) == expected, "Runtime changed during packaging")
    for name in ("interpreter", "i", "codex-code-mode-host", "codex-exec-server", "codex-app-server"):
        require(os.access(oix / "bin" / name, os.X_OK), "Missing executable")
    paths = [contents / "MacOS/Interpreter",
             contents / "PlugIns/InterpreterFinderSync.appex/Contents/MacOS/InterpreterFinderSync",
             resources / "cua-driver/cua-driver", resources / "pdfcpu/pdfcpu",
             resources / f"qwen-asr/darwin-{arch}/qwen_asr", oix / engine,
             oix / "codex-path/rg", oix / "codex-resources/zsh/bin/zsh", *(oix / "bin").iterdir()]
    for path in paths:
        require(os.access(path, os.X_OK), "Non-executable program")
        run("lipo", path, "-verify_arch", machine)
    require(read("lipo", "-archs", paths[0]) == machine, "Wrong Electron architecture")
    require(not (contents / "_CodeSignature").exists(), "Unexpected app signature")


def freeze(ws, app, output, zip_name, pins):
    output.mkdir()
    rules = output / "signing-inputs"
    plists = list(ws.glob("build/azure-pipelines/darwin/*entitlements.plist"))
    require({"app-entitlements.plist", "finder-sync-entitlements.plist"} <= {p.name for p in plists},
            "Missing entitlements")
    for path in [*plists, *ws.glob("scripts/ci/codesign-bin/**/*"), ws / "scripts/ci/codesign-retry.mjs",
                 ws / "scripts/electron-builder/sign-mac.cjs"]:
        require(path.is_file() and not path.is_symlink(), "Unexpected signing input")
        dest = rules / path.relative_to(ws)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, dest)
    require((rules / "scripts/ci/codesign-bin/codesign").is_file(), "Missing codesign rule")
    manifest = {"sources": pins, "files": inventory(app), "signingInputs": inventory(rules)}
    (output / "bundle.json").write_text(json.dumps(manifest, sort_keys=True) + "\n")
    space(output, 2)
    archive = output / zip_name
    run("ditto", "-c", "-k", "--keepParent", app, archive)
    run("unzip", "-tqq", archive)
    sha = digest(archive)
    (output / "SHA256SUMS").write_text(f"{sha}  {zip_name}\n")
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        print(f"zip_sha256={sha}", file=out)


def build(temp, arch, machine, target, zip_name):
    require(os.environ.get("CSC_IDENTITY_AUTO_DISCOVERY") == "false", "Signing must be disabled")
    with tempfile.TemporaryDirectory(prefix="mac-build-", dir=temp) as scratch:
        work = Path(scratch)
        ws, oi = work / "desktop", work / "native"
        os.environ.update(GIT_ALLOW_PROTOCOL="https", GIT_TERMINAL_PROMPT="0", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                          CARGO_HOME=str(work / "cargo"), COREPACK_HOME=str(work / "corepack"),
                          npm_config_store_dir=str(work / "store"), npm_config_cache=str(work / "npm"))
        checkout(ws, "openinterpreter/interpreter-workstation", *WORKSTATION)
        checkout(oi, "openinterpreter/openinterpreter", *OI)
        checkout(oi / "llama.cpp", "ggml-org/llama.cpp", *ENGINE)
        pins = {"desktop": WORKSTATION, "native": OI, "engine": ENGINE, "arch": arch,
                "extension": gitlink(ws, "apps/interpreter-extension", "openinterpreter/interpreter-extension"),
                "playwright": gitlink(ws / "apps/interpreter-extension", "playwright", "remorses/playwright"),
                "cua": gitlink(ws, "submodules/interpreter-cua", "openinterpreter/interpreter-cua")}
        pkg = json.loads((ws / "package.json").read_text())
        require(pkg["publicVersion"] == pkg["version"] == VERSION and pkg["packageManager"] == "pnpm@9.15.9"
                and read("node", "-p", "process.arch") == arch, "Desktop or tool identity mismatch")
        runtime = native(oi, ws, work, arch, target)
        shutil.rmtree(oi)
        shutil.rmtree(work / "cargo")
        driver = desktop_inputs(ws, work, arch, machine, runtime)
        app = desktop(ws, work, arch, driver)
        verify_app(ws, app, runtime, arch, machine, target)
        freeze(ws, app, temp / "verified", zip_name, pins)


def smoke(temp, arch, zip_name, expected):
    archive = temp / "inbox" / zip_name
    sums = archive.with_name("SHA256SUMS")
    require(archive.is_file() and not archive.is_symlink() and digest(archive) == expected
            and sums.read_bytes() == f"{expected}  {zip_name}\n".encode(), "Zip proof mismatch")
    result = temp / "proof"
    require(not os.path.lexists(result), "Smoke destination already exists")
    run("bash", TOOLS / "smoke-mac.sh", archive, result, arch)
    image = result / "screenshot.png"
    require(image.is_file() and image.resolve() == image and image.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"),
            "Missing screenshot proof")


def main(mode):
    arch = os.environ["ARCH"]
    machine, target = MACHINES[arch]
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    require(sys.platform == "darwin" and platform.machine() == machine and
            read("git", "rev-parse", "HEAD") == os.environ["GITHUB_WORKFLOW_SHA"] == os.environ["GITHUB_SHA"],
            "Runner or workflow commit mismatch")
    check_pins(arch)
    for helper in ("smoke-mac.sh", "smoke-mac.mjs"):
        require((TOOLS / helper).is_file(), "Missing smoke helper")
    name = f"Interpreter-mac-{arch}-{VERSION}.zip"
    if mode in ("preflight", "build"):
        space(temp, 13)
        if mode == "build":
            build(temp, arch, machine, target, name)
    else:
        require(mode in ("smoke-preflight", "smoke"), "Unexpected operation")
        expected = os.environ["MAC_APP_ZIP_SHA256"]
        require(valid(expected) and re.fullmatch("[1-9][0-9]*", os.environ["ARTIFACT_ID"]), "Missing builder proof")
        space(temp, 5)
        if mode == "smoke":
            smoke(temp, arch, name, expected)


if __name__ == "__main__":
    main(*sys.argv[1:])
