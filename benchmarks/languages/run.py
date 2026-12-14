"""Run with Python 3.9+, no network or external packages. Synthetic inputs only."""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import platform
import random
import select
import shutil
import statistics
import struct
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
N, Q, B = 54888, 65536, 2048
ROUNDS = 11
RNG = random.Random(44254)


def fixture(folder):
    # 32-bit odd keys; one in eight queries asks for a missing even key.
    rows = sorted((((i+1)*2654435761 & 0xffffffff) | 1, (i+1)*13)
                  for i in range(N))
    mapping = dict(rows)
    assert len(mapping) == N and min(mapping) > 0
    requests = [rows[RNG.randrange(N)][0] - int(i % 8 == 7) for i in range(Q)]
    blob = b"".join(struct.pack("<QQ", *r) for r in rows)
    blob += b"".join(struct.pack("<Q", q) for q in requests)
    (folder / "fixture").write_bytes(blob)
    (folder / "rows.txt").write_text("".join(f"{k} {v}\n" for k,v in rows))
    (folder / "queries.txt").write_text("".join(f"{k}\n" for k in requests[:B]))
    def checksum(n):
        return sum(mapping.get(q, 0)*(i+1) for i, q in enumerate(requests[:n]))
    return {'data_sha256': hashlib.sha256(blob).hexdigest(),
            'first': mapping[requests[0]], 'checksums': {Q:checksum(Q), B:checksum(B)}}


def compile_programs(folder):
    programs, versions, unavailable = {}, {}, []
    for name, cmd, flags in [
        ('C', 'cc', ['-std=c11','-O3','-Wall','-Wextra','-Werror','kernel.c']),
        ('Go', 'go', ['build','-trimpath','-o',str(folder/'Go'),'kernel.go']),
        ('Rust', 'rustc', ['--edition=2021','-C','opt-level=3','kernel.rs']),
        ('Bash', 'bash', []),
    ]:
        tool = shutil.which(cmd)
        if not tool:
            unavailable.append(name)
            continue
        version = subprocess.check_output([tool, 'version' if name=='Go' else '--version'],
                                          text=True).splitlines()[0]
        versions[name] = version
        if name=='Bash':
            programs[name] = [tool,'--noprofile','--norc',str(HERE/'kernel.bash'),
                              str(folder/'rows.txt'),str(folder/'queries.txt')]
            continue
        options = flags if name=='Go' else flags+['-o',str(folder/name)]
        subprocess.run([tool,*options],cwd=HERE,check=True)
        programs[name] = [str(folder/name),str(folder/'fixture')]
    return programs, versions, unavailable


def receive(p):
    if not select.select([p.stdout],[],[],45)[0]:
        raise TimeoutError("kernel did not answer within 45s")
    data=p.stdout.readline()
    if not data:
        raise RuntimeError("unexpected benchmark exit")
    return data.strip()


@contextlib.contextmanager
def launch(argv, first):
    before=time.perf_counter_ns()
    p=subprocess.Popen(argv, stdin=subprocess.PIPE,stdout=subprocess.PIPE)
    try:
        ready=receive(p)
        elapsed=time.perf_counter_ns()-before
        if ready!=f"ready {first}".encode():
            raise RuntimeError(f"unexpected first answer: {ready!r}")
        yield p,elapsed/1e6
        p.stdin.close()
        if p.wait(timeout=10):
            raise RuntimeError("benchmark did not shut down cleanly")
    finally:
        if p.poll() is None:
            p.kill()
            p.wait()
        p.stdout.close()
        p.stdin.close()


def measure(p, op, expected):
    command=op.encode()+b"\n"
    t0=time.perf_counter_ns()
    p.stdin.write(command)
    p.stdin.flush()
    answer=receive(p)
    ns=time.perf_counter_ns()-t0
    if int(answer)!=expected:
        raise RuntimeError(f"{op} checksum mismatch: {answer} != {expected}")
    return ns


def summary(series):
    return {k:round(f(series),3) for k,f in [
        ('min',min),('median',statistics.median),('max',max)]}


def run(folder):
    if sys.byteorder!='little':
        raise RuntimeError("the C benchmark expects a little-endian host")
    data=fixture(folder)
    programs,versions,absent=compile_programs(folder)
    if not programs:
        raise RuntimeError("no supported toolchain found")
    native=[k for k in programs if k!='Bash']
    results={}
    starts={k:[] for k in native}
    for i in range(7):
        for name in native[i%len(native):]+native[:i%len(native)] if native else []:
            with launch(programs[name],data['first']) as (_,ms):
                starts[name].append(ms)
    with contextlib.ExitStack() as stack:
        handles={name:stack.enter_context(launch(programs[name],data['first']))[0]
                 for name in native}
        work=[(name,op) for name in native for op in ('binary','hash')]
        readings={key:[] for key in work}
        for i in range(ROUNDS+2):
            RNG.shuffle(work)
            for name,op in work:
                ns=measure(handles[name],op,data['checksums'][Q])
                if i>=2:
                    readings[(name,op)].append(ns/Q)
        for name,p in handles.items():
            results[name]={'startup_to_first_ms':summary(starts[name]),
                           'binary_ns_per_request':summary(readings[(name,'binary')]),
                           'hash_ns_per_request':summary(readings[(name,'hash')]),
                           'ping_us_per_round_trip':summary([measure(p,'ping',0)/1000
                                                            for _ in range(ROUNDS)])}
            print(name,results[name],file=sys.stderr,flush=True)
    if 'Bash' in programs:
        with launch(programs['Bash'],data['first']) as (p,_):
            measure(p,'binary',data['checksums'][B])
            results['Bash']={'binary_ns_per_request':summary(
                [measure(p,'binary',data['checksums'][B])/B for _ in range(3)])}
    return {'host':{'system':platform.system(),'release':platform.release(),
                    'architecture':platform.machine(),'python':platform.python_version()},
            'toolchains':versions,'not_installed':absent,'rows':N,
            'native_queries_per_pass':Q,'bash_queries_per_pass':B,
            'native_rounds':ROUNDS,'bash_rounds':3,'fixture':data,
            'results':results}


if __name__=='__main__':
    with tempfile.TemporaryDirectory(prefix='vindb-kernel-') as path:
        print(json.dumps(run(Path(path)),indent=2))
