"""Verify the authenticated source archive without executing any bundle code."""

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tarfile
import unicodedata

# Independent of the early workflow check. Bind each Git tree by SHA-256 of
# its lowercase hexadecimal object ID, without printing private object names.
ARCHIVE_SHA256 = "c3a477beaaf74cccf29ebaeefc31450703e9164e2311eb205f3667b10d4da0ff"
EXPORT_TREES = {
    "cua": "07cb96412a4d0a3ca7463f76a7774b9c6aace0dbafb2555c26e2bde00a48e9eb",
    "desktop": "a514661a00aa805c7e7de22b43982da61fb9bcb32709a3f8dee2a65df66e67b4",
    "extension": "4b8da4fe18669ac5009a05f83f450f74b6a80bc46a2f9ede98d3974f3eae154d",
    "native": "5d9b70ef7147fc0a11ddb1f6e95df90a955c008207fe89ac623b44a765a885fe",
    "playwright": "8903cf28104f5f87ec5cbd5d89fc75e6f198a255e379c0a82a69cddfe8c4d927",
    "support": "d97abd249717b4a0e8e1bcabb22eddfcc458cdbd63170238dd9b9c40a3932677"
}
PARENT_TREES = {
    "desktop": "093600bf1545c05264069b77123cadbae8be512277876e868d08dceaddd918d6",
    "extension": "628233bca953f200f90e825c02e14962312743b1e7e347dd6f63d7630a4eb166"
}
MOUNTS = (
    ("extension", "playwright", "playwright"),
    ("desktop", "apps/interpreter-extension", "extension"),
    ("desktop", "submodules/interpreter-cua", "cua"),
)
GITLINKS_SHA256 = "725f5e90d2f164e8d51385607edb6e4715155db73dd9d347e0296e6c7917ef96"
ROOTS = {"desktop", "native", "extension", "playwright", "cua"}
GIB = 1 << 30


def check(condition):
    if not condition:
        raise ValueError("Source verification failed")


def pins():
    check(set(EXPORT_TREES) == ROOTS | {"support"})
    check(set(PARENT_TREES) == {owner for owner, _, _ in MOUNTS})
    for sha in [ARCHIVE_SHA256, GITLINKS_SHA256, *EXPORT_TREES.values(), *PARENT_TREES.values()]:
        check(re.fullmatch("[0-9a-f]{64}", sha) and sha != "0" * 64)


def gitlinks(directory):
    path = directory / "support/gitlinks.json"
    check(path.is_file() and not path.is_symlink() and path.stat().st_size < 512)
    raw = path.read_bytes()
    check(hashlib.sha256(raw).hexdigest() == GITLINKS_SHA256)
    values = json.loads(raw.decode("utf-8"))
    check(type(values) is dict and set(values) == {child for _, _, child in MOUNTS})
    check(raw == (json.dumps(values, sort_keys=True, separators=(",", ":")) + "\n").encode())
    for oid in values.values():
        check(type(oid) is str and re.fullmatch("[0-9a-f]{40}", oid) and oid != "0" * 40)
    return values


def validate_path(value):
    check(0 < len(value.encode()) <= 1024 and not re.search(r"[\\:\x00-\x1f\x7f]", value))
    parts = value.split("/")
    check(len(parts) <= 64 and all(p and not p.endswith((" ", ".")) and
                                  p.casefold() != ".git" for p in parts))
    return parts


def git(root, *args, data=None):
    return subprocess.run(["git", "--git-dir", root, *args], input=data, capture_output=True,
                          check=True).stdout.decode().strip()


def verify_written(path, mode, expected):
    info = path.lstat()
    if mode == "120000":
        check(stat.S_ISLNK(info.st_mode))
        target = os.readlink(path).encode()
        oid = hashlib.sha1(b"blob %d\0" % len(target) + target)
    else:
        check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        check(stat.S_IMODE(info.st_mode) == int(mode[-3:], 8))
        oid = hashlib.sha1(b"blob %d\0" % info.st_size)
        with path.open("rb") as src:
            while chunk := src.read(1024 * 1024):
                oid.update(chunk)
    check(oid.hexdigest() == expected)


def verify_tree(directory, root, entries, commits):
    db = directory / (root + ".git")
    git(db, "init", "-q", "--bare", "--template=", db)
    records = b"".join(f"{mode} {oid}\t{name}\0".encode()
                       for name, (mode, oid) in sorted(entries.items()))
    git(db, "update-index", "-z", "--index-info", data=records)
    export = git(db, "write-tree", "--missing-ok")
    check(hashlib.sha256(export.encode()).hexdigest() == EXPORT_TREES[root])
    # Check the raw export first, then the parent with the original gitlinks.
    # Nothing in the tar can select either a mount or a commit.
    if root in PARENT_TREES:
        for owner, path, child in MOUNTS:
            if owner == root:
                check(path not in entries)
                record = f"160000 {commits[child]}\t{path}\0".encode()
                git(db, "update-index", "-z", "--index-info", data=record)
        parent = git(db, "write-tree", "--missing-ok")
        check(hashlib.sha256(parent.encode()).hexdigest() == PARENT_TREES[root])
    if root == "native":
        # Candidate branding checks HEAD:path. Supply only the verified tree
        # and the two checked blobs. No invented commit, tags, remote or history.
        for name in ("brand/brand.toml", "brand/examples/example-fork.toml"):
            mode, oid = entries[name]
            check(mode == "100644")
            raw = (directory / root / name).read_bytes()
            check(git(db, "hash-object", "-w", "--stdin", data=raw) == oid)
        (db / "HEAD").write_text(export + "\n")
        git(db, "config", "core.bare", "false")
        db.rename(directory / root / ".git")


def unpack(archive, directory, expected):
    pins()
    check(expected == ARCHIVE_SHA256)
    check(not archive.is_symlink() and archive.is_file() and 0 < archive.stat().st_size <= GIB)
    entries = {name: {} for name in EXPORT_TREES}
    links, names, spellings = {}, set(), {}
    directories = set()
    total = 0
    directory.mkdir(mode=0o700)
    with archive.open("rb") as raw:
        check(hashlib.file_digest(raw, "sha256").hexdigest() == expected)
        raw.seek(0)
        with tarfile.open(fileobj=raw, mode="r|gz") as tar:
            for index, member in enumerate(tar):
                check(index < 100000 and member.offset_data <= 4 * GIB)
                parts = validate_path(member.name)
                root, *relative = parts
                check(root in entries and (relative or member.isdir()))
                check(member.name not in names and not member.mode & 0o7000)
                names.add(member.name)
                for i in range(1, len(parts) + 1):
                    prefix = "/".join(parts[:i])
                    key = unicodedata.normalize("NFD", prefix).casefold()
                    check(spellings.setdefault(key, prefix) == prefix)
                dest = directory.joinpath(*parts)
                check(0 <= member.size <= 512 * 1024**2 and not member.issparse())
                total += member.size
                check(total <= 3 * GIB)
                if member.isdir():
                    check(member.size == 0)
                    directories.add(member.name)
                    dest.mkdir(parents=True, exist_ok=True)
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                if member.issym():
                    check(member.size == 0 and root != "support" and member.mode == 0o777)
                    target = member.linkname
                    check(target and not target.startswith("/") and not re.search(r"[\\:\x00-\x1f\x7f]", target))
                    check(".git" not in target.casefold().split("/"))
                    check((dest.parent / target).resolve().is_relative_to(directory / root))
                    links[dest] = target
                    content = target.encode()
                    oid = hashlib.sha1(b"blob %d\0" % len(content) + content)
                    mode = "120000"
                else:
                    check(member.type in (tarfile.REGTYPE, tarfile.AREGTYPE))
                    check(member.mode in (0o644, 0o755))
                    mode = "100755" if member.mode == 0o755 else "100644"
                    oid = hashlib.sha1(b"blob %d\0" % member.size)
                    with tar.extractfile(member) as src, dest.open("xb") as out:
                        while chunk := src.read(1024 * 1024):
                            oid.update(chunk)
                            out.write(chunk)
                        check(out.tell() == member.size)
                    dest.chmod(member.mode)
                    verify_written(dest, mode, oid.hexdigest())
                entries[root]["/".join(relative)] = mode, oid.hexdigest()

    # No link exists during file writes. A file or directory at a link or
    # submodule path is a collision, even when the archive listed it first.
    # Git does not track empty directories. Reject any hidden additions.
    for name in directories:
        check(any((directory / name).iterdir()) or any(p.parent == directory / name for p in links))
    for owner, name, _ in MOUNTS:
        check(not os.path.lexists(directory / owner / name))
    for path in links:
        check(not os.path.lexists(path))
    commits = gitlinks(directory)
    for root in EXPORT_TREES:
        check(entries[root])
        verify_tree(directory, root, entries[root], commits)
    for path, target in links.items():
        path.symlink_to(target)
    for path in links:
        root, name = path.relative_to(directory).as_posix().split("/", 1)
        verify_written(path, *entries[root][name])
        check(path.resolve(strict=True).is_relative_to(directory / root))
    for owner, mount, child in MOUNTS:
        path = directory / owner / mount
        check(path.resolve() == path and not os.path.lexists(path))
        path.parent.mkdir(parents=True, exist_ok=True)
        (directory / child).rename(path)
    return {"members": len(names), "links": len(links)}
