#!/bin/bash
# Sign, notarize, staple and verify the Mac apps and make their disk images.
#
#   bash sign-macos.sh VERSION INPUT_DIR OUTPUT_DIR
#
# Input:  Interpreter-mac-arm64-VERSION.zip and Interpreter-mac-x64-VERSION.zip, unsigned.
# Output: the same two names and Interpreter-arm64-VERSION.dmg, Interpreter-x64-VERSION.dmg.
#
# This file works alone. It starts nothing from the app or the repository, only
# tools of macOS and Xcode, including their python3. MAC_IDENTITY names the
# Google workload identity provider (not a secret). The certificate and the
# notary key are read from Secret Manager with this job's own short-lived
# sign-in. They go only into a private temporary folder and a temporary
# keychain, which are deleted at the end and after an error.

set +x
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=en_US.UTF-8
umask 022
ulimit -c 0

TEAM=TR959V4Z23
SIGNING_SECRET=mac-release-signing-pem
NOTARY_SECRET=mac-release-notary-json
# What macOS compares when it accepts an update of the installed app.
REQUIREMENT="=identifier \"interpreter\" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"$TEAM\""
TIMESTAMP=--timestamp

WORK='' KEYCHAIN='' IDENTITY='' STAGE='checking the input' KEY_ID='' ISSUER_ID=''
OLD_KEYCHAINS=() KEYCHAINS_CHANGED=

# Take the job's sign-in out of the environment, so that no tool inherits it.
ID_URL=${ACTIONS_ID_TOKEN_REQUEST_URL:-} ID_TOKEN=${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}
PROVIDER=${MAC_IDENTITY:-}
unset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_RUNTIME_TOKEN GH_TOKEN GITHUB_TOKEN MAC_IDENTITY
export -n ID_URL ID_TOKEN PROVIDER KEY_ID ISSUER_ID

die() { echo "sign-macos: $*" >&2; exit 1; }
say() { STAGE=$*; echo "== $*"; }
tool() { python3 -I "$WORK/tool.py" "$@"; }

# Does the output of a tool hold this text?
has() {
  local text=$1 out
  shift
  out=$("$@" 2>&1 < /dev/null) || true
  [[ "$out" == *"$text"* ]]
}

# Run a tool, show its output only if it fails, and never an identifier of the notary key.
quiet() {
  local out
  if ! out=$("$@" 2>&1 < /dev/null); then
    [ -z "$KEY_ID" ] || out=${out//$KEY_ID/***}
    [ -z "$ISSUER_ID" ] || out=${out//$ISSUER_ID/***}
    printf '%s\n' "$out" | tail -n 20 >&2
    return 1
  fi
}

retry() {
  local i
  for i in 1 2 3 4 5; do
    if quiet "$@"; then return 0; fi
    [ "$i" = 5 ] || sleep $((i * 5))
  done
  return 1
}

detach() {
  local i
  for i in 1 2 3 4 5 6; do
    hdiutil detach "$1" > /dev/null 2>&1 && return 0
    sleep "$i"
  done
  hdiutil detach -force "$1" > /dev/null 2>&1
}

cleanup() {
  local code=$? mounted
  trap - EXIT
  trap '' HUP INT TERM
  set +e
  if [ -n "$WORK" ]; then
    # Secrets first.
    rm -rf "${WORK:?}/secret"
    if [ -n "$KEYCHAINS_CHANGED" ]; then
      if [ "${#OLD_KEYCHAINS[@]}" -gt 0 ]; then
        security list-keychains -d user -s "${OLD_KEYCHAINS[@]}" > /dev/null 2>&1
      else
        security list-keychains -d user -s > /dev/null 2>&1
      fi
    fi
    if [ -n "$KEYCHAIN" ]; then
      security delete-keychain "$KEYCHAIN" > /dev/null 2>&1
      rm -f "$KEYCHAIN"
    fi
    for mounted in "$WORK"/mount-*; do
      if has " on $mounted (" mount; then detach "$mounted"; fi
    done
    rm -rf "${WORK:?}"
    if [ -e "$WORK" ]; then echo 'sign-macos: the temporary folder could not be deleted' >&2; code=1; fi
  fi
  [ "$code" = 0 ] || echo "sign-macos: stopped while $STAGE" >&2
  exit "$code"
}

write_tool() {
  cat > "$WORK/tool.py" <<'PYTHON'
import base64, hashlib, json, mmap, os, plistlib, posixpath, re, stat, struct, subprocess, sys, unicodedata, zipfile

APP = "Interpreter.app"
UPDATES = {"provider": "generic", "url": "https://downloads.openinterpreter.com/releases/",
           "channel": "latest", "updaterCacheDirName": "interpreter-updater"}
# The entitlements of every program in the app, as in all public versions.
ENTITLEMENTS = {"com.apple.security." + name: True for name in (
    "applications", "automation.apple-events", "cs.allow-dyld-environment-variables", "cs.allow-jit",
    "cs.allow-unsigned-executable-memory", "cs.disable-library-validation", "device.audio-input", "device.camera",
    "files.user-selected.read-write", "hypervisor", "network.client", "virtualization")}
FINDER_ENTITLEMENTS = {"com.apple.security." + name: True for name in ("app-sandbox", "files.user-selected.read-write")}
# Signing changes a program's digest. The engine checks this one record of it, so it is brought up to date.
ENGINE = "Contents/Resources/oix/codex-resources/llama.cpp/llama-server"
ENGINE_RECORD = "Contents/Resources/oix/codex-package.json"
# These records are never checked in the app: the archive's list of unpacked files, and esbuild's for its own installer.
ARCHIVE = "Contents/Resources/app.asar"
ESBUILD_RECORD = ARCHIVE + ".unpacked/node_modules/esbuild/package.json"


def refuse(text):
    sys.exit("sign-macos: refused: " + text)


def digest(path, kind="sha256"):
    with open(path, "rb") as stream:
        sha = hashlib.new(kind)
        for block in iter(lambda: stream.read(1 << 20), b""):
            sha.update(block)
    return sha


def walk(root):
    for folder, folders, files in os.walk(root):
        folders.sort()
        for name in sorted(folders + files):
            yield os.path.join(folder, name)


def unpack(package, target):
    """Unpack only plain files, folders and links that stay inside Interpreter.app."""
    kinds, files, links, total = {}, [], [], 0
    with zipfile.ZipFile(package) as archive:
        entries = archive.infolist()
        if not 0 < len(entries) <= 200000:
            refuse("number of entries")
        for entry in entries:
            name = entry.filename[:-1] if entry.filename.endswith("/") else entry.filename
            parts = name.split("/")
            shown = ascii(name[:200])
            if (entry.orig_filename != entry.filename or len(name) > 1000 or not name.isprintable() or "\\" in name
                    or parts[0] != APP or any(part in ("", ".", "..") for part in parts)):
                refuse("unexpected name " + shown)
            if entry.create_system != 3 or entry.flag_bits & 1:
                refuse("unexpected kind of entry " + shown)
            kind = stat.S_IFMT(entry.external_attr >> 16)
            if kind not in (stat.S_IFREG, stat.S_IFDIR, stat.S_IFLNK) or (kind == stat.S_IFDIR) != entry.is_dir():
                refuse("neither file, folder nor link " + shown)
            # macOS does not tell these names apart.
            key = unicodedata.normalize("NFC", name).casefold()
            if key in kinds:
                refuse("name used twice " + shown)
            kinds[key] = kind
            total += entry.file_size
            if total > 8 << 30:
                refuse("too large")
            (links if kind == stat.S_IFLNK else files).append((entry, name, kind))
        for key in kinds:
            above = posixpath.dirname(key)
            while above:
                if kinds.get(above, stat.S_IFDIR) != stat.S_IFDIR:
                    refuse("something below a file or link " + ascii(above[:200]))
                above = posixpath.dirname(above)
        os.makedirs(target)
        for entry, name, kind in files:
            path = os.path.join(target, name)
            if kind == stat.S_IFDIR:
                os.makedirs(path, exist_ok=True)
                continue
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with archive.open(entry) as source, open(path, "xb") as out:
                for block in iter(lambda: source.read(1 << 20), b""):
                    out.write(block)
            os.chmod(path, 0o755 if entry.external_attr >> 16 & 0o111 else 0o644)
        for entry, name, kind in links:
            to = archive.read(entry).decode() if entry.file_size <= 1000 else ""
            if not to or not to.isprintable() or to.startswith("/"):
                refuse("unexpected link " + ascii(name[:200]))
            path = os.path.join(target, name)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            os.symlink(to, path)
    root = os.path.realpath(os.path.join(target, APP))
    for entry, name, kind in links:
        real = os.path.realpath(os.path.join(target, name))
        if not real.startswith(root + "/") or not os.path.lexists(real) or os.path.islink(real):
            refuse("link leads out of the app or nowhere " + ascii(name[:200]))


def macho(path):
    """The kind and the processors of a program or library, or None."""
    with open(path, "rb") as stream:
        head = stream.read(4096)
        magic = head[:4]
        if magic in (b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf"):
            count = struct.unpack(">I", head[4:8])[0] if len(head) >= 8 else 99
            if magic[3] == 0xBE and count > 20:
                return None  # Java uses the same first bytes
            if magic[3] == 0xBF or count == 0:
                refuse("unexpected universal file " + path)
            places = [struct.unpack(">I", head[16 + 20 * i:20 + 20 * i])[0] for i in range(count)]
        elif magic == b"\xcf\xfa\xed\xfe":
            places = [0]
        elif magic in (b"\xce\xfa\xed\xfe", b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf"):
            refuse("32-bit or foreign program " + path)
        else:
            return None
        found = []
        for place in places:
            stream.seek(place)
            part = stream.read(16)
            if part[:4] != b"\xcf\xfa\xed\xfe":
                refuse("unexpected part in " + path)
            cpu, _, kind = struct.unpack("<III", part[4:16])
            found.append((kind, {0x100000C: "arm64", 0x1000007: "x64"}.get(cpu, "other")))
    if len({kind for kind, _ in found}) != 1:
        refuse("mixed parts in " + path)
    return found[0][0], {cpu for _, cpu in found}


def bundles(app):
    """Every bundle with its main program, the deepest first."""
    found = []
    for path in [app, *walk(app)]:
        if os.path.islink(path) or not os.path.isdir(path):
            continue
        end = os.path.splitext(path)[1]
        if end == ".framework":
            inner = os.path.realpath(os.path.join(path, "Versions/Current"))
            info, place = os.path.join(inner, "Resources/Info.plist"), inner
        elif end in (".app", ".appex", ".xpc", ".bundle"):
            info, place = os.path.join(path, "Contents/Info.plist"), os.path.join(path, "Contents/MacOS")
        else:
            continue
        if not os.path.isfile(info):
            if end in (".app", ".appex", ".xpc", ".framework"):
                refuse("bundle without details " + path)
            continue
        with open(info, "rb") as stream:
            name = plistlib.load(stream)["CFBundleExecutable"]
        program = os.path.join(place, name)
        if "/" in name or os.path.islink(program) or not os.path.isfile(program) or macho(program) is None:
            refuse("bundle without a program " + path)
        found.append((path, program))
    return sorted(found, key=lambda item: (-item[0].count("/"), item[0]))


def rights(path, program):
    if macho(program)[0] != 2:
        return "none"
    return "finder" if ".appex/" in path + "/" else "app"


def plan(app):
    """What to sign, from the inside out: how, and where."""
    outer = bundles(app)
    mains = {os.path.realpath(program) for _, program in outer}
    loose = [path for path in walk(app) if not os.path.islink(path) and os.path.isfile(path)
             and os.path.realpath(path) not in mains and macho(path)]
    return [("file", rights(path, path), path) for path in loose], [("bundle", rights(*item), item[0]) for item in outer]


def check(app, version, arch):
    """Is this our app, in the version and for the processor that its name says?"""
    with open(os.path.join(app, "Contents/Info.plist"), "rb") as stream:
        info = plistlib.load(stream)
    if (info.get("CFBundleIdentifier"), info.get("CFBundleExecutable"), info.get("CFBundleShortVersionString")) != (
            "interpreter", "Interpreter", version):
        refuse("not Interpreter " + version)
    if macho(os.path.join(app, "Contents/MacOS/Interpreter")) != (2, {arch}):
        refuse("not the app for " + arch)
    with open(os.path.join(app, "Contents/Resources/app-update.yml")) as stream:
        update = dict(line.split(": ", 1) for line in stream.read().strip().split("\n"))
    update.setdefault("channel", "latest")
    if {key: update.get(key) for key in UPDATES} != UPDATES:
        refuse("the app looks for updates somewhere else")


def records(app, plan_file):
    """Find files that name the digest of a program before it is signed."""
    with open(plan_file) as stream:
        loose = [line.rstrip("\n").split("\t")[2] for line in stream if line.startswith("file\t")]
    known = {}
    for path in loose:
        value = digest(path)
        for text in (value.hexdigest(), base64.b64encode(value.digest()).decode()):
            known.setdefault(text.encode(), set()).add(os.path.relpath(path, app))
    shape = re.compile(rb"(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])|(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{43}=")
    seen = {}
    for path in walk(app):
        if os.path.islink(path) or not os.path.isfile(path) or os.path.getsize(path) < 44:
            continue
        with open(path, "rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
            for match in shape.finditer(data):
                if match.group() in known:
                    seen.setdefault(os.path.relpath(path, app), set()).add(match.group())
    for where, texts in sorted(seen.items()):
        programs = [known[text] for text in texts]
        if where == ESBUILD_RECORD or where == ENGINE_RECORD and programs == [{ENGINE}]:
            continue
        if where == ARCHIVE and all(any(p.startswith(ARCHIVE + ".unpacked/") for p in some) for some in programs):
            continue
        refuse(f"{where} names the digest of {sorted(programs[0])[0]}, which signing changes. Review this first.")
    return digest(os.path.join(app, ENGINE)).hexdigest()


def engine(app, before):
    """Write the new digest of the engine where the app compares it."""
    path = os.path.join(app, ENGINE_RECORD)
    with open(path) as stream:
        text = stream.read()
    after = digest(os.path.join(app, ENGINE)).hexdigest()
    if text.count(before) != 1 or json.loads(text).get("llamaServerSha256") != before:
        refuse("the record of the engine's digest is not as expected")
    with open(path, "w") as stream:
        stream.write(text.replace(before, after))


def signed(plan_file, team, timestamp):
    """Every single program: our team, hardened runtime, Apple's time and exactly the intended entitlements."""
    wanted = {"none": {}, "app": ENTITLEMENTS, "finder": FINDER_ENTITLEMENTS}
    with open(plan_file) as stream:
        lines = [line.rstrip("\n").split("\t") for line in stream]
    for _, kind, path in lines:
        shown = subprocess.run(["/usr/bin/codesign", "-d", "--verbose=4", path], capture_output=True, text=True)
        flags = re.search(r"^CodeDirectory .*flags=\S*\((\S*)\)", shown.stderr, re.M)
        if shown.returncode or f"\nTeamIdentifier={team}\n" not in shown.stderr:
            refuse("not signed by our team: " + path)
        if not flags or "runtime" not in flags[1].split(","):
            refuse("without hardened runtime: " + path)
        if timestamp == "--timestamp" and not re.search(r"^Timestamp=", shown.stderr, re.M):
            refuse("without a timestamp: " + path)
        text = subprocess.run(["/usr/bin/codesign", "-d", "--entitlements", "-", "--xml", path],
                              capture_output=True, check=True).stdout
        if (plistlib.loads(text) if text.strip() else {}) != wanted[kind]:
            refuse("unexpected entitlements: " + path)
    print(len(lines), "signatures as intended")


def tree(root):
    """Everything in a folder, to compare two copies."""
    for path in sorted(walk(root)):
        name = ascii(os.path.relpath(path, root))
        mode = os.lstat(path).st_mode
        if stat.S_ISLNK(mode):
            print("link", name, ascii(os.readlink(path)))
        elif stat.S_ISDIR(mode):
            print("folder", name)
        elif stat.S_ISREG(mode):
            print("file", name, "x" if mode & 0o111 else "-", digest(path).hexdigest())
        else:
            refuse("neither file, folder nor link " + name)


def alias(volume, name, made_volume, made_file, number):
    """The Finder's reference to the background picture."""
    def tag(number, data):
        return struct.pack(">hh", number, len(data)) + data + b"\0" * (len(data) & 1)

    def wide(text):
        return struct.pack(">h", len(text)) + text.encode("utf-16-be")

    def since_1904(seconds):
        return seconds + 2082844800

    made_volume, made_file = since_1904(made_volume), since_1904(made_file)
    body = struct.pack(">h28pI2shI64pII4s4shhI2s10x", 0, volume.encode(), int(made_volume), b"H+", 0, 2, name.encode(), number,
                       int(made_file), b"", b"", -1, -1, 0, b"")
    body += tag(0, volume.encode()) + tag(0x10, struct.pack(">Q", int(made_volume * 65536)))
    body += tag(0x11, struct.pack(">Q", int(made_file * 65536)))
    body += tag(2, f"{volume}:{name}".encode()) + tag(14, wide(name)) + tag(15, wide(volume))
    body += tag(18, f"/{name}".encode()) + tag(19, f"/Volumes/{volume}".encode()) + struct.pack(">hh", -1, 0)
    return struct.pack(">4shh", b"", 8 + len(body), 2) + body


def window(picture):
    """The .DS_Store file: how the Finder shows the disk image."""
    def blob(data):
        return b"blob" + struct.pack(">I", len(data)) + data

    def settings(values):
        return blob(plistlib.dumps(values, fmt=plistlib.FMT_BINARY))

    def place(x, y):
        return blob(struct.pack(">IIII", x, y, 0xFFFFFFFF, 0xFFFF0000))

    entries = [
        (".", b"bwsp", settings({
            "ContainerShowSidebar": False, "PreviewPaneVisibility": False, "ShowPathbar": False, "ShowSidebar": False,
            "ShowStatusBar": False, "ShowTabView": False, "ShowToolbar": False, "SidebarWidth": 180,
            "WindowBounds": "{{400, 510}, {660, 420}}"})),
        (".", b"icvl", b"typeicnv"),
        (".", b"icvp", settings({
            "arrangeBy": "none", "backgroundColorBlue": 1.0, "backgroundColorGreen": 1.0, "backgroundColorRed": 1.0,
            "backgroundImageAlias": picture, "backgroundType": 2, "gridOffsetX": 0.0, "gridOffsetY": 0.0,
            "gridSpacing": 100.0, "iconSize": 112.0, "labelOnBottom": True, "scrollPositionX": 0.0, "scrollPositionY": 0.0,
            "showIconPreview": False, "showItemInfo": False, "textSize": 13.0, "viewOptionsVersion": 1})),
        (".", b"vSrn", b"long" + struct.pack(">I", 1)),
        ("Applications", b"Iloc", place(474, 210)),
        (APP, b"Iloc", place(186, 210))]
    node = struct.pack(">II", 0, len(entries))
    for name, code, value in entries:
        node += struct.pack(">I", len(name)) + name.encode("utf-16-be") + code + value
    if len(node) > 0x2000:
        refuse("window settings too long")
    # Three blocks: the directory at 0x800, the header of the tree at 0x20 and its only node at 0x2000.
    directory = struct.pack(">II3I", 3, 0, 0x80B, 0x25, 0x200D).ljust(8 + 1024, b"\0")
    directory += struct.pack(">I", 1) + b"\x04DSDB" + struct.pack(">I", 1)
    for size in range(32):
        free = 1 << size if 6 <= size <= 30 and size not in (11, 13) else 0
        directory += struct.pack(">II", 1, free) if free else struct.pack(">I", 0)
    data = bytearray(4 + 0x4000)
    data[:36] = struct.pack(">I4sIII", 1, b"Bud1", 0x800, 0x800, 0x800) + bytes.fromhex("0000100c000000870000200b00000000")
    data[4 + 0x20:4 + 0x34] = struct.pack(">5I", 2, 0, len(entries), 1, 0x1000)
    data[4 + 0x800:4 + 0x800 + len(directory)] = directory
    data[4 + 0x2000:4 + 0x2000 + len(node)] = node
    return bytes(data)


def layout(mount, volume):
    picture = os.path.join(mount, ".background.png")
    with open(picture, "xb") as out:
        out.write(base64.b64decode(BACKGROUND))
    here, there = os.stat(mount), os.stat(picture)
    with open(os.path.join(mount, ".DS_Store"), "xb") as out:
        out.write(window(alias(volume, ".background.png", here.st_birthtime, there.st_birthtime, there.st_ino)))


def field(path, *names):
    """Print one value of an answer in JSON."""
    with open(path) as stream:
        value = json.load(stream)
    for name in names:
        value = value[name]
    if type(value) is not str or not value.isprintable():
        sys.exit(1)
    print(value)


def payload(answer, out):
    with open(answer) as stream, open(out, "xb") as target:
        target.write(base64.b64decode(json.load(stream)["payload"]["data"], validate=True))


def notary(secret, out):
    """Apple's key as a file, with or without the usual first and last line."""
    with open(secret) as stream:
        text = json.load(stream)["private_key"].strip()
    if not text.startswith("-----BEGIN PRIVATE KEY-----"):
        text = "-----BEGIN PRIVATE KEY-----\n" + "\n".join(re.findall("[A-Za-z0-9+/=]{1,64}", text)) + "\n-----END PRIVATE KEY-----"
    with open(out, "x") as target:
        target.write(text + "\n")


def problems(log):
    with open(log) as stream:
        for issue in (json.load(stream).get("issues") or [])[:40]:
            print(issue.get("severity"), ascii(issue.get("path")), ascii(issue.get("message")))


def write(name, out):
    with open(out, "xb") as target:
        target.write({"app": plistlib.dumps(ENTITLEMENTS), "finder": plistlib.dumps(FINDER_ENTITLEMENTS),
                      "intermediate": base64.b64decode(INTERMEDIATE)}[name])


def main(action, *args):
    if action == "plan":
        for part in plan(*args):
            for line in part:
                print("\t".join(line))
    elif action == "records":
        print(records(*args))
    else:
        {"unpack": unpack, "check": check, "engine": engine, "signed": signed, "tree": tree, "layout": layout, "field": field,
         "payload": payload, "notary": notary, "problems": problems, "write": write}[action](*args)


# The picture behind the icons in the disk image, resources/dmg-background.png.
BACKGROUND = """
iVBORw0KGgoAAAANSUhEUgAAApQAAAGkCAMAAAC4g0U+AAACo1BMVEVTU1NUVFRVVVVWVlZXV1dYWFhZWVlaWlpbW1tcXFxeXl5fX15fX19gYGBiYmJjY2Nk
ZGNkZGRlZWVmZmZnZ2doaGhpaWlqamlra2tsbGxtbW1ubm5vb25vb29wcHBxcXBxcXFycnFycnJzc3N0dHN0dHR1dXR1dXV2dnV2dnZ3d3d4eHd4eHh5eXl6
enp8fHx9fX1+fn5/f3+AgICBgYGCgoGCgoKEhIOEhISFhYSIiIiJiYiJiYmKioqOjo6RkZGSkpKTk5OUlJSVlZWXl5eYmJiZmZmampqbm5qbm5ucnJydnZ2e
np2fn5+goJ+ioqGjo6KkpKSlpaSlpaWnp6anp6eoqKipqaipqamqqqqrq6utrayvr66vr6+wsK+xsbCzs7K1tbW2trW2tra6urm6urq7u7q7u7u9vby9vb2/
v77AwL/AwMDBwcDBwcHCwsHCwsLDw8LExMPFxcTGxsbHx8bHx8fIyMfIyMjJycjKysjKysnMzMzOzszPz87Q0M/R0dDR0dHS0tHS0tLT09HT09LT09PV1dPV
1dTW1tXX19bX19fY2NfY2NjZ2dja2trb29nb29rb29vc3Nrc3Nvc3Nzd3dvd3d3e3t3e3t7f393f397f39/g4ODh4d/h4eDi4uHj4+Hj4+Lj4+Pk5OLk5OPk
5OTl5ePl5eTl5eXm5uTm5uXn5+Xn5+bn5+fo6Obo6Ofo6Ojp6ejp6enq6unq6urr6+rr6+vs7Ovs7Ozt7ezt7e3u7u3u7u7v7+3v7+7v7+/w8O7w8O/w8PDx
8e/x8fDx8fHy8vDy8vHy8vLz8/Hz8/Lz8/P09PL09PP09PT19fP19fT19fX29vT29vX29vb39/X39/b39/f4+Pb4+Pf4+Pj5+ff5+fj5+fn6+vj6+vksq8Sg
AAAACXBIWXMAAAsTAAALEwEAmpwYAAAQFklEQVR42uzSgWnDMBAAwOw/X4gT2fr8KAVagLZNbGSQVXw3w10KDEZKpAQpkRKkREqQkn2kBCmREqRESpASpERK
kBIpQUqkBCnh8oDBDJcSLhMM5jMlSAlSIiVIiZQgJVKClCAlUoKUSAlSIiVIiZQgJUiJlCAlUoKUSAlSgpRICVIiZZlr5EkRdS6jpSw1T49aBkr5NRJq/5Rr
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
UsJHUVL81woBJ6wAAAAASUVORK5CYII="""
# Apple's public "Developer ID Certification Authority", G2, from apple.com/certificateauthority.
INTERMEDIATE = """
MIIEPjCCAyagAwIBAgIUf7QAP82XSXrLg02SpIp4c8KEXUMwDQYJKoZIhvcNAQELBQAwYjELMAkGA1UEBhMCVVMxEzARBgNVBAoTCkFwcGxlIEluYy4xJjAk
BgNVBAsTHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MRYwFAYDVQQDEw1BcHBsZSBSb290IENBMB4XDTIxMDkyMjE4NTUxMFoXDTMxMDkxNzAwMDAw
MFowXjEtMCsGA1UEAwwkRGV2ZWxvcGVyIElEIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MQswCQYDVQQLDAJHMjETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkG
A1UEBhMCVVMwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDTLJVoIVSRir9lccIYTvbNDeGRKHXXA7qVH9MSmVJE3oBGZ/wpiwCFiIowh01Mbkq0
x+UC49djTKrM6uzbQi+RfSXpX6RLKlRvF6wwnykoNKR/j+V4410jKiFG0InDX/hql51xGxiosgzJAwo1sgKnLfWz3BuDxSchQHKm5zd2Mee7Br90svZwrEys
Lc3JXkWLz/sI5mLVQJW1N1zMGw7h79yl5Y3JULdAnwojJUVAj5Rne+CU6jnTeKU00cLL4DN/LrYsw+Um1SXOqo0qd/yeFJaX4PVfLvLop3GnO6OZTHoio03v
cBHV1oaBgvFnM5MzWkCxksSqc5YdxFz/4es3AgMBAAGjge8wgewwEgYDVR0TAQH/BAgwBgEB/wIBADAfBgNVHSMEGDAWgBQr0GlHlHYJ/vRrjS5ApvdHTX8I
XjBEBggrBgEFBQcBAQQ4MDYwNAYIKwYBBQUHMAGGKGh0dHA6Ly9vY3NwLmFwcGxlLmNvbS9vY3NwMDMtYXBwbGVyb290Y2EwLgYDVR0fBCcwJTAjoCGgH4Yd
aHR0cDovL2NybC5hcHBsZS5jb20vcm9vdC5jcmwwHQYDVR0OBBYEFPg6DGkRduDtrNHrpln6N9XEVbAeMA4GA1UdDwEB/wQEAwIBBjAQBgoqhkiG92NkBgIG
BAIFADANBgkqhkiG9w0BAQsFAAOCAQEAwf1DClm/8bG3QxBa1hgyMBRWJuERSGMraXKXSB+OW8peJhX7dCOAM1QzGaEihlrYuEtpqqfOlpbCCsc1atBvzopp
g2JtSjn1/oNN16LUiB/tiMAP+PkzHrQQt8JcETdENwSwpESdjGgNe30dfsy1k/DWbz0VeoCldNPhj33SiOgxp5jFH9/iglmugIFgRhbsnrmKQKobKuFhhgqM
cA/ZSizsTKIFEdZ5jKVjJSEjAm+TW1pXoddFbd/M93+fX9vH7WSnb0Qvb009eHgKVrQ71zrIK2Wik+rbWOqO1LnEwDD8MhpNupIMJDmYgjqgmd7n5OS8DryF
r1qrXND828wQww=="""

if __name__ == "__main__":
    main(*sys.argv[1:])
PYTHON
}

# One request to Google or GitHub. The address and the sign-in go in over a
# pipe, never as an argument. Prints only the number of the answer.
request() {
  local out=$1 url=$2 token=$3 body=${4:-}
  {
    printf 'url = "%s"\n' "$url"
    [ -z "$token" ] || printf 'header = "Authorization: Bearer %s"\n' "$token"
    if [ -n "$body" ]; then
      printf 'header = "Content-Type: application/json"\n'
      printf 'data = "%s"\n' "${body//\"/\\\"}"
    fi
  } | (umask 077; curl -q --config - --silent --proto '=https' --tlsv1.2 --max-time 60 --output "$out" --write-out '%{http_code}' 2> /dev/null) || true
}

read_secret() {
  local name=$1 token=$2 out=$3 code try
  for try in 1 2 3 4; do
    code=$(request "$WORK/secret/answer" "https://secretmanager.googleapis.com/v1/$PROJECT/secrets/$name/versions/latest:access" "$token")
    [ "$code" != 200 ] || break
    sleep $((try * 3))
  done
  [ "$code" = 200 ] || die "Secret Manager answered $code for $name"
  (umask 077; tool payload "$WORK/secret/answer" "$out" 2> /dev/null) || die "$name could not be read"
  rm -f "$WORK/secret/answer"
}

fetch_secrets() {
  local code token
  mkdir -m 700 "$WORK/secret"
  code=$(request "$WORK/secret/answer" "$ID_URL&audience=https%3A%2F%2Fiam.googleapis.com%2F${PROVIDER//\//%2F}" "$ID_TOKEN")
  ID_TOKEN='' ID_URL=''
  [ "$code" = 200 ] || die "GitHub answered $code to the request for an identity"
  token=$(tool field "$WORK/secret/answer" value 2> /dev/null) || die 'GitHub sent no identity'
  code=$(request "$WORK/secret/answer" https://sts.googleapis.com/v1/token '' \
    '{"grantType":"urn:ietf:params:oauth:grant-type:token-exchange","requestedTokenType":"urn:ietf:params:oauth:token-type:access_token","subjectTokenType":"urn:ietf:params:oauth:token-type:jwt","scope":"https://www.googleapis.com/auth/cloud-platform","audience":"//iam.googleapis.com/'"$PROVIDER"'","subjectToken":"'"$token"'"}')
  [ "$code" = 200 ] || die "Google answered $code to the sign-in"
  token=$(tool field "$WORK/secret/answer" access_token 2> /dev/null) || die 'Google sent no sign-in'
  rm -f "$WORK/secret/answer"
  read_secret "$SIGNING_SECRET" "$token" "$WORK/secret/signing.pem"
  read_secret "$NOTARY_SECRET" "$token" "$WORK/secret/notary.json"
  KEY_ID=$(tool field "$WORK/secret/notary.json" key_id 2> /dev/null) || die "$NOTARY_SECRET has no key_id"
  ISSUER_ID=$(tool field "$WORK/secret/notary.json" issuer_id 2> /dev/null) || die "$NOTARY_SECRET has no issuer_id"
  (umask 077; tool notary "$WORK/secret/notary.json" "$WORK/secret/notary.p8" 2> /dev/null) || die "$NOTARY_SECRET has no private_key"
  rm -f "$WORK/secret/notary.json"
}

check_certificate() {
  openssl x509 -in "$1" -noout -checkend 86400 > /dev/null || die 'the certificate has ended'
  has 'Developer ID Application: ' openssl x509 -in "$1" -noout -subject || die 'not a Developer ID certificate'
  has "($TEAM)" openssl x509 -in "$1" -noout -subject || die 'not the certificate of our team'
}

# Commands with a password go to "security" over a pipe, not as arguments.
security_quietly() { security -i > /dev/null 2>&1 || true; }

open_keychain() {
  local pem=$WORK/secret/signing.pem password line
  (
    umask 077
    openssl x509 -in "$pem" -out "$WORK/secret/certificate.pem" 2> /dev/null &&
      openssl rsa -in "$pem" -out "$WORK/secret/key.pem" 2> /dev/null
  ) || die "$SIGNING_SECRET needs a certificate and an RSA key"
  check_certificate "$WORK/secret/certificate.pem"
  [ "$(openssl x509 -in "$WORK/secret/certificate.pem" -noout -pubkey)" = "$(openssl rsa -in "$WORK/secret/key.pem" -pubout 2> /dev/null)" ] ||
    die 'the key does not belong to the certificate'
  IDENTITY=$(openssl x509 -in "$WORK/secret/certificate.pem" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g')
  [[ "$IDENTITY" =~ ^[0-9A-F]{40}$ ]] || die 'the certificate could not be read'
  tool write intermediate "$WORK/secret/intermediate.cer"

  while IFS= read -r line; do
    line=${line#*\"} line=${line%\"*}
    [ -z "$line" ] || OLD_KEYCHAINS+=("$line")
  done < <(security list-keychains -d user)
  KEYCHAIN=$WORK/signing.keychain-db
  password=$(openssl rand -hex 32)
  printf 'create-keychain -p %s "%s"\nset-keychain-settings "%s"\nunlock-keychain -p %s "%s"\n' \
    "$password" "$KEYCHAIN" "$KEYCHAIN" "$password" "$KEYCHAIN" | security_quietly
  [ -f "$KEYCHAIN" ] || die 'the temporary keychain could not be made'
  KEYCHAINS_CHANGED=1
  if [ "${#OLD_KEYCHAINS[@]}" -gt 0 ]; then
    security list-keychains -d user -s "$KEYCHAIN" "${OLD_KEYCHAINS[@]}"
  else
    security list-keychains -d user -s "$KEYCHAIN"
  fi
  security import "$WORK/secret/intermediate.cer" -k "$KEYCHAIN" > /dev/null 2>&1 || die 'the intermediate certificate was not accepted'
  security import "$WORK/secret/certificate.pem" -k "$KEYCHAIN" > /dev/null 2>&1 || die 'the certificate was not accepted'
  security import "$WORK/secret/key.pem" -k "$KEYCHAIN" -T /usr/bin/codesign > /dev/null 2>&1 || die 'the key was not accepted'
  printf 'set-key-partition-list -S apple-tool:,apple: -s -k %s "%s"\n' "$password" "$KEYCHAIN" | security_quietly
  password=''
  rm -f "$WORK/secret/signing.pem" "$WORK/secret/key.pem" "$WORK/secret/certificate.pem" "$WORK/secret/intermediate.cer"
  has "$IDENTITY" security find-identity -p codesigning "$KEYCHAIN" || die 'the signing identity is not usable'
}

sign() {
  local path=$1 rights=$2
  shift 2
  if [ "$rights" != none ]; then set -- "$@" --entitlements "$WORK/$rights.plist"; fi
  retry codesign --sign "$IDENTITY" --keychain "$KEYCHAIN" --force "$TIMESTAMP" "$@" "$path" || die "could not sign ${path#"$WORK"/}"
}

sign_app() {
  local arch=$1 app=$WORK/$1/Interpreter.app plan=$WORK/$1.plan before kind rights path
  before=$(tool records "$app" "$plan") || die 'the app names digests that signing would change'
  # Inside out. The record of the engine's digest has to be right before the outer seals are made.
  while IFS=$'\t' read -r kind rights path; do
    if [ "$kind" = bundle ] && [ -n "$before" ]; then tool engine "$app" "$before"; before=''; fi
    sign "$path" "$rights" --options runtime
  done < "$plan"
  [ -z "$before" ] || die 'the app has no bundles'
  check_signature "$app"
  tool signed "$plan" "$TEAM" "$TIMESTAMP"
}

check_signature() {
  quiet codesign --verify --deep --strict --verbose=2 "$1" || die 'the signature is not valid'
  quiet codesign --verify -R "$REQUIREMENT" "$1" || die 'macOS would not take this for our app'
}

# Apple's answer for a stapled and accepted file, as on a customer's Mac.
check_apple() {
  local file=$1 out
  shift
  quiet xcrun stapler validate "$file" || die "no valid ticket on ${file##*/}"
  has 'assessments enabled' spctl --status || die 'Gatekeeper is off on this Mac'
  out=$(spctl --assess --verbose=4 "$@" "$file" 2>&1) || die "Gatekeeper refused ${file##*/}"
  grep -qx 'source=Notarized Developer ID' <<< "$out" || die "Gatekeeper does not know ${file##*/} as notarized"
}

# Send all files first, then wait for each.
notarize() {
  local file id try status ids=()
  for file in "$@"; do
    id=''
    for try in 1 2 3; do
      if xcrun notarytool submit "$file" --key "$WORK/secret/notary.p8" --key-id "$KEY_ID" --issuer "$ISSUER_ID" \
        --output-format json > "$WORK/sent.json" 2> "$WORK/sent.txt" < /dev/null && id=$(tool field "$WORK/sent.json" id 2> /dev/null); then break; fi
      id=''
      sleep $((try * 15))
    done
    if [ -z "$id" ]; then
      quiet sh -c 'tail -n 5 "$1"; exit 1' sh "$WORK/sent.txt" || true
      die "Apple did not take ${file##*/}"
    fi
    echo "sent ${file##*/}"
    ids+=("$id")
  done
  for id in "${ids[@]}"; do
    status=''
    for try in 1 2 3; do
      xcrun notarytool wait "$id" --key "$WORK/secret/notary.p8" --key-id "$KEY_ID" --issuer "$ISSUER_ID" \
        --timeout 25m --output-format json > "$WORK/answer.json" 2> /dev/null < /dev/null || true
      status=$(tool field "$WORK/answer.json" status 2> /dev/null) || status=''
      case $status in Accepted | Invalid | Rejected) break ;; esac
      sleep 10
    done
    echo "Apple: ${1##*/} ${status:-no answer}"
    if [ "$status" != Accepted ]; then
      xcrun notarytool log "$id" --key "$WORK/secret/notary.p8" --key-id "$KEY_ID" --issuer "$ISSUER_ID" "$WORK/log.json" > /dev/null 2>&1 < /dev/null || true
      [ ! -s "$WORK/log.json" ] || tool problems "$WORK/log.json" || true
      die 'Apple did not accept this file'
    fi
    shift
  done
}

staple() { retry xcrun stapler staple "$1" || die "could not staple ${1##*/}"; }

pack() { ditto -c -k --norsrc --noextattr --noacl --noqtn --keepParent "$1" "$2"; }

make_image() {
  local arch=$1 out=$2 app=$WORK/$1/Interpreter.app volume="Interpreter $VERSION-$1" raw=$WORK/$1-raw.dmg mount=$WORK/mount-$1 size
  size=$(($(du -sm "$app" | cut -f1) * 11 / 10 + 200))
  retry hdiutil create -ov -size "${size}m" -fs APFS -type UDIF -volname "$volume" "$raw" || die 'could not make the disk image'
  mkdir "$mount"
  retry hdiutil attach -nobrowse -noautoopen -owners off -mountpoint "$mount" "$raw" || die 'could not open the disk image'
  ditto "$app" "$mount/Interpreter.app"
  ln -s /Applications "$mount/Applications"
  tool layout "$mount" "$volume"
  cp "$app/Contents/Resources/icon.icns" "$mount/.VolumeIcon.icns"
  # The Finder's mark for "has its own icon".
  xattr -wx com.apple.FinderInfo 0000000000000000040000000000000000000000000000000000000000000000 "$mount"
  detach "$mount" || die 'could not close the disk image'
  # The same compression as for the public 0.2.285.
  retry hdiutil convert "$raw" -ov -format UDZO -imagekey zlib-level=9 -o "$out" || die 'could not compress the disk image'
  rm -f "$raw"
  sign "$out" none --identifier "Interpreter-$arch-$VERSION"
  quiet codesign --verify --strict --verbose=2 "$out" || die 'the signature of the disk image is not valid'
}

# Open the finished files again and compare them with the signed app.
check_results() {
  local arch=$1 zip=$2 dmg=$3 app=$WORK/$1/Interpreter.app again=$WORK/again-$1 mount=$WORK/mount-$1
  tool tree "$app" > "$WORK/$arch.tree"
  tool unpack "$zip" "$again"
  tool tree "$again/Interpreter.app" | cmp -s - "$WORK/$arch.tree" || die 'the zip does not hold the signed app'
  check_signature "$again/Interpreter.app"
  check_apple "$again/Interpreter.app" --type execute
  quiet hdiutil verify "$dmg" || die 'the disk image is damaged'
  check_apple "$dmg" --type open --context context:primary-signature
  retry hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$mount" "$dmg" || die 'could not open the finished disk image'
  tool tree "$mount/Interpreter.app" | cmp -s - "$WORK/$arch.tree" || die 'the disk image does not hold the signed app'
  check_signature "$mount/Interpreter.app"
  [ "$(readlink "$mount/Applications")" = /Applications ] || die 'the disk image has no link to Applications'
  detach "$mount" || die 'could not close the finished disk image'
  # Make room for the other app.
  rm -rf "${WORK:?}/again-${arch:?}" "${WORK:?}/${arch:?}"
}

main() {
  local input output arch name found=0 path
  [ "$#" = 3 ] || die 'usage: sign-macos.sh VERSION INPUT_DIR OUTPUT_DIR'
  VERSION=$1 input=$2 output=$3
  [[ "$VERSION" =~ ^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,3})$ ]] || die 'unexpected version'
  for path in "$input" "$output"; do
    if [[ "$path" != /* ]] || [ ! -d "$path" ] || [ -L "$path" ]; then die 'the folders must be real folders with full paths'; fi
  done
  input=$(cd "$input" && pwd -P)
  output=$(cd "$output" && pwd -P)
  case "$input/" in "$output/"*) die 'the two folders must be separate' ;; esac
  case "$output/" in "$input/"*) die 'the two folders must be separate' ;; esac
  [ -z "$(ls -A "$output")" ] || die 'the output folder is not empty'
  while IFS= read -r -d '' path; do
    name=${path##*/}
    case $name in
      "Interpreter-mac-arm64-$VERSION.zip" | "Interpreter-mac-x64-$VERSION.zip") ;;
      *) die 'unexpected file in the input folder' ;;
    esac
    if [ ! -f "$path" ] || [ -L "$path" ] || [ ! -s "$path" ]; then die "$name is not a plain file"; fi
    found=$((found + 1))
  done < <(find "$input" -mindepth 1 -maxdepth 1 -print0)
  [ "$found" = 2 ] || die 'the input folder needs exactly the two apps'
  if ! [[ "$PROVIDER" =~ ^projects/[0-9]{6,20}/locations/global/workloadIdentityPools/[a-z0-9-]{4,32}/providers/[a-z0-9-]{4,32}$ ]]; then
    die 'MAC_IDENTITY is not a workload identity provider'
  fi
  PROJECT=${PROVIDER%%/locations/*}
  if ! [[ "$ID_URL" =~ ^https://[A-Za-z0-9.-]+\.actions\.githubusercontent\.com/[A-Za-z0-9./?=\&_%-]+$ && "$ID_TOKEN" =~ ^[A-Za-z0-9._=-]+$ ]]; then
    die 'this job may not ask GitHub for an identity'
  fi
  [ "$(uname -s)" = Darwin ] || die 'this needs a Mac'

  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  WORK=$(mktemp -d "$(cd "${RUNNER_TEMP:-/tmp}" && pwd -P)/sign-macos.XXXXXXXX")
  [[ "$WORK" =~ ^/[A-Za-z0-9._/-]+$ ]] || die 'unexpected temporary folder'
  write_tool
  tool write app "$WORK/app.plist"
  tool write finder "$WORK/finder.plist"

  for arch in arm64 x64; do
    say "unpacking and checking the $arch app"
    tool unpack "$input/Interpreter-mac-$arch-$VERSION.zip" "$WORK/$arch"
    tool check "$WORK/$arch/Interpreter.app" "$VERSION" "$arch"
    rm -f "$WORK/$arch/Interpreter.app/Contents/CodeResources"
    xattr -cr "$WORK/$arch/Interpreter.app"
    tool plan "$WORK/$arch/Interpreter.app" > "$WORK/$arch.plan"
  done

  say 'getting the certificate and the notary key'
  fetch_secrets
  open_keychain
  for arch in arm64 x64; do
    say "signing the $arch app"
    sign_app "$arch"
    pack "$WORK/$arch/Interpreter.app" "$WORK/Interpreter-app-$arch.zip"
  done
  say 'waiting for Apple, apps'
  notarize "$WORK/Interpreter-app-arm64.zip" "$WORK/Interpreter-app-x64.zip"
  rm -f "$WORK/Interpreter-app-arm64.zip" "$WORK/Interpreter-app-x64.zip"
  mkdir "$WORK/done"
  for arch in arm64 x64; do
    say "packing the $arch app"
    staple "$WORK/$arch/Interpreter.app"
    check_signature "$WORK/$arch/Interpreter.app"
    pack "$WORK/$arch/Interpreter.app" "$WORK/done/Interpreter-mac-$arch-$VERSION.zip"
    make_image "$arch" "$WORK/done/Interpreter-$arch-$VERSION.dmg"
  done
  say 'waiting for Apple, disk images'
  notarize "$WORK/done/Interpreter-arm64-$VERSION.dmg" "$WORK/done/Interpreter-x64-$VERSION.dmg"
  for arch in arm64 x64; do
    say "checking the finished $arch files"
    staple "$WORK/done/Interpreter-$arch-$VERSION.dmg"
    check_results "$arch" "$WORK/done/Interpreter-mac-$arch-$VERSION.zip" "$WORK/done/Interpreter-$arch-$VERSION.dmg"
  done
  say 'handing over'
  mv "$WORK"/done/* "$output/"
  (cd "$output" && shasum -a 256 ./*)
}

main "$@"
