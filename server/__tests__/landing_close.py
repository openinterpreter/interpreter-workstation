"""Synthetic supervisor and stdio executable. No real worker or ledger."""
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile


def frame(kind, **fields):
    return (json.dumps(dict(type=kind, **fields), separators=(',', ':')) + '\n').encode()


def run(root, fault=None, prior=None):
    profile = root / 'worker.json'
    profile.write_text(json.dumps(dict(schemaVersion=1, profileId='test', profileVersion='1.0.0', instructions='test')))
    digest = hashlib.sha256(profile.read_bytes()).hexdigest()
    binary = root / 'fixture-stdio'
    binary.write_text(r'''#!/usr/bin/python3 -I
import json, os, sys
from pathlib import Path
root = Path(__file__).parent
request = json.loads(sys.stdin.readline())
assert request['method'] == 'initialize'
print(json.dumps(dict(id=request['id'], result=dict(userAgent='test', codexHome='/fixture',
    platformFamily='unix', platformOs='linux'))), flush=True)
assert json.loads(sys.stdin.readline()) == dict(method='initialized')
assert sys.stdin.read() == ''
assert (root / 'wake-sources.json.owner' / 'owner.json').exists()
(root / 'finished').write_text(str(os.getpid()))
sys.exit(9 if (root / 'fail').exists() else 0)
''')
    binary.chmod(0o700)
    if fault == 'child':
        (root / 'fail').touch()
    finished = root / 'finished'
    finished.unlink(missing_ok=True)
    env = dict(PATH=os.environ['PATH'], HOME=str(root), INTERPRETER_USER_DATA_DIR=str(root),
               CODEX_HOME=str(root / 'codex'), INTERPRETER_HOME=str(root / 'home'), LOG_FILE=str(root / 'fixture.log'),
               NODE_ENV='test', INTERPRETER_OIX_PATH=str(binary), AGENT_HOST_WORKER_PROFILE_SHA256=digest)
    path = root / 'wake-sources.json'
    lock = root / 'wake-sources.json.owner'
    event = dict(threadId='t', eventId='queued', sourceId='thread-input', status='pending',
                 message='queued', createdAt='2026-01-01T00:00:00.000Z')
    events = [dict(event, eventId='unresolved', status='offered', admissionPending=True), event]
    if prior is None:
        path.write_text(json.dumps(dict(events=events, sources=[])))
    child, peer = socket.socketpair()
    if child.fileno() != 3:
        os.dup2(child.fileno(), 3)
        child.close()
        child = socket.socket(fileno=3)
    child.setblocking(False)
    peer.settimeout(8)
    with child, peer, subprocess.Popen([sys.argv[1], 'server/__tests__/landing_close.fixture.ts'],
            env=env, pass_fds=(3,), stdout=subprocess.DEVNULL) as p:
        try:
            child.close()
            with peer.makefile('rb') as stream:
                line = stream.readline(4096)
                proof = json.loads(line)
                binding = {k: proof[k] for k in ('nonce', 'runtimeInstanceId', 'initializedOwnerGeneration')}
                assert re.fullmatch('[0-9a-f]{64}', binding['nonce'])
                assert re.fullmatch('[0-9a-f-]{36}', binding['runtimeInstanceId'])
                assert binding['initializedOwnerGeneration'] == 0
                assert line == frame('READY', **binding, wakeReceiptFormat=1, profileId='test', profileVersion='1.0.0',
                                     profileSha256=digest, isolated=True, closeOnly=True)
                if prior:
                    assert all(binding[k] != prior[k] for k in ('nonce', 'runtimeInstanceId'))
                assert lock.is_dir() and not finished.exists()
                if fault == 'lock':
                    (lock / 'owner.json').write_text('foreign')
                if fault != 'eof':
                    peer.sendall(frame('RELEASE' if fault == 'release' else 'CLOSE', **binding))
                peer.shutdown(socket.SHUT_WR)
                if fault is None:
                    assert stream.readline(4096) == frame('CLOSED', **binding)
                    assert finished.exists() and not lock.exists()
                try:
                    assert stream.read(1) == b''
                except ConnectionResetError:
                    # RELEASE is longer than CLOSE: rejection on the first
                    # unequal prefix can leave unread bytes at socket close.
                    assert fault == 'release'
                code = p.wait(5)
                assert (code == 0) == (fault is None), (code, fault)
                if fault == 'lock':
                    assert (lock / 'owner.json').read_text() == 'foreign'
                if fault == 'child':
                    assert finished.exists() and lock.is_dir()
                assert json.loads(path.read_text())['events'] == events
                return binding
        finally:
            if p.poll() is None:
                p.kill()


with tempfile.TemporaryDirectory() as d:
    first = run(Path(d))
    run(Path(d), prior=first)
for fault in ('child', 'lock', 'release', 'eof'):
    with tempfile.TemporaryDirectory() as d:
        run(Path(d), fault)
print('closed + reopened + refused')
