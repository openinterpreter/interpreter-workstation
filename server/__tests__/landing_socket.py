"""Linux synthetic supervisor for the standalone import boundary only."""
import hashlib
import json
import os
import pathlib
import socket
import subprocess
import sys
import tempfile

with tempfile.TemporaryDirectory() as d:
    root = pathlib.Path(d)
    env = dict(PATH=os.environ['PATH'], INTERPRETER_USER_DATA_DIR=d, HOME=d,
               CODEX_HOME=d+'/codex', INTERPRETER_HOME=d+'/home', LOG_FILE=d+'/fixture.log',
               NODE_ENV='test', INTERPRETER_OIX_PATH=d+'/no-exec')
    profile=root/'worker.json'
    profile.write_text(json.dumps(dict(schemaVersion=1,profileId='test',profileVersion='1.0.0',instructions='test')))
    env['AGENT_HOST_WORKER_PROFILE_SHA256']=hashlib.sha256(profile.read_bytes()).hexdigest()
    path=root/'wake-sources.json'
    path.write_text(json.dumps(dict(events=[dict(threadId='t',eventId='queued',sourceId='thread-input',status='pending',message='queued',createdAt='2026-01-01T00:00:00.000Z')],sources=[])))
    last=None
    for interrupt in (True, False):
        child,peer=socket.socketpair()
        if child.fileno() != 3:
            os.dup2(child.fileno(), 3)
            child.close()
            child = socket.socket(fileno=3)
        child.setblocking(False)
        peer.settimeout(10)
        with subprocess.Popen([sys.argv[1],'server/__tests__/landing.fixture.ts',str(profile)],env=env,pass_fds=(3,),stdout=subprocess.DEVNULL) as p:
            try:
                child.close()
                with peer,peer.makefile('rb') as f:
                    line = f.readline(4096)
                    assert 0<len(line)<4096
                    proof=json.loads(line)
                    assert proof['type']=='READY' and proof['wakeReceiptFormat']==1 and proof['initializedOwnerGeneration']==0 and proof['isolated'] is True
                    assert proof['runtimeInstanceId']!=last
                    last=proof['runtimeInstanceId']
                    if interrupt:
                        p.kill()
                        assert p.wait(5)<0
                    else:
                        binding={key:proof[key] for key in ('nonce','runtimeInstanceId','initializedOwnerGeneration')}
                        peer.sendall((json.dumps(dict(type='RELEASE',**binding),separators=(',',':'))+'\n').encode())
                        peer.shutdown(socket.SHUT_WR)
                        assert json.loads(f.readline(4096))==dict(type='ACK',**binding)
                        assert p.wait(5)==0
                    assert [(e['eventId'],e['status']) for e in json.loads(path.read_text())['events']]==[('queued','pending')]
            finally:
                if p.poll() is None: p.kill()
    print('interrupted + released')
