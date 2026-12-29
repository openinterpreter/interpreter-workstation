"""Private stage logs and a one-job encrypted diagnostics envelope."""

from contextlib import contextmanager
from contextvars import ContextVar
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess
import tarfile
import tempfile

RECIPIENT = b"""-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAoytHYdLQb6GLUtHpDkOW
DP/2QdlN2o+EcyyeR1/2r5H1piJTqoqFU5r9D2WIV70x6OJbHB+aWP2Qx9f2cirL
8TXfp06EpFO06gGoRwYKvAKrKWDoiPKg6b765Gw5gbG/AZDoW6Y2OTTSOopzv1lR
/jLqiqFVhuYN3K/sEp3CdKLUCv8YLZrqDfhBoquq0Bw97bmhsBN9vgL2hR6a9wUi
j059YagfJMGQtAU6iyEsFM5pLzlUY/ftgrihtAenoMBo6eSWYulF2dtXMi32X8Zg
cOpTE5AHoZ38FGQkwCNUYgFRYHEp7KxqF4bPcF8vPEyqyz5AnByWg+AyIcTr6WsE
IBzcq18phZqbaIKz0C2NAtXNXFUbBLJCbESsp/k+bH4c7mDSFyZZMoVcf0romMSn
8KLoRqLR0oJ533Xgnkpv7/TYv2yi14kB2Iz4VSeGqNaIOvRlGEfxTsxjHQad2e7b
Gm5WTTXFC4rqVRpmgSjmI0kIfQ5IClTIAwQ67gWliXm1AgMBAAE=
-----END PUBLIC KEY-----
"""
LOG = ContextVar("log", default=None)
LOGS = "private-mac-stages"
# Tools get no event or runner credentials. Discard sensitive-looking output
# before writing, including echoed commands, environment dumps and URLs.
SENSITIVE = re.compile(
    rb"(?i)://|[?&][^\s=]+=|authorization|bearer|private key|password|secret|credential|"
    rb"storage[.]googleapis[.]com|(?:auth|api|access|session)[_-]?(?:key|token)|signature=|x-goog-|"
    rb"github_|gh[pousr]_|AKIA[A-Z0-9]{16}|(?:token|cookie|passwd|source_url)\s*[:=]|"
    rb"^\s*(?:[+>$]|(?:export\s+)?[a-z_][a-z0-9_]*=)"
)


def record(line):
    stream = LOG.get()
    if stream is not None:
        stream.write(b"[redacted]\n" if SENSITIVE.search(line) else line)
        stream.flush()


@contextmanager
def stage(root, name):
    if not re.fullmatch("[a-z-]+", name):
        raise ValueError("Invalid stage")
    print("Stage " + name, flush=True)
    logs = root / LOGS
    logs.mkdir(mode=0o700, exist_ok=True)
    if logs.resolve(strict=True) != logs or logs.stat().st_mode & 0o077:
        raise ValueError("Unsafe diagnostics directory")
    path = logs / (name + ".log")
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as stream:
        token = LOG.set(stream)
        try:
            record(b"Started\n")
            yield
            record(b"Completed\n")
        except BaseException as exc:
            print("Failed stage " + name, flush=True)
            # Exception strings can contain commands, environment or URLs.
            record((type(exc).__name__ + "\n").encode())
            if isinstance(exc, subprocess.CalledProcessError):
                record(f"Exit {exc.returncode}\n".encode())
            tb = exc.__traceback__
            while tb:
                record(f"Frame {tb.tb_frame.f_code.co_name} line {tb.tb_lineno}\n".encode())
                tb = tb.tb_next
            raise
        finally:
            LOG.reset(token)


def openssl3():
    for exe in ("/opt/homebrew/opt/openssl@3/bin/openssl",
                "/usr/local/opt/openssl@3/bin/openssl", "/usr/bin/openssl"):
        if os.access(exe, os.X_OK):
            version = subprocess.check_output([exe, "version"], env={}, stderr=subprocess.DEVNULL)
            if version.startswith(b"OpenSSL 3."):
                return exe
    raise RuntimeError("OpenSSL 3 required")


def seal(root):
    logs = root / LOGS
    dest = root / "diagnostics.tar"
    if logs.is_symlink() or not logs.is_dir() or logs.stat().st_mode & 0o077:
        raise ValueError("No safe logs")
    try:
        if os.path.lexists(dest):
            raise FileExistsError("Occupied output")
        exe = openssl3()
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            work = Path(tmp)
            pub = work / "recipient.pem"
            pub.write_bytes(RECIPIENT)
            password = secrets.token_hex(48).encode()
            wrapped = work / "password.oaep"
            cipher = work / "logs.tar.gz.enc"
            subprocess.run([exe, "pkeyutl", "-encrypt", "-pubin", "-inkey", pub,
                            "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256",
                            "-pkeyopt", "rsa_mgf1_md:sha256", "-out", wrapped],
                           input=password, check=True, env={})
            # Keep both the password and the unencrypted tar off disk.
            read_fd, write_fd = os.pipe()
            with os.fdopen(read_fd, "rb") as reader:
                with os.fdopen(write_fd, "wb") as writer:
                    writer.write(password + b"\n")
                cmd = [exe, "enc", "-aes-256-cbc", "-salt", "-pbkdf2", "-iter", "200000",
                       "-md", "sha256", "-pass", f"fd:{reader.fileno()}", "-out", cipher]
                with subprocess.Popen(cmd, pass_fds=(read_fd,), stdin=subprocess.PIPE, env={}) as enc:
                    with enc.stdin, tarfile.open(fileobj=enc.stdin, mode="w|gz") as archive:
                        paths = sorted(logs.iterdir())
                        if not paths:
                            raise ValueError("Empty diagnostics")
                        for path in paths:
                            if not re.fullmatch(r"[a-z-]+\.log", path.name):
                                raise ValueError("Unexpected log")
                            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as src:
                                info = os.fstat(src.fileno())
                                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                                    raise ValueError("Unsafe log")
                                member = tarfile.TarInfo(path.name)
                                member.mode = 0o600
                                member.size = info.st_size
                                archive.addfile(member, src)
                    if enc.wait() != 0:
                        raise RuntimeError("Encryption failed")
            with cipher.open("rb") as stream:
                if stream.read(8) != b"Salted__" or wrapped.stat().st_size != 384:
                    raise RuntimeError("Bad envelope")
            with tarfile.open(work / "output.tar", "x") as archive:
                for path in (wrapped, cipher):
                    archive.add(path, arcname=path.name, recursive=False)
            (work / "output.tar").rename(dest)
    finally:
        shutil.rmtree(logs)


if __name__ == "__main__":
    os.umask(0o077)
    seal(Path(os.environ["RUNNER_TEMP"]).resolve(strict=True))
