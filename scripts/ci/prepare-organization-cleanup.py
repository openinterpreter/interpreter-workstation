"""Restore owner write on disposable directories copied from the sealed build."""

import os
import re
import stat
import sys


def fail(_error=None):
    raise SystemExit("Unsafe or inaccessible packaged desktop fixture")


def prepare(fixture):
    uid = os.geteuid()
    if (not uid or not re.fullmatch(r"/(?:tmp|workspace/private)/enterprise-pg\.[a-zA-Z0-9]{8}", fixture)
            or os.path.realpath(fixture) != fixture):
        fail()
    root = os.open(fixture, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(root)
        if (info.st_uid != uid or stat.S_IMODE(info.st_mode) != 0o700
                or not stat.S_ISDIR(os.stat("home", dir_fd=root, follow_symlinks=False).st_mode)):
            fail()
        # Only directory permissions control unlink. Never chmod files (even
        # hardlinks), follow symlinks or modify the staged application itself.
        for _, _, _, fd in os.fwalk("home", dir_fd=root, follow_symlinks=False, onerror=fail):
            entry = os.fstat(fd)
            if entry.st_uid != uid or entry.st_dev != info.st_dev:
                fail()
            if not entry.st_mode & stat.S_IWUSR:
                os.fchmod(fd, stat.S_IMODE(entry.st_mode) | stat.S_IWUSR)
    finally:
        os.close(root)


if __name__ == "__main__":
    prepare(sys.argv[1])
