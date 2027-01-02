"""Manual unsigned Mac builds. The workflow checkout supplies tools only.

The build has two parts. "native" compiles the runtime, the model engine and the
computer use driver, which takes hours and rarely changes. "app" builds the
desktop around the result of an earlier native part, given back as one pinned file.
"""

from concurrent.futures import ThreadPoolExecutor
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
import time

VERSION = "0.2.285"
RUNTIME = "0.0.78"
ENGINE = ("171527522610996f5f0acf12334e185156ca8f44", "edfc268afdd23857cea6dca0bc97dae637b7f811")
# The oldest macOS that llama.cpp itself is released for.
ENGINE_MACOS = "13.3"
V8_MANIFEST_SHA256 = {
    "aarch64-apple-darwin": "5cebc5830127b460ae8af23004430fd70b535bb22d599d68d024b60df08400d8",
    "x86_64-apple-darwin": "f9259abda68c50bfd71d856ece97d272832ac9c18e91fdc892fa9625a003b7bc",
}
RG_SHA256 = {
    "aarch64-apple-darwin": "5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1",
    "x86_64-apple-darwin": "aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa",
}
ZSH_SHA256 = {
    "arm64": "b69893d9da08786211bac0862212e26a8a31af24eb77da21692671c58d388b8d",
    "x64": "901782b34a9742b9962199332934ac77229073760bf837bc86b156ce4b86b9fa",
}
PDFCPU_SHA256 = {
    "arm64": "3646af50f8ae12dccdabc73df52506029c52370ed741c28635667022fd00263c",
    "x64": "c62514a50f88cfe5d90b0232f1d61863f0e6e1c91136332e4704e65e95b1321f",
}
PLAYWRIGHT_SHA512 = "86eb6b6b29f29f7d45f8189f99ef8fb3d56ae7d84ab940b3ec7d640ce701b3eda81a0b8a9164d4e746c15abb73df83945a6230a414d60f16913d7ac85e482f99"
UPDATE_URL = "https://downloads.openinterpreter.com/releases/"
MACHINES = {"arm64": ("arm64", "aarch64-apple-darwin"), "x64": ("x86_64", "x86_64-apple-darwin")}
TOOLS = Path(__file__).resolve().parent
sys.path.insert(0, str(TOOLS))
import mac_source
from mac_diagnostics import openssl3, record, stage


def require(ok, message):
    if not ok:
        record((message + "\n").encode())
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
    require(valid(mac_source.ARCHIVE_SHA256) and os.environ.get("BUNDLE_SHA256") == mac_source.ARCHIVE_SHA256,
            "Archive pins disagree")
    mac_source.pins()
    require("support" in mac_source.EXPORT_TREES, "Missing reviewed shell payload")
    require(all(valid(x, 40) for x in ENGINE), "Missing engine revision")
    target = MACHINES[arch][1]
    require(valid(V8_MANIFEST_SHA256[target]) and valid(RG_SHA256[target]) and
            valid(ZSH_SHA256[arch]) and valid(PDFCPU_SHA256[arch]) and valid(PLAYWRIGHT_SHA512, 128), "Missing dependency pins")


def read(*args, cwd=None):
    result = subprocess.run(args, cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True)
    for line in result.stderr.splitlines(keepends=True):
        record(line)
    result.check_returncode()
    return result.stdout.decode().strip()


def run(*args, cwd=None, **env):
    # Never echo argv. Drain both output streams into this thread's private log.
    with subprocess.Popen(args, cwd=cwd, env={**os.environ, **env}, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as child:
        for line in child.stdout:
            record(line)
        if child.wait():
            raise subprocess.CalledProcessError(child.returncode, args[0])


def space(root, gib):
    free = shutil.disk_usage(root).free
    record(f"Disk free {free} bytes, required {gib} GiB\n".encode())
    require(free >= gib * 2**30, "Insufficient free space")


def checkout(dest, repo, commit, tree):
    require(valid(commit, 40), "Invalid source revision")
    run("git", "init", "-q", dest)
    run("git", "fetch", "--depth=1", "--no-tags", "--no-recurse-submodules",
        f"https://github.com/{repo}.git", commit, cwd=dest)
    require(read("git", "rev-parse", "FETCH_HEAD", cwd=dest) == commit, "Fetch mismatch")
    run("git", "checkout", "-q", "--detach", commit, cwd=dest)
    require(read("git", "rev-parse", "HEAD", cwd=dest) == commit, "Commit mismatch")
    actual = read("git", "rev-parse", "HEAD^{tree}", cwd=dest)
    require(actual == tree
            and not read("git", "status", "--porcelain", cwd=dest), "Source tree mismatch")


def fetch(url, dest, sha, algorithm="sha256"):
    require(valid(sha, hashlib.new(algorithm).digest_size * 2) and not dest.exists(), "Invalid asset pin or occupied destination")
    run("curl", "-qfsSL", "--proto", "=https", "--proto-redir", "=https",
        "--max-time", "300", "--retry", "5", "--retry-all-errors", "--output", dest, url)
    with dest.open("rb") as stream:
        require(hashlib.file_digest(stream, algorithm).hexdigest() == sha, "Asset digest mismatch")


def v8(oi, work, target):
    # Authenticate the manifest before following either of its file digests.
    name = f"rusty_v8_ptrcomp_sandbox_release_{target}"
    sums = name + ".sha256"
    url = "https://github.com/openai/codex/releases/download/rusty-v8-v152.2.0/"
    trusted = oi / "third_party/v8/rusty_v8_152_2_0_release_manifests.sha256"
    pins = [line.split()[0] for line in trusted.read_text().splitlines() if line.endswith("  " + sums)]
    require(pins == [V8_MANIFEST_SHA256[target]], "V8 manifest pin missing or changed")
    fetch(url + sums, work / sums, pins[0])
    files = ["lib" + name + ".a.gz", f"src_binding_ptrcomp_sandbox_release_{target}.rs"]
    rows = [line.split() for line in (work / sums).read_text().splitlines()]
    require(len(rows) == 2 and sorted(f for _, f in rows) == files, "Unexpected V8 manifest")
    for sha, filename in rows:
        fetch(url + filename, work / filename, sha)
    return {"RUSTY_V8_ARCHIVE": str(work / files[0]), "RUSTY_V8_SRC_BINDING_PATH": str(work / files[1])}


# Bind the engine producer independently of the source archive.
PRODUCER = {
    ".github/scripts/build-llama-server-artifact.sh": "d85bd80828e6f695b181d2aa8e0ff1faa2b53b70a7b7485f1a699c20d6e1254f",
    ".github/scripts/llama_server_artifacts.py": "c551e0f10f24d5838493ecb39c42ee07cbc625001d3f2d4b598bad53ffe7f23f",
    ".github/scripts/llama_linux_link.py": "f21312a12aa198ecc8f94d99e92cd5ae9b4dadd0c0dee4f279d71c34aa2b4de7",
}
ENGINE_NOTICES = {
    "LICENSE-httplib": "4b45cbe16d7b71b89ae6127e26e0d90a029198ca5e958ad8e3d0b8bbed364d8b",
    "LICENSE-jsonhpp": "c0d068392ea65358b798b8c165103560f06e9e3b38c4ab4e2d8810a7b931af86",
    "LICENSE-llama.cpp": "94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d",
    "LICENSE-vendors": "b5e6fce0cb719fc4bc877b1b5c9e2363ad2008ed0279b88cd55f99a4007fb0cc",
}
ZSH_NOTICES = {
    "LICENCE-zsh": "d06fdf3ef9b1ec69d6b9e170b0a9516fbad3523261ff1668bde3bfea6e0ef5f5",
    "LICENSE": "d17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc",
    "NOTICE": "9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915",
    "NOTICE-Zsh-headers.txt": "b0390f1fa753eb6d0a24f37cbbee1f18b69ca9c0ffd63556f2f6ae33ec8aad6e",
}


def check_files(root, expected):
    require(root.is_dir() and not root.is_symlink(), "Invalid resource directory")
    for name, sha in expected.items():
        path = root / name
        require(path.is_file() and not path.is_symlink() and path.resolve() == path
                and digest(path) == sha, "Resource identity mismatch")


def stage_shell(support, runtime, arch):
    shell = runtime / "codex-resources/zsh"
    source = support / arch / "zsh"
    notices = support / "licenses/zsh"
    expected = {"bin/zsh": ZSH_SHA256[arch]}
    check_files(source, expected)
    check_files(notices, ZSH_NOTICES)
    require(set(inventory(source)) == set(expected) and set(inventory(notices)) == set(ZSH_NOTICES),
            "Shell inventory mismatch")
    shutil.copytree(source, shell)
    shutil.copytree(notices, shell / "licenses")
    check_files(shell, expected)
    check_files(shell / "licenses", ZSH_NOTICES)
    return shell


def verify_metal(directory, target, machine):
    binary = directory / f"llama-server-{target}"
    require({p.name for p in directory.iterdir()} == {*ENGINE_NOTICES, binary.name},
            "Unexpected engine contents")
    check_files(directory, ENGINE_NOTICES)
    require(binary.is_file() and not binary.is_symlink() and os.access(binary, os.X_OK)
            and read("lipo", "-archs", binary) == machine, "Expected a native thin executable")
    libs = [line.strip().split(" (", 1)[0] for line in read("otool", "-L", binary).splitlines()[1:]]
    require(all(lib.startswith(("/System/Library/", "/usr/lib/")) for lib in libs)
            and any("/Metal.framework/" in lib for lib in libs), "Unexpected engine linkage")
    commands = read("otool", "-l", binary)
    sections = re.findall(r"sectname __ggml_metallib\s+segname __DATA\s+addr 0x[0-9a-fA-F]+"
                          r"\s+size (0x[0-9a-fA-F]+)\s+offset ([0-9]+)", commands)
    require(len(sections) == 1, "Missing embedded Metal kernels")
    size, offset = int(sections[0][0], 16), int(sections[0][1])
    require(0 < size <= binary.stat().st_size - offset and offset > 0, "Invalid Metal section")
    with binary.open("rb") as stream:
        stream.seek(offset)
        section = stream.read(size)
    require(len(section) == size and b"kernel " in section, "Empty Metal kernels")
    return {"bytes": size, "sha256": hashlib.sha256(section).hexdigest()}


def build_engine(oi, work, target, machine):
    check_files(oi, PRODUCER)
    space(work, 4)
    checkout(oi / "llama.cpp", "ggml-org/llama.cpp", *ENGINE)
    run("bash", ".github/scripts/build-llama-server-artifact.sh", cwd=oi, TARGET=target,
        CODEX_REPO_ROOT=str(oi), GITHUB_WORKSPACE=str(oi), RUNNER_TEMP=str(work),
        MACOSX_DEPLOYMENT_TARGET=ENGINE_MACOS, CMAKE_OSX_ARCHITECTURES=machine)
    build_dir = work / f"llama-server-build-{target}"
    flags = {"CMAKE_BUILD_TYPE": "Release", "GGML_METAL": "ON", "GGML_METAL_EMBED_LIBRARY": "ON",
             "LLAMA_BUILD_SERVER": "ON"}
    for key in ("BUILD_SHARED_LIBS", "GGML_BACKEND_DL", "GGML_NATIVE", "GGML_OPENMP", "GGML_BLAS",
                "GGML_LLAMAFILE", "LLAMA_OPENSSL", "LLAMA_BUILD_TESTS", "LLAMA_BUILD_APP",
                "LLAMA_BUILD_UI", "LLAMA_USE_PREBUILT_UI", "LLAMA_BUILD_EXAMPLES"):
        flags[key] = "OFF"
    cache = (build_dir / "CMakeCache.txt").read_text().splitlines()
    for key, value in flags.items():
        require([line.partition("=")[2] for line in cache if line.startswith(key + ":")] == [value],
                "Engine configuration mismatch")
    files = oi / "dist/llama-server" / target
    metal = verify_metal(files, target, machine)
    # Without this the engine is made for the macOS of the runner. It then expects
    # Metal classes that older versions do not have and does not start there.
    commands = read("otool", "-l", files / f"llama-server-{target}")
    require(re.findall(r"\bminos ([0-9.]+)", commands) == [ENGINE_MACOS], "Engine needs a newer macOS")
    receipt = {"target": target, "sourceTag": "b12774", "sourceCommit": ENGINE[0], "sourceTree": ENGINE[1],
               "producerSha256": PRODUCER[".github/scripts/build-llama-server-artifact.sh"],
               "flags": flags, "strip": "-x", "embeddedMetal": metal,
               "files": {p.name: {"sha256": digest(p), "bytes": p.stat().st_size}
                         for p in sorted(files.iterdir())}}
    shutil.rmtree(build_dir)
    return files, receipt


def stage_runtime(oi, package, release, engine, receipt, target):
    # This is the unsigned app layout, not an OI release archive. Bind this
    # job's verified compiler outputs without inventing a release manifest.
    binary = f"llama-server-{target}"
    engine_sha = receipt["files"][binary]["sha256"]
    require(receipt["target"] == target and valid(engine_sha), "Engine target mismatch")
    check_files(engine, {**ENGINE_NOTICES, binary: engine_sha})
    run("python3", "-c", """
from pathlib import Path
import sys
from codex_package.layout import copy_entrypoint_alias, copy_executable, write_json, LAYOUT_VERSION
from codex_package.llama_server import verify_llama_server_input
from codex_package.oix_engine import EngineInventory, RESOURCE_DIR
from codex_package.ripgrep import fetch_rg
from codex_package.targets import PACKAGE_VARIANTS, TARGET_SPECS
import json, shutil

package, release, engine = map(Path, sys.argv[1:4])
target, version, sha, notices = sys.argv[4:]
variant = PACKAGE_VARIANTS["open-interpreter"]
spec = TARGET_SPECS[target]
inputs = EngineInventory("llama-server", sha, json.loads(notices))
server = engine / ("llama-server-" + target)
verify_llama_server_input(server, sha, spec)
package.mkdir(parents=True)
entrypoint = "bin/" + variant.entrypoint_name(spec)
files = {entrypoint: release / variant.cargo_bin, "codex-path/rg": fetch_rg(spec),
         RESOURCE_DIR + "/llama-server": server}
for name in ("codex-code-mode-host", "codex-exec-server", "codex-app-server"):
    files["bin/" + name] = release / name
for name, source in files.items():
    if not source.is_file() or source.is_symlink():
        raise ValueError("Invalid native input")
    copy_executable(source, package / name, is_windows=False)
copy_entrypoint_alias(package, variant, spec)
for name in inputs.notices:
    shutil.copyfile(engine / name, package / RESOURCE_DIR / name)
verify_llama_server_input(package / RESOURCE_DIR / "llama-server", sha, spec)
write_json(package / "codex-package.json", {
    "layoutVersion": LAYOUT_VERSION, "version": version, "target": target, "variant": variant.name,
    "entrypoint": entrypoint, "execServer": "bin/codex-exec-server", "resourcesDir": "codex-resources",
    "pathDir": "codex-path", **inputs.metadata(),
})
""", package, release, engine, target, RUNTIME, engine_sha, json.dumps(ENGINE_NOTICES),
        cwd=oi, PYTHONPATH=str(oi / "scripts"))
    primary = digest(release / "codex")
    checks = {"bin/interpreter": primary, "bin/i": primary}
    for name in ("codex-code-mode-host", "codex-exec-server", "codex-app-server"):
        checks["bin/" + name] = digest(release / name)
    check_files(package, checks)
    check_files(package / "codex-resources/llama.cpp", {**ENGINE_NOTICES, "llama-server": engine_sha})
    expected = set(checks) | {"codex-path/rg", "codex-package.json",
                              "codex-resources/llama.cpp/llama-server"}
    expected.update("codex-resources/llama.cpp/" + n for n in ENGINE_NOTICES)
    files = {p.relative_to(package).as_posix() for p in package.rglob("*") if not p.is_dir()}
    require(files == expected and not (package / "bin/i").samefile(package / "bin/interpreter"),
            "Unexpected runtime layout")
    for name in ("interpreter", "i"):
        require(read(package / "bin" / name, "--version") == f"interpreter {RUNTIME}", "CLI version mismatch")


def native_settings(folder):
    """Commit stamp, extra Cargo features and input files from the pinned bundle. None of it is printed."""
    settings = json.loads((folder / "settings.json").read_text())
    require(set(settings) == {"commit", "features", "files"}, "Invalid native settings")
    features, files = settings["features"], settings["files"]
    require(all(re.fullmatch(r"[a-z0-9-]+/[a-z0-9-]+", name) for name in features)
            and all(re.fullmatch(r"INTERPRETER_[A-Z_]+_FILE", key) and re.fullmatch(r"[a-z0-9-]+", name)
                    and (folder / name).is_file() for key, name in files.items()), "Invalid native settings")
    require(valid(settings["commit"], 40), "Invalid native settings")
    return features, {"STABLE_GIT_COMMIT": settings["commit"],
                      **{key: str((folder / name).resolve()) for key, name in files.items()}}


def native(oi, work, arch, target):
    import tomllib
    rust = oi / "codex-rs"
    require(tomllib.loads((rust / "rust-toolchain.toml").read_text())["toolchain"]["channel"] == "1.99.1",
            "Rust version mismatch")
    os.environ.update(CODEX_REPO_ROOT=str(oi), BRAND_FILE="brand/brand.toml", TARGET=target)
    run("python3", "-c", """
from pathlib import Path
from codex_package.oix_candidate import validate_source_version, validate_source_brand
import sys
validate_source_version(Path('codex-rs'), sys.argv[1])
validate_source_brand(Path.cwd(), 'brand/brand.toml')
""", RUNTIME, cwd=oi, PYTHONPATH=str(oi / "scripts"))
    rg = (oi / "scripts/codex_package/rg").read_text().split("\n", 1)[1]
    spec = json.loads(rg)["platforms"]["macos-" + target.split("-")[0]]
    url = f"https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-{target}.tar.gz"
    require(spec["providers"][0]["url"] == url and spec["hash"] == "sha256"
            and spec["digest"] == RG_SHA256[target], "Unreviewed ripgrep input")

    space(work, 11)
    jobs = read("sysctl", "-n", "hw.logicalcpu")
    require(jobs.isdecimal() and int(jobs) > 0, "Invalid CPU count")
    target_dir = work / "target"
    features, settings = native_settings(work / "source/support/native")

    def compile_runtime():
        run("rustup", "toolchain", "install", "1.99.1", "--profile", "minimal", "--target", target)
        space(work, 9)
        for left in (2, 1, 0):
            try:
                run("cargo", "+1.99.1", "fetch", "--locked", "--target", target, cwd=rust)
                break
            except subprocess.CalledProcessError:
                if not left:
                    raise
                time.sleep(30)
        run("cargo", "+1.99.1", "build", "--locked", "--release", "-j", jobs, "--target", target,
            "--features", ",".join(["codex-brand/candidate", *features]),
            "--bin", "codex", "--bin", "codex-app-server",
            "--bin", "codex-code-mode-host", "--bin", "codex-exec-server", cwd=rust,
            CARGO_TARGET_DIR=str(target_dir), **settings, **v8(oi, work, target))

    def task(name, fn, *args):
        with stage(work.parent, name):
            return fn(*args)

    # Each producer owns a disjoint output.
    with ThreadPoolExecutor(max_workers=2) as pool:
        metal = pool.submit(task, "metal", build_engine, oi, work, target, MACHINES[arch][0])
        rust_build = pool.submit(task, "rust", compile_runtime)
        engine, receipt = metal.result()
        rust_build.result()

    for name in ("codex", "codex-exec-server"):
        require(settings["STABLE_GIT_COMMIT"].encode() in (target_dir / target / "release" / name).read_bytes(),
                "Program without its commit")
    package = work / "native/oix"
    package.parent.mkdir()
    with stage(work.parent, "runtime-layout"):
        stage_runtime(oi, package, target_dir / target / "release", engine, receipt, target)
        shutil.rmtree(target_dir)
    return jobs, receipt


def compile_driver(ws, work, machine, triple, jobs):
    space(work, 4)
    cua = ws / "submodules/interpreter-cua/libs/cua-driver/rust"
    target = work / "driver-target"
    run("cargo", "+1.99.1", "build", "--locked", "--release", "-j", jobs, "--target", triple,
        "--package", "cua-driver", "--bin", "cua-driver", cwd=cua, CARGO_TARGET_DIR=str(target))
    driver = work / "native/cua-driver"
    shutil.copy2(target / triple / "release/cua-driver", driver)
    run("lipo", driver, "-verify_arch", machine)
    shutil.rmtree(target)


def native_identity(arch):
    # The sources and the recipe that decide these binaries. A later app part
    # accepts the file only while all of them are still the reviewed ones.
    return {"arch": arch, "runtime": RUNTIME, "engine": list(ENGINE),
            "trees": {name: mac_source.EXPORT_TREES[name] for name in ("native", "cua", "support")}}


def pack_native(work, output, arch, receipt):
    import tarfile
    root = work / "native"
    (root / "receipt.json").write_text(json.dumps(
        {"identity": native_identity(arch), "metal": receipt, "files": inventory(root)}, sort_keys=True) + "\n")
    output.mkdir()
    dest = output / "native.tar"
    with tarfile.open(dest, "x") as archive:
        for path in sorted(root.rglob("*")):
            archive.add(path, arcname=path.relative_to(root).as_posix(), recursive=False)
    # Not secret. It ties the file that comes back later to this run.
    print("Native part SHA-256 " + digest(dest), flush=True)


def unpack_native(archive, work, ws, arch):
    import tarfile
    require(digest(archive) == os.environ["NATIVE_SHA256"], "Native part changed")
    root = work / "native"
    root.mkdir()
    with tarfile.open(archive) as source:
        require(all(m.isfile() or m.isdir() for m in source), "Unexpected native part")
        source.extractall(root, filter="data")
    archive.unlink()
    receipt_file = root / "receipt.json"
    receipt = json.loads(receipt_file.read_text())
    receipt_file.unlink()
    require(receipt["identity"] == native_identity(arch), "Native part belongs to other sources")
    require(inventory(root) == receipt["files"], "Native part is incomplete")
    package = ws / "resources/oix" / f"darwin-{arch}"
    package.parent.mkdir(parents=True, exist_ok=True)
    (root / "oix").rename(package)
    for name in ("interpreter", "i"):
        require(read(package / "bin" / name, "--version") == f"interpreter {RUNTIME}", "CLI version mismatch")
    return package, root / "cua-driver", receipt["metal"]


def desktop_inputs(ws, work, arch, machine, runtime, driver):
    import tarfile
    shell = stage_shell(work / "source/support", runtime, arch)
    for dest in (driver, shell / "bin/zsh"):
        require(os.access(dest, os.X_OK), "Missing required executable")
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


def install(ws, work):
    space(work, 8)
    require(read("pnpm", "--version", cwd=ws) == "9.15.9", "pnpm version mismatch")
    run("pnpm", "install", "--frozen-lockfile", cwd=ws)
    extension = ws / "apps/interpreter-extension"
    run("pnpm", "install", "--frozen-lockfile", "--prod=false", cwd=extension)
    # The browser part is bundled with Bun, which the runner does not have.
    run("npm", "install", "--prefix", work / "ci-tools", "--no-save", "--no-package-lock", "--no-audit", "--no-fund",
        "bun@1.2.20", cwd=work)
    require(read("bun", "--version", cwd=ws) == "1.2.20", "Bun version mismatch")


def desktop(ws, work, arch, driver):
    os.environ["INTERPRETER_CUA_DRIVER_PREBUILT_PATH"] = str(driver)
    extension = ws / "apps/interpreter-extension"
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
    app = ws / "dist" / directory / "Interpreter.app"
    # electron-builder writes this file only for zip and disk image targets. The
    # app cannot fetch its next version without it.
    product = json.loads((ws / "distribution/product.official.json").read_text())
    require(UPDATE_URL in json.dumps(product), "Unexpected update address")
    with (app / "Contents/Resources/app-update.yml").open("x") as out:
        out.write(f"provider: generic\nurl: {UPDATE_URL}\nchannel: latest\n"
                  "useMultipleRangeRequest: false\nupdaterCacheDirName: interpreter-updater\n")
    return app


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


def deployment_floor(paths, machine, info):
    # Read the actual selected slice rather than inferring a deployment target
    # from a runner label, SDK version, or the compiler host.
    versions = [info.get("LSMinimumSystemVersion", "0")]
    for path in paths:
        commands = read("otool", "-arch", machine, "-l", path)
        matches = re.findall(r"cmd LC_(?:BUILD_VERSION|VERSION_MIN_MACOSX)\s+"
                             r"cmdsize \d+\s+(?:platform \w+\s+)?(?:minos|version) ([0-9.]+)", commands)
        require(len(matches) == 1, "Missing deployment version")
        versions.extend(matches)
    return max(versions, key=lambda version: tuple(map(int, version.split("."))))


# Programs that need a newer macOS than the app promises. Every other program
# in the app must start on the promised version. Paths are below Contents/Resources.
NEWER = {
    "cua-driver/cua-driver": "13.0",
    "oix/codex-resources/llama.cpp/llama-server": ENGINE_MACOS,
    "app.asar.unpacked/node_modules/uiohook-napi/": "13.5",
    "app.asar.unpacked/node_modules/onnxruntime-node/": "14.0",
    "app.asar.unpacked/node_modules/@nut-tree-fork/libnut-darwin/": "14.0",
    "oix/codex-resources/zsh/bin/zsh": "15.0",
}


def number(version):
    parts = [int(part) for part in version.split(".")]
    return tuple(parts + [0] * (3 - len(parts)))


def oldest_macos(path):
    """The macOS version each part of a program was built for. Read from the file
    itself, because otool takes the brackets in "Helper (GPU).app" for an archive."""
    import struct
    with path.open("rb") as stream:
        head = stream.read(4096)
        if head[:4] == b"\xcf\xfa\xed\xfe":
            starts = [0]
        elif head[:4] == b"\xca\xfe\xba\xbe" and 0 < struct.unpack(">I", head[4:8])[0] <= 20:
            count = struct.unpack(">I", head[4:8])[0]
            starts = [struct.unpack(">I", head[16 + 20 * k:20 + 20 * k])[0] for k in range(count)]
        else:
            return None
        found = []
        for start in starts:
            stream.seek(start)
            header = stream.read(32)
            require(header[:4] == b"\xcf\xfa\xed\xfe", "Unexpected program format")
            count, size = struct.unpack("<II", header[16:24])
            commands, at, version = stream.read(size), 0, None
            for _ in range(count):
                kind, length = struct.unpack("<II", commands[at:at + 8])
                # LC_BUILD_VERSION and LC_VERSION_MIN_MACOSX
                if kind in (0x32, 0x24):
                    where = at + (12 if kind == 0x32 else 8)
                    value = struct.unpack("<I", commands[where:where + 4])[0]
                    version = f"{value >> 16}.{value >> 8 & 255}.{value & 255}"
                at += length
            found.append(version)
        return found


def promised_macos(contents, info):
    promise = info.get("LSMinimumSystemVersion")
    require(promise and number(promise) >= (12, 0, 0), "No promised macOS version")
    refused = 0
    for path in sorted(contents.rglob("*")):
        found = oldest_macos(path) if path.is_file() and not path.is_symlink() else None
        if found is None:
            continue
        name = path.relative_to(contents).as_posix()
        limit = max((version for prefix, version in NEWER.items()
                     if name.removeprefix("Resources/").startswith(prefix)), key=number, default=promise)
        for version in found:
            if not version or number(version) > number(limit):
                refused += 1
                record(f"{name} needs macOS {version}, allowed {limit}\n".encode())
    require(not refused, "A program needs a newer macOS than the app promises")


def verify_app(ws, app, runtime, arch, machine, target):
    contents = app / "Contents"
    resources = contents / "Resources"
    oix = resources / "oix"
    info = plistlib.loads((contents / "Info.plist").read_bytes())
    require(info["CFBundleShortVersionString"] == VERSION and info["CFBundleExecutable"] == "Interpreter",
            "Wrong application identity")
    promised_macos(contents, info)
    run("node", "-e", """
const asar = require('@electron/asar');
const pkg = JSON.parse(asar.extractFile(process.argv[1], 'package.json'));
if (pkg.version !== process.argv[2] || !pkg.main || !asar.statFile(process.argv[1], pkg.main))
  throw Error('Invalid packaged application');
""", resources / "app.asar", VERSION, cwd=ws)
    metadata = json.loads((oix / "codex-package.json").read_text())
    engine = "codex-resources/llama.cpp/llama-server"
    require(metadata["target"] == target and metadata["version"] == RUNTIME
            and metadata["layoutVersion"] == 1 and metadata["variant"] == "open-interpreter"
            and metadata["llamaServerNotices"] == ENGINE_NOTICES
            and metadata["entrypoint"] == "bin/interpreter" and metadata["llamaServer"] == engine
            and metadata["llamaServerSha256"] == digest(oix / engine), "Invalid native runtime")
    expected = runtime.copy()
    expected["bin/i"] = {"link": "interpreter"}
    require(inventory(oix) == expected, "Runtime changed during packaging")
    for name in ("interpreter", "i", "codex-code-mode-host", "codex-exec-server", "codex-app-server"):
        require(os.access(oix / "bin" / name, os.X_OK), "Missing executable")
    paths = [contents / "MacOS/Interpreter",
             contents / "PlugIns/InterpreterFinderSync.appex/Contents/MacOS/InterpreterFinderSync",
             resources / "cua-driver/cua-driver", resources / "pdfcpu/pdfcpu",
             resources / f"qwen-asr/darwin-{arch}/qwen_asr", oix / engine,
             oix / "codex-path/rg", oix / "codex-resources/zsh/bin/zsh", *(oix / "bin").iterdir()]
    overlay = resources / "interpreter-overlay"
    paths.extend(overlay / name for name in (
        "accessibility-tree", "ax-set-focused-text", "focus-window", "keyboard-monitor",
        "progressive-blur", "speech-recognizer", "verified-point", "window-tracker",
        "native/window_pin.node"))
    paths.append(contents / "Frameworks/Electron Framework.framework/Electron Framework")
    for path in paths:
        require(os.access(path, os.X_OK), "Non-executable program")
        run("lipo", path, "-verify_arch", machine)
    require(f"url: {UPDATE_URL}\n" in (resources / "app-update.yml").read_text(), "Missing update address")
    check_files(oix / "codex-resources/zsh/licenses", ZSH_NOTICES)
    require(digest(oix / "codex-resources/zsh/bin/zsh") == ZSH_SHA256[arch], "Packaged shell mismatch")
    require(read("lipo", "-archs", paths[0]) == machine, "Wrong Electron architecture")
    require(not (contents / "_CodeSignature").exists(), "Unexpected app signature")
    return deployment_floor(paths, machine, info)


def freeze(ws, app, output, zip_name, arch, job_output, floor, receipt):
    output.mkdir()
    rules = output / "signing-inputs"
    plists = list(ws.glob("build/azure-pipelines/darwin/*entitlements.plist"))
    require({f"{name}-entitlements.plist" for name in
             ("app", "finder-sync", "helper-gpu", "helper-plugin", "helper-renderer")} == {p.name for p in plists},
            "Missing entitlements")
    wrappers = list(ws.glob("scripts/ci/codesign-bin/**/*"))
    require(wrappers == [ws / "scripts/ci/codesign-bin/codesign"], "Signing rules changed")
    for path in [*plists, *wrappers, ws / "scripts/ci/codesign-retry.mjs",
                 ws / "scripts/electron-builder/sign-mac.cjs"]:
        require(path.is_file() and not path.is_symlink(), "Unexpected signing input")
        dest = rules / path.relative_to(ws)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, dest)
    require((rules / "scripts/ci/codesign-bin/codesign").is_file(), "Missing codesign rule")
    manifest = {"sources": {"arch": arch, "version": VERSION, "runtime": RUNTIME},
                "checkedMinimumMacOS": floor, "files": inventory(app), "signingInputs": inventory(rules)}
    engine_sha = manifest["files"]["Contents/Resources/oix/codex-resources/llama.cpp/llama-server"]["sha256"]
    require(engine_sha == receipt["files"]["llama-server-" + MACHINES[arch][1]]["sha256"],
            "Packaged engine differs from this build")
    manifest.update(engineSha256=engine_sha, metal=receipt)
    (output / "bundle.json").write_text(json.dumps(manifest, sort_keys=True) + "\n")
    space(output, 2)
    archive = output / zip_name
    run("ditto", "-c", "-k", "--keepParent", app, archive)
    run("unzip", "-tqq", archive)
    sha = digest(archive)
    (output / "SHA256SUMS").write_text(f"{sha}  {zip_name}\n")
    with open(job_output, "a") as out:
        print(f"zip_sha256={sha}", file=out)
        print("manifest_sha256=" + digest(output / "bundle.json"), file=out)


def build(temp, arch, machine, target, zip_name, part):
    require(os.environ.get("CSC_IDENTITY_AUTO_DISCOVERY") == "false", "Signing must be disabled")
    with tempfile.TemporaryDirectory(prefix="mac-build-", dir=temp) as scratch:
        work = Path(scratch)
        job_output = os.environ["GITHUB_OUTPUT"]
        expected = os.environ["BUNDLE_SHA256"]
        native_sha = os.environ.get("NATIVE_SHA256", "")
        # Do not pass runner command channels, GitHub event or action variables
        # to the build. Put package-manager scratch in this job's own directory.
        path = os.environ["PATH"]
        os.environ.clear()
        os.environ.update(PATH=f"{work}:{work}/ci-tools/node_modules/.bin:{path}", HOME=str(work), TMPDIR=str(work), LANG="en_US.UTF-8",
                          CSC_IDENTITY_AUTO_DISCOVERY="false", CI="true", GIT_ALLOW_PROTOCOL="https",
                          GIT_TERMINAL_PROMPT="0", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                          CARGO_HOME=str(work / "cargo"), RUSTUP_HOME=str(work / "rustup"),
                          # Cargo's own transport drops the large V8 submodules on macOS.
                          CARGO_NET_GIT_FETCH_WITH_CLI="true", CARGO_NET_RETRY="10",
                          CARGO_PROFILE_RELEASE_LTO="off", CARGO_PROFILE_RELEASE_CODEGEN_UNITS="16",
                          # No symbols are archived for this build. Do not spend time and space on them.
                          CARGO_PROFILE_RELEASE_DEBUG="none", CARGO_PROFILE_RELEASE_STRIP="symbols",
                          NATIVE_SHA256=native_sha,
                          COREPACK_HOME=str(work / "corepack"), npm_config_store_dir=str(work / "store"),
                          npm_config_cache=str(work / "npm"),
                          # Two install scripts can fetch the same Node headers at once and read a half-written file.
                          npm_config_child_concurrency="1")
        root = work / "source"
        archive = temp / "source.tgz"
        with stage(temp, "source-verification"):
            mac_source.unpack(archive, root, expected)
            archive.unlink()
        ws, oi = root / "desktop", root / "native"
        run("corepack", "enable", "pnpm", "--install-directory", work)
        pkg = json.loads((ws / "package.json").read_text())
        require((ws / ".nvmrc").read_text().strip() == "22.22.1" and
                read("node", "--version") == "v22.22.1", "Unexpected builder Node")
        require(pkg["devDependencies"]["electron"] == "42.11.16" and
                pkg["devDependencies"]["electron-builder"] == "26.18.0", "Unreviewed Electron version")
        require(pkg["publicVersion"] == pkg["version"] == VERSION and pkg["packageManager"] == "pnpm@9.15.9"
                and (part == "native" or read("node", "-p", "process.arch") == arch), "Desktop or tool identity mismatch")
        if part == "native":
            jobs, receipt = native(oi, work, arch, target)
            for key in ("CODEX_REPO_ROOT", "BRAND_FILE", "TARGET"):
                os.environ.pop(key)
            with stage(temp, "driver"):
                compile_driver(ws, work, machine, target, jobs)
            with stage(temp, "native-pack"):
                pack_native(work, temp / "verified", arch, receipt)
            return
        shutil.rmtree(oi)
        with stage(temp, "native-input"):
            runtime, driver, receipt = unpack_native(temp / "native.tar", work, ws, arch)
        with stage(temp, "desktop-install"):
            install(ws, work)
        with stage(temp, "desktop-inputs"):
            desktop_inputs(ws, work, arch, machine, runtime, driver)
        expected = inventory(runtime)
        with stage(temp, "desktop-build"):
            app = desktop(ws, work, arch, driver)
        with stage(temp, "app-verification"):
            floor = verify_app(ws, app, expected, arch, machine, target)
        with stage(temp, "zip-and-manifest"):
            freeze(ws, app, temp / "verified", zip_name, arch, job_output, floor, receipt)


def main(mode):
    arch = os.environ["ARCH"]
    machine, target = MACHINES[arch]
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    import tarfile, tomllib
    require(sys.version_info >= (3, 12) and callable(tarfile.data_filter) and callable(tomllib.loads),
            "Runner Python lacks required archive protections")
    # The native part for Intel is cross-compiled on Apple silicon, like upstream's
    # own releases. The Intel runners die before they are through with it.
    host = "arm64" if os.environ["PART"] == "native" else machine
    require(sys.platform == "darwin" and platform.machine() == host and
            read("git", "rev-parse", "HEAD") == os.environ["GITHUB_WORKFLOW_SHA"] == os.environ["GITHUB_SHA"],
            "Runner or workflow commit mismatch")
    require(os.environ["BUILD_STAGE"] == "app", "Unexpected build stage")
    openssl3()
    check_pins(arch)
    name = f"Interpreter-mac-{arch}-{VERSION}.zip"
    part = os.environ["PART"]
    require(mode in ("preflight", "build") and part in ("native", "app"), "Unexpected operation")
    require(part == "native" or valid(os.environ.get("NATIVE_SHA256", "")), "Missing native part")
    space(temp, 12)
    if mode == "build":
        build(temp, arch, machine, target, name, part)


if __name__ == "__main__":
    with stage(Path(os.environ["RUNNER_TEMP"]).resolve(strict=True), sys.argv[1]):
        main(*sys.argv[1:])
