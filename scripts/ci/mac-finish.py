"""Checks on a real Mac for an app that was signed and notarized elsewhere.

The public log shows only the name of each check and passed or failed. The
output of the tools goes into the encrypted results.
"""

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import time

TOOLS = Path(__file__).resolve().parent
REPO = TOOLS.parent.parent
sys.path.insert(0, str(TOOLS))
from mac_diagnostics import envelope

TEAM = "TR959V4Z23"
# The rule stored in the public 0.2.281, which macOS uses to recognize an update.
REQUIREMENT = ('=identifier "interpreter" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists '
               f'and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "{TEAM}"')
OLD = {
    "arm64": "9bc2efeac95a84e91e8c9f85741f7ba10df1993e7e804cb6a29d4e1598c57dc1",
    "x64": "af038b21f41b8be939923c6175a523f1297089a3ac14ff4496d9567cfcb4ff6c",
}
OLD_VERSION = "0.2.281"
# The same file the app itself fetches for its smallest recommended model.
MODEL_URL = ("https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/"
             "f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf")
MODEL_SHA256 = "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223"
INSTALLED = Path("/Applications/Interpreter.app")
PROGRAM = INSTALLED / "Contents/MacOS/Interpreter"

temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
arch, version, pin = (os.environ["FINISH_" + key] for key in ("ARCH", "VERSION", "SHA256"))
source = temp / "signed" / os.environ["FINISH_FILE"]
results = temp / "results"
failures = []


def clean():
    # Neither the app nor a tool needs anything of the runner.
    keep = {key: os.environ[key] for key in ("PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "SHELL") if key in os.environ}
    return {**keep, "LANG": "en_US.UTF-8"}


def run(name, *args, needs="", seconds=600, cwd=None, env=None, required=True):
    """Run a tool, keep its output and say in public only whether it passed."""
    with (results / (name + ".txt")).open("xb") as out:
        try:
            code = subprocess.run([str(a) for a in args], stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT,
                                  timeout=seconds, cwd=cwd, env={**clean(), **(env or {})}).returncode
        except (OSError, subprocess.TimeoutExpired) as error:
            out.write(type(error).__name__.encode())
            code = -1
    text = (results / (name + ".txt")).read_text(errors="replace")
    ok = code == 0 and needs in text
    print(f"{name}: {'passed' if ok else 'FAILED' if required else 'not passed, for information'}", flush=True)
    if not ok and required:
        failures.append(name)
    return ok, text


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def listing(root):
    found = {}
    for path in sorted(root.rglob("*")):
        name = path.relative_to(root).as_posix()
        if path.is_symlink():
            found[name] = "link " + os.readlink(path)
        elif path.is_file():
            found[name] = f"{path.stat().st_mode & 0o777:o} {digest(path)}"
    return found


def same(name, left, right):
    ok = left == right
    (results / (name + ".txt")).write_text("same\n" if ok else json.dumps(
        sorted(k for k in left.keys() | right.keys() if left.get(k) != right.get(k))[:200], indent=1))
    print(f"{name}: {'passed' if ok else 'FAILED'}", flush=True)
    if not ok:
        failures.append(name)


def codesign(name, app):
    run(name + "-codesign", "/usr/bin/codesign", "--verify", "--deep", "--strict", "--verbose=2", app)
    run(name + "-same-publisher", "/usr/bin/codesign", "--verify", "-R", REQUIREMENT, app)
    run(name + "-stapler", "/usr/bin/xcrun", "stapler", "validate", app)


def unpacked():
    app = temp / "app/Interpreter.app"
    if not app.is_dir():
        file = source
        if source.name in ("chrome-test.zip", "next-version.zip", "extra-test.zip"):
            run("unpack-test", "/usr/bin/ditto", "-x", "-k", source, temp / "test")
            file = temp / "test" / f"Interpreter-mac-{arch}-{version}.zip"
        run("unpack", "/usr/bin/ditto", "-x", "-k", file, app.parent)
    return app


def browser():
    # What Chrome control needs to know about the real browser. For information only.
    app = Path("/Applications/Google Chrome.app")
    run("chrome-details", "/usr/bin/codesign", "--display", "--verbose=4", "--requirements", "-", app, required=False)
    run("chrome-signature", "/usr/bin/codesign", "--verify", "--strict", "--verbose=2", app, required=False)
    run("chrome-extension", shutil.which("node"), TOOLS / "mac-chrome.mjs", app / "Contents/MacOS/Google Chrome",
        seconds=240, required=False)


def apple():
    run("host", "/usr/bin/sw_vers")
    # Could this Mac run an older macOS inside itself?
    run("host-virtual", "/usr/sbin/sysctl", "kern.hv_support", "machdep.cpu.brand_string", "hw.memsize", required=False)
    browser()
    # Hosted runners may have Gatekeeper switched off. Then its answer proves nothing.
    run("gatekeeper-status", "/usr/sbin/spctl", "--status", needs="assessments enabled", required=False)
    if source.suffix == ".dmg":
        run("image-verify", "/usr/bin/hdiutil", "verify", source)
        run("image-codesign", "/usr/bin/codesign", "--verify", "--strict", "--verbose=2", source)
        run("image-stapler", "/usr/bin/xcrun", "stapler", "validate", source)
        run("image-gatekeeper", "/usr/sbin/spctl", "--assess", "--type", "open", "--context", "context:primary-signature",
            "--verbose=4", source, needs="source=Notarized Developer ID")
        look_inside(source)
        return
    app = unpacked()
    codesign("app", app)
    run("app-details", "/usr/bin/codesign", "--display", "--verbose=4", "--requirements", "-", "--entitlements", "-", app)
    # As if it had just been downloaded with a browser.
    run("quarantine", "/usr/bin/xattr", "-w", "com.apple.quarantine", f"0081;{int(time.time()):x};Safari;", app)
    run("app-gatekeeper", "/usr/sbin/spctl", "--assess", "--type", "execute", "--verbose=4", app,
        needs="source=Notarized Developer ID")
    run("app-distribution", "/usr/bin/syspolicy_check", "distribution", app, required=False)
    run("quarantine-off", "/usr/bin/xattr", "-d", "com.apple.quarantine", app)


def smoke():
    out = temp / "smoke"
    run("smoke", "/bin/bash", TOOLS / "smoke-mac.sh", source, out, arch, seconds=10 * 60,
        env={"RUNNER_TEMP": str(temp), "MAC_APP_ZIP_SHA256": pin, "MAC_APP_VERSION": version})
    if out.is_dir():
        shutil.copytree(out, results / "smoke")
    engine = [line for line in (results / "smoke.txt").read_text(errors="replace").splitlines() if "engine alone" in line]
    if engine:
        print(engine[0], flush=True)
    # How much memory the engine really takes here, with a browser open.
    model = temp / "model.gguf"
    run("memory-model", "/usr/bin/curl", "-qfsSL", "--proto", "=https", "--proto-redir", "=https", "--retry", "3",
        "--output", model, MODEL_URL)
    if model.is_file() and digest(model) == MODEL_SHA256:
        run("memory", shutil.which("node"), TOOLS / "mac-memory.mjs",
            unpacked() / "Contents/Resources/oix/codex-resources/llama.cpp/llama-server", model, results / "memory.json",
            seconds=20 * 60, required=False)
        # Now the app itself, five starts with Chrome open. Informational: smoke above
        # already proves whether installed Local answers here, so a setup hiccup
        # in this extra pass must not fail the whole real-Mac run.
        fresh()
        home = temp / "local-home"
        kept = home / "models/huggingface/unsloth/Qwen3.5-2B-GGUF" / MODEL_URL.rpartition("/")[2]
        kept.parent.mkdir(parents=True)
        model.rename(kept)
        run("local-five-starts", shutil.which("node"), TOOLS / "mac-upgrade.mjs", "local", unpacked() / "Contents/MacOS/Interpreter",
            results / "local.json", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", seconds=25 * 60,
            required=False, env={"INTERPRETER_HOME": str(home)})
        fresh()


def chrome():
    # One private file holds the signed app and the test extension.
    if INSTALLED.exists():
        raise SystemExit("An app is already installed")
    run("chrome-install", "/usr/bin/ditto", unpacked(), INSTALLED)
    test = temp / "test"
    run("chrome-unpack-extension", "/usr/bin/ditto", "-x", "-k", test / "extension.zip", test / "extension")
    helper = INSTALLED / "Contents/Resources/chrome-control/InterpreterChromeHost"
    run("chrome-helper", "/usr/bin/codesign", "--display", "--verbose=4", "--entitlements", "-", helper,
        needs="Identifier=InterpreterChromeHost\n")
    run("chrome-control", shutil.which("node"), TOOLS / "mac-upgrade.mjs", "chrome", PROGRAM, results / "chrome.json",
        test / "extension", seconds=20 * 60)
    # The helper explains a refusal only in the system log.
    run("chrome-log", "/usr/bin/log", "show", "--last", "30m", "--style", "compact", "--predicate",
        'eventMessage CONTAINS "InterpreterChromeHost"', seconds=240, required=False)


def extra():
    # One private file holds the signed app and a check of its own.
    if INSTALLED.exists():
        raise SystemExit("An app is already installed")
    run("extra-install", "/usr/bin/ditto", unpacked(), INSTALLED)
    run("extra-check", shutil.which("node"), temp / "test/check.mjs", PROGRAM, results / "extra", seconds=40 * 60)


def fresh():
    home = Path.home()
    for path in ("Library/Application Support/Interpreter", "Library/Application Support/interpreter", ".openinterpreter",
                 "Library/Caches/interpreter-updater"):
        shutil.rmtree(home / path, ignore_errors=True)


def running():
    found = subprocess.run(["/usr/bin/pgrep", "-f", str(PROGRAM)], capture_output=True, text=True).stdout.split()
    return [int(pid) for pid in found]


def restarted(name):
    # The update script opens the new app. See it, then close it.
    for _ in range(60):
        if running():
            break
        time.sleep(1)
    time.sleep(20)
    pids = running()
    print(f"{name}-restarted-the-app: {'passed' if pids else 'FAILED'}", flush=True)
    if not pids:
        failures.append(name + "-restarted-the-app")
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    for _ in range(60):
        if not running():
            break
        time.sleep(1)


def update():
    if INSTALLED.exists():
        raise SystemExit("An app is already installed")
    old = temp / "old.zip"
    run("old-download", "/usr/bin/curl", "-qfsSL", "--proto", "=https", "--proto-redir", "=https", "--output", old,
        "https://github.com/openinterpreter/interpreter-workstation/releases/download/"
        f"v{OLD_VERSION}/Interpreter-mac-{arch}-{OLD_VERSION}.zip")
    if digest(old) != OLD[arch]:
        raise SystemExit("Wrong public app")
    run("old-install", "/usr/bin/ditto", "-x", "-k", old, "/Applications")
    state = results / "chats.json"
    chats = TOOLS / "mac-upgrade.mjs"
    node = shutil.which("node")
    made, _ = run("chats-create-in-old-app", node, chats, "create", PROGRAM, state)

    # The same script the old app runs when a person chooses to update.
    pending = Path.home() / "Library/Caches/interpreter-updater/pending"
    pending.mkdir(parents=True)
    shutil.copy2(source, pending / source.name)
    ok, script = run("update-script", node, "--input-type=module", "--no-warnings", "-e", """
const { buildMacUpdateInstallScript } = await import(process.argv[1]);
process.stdout.write(buildMacUpdateInstallScript({
  appName: 'Interpreter', currentPid: 99999999, updaterPendingDir: process.argv[2] }));
""", (REPO / "electron/utils/macUpdateInstall.ts").as_uri(), pending)
    if not ok:
        return
    run("update-install", "/bin/bash", "-lc", script)
    restarted("update")
    run("update-version", "/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw",
        INSTALLED / "Contents/Info.plist", needs=version)
    codesign("updated", INSTALLED)
    same("updated-app-is-the-new-app", listing(INSTALLED), listing(unpacked()))
    if made:
        run("chats-continue-in-new-app", node, chats, "check", PROGRAM, state)
        run("chats-continue-after-restart", node, chats, "again", PROGRAM, state)
    run("update-address", "/usr/bin/grep", "-x", "url: https://downloads.openinterpreter.com/releases/",
        INSTALLED / "Contents/Resources/app-update.yml")
    run("next-update", node, chats, "updates", PROGRAM, state)
    shutil.rmtree(pending)
    simple(node, chats)
    pending.mkdir()
    shutil.copy2(source, pending / source.name)
    ask_first(node, chats, old, script)


def next_version():
    # The candidate must be able to leave itself again. One private file holds
    # the candidate and the same app with a higher version, both signed.
    if INSTALLED.exists():
        raise SystemExit("An app is already installed")
    app = unpacked()
    run("next-install-candidate", "/usr/bin/ditto", app, INSTALLED)
    # The same app, told that it runs on an older macOS. This shows its own switches,
    # not that it starts on such a system.
    run("older-macos", shutil.which("node"), TOOLS / "mac-upgrade.mjs", "old-macos", PROGRAM, results / "older.json",
        seconds=15 * 60)
    [good] = [path for path in (temp / "test").glob("Interpreter-mac-*.zip") if version not in path.name]
    higher = re.fullmatch(rf"Interpreter-mac-{arch}-([0-9.]+)[.]zip", good.name)[1]
    run("next-unpack", "/usr/bin/ditto", "-x", "-k", good, temp / "next")
    node = shutil.which("node")

    def offer(name, package):
        feed = temp / name
        feed.mkdir()
        shutil.copy2(package, feed / good.name)
        with (feed / good.name).open("rb") as stream:
            sha512 = base64.b64encode(hashlib.file_digest(stream, "sha512").digest()).decode()
        size = (feed / good.name).stat().st_size
        (feed / "latest-mac.yml").write_text(
            f"version: {higher}\nfiles:\n  - url: {good.name}\n    sha512: {sha512}\n    size: {size}\n"
            f"path: {good.name}\nsha512: {sha512}\nreleaseDate: '2026-12-31T00:00:00.000Z'\n")
        ok, _ = run(name, node, TOOLS / "mac-upgrade.mjs", "next", PROGRAM, results / (name + ".json"), feed, seconds=20 * 60)
        shutil.rmtree(feed)
        return ok

    # Two packages that are not ours. The app has to stay as it is.
    def refuse(name, alter):
        other = temp / "other/Interpreter.app"
        run(name + "-copy", "/usr/bin/ditto", temp / "next/Interpreter.app", other)
        alter(other)
        package = temp / "other.zip"
        run(name + "-pack", "/usr/bin/ditto", "-c", "-k", "--keepParent", other, package)
        shutil.rmtree(other)
        if offer(name, package):
            time.sleep(60)
            for pid in running():
                os.kill(pid, signal.SIGTERM)
            time.sleep(10)
            same(name + "-refused", listing(INSTALLED), listing(app))
        else:
            for pid in running():
                os.kill(pid, signal.SIGKILL)
        package.unlink()
        shutil.rmtree(INSTALLED, ignore_errors=True)
        run(name + "-put-candidate-back", "/usr/bin/ditto", app, INSTALLED)

    def change(other):
        with (other / "Contents/Resources/app-update.yml").open("a") as out:
            out.write("# changed\n")

    def sign_again(other):
        # A valid signature, but nobody's.
        run("next-other-signature", "/usr/bin/codesign", "--force", "--deep", "--sign", "-", other)
        run("next-other-signature-is-valid", "/usr/bin/codesign", "--verify", "--strict", "--deep", other)

    refuse("next-changed-package", change)
    refuse("next-other-publisher", sign_again)

    if offer("next-package", good):
        restarted("next")
        run("next-version", "/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw",
            INSTALLED / "Contents/Info.plist", needs=higher)
        codesign("next", INSTALLED)
        same("next-is-the-offered-app", listing(INSTALLED), listing(temp / "next/Interpreter.app"))


def ask_first(node, chats, old, script):
    # The same update once more, for a person who saved "Ask first" in the old app.
    home = Path.home()
    for path in (INSTALLED, home / "Library/Application Support/Interpreter", home / "Library/Application Support/interpreter",
                 home / ".openinterpreter", home / "upgrade-check"):
        shutil.rmtree(path, ignore_errors=True)
    run("old-install-again", "/usr/bin/ditto", "-x", "-k", old, "/Applications")
    state = results / "ask.json"
    made, _ = run("ask-first-saved-in-old-app", node, chats, "ask-create", PROGRAM, state)
    run("ask-first-update", "/bin/bash", "-lc", script)
    restarted("ask-first-update")
    if made:
        run("ask-first-works-in-new-app", node, chats, "ask-check", PROGRAM, state)


def simple(node, chats):
    # Most computers have no node. Take this one's away, so the page can only
    # run on what the app brings along. The probe itself uses a full path.
    system = {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "SHELL": "/bin/zsh"}
    for _ in range(6):
        found = subprocess.run(["/bin/zsh", "-lc", "command -v node"], capture_output=True, text=True,
                               env={**clean(), **system}).stdout.strip()
        if not found.startswith("/") or found == node:
            break
        subprocess.run(["/usr/bin/sudo", "-n", "/bin/mv", found, found + ".hidden"], check=True)
    run("simple-page-without-node", node, chats, "simple", PROGRAM, results / "simple", env=system)


def look_inside(image):
    mount = temp / "mount"
    mount.mkdir(exist_ok=True)
    name = "image-app"
    ok, _ = run(name + "-mount", "/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, image)
    if ok:
        try:
            codesign(name, mount / "Interpreter.app")
            link = mount / "Applications"
            if not link.is_symlink() or os.readlink(link) != "/Applications":
                failures.append(name + "-applications-link")
            if (temp / "app/Interpreter.app").is_dir():
                same(name + "-is-the-same-app", listing(mount / "Interpreter.app"), listing(temp / "app/Interpreter.app"))
        finally:
            run(name + "-unmount", "/usr/bin/hdiutil", "detach", "-force", mount)


def image():
    app = unpacked()
    out = temp / "image"
    out.mkdir()
    name = f"Interpreter-{arch}-{version}.dmg"
    tools = temp / "ci-tools"
    run("image-pnpm", "npm", "install", "--prefix", tools, "--no-save", "--no-package-lock", "--no-audit", "--no-fund",
        "pnpm@9.15.9")
    path = {"PATH": f"{tools / 'node_modules/.bin'}:{os.environ['PATH']}", "CSC_IDENTITY_AUTO_DISCOVERY": "false", "CI": "true"}
    # Install scripts are not needed to wrap a finished app.
    run("image-tools", "pnpm", "install", "--frozen-lockfile", "--ignore-scripts", cwd=REPO, env=path)
    config = temp / "image.json"
    config.write_text(json.dumps({
        "extends": str(REPO / "electron-builder.yml"), "afterPack": None, "publish": None,
        "extraMetadata": {"version": version}, "directories": {"output": str(out), "buildResources": "resources"}}))
    ok, _ = run("image-build", "pnpm", "exec", "electron-builder", "--config", config, "--prepackaged", app,
                "--mac", "dmg", "--" + arch, "--publish", "never", cwd=REPO, env=path, required=False)
    if not ok or not (out / name).is_file():
        # Same content without the picture and the icon positions.
        failures.append("image-layout")
        plain = temp / "plain"
        plain.mkdir()
        run("image-plain-copy", "/usr/bin/ditto", app, plain / "Interpreter.app")
        (plain / "Applications").symlink_to("/Applications")
        run("image-plain", "/usr/bin/hdiutil", "create", "-volname", f"Interpreter {version}", "-srcfolder", plain,
            "-fs", "APFS", "-format", "UDZO", "-ov", out / name)
    look_inside(out / name)
    shutil.copy2(out / name, results / name)


def seal():
    files = {path.relative_to(results).as_posix(): path for path in results.rglob("*") if path.is_file()}
    envelope(temp, temp / "finished.tar", files)


def main(mode):
    os.umask(0o077 if mode == "seal" else 0o022)
    results.mkdir(mode=0o700, exist_ok=True)
    if mode != "seal" and digest(source) != pin:
        raise SystemExit("The file changed")
    {"apple": apple, "chrome": chrome, "next": next_version, "extra": extra, "smoke": smoke, "update": update, "image": image, "seal": seal}[mode]()
    if failures:
        raise SystemExit("Not passed: " + ", ".join(failures))


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        # Never print paths or commands in public.
        raise SystemExit("Stopped: " + type(error).__name__) from None
