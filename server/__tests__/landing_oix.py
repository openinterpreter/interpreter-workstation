"""Exercise the explicit executable gate, not the mocked close-only specimen."""
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile


# Even bad probe responses have a working stdio implementation: bypassing
# either check would incorrectly produce READY. Record both parallel probes.
EXECUTABLE = r'''#!/usr/bin/python3 -I
import json, os, sys
from pathlib import Path
root = Path(__file__).parent
with (root / 'calls').open('a') as log:
    log.write(json.dumps([os.getpid(), *sys.argv]) + '\n')
case = (root / 'case').read_text()
args = sys.argv[1:]
if args == ['--version']:
    print('other 1.2.3' if case == 'wrong-version' else 'Interpreter 1.2.3')
elif args == ['app-server', '--help']:
    print('usage' if case == 'no-listen' else 'usage: app-server --listen')
else:
    assert args[0] == 'app-server' and args[-2:] == ['--listen', 'stdio://']
    assert os.environ['CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED'] == '1'
    request = json.loads(sys.stdin.readline())
    assert request['method'] == 'initialize'
    print(json.dumps(dict(id=request['id'], result=dict(userAgent='fixture',
        codexHome='/fixture', platformFamily='unix', platformOs='linux'))), flush=True)
    assert json.loads(sys.stdin.readline()) == dict(method='initialized')
    assert sys.stdin.read() == ''
    assert (root / 'wake-sources.json.owner' / 'owner.json').is_file()
    (root / 'closed').write_text(str(os.getpid()))
'''


def frame(kind, binding):
    return (json.dumps(dict(type=kind, **binding), separators=(',', ':')) + '\n').encode()


def check(root, bun, case):
    profile = root / 'worker.json'
    profile.write_text(json.dumps(dict(schemaVersion=1, profileId='test', profileVersion='1.0.0', instructions='test')))
    digest = hashlib.sha256(profile.read_bytes()).hexdigest()
    ledger = root / 'wake-sources.json'
    events = [dict(threadId='t', eventId='kept', sourceId='thread-input', status='offered',
                   admissionPending=True, message='test', createdAt='2026-01-01T00:00:00.000Z')]
    ledger.write_text(json.dumps(dict(events=events, sources=[])))
    claim = root / 'wake-sources.json.owner' / 'owner.json'
    (root / 'case').write_text(case)
    binary = root / 'fixture-stdio'
    decoy = root / 'interpreter'
    decoy.write_text(EXECUTABLE)
    decoy.chmod(0o700)
    if case != 'missing':
        binary.write_text(EXECUTABLE)
        binary.chmod(0o700)
    # A transitive desktop import must not try to install Electron on a bare checkout.
    env = dict(PATH=f'{root}:/usr/bin:/bin', HOME=str(root), INTERPRETER_USER_DATA_DIR=str(root),
               ELECTRON_OVERRIDE_DIST_PATH=str(root / 'no-electron'),
               CODEX_HOME=str(root / 'codex'), INTERPRETER_HOME=str(root / 'home'), LOG_FILE=str(root / 'fixture.log'),
               NODE_ENV='test', AGENT_HOST_WORKER_PROFILE_SHA256=digest)
    if case != 'unset':
        env['INTERPRETER_OIX_PATH'] = binary.name if case == 'relative' else str(binary)
    fixture = Path(__file__).with_name('landing_oix.fixture.ts').resolve()
    child, peer = socket.socketpair()
    if child.fileno() != 3:  # Bun can leave fd 3 occupied in this helper.
        os.dup2(child.fileno(), 3)
        child.close()
        child = socket.socket(fileno=3)
    child.setblocking(False)
    peer.settimeout(10)
    errors = root / 'errors'
    with child, peer, errors.open('wb') as err, subprocess.Popen(
            [bun, fixture], env=env, cwd=root, pass_fds=(3,), stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=err) as worker:
        child.close()
        try:
            with peer.makefile('rb') as stream:
                line = stream.readline(4096)
                if case == 'valid':
                    assert line, errors.read_text()
                    ready = json.loads(line)
                    assert ready['type'] == 'READY' and ready['isolated'] is True and ready['closeOnly'] is True
                    assert ready['profileSha256'] == digest and ready['initializedOwnerGeneration'] == 0
                    binding = {key: ready[key] for key in ('nonce', 'runtimeInstanceId', 'initializedOwnerGeneration')}
                    assert claim.is_file() and not (root / 'closed').exists()
                    peer.sendall(frame('CLOSE', binding))
                    peer.shutdown(socket.SHUT_WR)
                    assert stream.readline(4096) == frame('CLOSED', binding)
                    assert not claim.parent.exists()
                elif line:
                    assert json.loads(line)['type'] == 'READY', 'Unexpected landing frame'
                    raise AssertionError(f'{case} unexpectedly reached READY')
                assert stream.read(1) == b''
                code = worker.wait(5)
        finally:
            if worker.poll() is None:
                worker.kill()

    assert not (root / 'forbidden').exists()
    assert not (root / 'home' / 'packages' / 'standalone').exists()
    assert json.loads(ledger.read_text())['events'] == events
    if case != 'valid':
        assert code == 1 and not (root / 'closed').exists(), errors.read_text()
        if case in ('unset', 'relative'):
            assert 'Landing requires pinned profile' in errors.read_text() and not claim.exists(), errors.read_text()
        else:
            # Once preparation has begun, refusal is not clean retirement.
            assert 'Isolated startup refused' in errors.read_text(), errors.read_text()
            assert json.loads(claim.read_text())['pid'] == worker.pid
    else:
        assert code == 0, errors.read_text()

    log = root / 'calls'
    if case in ('unset', 'relative', 'missing'):
        assert not log.exists()
        return
    calls = [json.loads(line) for line in log.read_text().splitlines()]
    assert all(path == str(binary) for _, path, *_ in calls)
    if case == 'valid':
        pid, _, *args = calls.pop()
        assert pid == int((root / 'closed').read_text())
        assert args[0] == 'app-server' and args[-2:] == ['--listen', 'stdio://']
    assert {tuple(args) for _, _, *args in calls} == {('--version',), ('app-server', '--help')}


with tempfile.TemporaryDirectory() as directory:
    # The real resolver looks for package metadata one level above the
    # executable's directory. Keep that lookup inside this trial as well.
    root = Path(directory) / 'trial'
    root.mkdir(mode=0o700)
    check(root, sys.argv[1], sys.argv[2])
print(sys.argv[2])
